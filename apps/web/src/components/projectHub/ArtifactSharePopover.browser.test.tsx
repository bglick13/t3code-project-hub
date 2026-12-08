import {
  EnvironmentId,
  ProjectId,
  type ArtifactShareSummary,
  type ProjectArtifactMeta,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const ENV_ID = EnvironmentId.make("env-share-ui");
const PROJECT_ID = ProjectId.make("proj-share-ui");
const now = "2026-12-08T01:00:00.000Z";

const baseArtifact: ProjectArtifactMeta = {
  id: "art-1",
  projectId: PROJECT_ID,
  slug: "design-spec",
  title: "Design Spec",
  kind: "markdown",
  mimeType: "text/markdown",
  summary: "Spec",
  tags: [],
  pinned: false,
  currentVersion: 3,
  sourceThreadId: null,
  sourceRunId: null,
  sourcePath: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
};

const publishCalls: Array<Record<string, unknown>> = [];
const updateCalls: Array<Record<string, unknown>> = [];
const rotateCalls: Array<Record<string, unknown>> = [];
const revokeCalls: Array<Record<string, unknown>> = [];
let nextPublishReturnsWarning = false;
let currentMockShare: ArtifactShareSummary | null = null;

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    runAtomCommand: (async (
      _registry: unknown,
      command: { readonly label?: string },
      payload: { readonly input?: Record<string, unknown> },
    ) => {
      const label = command?.label ?? "";
      const input = payload?.input ?? {};
      if (label.endsWith("artifact-share-get")) {
        return {
          _tag: "Success",
          value: { share: currentMockShare, relayConnected: true },
        };
      }
      if (label.endsWith("artifact-share-publish")) {
        publishCalls.push(input);
        if (nextPublishReturnsWarning && input.acknowledgeSecrets !== true) {
          return {
            _tag: "Success",
            value: {
              status: "secret_warning",
              warnings: [
                {
                  ruleId: "aws_access_key",
                  label: "AWS Access Key ID",
                  line: 4,
                  snippet: "AKIAIO…MPLE",
                },
              ],
            },
          };
        }
        currentMockShare = {
          shareId: "share-1",
          artifactId: baseArtifact.id,
          shareUrl: "https://app.b3hub.dev/s/tok-initial",
          accessMode: (input.accessMode as "email_list" | "public") ?? "email_list",
          defaultRole: (input.defaultRole as "viewer" | "commenter") ?? "viewer",
          grants: (input.grants as ArtifactShareSummary["grants"]) ?? [],
          publishedVersion: baseArtifact.currentVersion,
          snapshotSeq: 1,
          notifyMode: "digest",
          showOwnerName: Boolean(input.showOwnerName),
          createdAt: now,
          updatedAt: now,
        };
        return {
          _tag: "Success",
          value: { status: "published", share: currentMockShare },
        };
      }
      if (label.endsWith("artifact-share-update")) {
        updateCalls.push(input);
        if (currentMockShare) {
          currentMockShare = {
            ...currentMockShare,
            publishedVersion: input.republishSnapshot
              ? baseArtifact.currentVersion
              : currentMockShare.publishedVersion,
            snapshotSeq: input.republishSnapshot
              ? currentMockShare.snapshotSeq + 1
              : currentMockShare.snapshotSeq,
          };
        }
        return {
          _tag: "Success",
          value: { status: "updated", share: currentMockShare },
        };
      }
      if (label.endsWith("artifact-share-rotate")) {
        rotateCalls.push(input);
        if (currentMockShare) {
          currentMockShare = {
            ...currentMockShare,
            shareUrl: "https://app.b3hub.dev/s/tok-rotated",
          };
        }
        return { _tag: "Success", value: { share: currentMockShare } };
      }
      if (label.endsWith("artifact-share-revoke")) {
        revokeCalls.push(input);
        currentMockShare = null;
        return { _tag: "Success", value: { revoked: true } };
      }
      return { _tag: "Success", value: {} };
    }) as unknown as typeof actual.runAtomCommand,
  };
});

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const allowAtom = () => ({}) as never;
  const wrap = <T extends { readonly label: string }>(cmd: T) => ({
    ...cmd,
    permissionAtom: allowAtom,
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      projectHubArtifactShareGet: wrap(actual.serverEnvironment.projectHubArtifactShareGet),
      projectHubArtifactSharePublish: wrap(actual.serverEnvironment.projectHubArtifactSharePublish),
      projectHubArtifactShareUpdate: wrap(actual.serverEnvironment.projectHubArtifactShareUpdate),
      projectHubArtifactShareRotate: wrap(actual.serverEnvironment.projectHubArtifactShareRotate),
      projectHubArtifactShareRevoke: wrap(actual.serverEnvironment.projectHubArtifactShareRevoke),
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: () => true,
  };
});

const { ArtifactSharePopover } = await import("./ArtifactSharePopover");

it("blocks consumer webmail wildcards, confirms secret warnings, and publishes grants", async () => {
  publishCalls.length = 0;
  currentMockShare = null;
  nextPublishReturnsWarning = true;
  const onShareChanged = vi.fn();

  await using screen = await render(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={baseArtifact}
      share={null}
      relayConnected={true}
      onShareChanged={onShareChanged}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Share" }));

  const input = screen.getByLabelText("Invite email or domain");
  await userEvent.fill(input, "@gmail.com");
  await userEvent.click(screen.getByRole("button", { name: "Add invite" }));
  await expect
    .element(screen.getByText(/Consumer webmail domains cannot be added as @domain wildcards/i))
    .toBeVisible();

  await userEvent.clear(input);
  await userEvent.fill(input, "alice@gmail.com");
  await userEvent.click(screen.getByRole("button", { name: "Add invite" }));
  await expect.element(screen.getByText("alice@gmail.com")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Create share link" }));
  await expect.element(screen.getByText("Potential secrets detected in artifact")).toBeVisible();
  await expect.element(screen.getByText(/AWS Access Key ID/i)).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Publish anyway" }));
  expect(publishCalls).toHaveLength(2);
  expect(publishCalls[1]?.acknowledgeSecrets).toBe(true);
  expect(onShareChanged).toHaveBeenCalledWith(
    "art-1",
    expect.objectContaining({ shareUrl: "https://app.b3hub.dev/s/tok-initial" }),
  );
});

it("shows outdated snapshot indicator, updates snapshot, rotates link, and revokes", async () => {
  updateCalls.length = 0;
  rotateCalls.length = 0;
  revokeCalls.length = 0;
  const outdatedShare: ArtifactShareSummary = {
    shareId: "share-existing",
    artifactId: baseArtifact.id,
    shareUrl: "https://app.b3hub.dev/s/tok-v1",
    accessMode: "public",
    defaultRole: "commenter",
    grants: [],
    publishedVersion: 1,
    snapshotSeq: 1,
    notifyMode: "digest",
    showOwnerName: false,
    createdAt: now,
    updatedAt: now,
  };
  currentMockShare = outdatedShare;
  const onShareChanged = vi.fn();

  await using screen = await render(
    <ArtifactSharePopover
      environmentId={ENV_ID}
      projectId={PROJECT_ID}
      artifact={baseArtifact}
      share={outdatedShare}
      relayConnected={true}
      onShareChanged={onShareChanged}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Shared" }));
  await expect.element(screen.getByText(/Outdated: v1 shared, v3 local/i)).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Update shared snapshot" }));
  expect(updateCalls).toHaveLength(1);
  expect(updateCalls[0]?.republishSnapshot).toBe(true);

  await userEvent.click(screen.getByRole("button", { name: "Rotate link" }));
  expect(rotateCalls).toHaveLength(1);

  await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
  expect(revokeCalls).toHaveLength(1);
  expect(onShareChanged).toHaveBeenCalledWith("art-1", null);
});
