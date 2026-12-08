// @effect-diagnostics-next-line nodeBuiltinImport:off -- loopback HTTP test double for Slack Web API
import * as NodeHttp from "node:http";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import { FetchHttpClient } from "effect/http";

import * as SlackClient from "./SlackClient.ts";

const startLoopbackSlackFixture = () =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      let postAttempts = 0;
      const receivedAcks: Array<string> = [];
      let activeWs: NodeWS.WebSocket | null = null;

      const server = NodeHttp.createServer((req, res) => {
        const chunks: Array<Buffer> = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          if (req.url === "/auth.test") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                team_id: "T01LOOP",
                team: "Loopback Team",
                user_id: "U01BOT",
                bot_id: "B01BOT",
              }),
            );
            return;
          }
          if (req.url === "/apps.connections.open") {
            const address = server.address();
            const port = typeof address === "object" && address !== null ? address.port : 0;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                url: `ws://127.0.0.1:${port}/socket?ticket=secret-ticket-never-log`,
              }),
            );
            return;
          }
          if (req.url === "/chat.postMessage") {
            postAttempts += 1;
            if (postAttempts === 1) {
              res.writeHead(429, { "retry-after": "1" });
              res.end("ratelimited");
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, channel: "C01TEST", ts: "1733659200.999999" }));
            return;
          }
          if (req.url === "/reactions.add") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "already_reacted" }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });

      const wss = new NodeWS.WebSocketServer({ server, path: "/socket" });
      let resolveWsConnected: ((ws: NodeWS.WebSocket) => void) | null = null;
      const wsConnected = new Promise<NodeWS.WebSocket>((resolve) => {
        resolveWsConnected = resolve;
      });
      wss.on("connection", (ws) => {
        activeWs = ws;
        ws.on("message", (data) => {
          const text = data.toString("utf8");
          try {
            const parsed = JSON.parse(text) as { envelope_id?: string };
            if (parsed.envelope_id) receivedAcks.push(parsed.envelope_id);
          } catch {
            // ignore non-json
          }
        });
        resolveWsConnected?.(ws);
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;

      return {
        apiBaseUrl: `http://127.0.0.1:${port}`,
        getPostAttempts: () => postAttempts,
        receivedAcks,
        wsConnected,
        close: async () => {
          activeWs?.close();
          await new Promise<void>((resolve) => wss.close(() => resolve()));
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    }),
    (fixture) => Effect.promise(() => fixture.close()),
  );

it.live(
  "handles auth.test, 429 Retry-After, idempotent reactions, immediate envelope ACK, and refresh_requested disconnect",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* startLoopbackSlackFixture();
        const client = yield* SlackClient.makeSlackClient({
          apiBaseUrl: fixture.apiBaseUrl,
          allowCustomSocketHost: true,
        }).pipe(Effect.provide(FetchHttpClient.layer));

        const auth = yield* client.authTest("xoxb-test-token");
        expect(auth).toEqual({
          teamId: "T01LOOP",
          teamName: "Loopback Team",
          botUserId: "U01BOT",
          botId: "B01BOT",
        });

        // 429 Retry-After retries automatically and succeeds on attempt 2.
        const posted = yield* client.chatPostMessage({
          botToken: "xoxb-test-token",
          channel: "C01TEST",
          text: "hello",
        });
        expect(posted).toEqual({ channel: "C01TEST", ts: "1733659200.999999" });
        expect(fixture.getPostAttempts()).toBe(2);

        // `already_reacted` is treated as idempotent success.
        yield* client.addReaction({
          botToken: "xoxb-test-token",
          channel: "C01TEST",
          timestamp: "1733659200.000100",
          name: "eyes",
        });

        // Default production host check rejects non-slack socket URLs (SSRF / ticket guard).
        const strictClient = yield* SlackClient.makeSlackClient({
          apiBaseUrl: fixture.apiBaseUrl,
          allowCustomSocketHost: false,
        }).pipe(Effect.provide(FetchHttpClient.layer));
        const strictErr = yield* strictClient
          .openSocketConnection("xapp-1-A01-test")
          .pipe(Effect.flip);
        expect(strictErr.slackError).toBe("disallowed_socket_url");

        // Socket Mode session: hello -> events_api (immediate ACK) -> disconnect (refresh_requested).
        const opened = yield* client.openSocketConnection("xapp-1-A01-test");
        const helloSeen = yield* Deferred.make<number>();
        const eventSeen = yield* Deferred.make<string>();
        const disconnectReasonRef = yield* Ref.make<string | null>(null);

        const sessionFiber = yield* Effect.forkChild(
          client.runSocketSession({
            socketUrl: opened.url,
            handlers: {
              onHello: (info) =>
                Deferred.succeed(helloSeen, info.numConnections).pipe(Effect.asVoid),
              onDisconnect: (reason) => Ref.set(disconnectReasonRef, reason),
              onEventsApi: (envelope) =>
                Deferred.succeed(eventSeen, envelope.event_id ?? "").pipe(Effect.asVoid),
            },
          }),
        );

        const serverWs = yield* Effect.promise(() => fixture.wsConnected);
        serverWs.send(
          JSON.stringify({
            type: "hello",
            num_connections: 2,
            connection_info: { app_id: "A01APP" },
          }),
        );
        expect(yield* Deferred.await(helloSeen)).toBe(2);

        serverWs.send(
          JSON.stringify({
            envelope_id: "env-42",
            type: "events_api",
            payload: {
              team_id: "T01LOOP",
              api_app_id: "A01APP",
              event_id: "Ev42",
              event: {
                type: "app_mention",
                user: "U01ALICE",
                channel: "C01TEST",
                ts: "1.1",
                text: "hi",
              },
            },
          }),
        );
        expect(yield* Deferred.await(eventSeen)).toBe("Ev42");

        serverWs.send(JSON.stringify({ type: "disconnect", reason: "refresh_requested" }));
        const outcome = yield* Fiber.join(sessionFiber);
        expect(outcome.reason).toBe("refresh_requested");
        expect(yield* Ref.get(disconnectReasonRef)).toBe("refresh_requested");
        expect(fixture.receivedAcks).toContain("env-42");
      }),
    ),
);
