import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProjectId } from "@t3tools/contracts";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { expandHomePath } from "../os-jank.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

const encodePrettyJson = Schema.encodeSync(fromJsonStringPretty(Schema.Unknown));

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit machine-readable JSON output."),
  Flag.withDefault(false),
);

const overwriteFlag = Flag.Boolean("overwrite").pipe(
  Flag.withDescription("Replace an existing Project Hub on the destination project."),
  Flag.withDefault(false),
);

const preserveCoordinatorThreadFlag = Flag.Boolean("preserve-coordinator-thread").pipe(
  Flag.withDescription(
    "Keep the source coordinatorThreadId instead of resetting it to null on import.",
  ),
  Flag.withDefault(false),
);

const loadTransferModules = () =>
  Effect.promise(() =>
    Promise.all([
      import("../projectHub/ProjectHubDb.ts"),
      import("../projectHub/ProjectHubConfigService.ts"),
      import("../projectHub/ProjectHubTransferService.ts"),
    ]),
  );

const failCliUserError = (message: string) =>
  Effect.fail(new CliError.UserError({ cause: message }));

const makeTransferLayer = Effect.fn("cli.projectHub.makeTransferLayer")(function* (
  projectHubRootDir: string,
) {
  const [ProjectHubDb, ProjectHubConfigService, ProjectHubTransferService] =
    yield* loadTransferModules();
  const dbLayer = ProjectHubDb.layerAtDir(projectHubRootDir);
  const configLayer = ProjectHubConfigService.layer.pipe(Layer.provideMerge(dbLayer));
  const transferLayer = ProjectHubTransferService.layer.pipe(
    Layer.provideMerge(configLayer),
    Layer.provide(NodeCrypto.layer),
  );
  return {
    ProjectHubConfigService,
    ProjectHubTransferService,
    layer: transferLayer,
  };
});

const listCommand = Command.make("list", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List Project Hubs stored in this T3 Code home."),
  Command.withHandler(
    Effect.fn("cli.projectHub.list")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        quietLogs: flags.json,
        prepareDirectories: false,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hubRootDir = path.join(config.stateDir, "project-hub");
      const hubDbPath = path.join(hubRootDir, "project-hub.sqlite");

      if (!(yield* fs.exists(hubDbPath))) {
        if (flags.json) {
          yield* Console.log(encodePrettyJson({ summaries: [] }));
        } else {
          yield* Console.log(`No Project Hub database found at ${hubDbPath}.`);
        }
        return;
      }

      const { ProjectHubConfigService, layer } = yield* makeTransferLayer(hubRootDir);
      const summaries = yield* Effect.gen(function* () {
        const configService = yield* ProjectHubConfigService.ProjectHubConfigService;
        return yield* configService.listSummaries();
      }).pipe(
        Effect.provide(layer),
        Effect.catch((error) => failCliUserError(error.message)),
      );

      if (flags.json) {
        yield* Console.log(encodePrettyJson({ summaries }));
        return;
      }

      if (summaries.length === 0) {
        yield* Console.log("No Project Hubs found.");
        return;
      }

      for (const summary of summaries) {
        const status = summary.enabled ? "enabled" : "disabled";
        const goal = summary.goal.trim().length > 0 ? `: ${summary.goal.trim().slice(0, 80)}` : "";
        yield* Console.log(
          `${summary.projectId} [${status}] ready=${summary.readyTaskCount} claimed=${summary.claimedTaskCount} blocked=${summary.blockedTaskCount} coordinator=${summary.coordinatorThreadId ?? "none"}${goal}`,
        );
      }
    }),
  ),
);

const exportCommand = Command.make("export", {
  ...projectLocationFlags,
  json: jsonFlag,
  projectId: Argument.String("projectId").pipe(
    Argument.withDescription("Source project ID to export from Project Hub."),
  ),
  outFile: Argument.String("outFile").pipe(
    Argument.withDescription("Destination path for the portable JSON bundle."),
  ),
}).pipe(
  Command.withDescription(
    "Export a Project Hub (config, memory, artifacts, board, active timers) into a verified portable bundle.",
  ),
  Command.withHandler(
    Effect.fn("cli.projectHub.export")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        quietLogs: flags.json,
        prepareDirectories: false,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hubRootDir = path.join(config.stateDir, "project-hub");
      const hubDbPath = path.join(hubRootDir, "project-hub.sqlite");

      if (!(yield* fs.exists(hubDbPath))) {
        return yield* failCliUserError(`No Project Hub database found at ${hubDbPath}.`);
      }

      const expandedOutFile = yield* expandHomePath(flags.outFile);
      const { ProjectHubTransferService, layer } = yield* makeTransferLayer(hubRootDir);
      const result = yield* Effect.gen(function* () {
        const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
        return yield* transfer.exportProjectHubBundleToFile(
          ProjectId.make(flags.projectId),
          expandedOutFile,
        );
      }).pipe(
        Effect.provide(layer),
        Effect.catch((error) => failCliUserError(error.message)),
      );

      if (flags.json) {
        yield* Console.log(
          encodePrettyJson({
            outFile: result.outFile,
            byteSize: result.byteSize,
            sourceProjectId: result.bundle.sourceProjectId,
            bundleSha256: result.bundle.bundleSha256,
            counts: {
              memoryFiles: result.bundle.payload.memoryFiles.length,
              memoryRevisions: result.bundle.payload.memoryRevisions.length,
              artifacts: result.bundle.payload.artifacts.length,
              artifactVersions: result.bundle.payload.artifactVersions.length,
              channels: result.bundle.payload.channels.length,
              tasks: result.bundle.payload.tasks.length,
              taskDeps: result.bundle.payload.taskDeps.length,
              posts: result.bundle.payload.posts.length,
              timers: result.bundle.payload.timers.length,
            },
          }),
        );
        return;
      }

      const { payload } = result.bundle;
      yield* Console.log(
        [
          `Exported Project Hub '${result.bundle.sourceProjectId}' to ${result.outFile}`,
          `  Bundle SHA-256: ${result.bundle.bundleSha256}`,
          `  Size: ${result.byteSize} bytes`,
          `  Contents: ${payload.memoryFiles.length} memory files (${payload.memoryRevisions.length} revisions), ${payload.artifacts.length} artifacts (${payload.artifactVersions.length} versions), ${payload.channels.length} channels, ${payload.tasks.length} tasks, ${payload.posts.length} posts, ${payload.timers.length} active timers`,
        ].join("\n"),
      );
    }),
  ),
);

const importCommand = Command.make("import", {
  ...projectLocationFlags,
  json: jsonFlag,
  overwrite: overwriteFlag,
  preserveCoordinatorThread: preserveCoordinatorThreadFlag,
  projectId: Argument.String("projectId").pipe(
    Argument.withDescription("Destination project ID on this environment."),
  ),
  inFile: Argument.String("inFile").pipe(
    Argument.withDescription("Path to the exported Project Hub bundle JSON file."),
  ),
}).pipe(
  Command.withDescription(
    "Verify and atomically import a Project Hub bundle into a project on this environment.",
  ),
  Command.withHandler(
    Effect.fn("cli.projectHub.import")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        quietLogs: flags.json,
        prepareDirectories: true,
      });
      const path = yield* Path.Path;
      const hubRootDir = path.join(config.stateDir, "project-hub");
      const expandedInFile = yield* expandHomePath(flags.inFile);
      const { ProjectHubTransferService, layer } = yield* makeTransferLayer(hubRootDir);

      const summary = yield* Effect.gen(function* () {
        const transfer = yield* ProjectHubTransferService.ProjectHubTransferService;
        return yield* transfer.importProjectHubBundleFromFile(
          ProjectId.make(flags.projectId),
          expandedInFile,
          {
            overwrite: flags.overwrite,
            preserveCoordinatorThreadId: flags.preserveCoordinatorThread,
          },
        );
      }).pipe(
        Effect.provide(layer),
        Effect.catch((error) => failCliUserError(error.message)),
      );

      if (flags.json) {
        yield* Console.log(encodePrettyJson(summary));
        return;
      }

      yield* Console.log(
        [
          `Imported Project Hub '${summary.sourceProjectId}' -> '${summary.targetProjectId}'`,
          `  Bundle SHA-256: ${summary.bundleSha256}`,
          `  Coordinator thread: ${summary.coordinatorThreadId ?? "reset (create a fresh Coordinator thread on this host)"}`,
          `  Contents: ${summary.memoryFileCount} memory files (${summary.memoryRevisionCount} revisions), ${summary.artifactCount} artifacts (${summary.artifactVersionCount} versions), ${summary.channelCount} channels, ${summary.taskCount} tasks (${summary.resetClaimedTasks} claimed leases reset to ready), ${summary.postCount} posts, ${summary.timerCount} active timers`,
          "  Next: Restart the T3 Code server if it was running, then open Project Hub to create the host's Coordinator thread.",
        ].join("\n"),
      );
    }),
  ),
);

export const projectHubCommand = Command.make("project-hub").pipe(
  Command.withDescription("Export, import, and inspect isolated Project Hub state."),
  Command.withSubcommands([listCommand, exportCommand, importCommand]),
);
