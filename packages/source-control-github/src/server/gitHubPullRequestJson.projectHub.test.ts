import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { toPullRequestActivityPage } from "./gitHubPullRequestJson.ts";
import { PullRequestActivity } from "./pullRequestReads.graphql.ts";

const through =
  <S extends Schema.Codec<unknown, unknown>, A>(schema: S, map: (result: S["Type"]) => A | null) =>
  (raw: string): Result.Result<A, unknown> => {
    const decoded = Schema.decodeUnknownResult(schema)(
      (JSON.parse(raw) as { readonly data: unknown }).data,
    );
    if (Result.isFailure(decoded)) return Result.fail(decoded.failure);
    const mapped = map(decoded.success);
    return mapped === null ? Result.fail("not found") : Result.succeed(mapped);
  };

const decodePullRequestActivityJson = through(
  PullRequestActivity.result,
  toPullRequestActivityPage,
);

function expectSuccess<A>(result: Result.Result<A, unknown>): A {
  expect(Result.isSuccess(result)).toBe(true);
  if (!Result.isSuccess(result)) throw new Error("expected a successful decode");
  return result.success;
}

describe("pull request detail decoding", () => {
  const activityJson = (raw: Record<string, unknown>) =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            author: null,
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: ((raw["comments"] ?? []) as ReadonlyArray<Record<string, unknown>>).map(
                (comment) => ({
                  lastEditedAt: null,
                  url: "https://github.com/c",
                  isMinimized: false,
                  author: null,
                  ...comment,
                }),
              ),
            },
            reviews: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: ((raw["reviews"] ?? []) as ReadonlyArray<Record<string, unknown>>).map(
                (review) => ({
                  lastEditedAt: null,
                  url: "https://github.com/r",
                  isMinimized: false,
                  commit: null,
                  author: null,
                  submittedAt: null,
                  ...review,
                }),
              ),
            },
            commits: {
              nodes: ((raw["commits"] ?? []) as ReadonlyArray<Record<string, unknown>>).map(
                ({ authors, ...commit }) => ({
                  commit: {
                    id: "commit-id",
                    parents: { totalCount: 1 },
                    ...commit,
                    authors: {
                      nodes: ((authors ?? []) as ReadonlyArray<Record<string, unknown>>).map(
                        ({ login, ...author }) => ({
                          name: null,
                          email: null,
                          ...author,
                          user: login === undefined ? null : { login },
                        }),
                      ),
                    },
                  },
                }),
              ),
            },
          },
        },
      },
    });
  const activity = (raw: Record<string, unknown>) =>
    Result.map(decodePullRequestActivityJson(activityJson(raw)), (page) => ({
      comments: page.remarks.toSorted((left, right) =>
        left.createdAt.localeCompare(right.createdAt),
      ),
      commits: page.commits ?? [],
    }));

  it("preserves review commitId when present and omits it when null", () => {
    const detail = expectSuccess(
      activity({
        reviews: [
          {
            id: "r-with-commit",
            body: "Found an issue",
            state: "COMMENTED",
            submittedAt: "2026-07-07T00:00:00Z",
            commit: { oid: "deadbeef1234" },
          },
          {
            id: "r-no-commit",
            body: "No commit attached",
            state: "COMMENTED",
            submittedAt: "2026-07-08T00:00:00Z",
            commit: null,
          },
        ],
      }),
    );

    expect(detail.comments).toMatchObject([
      { id: "r-with-commit", kind: "review", commitId: "deadbeef1234" },
      { id: "r-no-commit", kind: "review" },
    ]);
    expect(detail.comments[1]).not.toHaveProperty("commitId");
  });
});
