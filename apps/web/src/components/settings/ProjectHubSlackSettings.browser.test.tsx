import { EnvironmentId, ProjectId, type ProjectHubSlackStatus } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ProjectHubSlackSettings } from "./ProjectHubSlackSettings";

const envId = EnvironmentId.make("env-local");
const projectId = ProjectId.make("project-alpha");

const baseStatus = (overrides?: Partial<ProjectHubSlackStatus>): ProjectHubSlackStatus => ({
  configured: false,
  enabled: false,
  connectionState: "disconnected",
  copiedStateBlocked: false,
  policyDeniedBy: null,
  teamId: null,
  teamName: null,
  appId: null,
  botUserId: null,
  appTokenLast4: null,
  botTokenLast4: null,
  numConnections: 0,
  multiConnectionWarning: false,
  lastError: null,
  lastConnectedAt: null,
  users: [],
  hubs: [
    {
      projectId,
      projectTitle: "Alpha Project",
      hubEnabled: true,
      enabled: false,
      handle: null,
      homeChannelId: null,
      mirrorOutboxMode: "correlated_only",
    },
  ],
  pendingLinkCode: null,
  manifestYaml: "display_information:\n  name: B3 Project Hub\n",
  createAppUrl: "https://api.slack.com/apps?new_app=1&manifest_yaml=test",
  ...overrides,
});

const state = vi.hoisted(() => ({
  status: null as ProjectHubSlackStatus | null,
  calls: [] as Array<{ readonly name: string; readonly input: unknown }>,
  runners: new Map<string, (payload: { readonly input: unknown }) => Promise<unknown>>(),
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    environment: { environmentId: envId, label: "Local" },
    connectedEnvironments: [{ environmentId: envId }],
    environments: [{ environmentId: envId }],
    search: {},
    scope: { kind: "environment", label: "Local" },
    singleEnvironment: true,
    groups: [],
    selectScope: () => undefined,
  })) as never,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const mockPermAtom = { __slackMockPermAtom: true } as never;
  const stubCmd = <T extends object>(cmd: T, name: string): T => ({
    ...cmd,
    __slackMockName: name,
    permissionAtom: () => mockPermAtom,
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubSlackGetStatus: stubCmd(
        actual.serverEnvironment.projectHubSlackGetStatus,
        "getStatus",
      ),
      projectHubSlackConnect: stubCmd(actual.serverEnvironment.projectHubSlackConnect, "connect"),
      projectHubSlackDisconnect: stubCmd(
        actual.serverEnvironment.projectHubSlackDisconnect,
        "disconnect",
      ),
      projectHubSlackCreateLinkCode: stubCmd(
        actual.serverEnvironment.projectHubSlackCreateLinkCode,
        "createLinkCode",
      ),
      projectHubSlackUpdateUsers: stubCmd(
        actual.serverEnvironment.projectHubSlackUpdateUsers,
        "updateUsers",
      ),
      projectHubSlackUpdateHub: stubCmd(
        actual.serverEnvironment.projectHubSlackUpdateHub,
        "updateHub",
      ),
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown) =>
      atom !== null && typeof atom === "object" && "__slackMockPermAtom" in atom
        ? true
        : actual.useAtomValue(atom as never)) as typeof actual.useAtomValue,
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly __slackMockName?: string }) => {
    const name = command.__slackMockName ?? "unknown";
    if (!state.runners.has(name)) {
      state.runners.set(name, async (payload: { readonly input: unknown }) => {
        state.calls.push({ name, input: payload.input });
        if (name === "connect") {
          state.status = baseStatus({
            configured: true,
            enabled: true,
            connectionState: "connected",
            teamId: "T01TEAM",
            teamName: "Acme Workspace",
            appId: "A01APP",
            botUserId: "U01BOT",
            appTokenLast4: "1234",
            botTokenLast4: "9876",
            numConnections: 1,
          });
        } else if (name === "createLinkCode") {
          state.status = {
            ...state.status!,
            pendingLinkCode: {
              expiresAt: "2026-12-08T14:00:00.000Z",
              remainingAttempts: 5,
            },
          };
          return {
            _tag: "Success",
            value: {
              status: state.status,
              linkCode: {
                code: "ABCD-EFGH",
                expiresAt: "2026-12-08T14:00:00.000Z",
                remainingAttempts: 5,
              },
            },
          };
        } else if (name === "updateHub") {
          const patch = payload.input as {
            readonly enabled?: boolean;
            readonly handle?: string | null;
            readonly homeChannelId?: string | null;
          };
          state.status = {
            ...state.status!,
            hubs: [
              {
                projectId,
                projectTitle: "Alpha Project",
                hubEnabled: true,
                enabled: patch.enabled ?? false,
                handle: patch.handle ?? null,
                homeChannelId: patch.homeChannelId ?? null,
                mirrorOutboxMode: "correlated_only",
              },
            ],
          };
        }
        return { _tag: "Success", value: state.status };
      });
    }
    return state.runners.get(name)!;
  }) as never,
}));

function setup(initial: ProjectHubSlackStatus) {
  state.status = initial;
  state.calls = [];
}

describe("ProjectHubSlackSettings", () => {
  it("renders manifest setup, connects write-only tokens, generates link code, and saves Hub handle", async () => {
    setup(baseStatus());
    await using screen = await render(<ProjectHubSlackSettings />);

    // 1-click Create Slack App link & OS-user trust warning are visible.
    const createLink = screen.getByRole("link", { name: "Create Slack App" });
    await expect.element(createLink).toBeVisible();
    await expect.element(screen.getByText("Trust boundary: OS-user authority")).toBeVisible();

    // Expand Manifest YAML fallback.
    await screen.getByRole("button", { name: "Manifest YAML" }).click();
    await expect.element(screen.getByText(/display_information:/)).toBeVisible();

    // Paste write-only tokens and Verify & Connect.
    await userEvent.type(screen.getByLabelText("App-Level Token (xapp-...)"), "xapp-1-A01APP-1234");
    await userEvent.type(
      screen.getByLabelText("Bot User OAuth Token (xoxb-...)"),
      "xoxb-test-9876",
    );
    await screen.getByRole("button", { name: "Verify & Connect" }).click();

    await expect.element(screen.getByText("Connected", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(/••••1234/)).toBeVisible();
    await expect.element(screen.getByText(/••••9876/)).toBeVisible();
    // Write-only inputs cleared after save.
    await expect.element(screen.getByLabelText("App-Level Token (xapp-...)")).toHaveValue("");
    await expect.element(screen.getByLabelText("Bot User OAuth Token (xoxb-...)")).toHaveValue("");

    // Generate 10-min DM link code (shown locally with Dismiss, never persisted in status).
    await screen.getByRole("button", { name: "Generate link code" }).click();
    await expect.element(screen.getByText(/ABCD-EFGH/)).toBeVisible();
    await screen.getByRole("button", { name: "Dismiss" }).click();
    await expect.element(screen.getByText(/A single-use link code is active/)).toBeVisible();
    expect(screen.getByText(/ABCD-EFGH/).query()).toBeNull();

    // Enable Slack on Alpha Project and set handle.
    await screen.getByRole("switch", { name: "Enable Slack for Alpha Project" }).click();
    await userEvent.type(screen.getByLabelText("Slack handle for Alpha Project"), "alpha");
    await screen.getByRole("button", { name: "Save" }).click();

    await vi.waitFor(() =>
      expect(state.calls.some((call) => call.name === "updateHub")).toBe(true),
    );
    const updateCall = state.calls.find((call) => call.name === "updateHub");
    expect(updateCall?.input).toEqual({
      projectId,
      enabled: true,
      handle: "alpha",
      homeChannelId: null,
    });
  });

  it("shows copied-state pause and multi-connection warnings", async () => {
    setup(
      baseStatus({
        configured: true,
        enabled: true,
        connectionState: "paused_copied_state",
        copiedStateBlocked: true,
        numConnections: 2,
        multiConnectionWarning: true,
      }),
    );
    await using screen = await render(<ProjectHubSlackSettings />);

    await expect.element(screen.getByText("Paused on copied server state")).toBeVisible();
    await expect
      .element(screen.getByText("Multiple Socket Mode connections detected"))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Verify & Connect" })).toBeDisabled();
  });
});
