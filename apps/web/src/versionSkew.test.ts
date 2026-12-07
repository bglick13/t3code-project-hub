import { EnvironmentId } from "@t3tools/contracts";
import type { ServerUpdateState } from "@t3tools/client-runtime/state/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const branding = vi.hoisted(() => ({ APP_VERSION: "0.0.34" }));
vi.mock("./branding", () => branding);
const cliReleaseState = vi.hoisted(() => ({ releaseRepository: undefined as string | undefined }));
vi.mock("@t3tools/shared/cliRelease", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/shared/cliRelease")>();
  return {
    ...actual,
    get CLI_RELEASE_REPOSITORY() {
      return cliReleaseState.releaseRepository ?? actual.CLI_RELEASE_REPOSITORY;
    },
  };
});

import { APP_VERSION } from "./branding";
import {
  buildVersionMismatchDismissalKey,
  dismissServerUpdateFailure,
  dismissVersionMismatch,
  isServerUpdateFailureDismissed,
  isVersionMismatchDismissed,
  manualServerUpdateCommand,
  resolveServerConfigVersionMismatch,
  resolveVersionMismatch,
} from "./versionSkew";

const MISMATCH_HINT =
  "Version mismatch. Try syncing the client and server to the same T3 Code version.";

describe("versionSkew", () => {
  it("updates only the proven install and safely quotes its paths", () => {
    expect(manualServerUpdateCommand("0.0.45", { kind: "npm-global", prefix: "/opt/node" })).toBe(
      "npm install --global --prefix '/opt/node' t3@0.0.45",
    );
    expect(
      manualServerUpdateCommand("0.0.45", { kind: "npm-global", prefix: "/opt/maria's node" }),
    ).toBe("npm install --global --prefix '/opt/maria'\\''s node' t3@0.0.45");
    expect(
      manualServerUpdateCommand("0.0.45", {
        kind: "t3-launcher",
        launcher: "t3",
        baseDir: "/home/u/.t3",
      }),
    ).toBe("'t3' update --base-dir '/home/u/.t3' 0.0.45");
    expect(
      manualServerUpdateCommand("0.0.45", {
        kind: "t3-launcher",
        launcher: "/opt/maria's bin/t3",
        baseDir: "/data/t3 home",
      }),
    ).toBe("'/opt/maria'\\''s bin/t3' update --base-dir '/data/t3 home' 0.0.45");
  });
  it("gives a fork's version a GitHub-release install command, since it is not on npm", () => {
    const fork = "pangramlabs/t3code-project-hub";
    const install =
      "curl -fsSL 'https://raw.githubusercontent.com/pangramlabs/t3code-project-hub/main/scripts/install.sh' | T3CODE_VERSION='0.1.13-hub.10' T3CODE_RELEASE_BASE_URL='https://github.com/pangramlabs/t3code-project-hub/releases/download' sh";
    // A standalone host, such as an SSH runtime launched directly, reports no installation.
    expect(manualServerUpdateCommand("0.1.13-hub.10", undefined, fork)).toBe(install);
    expect(
      manualServerUpdateCommand("0.1.13-hub.10", { kind: "npm-global", prefix: "/opt/node" }, fork),
    ).toBe(install);
    // The launcher downloads from the repository it was built for.
    expect(
      manualServerUpdateCommand(
        "0.1.13-hub.10",
        { kind: "t3-launcher", launcher: "t3", baseDir: "/home/u/.t3" },
        fork,
      ),
    ).toBe("'t3' update --base-dir '/home/u/.t3' 0.1.13-hub.10");
    expect(manualServerUpdateCommand("0.0.45", undefined, "pingdotgg/t3code")).toBe(
      "npx t3@0.0.45",
    );
  });

  beforeEach(() => {
    branding.APP_VERSION = "0.0.34";
    cliReleaseState.releaseRepository = undefined;
  });

  it("dismisses only the current failed attempt without clearing its retry state", () => {
    const failure = {
      status: "failed",
      stage: "downloading",
      fromVersion: "0.0.33",
      targetVersion: "0.0.34",
      message: "Download failed.",
    } as const satisfies ServerUpdateState;
    const retryFailure = { ...failure };
    const otherEnvironmentFailure = { ...failure };

    dismissServerUpdateFailure(failure);

    expect(isServerUpdateFailureDismissed(failure)).toBe(true);
    expect(failure.status).toBe("failed");
    expect(failure.message).toBe("Download failed.");
    expect(isServerUpdateFailureDismissed(retryFailure)).toBe(false);
    expect(isServerUpdateFailureDismissed(otherEnvironmentFailure)).toBe(false);
  });

  it("returns a mismatch when the server is behind the client", () => {
    expect(resolveVersionMismatch("0.0.33")).toEqual({
      clientVersion: "0.0.34",
      serverVersion: "0.0.33",
      hint: MISMATCH_HINT,
    });
  });

  it("does not warn when the server is ahead of the client", () => {
    expect(resolveVersionMismatch("0.0.35")).toBeNull();
    expect(resolveVersionMismatch("9.9.9")).toBeNull();
  });

  it("does not warn when a nightly and a stable build share a core version", () => {
    expect(resolveVersionMismatch("0.0.34-nightly.20260818.1124")).toBeNull();

    branding.APP_VERSION = "0.0.34-nightly.20260818.1124";
    expect(resolveVersionMismatch("0.0.34")).toBeNull();
  });

  it.each(["0.0.34-nightly.20260823.1124", "0.0.34-nightly.20260824.1124"])(
    "warns when nightly server %s is behind a nightly client on the same release",
    (serverVersion) => {
      branding.APP_VERSION = "0.0.34-nightly.20260824.1125";

      expect(resolveVersionMismatch(serverVersion)).toEqual({
        clientVersion: "0.0.34-nightly.20260824.1125",
        serverVersion,
        hint: MISMATCH_HINT,
      });
    },
  );

  it("warns when a fork server is behind a fork client on the same core release", () => {
    branding.APP_VERSION = "0.1.13-hub.10";
    expect(resolveVersionMismatch("0.1.13-hub.2")).toMatchObject({
      serverVersion: "0.1.13-hub.2",
    });
    expect(resolveVersionMismatch("0.1.13-hub.10")).toBeNull();
    expect(resolveVersionMismatch("0.1.13-hub.11")).toBeNull();
  });

  it("reports no mismatch for a server on another release repository", () => {
    const config = (releaseRepository?: string) => ({
      environment: {
        environmentId: EnvironmentId.make("remote"),
        label: "remote",
        platform: { os: "linux" as const, arch: "x64" as const },
        serverVersion: "0.0.30",
        ...(releaseRepository === undefined ? {} : { releaseRepository }),
        capabilities: { repositoryIdentity: true },
      },
    });
    // This build installs from upstream, so a fork server cannot take its version.
    expect(resolveServerConfigVersionMismatch(config("pangramlabs/t3code-project-hub"))).toBeNull();
    expect(resolveServerConfigVersionMismatch(config("bglick13/t3code-project-hub"))).toBeNull();
    expect(resolveServerConfigVersionMismatch(config())).toMatchObject({
      serverVersion: "0.0.30",
    });
  });

  it("recognizes legacy bglick13/t3code-project-hub servers as same train for pangramlabs/t3code-project-hub builds", () => {
    branding.APP_VERSION = "0.1.13-nightly.20261207.29";
    cliReleaseState.releaseRepository = "pangramlabs/t3code-project-hub";
    const config = (serverVersion: string, releaseRepository?: string) => ({
      environment: {
        environmentId: EnvironmentId.make("remote"),
        label: "remote",
        platform: { os: "linux" as const, arch: "x64" as const },
        serverVersion,
        ...(releaseRepository === undefined ? {} : { releaseRepository }),
        capabilities: { repositoryIdentity: true },
      },
    });
    expect(
      resolveServerConfigVersionMismatch(
        config("0.1.13-nightly.20261206.28", "bglick13/t3code-project-hub"),
      ),
    ).toMatchObject({
      clientVersion: "0.1.13-nightly.20261207.29",
      serverVersion: "0.1.13-nightly.20261206.28",
    });
    expect(
      resolveServerConfigVersionMismatch(
        config("0.1.13-nightly.20261206.28", "pangramlabs/t3code-project-hub"),
      ),
    ).toMatchObject({
      clientVersion: "0.1.13-nightly.20261207.29",
      serverVersion: "0.1.13-nightly.20261206.28",
    });
    expect(
      resolveServerConfigVersionMismatch(config("0.1.13-nightly.20261206.28", "pingdotgg/t3code")),
    ).toBeNull();
    expect(resolveServerConfigVersionMismatch(config("0.1.13-nightly.20261206.28"))).toBeNull();
  });

  // regression: #7579 versions were compared as strings, not semver
  it("treats a nightly server built past the client as ahead, not skew", () => {
    expect(resolveVersionMismatch("0.0.35-nightly.20260818.1124")).toBeNull();
  });

  it("still warns when a nightly client outruns the server by a release", () => {
    branding.APP_VERSION = "0.0.35-nightly.20260818.1124";

    expect(resolveVersionMismatch("0.0.34")).toEqual({
      clientVersion: "0.0.35-nightly.20260818.1124",
      serverVersion: "0.0.34",
      hint: MISMATCH_HINT,
    });
  });

  it("falls back to string inequality when a version is not semver", () => {
    expect(resolveVersionMismatch("dev")).toEqual({
      clientVersion: "0.0.34",
      serverVersion: "dev",
      hint: MISMATCH_HINT,
    });

    branding.APP_VERSION = "dev";
    expect(resolveVersionMismatch("dev")).toBeNull();
    expect(resolveVersionMismatch("0.0.34")).toMatchObject({ serverVersion: "0.0.34" });
  });

  it("keys dismissals by environment, client version, and server version", () => {
    const environmentId = EnvironmentId.make("environment-dismissal");
    const key = buildVersionMismatchDismissalKey(environmentId, {
      clientVersion: APP_VERSION,
      serverVersion: "9.9.9",
    });

    expect(isVersionMismatchDismissed(key)).toBe(false);

    dismissVersionMismatch(key);

    expect(isVersionMismatchDismissed(key)).toBe(true);
    expect(
      isVersionMismatchDismissed(
        buildVersionMismatchDismissalKey(environmentId, {
          clientVersion: APP_VERSION,
          serverVersion: "9.9.10",
        }),
      ),
    ).toBe(false);
  });
});
