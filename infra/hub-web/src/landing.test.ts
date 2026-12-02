// @effect-diagnostics nodeBuiltinImport:off - Reads checked-in files synchronously.
import * as NodeFS from "node:fs";

import { forkNoticeText, FORK_PRODUCT_NAME } from "@t3tools/shared/forkNotice";
import { buildT3ProjectFileJsonSchema } from "@t3tools/shared/t3ProjectFile";
import { describe, expect, it } from "vite-plus/test";

import { LANDING_ASSETS_CONFIG, LANDING_HEADERS } from "./landingAssets.ts";

const readText = (relativePath: string) =>
  NodeFS.readFileSync(new URL(relativePath, import.meta.url), "utf8");

const plainText = (html: string) =>
  html
    .replace(/<style[\s\S]*?<\/style>/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&amp;/gu, "&")
    .replace(/\s+/gu, " ");

const landing = readText("../landing/index.html");
const startPage = readText("../landing/start/index.html");
const privacyPage = readText("../landing/privacy-policy/index.html");
const legalPage = readText("../landing/legal/index.html");
const alchemyConfig = readText("../alchemy.run.ts");
const brand = JSON.parse(readText("../../../brand/brand.json")) as {
  readonly urls: { readonly releases: string; readonly repository: string };
};

describe("b3hub.dev landing page", () => {
  const text = plainText(landing);

  it("names the fork and states the unofficial notice TRADEMARK.md requires", () => {
    expect(landing).toContain(`<title>${FORK_PRODUCT_NAME}</title>`);
    expect(text).toContain(forkNoticeText());
  });

  it("links /start, the hosted app, and the releases page from the hero actions", () => {
    const heroNav = landing.match(/<nav class="actions"[\s\S]*?<\/nav>/u)?.[0] ?? "";
    expect(heroNav).toContain('href="/start"');
    expect(heroNav).toContain('href="https://app.b3hub.dev"');
    expect(heroNav).toContain(`href="${brand.urls.releases}"`);
    expect(landing).not.toContain("/releases/latest");
  });

  it("describes the actual published release targets without advertising unavailable desktop installers", () => {
    expect(text).toContain("Apple Silicon macOS (.dmg)");
    expect(text).toContain("Linux x64/arm64 CLI/server archives");
    expect(text).toContain("app.b3hub.dev");
    expect(text).not.toMatch(/Desktop builds for macOS, Windows, and Linux/iu);
    expect(text).not.toMatch(/\bWindows\b/iu);
  });

  it("stays compatible with the strict static-asset CSP", () => {
    expect(landing).not.toMatch(/<script\b/iu);
    expect(landing).not.toMatch(/<link\b[^>]+rel=["']stylesheet["']/iu);
    expect(landing).not.toMatch(/<img\b/iu);
  });
});

describe("b3hub.dev /start get-started guide", () => {
  const text = plainText(startPage);
  const stepText = (id: string) => {
    const match = startPage.match(
      new RegExp(
        `<li class="step" id="${id}">[\\s\\S]*?<\\/li>(?=\\s*(?:<li class="step"|<\\/ol>))`,
        "u",
      ),
    );
    return plainText(match?.[0] ?? "");
  };

  it("names the fork, states the unofficial notice, and supports light and dark mode", () => {
    expect(startPage).toContain(`<title>Get Started — ${FORK_PRODUCT_NAME}</title>`);
    expect(text).toContain(forkNoticeText());
    expect(startPage).toContain("color-scheme: light dark");
    expect(startPage).toContain("@media (prefers-color-scheme: dark)");
    expect(startPage).toContain('href="/"');
    expect(startPage).toContain('href="https://app.b3hub.dev"');
  });

  it("links directly to GitHub Releases instead of /releases/latest", () => {
    expect(startPage).toContain(`href="${brand.urls.releases}"`);
    expect(startPage).not.toContain("/releases/latest");
  });

  it("covers all six onboarding steps in product language", () => {
    // 1. Desktop app download, accurate platform matrix, macOS Gatekeeper guidance, and in-app updater
    const downloadStep = stepText("download");
    expect(downloadStep).toContain("Apple Silicon macOS ( .dmg )");
    expect(downloadStep).toContain("Linux x64 / arm64 CLI/server archives");
    expect(downloadStep).toContain("newest release at the top");
    expect(downloadStep).toContain("app.b3hub.dev");
    expect(downloadStep).not.toMatch(/desktop build for macOS, Windows, or Linux/iu);
    expect(downloadStep).toContain("Gatekeeper");
    expect(downloadStep).toContain("Privacy & Security");
    expect(downloadStep).toContain("Open Anyway");
    expect(downloadStep).toContain("Update");

    // 2. B3 sign-in, T3 Connect / B3 Relay, and early dogfooding approval
    expect(startPage).toContain('href="https://accounts.b3hub.dev"');
    expect(text).toContain("T3 Connect");
    expect(text).toContain("relay.b3hub.dev");
    expect(text).toContain("Ben");

    // 3. Remote Linux devbox over SSH + enabling T3 Connect on the remote devbox + phone access
    const remoteStep = stepText("remote-and-phone");
    expect(remoteStep).toContain("Remote Linux devbox over SSH");
    expect(remoteStep).not.toContain("Remote Linux or Mac devbox");
    expect(remoteStep).toContain("Linux x64 / arm64 devbox");
    expect(remoteStep).toContain("Settings → Environments");
    expect(remoteStep).toContain("Enable T3 Connect on the remote devbox itself");
    expect(remoteStep).toContain("Already running upstream t3 on this devbox?");
    expect(remoteStep).toContain("t3code.service");
    expect(remoteStep).toContain(
      "curl -fsSL https://raw.githubusercontent.com/bglick13/t3code-project-hub/main/scripts/install.sh | T3CODE_CHANNEL=nightly sh && ~/.local/bin/t3 service install",
    );
    expect(remoteStep).toContain("Settings → Sharing & access");
    expect(remoteStep).toContain("Showing access for");
    expect(remoteStep).toContain("TestFlight");
    expect(remoteStep).toContain("app.b3hub.dev");
    expect(remoteStep.indexOf("Enable T3 Connect on the remote devbox itself")).toBeLessThan(
      remoteStep.indexOf("Already running upstream t3 on this devbox?"),
    );
    expect(remoteStep.indexOf("Already running upstream t3 on this devbox?")).toBeLessThan(
      remoteStep.indexOf("Phone access"),
    );

    // 4. Claude.ai / MCP connector setup (with remote devbox T3 Connect prerequisite)
    const mcpStep = stepText("connect-claude");
    expect(mcpStep).toContain("Settings → Sharing & access");
    expect(mcpStep).toContain("T3 Connect on that remote devbox first");
    expect(mcpStep).toContain("MCP URL");
    expect(mcpStep).toContain("Copy MCP URL");
    expect(startPage).toContain('href="https://claude.ai"');
    expect(mcpStep).toContain("Add custom connector");

    // 5. Project Hub enablement, MCP bootstrap, and core concepts
    const hubStep = stepText("project-hub");
    expect(hubStep).not.toMatch(/switch to the Project Hub tab/iu);
    expect(hubStep).toContain("right-hand project panel");
    expect(hubStep).toContain("Project Settings");
    expect(hubStep).toContain("Cmd+K");
    expect(hubStep).toContain("orbit icon");
    expect(hubStep).toContain("Enable Project Hub");
    expect(hubStep).toContain("bootstrap_project");
    expect(hubStep).toContain("From an in-app thread");
    expect(hubStep).toContain("Full access");
    expect(hubStep).toContain("Plan mode");
    expect(hubStep).toContain("From Claude.ai or another MCP client");
    expect(hubStep).toContain("Coordinator");
    expect(hubStep).toContain("Memory");
    expect(hubStep).toContain("Artifacts");
    expect(hubStep).toContain("Board");

    // 6. Help, automatic agent feedback note, and fork attribution
    const helpStep = stepText("help");
    expect(helpStep).toContain("Automatic agent feedback");
    expect(helpStep).toContain("In configured B3 Project Hub releases");
    expect(helpStep).toContain("upgrading an install without an explicit saved setting");
    expect(helpStep).toContain("Settings → Labs");
    expect(helpStep).toContain("To opt out");
    expect(helpStep).toContain("When I ask");
    expect(helpStep).toContain("Off");
    expect(helpStep).toContain("PostHog");
    expect(helpStep).toContain("t3 feedback submits a report (requires Automatic )");
    expect(helpStep).toContain("t3 feedback list inspects locally saved reports");
    expect(startPage).toContain(`href="${brand.urls.repository}"`);
  });

  it("stays compatible with the strict static-asset CSP", () => {
    expect(startPage).not.toMatch(/<script\b/iu);
    expect(startPage).not.toMatch(/<link\b[^>]+rel=["']stylesheet["']/iu);
    expect(startPage).not.toMatch(/<img\b/iu);
  });
});

describe("b3hub.dev /privacy-policy and /legal pages", () => {
  it("serve privacy policy and legal notices with fork attribution and strict-CSP HTML", () => {
    for (const [page, title] of [
      [privacyPage, `Privacy Policy — ${FORK_PRODUCT_NAME}`],
      [legalPage, `Legal — ${FORK_PRODUCT_NAME}`],
    ] as const) {
      const text = plainText(page);
      expect(page).toContain(`<title>${title}</title>`);
      expect(text).toContain(forkNoticeText());
      expect(page).not.toMatch(/<script\b/iu);
      expect(page).not.toMatch(/<link\b[^>]+rel=["']stylesheet["']/iu);
      expect(page).not.toMatch(/<img\b/iu);
      expect(page).not.toContain("t3.codes");
    }

    expect(privacyPage).toContain("relay.b3hub.dev");
    expect(privacyPage).toContain("DO_NOT_TRACK=1");
    expect(legalPage).toContain('href="/privacy-policy"');
    expect(legalPage).toContain(`href="${brand.urls.repository}/blob/main/LICENSE"`);
    expect(landing).toContain('href="/privacy-policy"');
    expect(landing).toContain('href="/legal"');
  });
});

describe("b3hub.dev static asset routing config", () => {
  it("serves /start cleanly and redirects /start/ to /start with landing security headers", () => {
    expect(LANDING_ASSETS_CONFIG).toEqual({
      htmlHandling: "drop-trailing-slash",
      headers: LANDING_HEADERS,
    });
    expect(LANDING_HEADERS).toContain("Content-Security-Policy:");
    expect(LANDING_HEADERS).toContain("X-Content-Type-Options: nosniff");
    expect(LANDING_HEADERS).toContain("Referrer-Policy: strict-origin-when-cross-origin");
    expect(alchemyConfig).toContain("...LANDING_ASSETS_CONFIG");
  });

  it("publishes /schema/t3.json matching buildT3ProjectFileJsonSchema() and points root t3.json at it", () => {
    const publishedSchema = JSON.parse(readText("../landing/schema/t3.json")) as Record<
      string,
      unknown
    >;
    const liveSchema = buildT3ProjectFileJsonSchema();
    expect(publishedSchema).toEqual(liveSchema);
    expect(publishedSchema.$id).toBe("https://b3hub.dev/schema/t3.json");

    const rootProjectFile = JSON.parse(readText("../../../t3.json")) as {
      readonly $schema?: string;
    };
    expect(rootProjectFile.$schema).toBe("https://b3hub.dev/schema/t3.json");
  });
});
