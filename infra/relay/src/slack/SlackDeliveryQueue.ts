import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { RelaySlackDeliveryEnvelope } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export const SlackDeliveryOfflineReplyContext = Schema.Struct({
  kind: Schema.Literals(["events_api_notice", "interactive_ephemeral"]),
  teamId: Schema.String,
  installationId: Schema.String,
  channelId: Schema.String,
  threadTs: Schema.String,
  isDm: Schema.Boolean,
  responseUrl: Schema.optional(Schema.String),
});
export type SlackDeliveryOfflineReplyContext = typeof SlackDeliveryOfflineReplyContext.Type;

export const SlackDeliveryJob = Schema.Struct({
  deliveryId: Schema.String,
  ownerUserId: Schema.String,
  environmentId: Schema.String,
  environmentPublicKey: Schema.String,
  envelope: RelaySlackDeliveryEnvelope,
  offlineReply: Schema.optional(SlackDeliveryOfflineReplyContext),
});
export type SlackDeliveryJob = typeof SlackDeliveryJob.Type;

export const decodeSlackDeliveryJob = Schema.decodeUnknownEffect(SlackDeliveryJob);

export class SlackDeliveryQueueSender extends Context.Service<
  SlackDeliveryQueueSender,
  {
    readonly send: (body: SlackDeliveryJob) => Effect.Effect<void, Cloudflare.Queues.SendError>;
  }
>()("t3code-relay/slack/SlackDeliveryQueue/SlackDeliveryQueueSender") {}

export const layerNoop = Layer.succeed(SlackDeliveryQueueSender, {
  send: Effect.fn("SlackDeliveryQueueSender.noop")(() => Effect.void),
});

export const layerCloudflareQueues = (
  sender: {
    readonly send: (
      body: SlackDeliveryJob,
    ) => Effect.Effect<void, Cloudflare.Queues.SendError, Alchemy.RuntimeContext>;
  },
  runtimeContext: Alchemy.BaseRuntimeContext,
) =>
  Layer.succeed(SlackDeliveryQueueSender, {
    send: Effect.fn("SlackDeliveryQueueSender.send")(
      function* (body: SlackDeliveryJob) {
        return yield* sender.send(body);
      },
      Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
    ),
  });
