// @effect-diagnostics nodeBuiltinImport:off - Builds throwaway git repos to exercise the worktree guards.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  FORK_CONNECT_RELAY_COMPANY,
  FORK_PRODUCT_NAME,
  FORK_UPSTREAM_COMPANY,
  FORK_UPSTREAM_NAME,
} from "@t3tools/shared/forkNotice";
import {
  applyPatch,
  assertDisposableWorktree,
  brandOverlayEnv,
  globToRegExp,
  isBrandOverlayOnlyDirt,
  MARKER_FILE,
  parsePorcelainPaths,
  readManifest,
  rekeyCatalogs,
  renderTemplate,
  selectModelFacingFiles,
  selectSubstitutionFiles,
  substituteText,
  type BrandManifest,
} from "./brand-overlay.ts";
import { resolvePersonalDesktopBuildOverlay } from "./desktop-packaging-overlay.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const manifest = readManifest(repoRoot);
const tracked = NodeChildProcess.execFileSync("git", ["ls-files"], {
  cwd: repoRoot,
  encoding: "utf8",
  maxBuffer: 256 * 1024 * 1024,
})
  .split("\n")
  .filter(Boolean);

const fixture: BrandManifest = {
  ...manifest,
  protect: [{ file: "a/peer.ts", text: 'PREFIX = "T3 Code · "' }],
  localeVariants: { de: [["T3-Code", "{{displayNameHyphenated}}"]] },
};

describe("substituteText", () => {
  it("replaces the exact phrase and leaves protected literals byte-identical", () => {
    const source =
      'export const PREFIX = "T3 Code · ";\nconst title = "Open T3 Code";\nt3code T3CODE_HOME';
    const result = substituteText(source, "a/peer.ts", fixture);
    expect(result.count).toBe(1);
    expect(result.text).toBe(
      'export const PREFIX = "T3 Code · ";\nconst title = "Open B3 Project Hub";\nt3code T3CODE_HOME',
    );
  });

  it("leaves GT translator context alone so keys of unchanged English stay put", () => {
    const source =
      'gt("server", { $context: "noun, the T3 Code server" }); <T context="T3 Code">Open T3 Code</T>';
    expect(substituteText(source, "x.tsx", fixture).text).toBe(
      'gt("server", { $context: "noun, the T3 Code server" }); <T context="T3 Code">Open B3 Project Hub</T>',
    );
  });

  it("protects literals only in their own file", () => {
    expect(substituteText('PREFIX = "T3 Code · "', "b/other.ts", fixture).count).toBe(1);
  });
});

describe("file selection", () => {
  it("matches globs on path segments", () => {
    expect(globToRegExp("packages/provider-*/src/**").test("packages/provider-pi/src/a/b.ts")).toBe(
      true,
    );
    expect(globToRegExp("packages/provider-*/src/**").test("packages/provider-pi/test/b.ts")).toBe(
      false,
    );
    expect(globToRegExp("**/*.test.*").test("apps/web/src/a.test.tsx")).toBe(true);
    expect(globToRegExp("**/translations/**").test("apps/web/src/i18n/translations/de.json")).toBe(
      true,
    );
  });

  it("never substitutes tests, catalogs, legacy profile names, or model-facing text", () => {
    const selected = selectSubstitutionFiles(
      [
        "apps/web/src/App.tsx",
        "apps/web/src/App.test.tsx",
        "apps/web/src/i18n/translations/de.json",
        "apps/desktop/src/app/DesktopUserData.ts",
        "apps/server/src/mcp/McpHttpServer.ts",
        "packages/provider-core/src/server/runtimeInstructions.ts",
        "packages/shared/src/forkNotice.ts",
        "docs/user/index.md",
      ],
      manifest,
    );
    expect(selected).toEqual(["apps/web/src/App.tsx"]);
  });
});

describe("applyPatch", () => {
  const patch = { file: "x.ts", find: 'SUFFIX = "Code"', replace: 'SUFFIX = "{{shortName}}"' };

  it("rewrites an anchor that matches exactly once", () => {
    expect(applyPatch('const SUFFIX = "Code";', patch, manifest)).toBe(
      'const SUFFIX = "Project Hub";',
    );
  });

  it("fails loudly when upstream drops or duplicates the anchor", () => {
    expect(() => applyPatch("nothing here", patch, manifest)).toThrow(/matched 0 times/);
    expect(() => applyPatch('SUFFIX = "Code" SUFFIX = "Code"', patch, manifest)).toThrow(
      /matched 2 times/,
    );
  });
});

describe("rekeyCatalogs", () => {
  const jsx = ["Open ", { c: "T3 Code", t: "b" }, " now"];
  const oldEn = { k1: "Restart T3 Code.", k2: "Keep me", k3: jsx, k4: "Quit" };
  const newEn = {
    n1: "Restart B3 Project Hub.",
    k2: "Keep me",
    n3: ["Open ", { c: "B3 Project Hub", t: "b" }, " now"],
    k4: "Quit",
  };

  it("moves brand translations to their new keys and leaves the rest untouched", () => {
    const { locales, moved } = rekeyCatalogs({
      app: "apps/web",
      oldEn,
      newEn,
      locales: {
        de: {
          k1: "T3 Code neu starten.",
          k2: "Behalte mich",
          k3: ["Öffne ", { c: "T3-Code-App", t: "b" }],
          k4: "Beenden",
        },
        ja: { k1: "再起動してください。", k2: "残す", k3: ["開く"], k4: "T3 Code を終了" },
      },
      manifest: fixture,
    });
    expect(moved).toBe(2);
    expect(locales.de).toEqual({
      n1: "B3 Project Hub neu starten.",
      k2: "Behalte mich",
      n3: ["Öffne ", { c: "B3-Project-Hub-App", t: "b" }],
      k4: "Beenden",
    });
    // Japanese drops the name in one string and adds it in another; both end up rebranded.
    expect(locales.ja).toEqual({
      n1: "再起動してください。",
      k2: "残す",
      n3: ["開く"],
      k4: "B3 Project Hub を終了",
    });
  });

  it("refuses an ambiguous or unexplained regeneration", () => {
    expect(() =>
      rekeyCatalogs({
        app: "apps/web",
        oldEn: { k1: "Restart T3 Code." },
        newEn: { a: "Restart B3 Project Hub.", b: "Restart B3 Project Hub." },
        locales: {},
        manifest: fixture,
      }),
    ).toThrow(/matched 2 regenerated keys/);
    expect(() =>
      rekeyCatalogs({
        app: "apps/web",
        oldEn: { k1: "Gone" },
        newEn: { z: "New" },
        locales: {},
        manifest: fixture,
      }),
    ).toThrow(/without a brand change[\s\S]*no source entry/);
  });

  it("keeps translations of English that still names the upstream", () => {
    const { locales } = rekeyCatalogs({
      app: "apps/desktop",
      oldEn: { k: "Migrate T3 Code (Alpha) data" },
      newEn: { k: "Migrate T3 Code (Alpha) data" },
      locales: { de: { k: "T3 Code (Alpha) migrieren" } },
      manifest: fixture,
    });
    expect(locales.de).toEqual({ k: "T3 Code (Alpha) migrieren" });
  });
});

describe("brand/brand.json", () => {
  it("only names files and anchors that exist in this tree", () => {
    for (const pattern of manifest.modelFacing) {
      const regex = globToRegExp(pattern);
      expect(
        tracked.some((file) => regex.test(file)),
        pattern,
      ).toBe(true);
    }
    for (const entry of [...manifest.protect, ...manifest.sentinels]) {
      expect(
        NodeFS.readFileSync(NodePath.join(repoRoot, entry.file), "utf8"),
        entry.file,
      ).toContain(entry.text);
    }
    for (const patch of manifest.patches) {
      const text = NodeFS.readFileSync(NodePath.join(repoRoot, patch.file), "utf8");
      expect(() => applyPatch(text, patch, manifest), patch.file).not.toThrow();
    }
    for (const file of tracked.filter((path) => path.startsWith("brand/files/"))) {
      const target = file.slice("brand/files/".length);
      expect(NodeFS.existsSync(NodePath.join(repoRoot, target)), target).toBe(true);
      expect(() =>
        renderTemplate(NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8"), manifest),
      ).not.toThrow();
    }
  });

  it("keeps every model-facing file that names the upstream out of the substitution", () => {
    const modelFacing = selectModelFacingFiles(tracked, manifest).filter((file) =>
      NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8").includes(manifest.upstreamName),
    );
    expect(modelFacing.length).toBeGreaterThan(5);
    const substituted = new Set(selectSubstitutionFiles(tracked, manifest));
    expect(modelFacing.filter((file) => substituted.has(file))).toEqual([]);
  });

  it("matches the product name the trunk fork notice renders", () => {
    expect(FORK_PRODUCT_NAME).toBe(manifest.displayName);
    expect(manifest.notice).toContain(FORK_UPSTREAM_NAME);
    expect(manifest.notice).toContain(FORK_UPSTREAM_COMPANY);
    expect(manifest.connectLabel).toContain(FORK_CONNECT_RELAY_COMPANY);
  });
});

describe("brandOverlayEnv", () => {
  it("produces desktop env the T-207 overlay accepts for both flavors", () => {
    const personal = brandOverlayEnv(manifest, "personal");
    const personalOverlay = resolvePersonalDesktopBuildOverlay({
      ...personal.desktop,
      HOME: "/Users/ben",
    });
    expect(personalOverlay).toMatchObject({
      mode: "replace",
      appId: "com.bglick13.projecthub",
      productName: "B3 Project Hub",
      urlSchemes: ["projecthub", "t3code"],
      runtimeOverlay: { mode: "replace", productName: "B3 Project Hub", urlScheme: "projecthub" },
    });
    expect(personal.mobile).toMatchObject({
      T3CODE_MOBILE_URL_SCHEME: "projecthub",
      T3CODE_MOBILE_APP_NAME: "Project Hub",
    });

    const publicOverlay = resolvePersonalDesktopBuildOverlay({
      ...brandOverlayEnv(manifest, "public").desktop,
      HOME: "/Users/ben",
    });
    expect(publicOverlay).toMatchObject({
      mode: "coexist",
      urlSchemes: ["projecthub"],
      runtimeOverlay: {
        mode: "coexist",
        userDataDir: "projecthub",
        defaultBaseDir: "~/.projecthub",
      },
    });
  });
});

describe("worktree guards", () => {
  const git = (cwd: string, ...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });

  it("accepts only a clean, unbranded linked worktree", () => {
    const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "brand-guard-"));
    try {
      const main = NodePath.join(base, "main");
      NodeFS.mkdirSync(main);
      git(main, "init", "-q");
      NodeFS.writeFileSync(NodePath.join(main, "a.txt"), "a");
      git(main, "add", ".");
      git(main, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "a");
      expect(() => assertDisposableWorktree(main, repoRoot)).toThrow(/main checkout/);

      const linked = NodePath.join(base, "linked");
      git(main, "worktree", "add", "-q", "--detach", linked);
      expect(() => assertDisposableWorktree(linked, linked)).toThrow(/running this script/);
      expect(() => assertDisposableWorktree(linked, repoRoot)).not.toThrow();

      NodeFS.writeFileSync(NodePath.join(linked, "a.txt"), "changed");
      expect(() => assertDisposableWorktree(linked, repoRoot)).toThrow(/uncommitted/);
      git(linked, "checkout", "--", "a.txt");
      NodeFS.writeFileSync(NodePath.join(linked, MARKER_FILE), "{}");
      expect(() => assertDisposableWorktree(linked, repoRoot)).toThrow(/already has/);
    } finally {
      NodeFS.rmSync(base, { recursive: true, force: true });
    }
  });

  it("lets build scripts accept only dirt the overlay recorded", () => {
    const marker = { touched: ["apps/web/src/a.ts"] };
    expect(isBrandOverlayOnlyDirt(marker, ["apps/web/src/a.ts", MARKER_FILE])).toBe(true);
    expect(isBrandOverlayOnlyDirt(marker, ["apps/web/src/b.ts"])).toBe(false);
    expect(isBrandOverlayOnlyDirt(undefined, [])).toBe(false);
    expect(parsePorcelainPaths("M apps/a.ts\n M apps/b.ts\n?? .brand-overlay.json\n")).toEqual([
      "apps/a.ts",
      "apps/b.ts",
      ".brand-overlay.json",
    ]);
  });
});
