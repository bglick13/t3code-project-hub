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
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { attachmentFileExtension, createPendingAttachmentId } from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { MAX_ARTIFACT_BYTES } from "../../../projectHub/ProjectArtifactService.ts";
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
  [workerA, shell(workerA)],
]);

const threadScope = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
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
});

/** An outside MCP client such as a claude.ai connector, approved at `access`. */
const clientScope = (access: AuthMcpClientAccess): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENV,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1_700_000_000_000,
  requestNamespace: `access:client:${access}`,
  projectHubEnabled: true,
  thread: undefined,
  client: { sessionId: `oauth-${access}`, label: "Cloud agent", access, linked: false },
});

const fullClient = clientScope("full-access");

const launched: Array<ProjectId> = [];
const launchedCoordinator = ThreadId.make("thread:access-launched-coordinator");

const makeEnv = (rootDir: string) => {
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
  return McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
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

/** Stores bytes the way a finished `t3_attachment_prepare_upload` upload does. */
const storeUpload = (name: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const extension = attachmentFileExtension(name);
    const attachmentId = createPendingAttachmentId(extension);
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(path.join(config.attachmentsDir, `${attachmentId}${extension}`), bytes);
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
          const handoffId = yield* storeUpload("handoff.md", new TextEncoder().encode(handoff));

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
  "artifact content comes from exactly one of content, an uploaded attachment, or a local file a thread here names",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-artifact-files-" });
        const localFile = path.join(rootDir, "spec.md");
        yield* fs.writeFileString(localFile, "# Spec from disk\n");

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

          const fromDisk = ok<{ readonly content: { readonly content: string } }>(
            yield* publish(threadScope(workerA), { sourcePath: localFile }),
          );
          expect(fromDisk.content.content).toBe("# Spec from disk\n");

          // A client elsewhere cannot make this server read its files.
          denied(
            yield* publish(fullClient, { sourcePath: localFile }),
            "capability_denied",
            "attachmentId",
          );
          denied(
            yield* publish(threadScope(workerA), { sourcePath: "relative/spec.md" }),
            "invalid_request",
            "absolute",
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

          const binaryId = yield* storeUpload("logo.png", new Uint8Array([0x89, 0x50, 0xff, 0xfe]));
          denied(
            yield* publish(fullClient, { attachmentId: binaryId }),
            "invalid_request",
            "UTF-8",
          );
          const hugeId = yield* storeUpload(
            "huge.md",
            new Uint8Array(MAX_ARTIFACT_BYTES + 1).fill(0x61),
          );
          denied(
            yield* publish(fullClient, { attachmentId: hugeId }),
            "invalid_request",
            `${MAX_ARTIFACT_BYTES}`,
          );

          const uploadId = yield* storeUpload("notes.md", new TextEncoder().encode("# Notes\n"));
          const fromUpload = ok<{ readonly content: { readonly content: string } }>(
            yield* publish(fullClient, { attachmentId: uploadId }),
          );
          expect(fromUpload.content.content).toBe("# Notes\n");
        }).pipe(Effect.provide(makeEnv(rootDir)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
