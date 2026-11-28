import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeOS from "node:os";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectHubDb from "../../../projectHub/ProjectHubDb.ts";
import * as ProjectHubLayer from "../../../projectHub/ProjectHubLayer.ts";
import * as ProjectHubService from "../../../projectHub/ProjectHubService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as ProjectHubHandlers from "./handlers.ts";
import { ProjectHubToolkit } from "./tools.ts";

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

const makeTestLayer = (
  projectId: ProjectId,
  threadId: ThreadId,
  suffix: string,
  options?: { readonly linkOrigin?: OrchestrationV2LinkOrigin },
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-project-hub-mcp-${suffix}`);
      const mockShell: OrchestrationV2ThreadShell = {
        ...McpToolAccessTestkit.liveThreadShell(threadId),
        projectId,
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        title: "Worker Thread",
        ...(options?.linkOrigin === undefined ? {} : { linkOrigin: options.linkOrigin }),
      };

      const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(mockShell),
      });

      const base = Layer.mergeAll(
        ProjectHubLayer.layerTest(rootDir),
        mockThreads,
        NodeCrypto.layer,
      );
      return McpToolAccess.HandlersLayer.layer(ProjectHubHandlers.layer).pipe(
        Layer.provideMerge(base),
      );
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

it.effect(
  "MCP project_memory, project_artifact, project_board, and project_hub tools work end-to-end",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-mcp-1");
      const threadId = ThreadId.make("thread-mcp-1");
      const env = makeTestLayer(projectId, threadId, "e2e-1");

      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env-1"),
        capabilities: new Set(["orchestration"]),
        issuedAt: 1_700_000_000_000,
        requestNamespace: "test",
        projectHubEnabled: true,
        thread: {
          threadId,
          providerSessionId: "sess-1",
          providerInstanceId: ProviderInstanceId.make("antigravity"),
        },
        client: undefined,
      };

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;

        yield* hub.enable({ projectId, goal: "Verify MCP tools", createCoordinatorThread: false });

        const [memWrite] = yield* toolkit
          .handle("project_memory", {
            action: "write",
            relPath: "topics/mcp.md",
            content: "# MCP Integration\nProvider-agnostic tools.",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(memWrite?.isFailure, JSON.stringify(memWrite)).toBe(false);

        const [memSearch] = yield* toolkit
          .handle("project_memory", {
            action: "search",
            query: "Provider-agnostic",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(memSearch?.isFailure).toBe(false);
        if (memSearch && !memSearch.isFailure) {
          const searchResult = memSearch.result as {
            readonly hits?: ReadonlyArray<{ readonly relPath: string }>;
          };
          expect(searchResult.hits?.some((h) => h.relPath === "topics/mcp.md")).toBe(true);
        }

        const [artPub] = yield* toolkit
          .handle("project_artifact", {
            action: "publish",
            slug: "mcp-design",
            title: "MCP Design",
            kind: "markdown",
            content: "# MCP Design v1",
            pinned: true,
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(artPub?.isFailure).toBe(false);

        const [taskCreate] = yield* toolkit
          .handle("project_board", {
            action: "create_task",
            title: "Verify board claim over MCP",
            labels: ["mcp"],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(taskCreate?.isFailure).toBe(false);

        const [claimed] = yield* toolkit
          .handle("project_board", {
            action: "claim_task",
            labels: ["mcp"],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(claimed?.isFailure).toBe(false);
        if (claimed && !claimed.isFailure) {
          const claimResult = claimed.result as {
            readonly claim?: {
              readonly task: { readonly id: string };
              readonly leaseToken: string;
            } | null;
          };
          if (claimResult.claim) {
            const [done] = yield* toolkit
              .handle("project_board", {
                action: "complete_task",
                taskId: claimResult.claim.task.id,
                leaseToken: claimResult.claim.leaseToken,
                resultSummary: "Verified via MCP",
              })
              .pipe(Stream.unwrap, Stream.runCollect);
            expect(done?.isFailure).toBe(false);
          }
        }

        const [notified] = yield* toolkit
          .handle("project_hub", {
            action: "notify_user",
            level: "attention",
            title: "MCP verified",
            body: "All 4 Project Hub MCP tools passed.",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(notified?.isFailure).toBe(false);

        yield* hub.updateConfig({
          projectId,
          workerModelPreferences: {
            implementation: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
            review: null,
          },
        });
        const [statusRes] = yield* toolkit
          .handle("project_hub", { action: "status" })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(statusRes?.isFailure).toBe(false);
        if (statusRes && !statusRes.isFailure) {
          const status = statusRes.result as {
            readonly config?: {
              readonly workerModelPreferences?: {
                readonly implementation: { readonly model: string } | null;
                readonly review: { readonly model: string } | null;
              };
            } | null;
          };
          expect(status.config?.workerModelPreferences?.implementation?.model).toBe(
            "gemini-4-neon",
          );
          expect(status.config?.workerModelPreferences?.review).toBeNull();
        }

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provide(env),
      );
    }),
);

it.effect(
  "fences non-full-access peer links from writing Project Hub while allowing reads and full-access links",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-mcp-peer");
      const threadId = ThreadId.make("thread-mcp-peer");
      const env = makeTestLayer(projectId, threadId, "peer-fencing");

      const baseScope: Omit<McpInvocationContext.McpInvocationScope, "client"> = {
        environmentId: EnvironmentId.make("env-target"),
        capabilities: new Set(["orchestration"]),
        issuedAt: 1_700_000_000_000,
        requestNamespace: "peer-test",
        projectHubEnabled: true,
        thread: undefined,
      };

      const fencedPeerScope: McpInvocationContext.McpInvocationScope = {
        ...baseScope,
        client: {
          sessionId: "peer-session-auto",
          label: "T3 Code · Mac",
          access: "auto",
          linked: true,
        },
      };

      const readOnlyPeerScope: McpInvocationContext.McpInvocationScope = {
        ...baseScope,
        client: {
          sessionId: "peer-session-ro",
          label: "T3 Code · Mac",
          access: "read-only",
          linked: true,
        },
      };

      const fullAccessPeerScope: McpInvocationContext.McpInvocationScope = {
        ...baseScope,
        client: {
          sessionId: "peer-session-full",
          label: "T3 Code · Mac",
          access: "full-access",
          linked: true,
        },
      };

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;

        yield* hub.enable({
          projectId,
          goal: "Peer fencing check",
          createCoordinatorThread: false,
        });

        const [fencedRead] = yield* toolkit
          .handle("project_memory", { action: "list", projectId })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(McpInvocationContext.McpInvocationContext, fencedPeerScope),
          );
        expect(fencedRead?.isFailure).toBe(false);

        const [fencedWrite] = yield* toolkit
          .handle("project_memory", {
            action: "write",
            projectId,
            relPath: "topics/fenced.md",
            content: "blocked",
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(McpInvocationContext.McpInvocationContext, fencedPeerScope),
          );
        expect(fencedWrite?.isFailure).toBe(true);
        if (fencedWrite?.isFailure) {
          expect(isOrchestratorMcpFailure(fencedWrite.result)).toBe(true);
          if (isOrchestratorMcpFailure(fencedWrite.result)) {
            expect(fencedWrite.result.code).toBe("capability_denied");
            expect(fencedWrite.result.message).toContain("change this environment's Project Hub");
          }
        }

        const [readOnlyWrite] = yield* toolkit
          .handle("project_board", {
            action: "create_task",
            projectId,
            title: "Should fail",
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(McpInvocationContext.McpInvocationContext, readOnlyPeerScope),
          );
        expect(readOnlyWrite?.isFailure).toBe(true);
        if (readOnlyWrite?.isFailure) {
          expect(isOrchestratorMcpFailure(readOnlyWrite.result)).toBe(true);
          if (isOrchestratorMcpFailure(readOnlyWrite.result)) {
            expect(readOnlyWrite.result.code).toBe("capability_denied");
          }
        }

        const [fullAccessWrite] = yield* toolkit
          .handle("project_memory", {
            action: "write",
            projectId,
            relPath: "topics/full-access-peer.md",
            content: "# Written via full-access peer link",
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccessPeerScope),
          );
        expect(fullAccessWrite?.isFailure, JSON.stringify(fullAccessWrite)).toBe(false);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "fences a live thread carrying a persisted linkOrigin from writing Project Hub while allowing reads",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("proj-mcp-linked-thread");
      const threadId = ThreadId.make("thread-mcp-linked-origin");
      const env = makeTestLayer(projectId, threadId, "persisted-link-origin", {
        linkOrigin: {
          sessionId: "peer-session-auto",
          label: "T3 Code · Mac",
          access: "auto",
        },
      });

      const linkedThreadScope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env-target"),
        capabilities: new Set(["orchestration"]),
        issuedAt: 1_700_000_000_000,
        requestNamespace: "linked-thread-test",
        projectHubEnabled: true,
        thread: {
          threadId,
          providerSessionId: "sess-linked",
          providerInstanceId: ProviderInstanceId.make("antigravity"),
        },
        client: undefined,
      };

      yield* Effect.gen(function* () {
        const db = yield* ProjectHubDb.ProjectHubDb;
        const fs = yield* FileSystem.FileSystem;
        const hub = yield* ProjectHubService.ProjectHubService;
        const toolkit = yield* ProjectHubToolkit;

        yield* hub.enable({
          projectId,
          goal: "Persisted linkOrigin check",
          createCoordinatorThread: false,
        });

        const [memList] = yield* toolkit
          .handle("project_memory", { action: "list" })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(memList?.isFailure, JSON.stringify(memList)).toBe(false);

        const [hubStatus] = yield* toolkit
          .handle("project_hub", { action: "status" })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(hubStatus?.isFailure, JSON.stringify(hubStatus)).toBe(false);

        const assertFencedWriteFailure = (
          res: { readonly isFailure: boolean; readonly result: unknown } | undefined,
        ) => {
          expect(res?.isFailure).toBe(true);
          if (res?.isFailure) {
            expect(isOrchestratorMcpFailure(res.result)).toBe(true);
            if (isOrchestratorMcpFailure(res.result)) {
              expect(res.result.code).toBe("capability_denied");
              expect(res.result.message).toContain("T3 Code · Mac");
              expect(res.result.message).toContain("change this environment's Project Hub");
            }
          }
        };

        const [memWrite] = yield* toolkit
          .handle("project_memory", {
            action: "write",
            relPath: "topics/fenced-thread.md",
            content: "blocked",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        assertFencedWriteFailure(memWrite);

        const [artifactPublish] = yield* toolkit
          .handle("project_artifact", {
            action: "publish",
            slug: "fenced-spec",
            title: "Fenced Spec",
            kind: "markdown",
            content: "blocked",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        assertFencedWriteFailure(artifactPublish);

        const [boardCreate] = yield* toolkit
          .handle("project_board", {
            action: "create_task",
            title: "Blocked task",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        assertFencedWriteFailure(boardCreate);

        const [hubNotify] = yield* toolkit
          .handle("project_hub", {
            action: "notify_user",
            level: "attention",
            title: "Blocked alert",
            body: "Should be refused",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        assertFencedWriteFailure(hubNotify);

        yield* fs.remove(db.rootDir, { recursive: true, force: true });
      }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, linkedThreadScope),
        Effect.provide(env),
      );
    }),
);
