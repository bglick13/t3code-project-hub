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
import * as Cause from "effect/Cause";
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
  content: "<!doctype html><html><body><h1>Mobile Chart v2</h1></body></html>",
};

const HTML_ARTIFACT_V1: ProjectArtifactContent = {
  artifact: HTML_ARTIFACT.artifact,
  version: {
    ...HTML_ARTIFACT.version,
    id: "ver-mobile-html-1",
    version: 1,
    sha256: "sha-mobile-1",
    changeNote: "Initial charts",
  },
  content: "<!doctype html><html><body><h1>Mobile Chart v1</h1></body></html>",
};

const mockState = vi.hoisted(() => ({
  canOpenInBrowser: true,
  httpBaseUrl: "https://hub.b3hub.dev:3773" as string | null,
  createBrowserPreviewUrl: vi.fn(),
  tryOpenExternalUrl: vi.fn(),
  dialogAlert: vi.fn(),
  versions: [] as Array<ProjectArtifactContent["version"]>,
  readVersionOverride: null as
    | ((input: { readonly version?: number }) => Promise<
        | {
            readonly _tag: "Success";
            readonly value: ProjectArtifactContent;
          }
        | {
            readonly _tag: "Failure";
            readonly cause: Cause.Cause<unknown>;
          }
      >)
    | null,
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

vi.mock("../ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <div data-testid="mobile-spinner" />,
}));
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
  runAtomCommand: async (
    _registry: unknown,
    command: { readonly __kind?: string },
    payload?: { readonly input?: { readonly version?: number } },
  ) => {
    if (command?.__kind === "read") {
      if (mockState.readVersionOverride !== null) {
        return await mockState.readVersionOverride(payload?.input ?? {});
      }
      return {
        _tag: "Success" as const,
        value: payload?.input?.version === 1 ? HTML_ARTIFACT_V1 : HTML_ARTIFACT,
      };
    }
    if (command?.__kind === "history") {
      return { _tag: "Success" as const, value: { versions: mockState.versions } };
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

function resetMocks() {
  mockState.canOpenInBrowser = true;
  mockState.httpBaseUrl = "https://hub.b3hub.dev:3773";
  mockState.versions = [HTML_ARTIFACT.version];
  mockState.readVersionOverride = null;
  mockState.createBrowserPreviewUrl.mockReset();
  mockState.tryOpenExternalUrl.mockReset();
  mockState.dialogAlert.mockReset();
}

it("opens HTML artifacts in the device browser via signed preview URL and renders a single Open in browser action in the expanded modal (Nit 11)", async () => {
  resetMocks();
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

    // Open the full-screen expanded reader modal and verify only ONE Open in browser button exists.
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
    const modalOpenButtons = Array.from(modal!.querySelectorAll("button")).filter(
      (btn) => btn.textContent === "Open in browser",
    );
    expect(modalOpenButtons).toHaveLength(1);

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

it("P2-10: gates Expand and Open in browser while switching versions so stale versions cannot render or open", async () => {
  resetMocks();
  mockState.versions = [HTML_ARTIFACT.version, HTML_ARTIFACT_V1.version];
  let resolveV1!: (value: {
    readonly _tag: "Success";
    readonly value: ProjectArtifactContent;
  }) => void;
  mockState.readVersionOverride = (input) => {
    if (input.version === 1) {
      return new Promise((resolve) => {
        resolveV1 = resolve;
      });
    }
    return Promise.resolve({ _tag: "Success", value: HTML_ARTIFACT });
  };
  mockState.createBrowserPreviewUrl.mockResolvedValue({
    _tag: "Success",
    value: {
      path: "/api/project-hub/artifacts/preview/v1-signed.sig",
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

    expect(
      Array.from(container.querySelectorAll("button")).some((btn) => btn.textContent === "Expand"),
    ).toBe(true);

    // Tap v1 version chip -> while v1 is loading, Expand and Open in browser must be gated behind a spinner.
    const v1Chip = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "v1",
    );
    expect(v1Chip).toBeTruthy();
    await act(async () => {
      v1Chip!.click();
    });

    expect(container.querySelector('[data-testid="mobile-spinner"]')).not.toBeNull();
    expect(
      Array.from(container.querySelectorAll("button")).some((btn) => btn.textContent === "Expand"),
    ).toBe(false);
    expect(
      Array.from(container.querySelectorAll("button")).some(
        (btn) => btn.textContent === "Open in browser",
      ),
    ).toBe(false);

    // Once v1 finishes loading, Expand and Open in browser return and target v1.
    await act(async () => {
      resolveV1({ _tag: "Success", value: HTML_ARTIFACT_V1 });
      await Promise.resolve();
    });

    const openBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Open in browser",
    );
    expect(openBtn).toBeTruthy();
    await act(async () => {
      openBtn!.click();
      await Promise.resolve();
    });
    expect(mockState.createBrowserPreviewUrl).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        projectId: PROJECT_ID,
        artifactId: HTML_ARTIFACT.artifact.id,
        version: 1,
      },
    });
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it("P2-6: rejects spoofed or cross-origin preview paths returned by RPC without opening an external URL", async () => {
  resetMocks();
  mockState.createBrowserPreviewUrl.mockResolvedValue({
    _tag: "Success",
    value: {
      path: "https://evil.example/api/project-hub/artifacts/preview/payload.sig",
      expiresAt: "2026-12-01T12:30:00.000Z",
    },
  });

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

    const openBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Open in browser",
    );
    expect(openBtn).toBeTruthy();

    await act(async () => {
      openBtn!.click();
      await Promise.resolve();
    });

    expect(mockState.tryOpenExternalUrl).not.toHaveBeenCalled();
    expect(mockState.dialogAlert).toHaveBeenCalledWith(
      "Failed to open artifact in browser",
      "Could not resolve the preview URL for this environment.",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it("shows error and Retry button inside the expanded modal when a refresh fails and recovers on Retry", async () => {
  resetMocks();
  const HTML_ARTIFACT_V3: ProjectArtifactContent = {
    artifact: {
      ...HTML_ARTIFACT.artifact,
      currentVersion: 3,
    },
    version: {
      ...HTML_ARTIFACT.version,
      id: "ver-mobile-html-3",
      version: 3,
      sha256: "sha-mobile-3",
      changeNote: "Refreshed charts",
    },
    content: "<!doctype html><html><body><h1>Mobile Chart v3</h1></body></html>",
  };

  let failV3Once = true;
  mockState.readVersionOverride = (input) => {
    if (input.version === 3) {
      if (failV3Once) {
        failV3Once = false;
        return Promise.resolve({
          _tag: "Failure",
          cause: Cause.fail(new Error("Temporary network timeout")),
        });
      }
      return Promise.resolve({ _tag: "Success", value: HTML_ARTIFACT_V3 });
    }
    return Promise.resolve({ _tag: "Success", value: HTML_ARTIFACT });
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const onOpenThread = vi.fn();

  try {
    await act(async () => {
      root.render(
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={makeSnapshot()}
          requestedArtifactId={HTML_ARTIFACT.artifact.id}
          onOpenThread={onOpenThread}
        />,
      );
      await Promise.resolve();
    });

    // Open expanded modal while v2 is loaded.
    const expandButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Expand",
    );
    expect(expandButton).toBeTruthy();
    await act(async () => {
      expandButton!.click();
    });
    expect(container.querySelector('[data-rn="modal"]')).not.toBeNull();

    // Push a snapshot update to v3 whose first read fails while expanded modal is open.
    const updatedSnapshot: ProjectHubSnapshot = {
      ...makeSnapshot(),
      revision: 2,
      artifacts: [HTML_ARTIFACT_V3.artifact],
    };
    await act(async () => {
      root.render(
        <ProjectHubArtifactsTab
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          snapshot={updatedSnapshot}
          requestedArtifactId={HTML_ARTIFACT.artifact.id}
          onOpenThread={onOpenThread}
        />,
      );
      await Promise.resolve();
    });

    const modal = container.querySelector('[data-rn="modal"]')!;
    expect(modal).not.toBeNull();
    // Must not spin indefinitely: show error text and Retry button inside the expanded modal.
    expect(modal.querySelector('[data-testid="mobile-spinner"]')).toBeNull();
    expect(modal.textContent).toContain("Temporary network timeout");
    const retryButton = Array.from(modal.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Retry",
    );
    expect(retryButton).toBeTruthy();

    // Tap Retry inside the modal and confirm clean recovery to v3.
    await act(async () => {
      retryButton!.click();
      await Promise.resolve();
    });

    expect(modal.textContent).not.toContain("Temporary network timeout");
    expect(modal.querySelector('[data-testid="mobile-spinner"]')).toBeNull();
    const rawButton = Array.from(modal.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Raw",
    );
    expect(rawButton).toBeTruthy();
    await act(async () => {
      rawButton!.click();
    });
    expect(modal.textContent).toContain("Mobile Chart v3");
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});
