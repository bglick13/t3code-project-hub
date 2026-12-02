// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Tracer from "effect/Tracer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { ApnsCredentials } from "../Config.ts";
import * as ApnsClient from "./ApnsClient.ts";
import {
  sanitizeAgentActivityAggregateState,
  sanitizeApnsNotificationPayload,
  withActivityActions,
} from "./agentActivityPayloads.ts";
import * as ApnsProviderTokens from "./ApnsProviderTokens.ts";

const layerTest = ApnsClient.layer.pipe(
  Layer.provide(ApnsProviderTokens.layer),
  Layer.provide(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unexpected APNs HTTP request")),
    ),
  ),
);

describe("ApnsClient", () => {
  const now = DateTime.makeUnsafe(0);
  const state: RelayAgentActivityAggregateState = {
    title: "T3 Code",
    subtitle: "Agent work in progress",
    activeCount: 1,
    updatedAt: DateTime.formatIso(now),
    activities: [
      {
        environmentId: EnvironmentId.make("env"),
        threadId: ThreadId.make("thread"),
        projectTitle: "Project",
        threadTitle: "Thread",
        modelTitle: "gpt-5.4",
        phase: "running" as const,
        status: "Working",
        updatedAt: DateTime.formatIso(now),
        deepLink: "/",
      },
    ],
  };

  it.effect("builds a high-priority alerting update payload when an alert is attached", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const request = apns.makeLiveActivityRequest({
        event: "update",
        token: "token",
        state,
        alert: { title: "Thread", body: "Approval: Project" },
        nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
        nowIso: DateTime.formatIso(now),
      });

      expect(request.priority).toBe("10");
      expect(request.payload).toMatchObject({
        aps: {
          event: "update",
          alert: {
            title: "Thread",
            body: "Approval: Project",
            sound: "default",
          },
        },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("builds an end payload with a dismissal date", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const request = apns.makeLiveActivityRequest({
        event: "end",
        token: "token",
        state,
        nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
        nowIso: DateTime.formatIso(now),
      });

      expect(request.priority).toBe("10");
      expect(request.payload).toMatchObject({
        aps: {
          event: "end",
          "dismissal-date": 300,
        },
      });

      const contentless = apns.makeLiveActivityRequest({
        event: "end",
        token: "token",
        state: null,
        nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
        nowIso: DateTime.formatIso(now),
      });
      expect(contentless.payload).toMatchObject({
        aps: {
          event: "end",
          "dismissal-date": 15,
        },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("puts remote routing metadata only in Expo's body field", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const request = apns.makePushNotificationRequest({
        token: "push-token",
        notification: {
          title: "Thread",
          body: "Input: Project",
          environmentId: "env",
          threadId: "thread",
          deepLink: "/threads/env/thread",
        },
      });

      expect(request.priority).toBe("10");
      expect(request.payload).toEqual({
        aps: {
          alert: {
            title: "Thread",
            body: "Input: Project",
          },
          sound: "default",
          "thread-id": "env/thread",
        },
        body: {
          environmentId: "env",
          threadId: "thread",
          deepLink: "/threads/env/thread",
        },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("names the lettered category and the answer target on a choice push", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const actionTarget = {
        environmentId: "env",
        projectId: ProjectId.make("project-1"),
        outboxId: "outbox-1",
        revision: 2,
      };
      const request = apns.makePushNotificationRequest({
        token: "push-token",
        notification: {
          title: "Coordinator · Project",
          body: "Ship?\nA. Yes\nB. No",
          environmentId: "env",
          threadId: "thread",
          deepLink: "/project-hub/env/project-1/overview",
          actionIds: ["yes", "no"],
          actionTarget,
        },
      });

      expect(request.payload).toMatchObject({
        aps: { category: "hub-choice-2", alert: { body: "Ship?\nA. Yes\nB. No" } },
        body: {
          environmentId: "env",
          deepLink: "/project-hub/env/project-1/overview",
          outboxEnvironmentId: "env",
          projectId: "project-1",
          outboxId: "outbox-1",
          outboxRevision: 2,
          actionIds: ["yes", "no"],
        },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fits a choice push with long multibyte options within the APNs 4096-byte limit", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const notification = withActivityActions(
        sanitizeApnsNotificationPayload({
          title: "😀".repeat(120),
          body: "Input: Project",
          environmentId: "11111111-2222-3333-4444-555555555555",
          threadId: "11111111-2222-3333-4444-555555555555",
          deepLink: "/project-hub/11111111-2222-3333-4444-555555555555/project/overview",
        }),
        {
          environmentId: EnvironmentId.make("11111111-2222-3333-4444-555555555555"),
          threadId: ThreadId.make("11111111-2222-3333-4444-555555555555"),
          projectTitle: "Project",
          threadTitle: "Coordinator · Project",
          phase: "waiting_for_input",
          headline: "界".repeat(200),
          modelTitle: "model",
          updatedAt: DateTime.formatIso(now),
          deepLink: "/",
          actions: [0, 1, 2, 3].map((index) => ({
            id: `${index}`.repeat(64),
            label: `${index}${"界".repeat(199)}`,
          })),
          actionTarget: {
            projectId: ProjectId.make("p".repeat(64)),
            outboxId: "o".repeat(128),
            revision: 0,
          },
        },
        "11111111-2222-3333-4444-555555555555",
      );
      const request = apns.makePushNotificationRequest({ token: "push-token", notification });

      expect(notification.body.split("\n")).toHaveLength(5);
      expect(
        new TextEncoder().encode(JSON.stringify(request.payload)).byteLength,
      ).toBeLessThanOrEqual(4096);
      expect(ApnsClient.fitsPushNotificationLimit(notification)).toBe(true);
      expect(
        ApnsClient.fitsPushNotificationLimit({
          ...notification,
          body: "\u0001".repeat(700),
        }),
      ).toBe(false);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("sends a plain push when the row has no actions or is not waiting", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const notification = {
        title: "Thread",
        body: "Done: Project",
        environmentId: "env",
        threadId: "thread",
        deepLink: "/",
      };
      const completed = withActivityActions(
        notification,
        {
          environmentId: EnvironmentId.make("env"),
          threadId: ThreadId.make("thread"),
          projectTitle: "Project",
          threadTitle: "Thread",
          phase: "completed",
          headline: "Done",
          modelTitle: "model",
          updatedAt: DateTime.formatIso(now),
          deepLink: "/",
          actions: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
          actionTarget: { projectId: ProjectId.make("p"), outboxId: "o", revision: 0 },
        },
        "env",
      );
      expect(completed).toBe(notification);
      const request = apns.makePushNotificationRequest({ token: "push-token", notification });
      expect(request.payload).not.toHaveProperty("aps.category");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fits long routing metadata and multibyte alerts within the APNs 4096-byte limit", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const environmentId = "é".repeat(191);
      const threadId = "t".repeat(512);
      const notification = sanitizeApnsNotificationPayload({
        title: "😀".repeat(120),
        body: "界".repeat(120),
        environmentId,
        threadId,
        deepLink: `/threads/${encodeURIComponent(environmentId)}/${threadId}`,
      });
      const request = apns.makePushNotificationRequest({ token: "push-token", notification });

      expect(notification.title).toBe(`${"😀".repeat(58)}...`);

      expect(
        new TextEncoder().encode(JSON.stringify(request.payload)).byteLength,
      ).toBeLessThanOrEqual(4096);
      expect(request.payload).toMatchObject({
        body: {
          environmentId,
          threadId,
          deepLink: notification.deepLink,
        },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("shortens multibyte row titles so Live Activity updates fit within 4096 bytes", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const longState = sanitizeAgentActivityAggregateState({
        ...state,
        activeCount: 5,
        activities: ["a", "b", "c", "d", "e"].map((id) => ({
          ...state.activities[0]!,
          threadId: ThreadId.make(id),
          projectTitle: "界".repeat(200),
          threadTitle: "界".repeat(200),
        })),
      });
      const request = apns.makeLiveActivityRequest({
        event: "update",
        token: "token",
        state: longState,
        alert: { title: "界".repeat(120), body: "界".repeat(120) },
        nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
        nowIso: DateTime.formatIso(now),
      });

      expect(
        new TextEncoder().encode(JSON.stringify(request.payload)).byteLength,
      ).toBeLessThanOrEqual(4096);
      const payload = request.payload as { aps: { "content-state": { props: string } } };
      const sent = JSON.parse(payload.aps["content-state"].props) as typeof longState;
      expect(sent.activities.map((row) => row.threadId)).toEqual(["a", "b", "c", "d", "e"]);
      expect(sent.activities[0]?.threadTitle).toMatch(/^界+\.\.\.$/);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fits Live Activity updates at every sanitizer cap within 4096 bytes", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const ids = ["a", "b", "c", "d", "e"];
      const cappedState = sanitizeAgentActivityAggregateState({
        ...state,
        activeCount: 5,
        activities: ids.map((id) => ({
          ...state.activities[0]!,
          threadId: ThreadId.make(id),
          projectTitle: "界".repeat(120),
          threadTitle: "界".repeat(120),
          deepLink: `/${"d".repeat(511)}`,
        })),
      });
      const alert = {
        title: "界".repeat(120),
        body: `Working: ${"界".repeat(120)}`,
      };

      for (const event of ["update"] as const) {
        const request = apns.makeLiveActivityRequest({
          event,
          token: "token",
          state: cappedState,
          alert,
          nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
          nowIso: DateTime.formatIso(now),
        });

        expect(
          new TextEncoder().encode(JSON.stringify(request.payload)).byteLength,
        ).toBeLessThanOrEqual(4096);
        const payload = request.payload as { aps: { "content-state": { props: string } } };
        const sent = JSON.parse(payload.aps["content-state"].props) as typeof cappedState;
        expect(sent.activities.length).toBeGreaterThan(0);
        expect(sent.activities.map((row) => row.threadId)).toEqual(
          ids.slice(0, sent.activities.length),
        );
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reuses the signed provider JWT across pushes within the reuse window", () => {
    ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
    const { privateKey } = NodeCrypto.generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const credentials = {
      teamId: "team-jwt-cache",
      keyId: "key-jwt-cache",
      privateKey: Redacted.make(privateKey),
      bundleId: "com.t3tools.test",
      environment: "sandbox",
    } satisfies ApnsCredentials;
    const authorizations: Array<string> = [];
    const capturingHttpClient = HttpClient.make((request) => {
      authorizations.push(request.headers.authorization ?? "");
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response("", { status: 200, headers: { "apns-id": "apns-id-1" } }),
        ),
      );
    });
    const layer = ApnsClient.layer.pipe(
      Layer.provide(ApnsProviderTokens.layer),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, capturingHttpClient)),
    );

    return Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const request = apns.makePushNotificationRequest({
        token: "push-token",
        notification: {
          title: "Thread",
          body: "Input: Project",
          environmentId: "env",
          threadId: "thread",
          deepLink: "/threads/env/thread",
        },
      });
      const send = (issuedAtUnixSeconds: number) =>
        apns.sendPushNotificationRequest({ credentials, request, issuedAtUnixSeconds });

      const window = ApnsProviderTokens.APNS_JWT_REUSE_SECONDS;
      yield* send(window + 10);
      yield* send(window * 2 - 1);
      yield* send(window * 2);

      expect(authorizations).toHaveLength(3);
      expect(authorizations[1]).toBe(authorizations[0]);
      expect(authorizations[2]).not.toBe(authorizations[0]);
      ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps device tokens out of spans, for delivered and failed requests", () => {
    ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
    const { privateKey } = NodeCrypto.generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const credentials = {
      teamId: "team-spans",
      keyId: "key-spans",
      privateKey: Redacted.make(privateKey),
      bundleId: "com.t3tools.test",
      environment: "sandbox",
    } satisfies ApnsCredentials;
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const urls: Array<string> = [];
    let reachable = true;
    const httpClient = HttpClient.make((request) => {
      urls.push(request.url);
      return reachable
        ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 })))
        : Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, cause: new Error("reset") }),
            }),
          );
    });
    const layer = ApnsClient.layer.pipe(
      Layer.provide(ApnsProviderTokens.layer),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
      Layer.provideMerge(Layer.succeed(Tracer.Tracer, tracer)),
    );

    return Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const sendBoth = Effect.all(
        [
          apns.sendLiveActivityRequest({
            credentials,
            request: apns.makeLiveActivityRequest({
              event: "update",
              token: "live-activity-device-token",
              state,
              nowEpochSeconds: 0,
              nowIso: DateTime.formatIso(now),
            }),
            issuedAtUnixSeconds: 0,
          }),
          apns.sendPushNotificationRequest({
            credentials,
            request: apns.makePushNotificationRequest({
              token: "push-notification-device-token",
              notification: {
                title: "Thread",
                body: "Input: Project",
                environmentId: "env",
                threadId: "thread",
                deepLink: "/threads/env/thread",
              },
            }),
            issuedAtUnixSeconds: 0,
          }),
        ],
        { mode: "result" },
      );

      yield* sendBoth;
      reachable = false;
      yield* sendBoth;

      expect(urls).toHaveLength(4);
      expect(urls[0]).toContain("live-activity-device-token");
      expect(urls[1]).toContain("push-notification-device-token");
      const recorded = spans
        .flatMap((span) => [
          span.name,
          ...Array.from(span.attributes.values(), String),
          ...(span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
            ? [Cause.pretty(span.status.exit.cause)]
            : []),
        ])
        .join("\n");
      expect(recorded).toContain("relay.apns.send_live_activity_request");
      expect(recorded).toContain("ApnsHttpRequestError");
      expect(recorded).not.toContain("device-token");
      ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
    }).pipe(Effect.provide(layer));
  });

  it.effect("fits Live Activity updates with multibyte children summaries within 4096 bytes", () =>
    Effect.gen(function* () {
      const apns = yield* ApnsClient.ApnsClient;
      const denseState: RelayAgentActivityAggregateState = {
        ...state,
        activeCount: 5,
        activities: Array.from({ length: 5 }, (_, index) => ({
          environmentId: EnvironmentId.make(`11111111-2222-3333-4444-55555555555${index}`),
          threadId: ThreadId.make(`aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee${index}`),
          projectTitle: "😀".repeat(60),
          threadTitle: "界".repeat(60),
          modelTitle: "gpt-5.4",
          phase: "running" as const,
          status: "Working",
          updatedAt: DateTime.formatIso(now),
          deepLink: `/project-hub/11111111-2222-3333-4444-55555555555${index}/project-${index}/overview`,
          children: {
            activeCount: 4,
            titles: ["🚀".repeat(24), "界".repeat(48), "✨".repeat(24)],
            waitingCount: 1,
            waitingRequestIds: ["req-internal-1"],
          },
        })),
      };
      const request = apns.makeLiveActivityRequest({
        event: "update",
        token: "token",
        state: denseState,
        nowEpochSeconds: 0,
        nowIso: DateTime.formatIso(now),
      });
      const encoded = JSON.stringify(request.payload);
      expect(new TextEncoder().encode(encoded).byteLength).toBeLessThanOrEqual(4096);
      expect(encoded).not.toContain("req-internal-1");
    }).pipe(Effect.provide(layerTest)),
  );
});
