import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { resolveHubPaths } from "./projectHub.ts";

const fakeHome = "/fake-home";
const devUrl = new URL("http://localhost:5733");

const resolveWith = (
  flags: { readonly baseDir?: string; readonly devUrl?: URL },
  env: Record<string, string> = {},
) =>
  resolveHubPaths({
    baseDir: Option.fromUndefinedOr(flags.baseDir),
    devUrl: Option.fromUndefinedOr(flags.devUrl),
  }).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    Effect.provideService(HostProcess.HomeDirectory, fakeHome),
    Effect.provide(NodeServices.layer),
  );

describe("project-hub state dir", () => {
  it.effect("defaults to <home>/.t3/userdata", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const paths = yield* resolveWith({});
      expect(paths.baseDir).toBe(join(fakeHome, ".t3"));
      expect(paths.stateDir).toBe(join(fakeHome, ".t3", "userdata"));
      expect(paths.hubDbPath).toBe(
        join(fakeHome, ".t3", "userdata", "project-hub", "project-hub.sqlite"),
      );
      expect(paths.hasExplicitBaseDirFlag).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("follows a dev server's state with --dev-url or VITE_DEV_SERVER_URL", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const devState = join(fakeHome, ".t3", "dev");
      expect((yield* resolveWith({ devUrl })).stateDir).toBe(devState);
      const fromEnv = yield* resolveWith({}, { VITE_DEV_SERVER_URL: devUrl.href });
      expect(fromEnv.stateDir).toBe(devState);
      expect(fromEnv.hubRootDir).toBe(join(devState, "project-hub"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps userdata for an explicit home, as the server does", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const fromFlag = yield* resolveWith({ baseDir: "/worktree/.t3", devUrl });
      expect(fromFlag.stateDir).toBe(join("/worktree/.t3", "userdata"));
      expect(fromFlag.hasExplicitBaseDirFlag).toBe(true);

      const fromEnv = yield* resolveWith(
        {},
        { T3CODE_HOME: "/env-home", VITE_DEV_SERVER_URL: devUrl.href },
      );
      expect(fromEnv.stateDir).toBe(join("/env-home", "userdata"));
      expect(fromEnv.hasExplicitBaseDirFlag).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
