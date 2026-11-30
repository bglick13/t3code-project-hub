// @effect-diagnostics nodeBuiltinImport:off - Reads checked-in files synchronously.
import * as NodeFS from "node:fs";

import { forkNoticeText, FORK_PRODUCT_NAME } from "@t3tools/shared/forkNotice";
import { expect, it } from "vite-plus/test";

const landing = NodeFS.readFileSync(new URL("../landing/index.html", import.meta.url), "utf8");
const brand = JSON.parse(
  NodeFS.readFileSync(new URL("../../../brand/brand.json", import.meta.url), "utf8"),
) as { readonly urls: { readonly releases: string } };
const text = landing.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ");

it("names the fork and states the unofficial notice TRADEMARK.md requires", () => {
  expect(landing).toContain(`<title>${FORK_PRODUCT_NAME}</title>`);
  expect(text).toContain(forkNoticeText());
});

it("links the releases the brand overlay names and the hosted app", () => {
  expect(landing).toContain(`href="${brand.urls.releases}"`);
  expect(landing).toContain('href="https://app.b3hub.dev"');
});
