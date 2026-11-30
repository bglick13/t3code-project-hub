import {
  EnvironmentId,
  ProjectId,
  type ProjectHubSnapshot,
  type ProjectMemoryFile,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const ENV_ID = EnvironmentId.make("env-memory");
const PROJECT_ID = ProjectId.make("proj-memory");
const NOW = "2026-11-30T18:00:00.000Z";

const mockState = vi.hoisted(() => ({
  files: new Map<string, string>(),
  write: vi.fn(),
}));

function memoryFile(relPath: string, content: string, revision = 1): ProjectMemoryFile {
  return {
    projectId: PROJECT_ID,
    relPath,
    revision,
    sha256: "sha",
    byteSize: content.length,
    summary: relPath === "MEMORY.md" ? "Project memory index" : "",
    pinned: relPath === "MEMORY.md",
    updatedByThreadId: null,
    updatedByActor: "coordinator",
    updatedAt: NOW,
    content,
  };
}

// Matched by payload: importing state/server here would cycle back into this mocked module.
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    runAtomCommand: (async (
      registry: unknown,
      command: unknown,
      payload: unknown,
      options: unknown,
    ) => {
      const input = (payload as { input?: { projectId?: unknown; relPath?: unknown } } | null)
        ?.input;
      if (input?.projectId === PROJECT_ID && typeof input.relPath === "string") {
        const content = mockState.files.get(input.relPath);
        return content === undefined
          ? { _tag: "Failure", cause: new Error(`missing ${input.relPath}`) }
          : { _tag: "Success", value: memoryFile(input.relPath, content) };
      }
      return actual.runAtomCommand(
        registry as never,
        command as never,
        payload as never,
        options as never,
      );
    }) as typeof actual.runAtomCommand,
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await importOriginal()),
    useAtomCommand: ((command: unknown) => {
      if (command === serverEnvironment.projectHubMemoryWrite) return mockState.write;
      return vi.fn().mockResolvedValue({ _tag: "Success", value: undefined });
    }) as never,
  };
});

import { render } from "../../../test/render";
import "../../index.css";
import { ProjectHubMemoryTab } from "./ProjectHubMemoryTab";

function makeSnapshot(): ProjectHubSnapshot {
  const { content: _content, ...memoryMeta } = memoryFile("MEMORY.md", "");
  const { content: _decisionsContent, ...decisionsMeta } = memoryFile("decisions.md", "");
  return {
    projectId: PROJECT_ID,
    config: {
      projectId: PROJECT_ID,
      enabled: true,
      goal: "Keep memory readable",
      coordinatorThreadId: null,
      coordinatorModelSelection: null,
      workerModelPreferences: { implementation: null, review: null },
      attentionPolicy: { mode: "balanced", digestIntervalMinutes: 30 },
      dreamConfig: {
        enabled: false,
        modelSelection: null,
        idleMinutes: 30,
        minEvents: 5,
        lastDreamAt: null,
      },
      rotationConfig: {
        enabled: true,
        maxTurnsBeforeRotate: 40,
        maxHoursBeforeRotate: 24,
        lastRotatedAt: null,
        rotationCount: 0,
      },
      reviewPolicy: { maxRounds: 4, escalateUnresolvedP1: true },
      allowCrossProjectMessages: true,
      maxWakesPerHour: 50,
      inboxCoalesceMs: 1000,
      createdAt: NOW,
      updatedAt: NOW,
    },
    channels: [],
    tasks: [],
    recentPosts: [],
    memoryFiles: [memoryMeta, decisionsMeta],
    artifacts: [],
    timers: [],
    outbox: [],
    recentInbox: [],
    recentDreamRuns: [],
    circuitBreaker: {
      wakesInWindow: 0,
      maxWakesPerHour: 20,
      tripped: false,
      cooldownUntil: null,
    },
    revision: 1,
  };
}

const MEMORY_MD = [
  "# Project Memory",
  "",
  "- **Stack:** Effect and React",
  "- See [decisions](decisions.md) and [docs](https://example.com/docs).",
  "",
  "Run `vp test` before pushing.",
].join("\n");

function resetMocks() {
  mockState.files = new Map([
    ["MEMORY.md", MEMORY_MD],
    ["decisions.md", "# Decisions\n\nUse SQLite for memory."],
  ]);
  mockState.write
    .mockReset()
    .mockImplementation(async ({ input }: { input: { relPath: string; content: string } }) => {
      mockState.files.set(input.relPath, input.content);
      return { _tag: "Success", value: memoryFile(input.relPath, input.content, 2) };
    });
}

async function renderTab() {
  await page.viewport(1200, 800);
  const container = document.createElement("div");
  container.className = "flex h-[720px] w-[1080px] flex-col";
  return render(
    <ProjectHubMemoryTab environmentId={ENV_ID} projectId={PROJECT_ID} snapshot={makeSnapshot()} />,
    { container },
  );
}

it("opens a memory file as rendered Markdown and edits it in a full-height editor", async () => {
  resetMocks();
  await using screen = await renderTab();

  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();
  expect(screen.container.querySelector("strong")?.textContent).toBe("Stack:");
  expect(screen.container.textContent).not.toContain("**Stack:**");
  expect(screen.container.textContent).toContain("Project memory index");
  expect(page.getByLabelText("Memory file content").query()).toBeNull();
  await expect.element(page.getByRole("button", { name: "Pinned" })).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Edit" }));
  const editor = page.getByLabelText("Memory file content");
  await expect.element(editor).toHaveValue(MEMORY_MD);
  await expect.element(page.getByLabelText("Memory file summary")).toBeVisible();

  const pane = editor.element().parentElement!.getBoundingClientRect();
  const editorRect = editor.element().getBoundingClientRect();
  expect(editorRect.bottom).toBeGreaterThan(pane.bottom - 2);
  expect(editorRect.height).toBeGreaterThan(pane.height * 0.75);

  await userEvent.fill(editor, "# Discarded");
  await userEvent.click(page.getByRole("button", { name: "Cancel" }));
  await expect.element(page.getByRole("heading", { name: "Project Memory" })).toBeVisible();
  expect(mockState.write).not.toHaveBeenCalled();

  await userEvent.click(page.getByRole("button", { name: "Edit" }));
  await expect.element(page.getByLabelText("Memory file content")).toHaveValue(MEMORY_MD);
  await userEvent.fill(page.getByLabelText("Memory file content"), "# Updated memory");
  await userEvent.click(page.getByRole("button", { name: "Save" }));

  await expect.element(page.getByRole("heading", { name: "Updated memory" })).toBeVisible();
  expect(page.getByLabelText("Memory file content").query()).toBeNull();
  expect(mockState.write).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        relPath: "MEMORY.md",
        content: "# Updated memory",
        expectedRevision: 1,
      }),
    }),
  );
});

it("opens relative links to other memory files inside the tab", async () => {
  resetMocks();
  const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    await using screen = await renderTab();

    await userEvent.click(page.getByRole("link", { name: "decisions" }));
    await expect.element(page.getByRole("heading", { name: "Decisions" })).toBeVisible();
    expect(screen.container.textContent).toContain("Use SQLite for memory.");
    expect(openSpy).not.toHaveBeenCalled();
    expect(screen.container.querySelector('a[href="https://example.com/docs"]')).toBeNull();
  } finally {
    openSpy.mockRestore();
  }
});
