import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

/** Per client IP on unauthenticated auth / token-exchange / webhook entrypoints. */
export const RELAY_AUTH_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;
/** Per authenticated user or environment on link, tunnel, and registration mutations. */
export const RELAY_LINK_RATE_LIMIT = { limit: 60, periodSeconds: 60 } as const;
/** Per authenticated user on environment connect and status checks. */
export const RELAY_CONNECT_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;
/** Per client IP on public/shared artifact view & blob requests (namespace 1007). */
export const RELAY_SHARE_VIEW_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;
/** Per owner userId on share publish/update/rotate/revoke mutations (namespace 1008). */
export const RELAY_SHARE_PUBLISH_RATE_LIMIT = { limit: 20, periodSeconds: 60 } as const;
/** Per authenticated commenter userId on share comment mutations (namespace 1009). */
export const RELAY_SHARE_COMMENT_RATE_LIMIT = { limit: 20, periodSeconds: 60 } as const;
/** Per client IP on abuse report submissions (namespace 1010). */
export const RELAY_SHARE_REPORT_RATE_LIMIT = { limit: 5, periodSeconds: 60 } as const;
/** Per shareId on share comment mutations (namespace 1011). */
export const RELAY_SHARE_COMMENT_SHARE_RATE_LIMIT = { limit: 60, periodSeconds: 60 } as const;

export class RelayRateLimiterUnavailableError extends Schema.TaggedError<RelayRateLimiterUnavailableError>()(
  "RelayRateLimiterUnavailableError",
  {
    bucket: Schema.Literals([
      "share_view",
      "share_publish",
      "share_comment",
      "share_comment_share",
      "share_report",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Share rate limiter (${this.bucket}) is temporarily unavailable`;
  }
}

export const makeFailClosedRateLimitCheck =
  <E>(
    bucket: RelayRateLimiterUnavailableError["bucket"],
    check: (key: string) => Effect.Effect<{ readonly success: boolean }, E>,
    failedClosedAttribute: string,
  ) =>
  (key: string): Effect.Effect<boolean, RelayRateLimiterUnavailableError> =>
    check(key).pipe(
      Effect.map((result) => result.success),
      Effect.catchCause((cause) =>
        Effect.logWarning("Share rate limiter unavailable; failing closed", {
          bucket,
          cause: Cause.squash(cause),
        }).pipe(
          Effect.andThen(Effect.annotateCurrentSpan({ [failedClosedAttribute]: true })),
          Effect.andThen(
            Effect.fail(
              new RelayRateLimiterUnavailableError({
                bucket,
                cause: Cause.squash(cause),
              }),
            ),
          ),
        ),
      ),
    );

export class RelayRateLimiter extends Context.Service<
  RelayRateLimiter,
  {
    readonly allowAuth: (key: string) => Effect.Effect<boolean>;
    readonly allowLink: (key: string) => Effect.Effect<boolean>;
    readonly allowConnect: (key: string) => Effect.Effect<boolean>;
    readonly allowShareView: (
      key: string,
    ) => Effect.Effect<boolean, RelayRateLimiterUnavailableError>;
    readonly allowSharePublish: (
      key: string,
    ) => Effect.Effect<boolean, RelayRateLimiterUnavailableError>;
    readonly allowShareComment: (
      key: string,
    ) => Effect.Effect<boolean, RelayRateLimiterUnavailableError>;
    readonly allowShareCommentShare: (
      key: string,
    ) => Effect.Effect<boolean, RelayRateLimiterUnavailableError>;
    readonly allowShareReport: (
      key: string,
    ) => Effect.Effect<boolean, RelayRateLimiterUnavailableError>;
  }
>()("t3code-relay/http/RelayRateLimiter") {}

export const layerAllowAll = Layer.succeed(RelayRateLimiter, {
  allowAuth: Effect.fn("RelayRateLimiter.allowAuth")(() => Effect.succeed(true)),
  allowLink: Effect.fn("RelayRateLimiter.allowLink")(() => Effect.succeed(true)),
  allowConnect: Effect.fn("RelayRateLimiter.allowConnect")(() => Effect.succeed(true)),
  allowShareView: Effect.fn("RelayRateLimiter.allowShareView")(() => Effect.succeed(true)),
  allowSharePublish: Effect.fn("RelayRateLimiter.allowSharePublish")(() => Effect.succeed(true)),
  allowShareComment: Effect.fn("RelayRateLimiter.allowShareComment")(() => Effect.succeed(true)),
  allowShareCommentShare: Effect.fn("RelayRateLimiter.allowShareCommentShare")(() =>
    Effect.succeed(true),
  ),
  allowShareReport: Effect.fn("RelayRateLimiter.allowShareReport")(() => Effect.succeed(true)),
});
