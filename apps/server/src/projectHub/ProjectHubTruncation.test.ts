import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectContextBuilder from "./ProjectContextBuilder.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import { truncateWithMarker } from "./projectHubUtils.ts";

const makeThreadShell = (
  projectId: ProjectId,
  id: ThreadId,
  title: string,
): OrchestrationV2ThreadShell => ({
  ...McpToolAccessTestkit.liveThreadShell(id),
  projectId,
  title,
  providerInstanceId: ProviderInstanceId.make("antigravity"),
});

it("truncateWithMarker emits exact omitted counts, source references, and respects UTF-16 surrogate boundaries", () => {
  const short = truncateWithMarker("hello world", 50, { sourceHint: "postId=p1" });
  expect(short).toEqual({
    text: "hello world",
    truncated: false,
    totalChars: 11,
    omittedChars: 0,
  });

  const body = `${"Line of actionable feedback. ".repeat(60)}TAIL_ACCEPTANCE_CRITERION`;
  const clipped = truncateWithMarker(body, 220, {
    newlineBeforeMarker: true,
    sourceHint: 'read full post via `project_board` (`action: "get_post"`, `postId: "post-42"`)',
  });
  expect(clipped.truncated).toBe(true);
  expect(clipped.text.length).toBeLessThanOrEqual(220);
  expect(clipped.text).toContain("...[truncated]");
  expect(clipped.text).toContain(`(${clipped.omittedChars} chars omitted;`);
  expect(clipped.text).toContain('postId: "post-42"');
  expect(clipped.text).not.toContain("TAIL_ACCEPTANCE_CRITERION");
  const markerStart = clipped.text.indexOf("\n...[truncated]");
  expect(markerStart).toBeGreaterThan(0);
  expect(markerStart + clipped.omittedChars).toBe(clipped.totalChars);

  // Surrogate pair right at the cut boundary must never leave a lone high surrogate.
  const emojiBody = `${"a".repeat(25)}🚀${"b".repeat(120)}`;
  for (let limit = 16; limit <= 120; limit += 1) {
    const res = truncateWithMarker(emojiBody, limit, { sourceHint: "postId=emoji" });
    expect(res.text.length).toBeLessThanOrEqual(limit);
    expect(res.truncated).toBe(true);
    for (let i = 0; i < res.text.length; i += 1) {
      const code = res.text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = res.text.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
      }
    }
  }
});

it.effect(
  "ProjectHubRuntime marks clipped worker task, artifact, peer, and Coordinator board/task/cross-project feedback with source references",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-truncation-runtime-" });
        const projectId = ProjectId.make("proj-trunc-runtime");
        const otherProjectId = ProjectId.make("proj-trunc-source");
        const coordId = ThreadId.make("thread:trunc-coord");
        const workerA = ThreadId.make("thread:trunc-worker-a");
        const workerB = ThreadId.make("thread:trunc-worker-b");

        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [coordId, makeThreadShell(projectId, coordId, "Coordinator")],
          [workerA, makeThreadShell(projectId, workerA, "Worker A")],
          [workerB, makeThreadShell(projectId, workerB, "Worker B")],
        ]);

        const workerNotices: Array<{
          readonly threadId: ThreadId;
          readonly text: string;
        }> = [];
        const coordinatorWakes: Array<{
          readonly projectId: ProjectId;
          readonly prompt: string;
        }> = [];
        let runSeq = 0;

        const threadMgmtLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
          sendToThread: (input) =>
            Effect.sync(() => {
              runSeq += 1;
              if (input.threadId === coordId) {
                coordinatorWakes.push({ projectId: input.projectId, prompt: input.text });
              } else {
                workerNotices.push({ threadId: input.threadId, text: input.text });
              }
              return {
                run: { id: RunId.make(`run-${runSeq}`) },
              } as unknown as ThreadManagementService.ThreadManagementSendResult;
            }),
        });

        const runtimeLayer = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provideMerge(threadMgmtLayer),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          const inbox = yield* ProjectInboxService.ProjectInboxService;
          const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

          yield* hub.enable({ projectId, createCoordinatorThread: false });
          yield* config.updateExisting({ projectId, coordinatorThreadId: coordId });
          yield* hub.enable({ projectId: otherProjectId, createCoordinatorThread: false });

          // 1. Clipped worker task feedback (> 1,200 chars) includes postId, omitted count, and get_post hint.
          const claimedTask = yield* board.createTask({
            projectId,
            title: "Verify worker feedback clipping",
          });
          yield* board.claimTask({
            projectId,
            taskId: claimedTask.id,
            claimedByThreadId: workerA,
          });
          const longTaskFeedback = `${"Acceptance check item. ".repeat(70)}FINAL_WORKER_REQUIREMENT`;
          expect(longTaskFeedback.length).toBeGreaterThan(1_500);
          const taskFeedbackPost = yield* board.post({
            projectId,
            taskId: claimedTask.id,
            authorKind: "user",
            authorLabel: "You",
            kind: "question",
            body: longTaskFeedback,
          });
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: taskFeedbackPost,
          });

          const workerTaskNotice = workerNotices.find(
            (n) => n.threadId === workerA && n.text.includes("<project_board_comment>"),
          );
          expect(workerTaskNotice).toBeDefined();
          expect(workerTaskNotice!.text).toContain(`postId=${taskFeedbackPost.id}`);
          expect(workerTaskNotice!.text).toContain("...[truncated]");
          expect(workerTaskNotice!.text).toMatch(/\(\d+ chars omitted;/);
          expect(workerTaskNotice!.text).toContain(
            `\`project_board\` (\`action: "get_post"\`, \`postId: "${taskFeedbackPost.id}"\`)`,
          );
          expect(workerTaskNotice!.text).toContain("This feedback was truncated above");
          expect(workerTaskNotice!.text).not.toContain("FINAL_WORKER_REQUIREMENT");

          // Short worker task comment still includes postId and does NOT carry a truncation marker.
          workerNotices.length = 0;
          const shortTaskPost = yield* board.post({
            projectId,
            taskId: claimedTask.id,
            authorKind: "user",
            authorLabel: "You",
            kind: "note",
            body: "Quick unclipped note.",
          });
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: shortTaskPost,
          });
          expect(workerNotices).toHaveLength(1);
          expect(workerNotices[0]!.text).toContain(`postId=${shortTaskPost.id}`);
          expect(workerNotices[0]!.text).not.toContain("...[truncated]");
          expect(workerNotices[0]!.text).not.toContain("This feedback was truncated above");

          // 2. Clipped worker artifact comment (> 1,200 body & > 400 quote) marks both and cites postId + artifactId.
          workerNotices.length = 0;
          const longQuote = `${"Quoted specification clause. ".repeat(20)}QUOTE_TAIL_MARKER`;
          const artifactContent = `# Spec\n\n${longQuote}\n\nMore spec content.`;
          const published = yield* artifacts.publish({
            projectId,
            slug: "trunc-spec",
            title: "Truncation Spec",
            kind: "markdown",
            content: artifactContent,
            sourceThreadId: workerA,
          });
          const quoteStart = artifactContent.indexOf(longQuote);
          const longArtifactBody = `${"Detailed margin review comment. ".repeat(55)}ARTIFACT_TAIL_CAVEAT`;
          const commentThread = yield* hub.createArtifactComment({
            projectId,
            artifactId: published.artifact.id,
            artifactVersion: published.version.version,
            startOffset: quoteStart,
            endOffset: quoteStart + longQuote.length,
            quote: longQuote,
            body: longArtifactBody,
            authorKind: "user",
            authorLabel: "You",
          });
          const artifactRootPost = yield* board.getPost(projectId, commentThread.anchor.rootPostId);
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: artifactRootPost,
          });
          const artifactNotice = workerNotices.find((n) =>
            n.text.includes("<project_artifact_comment>"),
          );
          expect(artifactNotice).toBeDefined();
          expect(artifactNotice!.text).toContain(`postId=${artifactRootPost.id}`);
          expect(artifactNotice!.text).toContain(`anchorId=${commentThread.anchor.id}`);
          expect(artifactNotice!.text).toContain("...[truncated]");
          expect(artifactNotice!.text).toContain(
            `\`project_board\` (\`action: "get_post"\`, \`postId: "${artifactRootPost.id}"\`)`,
          );
          expect(artifactNotice!.text).toContain(
            `\`project_artifact\` (\`action: "list_comments"\`, \`artifactId: "${published.artifact.id}"\`)`,
          );
          expect(artifactNotice!.text).not.toContain("ARTIFACT_TAIL_CAVEAT");
          expect(artifactNotice!.text).not.toContain("QUOTE_TAIL_MARKER");

          // 3. Clipped worker peer notice (> 1,200 chars) marks truncation with postId + get_post.
          workerNotices.length = 0;
          const peerTask = yield* board.createTask({ projectId, title: "Peer worker task" });
          yield* board.claimTask({
            projectId,
            taskId: peerTask.id,
            claimedByThreadId: workerB,
          });
          const longPeerBody = `${"Heads-up about shared migration state. ".repeat(45)}PEER_TAIL_WARNING`;
          const peerPost = yield* board.post({
            projectId,
            authorKind: "worker",
            authorThreadId: workerA,
            authorLabel: "Worker A",
            kind: "handoff",
            body: longPeerBody,
            mentions: [workerB],
          });
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: peerPost,
          });
          const peerNotice = workerNotices.find(
            (n) => n.threadId === workerB && n.text.includes("<project_peer_notice>"),
          );
          expect(peerNotice).toBeDefined();
          expect(peerNotice!.text).toContain(`postId=${peerPost.id}`);
          expect(peerNotice!.text).toContain("...[truncated]");
          expect(peerNotice!.text).toMatch(/\(\d+ chars omitted;/);
          expect(peerNotice!.text).toContain(
            `\`project_board\` (\`action: "get_post"\`, \`postId: "${peerPost.id}"\`)`,
          );
          expect(peerNotice!.text).toContain("Content was truncated above");
          expect(peerNotice!.text).not.toContain("PEER_TAIL_WARNING");

          // 4. Coordinator board_comment (> 800 chars) and @coordinator artifact mention (> 500 chars)
          //    are marked BEFORE queueing and carry retrieval guidance in the batch prompt.
          coordinatorWakes.length = 0;
          const unclaimedTask = yield* board.createTask({
            projectId,
            title: "Unclaimed coordinator task",
          });
          const longCoordBoardBody = `${"Coordinator task detail. ".repeat(50)}COORD_BOARD_TAIL`;
          const unclaimedPost = yield* board.post({
            projectId,
            taskId: unclaimedTask.id,
            authorKind: "user",
            authorLabel: "You",
            kind: "note",
            body: longCoordBoardBody,
          });
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: unclaimedPost,
          });

          const longMentionBody = `@coordinator ${"Important artifact caveat. ".repeat(35)}COORD_MENTION_TAIL`;
          const artifactReply = yield* hub.replyArtifactComment({
            projectId,
            anchorId: commentThread.anchor.id,
            body: longMentionBody,
            authorKind: "user",
            authorLabel: "You",
          });
          const replyPost = yield* board.getPost(
            projectId,
            artifactReply.replies[artifactReply.replies.length - 1]!.id,
          );
          yield* runtime.handleBoardEvent({
            type: "post_created",
            projectId,
            post: replyPost,
          });

          const queuedBeforeDrain = yield* inbox.listRecent(projectId, 10);
          const unclaimedEvent = queuedBeforeDrain.find((e) => e.sourceId === unclaimedPost.id);
          expect(unclaimedEvent).toBeDefined();
          const unclaimedPayload = unclaimedEvent!.payload as Record<string, unknown>;
          expect(unclaimedPayload.bodyTruncated).toBe(true);
          expect(unclaimedPayload.bodyTotalChars).toBe(longCoordBoardBody.length);
          expect(String(unclaimedPayload.body)).toContain("...[truncated]");
          expect(String(unclaimedPayload.body)).toContain(unclaimedPost.id);
          expect(String(unclaimedPayload.body)).not.toContain("COORD_BOARD_TAIL");

          const mentionEvent = queuedBeforeDrain.find((e) => e.sourceId === replyPost.id);
          expect(mentionEvent).toBeDefined();
          const mentionPayload = mentionEvent!.payload as Record<string, unknown>;
          expect(mentionPayload.bodyTruncated).toBe(true);
          expect(String(mentionPayload.body)).toContain("...[truncated]");
          expect(String(mentionPayload.body)).toContain(replyPost.id);
          const mentionArtifactPayload = mentionPayload.artifactComment as Record<string, unknown>;
          expect(mentionArtifactPayload.quoteTruncated).toBe(true);
          expect(String(mentionArtifactPayload.quote)).toContain("...[truncated]");
          expect(String(mentionArtifactPayload.quote)).toContain(published.artifact.id);

          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(coordinatorWakes).toHaveLength(1);
          const boardWakePrompt = coordinatorWakes[0]!.prompt;
          expect(boardWakePrompt).toContain(unclaimedPost.id);
          expect(boardWakePrompt).toContain(replyPost.id);
          expect(boardWakePrompt).toContain("...[truncated]");
          expect(boardWakePrompt).toContain(
            "If any item above was truncated, fetch the full text via the referenced MCP tool",
          );

          // 5. Clipped task resultSummary (> 1,500 chars) preserves unblockedTaskSeqs and points to get_task.
          coordinatorWakes.length = 0;
          const dependentTask = yield* board.createTask({
            projectId,
            title: "Blocked follow-up",
            dependsOn: [claimedTask.id],
          });
          const longResultSummary = `${"Verification log entry with checks passed. ".repeat(55)}RESULT_SUMMARY_TAIL_SENTINEL`;
          const completed = yield* board.completeTask({
            projectId,
            taskId: claimedTask.id,
            force: true,
            resultSummary: longResultSummary,
          });
          yield* runtime.handleBoardEvent({
            type: "task_completed",
            projectId,
            task: completed.task,
            unblockedTasks: completed.unblockedTasks,
          });

          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(coordinatorWakes).toHaveLength(1);
          const taskWakePrompt = coordinatorWakes[0]!.prompt;
          expect(taskWakePrompt).toContain(`"unblockedTaskSeqs":[${dependentTask.seq}]`);
          expect(taskWakePrompt).toContain("...[truncated]");
          expect(taskWakePrompt).toMatch(/\(\d+ chars omitted;/);
          expect(taskWakePrompt).toContain(`task #${claimedTask.seq} (taskId=${claimedTask.id})`);
          expect(taskWakePrompt).toContain(
            `\`project_board\` (\`action: "get_task"\`, \`taskId: "${claimedTask.id}"\`)`,
          );
          expect(taskWakePrompt).not.toContain("RESULT_SUMMARY_TAIL_SENTINEL");

          // 6. Clipped cross_project_message includes postId and points to get_post.
          coordinatorWakes.length = 0;
          const longCrossBody = `${"Cross-project diagnostic report line. ".repeat(60)}CROSS_PROJECT_TAIL`;
          const crossMsg = yield* hub.sendCrossProjectMessage({
            targetProjectId: projectId,
            sourceProjectId: otherProjectId,
            sourceProjectTitle: "Source Hub",
            sourceThreadId: ThreadId.make("thread:source-coord"),
            channelName: "friction",
            subject: "Long cross-project report",
            body: longCrossBody,
          });
          expect(crossMsg.post).not.toBeNull();
          expect(yield* runtime.drainProjectNow(projectId)).toBe(true);
          expect(coordinatorWakes).toHaveLength(1);
          const crossWakePrompt = coordinatorWakes[0]!.prompt;
          expect(crossWakePrompt).toContain(`postId=${crossMsg.post!.id}`);
          expect(crossWakePrompt).toContain("...[truncated]");
          expect(crossWakePrompt).toMatch(/\(\d+ chars omitted;/);
          expect(crossWakePrompt).toContain(
            `\`project_board\` (\`action: "get_post"\`, \`postId: "${crossMsg.post!.id}"\`)`,
          );
          expect(crossWakePrompt).not.toContain("CROSS_PROJECT_TAIL");
        }).pipe(Effect.provide(runtimeLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProjectContextBuilder always points to INSTRUCTIONS.md, marks clipped instructions/memory/task discussion with source refs, and stays within 3,800 chars",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-truncation-ctx-" });
        const projectId = ProjectId.make("proj-trunc-ctx");
        const coordId = ThreadId.make("thread:ctx-trunc-coord");
        const workerId = ThreadId.make("thread:ctx-trunc-worker");
        const hubEnvId = EnvironmentId.make("env-trunc-hub");

        const envLayer = ProjectHubLayer.layerTest(rootDir).pipe(
          Layer.provideMerge(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(hubEnvId),
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const config = yield* ProjectHubConfigService.ProjectHubConfigService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const contextBuilder = yield* ProjectContextBuilder.ProjectContextBuilder;

          yield* hub.enable({
            projectId,
            goal: `${"Ship dependable Hub feedback truncation markers. ".repeat(20)}GOAL_TAIL_MARKER`,
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId,
            coordinatorThreadId: coordId,
            workerModelPreferences: {
              implementation: {
                instanceId: ProviderInstanceId.make("antigravity"),
                model: "gemini-4-neon",
                options: [{ id: "thought_level", value: "high" }],
              },
              review: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-6.2-sol",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
            },
          });

          // 1. Long INSTRUCTIONS.md (7,700+ chars, like live Hub) & long MEMORY.md show explicit
          //    omitted char counts + project_memory read pointers.
          const longInstructions = `${"Standing operating rule line. ".repeat(260)}\nWorkers always use worktrees.\nR2 is the final review.`;
          const instrWritten = yield* memory.write({
            projectId,
            relPath: "INSTRUCTIONS.md",
            content: longInstructions,
            actorKind: "coordinator",
          });
          const longMemory = `${"Memory index summary line. ".repeat(100)}MEMORY_TAIL_SENTINEL`;
          const memWritten = yield* memory.write({
            projectId,
            relPath: "MEMORY.md",
            content: longMemory,
            actorKind: "coordinator",
          });

          const coordCtx = yield* contextBuilder.buildTurnContext({
            projectId,
            threadId: coordId,
          });
          expect(coordCtx.length).toBeLessThanOrEqual(3_800);
          expect(coordCtx).toContain(
            `### Instructions (INSTRUCTIONS.md rev ${instrWritten.revision})`,
          );
          expect(coordCtx).toContain("...[truncated]");
          expect(coordCtx).toMatch(
            /\(\d+ chars omitted; read full file via `project_memory` \(`action: "read"`, `relPath: "INSTRUCTIONS\.md"`\)\)/,
          );
          expect(coordCtx).toContain('read full goal via `project_hub` (`action: "status"`)');

          // 2. Even under extreme pressure (max Board Summary + Preferred Worker Models + Review Policy
          //    + Claimed Task Discussion on Coordinator), INSTRUCTIONS.md pointer NEVER disappears!
          const remoteEnvId = EnvironmentId.make("env-remote-build-box");
          for (let i = 1; i <= 8; i += 1) {
            yield* board.createTask({
              projectId,
              title: `Remote build task #${i} with a very descriptive title ${"T".repeat(60)}`,
              targetEnvironmentId: remoteEnvId,
            });
          }
          const coordClaimedTask = yield* board.createTask({
            projectId,
            title: "Coordinator claimed task filling discussion budget",
          });
          yield* board.claimTask({
            projectId,
            taskId: coordClaimedTask.id,
            claimedByThreadId: coordId,
          });
          for (let i = 1; i <= 5; i += 1) {
            yield* board.post({
              projectId,
              taskId: coordClaimedTask.id,
              authorKind: "user",
              authorLabel: "You",
              kind: "note",
              body: `Long discussion feedback item ${i}: ${"D".repeat(350)}`,
            });
          }

          const crampedCoordCtx = yield* contextBuilder.buildTurnContext({
            projectId,
            threadId: coordId,
          });
          expect(crampedCoordCtx.length).toBeLessThanOrEqual(3_800);
          expect(crampedCoordCtx).toContain("### Project Board Summary");
          expect(crampedCoordCtx).toContain("### Preferred Worker Models");
          expect(crampedCoordCtx).toContain(
            `### Instructions (INSTRUCTIONS.md rev ${instrWritten.revision})`,
          );
          expect(crampedCoordCtx).toContain(
            'read full file via `project_memory` (`action: "read"`, `relPath: "INSTRUCTIONS.md"`)',
          );

          // 3. Worker claimed task discussion clips long posts with explicit postId + omitted count,
          //    and also surfaces clipped MEMORY.md pointer when room allows.
          const workerTask = yield* board.createTask({
            projectId,
            title: "Worker clipped discussion task",
          });
          yield* board.claimTask({
            projectId,
            taskId: workerTask.id,
            claimedByThreadId: workerId,
          });
          const longDiscussionPost = yield* board.post({
            projectId,
            taskId: workerTask.id,
            authorKind: "user",
            authorLabel: "You",
            kind: "question",
            body: `Check every edge case carefully: ${"E".repeat(400)} DISCUSSION_TAIL_MARKER`,
          });

          const workerCtx = yield* contextBuilder.buildTurnContext({
            projectId,
            threadId: workerId,
          });
          expect(workerCtx.length).toBeLessThanOrEqual(3_800);
          expect(workerCtx).toContain("### Claimed Task Discussion");
          expect(workerCtx).toContain(`project_board get_post postId="${longDiscussionPost.id}"`);
          expect(workerCtx).toMatch(/\(\d+ chars omitted; project_board get_post postId="/);
          expect(workerCtx).not.toContain("DISCUSSION_TAIL_MARKER");
          expect(workerCtx).toContain(
            `### Instructions (INSTRUCTIONS.md rev ${instrWritten.revision})`,
          );
          expect(workerCtx).toContain(`### Memory Index (MEMORY.md rev ${memWritten.revision})`);
          expect(workerCtx).toContain(
            'read full file via `project_memory` (`action: "read"`, `relPath: "MEMORY.md"`)',
          );

          // 4. Coordinator with empty/missing INSTRUCTIONS.md STILL includes an explicit INSTRUCTIONS.md pointer.
          const emptyInstrProjectId = ProjectId.make("proj-trunc-empty-instr");
          const emptyCoordId = ThreadId.make("thread:ctx-empty-instr-coord");
          yield* hub.enable({
            projectId: emptyInstrProjectId,
            createCoordinatorThread: false,
          });
          yield* config.updateExisting({
            projectId: emptyInstrProjectId,
            coordinatorThreadId: emptyCoordId,
          });
          yield* memory.write({
            projectId: emptyInstrProjectId,
            relPath: "INSTRUCTIONS.md",
            content: "   ",
            actorKind: "coordinator",
          });
          const emptyInstrCtx = yield* contextBuilder.buildTurnContext({
            projectId: emptyInstrProjectId,
            threadId: emptyCoordId,
          });
          expect(emptyInstrCtx.length).toBeLessThanOrEqual(3_800);
          expect(emptyInstrCtx).toContain("### Instructions (INSTRUCTIONS.md rev 2)");
          expect(emptyInstrCtx).toContain(
            'Read standing project rules via `project_memory` (`action: "read"`, `relPath: "INSTRUCTIONS.md"`)',
          );
        }).pipe(Effect.provide(envLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
