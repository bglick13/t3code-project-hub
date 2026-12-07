import { describe, expect, it } from "vite-plus/test";

import {
  cliArchiveTarCommand,
  foreignCliReleaseRepository,
  newestCliReleaseVersion,
  parseChecksums,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "preview", { includeDrafts: true })).toBe(
      "1.2.4-preview.20260912.9",
    );
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });

  it("picks the highest version when an older release was published later", () => {
    const releases = [
      { tag_name: "v0.1.13-hub.2" },
      { tag_name: "v0.1.13-hub.10" },
      { tag_name: "v0.1.13-nightly.20261130.13" },
    ];
    expect(newestCliReleaseVersion(releases, "stable")).toBe("0.1.13-hub.10");
    expect(
      newestCliReleaseVersion([{ tag_name: "v1.2.2" }, { tag_name: "v1.2.3" }], "stable"),
    ).toBe("1.2.3");
  });

  it("treats the legacy bglick13/t3code-project-hub slug as equivalent to pangramlabs/t3code-project-hub", () => {
    expect(
      foreignCliReleaseRepository("bglick13/t3code-project-hub", "pangramlabs/t3code-project-hub"),
    ).toBeNull();
    expect(
      foreignCliReleaseRepository("BGLICK13/T3Code-Project-Hub", "PANGRAMLABS/T3Code-Project-Hub"),
    ).toBeNull();
    expect(
      foreignCliReleaseRepository("pangramlabs/t3code-project-hub", "bglick13/t3code-project-hub"),
    ).toBeNull();
    expect(
      foreignCliReleaseRepository(
        "pangramlabs/t3code-project-hub",
        "pangramlabs/t3code-project-hub",
      ),
    ).toBeNull();
  });

  it("still treats upstream and unrelated repositories as foreign to pangramlabs/t3code-project-hub", () => {
    expect(foreignCliReleaseRepository("pingdotgg/t3code", "pangramlabs/t3code-project-hub")).toBe(
      "pingdotgg/t3code",
    );
    expect(foreignCliReleaseRepository(undefined, "pangramlabs/t3code-project-hub")).toBe(
      "pingdotgg/t3code",
    );
    expect(foreignCliReleaseRepository("other/t3code-fork", "pangramlabs/t3code-project-hub")).toBe(
      "other/t3code-fork",
    );
    expect(foreignCliReleaseRepository("bglick13/t3code-project-hub", undefined)).toBe(
      "bglick13/t3code-project-hub",
    );
    expect(foreignCliReleaseRepository("pangramlabs/t3code-project-hub", undefined)).toBe(
      "pangramlabs/t3code-project-hub",
    );
  });
});
