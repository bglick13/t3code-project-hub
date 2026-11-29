import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubDevOpsLoops from "./ProjectHubDevOpsLoops.ts";
import * as ProjectHubEventFeeders from "./ProjectHubEventFeeders.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubRuntime from "./ProjectHubRuntime.ts";
import * as ProjectHubWorkflowBridge from "./ProjectHubWorkflowBridge.ts";
import * as ProjectInboxService from "./ProjectInboxService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectOutboxService from "./ProjectOutboxService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";

// ClusterWorkflowEngine polls storage and bounds shutdown on TestClock, matching ProjectHubWorkflowBridge.test.ts.
const runWithClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(effect, Effect.forever(TestClock.adjust("50 millis")));

const makePersistentDevOpsLayer = (
  hubDir: string,
  workflowDbPath: string,
  upstreamSyncExecutorLayer?: Layer.Layer<ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor>,
) => {
  const dbLayer = ProjectHubDb.layerAtDir(hubDir);
  const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const inboxLayer = ProjectInboxService.layer.pipe(Layer.provideMerge(configLayer));
  const feedersLayer = ProjectHubEventFeeders.layer.pipe(
    Layer.provideMerge(inboxLayer),
    Layer.provide(NodeCrypto.layer),
  );
  const coreEntitiesLayer = Layer.mergeAll(
    ProjectBoardService.layer,
    ProjectArtifactService.layer,
    ProjectMemoryService.layer,
    ProjectOutboxService.layer,
    ProjectTimerService.layer,
  ).pipe(Layer.provideMerge(feedersLayer), Layer.provide(NodeCrypto.layer));
  const bridgeLayer = ProjectHubWorkflowBridge.layer.pipe(
    Layer.provideMerge(coreEntitiesLayer),
    Layer.provide(NodeCrypto.layer),
  );
  const workflowRuntimeLayer = ProjectHubDevOpsLoops.layerPersistentWorkflowRuntime(
    workflowDbPath,
  ).pipe(Layer.provideMerge(bridgeLayer));
  return ProjectHubDevOpsLoops.layer.pipe(
    Layer.provide(
      upstreamSyncExecutorLayer ?? ProjectHubDevOpsLoops.layerDefaultUpstreamSyncDryRunExecutor,
    ),
    Layer.provideMerge(workflowRuntimeLayer),
    Layer.provide(NodeCrypto.layer),
  );
};

it.effect(
  "full Diagnose -> Fix -> Urgent Approval workflow survives SQLite ClusterWorkflowEngine crash/restart mid-workflow",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-restart-" });
      const hubDir = path.join(tmpDir, "hub");
      const workflowDbPath = path.join(tmpDir, "devops-workflows.sqlite");
      const projectId = ProjectId.make("proj-devops-restart");
      const remoteEnvId = EnvironmentId.make("env:gpu-devbox");

      const triggerInput: ProjectHubDevOpsLoops.TriggerFailureRemediationInput = {
        projectId,
        origin: "manual",
        source: "github_check_run",
        repository: "bglick13/t3code-project-hub",
        branch: "feat/project-hub",
        commitSha: "a67a4d7252f3e702",
        prNumber: 412,
        jobId: "check-99102",
        failureName: "server-unit-tests",
        summary: "TypeError in ProjectHubEventFeeders when optional header missing",
        url: "https://github.com/bglick13/t3code-project-hub/runs/99102?token=ghp_secretvalue1234567890",
        targetEnvironmentId: remoteEnvId,
      };

      // Boot 1: Enable Hub with quiet hours active, trigger remediation, wait until Stage 1 diagnose task suspends
      const { executionId, diagnoseTaskId, dedupeKey, loopKey } = yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const config = yield* ProjectHubConfigService.ProjectHubConfigService;
            const board = yield* ProjectBoardService.ProjectBoardService;
            const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
            const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

            yield* config.upsert({
              projectId,
              enabled: true,
              goal: "Autonomous DevOps remediation durability",
              attentionPolicy: {
                mode: "balanced",
                digestIntervalMinutes: 60,
                quietHours: { enabled: true, startHour: 0, endHour: 23, timezone: "UTC" },
              },
            });

            const waiterQueue =
              yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
            const waiterFiber = yield* bridge.waiterRegistered.pipe(
              Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
              Effect.forkScoped,
            );
            yield* Effect.yieldNow;

            const started = yield* devOps.triggerFailureRemediation(triggerInput);
            assert.isTrue(started.accepted);
            assert.equal(started.reason, "started");
            assert.isNotNull(started.executionId);

            const registered = yield* Queue.take(waiterQueue);
            yield* Fiber.interrupt(waiterFiber);

            const tasks = yield* board.listTasks(projectId);
            assert.equal(tasks.length, 1);
            const diagnoseTask = tasks[0]!;
            assert.equal(diagnoseTask.id, registered.taskId);
            assert.include(diagnoseTask.labels, "devops-loop");
            assert.include(diagnoseTask.labels, "phase=diagnose");
            assert.equal(diagnoseTask.targetEnvironmentId, remoteEnvId);
            assert.include(diagnoseTask.description, "READ-ONLY");
            assert.notInclude(diagnoseTask.description, "ghp_secretvalue1234567890");

            return {
              executionId: started.executionId!,
              diagnoseTaskId: diagnoseTask.id,
              dedupeKey: started.dedupeKey,
              loopKey: started.loopKey,
            };
          }).pipe(Effect.provide(makePersistentDevOpsLayer(hubDir, workflowDbPath))),
        ),
      );

      // Boot 2 (simulated crash/restart mid Stage 1): complete diagnose task with code_fixable artifact -> Stage 2 fix task spawns
      const { fixTaskId, diagnosticArtifactId } = yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const board = yield* ProjectBoardService.ProjectBoardService;
            const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
            const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
            const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

            const statusBefore = yield* devOps.getRemediationStatus(executionId);
            assert.equal(statusBefore.status, "suspended");

            const waiterQueue =
              yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
            const waiterFiber = yield* bridge.waiterRegistered.pipe(
              Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
              Effect.forkScoped,
            );
            yield* Effect.yieldNow;

            const diagArtifact = yield* artifacts.publish({
              projectId,
              slug: `devops-diagnose-${loopKey}`,
              title: "Diagnostic Report: server-unit-tests",
              kind: "json",
              content: JSON.stringify({
                classification: "code_fixable",
                summary: "Missing null check in webhook header parser.",
                affectedFiles: ["apps/server/src/projectHub/ProjectHubEventFeeders.ts"],
                reproductionCommand:
                  "vp test run apps/server/src/projectHub/ProjectHubEventFeeders.test.ts",
                suggestedFix: "Guard optional header before calling .trim().",
                resolvedCleanly: false,
              }),
            });

            yield* board.completeTask({
              projectId,
              taskId: diagnoseTaskId,
              force: true,
              resultSummary: "Root cause isolated to optional header handling (code_fixable).",
              resultArtifactIds: [diagArtifact.artifact.id],
            });

            const fixWaiter = yield* Queue.take(waiterQueue);
            yield* Fiber.interrupt(waiterFiber);

            const tasks = yield* board.listTasks(projectId);
            assert.equal(tasks.length, 2);
            const fixTask = tasks.find((task) => task.id === fixWaiter.taskId);
            assert.isDefined(fixTask);
            assert.include(fixTask!.labels, "devops-loop");
            assert.include(fixTask!.labels, "phase=fix");
            assert.deepStrictEqual(fixTask!.dependsOn, [diagnoseTaskId]);
            assert.equal(fixTask!.targetEnvironmentId, remoteEnvId);
            assert.include(fixTask!.description, diagArtifact.artifact.id);
            assert.include(fixTask!.description, "isolated git worktree");

            return {
              fixTaskId: fixTask!.id,
              diagnosticArtifactId: diagArtifact.artifact.id,
            };
          }).pipe(Effect.provide(makePersistentDevOpsLayer(hubDir, workflowDbPath))),
        ),
      );

      // Boot 3 (second simulated crash/restart mid Stage 2): complete fix task -> single urgent Outbox approval card
      yield* runWithClock(
        Effect.scoped(
          Effect.gen(function* () {
            const board = yield* ProjectBoardService.ProjectBoardService;
            const outbox = yield* ProjectOutboxService.ProjectOutboxService;
            const memory = yield* ProjectMemoryService.ProjectMemoryService;
            const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

            const statusBefore = yield* devOps.getRemediationStatus(executionId);
            assert.equal(statusBefore.status, "suspended");

            yield* board.completeTask({
              projectId,
              taskId: fixTaskId,
              force: true,
              linkedBranch: "t3/fix-server-unit-tests",
              linkedPrUrl: "https://github.com/bglick13/t3code-project-hub/pull/413",
              resultSummary: "Guarded optional header; vp test run passed (42/42).",
            });

            const workflowResult =
              yield* ProjectHubDevOpsLoops.DevOpsFailureRemediationWorkflow.execute({
                projectId,
                dedupeKey,
                source: "github_check_run",
                repository: "bglick13/t3code-project-hub",
                branch: "feat/project-hub",
                commitSha: "a67a4d7252f3e702",
                prNumber: 412,
                jobId: "check-99102",
                failureName: "server-unit-tests",
                summary: "TypeError in ProjectHubEventFeeders when optional header missing",
                url: "https://github.com/bglick13/t3code-project-hub/runs/99102",
                targetEnvironmentId: remoteEnvId,
              });

            assert.equal(workflowResult.outcome, "approval_requested_urgent");
            assert.equal(workflowResult.classification, "code_fixable");
            assert.equal(workflowResult.diagnoseTaskId, diagnoseTaskId);
            assert.equal(workflowResult.fixTaskId, fixTaskId);
            assert.equal(workflowResult.diagnosticArtifactId, diagnosticArtifactId);
            assert.equal(workflowResult.candidateBranch, "t3/fix-server-unit-tests");
            assert.equal(
              workflowResult.candidatePrUrl,
              "https://github.com/bglick13/t3code-project-hub/pull/413",
            );
            assert.equal(workflowResult.outboxLevel, "urgent");
            assert.isNotNull(workflowResult.outboxMessageId);

            // Replaying the same workflow execution returns the cached result with zero duplicate side effects.
            const replayed = yield* ProjectHubDevOpsLoops.DevOpsFailureRemediationWorkflow.execute({
              projectId,
              dedupeKey,
              source: "github_check_run",
              repository: "bglick13/t3code-project-hub",
              branch: "feat/project-hub",
              commitSha: "a67a4d7252f3e702",
              prNumber: 412,
              jobId: "check-99102",
              failureName: "server-unit-tests",
              summary: "TypeError in ProjectHubEventFeeders when optional header missing",
              url: "https://github.com/bglick13/t3code-project-hub/runs/99102",
              targetEnvironmentId: remoteEnvId,
            });
            assert.deepStrictEqual(replayed, workflowResult);

            // Duplicate trigger attempt after completion is deduplicated cleanly.
            const duplicateTrigger = yield* devOps.triggerFailureRemediation(triggerInput);
            assert.isFalse(duplicateTrigger.accepted);
            assert.equal(duplicateTrigger.reason, "deduplicated");

            // Urgent approval card broke through quiet hours (status === 'delivered') and emitted exactly once.
            const messages = yield* outbox.list(projectId, 20);
            assert.equal(messages.length, 1);
            const card = messages[0]!;
            assert.equal(card.level, "urgent");
            assert.equal(card.status, "delivered");
            assert.equal(card.relatedTaskId, fixTaskId);
            assert.equal(card.relatedArtifactId, diagnosticArtifactId);
            assert.include(card.body, "t3/fix-server-unit-tests");
            assert.include(card.body, "https://github.com/bglick13/t3code-project-hub/pull/413");
            assert.include(card.body, diagnosticArtifactId);
            assert.include(card.body, "Approve / Reject");
            assert.equal(yield* outbox.urgentUnreadCount(projectId), 1);

            const episodic = yield* memory.read(
              projectId,
              ProjectHubDevOpsLoops.DEVOPS_EPISODIC_REL_PATH,
            );
            assert.include(episodic.content, "Candidate Fix Ready for Approval");
            assert.equal(episodic.content.split("Candidate Fix Ready for Approval").length - 1, 1);
            assert.equal((yield* board.listTasks(projectId)).length, 2);
          }).pipe(Effect.provide(makePersistentDevOpsLayer(hubDir, workflowDbPath))),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "transient_flake stays silent (zero Stage 2 fix task, zero mobile wakeups), while infra_blocked and protected-path fixes escalate urgently",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-branches-" });
      const hubLayer = ProjectHubLayer.layerTest(tmpDir);

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        const projectId = ProjectId.make("proj-devops-classifications");
        yield* config.upsert({
          projectId,
          enabled: true,
          goal: "Test classification routing",
          attentionPolicy: {
            mode: "balanced",
            digestIntervalMinutes: 60,
            quietHours: { enabled: true, startHour: 0, endHour: 23, timezone: "UTC" },
          },
        });

        const waiterQueue =
          yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
        const waiterFiber = yield* bridge.waiterRegistered.pipe(
          Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // 1. transient_flake path -> silent outbox, zero unread alerts, zero fix task
        const flakeFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "ci_webhook",
            repository: "org/repo",
            commitSha: "1111aaaa",
            failureName: "flaky-network-e2e",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const flakeWaiter = yield* Queue.take(waiterQueue);
        const flakeArtifact = yield* artifacts.publish({
          projectId,
          slug: "flake-report-1",
          title: "Flake Diagnosis",
          kind: "markdown",
          content: [
            "# Diagnosis",
            "```json",
            JSON.stringify({
              classification: "transient_flake",
              summary: "Transient GitHub runner DNS blip; rerun succeeded cleanly.",
              affectedFiles: [],
              reproductionCommand: null,
              suggestedFix: null,
              resolvedCleanly: true,
            }),
            "```",
          ].join("\n"),
        });
        yield* board.completeTask({
          projectId,
          taskId: flakeWaiter.taskId,
          force: true,
          resultSummary: "Transient runner DNS flake resolved cleanly.",
          resultArtifactIds: [flakeArtifact.artifact.id],
        });

        const flakeOutcome = yield* Fiber.join(flakeFiber);
        assert.isTrue(flakeOutcome.accepted);
        assert.equal(flakeOutcome.result?.outcome, "transient_flake_silent");
        assert.isNull(flakeOutcome.result?.fixTaskId);
        assert.equal(flakeOutcome.result?.outboxLevel, "silent");
        assert.equal(yield* outbox.unreadCount(projectId), 0);
        assert.equal(yield* outbox.urgentUnreadCount(projectId), 0);
        assert.equal((yield* board.listTasks(projectId)).length, 1);

        // 2. code_fixable touching protected upstream path -> automatically escalated to infra_blocked urgent (NO Stage 2 task!)
        const protectedFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "github_check_run",
            repository: "org/repo",
            commitSha: "2222bbbb",
            failureName: "migration-schema-check",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const protectedWaiter = yield* Queue.take(waiterQueue);
        const protectedArtifact = yield* artifacts.publish({
          projectId,
          slug: "protected-report-1",
          title: "Protected Path Diagnosis",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Needs update in Migrations.ts",
            affectedFiles: ["apps/server/src/persistence/Migrations.ts"],
            reproductionCommand: "vp test run apps/server/src/persistence/Migrations.test.ts",
            suggestedFix: "Add column",
            resolvedCleanly: false,
          }),
        });
        yield* board.completeTask({
          projectId,
          taskId: protectedWaiter.taskId,
          force: true,
          resultSummary: "Touches Migrations.ts",
          resultArtifactIds: [protectedArtifact.artifact.id],
        });

        const protectedOutcome = yield* Fiber.join(protectedFiber);
        assert.isTrue(protectedOutcome.accepted);
        assert.equal(protectedOutcome.result?.outcome, "infra_blocked_urgent");
        assert.equal(protectedOutcome.result?.classification, "infra_blocked");
        assert.isNull(protectedOutcome.result?.fixTaskId);
        assert.equal(protectedOutcome.result?.outboxLevel, "urgent");
        assert.equal(yield* outbox.urgentUnreadCount(projectId), 1);
        // Only 2 total tasks across both loops (zero Stage 2 fix tasks spawned).
        assert.equal((yield* board.listTasks(projectId)).length, 2);

        yield* Fiber.interrupt(waiterFiber);
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "Stage 1 failure and Stage 2 cancellation emit at most one deduplicated attention card and never spin",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-failures-" });
      const hubLayer = ProjectHubLayer.layerTest(tmpDir);

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        const projectId = ProjectId.make("proj-devops-fail-paths");
        yield* config.upsert({ projectId, enabled: true, goal: "Test clean failure handling" });

        const waiterQueue =
          yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
        const waiterFiber = yield* bridge.waiterRegistered.pipe(
          Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // A. Stage 1 failure
        const stage1FailFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "training_job",
            jobId: "train-778",
            failureName: "cuda-oom-step-400",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const diagWaiter1 = yield* Queue.take(waiterQueue);
        yield* board.failTask({
          projectId,
          taskId: diagWaiter1.taskId,
          force: true,
          resultSummary: "Logs bucket unreachable",
        });

        const stage1Result = yield* Fiber.join(stage1FailFiber);
        assert.equal(stage1Result.result?.outcome, "diagnose_failed");
        assert.equal(stage1Result.result?.outboxLevel, "attention");
        assert.isNull(stage1Result.result?.fixTaskId);

        // B. Stage 2 cancellation
        const stage2CancelFiber = yield* devOps
          .triggerFailureRemediation({
            projectId,
            source: "ci_webhook",
            commitSha: "deadbeef99",
            failureName: "typecheck-web",
            awaitCompletion: true,
          })
          .pipe(Effect.forkScoped);

        const diagWaiter2 = yield* Queue.take(waiterQueue);
        const diagArt2 = yield* artifacts.publish({
          projectId,
          slug: "diag-stage2-cancel",
          title: "Diag",
          kind: "json",
          content: JSON.stringify({
            classification: "code_fixable",
            summary: "Missing export in web helper.",
            affectedFiles: ["apps/web/src/lib/helper.ts"],
          }),
        });
        yield* board.completeTask({
          projectId,
          taskId: diagWaiter2.taskId,
          force: true,
          resultSummary: "Code fixable",
          resultArtifactIds: [diagArt2.artifact.id],
        });

        const fixWaiter2 = yield* Queue.take(waiterQueue);
        yield* board.updateTask({
          projectId,
          taskId: fixWaiter2.taskId,
          status: "canceled",
          force: true,
        });

        const stage2Result = yield* Fiber.join(stage2CancelFiber);
        assert.equal(stage2Result.result?.outcome, "fix_failed");
        assert.equal(stage2Result.result?.outboxLevel, "attention");

        const outboxMessages = yield* outbox.list(projectId, 20);
        assert.equal(outboxMessages.length, 2);
        assert.isTrue(outboxMessages.every((msg) => msg.level === "attention"));
        assert.equal((yield* board.listTasks(projectId)).length, 3);

        yield* Fiber.interrupt(waiterFiber);
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "webhook intake enforces signature verification, opt-in policy, semantic dedupe on flapping retries, and bounded concurrency against storms",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-storm-" });
      const hubLayer = ProjectHubLayer.layerTest(tmpDir);

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const board = yield* ProjectBoardService.ProjectBoardService;
        const feeders = yield* ProjectHubEventFeeders.ProjectHubEventFeeders;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;

        const projectId = ProjectId.make("proj-devops-storm");
        const taskId = ScheduledTaskId.make("sched-ci-webhook");
        yield* config.upsert({ projectId, enabled: true, goal: "Storm protection" });

        // 1. Unverified webhook never extracts a DevOps failure signal (security discipline).
        const unverifiedSignal = ProjectHubEventFeeders.extractDevOpsFailureFromWebhook({
          projectId,
          taskId,
          taskTitle: "GitHub CI Hook",
          deliveryId: "del-unverified",
          receivedAt: "2026-11-28T20:00:00.000Z",
          signatureVerified: false,
          request: {
            method: "POST",
            path: "/api/hooks/ci/secret",
            query: "",
            headers: { "x-github-event": "check_run", "content-type": "application/json" },
            bodyText: JSON.stringify({
              action: "completed",
              repository: { full_name: "org/repo" },
              check_run: {
                id: 501,
                name: "unit-tests",
                conclusion: "failure",
                head_sha: "abc1234567",
              },
            }),
          },
        });
        assert.isNull(unverifiedSignal);

        // 2. Verified training-job webhook extracts scrubbed signal without leaking secrets.
        const trainingSignal = ProjectHubEventFeeders.extractDevOpsFailureFromWebhook({
          projectId,
          taskId,
          taskTitle: "GPU Training Webhook",
          deliveryId: "del-train-1",
          receivedAt: "2026-11-28T20:01:00.000Z",
          signatureVerified: true,
          request: {
            method: "POST",
            path: "/api/hooks/train/secret",
            query: "",
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({
              event: "training_job.failed",
              repository: "org/ml-repo",
              job: {
                id: "gpu-job-88",
                name: "sft-lora-run",
                status: "failed",
                reason: "OOM with Bearer supersecrettoken12345678",
                url: "https://user:pass@wandb.example.com/runs/88?api_key=leak",
              },
            }),
          },
        });
        assert.isNotNull(trainingSignal);
        assert.equal(trainingSignal!.source, "training_job");
        assert.equal(trainingSignal!.jobId, "gpu-job-88");
        assert.notInclude(trainingSignal!.summary, "supersecrettoken12345678");
        assert.equal(trainingSignal!.url, "https://wandb.example.com/runs/88");

        // 3. Opt-in guardrail: automatic webhook intake is blocked until opted in.
        const deniedBeforeOptIn = yield* devOps.ingestFailureSignal(trainingSignal!);
        assert.isFalse(deniedBeforeOptIn.accepted);
        assert.equal(deniedBeforeOptIn.reason, "opt_in_required");

        // Opt in with strict maxConcurrentLoops = 2.
        const policy = yield* devOps.setPolicy({
          projectId,
          policy: {
            enabled: true,
            autoTriggerFromWebhooks: true,
            autoTriggerFromPrChecks: true,
            maxConcurrentLoops: 2,
          },
        });
        assert.equal(policy.maxConcurrentLoops, 2);

        const bridge = yield* ProjectHubWorkflowBridge.ProjectHubWorkflowBridge;
        const waiterQueue =
          yield* Queue.unbounded<ProjectHubWorkflowBridge.BoardTaskWaiterRegisteredSignal>();
        const waiterFiber = yield* bridge.waiterRegistered.pipe(
          Stream.runForEach((signal) => Queue.offer(waiterQueue, signal)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        // 4. Flapping identical webhook with 5 different deliveryIds -> deduplicated to 1 loop.
        const flappingResults = yield* Effect.all(
          Array.from({ length: 5 }, (_, idx) =>
            devOps.ingestFailureSignal({
              ...trainingSignal!,
              occurredAt: `2026-11-28T20:0${idx}:00.000Z`,
            }),
          ),
          { concurrency: "unbounded" },
        );
        assert.equal(flappingResults.filter((r) => r.accepted).length, 1);
        assert.equal(flappingResults.filter((r) => r.reason === "deduplicated").length, 4);

        // 5. Storm of 8 distinct concurrent CI failure webhooks -> only 1 more slot available (total 2 active), 7 rejected!
        const stormResults = yield* Effect.all(
          Array.from({ length: 8 }, (_, idx) =>
            devOps.ingestFailureSignal({
              projectId,
              origin: "webhook",
              source: "github_check_run",
              repository: "org/repo",
              branch: "main",
              commitSha: `sha000${idx}`,
              prNumber: null,
              jobId: `job-${idx}`,
              failureName: `ci-check-${idx}`,
              summary: `Check ${idx} failed`,
              url: null,
            }),
          ),
          { concurrency: "unbounded" },
        );
        assert.equal(stormResults.filter((r) => r.accepted).length, 1);
        assert.equal(
          stormResults.filter((r) => r.reason === "concurrency_limit_reached").length,
          7,
        );

        // Wait deterministically for both admitted workflows to create and register their Stage 1 Board tasks.
        yield* Queue.take(waiterQueue);
        yield* Queue.take(waiterQueue);
        const activeTasks = yield* board.listTasks(projectId);
        assert.equal(activeTasks.length, 2);

        // 6. Completing one loop frees its concurrency slot for a new distinct failure via live runtime + feeder stream.
        yield* runtime.start();
        yield* board.failTask({
          projectId,
          taskId: activeTasks[0]!.id,
          force: true,
          resultSummary: "Closed to free slot",
        });

        const prFeed = yield* feeders.onPullRequestWatchTransition({
          projectId,
          threadId: ThreadId.make("thread-pr-watch"),
          link: {
            host: "github.com",
            repository: "org/repo",
            number: 77,
            url: "https://github.com/org/repo/pull/77",
          },
          detail: {
            title: "Fix streaming parser",
            state: "open",
            baseBranch: "main",
            headBranch: "fix/parser",
            headSha: "feedface01",
            isDraft: false,
            mergeability: "mergeable",
            rebaseRequired: false,
          },
          changes: [
            {
              kind: "checks-failed",
              failed: [
                {
                  name: "lint-and-typecheck",
                  status: "failure",
                  description: null,
                  url: "https://github.com/org/repo/runs/7701",
                },
              ],
            },
          ],
          nextWatch: {
            headSha: "feedface01",
            remarksThrough: "2026-11-28T20:10:00.000Z",
            remarkIds: [],
          },
        });
        assert.isTrue(prFeed.enqueued);

        const prLoopWaiter = yield* Queue.take(waiterQueue);
        yield* Fiber.interrupt(waiterFiber);
        const tasksAfterSlotFreed = yield* board.listTasks(projectId);
        assert.equal(tasksAfterSlotFreed.length, 3);
        assert.isTrue(
          tasksAfterSlotFreed.some(
            (task) => task.id === prLoopWaiter.taskId && task.title.includes("lint-and-typecheck"),
          ),
        );
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "UpstreamSyncWatchdog stays silent when clean, alerts on seam conflicts, escalates protected-path collisions to urgent, and runs quietly on weekly timers",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-watchdog-" });

      const nextReportRef = yield* Ref.make<ProjectHubDevOpsLoops.UpstreamSyncDryRunReport>({
        ok: true,
        branch: "feat/project-hub",
        upstream: "origin/main",
        branchHeadSha: "a67a4d7252f3",
        upstreamHeadSha: "998877665544",
        behind: 4,
        ahead: 12,
        conflicts: [],
        conflictingCommit: null,
        upstreamCommits: ["9988776 feat: upstream update"],
        remoteSafetyOk: true,
        remoteSafetyWarnings: [],
        remoteSafetyErrors: [],
        elapsedMs: 420,
        detail: null,
      });

      const executorLayer = Layer.succeed(ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor, {
        runDryRun: () => Ref.get(nextReportRef),
      });

      const projectId = ProjectId.make("proj-upstream-watchdog");
      const mockProjectService = Layer.mock(ProjectService.ProjectService)({
        listShells: () =>
          Effect.succeed([
            {
              id: projectId,
              title: "T3 Code Fork",
              workspaceRoot: tmpDir,
              repositoryIdentity: null,
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-11-28T00:00:00.000Z",
              updatedAt: "2026-11-28T00:00:00.000Z",
              deletedAt: null,
            },
          ]),
      });

      const hubLayer = ProjectHubLayer.layerTest(
        tmpDir,
        undefined,
        undefined,
        undefined,
        executorLayer,
      ).pipe(Layer.provide(mockProjectService));

      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const outbox = yield* ProjectOutboxService.ProjectOutboxService;
        const inbox = yield* ProjectInboxService.ProjectInboxService;
        const timers = yield* ProjectTimerService.ProjectTimerService;
        const runtime = yield* ProjectHubRuntime.ProjectHubRuntime;
        const devOps = yield* ProjectHubDevOpsLoops.ProjectHubDevOpsLoops;

        yield* config.upsert({
          projectId,
          enabled: true,
          goal: "Keep fork rebased cleanly",
          attentionPolicy: {
            mode: "balanced",
            digestIntervalMinutes: 60,
            quietHours: { enabled: false, startHour: 22, endHour: 7, timezone: "UTC" },
          },
        });

        // 1. Clean dry-run -> zero-nag silent log + episodic memory, ZERO unread alerts
        const cleanResult = yield* devOps.runUpstreamSyncWatchdog({
          projectId,
          nowIso: "2026-11-28T10:00:00.000Z",
        });
        assert.equal(cleanResult.status, "clean");
        assert.equal(cleanResult.alertLevel, "silent");
        assert.isNull(cleanResult.artifactId);
        assert.equal(cleanResult.outboxMessage.status, "suppressed");
        assert.equal(yield* outbox.unreadCount(projectId), 0);
        assert.equal(yield* outbox.urgentUnreadCount(projectId), 0);

        const episodicClean = yield* memory.read(
          projectId,
          ProjectHubDevOpsLoops.UPSTREAM_WATCHDOG_EPISODIC_REL_PATH,
        );
        assert.include(episodicClean.content, "CLEAN");

        // 2. Weekly timer scheduling is idempotent and firing via sweepOnce while clean wakes ZERO Coordinator events!
        const scheduled1 = yield* devOps.scheduleWeeklyUpstreamSyncWatchdog({
          projectId,
          timeOfDay: "09:00",
          weekdays: [1],
        });
        assert.isTrue(scheduled1.created);
        assert.isTrue(ProjectTimerService.isUpstreamSyncWatchdogTimer(scheduled1.timer));

        const scheduled2 = yield* devOps.scheduleWeeklyUpstreamSyncWatchdog({ projectId });
        assert.isFalse(scheduled2.created);
        assert.equal(scheduled2.timer.id, scheduled1.timer.id);

        const dueIso = scheduled1.timer.nextFireAt!;
        const swept = yield* runtime.sweepOnce(dueIso);
        assert.equal(swept.firedTimers, 1);
        assert.equal(yield* inbox.countPending(projectId), 0);
        assert.equal(yield* outbox.unreadCount(projectId), 0);

        // 3. Ordinary seam conflict -> single deduplicated attention alert + Markdown Artifact
        yield* Ref.set(nextReportRef, {
          ok: false,
          branch: "feat/project-hub",
          upstream: "origin/main",
          branchHeadSha: "a67a4d7252f3",
          upstreamHeadSha: "aaabbbcccddd",
          behind: 7,
          ahead: 12,
          conflicts: ["apps/server/src/ws.ts"],
          conflictingCommit: "aaabbb1 refactor(server): tighten ws handler",
          upstreamCommits: [
            "aaabbb1 refactor(server): tighten ws handler",
            "aaabbb0 chore: bump deps",
          ],
          remoteSafetyOk: true,
          remoteSafetyWarnings: [],
          remoteSafetyErrors: [],
          elapsedMs: 910,
          detail: "CONFLICT (content): Merge conflict in apps/server/src/ws.ts",
        });

        const conflictResult = yield* devOps.runUpstreamSyncWatchdog({
          projectId,
          nowIso: "2026-11-28T11:00:00.000Z",
        });
        assert.equal(conflictResult.status, "conflict");
        assert.equal(conflictResult.alertLevel, "attention");
        assert.isNotNull(conflictResult.artifactId);
        assert.equal(conflictResult.outboxMessage.status, "delivered");
        assert.equal(yield* outbox.unreadCount(projectId), 1);
        assert.equal(yield* outbox.urgentUnreadCount(projectId), 0);

        const conflictArtifact = yield* artifacts.read(
          projectId,
          ProjectHubDevOpsLoops.UPSTREAM_SYNC_WATCHDOG_ARTIFACT_SLUG,
        );
        assert.include(conflictArtifact.content, "apps/server/src/ws.ts");
        assert.include(conflictArtifact.content, "aaabbb1 refactor(server): tighten ws handler");
        assert.include(conflictArtifact.content, "sync-upstream.ts --dry-run");

        // Re-running on the exact same conflict state deduplicates the Outbox alert.
        const conflictReplay = yield* devOps.runUpstreamSyncWatchdog({
          projectId,
          nowIso: "2026-11-28T11:10:00.000Z",
        });
        assert.equal(conflictReplay.outboxMessage.status, "suppressed");
        assert.equal(yield* outbox.unreadCount(projectId), 1);

        // 4. Protected-path collision during quiet hours -> urgent alert breaks through quiet hours immediately!
        yield* config.updateExisting({
          projectId,
          attentionPolicy: {
            mode: "balanced",
            digestIntervalMinutes: 60,
            quietHours: { enabled: true, startHour: 0, endHour: 23, timezone: "UTC" },
          },
        });
        yield* Ref.set(nextReportRef, {
          ok: false,
          branch: "feat/project-hub",
          upstream: "origin/main",
          branchHeadSha: "a67a4d7252f3",
          upstreamHeadSha: "fffeee111222",
          behind: 9,
          ahead: 12,
          conflicts: ["apps/server/src/orchestration-v2/Orchestrator.ts", "apps/server/src/ws.ts"],
          conflictingCommit: "fffeee1 refactor(orchestration): change dispatch",
          upstreamCommits: ["fffeee1 refactor(orchestration): change dispatch"],
          remoteSafetyOk: true,
          remoteSafetyWarnings: [],
          remoteSafetyErrors: [],
          elapsedMs: 1120,
          detail: "CONFLICT (content): Merge conflict in Orchestrator.ts",
        });

        const protectedResult = yield* devOps.runUpstreamSyncWatchdog({
          projectId,
          nowIso: "2026-11-28T12:00:00.000Z",
        });
        assert.equal(protectedResult.status, "protected_conflict");
        assert.equal(protectedResult.alertLevel, "urgent");
        assert.deepStrictEqual(protectedResult.protectedCollisions, [
          "apps/server/src/orchestration-v2/Orchestrator.ts",
        ]);
        assert.equal(protectedResult.outboxMessage.status, "delivered");
        assert.equal(yield* outbox.urgentUnreadCount(projectId), 1);

        const protectedArtifact = yield* artifacts.read(
          projectId,
          ProjectHubDevOpsLoops.UPSTREAM_SYNC_WATCHDOG_ARTIFACT_SLUG,
        );
        assert.include(protectedArtifact.content, "Protected Upstream Path Collisions");
        assert.include(
          protectedArtifact.content,
          "apps/server/src/orchestration-v2/Orchestrator.ts",
        );

        // Verify timers list still has our single enabled weekly watchdog timer with advanced nextFireAt.
        const allTimers = yield* timers.list(projectId);
        assert.equal(allTimers.length, 1);
        assert.isTrue(allTimers[0]!.enabled);
        assert.notEqual(allTimers[0]!.nextFireAt, dueIso);
      }).pipe(Effect.provide(hubLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "default UpstreamSyncDryRunExecutor rejects unsafe git refs and executes scripts/projectHub/sync-upstream.ts --dry-run --json safely",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devops-exec-" });
      const scriptDir = path.join(tmpDir, "scripts", "projectHub");
      yield* fs.makeDirectory(scriptDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(scriptDir, "sync-upstream.ts"),
        `console.log(JSON.stringify({
          ok: true,
          branch: "feat/project-hub",
          upstream: "origin/main",
          branchHeadSha: "abc123456789",
          upstreamHeadSha: "def987654321",
          behind: 1,
          ahead: 2,
          conflicts: [],
          conflictingCommit: null,
          upstreamCommits: ["def9876 chore: upstream"],
          remoteSafetyOk: true,
          remoteSafetyWarnings: [],
          remoteSafetyErrors: [],
          elapsedMs: 12,
          detail: null,
        }));`,
      );

      yield* Effect.gen(function* () {
        const executor = yield* ProjectHubDevOpsLoops.UpstreamSyncDryRunExecutor;

        // Flag-injection branch name is rejected before spawning anything.
        const rejected = yield* executor.runDryRun({
          repoRoot: tmpDir,
          branch: "--push",
          upstreamRemote: "origin",
          upstreamBranch: "main",
          fetchUpstream: false,
          timeoutMs: 10_000,
        });
        assert.isFalse(rejected.ok);
        expect(rejected.detail).toContain("Invalid git branch or remote");

        const report = yield* executor.runDryRun({
          repoRoot: tmpDir,
          branch: "feat/project-hub",
          upstreamRemote: "origin",
          upstreamBranch: "main",
          fetchUpstream: false,
          timeoutMs: 10_000,
        });
        assert.isTrue(report.ok);
        assert.equal(report.behind, 1);
        assert.equal(report.ahead, 2);
        assert.deepStrictEqual(report.conflicts, []);
        assert.equal(report.branchHeadSha, "abc123456789");
      }).pipe(Effect.provide(ProjectHubDevOpsLoops.layerDefaultUpstreamSyncDryRunExecutor));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
