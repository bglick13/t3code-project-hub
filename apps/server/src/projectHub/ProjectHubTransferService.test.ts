import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { Command } from "effect/cli";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { cli } from "../binCli.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectArtifactService from "./ProjectArtifactService.ts";
import * as ProjectBoardService from "./ProjectBoardService.ts";
import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";
import * as ProjectHubLayer from "./ProjectHubLayer.ts";
import * as ProjectHubService from "./ProjectHubService.ts";
import * as ProjectHubTransferService from "./ProjectHubTransferService.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectTimerService from "./ProjectTimerService.ts";
import { encodeJson } from "./projectHubUtils.ts";

const makeIsolatedEnv = (
  rootDir: string,
  options?: {
    readonly threadLaunchLayer?: Layer.Layer<ThreadLaunchService.ThreadLaunchService>;
  },
) => {
  const hubLayer =
    options?.threadLaunchLayer === undefined
      ? ProjectHubLayer.layerTest(rootDir)
      : ProjectHubLayer.layerTest(rootDir).pipe(Layer.provide(options.threadLaunchLayer));
  return hubLayer.pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
};

const seedRichSourceHub = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const hub = yield* ProjectHubService.ProjectHubService;
    const config = yield* ProjectHubConfigService.ProjectHubConfigService;
    const memory = yield* ProjectMemoryService.ProjectMemoryService;
    const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
    const board = yield* ProjectBoardService.ProjectBoardService;
    const timers = yield* ProjectTimerService.ProjectTimerService;
    const db = yield* ProjectHubDb.ProjectHubDb;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const macCoordinatorThreadId = ThreadId.make("thread:mac:coordinator-1");
    yield* hub.enable({
      projectId,
      goal: "Run Project Hub persistently on Devbox for laptop-closed control",
      coordinatorModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-7",
      },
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
      createCoordinatorThread: false,
    });
    yield* config.updateExisting({
      projectId,
      coordinatorThreadId: macCoordinatorThreadId,
      attentionPolicy: { mode: "active", digestIntervalMinutes: 30 },
      dreamConfig: {
        enabled: true,
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-sol",
        },
        idleMinutes: 45,
        minEvents: 8,
        lastDreamAt: "2026-11-20T00:00:00.000Z",
      },
      inboxCoalesceMs: 7_500,
    });

    // Multi-revision memory files including nested directory.
    yield* memory.write({
      projectId,
      relPath: "decisions/003-devbox-cutover.md",
      content: "# Devbox Cutover\nInitial draft for always-on remote coordinator.",
      summary: "Devbox coordinator cutover plan",
      pinned: true,
      reason: "Initial draft",
      actorKind: "coordinator",
      actorThreadId: macCoordinatorThreadId,
    });
    yield* memory.append({
      projectId,
      relPath: "decisions/003-devbox-cutover.md",
      text: "Tailscale and T3 Connect keep iPhone Duo reachable when Mac sleeps.",
      reason: "Add mobile reachability detail",
      actorKind: "worker",
      actorThreadId: ThreadId.make("thread:mac:worker-1"),
    });

    // Multi-version UTF-8 markdown artifact + binary image artifact + archived artifact.
    const specV1 = yield* artifacts.publish({
      projectId,
      slug: "cutover-plan",
      title: "Devbox Cutover Plan",
      kind: "markdown",
      summary: "Migration steps",
      tags: ["remote", "T-206"],
      pinned: true,
      content: "# Cutover v1\nExport from Mac.",
      changeNote: "Initial draft",
      sourceThreadId: macCoordinatorThreadId,
    });
    yield* artifacts.publish({
      projectId,
      slug: "cutover-plan",
      title: "Devbox Cutover Plan",
      kind: "markdown",
      content: "# Cutover v2\nExport from Mac, import on Devbox, start systemd.",
      changeNote: "Add systemd step",
      sourceThreadId: macCoordinatorThreadId,
    });

    // Binary image artifact with non-UTF-8 bytes written cleanly on disk.
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe,
    ]);
    const imageArt = yield* artifacts.publish({
      projectId,
      slug: "arch-diagram",
      title: "Architecture Diagram",
      kind: "image",
      mimeType: "image/png",
      content: "placeholder",
    });
    const imageBlobPath = path.join(db.artifactsDir(projectId), `${imageArt.artifact.id}/v1.bin`);
    yield* fs.writeFile(imageBlobPath, pngBytes);

    const archivedArt = yield* artifacts.publish({
      projectId,
      slug: "old-notes",
      title: "Old Notes",
      kind: "json",
      content: '{"legacy":true}',
    });
    yield* artifacts.archive(projectId, archivedArt.artifact.id, true);

    // Custom channel, tasks with DAG deps, completed + claimed + waiting tasks, and posts.
    const opsChannel = yield* board.createChannel({
      projectId,
      name: "ops",
      description: "Devbox operations",
    });
    const task1 = yield* board.createTask({
      projectId,
      channelName: "tasks",
      title: "T-109: Remote parity audit",
      description: "Verify capability negotiation",
      priority: 10,
      labels: ["area=remote"],
      createdByThreadId: macCoordinatorThreadId,
    });
    const claim1 = yield* board.claimTask({
      projectId,
      taskId: task1.id,
      claimedByThreadId: ThreadId.make("thread:mac:worker-109"),
      leaseMs: 600_000,
    });
    yield* board.completeTask({
      projectId,
      taskId: task1.id,
      leaseToken: claim1!.leaseToken,
      resultSummary: "Audit passed",
      resultArtifactIds: [specV1.artifact.id],
      linkedBranch: "feat/project-hub",
    });

    const task2 = yield* board.createTask({
      projectId,
      channelName: "ops",
      title: "T-206: Migrate hub to devbox",
      description: "Currently claimed by a Mac worker when exported",
      priority: 20,
      labels: ["area=remote", "milestone=M6"],
      dependsOn: [task1.id],
      createdByThreadId: macCoordinatorThreadId,
    });
    yield* board.claimTask({
      projectId,
      taskId: task2.id,
      claimedByThreadId: ThreadId.make("thread:mac:worker-206"),
      leaseMs: 600_000,
    });

    const task3 = yield* board.createTask({
      projectId,
      channelName: "ops",
      title: "T-207: Verify laptop-closed flow",
      description: "Depends on T-206",
      priority: 30,
      dependsOn: [task2.id],
    });

    yield* board.post({
      projectId,
      channelId: opsChannel.id,
      taskId: task2.id,
      authorKind: "coordinator",
      authorThreadId: macCoordinatorThreadId,
      authorLabel: "Coordinator",
      kind: "handoff",
      body: "Promoting Project Hub state to devbox. @worker please verify.",
      artifactIds: [specV1.artifact.id],
    });

    // Active timers (interval + fixed_time) and one canceled timer (must not migrate).
    const activeInterval = yield* timers.create({
      projectId,
      kind: "interval",
      title: "Hourly health check",
      promptHint: "Check devbox worker queue and PRs",
      schedule: { type: "interval", everyMs: 3_600_000 },
      createdByThreadId: macCoordinatorThreadId,
    });
    const activeFixed = yield* timers.create({
      projectId,
      kind: "fixed_time",
      title: "Morning digest",
      promptHint: "Summarize overnight progress",
      schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      cancelOnEventKey: "digest:paused",
    });
    const canceledTimer = yield* timers.create({
      projectId,
      kind: "followup",
      title: "Canceled follow-up",
      promptHint: "Should not be exported",
      schedule: { type: "once", runAt: "2030-01-01T00:00:00.000Z" },
    });
    yield* timers.cancel(projectId, canceledTimer.id);

    return {
      macCoordinatorThreadId,
      specV1,
      imageArt,
      pngBytes,
      archivedArt,
      task1,
      task2,
      task3,
      activeInterval,
      activeFixed,
      canceledTimer,
    };
  });

it.effect(
  "full export -> import round-trip onto fresh destination DB preserves all state, FTS5 search, binary blobs, timers, and resets stale claimed leases",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-transfer-src-" });
        const destRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-transfer-dst-" });
        const sourceProjectId = ProjectId.make("proj-mac-source");
        const destProjectId = ProjectId.make("proj-devbox-target");

        // 1. Seed source hub and export twice to confirm deterministic bundleSha256.
        const exported = yield* Effect.gen(function* () {
          const seeded = yield* seedRichSourceHub(sourceProjectId);
          const hub = yield* ProjectHubService.ProjectHubService;
          const bundle1 = yield* hub.exportBundle(sourceProjectId);
          const bundle2 = yield* hub.exportBundle(sourceProjectId);
          expect(bundle1.bundleSha256).toBe(bundle2.bundleSha256);
          expect(bundle1.payload).toEqual(bundle2.payload);
          return { seeded, bundle: bundle1 };
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        // 2. Import onto fresh destination DB under a different projectId.
        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
          const board = yield* ProjectBoardService.ProjectBoardService;
          const timers = yield* ProjectTimerService.ProjectTimerService;
          const db = yield* ProjectHubDb.ProjectHubDb;

          const summary = yield* hub.importBundle(destProjectId, exported.bundle);
          expect(summary.sourceProjectId).toBe(sourceProjectId);
          expect(summary.targetProjectId).toBe(destProjectId);
          expect(summary.bundleSha256).toBe(exported.bundle.bundleSha256);
          expect(summary.coordinatorThreadId).toBeNull();
          expect(summary.resetClaimedTasks).toBe(1);
          expect(summary.timerCount).toBe(2);

          // Config preserved except coordinatorThreadId cleanly reset to null.
          const destConfig = yield* hub.getConfig(destProjectId);
          expect(destConfig).not.toBeNull();
          expect(destConfig?.enabled).toBe(true);
          expect(destConfig?.goal).toBe(
            "Run Project Hub persistently on Devbox for laptop-closed control",
          );
          expect(destConfig?.coordinatorThreadId).toBeNull();
          expect(destConfig?.coordinatorModelSelection).toEqual({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-4-7",
          });
          expect(destConfig?.workerModelPreferences).toEqual({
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
          });
          expect(destConfig?.attentionPolicy).toEqual({
            mode: "active",
            digestIntervalMinutes: 30,
          });
          expect(destConfig?.dreamConfig.enabled).toBe(true);
          expect(destConfig?.inboxCoalesceMs).toBe(7_500);

          // Memory files, revision history, disk files, AND FTS5 search work on destination.
          const destMem = yield* memory.read(destProjectId, "decisions/003-devbox-cutover.md");
          expect(destMem.revision).toBe(2);
          expect(destMem.pinned).toBe(true);
          expect(destMem.content).toContain("Tailscale and T3 Connect");
          const memHistory = yield* memory.history(
            destProjectId,
            "decisions/003-devbox-cutover.md",
          );
          expect(memHistory.map((rev) => rev.revision)).toEqual([2, 1]);
          const ftsHits = yield* memory.search(destProjectId, "Tailscale Duo");
          expect(ftsHits.some((hit) => hit.relPath === "decisions/003-devbox-cutover.md")).toBe(
            true,
          );

          // Multi-version UTF-8 artifact, binary image artifact, and archived metadata preserved.
          const readV1 = yield* artifacts.read(destProjectId, "cutover-plan", 1);
          const readV2 = yield* artifacts.read(destProjectId, "cutover-plan", 2);
          expect(readV1.content).toBe("# Cutover v1\nExport from Mac.");
          expect(readV2.content).toBe(
            "# Cutover v2\nExport from Mac, import on Devbox, start systemd.",
          );
          expect(readV2.artifact.pinned).toBe(true);
          expect(readV2.artifact.tags).toEqual(["remote", "T-206"]);

          const destImagePath = path.join(
            db.artifactsDir(destProjectId),
            `${exported.seeded.imageArt.artifact.id}/v1.bin`,
          );
          const destImageBytes = yield* fs.readFile(destImagePath);
          expect(Array.from(destImageBytes)).toEqual(Array.from(exported.seeded.pngBytes));

          const activeArtifacts = yield* artifacts.list(destProjectId);
          expect(activeArtifacts.map((a) => a.slug)).not.toContain("old-notes");
          const allArtifacts = yield* artifacts.list(destProjectId, { includeArchived: true });
          expect(allArtifacts.map((a) => a.slug)).toContain("old-notes");

          // Board channels, tasks, DAG dependencies, posts, and stale claimed lease reset!
          const channels = yield* board.listChannels(destProjectId);
          expect(channels.map((c) => c.name)).toContain("ops");

          const task1 = yield* board.getTask(destProjectId, exported.seeded.task1.id);
          const task2 = yield* board.getTask(destProjectId, exported.seeded.task2.id);
          const task3 = yield* board.getTask(destProjectId, exported.seeded.task3.id);
          expect(task1.status).toBe("completed");
          expect(task1.linkedBranch).toBe("feat/project-hub");
          expect(task2.status).toBe("ready");
          expect(task2.claimedByThreadId).toBeNull();
          expect(task2.leaseExpiresAt).toBeNull();
          expect(task2.dependsOn).toEqual([task1.id]);
          expect(task3.status).toBe("waiting");
          expect(task3.dependsOn).toEqual([task2.id]);

          // Confirm lease_token column is NULL in SQLite too.
          const rawTask2 = yield* db.sql<{ readonly lease_token: string | null }>`
            SELECT lease_token FROM hub_tasks WHERE id = ${task2.id}
          `;
          expect(rawTask2[0]?.lease_token).toBeNull();

          const posts = yield* board.listPosts(destProjectId, { taskId: task2.id });
          expect(posts).toHaveLength(1);
          expect(posts[0]?.body).toContain("Promoting Project Hub state");
          expect(posts[0]?.artifactIds).toEqual([exported.seeded.specV1.artifact.id]);

          // Active timers preserved; canceled timer excluded.
          const destTimers = yield* timers.list(destProjectId);
          expect(destTimers).toHaveLength(2);
          expect(destTimers.map((t) => t.title).sort()).toEqual([
            "Hourly health check",
            "Morning digest",
          ]);
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("rejects corrupt checksums and path traversal attempts with zero side effects", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-bad-src-" });
      const destRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-bad-dst-" });
      const sourceProjectId = ProjectId.make("proj-src-valid");
      const destProjectId = ProjectId.make("proj-dst-safe");

      const validBundle = yield* Effect.gen(function* () {
        yield* seedRichSourceHub(sourceProjectId);
        const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
        return yield* transfer.exportProjectHubBundle(sourceProjectId);
      }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

      yield* Effect.gen(function* () {
        const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const db = yield* ProjectHubDb.ProjectHubDb;

        // 1. Tampered payload with stale bundleSha256 -> rejected.
        const tamperedGoal = {
          ...validBundle,
          payload: {
            ...validBundle.payload,
            config: {
              ...validBundle.payload.config,
              goal: "TAMPERED GOAL",
            },
          },
        };
        const tamperedExit = yield* Effect.exit(
          transfer.importProjectHubBundle(destProjectId, tamperedGoal),
        );
        expect(Exit.isFailure(tamperedExit)).toBe(true);

        // 2. Corrupt memory file sha256 (even if top-level bundleSha256 were recomputed).
        // Helper: re-export from validBundle structure with invalid memory sha256 or path traversal
        // by verifying schema / validation catches bad checksums and paths.
        const badBundleHash = {
          ...validBundle,
          bundleSha256: "0".repeat(64),
        };
        const badHashExit = yield* Effect.exit(
          transfer.importProjectHubBundle(destProjectId, badBundleHash),
        );
        expect(Exit.isFailure(badHashExit)).toBe(true);

        // 3. Recompute valid outer bundleSha256 for a bundle carrying a path traversal memory path
        //    and another carrying a path traversal artifact blob path, and ensure both are rejected.
        const computeOuterSha256 = (payload: unknown) =>
          Effect.gen(function* () {
            const digester = yield* Digest.Digest;
            const canonical = (value: unknown): unknown => {
              if (Array.isArray(value)) return value.map(canonical);
              if (value !== null && typeof value === "object") {
                const out: Record<string, unknown> = {};
                for (const key of Object.keys(value as Record<string, unknown>).sort()) {
                  const v = (value as Record<string, unknown>)[key];
                  if (v !== undefined) out[key] = canonical(v);
                }
                return out;
              }
              return value;
            };
            const digest = yield* digester.digest(
              Digest.sha256,
              new TextEncoder().encode(encodeJson(canonical(payload))),
            );
            return Hex.encode(digest);
          });

        const memTraversalPayload = {
          ...validBundle.payload,
          memoryFiles: validBundle.payload.memoryFiles.map((file, idx) =>
            idx === 0 ? { ...file, relPath: "../../escape.md" } : file,
          ),
        };
        const memTraversalBundle = {
          ...validBundle,
          bundleSha256: yield* computeOuterSha256(memTraversalPayload),
          payload: memTraversalPayload,
        };
        const memTraversalExit = yield* Effect.exit(
          transfer.importProjectHubBundle(destProjectId, memTraversalBundle),
        );
        expect(Exit.isFailure(memTraversalExit)).toBe(true);

        const artTraversalPayload = {
          ...validBundle.payload,
          artifactVersions: validBundle.payload.artifactVersions.map((ver, idx) =>
            idx === 0 ? { ...ver, storageRelPath: "../escaped-blob.md" } : ver,
          ),
        };
        const artTraversalBundle = {
          ...validBundle,
          bundleSha256: yield* computeOuterSha256(artTraversalPayload),
          payload: artTraversalPayload,
        };
        const artTraversalExit = yield* Effect.exit(
          transfer.importProjectHubBundle(destProjectId, artTraversalBundle),
        );
        expect(Exit.isFailure(artTraversalExit)).toBe(true);

        const corruptMemChecksumPayload = {
          ...validBundle.payload,
          memoryFiles: validBundle.payload.memoryFiles.map((file, idx) =>
            idx === 0 ? { ...file, sha256: "f".repeat(64) } : file,
          ),
        };
        const corruptMemChecksumBundle = {
          ...validBundle,
          bundleSha256: yield* computeOuterSha256(corruptMemChecksumPayload),
          payload: corruptMemChecksumPayload,
        };
        const corruptMemExit = yield* Effect.exit(
          transfer.importProjectHubBundle(destProjectId, corruptMemChecksumBundle),
        );
        expect(Exit.isFailure(corruptMemExit)).toBe(true);

        const corruptArtChecksumPayload = {
          ...validBundle.payload,
          artifactVersions: validBundle.payload.artifactVersions.map((ver, idx) =>
            idx === 0 ? { ...ver, sha256: "a".repeat(64) } : ver,
          ),
        };
        const corruptArtChecksumBundle = {
          ...validBundle,
          bundleSha256: yield* computeOuterSha256(corruptArtChecksumPayload),
          payload: corruptArtChecksumPayload,
        };
        const corruptArtExit = yield* Effect.exit(
          transfer.importProjectHubBundle(destProjectId, corruptArtChecksumBundle),
        );
        expect(Exit.isFailure(corruptArtExit)).toBe(true);

        // Destination DB & filesystem remain completely untouched.
        expect(yield* config.get(destProjectId)).toBeNull();
        expect(yield* fs.exists(db.projectDir(destProjectId))).toBe(false);
      }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "enforces overwrite protection, atomic replacement, and transactional rollback on cross-project ID collision",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-ow-src-" });
        const destRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-ow-dst-" });
        const sourceProjectId = ProjectId.make("proj-ow-src");
        const destProjectId = ProjectId.make("proj-ow-dst");
        const secondProjectId = ProjectId.make("proj-ow-second");

        const bundle = yield* Effect.gen(function* () {
          yield* seedRichSourceHub(sourceProjectId);
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          return yield* transfer.exportProjectHubBundle(sourceProjectId);
        }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

        yield* Effect.gen(function* () {
          const hub = yield* ProjectHubService.ProjectHubService;
          const memory = yield* ProjectMemoryService.ProjectMemoryService;
          const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
          const db = yield* ProjectHubDb.ProjectHubDb;

          // Pre-populate destination with a stale file that should survive rejected import
          // and disappear cleanly on overwrite import.
          yield* hub.enable({
            projectId: destProjectId,
            goal: "Old destination goal",
            createCoordinatorThread: false,
          });
          yield* memory.write({
            projectId: destProjectId,
            relPath: "stale.md",
            content: "Old stale memory file",
            actorKind: "user",
          });

          // Without overwrite -> fails with conflict and preserves old state.
          const conflictExit = yield* Effect.exit(
            transfer.importProjectHubBundle(destProjectId, bundle),
          );
          expect(Exit.isFailure(conflictExit)).toBe(true);
          expect((yield* hub.getConfig(destProjectId))?.goal).toBe("Old destination goal");
          expect(yield* fs.exists(path.join(db.memoryDir(destProjectId), "stale.md"))).toBe(true);

          // With overwrite -> atomically replaces DB rows and disk directory (stale.md removed).
          const overwritten = yield* transfer.importProjectHubBundle(destProjectId, bundle, {
            overwrite: true,
          });
          expect(overwritten.targetProjectId).toBe(destProjectId);
          expect((yield* hub.getConfig(destProjectId))?.goal).toBe(
            "Run Project Hub persistently on Devbox for laptop-closed control",
          );
          expect(yield* fs.exists(path.join(db.memoryDir(destProjectId), "stale.md"))).toBe(false);

          // Importing the same bundle into a SECOND project in the same DB hits global PK collision
          // -> rolls back cleanly, leaves no staging dirs, and does not disturb destProjectId.
          const collisionExit = yield* Effect.exit(
            transfer.importProjectHubBundle(secondProjectId, bundle),
          );
          expect(Exit.isFailure(collisionExit)).toBe(true);
          expect(yield* hub.getConfig(secondProjectId)).toBeNull();
          expect(yield* fs.exists(db.projectDir(secondProjectId))).toBe(false);

          const projectsEntries = yield* fs.readDirectory(path.join(db.rootDir, "projects"));
          expect(projectsEntries.some((name) => name.startsWith(".import-"))).toBe(false);
        }).pipe(Effect.provide(makeIsolatedEnv(destRoot)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("supports optional fresh Coordinator thread creation on import", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-coord-src-" });
      const destRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-coord-dst-" });
      const sourceProjectId = ProjectId.make("proj-coord-src");
      const destProjectId = ProjectId.make("proj-coord-dst");
      const freshThreadId = ThreadId.make("thread:devbox:coordinator-fresh");

      const bundle = yield* Effect.gen(function* () {
        yield* seedRichSourceHub(sourceProjectId);
        const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
        return yield* transfer.exportProjectHubBundle(sourceProjectId);
      }).pipe(Effect.provide(makeIsolatedEnv(sourceRoot)));

      const fakeThreadLaunchLayer = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
        launch: () =>
          Effect.succeed({
            threadId: freshThreadId,
          } as unknown as Effect.Success<
            ReturnType<ThreadLaunchService.ThreadLaunchService["Service"]["launch"]>
          >),
      } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]);

      yield* Effect.gen(function* () {
        const hub = yield* ProjectHubService.ProjectHubService;
        const summary = yield* hub.importBundle(destProjectId, bundle, {
          createCoordinatorThread: true,
        });
        expect(summary.coordinatorThreadId).toBe(freshThreadId);
        expect((yield* hub.getConfig(destProjectId))?.coordinatorThreadId).toBe(freshThreadId);
      }).pipe(
        Effect.provide(makeIsolatedEnv(destRoot, { threadLaunchLayer: fakeThreadLaunchLayer })),
      );
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("CLI `t3 project-hub list / export / import` migrates between isolated T3 homes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const macHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-cli-mac-" });
      const devboxHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-cli-devbox-" });
      const bundleFile = path.join(macHome, "exported-hub.json");

      const macHubRoot = path.join(macHome, "userdata", "project-hub");
      const devboxHubRoot = path.join(devboxHome, "userdata", "project-hub");
      const sourceProjectId = ProjectId.make("proj-cli-mac");
      const destProjectId = ProjectId.make("proj-cli-devbox");

      const buildDiskLayer = (hubRootDir: string) => {
        const dbLayer = ProjectHubDb.layerAtDir(hubRootDir);
        const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
        const inboxLayer = Layer.mergeAll(
          ProjectMemoryService.layer,
          ProjectArtifactService.layer,
          ProjectBoardService.layer,
          ProjectHubTransferService.layer,
        ).pipe(Layer.provideMerge(configLayer));
        return inboxLayer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
      };

      // Seed Mac disk hub directly via disk-backed services.
      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const board = yield* ProjectBoardService.ProjectBoardService;

        yield* config.upsert({
          projectId: sourceProjectId,
          enabled: true,
          goal: "CLI migration round-trip",
          coordinatorThreadId: ThreadId.make("thread:mac:old"),
        });
        yield* memory.write({
          projectId: sourceProjectId,
          relPath: "MEMORY.md",
          content: "# CLI Memory\nMigrated cleanly over SSH.",
          actorKind: "user",
        });
        yield* artifacts.publish({
          projectId: sourceProjectId,
          slug: "cli-doc",
          title: "CLI Doc",
          kind: "markdown",
          content: "# Hello Devbox",
        });
        yield* board.seedDefaultChannels(sourceProjectId);
        const task = yield* board.createTask({
          projectId: sourceProjectId,
          title: "In-flight Mac task",
        });
        yield* board.claimTask({
          projectId: sourceProjectId,
          taskId: task.id,
          claimedByThreadId: ThreadId.make("thread:mac:worker"),
        });
      }).pipe(Effect.provide(buildDiskLayer(macHubRoot)));

      // Run CLI commands: list, export, import!
      const cliRuntimeLayer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
      );
      const runCli = (args: ReadonlyArray<string>) =>
        Command.runWith(cli, { version: "0.0.0" })(args).pipe(Effect.provide(cliRuntimeLayer));

      yield* runCli(["project-hub", "list", "--base-dir", macHome, "--json"]);
      yield* runCli([
        "project-hub",
        "export",
        sourceProjectId,
        bundleFile,
        "--base-dir",
        macHome,
        "--json",
      ]);
      expect(yield* fs.exists(bundleFile)).toBe(true);

      yield* runCli([
        "project-hub",
        "import",
        destProjectId,
        bundleFile,
        "--base-dir",
        devboxHome,
        "--json",
      ]);

      // Verify imported disk-backed Devbox hub.
      yield* Effect.gen(function* () {
        const config = yield* ProjectHubConfigService.ProjectHubConfigService;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const artifacts = yield* ProjectArtifactService.ProjectArtifactService;
        const board = yield* ProjectBoardService.ProjectBoardService;

        const destCfg = yield* config.get(destProjectId);
        expect(destCfg?.goal).toBe("CLI migration round-trip");
        expect(destCfg?.coordinatorThreadId).toBeNull();

        const mem = yield* memory.read(destProjectId, "MEMORY.md");
        expect(mem.content).toContain("Migrated cleanly over SSH.");
        const hits = yield* memory.search(destProjectId, "SSH");
        expect(hits).toHaveLength(1);

        const art = yield* artifacts.read(destProjectId, "cli-doc");
        expect(art.content).toBe("# Hello Devbox");

        const tasks = yield* board.listTasks(destProjectId);
        expect(tasks).toHaveLength(1);
        expect(tasks[0]?.status).toBe("ready");
        expect(tasks[0]?.claimedByThreadId).toBeNull();
      }).pipe(Effect.provide(buildDiskLayer(devboxHubRoot)));
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
