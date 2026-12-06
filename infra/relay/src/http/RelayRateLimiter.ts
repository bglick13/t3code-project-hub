import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** Per client IP on unauthenticated auth / token-exchange / webhook entrypoints. */
export const RELAY_AUTH_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;
/** Per authenticated user or environment on link, tunnel, and registration mutations. */
export const RELAY_LINK_RATE_LIMIT = { limit: 60, periodSeconds: 60 } as const;
/** Per authenticated user on environment connect and status checks. */
export const RELAY_CONNECT_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;

export class RelayRateLimiter extends Context.Service<
  RelayRateLimiter,
  {
    readonly allowAuth: (key: string) => Effect.Effect<boolean>;
    readonly allowLink: (key: string) => Effect.Effect<boolean>;
    readonly allowConnect: (key: string) => Effect.Effect<boolean>;
  }
>()("t3code-relay/http/RelayRateLimiter") {}

export const layerAllowAll = Layer.succeed(RelayRateLimiter, {
  allowAuth: Effect.fn("RelayRateLimiter.allowAuth")(() => Effect.succeed(true)),
  allowLink: Effect.fn("RelayRateLimiter.allowLink")(() => Effect.succeed(true)),
  allowConnect: Effect.fn("RelayRateLimiter.allowConnect")(() => Effect.succeed(true)),
});
