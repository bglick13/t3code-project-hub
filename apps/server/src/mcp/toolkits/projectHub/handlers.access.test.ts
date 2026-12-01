import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type AuthMcpClientAccess,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Upload from "../../../assets/AttachmentUpload.ts";
import { attachmentFileExtension, createPendingAttachmentId } from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { MAX_ARTIFACT_BYTES } from "../../../projectHub/ProjectArtifactService.ts";
import * as ProjectHubConfigService from "../../../projectHub/ProjectHubConfigService.ts";
import { ProjectHubStorageError } from "../../../projectHub/ProjectHubErrors.ts";
import * as ProjectHubLayer from "../../../projectHub/ProjectHubLayer.ts";
import * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as ProjectHubHandlers from "./handlers.ts";
import { ProjectHubToolkit } from "./tools.ts";

const isFailure = Schema.is(OrchestratorMcpFailure);

const ENV = EnvironmentId.make("env-hub-access");
const projA = ProjectId.make("proj-access-a");
const projB = ProjectId.make("proj-access-b");
const projC = ProjectId.make("proj-access-c");
const projNoHub = ProjectId.make("proj-access-no-hub");
const knownProjects = new Set<string>([projA, projB, projC, projNoHub]);

const coordA = ThreadId.make("thread:access-coord-a");
const coordAAuto = ThreadId.make("thread:access-coord-a-auto");
const coordAPlan = ThreadId.make("thread:access-coord-a-plan");
const workerA = ThreadId.make("thread:access-worker-a");

const shell = (
  id: ThreadId,
  modes: Partial<Pick<OrchestrationV2ThreadShell, "runtimeMode" | "interactionMode">> = {},
): OrchestrationV2ThreadShell => ({
  ...McpToolAccessTestkit.liveThreadShell(id, modes),
  projectId: projA,
  providerInstanceId: ProviderInstanceId.make("antigravity"),
  title: id,
});

const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
  [coordA, shell(coordA)],
  [coordAAuto, shell(coordAAuto, { runtimeMode: "auto", interactionMode: "default" })],
  [coordAPlan, shell(coordAPlan, { runtimeMode: "full-access", interactionMode: "plan" })],
  [workerA, shell(workerA)],
]);

const threadScope = (
  threadId: ThreadId,
  extra: Partial<McpInvocationContext.McpInvocationScope> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENV,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1_700_000_000_000,
  requestNamespace: `access:${threadId}`,
  projectHubEnabled: true,
  thread: {
    threadId,
    providerSessionId: `sess:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("antigravity"),
  },
  client: undefined,
  ...extra,
});

/** An outside MCP client such as a claude.ai connector, approved at `access`. */
const clientScope = (
  access: AuthMcpClientAccess,
  sessionSuffix: string = access,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENV,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1_700_000_000_000,
  requestNamespace: `access:client:${sessionSuffix}`,
  projectHubEnabled: true,
  thread: undefined,
  client: { sessionId: `oauth-${sessionSuffix}`, label: "Cloud agent", access, linked: false },
});

const fullClient = clientScope("full-access");
const otherFullClient = clientScope("full-access", "full-access-other");

const launched: Array<ProjectId> = [];
const launchedCoordinator = ThreadId.make("thread:access-launched-coordinator");

const makeEnv = (rootDir: string, options?: { readonly handlersFs?: FileSystem.FileSystem }) => {
  const projectServiceMock = Layer.mock(ProjectService.ProjectService)({
    getById: (id) =>
      Effect.succeed(
        knownProjects.has(id)
          ? Option.some({
              id,
              title: `Project ${id}`,
              workspaceRoot: `/repos/${id}`,
              deletedAt: null,
              defaultModelSelection: {
                instanceId: ProviderInstanceId.make("antigravity"),
                model: "gemini-4-neon",
              },
            } as never)
          : Option.none(),
      ),
    listShells: () => Effect.succeed([] as never),
  });
  const threadLaunchMock = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: (input) => {
      launched.push(input.projectId);
      return Effect.succeed({
        threadId: launchedCoordinator,
        projectId: input.projectId,
        modelSelection: input.modelSelection,
        runId: null,
        status: null,
      } as never);
    },
  });
  const handlersLayer =
    options?.handlersFs === undefined
      ? McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer)
      : McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, options.handlersFs)),
        );
  return handlersLayer.pipe(
    Layer.provideMerge(
      ProjectHubLayer.layerTest(rootDir).pipe(
        Layer.provide(Layer.mergeAll(projectServiceMock, threadLaunchMock)),
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        projectServiceMock,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
        }),
        ServerConfig.layerTest(rootDir, { prefix: "t3-hub-access-config-" }),
        NodeCrypto.layer,
      ),
    ),
  );
};

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  tool: "project_hub" | "project_memory" | "project_artifact" | "project_board",
  params: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const toolkit = yield* ProjectHubToolkit;
    return yield* toolkit.handle(tool, params as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((chunk) => chunk[0]!),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    );
  });

const ok = <A>(result: { readonly isFailure: boolean; readonly result: unknown }): A => {
  expect(result.isFailure, JSON.stringify(result.result)).toBe(false);
  return result.result as A;
};

const denied = (
  result: { readonly isFailure: boolean; readonly result: unknown },
  code: string,
  messagePart?: string,
) => {
  expect(result.isFailure, JSON.stringify(result.result)).toBe(true);
  expect(isFailure(result.result), JSON.stringify(result.result)).toBe(true);
  if (!isFailure(result.result)) return;
  expect(result.result.code).toBe(code);
  if (messagePart !== undefined) expect(result.result.message).toContain(messagePart);
};

/** Stores bytes the way a finished `t3_attachment_prepare_upload` upload does, bound to `ownerScope`. */
const storeUpload = (
  ownerScope: McpInvocationContext.McpInvocationScope,
  name: string,
  bytes: Uint8Array,
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const nowMs = yield* Clock.currentTimeMillis;
    const extension = attachmentFileExtension(name);
    const attachmentId = createPendingAttachmentId(extension);
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(path.join(config.attachmentsDir, `${attachmentId}${extension}`), bytes);
    Upload.recordPendingUploadOwner({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
      owner: McpInvocationContext.pendingUploadOwner(ownerScope),
      nowMs,
    });
    return attachmentId;
  });

it.effect(
  "an MCP client creates, reads and configures a Hub; a Coordinator reaches the Hub it bootstrapped; workers and narrowed callers stay out",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-access-" });

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });

          // The directory is readable by anyone.
          for (const scope of [fullClient, clientScope("read-only"), threadScope(workerA)]) {
            ok(yield* call(scope, "project_hub", { action: "list_hubs" }));
          }

          // A large handoff document arrives as an upload and lands byte for byte.
          const handoff = `# Handoff\n${"Decisions and context. ".repeat(12_000)}\nEnd — ünïcødé.\n`;
          const handoffId = yield* storeUpload(
            fullClient,
            "handoff.md",
            new TextEncoder().encode(handoff),
          );

          // A narrowed client cannot create a Hub: its Coordinator runs at full access.
          denied(
            yield* call(clientScope("auto"), "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
            }),
            "capability_denied",
            "full-access",
          );

          const bootstrap = ok<{
            readonly bootstrap: {
              readonly config: {
                readonly coordinatorThreadId: string | null;
                readonly allowCrossProjectMessages: boolean;
              };
              readonly publishedArtifacts: ReadonlyArray<{ readonly slug: string }>;
              readonly handoffEvent: { readonly kind: string } | null;
              readonly channels?: ReadonlyArray<{ readonly name: string }>;
            };
          }>(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
              goal: "Gamma",
              channels: ["friction"],
              artifacts: [{ slug: "handoff", title: "Handoff", attachmentId: handoffId }],
              createCoordinatorThread: false,
              handoffPrompt: "Read the handoff artifact and plan the first week.",
            }),
          ).bootstrap;
          expect(bootstrap.config.coordinatorThreadId).toBeNull();
          expect(bootstrap.config.allowCrossProjectMessages).toBe(true);
          expect(bootstrap.publishedArtifacts.map((a) => a.slug)).toEqual(["handoff"]);
          // The client is the user, not another project: its handoff is a plain wake.
          expect(bootstrap.handoffEvent?.kind).toBe("manual_wake");
          expect(bootstrap.channels?.map((c) => c.name)).toEqual(
            expect.arrayContaining(["general", "tasks", "friction"]),
          );
          expect(launched).toEqual([]);

          // The client reads back what it seeded before anything runs.
          const read = ok<{ readonly content: { readonly content: string } }>(
            yield* call(fullClient, "project_artifact", {
              action: "read",
              projectId: projC,
              artifactIdOrSlug: "handoff",
            }),
          );
          expect(read.content.content).toBe(handoff);
          const status = ok<{ readonly pendingInboxCount: number }>(
            yield* call(fullClient, "project_hub", { action: "status", projectId: projC }),
          );
          expect(status.pendingInboxCount).toBe(1);

          // It configures the Hub, then starts the Coordinator.
          ok(
            yield* call(fullClient, "project_hub", {
              action: "update_config",
              projectId: projC,
              nightlyDreamTime: "04:30",
            }),
          );
          ok(
            yield* call(fullClient, "project_hub", {
              action: "schedule_timer",
              projectId: projC,
              title: "Check in",
              promptHint: "Review progress",
              schedule: { type: "once", runAt: "2099-01-01T00:00:00.000Z" },
            }),
          );
          const started = ok<{ readonly config: { readonly coordinatorThreadId: string | null } }>(
            yield* call(fullClient, "project_hub", {
              action: "start_coordinator",
              projectId: projC,
            }),
          );
          expect(started.config.coordinatorThreadId).toBe(launchedCoordinator);
          ok(
            yield* call(fullClient, "project_hub", {
              action: "start_coordinator",
              projectId: projC,
            }),
          );
          expect(launched).toEqual([projC]);

          // A narrowed or read-only client reads but cannot change the Hub's schedule.
          ok(
            yield* call(clientScope("auto"), "project_hub", {
              action: "list_timers",
              projectId: projC,
            }),
          );
          denied(
            yield* call(clientScope("auto"), "project_hub", {
              action: "trigger_dream",
              projectId: projC,
            }),
            "capability_denied",
          );
          denied(
            yield* call(clientScope("read-only"), "project_hub", {
              action: "update_config",
              projectId: projC,
              nightlyDreamTime: "05:00",
            }),
            "capability_denied",
          );

          // Re-bootstrapping an existing Hub stays refused, and says what to use instead.
          denied(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
            }),
            "invalid_request",
            "update_config",
          );

          // A Coordinator bootstraps another project and can then read and configure it.
          ok(
            yield* call(threadScope(coordA), "project_hub", {
              action: "bootstrap_project",
              projectId: projB,
              goal: "Beta",
              createCoordinatorThread: false,
            }),
          );
          for (const [tool, params] of [
            ["project_hub", { action: "status" }],
            ["project_hub", { action: "list_timers" }],
            ["project_hub", { action: "update_config", dreamConfig: { enabled: false } }],
            ["project_memory", { action: "read" }],
            ["project_memory", { action: "append", relPath: "MEMORY.md", text: "Seeded." }],
            ["project_artifact", { action: "list" }],
            ["project_board", { action: "channels" }],
          ] as const) {
            ok(yield* call(threadScope(coordA), tool, { ...params, projectId: projB }));
          }
          expect((yield* hub.getConfig(projB))?.dreamConfig.enabled).toBe(false);
          // Board changes there go through its Coordinator.
          denied(
            yield* call(threadScope(coordA), "project_board", {
              action: "post",
              projectId: projB,
              body: "Hello",
            }),
            "capability_denied",
            "message_project",
          );

          // A Coordinator below full access, and any worker, keep to their own Hub.
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordAAuto });
          denied(
            yield* call(threadScope(coordAAuto), "project_hub", {
              action: "status",
              projectId: projB,
            }),
            "capability_denied",
            "full-access",
          );
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });
          denied(
            yield* call(threadScope(workerA), "project_memory", {
              action: "read",
              projectId: projB,
            }),
            "capability_denied",
            "Ask your Coordinator",
          );
          denied(
            yield* call(threadScope(workerA), "project_hub", {
              action: "schedule_timer",
              title: "Nope",
              promptHint: "Nope",
              schedule: { type: "once", runAt: "2099-01-01T00:00:00.000Z" },
            }),
            "capability_denied",
            "@coordinator",
          );

          // A project with no Hub says how to get one; an unknown one points at linked environments.
          denied(
            yield* call(fullClient, "project_hub", { action: "status", projectId: projNoHub }),
            "invalid_request",
            "bootstrap_project",
          );
          denied(
            yield* call(fullClient, "project_hub", {
              action: "status",
              projectId: ProjectId.make("proj-elsewhere"),
            }),
            "invalid_request",
            "environmentId",
          );
        }).pipe(Effect.provide(makeEnv(rootDir)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "artifact content restricts sourcePath to a local full-access Coordinator, preserves UTF-8 BOM, enforces upload ownership/consumption, and rejects growing files",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-artifact-files-" });
        const localFile = path.join(rootDir, "spec.md");
        const bomBytes = new Uint8Array([
          0xef,
          0xbb,
          0xbf,
          ...new TextEncoder().encode("# Spec from disk\n"),
        ]);
        yield* fs.writeFile(localFile, bomBytes);

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });
          const publish = (scope: McpInvocationContext.McpInvocationScope, extra: object) =>
            call(scope, "project_artifact", {
              action: "publish",
              projectId: projA,
              slug: "doc",
              title: "Doc",
              kind: "markdown",
              ...extra,
            });

          // Full-access local Coordinator can pass sourcePath, and UTF-8 BOM is preserved byte-for-byte.
          const fromDisk = ok<{ readonly content: { readonly content: string } }>(
            yield* publish(threadScope(coordA), { sourcePath: localFile }),
          );
          expect(fromDisk.content.content).toBe("\uFEFF# Spec from disk\n");
          expect(Array.from(new TextEncoder().encode(fromDisk.content.content))).toEqual(
            Array.from(bomBytes),
          );

          // Workers, narrowed Coordinators, policy-capped Coordinators, and outside clients cannot use sourcePath.
          denied(
            yield* publish(threadScope(workerA), { sourcePath: localFile }),
            "capability_denied",
            "Coordinator",
          );
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordAAuto });
          denied(
            yield* publish(threadScope(coordAAuto), { sourcePath: localFile }),
            "capability_denied",
            "full-access",
          );
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordAPlan });
          denied(
            yield* publish(threadScope(coordAPlan), { sourcePath: localFile }),
            "capability_denied",
            "full-access",
          );
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });
          denied(
            yield* publish(threadScope(coordA, { runtimeModeCeiling: "auto" }), {
              sourcePath: localFile,
            }),
            "capability_denied",
            "full-access",
          );
          denied(
            yield* publish(fullClient, { sourcePath: localFile }),
            "capability_denied",
            "attachmentId",
          );
          denied(
            yield* publish(threadScope(coordA), { sourcePath: "relative/spec.md" }),
            "invalid_request",
            "absolute",
          );
          denied(
            yield* publish(threadScope(coordA), { sourcePath: rootDir }),
            "invalid_request",
            "not a file",
          );
          denied(
            yield* publish(fullClient, { content: "# Inline", attachmentId: "pending-x" }),
            "invalid_request",
            "exactly one",
          );
          denied(yield* publish(fullClient, {}), "invalid_request", "exactly one");
          denied(
            yield* publish(fullClient, {
              attachmentId: createPendingAttachmentId(".md"),
            }),
            "invalid_request",
            "t3_attachment_prepare_upload",
          );

          const binaryId = yield* storeUpload(
            fullClient,
            "logo.png",
            new Uint8Array([0x89, 0x50, 0xff, 0xfe]),
          );
          denied(
            yield* publish(fullClient, { attachmentId: binaryId }),
            "invalid_request",
            "UTF-8",
          );
          const hugeId = yield* storeUpload(
            fullClient,
            "huge.md",
            new Uint8Array(MAX_ARTIFACT_BYTES + 1).fill(0x61),
          );
          denied(
            yield* publish(fullClient, { attachmentId: hugeId }),
            "invalid_request",
            `${MAX_ARTIFACT_BYTES}`,
          );

          // Pending upload ownership: another caller cannot hijack fullClient's pending upload.
          const uploadId = yield* storeUpload(fullClient, "notes.md", bomBytes);
          denied(
            yield* publish(otherFullClient, { attachmentId: uploadId }),
            "invalid_request",
            "owned by this caller",
          );
          denied(
            yield* publish(threadScope(coordA), { attachmentId: uploadId }),
            "invalid_request",
            "owned by this caller",
          );

          // Owner succeeds with BOM preserved, and the pending upload is consumed so replay fails.
          const fromUpload = ok<{ readonly content: { readonly content: string } }>(
            yield* publish(fullClient, { attachmentId: uploadId }),
          );
          expect(fromUpload.content.content).toBe("\uFEFF# Spec from disk\n");
          denied(
            yield* publish(fullClient, { attachmentId: uploadId }),
            "invalid_request",
            "owned by this caller",
          );
        }).pipe(Effect.provide(makeEnv(rootDir)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("bounded fd read rejects a file that grows beyond MAX_ARTIFACT_BYTES after fstat", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-hub-growing-file-" });
      const growingFile = path.join(rootDir, "growing.md");
      yield* realFs.writeFileString(growingFile, "small\n");

      const lyingFs = FileSystem.makeNoop({
        ...realFs,
        open: (filePath, options) =>
          realFs.open(filePath, options).pipe(
            Effect.map((file) => {
              if (filePath !== growingFile) return file;
              let emitted = 0;
              const readAlloc: FileSystem.File["readAlloc"] = (size) => {
                if (emitted > MAX_ARTIFACT_BYTES) return Effect.succeedNone;
                const count = Number(size);
                emitted += count;
                return Effect.succeedSome(new Uint8Array(count).fill(0x61));
              };
              return new Proxy(file, {
                get(target, prop, receiver) {
                  if (prop === "readAlloc") return readAlloc;
                  const value: unknown = Reflect.get(target, prop, receiver);
                  return typeof value === "function" ? value.bind(target) : value;
                },
              });
            }),
          ),
      });

      const envWithLyingFs = makeEnv(rootDir, { handlersFs: lyingFs });

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });
        yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });
        denied(
          yield* call(threadScope(coordA), "project_artifact", {
            action: "publish",
            projectId: projA,
            slug: "growing",
            title: "Growing",
            kind: "markdown",
            sourcePath: growingFile,
          }),
          "invalid_request",
          `${MAX_ARTIFACT_BYTES}`,
        );
      }).pipe(Effect.provide(envWithLyingFs));
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "bootstrap_project replays committed dedupeKey receipts after uploads are consumed or source files are deleted, while still enforcing authorization first",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-bootstrap-replay-" });
        const sourceFile = path.join(rootDir, "handoff.md");
        yield* fs.writeFileString(sourceFile, "# Coordinator Handoff\n");

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });
          yield* hub.updateConfig({ projectId: projA, coordinatorThreadId: coordA });

          // 1. Client bootstraps projC with attachmentId + dedupeKey; upload is consumed on commit.
          const uploadId = yield* storeUpload(
            fullClient,
            "handoff.md",
            new TextEncoder().encode("# Client Handoff\n"),
          );
          const first = ok<{
            readonly bootstrap: { readonly config: { readonly projectId: string } };
          }>(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
              goal: "Gamma",
              dedupeKey: "replay-client-1",
              createCoordinatorThread: false,
              artifacts: [{ slug: "handoff", title: "Handoff", attachmentId: uploadId }],
            }),
          );
          expect(first.bootstrap.config.projectId).toBe(projC);

          // Retry with the same dedupeKey succeeds even though uploadId is already consumed/gone.
          const replayed = ok<{
            readonly bootstrap: { readonly config: { readonly projectId: string } };
          }>(
            yield* call(fullClient, "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
              goal: "Gamma",
              dedupeKey: "replay-client-1",
              createCoordinatorThread: false,
              artifacts: [{ slug: "handoff", title: "Handoff", attachmentId: uploadId }],
            }),
          );
          expect(replayed.bootstrap.config.projectId).toBe(projC);

          // Unauthorized callers are still denied before any receipt lookup.
          denied(
            yield* call(clientScope("auto"), "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
              dedupeKey: "replay-client-1",
            }),
            "capability_denied",
          );
          denied(
            yield* call(threadScope(workerA), "project_hub", {
              action: "bootstrap_project",
              projectId: projC,
              dedupeKey: "replay-client-1",
            }),
            "capability_denied",
          );

          // 2. Coordinator bootstraps projB with sourcePath + dedupeKey, then deletes local file.
          ok(
            yield* call(threadScope(coordA), "project_hub", {
              action: "bootstrap_project",
              projectId: projB,
              goal: "Beta",
              dedupeKey: "replay-coord-1",
              createCoordinatorThread: false,
              artifacts: [{ slug: "handoff", title: "Handoff", sourcePath: sourceFile }],
            }),
          );
          yield* fs.remove(sourceFile);
          const coordReplayed = ok<{
            readonly bootstrap: { readonly config: { readonly projectId: string } };
          }>(
            yield* call(threadScope(coordA), "project_hub", {
              action: "bootstrap_project",
              projectId: projB,
              goal: "Beta",
              dedupeKey: "replay-coord-1",
              createCoordinatorThread: false,
              artifacts: [{ slug: "handoff", title: "Handoff", sourcePath: sourceFile }],
            }),
          );
          expect(coordReplayed.bootstrap.config.projectId).toBe(projB);
        }).pipe(Effect.provide(makeEnv(rootDir)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("legacy unbound peer links fail closed for privileged Hub control and bootstrap", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-legacy-peer-" });
      const legacyPeerScope: McpInvocationContext.McpInvocationScope = {
        environmentId: ENV,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1_700_000_000_000,
        requestNamespace: "access:legacy-peer",
        projectHubEnabled: true,
        thread: undefined,
        client: {
          sessionId: "legacy-peer-session",
          label: "Legacy Peer",
          access: "full-access",
          linked: true,
        },
      };

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });

        denied(
          yield* call(legacyPeerScope, "project_hub", {
            action: "update_config",
            projectId: projA,
            nightlyDreamTime: "04:00",
          }),
          "capability_denied",
          "verified environmentId",
        );
        denied(
          yield* call(legacyPeerScope, "project_hub", {
            action: "start_coordinator",
            projectId: projA,
          }),
          "capability_denied",
          "verified environmentId",
        );
        denied(
          yield* call(legacyPeerScope, "project_hub", {
            action: "bootstrap_project",
            projectId: projB,
            goal: "Beta",
          }),
          "capability_denied",
          "verified environmentId",
        );
      }).pipe(Effect.provide(makeEnv(rootDir)));
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "startCoordinator serializes against concurrent disable and adopts a launched thread after config-save failure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-start-race-" });
        const launchStarted = yield* Deferred.make<void>();
        const releaseLaunch = yield* Deferred.make<void>();
        let launchCount = 0;
        let failNextUpdateExisting = false;

        const projectServiceMock = Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              knownProjects.has(id)
                ? Option.some({
                    id,
                    title: `Project ${id}`,
                    workspaceRoot: `/repos/${id}`,
                    deletedAt: null,
                    defaultModelSelection: {
                      instanceId: ProviderInstanceId.make("antigravity"),
                      model: "gemini-4-neon",
                    },
                  } as never)
                : Option.none(),
            ),
          listShells: () => Effect.succeed([] as never),
        });
        const controlledLaunchMock = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Effect.gen(function* () {
              launchCount += 1;
              const num = launchCount;
              if (num === 1) {
                yield* Deferred.succeed(launchStarted, undefined);
                yield* Deferred.await(releaseLaunch);
              }
              return {
                threadId: ThreadId.make(`thread:coord-launch-${num}`),
                projectId: input.projectId,
                modelSelection: input.modelSelection,
                runId: null,
                status: null,
              } as never;
            }),
        });

        const baseHubLayer = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provide(Layer.mergeAll(projectServiceMock, controlledLaunchMock)),
        );
        const flakyConfigLayer = Layer.effect(
          ProjectHubConfigService.ProjectHubConfigService,
          Effect.gen(function* () {
            const real = yield* ProjectHubConfigService.ProjectHubConfigService;
            return ProjectHubConfigService.ProjectHubConfigService.of({
              ...real,
              updateExisting: (input) =>
                failNextUpdateExisting
                  ? Effect.suspend(() => {
                      failNextUpdateExisting = false;
                      return Effect.fail(
                        new ProjectHubStorageError({
                          operation: "config.updateExisting.simulated",
                          cause: new Error("transient sqlite busy"),
                        }),
                      );
                    })
                  : real.updateExisting(input),
            });
          }),
        );
        const overriddenConfigLayer = flakyConfigLayer.pipe(Layer.provide(baseHubLayer));
        const testLayer = Layer.fresh(ProjectHubService.layer).pipe(
          Layer.provide(
            Layer.mergeAll(
              baseHubLayer,
              overriddenConfigLayer,
              projectServiceMock,
              controlledLaunchMock,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          yield* hub.enable({ projectId: projA, goal: "Alpha", createCoordinatorThread: false });

          // 1. Concurrent disable while startCoordinator holds the project lock:
          // startCoordinator fails config-save once, disable wins the lock next, and a retry sees disabled.
          failNextUpdateExisting = true;
          const startFiber = yield* Effect.forkChild(
            hub.startCoordinator({ projectId: projA }).pipe(Effect.result),
          );
          yield* Deferred.await(launchStarted);
          const disableFiber = yield* Effect.forkChild(
            hub.updateConfig({ projectId: projA, enabled: false }),
          );
          yield* Deferred.succeed(releaseLaunch, undefined);

          const startOutcome = yield* Fiber.join(startFiber);
          expect(startOutcome._tag, JSON.stringify(startOutcome)).toBe("Failure");
          yield* Fiber.join(disableFiber);

          const afterDisable = yield* hub.getConfig(projA);
          expect(afterDisable?.enabled).toBe(false);
          expect(afterDisable?.coordinatorThreadId).toBeNull();

          // Calling startCoordinator while disabled fails with ProjectHubNotEnabledError and does NOT re-enable!
          const whileDisabled = yield* hub.startCoordinator({ projectId: projA }).pipe(Effect.flip);
          expect(whileDisabled._tag).toBe("ProjectHubNotEnabledError");
          expect((yield* hub.getConfig(projA))?.enabled).toBe(false);
          expect(launchCount).toBe(1);

          // 2. Re-enable without launching a second thread, then retry startCoordinator:
          // it adopts the previously launched thread (thread:coord-launch-1) without launching a duplicate!
          yield* hub.updateConfig({ projectId: projA, enabled: true });
          const recovered = yield* hub.startCoordinator({ projectId: projA });
          expect(recovered.coordinatorThreadId).toBe(ThreadId.make("thread:coord-launch-1"));
          expect(launchCount).toBe(1);
        }).pipe(Effect.provide(testLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
