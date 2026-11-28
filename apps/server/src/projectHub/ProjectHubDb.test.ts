import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as ProjectHubConfigService from "./ProjectHubConfigService.ts";
import * as ProjectHubDb from "./ProjectHubDb.ts";

const makeTestLayer = (suffix: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const rootDir = path.join(NodeOS.tmpdir(), `t3-project-hub-db-test-${suffix}`);
      return ProjectHubConfigService.layer.pipe(
        Layer.provideMerge(ProjectHubDb.layerMemory(rootDir)),
      );
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect("initializes isolated project-hub schema and persists config + summaries", () =>
  Effect.gen(function* () {
    const db = yield* ProjectHubDb.ProjectHubDb;
    const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
    const fs = yield* FileSystem.FileSystem;

    const projectId = ProjectId.make("proj-1");
    expect(yield* configService.isEnabled(projectId)).toBe(false);

    const created = yield* configService.upsert({
      projectId,
      goal: "Build T3 Project Hub",
      coordinatorThreadId: ThreadId.make("thread-coord-1"),
    });
    expect(created.enabled).toBe(true);
    expect(created.goal).toBe("Build T3 Project Hub");
    expect(created.coordinatorThreadId).toBe("thread-coord-1");
    expect(yield* configService.isEnabled(projectId)).toBe(true);

    const summaries = yield* configService.listSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      projectId: "proj-1",
      enabled: true,
      readyTaskCount: 0,
      unreadOutboxCount: 0,
    });

    const tables = yield* db.sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'hub_%'
    `;
    const names = tables.map((row) => row.name);
    expect(names).toContain("hub_projects");
    expect(names).toContain("hub_inbox_events");
    expect(names).toContain("hub_timers");
    expect(names).toContain("hub_memory_files");
    expect(names).toContain("hub_artifacts");
    expect(names).toContain("hub_tasks");
    expect(names).toContain("hub_outbox_messages");

    yield* fs.remove(db.rootDir, { recursive: true, force: true });
  }).pipe(Effect.provide(makeTestLayer("init-1"))),
);
