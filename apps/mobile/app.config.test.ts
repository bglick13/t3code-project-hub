import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    ...(process.env.T3CODE_MOBILE_EXPO_SLUG !== undefined
      ? { T3CODE_MOBILE_EXPO_SLUG: process.env.T3CODE_MOBILE_EXPO_SLUG }
      : {}),
    ...(process.env.T3_MOBILE_EXPO_SLUG !== undefined
      ? { T3_MOBILE_EXPO_SLUG: process.env.T3_MOBILE_EXPO_SLUG }
      : {}),
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(
  variant: string | undefined,
  env?: Readonly<{
    T3CODE_MOBILE_EXPO_SLUG?: string | undefined;
    T3_MOBILE_EXPO_SLUG?: string | undefined;
  }>,
) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  vi.stubEnv("T3CODE_MOBILE_EXPO_SLUG", env?.T3CODE_MOBILE_EXPO_SLUG);
  vi.stubEnv("T3_MOBILE_EXPO_SLUG", env?.T3_MOBILE_EXPO_SLUG);
  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["development", "com.t3tools.t3code.dev"],
  ["preview", "com.t3tools.t3code.preview"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("defaults slug to t3-code when unset and allows valid T3CODE_MOBILE_EXPO_SLUG overrides", async () => {
  const defaultConfig = await loadConfig("production");
  expect(defaultConfig.slug).toBe("t3-code");

  const customConfig = await loadConfig("production", {
    T3CODE_MOBILE_EXPO_SLUG: "project-hub",
  });
  expect(customConfig.slug).toBe("project-hub");

  const aliasConfig = await loadConfig("production", {
    T3_MOBILE_EXPO_SLUG: "my_custom_hub",
  });
  expect(aliasConfig.slug).toBe("my_custom_hub");
});

it.each(["project hub", "owner/project-hub"])(
  "rejects invalid T3CODE_MOBILE_EXPO_SLUG=%j",
  async (invalidSlug) => {
    await expect(
      loadConfig("production", { T3CODE_MOBILE_EXPO_SLUG: invalidSlug }),
    ).rejects.toThrow(
      /T3CODE_MOBILE_EXPO_SLUG must contain only letters, digits, hyphens, or underscores/,
    );
  },
);
