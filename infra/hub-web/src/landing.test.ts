// @effect-diagnostics nodeBuiltinImport:off - Reads checked-in files synchronously.
import * as NodeFS from "node:fs";

import { forkNoticeText, FORK_PRODUCT_NAME } from "@t3tools/shared/forkNotice";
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
  });

  it("stays compatible with the strict static-asset CSP", () => {
    expect(landing).not.toMatch(/<script\b/iu);
    expect(landing).not.toMatch(/<link\b[^>]+rel=["']stylesheet["']/iu);
    expect(landing).not.toMatch(/<img\b/iu);
  });
});

describe("b3hub.dev /start get-started guide", () => {
  const text = plainText(startPage);

  it("names the fork, states the unofficial notice, and supports light and dark mode", () => {
    expect(startPage).toContain(`<title>Get Started — ${FORK_PRODUCT_NAME}</title>`);
    expect(text).toContain(forkNoticeText());
    expect(startPage).toContain("color-scheme: light dark");
    expect(startPage).toContain("@media (prefers-color-scheme: dark)");
    expect(startPage).toContain('href="/"');
    expect(startPage).toContain('href="https://app.b3hub.dev"');
  });

  it("covers all six onboarding steps in product language", () => {
    // 1. Desktop app download, macOS Gatekeeper guidance, and in-app updater
    expect(startPage).toContain(`href="${brand.urls.releases}/latest"`);
    expect(text).toContain("Gatekeeper");
    expect(text).toContain("Privacy & Security");
    expect(text).toContain("Open Anyway");
    expect(text).toContain("Update");

    // 2. B3 sign-in, T3 Connect / B3 Relay, and early dogfooding approval
    expect(startPage).toContain('href="https://accounts.b3hub.dev"');
    expect(text).toContain("T3 Connect");
    expect(text).toContain("relay.b3hub.dev");
    expect(text).toContain("Ben");

    // 3. Remote devbox over SSH + iPhone TestFlight / mobile browser
    expect(text).toContain("Settings → Environments");
    expect(text).toContain("SSH");
    expect(text).toContain("TestFlight");
    expect(text).toContain("app.b3hub.dev");

    // 4. Claude.ai / MCP connector setup
    expect(text).toContain("Settings → Sharing & access");
    expect(text).toContain("MCP URL");
    expect(startPage).toContain('href="https://claude.ai"');
    expect(text).toContain("Add custom connector");

    // 5. Project Hub enablement, MCP bootstrap, and core concepts
    expect(text).toContain("Enable Project Hub");
    expect(text).toContain("bootstrap_project");
    expect(text).toContain("Coordinator");
    expect(text).toContain("Memory");
    expect(text).toContain("Artifacts");
    expect(text).toContain("Board");

    // 6. Help and fork attribution
    expect(startPage).toContain(`href="${brand.urls.repository}"`);
  });

  it("stays compatible with the strict static-asset CSP", () => {
    expect(startPage).not.toMatch(/<script\b/iu);
    expect(startPage).not.toMatch(/<link\b[^>]+rel=["']stylesheet["']/iu);
    expect(startPage).not.toMatch(/<img\b/iu);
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
});
