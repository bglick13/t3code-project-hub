import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** Per IP / Clerk userId on Slack OAuth start, authorize, and callback (namespace 1012). */
export const SLACK_OAUTH_RATE_LIMIT = { limit: 20, periodSeconds: 60 } as const;
/** Per team_id on Slack Events API and interactivity webhooks (namespace 1013). */
export const SLACK_WEBHOOK_RATE_LIMIT = { limit: 300, periodSeconds: 60 } as const;
/** Per IP pre-parse on Slack webhooks (uses auth bucket 120/60s). */
export const SLACK_WEBHOOK_IP_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;
/** Per environmentId on outbound Slack Web API proxy calls (namespace 1014). */
export const SLACK_API_PROXY_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;

export class SlackRateLimiter extends Context.Service<
  SlackRateLimiter,
  {
    readonly allowOAuth: (key: string) => Effect.Effect<boolean>;
    readonly allowWebhookIp: (key: string) => Effect.Effect<boolean>;
    readonly allowWebhookTeam: (key: string) => Effect.Effect<boolean>;
    readonly allowApiProxy: (key: string) => Effect.Effect<boolean>;
  }
>()("t3code-relay/slack/SlackRateLimiter") {}

export const layerAllowAll = Layer.succeed(SlackRateLimiter, {
  allowOAuth: Effect.fn("SlackRateLimiter.allowOAuth")(() => Effect.succeed(true)),
  allowWebhookIp: Effect.fn("SlackRateLimiter.allowWebhookIp")(() => Effect.succeed(true)),
  allowWebhookTeam: Effect.fn("SlackRateLimiter.allowWebhookTeam")(() => Effect.succeed(true)),
  allowApiProxy: Effect.fn("SlackRateLimiter.allowApiProxy")(() => Effect.succeed(true)),
});
