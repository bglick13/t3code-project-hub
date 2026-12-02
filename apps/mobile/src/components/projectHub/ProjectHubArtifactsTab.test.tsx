import { expect, it } from "@effect/vitest";
import {
  DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
  DEFAULT_PROJECT_HUB_REVIEW_POLICY,
  DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
  EnvironmentId,
  ProjectId,
  type ProjectArtifactContent,
  type ProjectHubSnapshot,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

const ENV_ID = EnvironmentId.make("env-mobile-artifacts");
const PROJECT_ID = ProjectId.make("proj-mobile-artifacts");
const NOW = "2026-12-01T12:00:00.000Z";

const HTML_ARTIFACT: ProjectArtifactContent = {
  artifact: {
    id: "art-mobile-html",
    projectId: PROJECT_ID,
    slug: "mobile-report",
    title: "Mobile Interactive Report",
    kind: "html",
    mimeType: "text/html",
    summary: "Charts and metrics",
    tags: ["report"],
    pinned: false,
    currentVersion: 2,
    sourceThreadId: null,
    sourceRunId: null,
    sourcePath: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  },
  version: {
    id: "ver-mobile-html-2",
    artifactId: "art-mobile-html",
    version: 2,
    sha256: "sha-mobile-2",
    byteSize: 64,
    changeNote: "Latest charts",
    createdByThreadId: null,
    createdByRunId: null,
    createdAt: NOW,
  },
  content: "<!doctype html><html><body><h1>Mobile Chart</h1></body></html>",
};

const mockState = vi.hoisted(() => ({
  canOpenInBrowser: true,
  httpBaseUrl: "https://hub.b3hub.dev:3773" as string | null,
  createBrowserPreviewUrl: vi.fn(),
  tryOpenExternalUrl: vi.fn(),
  dialogAlert: vi.fn(),
}));

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div data-rn="view">{children}</div>;
  const ScrollView = ({ children }: { children?: ReactNode }) => (
    <div data-rn="scrollview">{children}</div>
  );
  const Image = ({ accessibilityLabel }: { accessibilityLabel?: string }) => (
    <img alt={accessibilityLabel ?? ""} />
  );
  const Modal = ({ visible, children }: { visible?: boolean; children?: ReactNode }) =>
    visible ? <div data-rn="modal">{children}</div> : null;
  const Pressable = ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button type="button" disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  );
  return { Image, Modal, Platform: { OS: "ios" }, Pressable, ScrollView, Text: View, View };
});

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("../ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    value,
    onChangeText,
  }: {
    value?: string;
    onChangeText?: (value: string) => void;
  }) => <input value={value ?? ""} onChange={(event) => onChangeText?.(event.target.value)} />,
}));
vi.mock("../ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/Chip", () => ({
  Chip: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../ui/Dialog", () => ({
  alert: (...args: unknown[]) => mockState.dialogAlert(...args),
}));
vi.mock("./ProjectHubMarkdown", () => ({
  ProjectHubMarkdown: ({ markdown }: { markdown: string }) => <div data-md>{markdown}</div>,
}));
vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenExternalUrl: (...args: unknown[]) => mockState.tryOpenExternalUrl(...args),
}));
vi.mock("../../state/session", () => ({
  usePreparedConnection: () =>
    mockState.httpBaseUrl === null
      ? Option.none()
      : Option.some({ httpBaseUrl: mockState.httpBaseUrl }),
}));

vi.mock("@effect/atom-react", () => ({
  RegistryContext: { _currentValue: {} },
  useAtomValue: (atom: { readonly __kind?: string }) =>
    atom?.__kind === "open-browser" ? mockState.canOpenInBrowser : true,
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: async (_registry: unknown, command: { readonly __kind?: string }) => {
    if (command?.__kind === "read") {
      return { _tag: "Success" as const, value: HTML_ARTIFACT };
    }
    if (command?.__kind === "history") {
      return { _tag: "Success" as const, value: { versions: [HTML_ARTIFACT.version] } };
    }
    return { _tag: "Success" as const, value: { artifacts: [], comments: [] } };
  },
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    projectHubArtifactList: { __kind: "list" },
    projectHubArtifactRead: { __kind: "read" },
    projectHubArtifactHistory: { __kind: "history" },
    projectHubArtifactListComments: { __kind: "list-comments" },
    projectHubArtifactPin: { __kind: "pin", permissionAtom: () => ({ __kind: "pin" }) },
    projectHubArtifactArchive: {
      __kind: "archive",
      permissionAtom: () => ({ __kind: "archive" }),
    },
    projectHubArtifactBrowserPreviewUrl: {
      __kind: "open-browser",
      permissionAtom: () => ({ __kind: "open-browser" }),
    },
    projectHubArtifactReplyComment: {
      __kind: "reply",
      permissionAtom: () => ({ __kind: "reply" }),
    },
    projectHubArtifactResolveComment: {
      __kind: "resolve",
      permissionAtom: () => ({ __kind: "resolve" }),
    },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly __kind?: string }) => async (payload: unknown) => {
    if (command?.__kind === "open-browser") {
      return await mockState.createBrowserPreviewUrl(payload);
    }
    return { _tag: "Success" as const, value: {} };
  },
}));

import { ProjectHubArtifactsTab } from "./ProjectHubArtifactsTab";

function makeSnapshot(): ProjectHubSnapshot {
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Ship expanded artifacts",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: {
        mode: "balanced",
        digestIntervalMinutes: 60,
        quietHours: null,
      },
      rotationConfig: DEFAULT_PROJECT_HUB_ROTATION_CONFIG,
      reviewPolicy: DEFAULT_PROJECT_HUB_REVIEW_POLICY,
      dreamConfig: {
        enabled: false,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: null,
      },
      allowCrossProjectMessages: true,
      maxWakesPerHour: 12,
      inboxCoalesceMs: 5000,
      createdAt: NOW,
      updatedAt: NOW,
      handoffTombstone: null,
    },
    memoryFiles: [],
    artifacts: [HTML_ARTIFACT.artifact],
    channels: [],
    tasks: [],
    recentPosts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    provisionalHabits: [],
    recentDreamRuns: [],
    circuitBreaker: DEFAULT_PROJECT_HUB_CIRCUIT_BREAKER_STATE,
    inboxCounts: { pending: 0, processing: 0, completed: 0, failed: 0, superseded: 0 },
    guardsOutboxAnswerRevision: true,
    supportsOutboxCustomAnswer: true,
    revision: 1,
  };
}

it("opens HTML artifacts in the device browser via signed preview URL and supports the full-screen Expand reader", async () => {
  mockState.canOpenInBrowser = true;
  mockState.httpBaseUrl = "https://hub.b3hub.dev:3773";
  mockState.createBrowserPreviewUrl.mockReset();
  mockState.tryOpenExternalUrl.mockReset();
  mockState.dialogAlert.mockReset();
  mockState.createBrowserPreviewUrl.mockResolvedValue({
    _tag: "Success",
    value: {
      path: "/api/project-hub/artifacts/preview/mobile-signed-token.sig",
      expiresAt: "2026-12-01T12:30:00.000Z",
    },
  });
  mockState.tryOpenExternalUrl.mockResolvedValue(true);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          requestedArtifactId={HTML_ARTIFACT.artifact.id}
          onOpenThread={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const openBrowserButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Open in browser",
    );
    expect(openBrowserButton).toBeTruthy();

    await act(async () => {
      openBrowserButton!.click();
      await Promise.resolve();
    });

    expect(mockState.createBrowserPreviewUrl).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        artifactId: HTML_ARTIFACT.artifact.id,
        version: 2,
      },
    });
    expect(mockState.tryOpenExternalUrl).toHaveBeenCalledWith(
      "https://hub.b3hub.dev:3773/api/project-hub/artifacts/preview/mobile-signed-token.sig",
      "artifact-preview",
    );

    // Open the full-screen expanded reader modal and close it cleanly.
    expect(container.querySelector('[data-rn="modal"]')).toBeNull();
    const expandButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Expand",
    );
    expect(expandButton).toBeTruthy();
    await act(async () => {
      expandButton!.click();
    });

    const modal = container.querySelector('[data-rn="modal"]');
    expect(modal).not.toBeNull();
    const closeButton = Array.from(modal!.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Close",
    );
    expect(closeButton).toBeTruthy();
    await act(async () => {
      closeButton!.click();
    });
    expect(container.querySelector('[data-rn="modal"]')).toBeNull();
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});
