import * as NodeModule from "node:module";

import { describe, expect, it } from "vite-plus/test";

import { isUpdateFeedEmpty, ReleaseFeedProvider } from "./ReleaseFeedProvider.ts";

type ProviderArgs = ConstructorParameters<typeof ReleaseFeedProvider>;

// electron-updater's own dependencies, which apps/desktop does not declare.
const requireFromUpdater = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("electron-updater"),
);
const semver = requireFromUpdater("semver") as {
  parse: (version: string) => ProviderArgs[1]["currentVersion"];
};
const { HttpError } = requireFromUpdater("builder-util-runtime") as {
  HttpError: new (statusCode: number) => Error;
};

const REPO = "/pangramlabs/t3code-project-hub";
const NIGHTLY = "v0.1.13-nightly.20261130.5";

const atomFeed = (tags: ReadonlyArray<string>) =>
  `<feed xmlns="http://www.w3.org/2005/Atom">${tags
    .map(
      (tag) =>
        `<entry><link rel="alternate" type="text/html" href="https://github.com${REPO}/releases/tag/${tag}"/><title>${tag}</title><content type="html">notes</content></entry>`,
    )
    .join("")}</feed>`;

const feedFile = (version: string) =>
  `version: ${version}\nfiles:\n  - url: hub.zip\n    sha512: abc\npath: hub.zip\nsha512: abc\n`;

const connectionReset = () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });

type Answer = string | Error;

/** What a check on `channel` throws or offers when GitHub answers each path as `answers` says. */
const check = async (
  channel: "latest" | "nightly",
  answers: Readonly<Record<string, Answer>>,
): Promise<{ readonly version: string } | { readonly error: unknown }> => {
  const request = async ({ path = "" }: { readonly path?: string | null }) => {
    const answer = answers[path ?? ""] ?? new HttpError(404);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const provider = new ReleaseFeedProvider(
    { provider: "github", owner: "pangramlabs", repo: "t3code-project-hub" },
    // Only the fields the provider reads; a real AppUpdater needs Electron.
    {
      allowPrerelease: channel === "nightly",
      channel: channel === "nightly" ? "nightly" : null,
      currentVersion: semver.parse("0.1.13-nightly.20261129.3"),
      fullChangelog: false,
    } as unknown as ProviderArgs[1],
    {
      isUseMultipleRangeRequest: false,
      platform: "darwin",
      executor: { request },
    } as unknown as ProviderArgs[2],
  );
  try {
    return { version: (await provider.getLatestVersion()).version };
  } catch (error) {
    return { error };
  }
};

const offersNothing = (result: Awaited<ReturnType<typeof check>>) =>
  "error" in result && isUpdateFeedEmpty(result.error);

describe("ReleaseFeedProvider", () => {
  it("offers the newest nightly", async () => {
    expect(
      await check("nightly", {
        [`${REPO}/releases.atom`]: atomFeed([NIGHTLY]),
        [`${REPO}/releases/download/${NIGHTLY}/nightly-mac.yml`]: feedFile(NIGHTLY.slice(1)),
      }),
    ).toEqual({ version: NIGHTLY.slice(1) });
  });

  it.each([
    ["the repository is private", "nightly", {}],
    ["the feed lists no release", "nightly", { [`${REPO}/releases.atom`]: atomFeed([]) }],
    [
      "the newest nightly has no feed file",
      "nightly",
      { [`${REPO}/releases.atom`]: atomFeed([NIGHTLY]) },
    ],
    ["only nightlies are published", "latest", { [`${REPO}/releases.atom`]: atomFeed([NIGHTLY]) }],
  ] as const)("offers nothing when %s", async (_case, channel, answers) => {
    expect(offersNothing(await check(channel, answers))).toBe(true);
  });

  it("reports a dropped connection that the latest-mac.yml retry's 404 would hide", async () => {
    const reset = connectionReset();
    const result = await check("nightly", {
      [`${REPO}/releases.atom`]: atomFeed([NIGHTLY]),
      [`${REPO}/releases/download/${NIGHTLY}/nightly-mac.yml`]: reset,
    });
    expect(result).toEqual({ error: reset });
  });

  it("reports a dropped connection while finding the stable release", async () => {
    const reset = connectionReset();
    const result = await check("latest", {
      [`${REPO}/releases.atom`]: atomFeed([NIGHTLY]),
      [`${REPO}/releases/latest`]: reset,
    });
    expect(result).toEqual({ error: reset });
  });

  it.each([
    ["is not an Atom feed", "<html><body/></html>"],
    [
      "has a release without a link",
      '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>x</title></entry></feed>',
    ],
  ])("reports a feed that %s", async (_case, body) => {
    const result = await check("nightly", { [`${REPO}/releases.atom`]: body });
    expect("error" in result).toBe(true);
    expect(offersNothing(result)).toBe(false);
  });
});
