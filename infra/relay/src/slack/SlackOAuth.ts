import { EnvironmentId } from "@t3tools/contracts";
import {
  MAX_RELAY_SLACK_HOME_CHANNELS,
  RelayApi,
  type RelaySlackReturnSurface,
  type RelaySlackStatusResponse,
  type RelaySlackSyncChannelsResponse,
} from "@t3tools/contracts/relay";
import { normalizeRelayIssuer } from "@t3tools/shared/relayJwt";
import { and, eq, isNotNull, isNull, lte, or } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as RelayConfiguration from "../Config.ts";
import * as WebCrypto from "../WebCrypto.ts";
import * as UserAdmission from "../auth/UserAdmission.ts";
import * as RelayDb from "../db.ts";
import { withoutRedirects } from "../environments/EnvironmentConnector.ts";
import {
  relayEnvironmentLinks,
  relaySlackInstallations,
  relaySlackOAuthStates,
  relaySlackThreadRoutes,
  relaySlackWorkspaces,
} from "../persistence/schema.ts";
import { encryptBotToken, generateRandomTokenBase64Url, sha256Hex } from "./SlackCrypto.ts";
import { SlackDeliveryQueueSender, type SlackDeliveryJob } from "./SlackDeliveryQueue.ts";
import * as SlackDeliveryQueueConsumer from "./SlackDeliveryQueueConsumer.ts";
import * as SlackRateLimiter from "./SlackRateLimiter.ts";

/** Exact minimal bot scopes required by B3 Project Hub — zero user scopes, zero usergroups:write. */
export const RELAY_SLACK_BOT_SCOPES = [
  "app_mentions:read",
  "chat:write",
  "im:history",
  "reactions:write",
  "channels:history",
  "groups:history",
  "users:read",
] as const;

export const SLACK_OAUTH_CSRF_COOKIE = "__Host-b3_slack_oauth";
const SLACK_OAUTH_LAUNCH_TTL = Duration.minutes(2);
const SLACK_OAUTH_STATE_TTL = Duration.minutes(10);
const SLACK_OAUTH_EXCHANGE_TIMEOUT = Duration.seconds(8);
const SLACK_USERS_INFO_TIMEOUT = Duration.seconds(3);
const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api";
const DEFAULT_SLACK_OAUTH_AUTHORIZE_URL = "https://slack.com/oauth/v2/authorize";
const SLACK_HOME_CHANNEL_ID_PATTERN = /^[CG][A-Z0-9]{6,24}$/;
const RELAY_SLACK_OAUTH_PATH_PREFIX = "/v1/slack/oauth/";

function normalizeUrlForSlackRedaction(url: string): {
  readonly origin: string;
  readonly pathname: string;
} {
  const queryIndex = url.search(/[?#]/);
  const withoutQuery = queryIndex === -1 ? url : url.slice(0, queryIndex);
  const schemeIndex = withoutQuery.indexOf("://");
  if (schemeIndex !== -1) {
    const pathStart = withoutQuery.indexOf("/", schemeIndex + 3);
    if (pathStart === -1) return { origin: withoutQuery, pathname: "/" };
    return {
      origin: withoutQuery.slice(0, pathStart),
      pathname: withoutQuery.slice(pathStart).replace(/\/+/g, "/"),
    };
  }
  return {
    origin: "",
    pathname: withoutQuery.replace(/\/+/g, "/"),
  };
}

export function isSlackOAuthPath(url: string): boolean {
  const { pathname } = normalizeUrlForSlackRedaction(url);
  return pathname.startsWith(RELAY_SLACK_OAUTH_PATH_PREFIX);
}

/** Strips query strings (`t`, `code`, `state`, `ticket`) on `/v1/slack/oauth/*` before trace/log export. */
export function redactRelaySlackOAuthUrl(url: string): string {
  const { origin, pathname } = normalizeUrlForSlackRedaction(url);
  return `${origin}${pathname}`;
}

export class SlackOAuthNotConfiguredError extends Schema.TaggedError<SlackOAuthNotConfiguredError>()(
  "SlackOAuthNotConfiguredError",
  {},
) {}

export class SlackOAuthUnauthorizedError extends Schema.TaggedError<SlackOAuthUnauthorizedError>()(
  "SlackOAuthUnauthorizedError",
  { reason: Schema.String },
) {}

export class SlackOAuthUserNotAllowedError extends Schema.TaggedError<SlackOAuthUserNotAllowedError>()(
  "SlackOAuthUserNotAllowedError",
  {},
) {}

export class SlackOAuthAdmissionUnavailableError extends Schema.TaggedError<SlackOAuthAdmissionUnavailableError>()(
  "SlackOAuthAdmissionUnavailableError",
  {},
) {}

export class SlackOAuthValidationError extends Schema.TaggedError<SlackOAuthValidationError>()(
  "SlackOAuthValidationError",
  { reason: Schema.String },
) {}

export class SlackOAuthNotFoundError extends Schema.TaggedError<SlackOAuthNotFoundError>()(
  "SlackOAuthNotFoundError",
  {},
) {}

export class SlackOAuthReauthRequiredError extends Schema.TaggedError<SlackOAuthReauthRequiredError>()(
  "SlackOAuthReauthRequiredError",
  { reason: Schema.optional(Schema.String) },
) {}

export class SlackOAuthUpstreamError extends Schema.TaggedError<SlackOAuthUpstreamError>()(
  "SlackOAuthUpstreamError",
  { reason: Schema.String },
) {}

const isSlackOAuthUpstreamError = Schema.is(SlackOAuthUpstreamError);

export class SlackOAuthPersistenceError extends Schema.TaggedError<SlackOAuthPersistenceError>()(
  "SlackOAuthPersistenceError",
  { cause: Schema.Defect() },
) {}

export interface SlackEnvironmentCaller {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
}

export type SlackOAuthCallbackResult =
  | {
      readonly outcome: "connected";
      readonly teamId: string;
      readonly teamName: string;
      readonly returnSurface: RelaySlackReturnSurface;
    }
  | {
      readonly outcome: "cancelled";
      readonly returnSurface: RelaySlackReturnSurface;
    };

export class SlackOAuth extends Context.Service<
  SlackOAuth,
  {
    readonly startOAuth: (input: {
      readonly caller: SlackEnvironmentCaller;
      readonly userId: string;
      readonly clientAttemptId: string;
      readonly returnSurface: RelaySlackReturnSurface;
    }) => Effect.Effect<
      { readonly authorizeUrl: string; readonly expiresAt: string },
      | SlackOAuthNotConfiguredError
      | SlackOAuthUnauthorizedError
      | SlackOAuthUserNotAllowedError
      | SlackOAuthAdmissionUnavailableError
      | SlackOAuthPersistenceError
    >;
    readonly authorize: (input: {
      readonly launchToken: string;
    }) => Effect.Effect<
      { readonly redirectUrl: string; readonly csrfNonce: string },
      SlackOAuthNotConfiguredError | SlackOAuthValidationError | SlackOAuthPersistenceError
    >;
    readonly callback: (input: {
      readonly code: string | undefined;
      readonly state: string | undefined;
      readonly csrfNonce: string | undefined;
      readonly error: string | undefined;
    }) => Effect.Effect<
      SlackOAuthCallbackResult,
      | SlackOAuthNotConfiguredError
      | SlackOAuthValidationError
      | SlackOAuthUnauthorizedError
      | SlackOAuthUserNotAllowedError
      | SlackOAuthAdmissionUnavailableError
      | SlackOAuthUpstreamError
      | SlackOAuthPersistenceError
    >;
    readonly getStatus: (input: {
      readonly caller: SlackEnvironmentCaller;
    }) => Effect.Effect<RelaySlackStatusResponse, SlackOAuthPersistenceError>;
    readonly disconnect: (input: {
      readonly caller: SlackEnvironmentCaller;
    }) => Effect.Effect<{ readonly ok: boolean }, SlackOAuthPersistenceError>;
    readonly syncHomeChannels: (input: {
      readonly caller: SlackEnvironmentCaller;
      readonly channelIds: ReadonlyArray<string>;
    }) => Effect.Effect<
      RelaySlackSyncChannelsResponse,
      | SlackOAuthValidationError
      | SlackOAuthNotFoundError
      | SlackOAuthReauthRequiredError
      | SlackOAuthPersistenceError
    >;
    readonly pruneExpired: Effect.Effect<
      { readonly deletedStates: number; readonly deletedThreadRoutes: number },
      SlackOAuthPersistenceError
    >;
  }
>()("t3code-relay/slack/SlackOAuth") {}

const SlackOAuthAccessResponse = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  app_id: Schema.optional(Schema.String),
  access_token: Schema.optional(Schema.String),
  scope: Schema.optional(Schema.String),
  bot_user_id: Schema.optional(Schema.String),
  is_enterprise_install: Schema.optional(Schema.Boolean),
  team: Schema.optional(
    Schema.Struct({
      id: Schema.String,
      name: Schema.optional(Schema.String),
    }),
  ),
  authed_user: Schema.optional(
    Schema.Struct({
      id: Schema.String,
    }),
  ),
});
const decodeSlackOAuthAccessResponse = Schema.decodeUnknownEffect(SlackOAuthAccessResponse);

const SlackUsersInfoResponse = Schema.Struct({
  ok: Schema.Boolean,
  user: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      real_name: Schema.optional(Schema.String),
      profile: Schema.optional(
        Schema.Struct({
          display_name: Schema.optional(Schema.String),
          real_name: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});
const decodeSlackUsersInfoResponse = Schema.decodeUnknownEffect(SlackUsersInfoResponse);

function readNonEmptyString(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const transactions = yield* RelayDb.RelayTransactions;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const userAdmission = yield* UserAdmission.UserAdmission;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const webCrypto = yield* WebCrypto.WebCrypto;
  const httpClient = yield* HttpClient.HttpClient;
  const deliveryService = yield* SlackDeliveryQueueConsumer.SlackDeliveryService;
  const queueSender = yield* SlackDeliveryQueueSender;

  const requireSlackConfig = () =>
    config.slack !== undefined
      ? Effect.succeed(config.slack)
      : Effect.fail(new SlackOAuthNotConfiguredError({}));

  const requireActiveManagedLink = Effect.fn("relay.slack.oauth.requireActiveManagedLink")(
    function* (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly environmentPublicKey: string;
    }) {
      const links = yield* db
        .select({
          endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
        })
        .from(relayEnvironmentLinks)
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));
      const link = links[0];
      if (!link || link.endpointProviderKind === "manual") {
        return yield* new SlackOAuthUnauthorizedError({
          reason: "Environment does not have an active managed T3 Connect link.",
        });
      }
    },
  );

  const requireAdmittedUser = Effect.fn("relay.slack.oauth.requireAdmittedUser")(function* (
    userId: string,
  ) {
    const decision = yield* userAdmission.check(userId);
    if (decision === "allowed") return;
    if (decision === "unavailable") {
      return yield* new SlackOAuthAdmissionUnavailableError({});
    }
    return yield* new SlackOAuthUserNotAllowedError({});
  });

  const redirectUri = () => `${normalizeRelayIssuer(config.relayIssuer)}/v1/slack/oauth/callback`;

  const startOAuth: SlackOAuth["Service"]["startOAuth"] = Effect.fn("relay.slack.oauth.start")(
    function* (input) {
      yield* requireSlackConfig();
      yield* requireActiveManagedLink({
        userId: input.userId,
        environmentId: input.caller.environmentId,
        environmentPublicKey: input.caller.environmentPublicKey,
      });
      yield* requireAdmittedUser(input.userId);

      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const expiresAt = DateTime.formatIso(DateTime.addDuration(now, SLACK_OAUTH_LAUNCH_TTL));
      const stateId = yield* random.uuidV4();
      const launchToken = yield* generateRandomTokenBase64Url(32).pipe(
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
      const launchTokenHash = yield* sha256Hex(launchToken).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })),
      );

      yield* db
        .insert(relaySlackOAuthStates)
        .values({
          stateId,
          launchTokenHash,
          stateHash: null,
          csrfNonceHash: null,
          ownerUserId: input.userId,
          environmentId: input.caller.environmentId,
          environmentPublicKey: input.caller.environmentPublicKey,
          clientAttemptId: input.clientAttemptId,
          returnSurface: input.returnSurface,
          launchConsumedAt: null,
          expiresAt,
          consumedAt: null,
          createdAt: nowIso,
        })
        .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

      const authorizeUrl = `${normalizeRelayIssuer(config.relayIssuer)}/v1/slack/oauth/authorize?t=${encodeURIComponent(launchToken)}`;
      return { authorizeUrl, expiresAt };
    },
  );

  const authorize: SlackOAuth["Service"]["authorize"] = Effect.fn("relay.slack.oauth.authorize")(
    function* (input) {
      const slackConfig = yield* requireSlackConfig();
      const launchToken = input.launchToken.trim();
      if (launchToken.length === 0) {
        return yield* new SlackOAuthValidationError({ reason: "Missing launch ticket." });
      }
      const launchTokenHash = yield* sha256Hex(launchToken).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })),
      );

      const state = yield* generateRandomTokenBase64Url(32).pipe(
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
      const csrfNonce = yield* generateRandomTokenBase64Url(32).pipe(
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
      const [stateHash, csrfNonceHash] = yield* Effect.all([
        sha256Hex(state),
        sha256Hex(csrfNonce),
      ]).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })),
      );

      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const stateExpiresAt = DateTime.formatIso(DateTime.addDuration(now, SLACK_OAUTH_STATE_TTL));

      const consumed = yield* transactions
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* db
              .select({
                stateId: relaySlackOAuthStates.stateId,
                expiresAt: relaySlackOAuthStates.expiresAt,
                launchConsumedAt: relaySlackOAuthStates.launchConsumedAt,
                consumedAt: relaySlackOAuthStates.consumedAt,
              })
              .from(relaySlackOAuthStates)
              .where(eq(relaySlackOAuthStates.launchTokenHash, launchTokenHash))
              .limit(1);
            const row = rows[0];
            if (
              !row ||
              row.launchConsumedAt !== null ||
              row.consumedAt !== null ||
              row.expiresAt <= nowIso
            ) {
              return false;
            }
            const updated = yield* db
              .update(relaySlackOAuthStates)
              .set({
                launchConsumedAt: nowIso,
                stateHash,
                csrfNonceHash,
                expiresAt: stateExpiresAt,
              })
              .where(
                and(
                  eq(relaySlackOAuthStates.stateId, row.stateId),
                  isNull(relaySlackOAuthStates.launchConsumedAt),
                  isNull(relaySlackOAuthStates.consumedAt),
                ),
              )
              .returning({ stateId: relaySlackOAuthStates.stateId });
            return updated.length === 1;
          }),
        )
        .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

      if (!consumed) {
        return yield* new SlackOAuthValidationError({
          reason: "Slack connect link expired or was already used. Start again from B3 Settings.",
        });
      }

      const authorizeBase = slackConfig.oauthAuthorizeBaseUrl ?? DEFAULT_SLACK_OAUTH_AUTHORIZE_URL;
      const params = new URLSearchParams({
        client_id: slackConfig.clientId,
        scope: RELAY_SLACK_BOT_SCOPES.join(","),
        redirect_uri: redirectUri(),
        state,
      });
      return {
        redirectUrl: `${authorizeBase}?${params.toString()}`,
        csrfNonce,
      };
    },
  );

  const lookupSlackDisplayName = Effect.fn("relay.slack.oauth.lookupSlackDisplayName")(function* (
    apiBaseUrl: string,
    botToken: string,
    slackUserId: string,
  ): Effect.fn.Return<string | null> {
    const query = new URLSearchParams({ user: slackUserId }).toString();
    const request = HttpClientRequest.get(`${apiBaseUrl}/users.info?${query}`).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${botToken}`),
      HttpClientRequest.setHeader("accept", "application/json"),
    );
    return yield* withoutRedirects(httpClient.execute(request)).pipe(
      Effect.flatMap((response) =>
        response.status >= 200 && response.status < 300 ? response.json : Effect.succeed(null),
      ),
      Effect.flatMap((json) => decodeSlackUsersInfoResponse(json)),
      Effect.map((parsed) => {
        if (!parsed.ok || !parsed.user) return null;
        return (
          readNonEmptyString(parsed.user.profile?.display_name) ??
          readNonEmptyString(parsed.user.profile?.real_name) ??
          readNonEmptyString(parsed.user.real_name) ??
          readNonEmptyString(parsed.user.name)
        );
      }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(SLACK_USERS_INFO_TIMEOUT),
      Effect.orElseSucceed(() => null),
    );
  });

  const callback: SlackOAuth["Service"]["callback"] = Effect.fn("relay.slack.oauth.callback")(
    function* (input) {
      const slackConfig = yield* requireSlackConfig();
      const rawState = input.state?.trim() ?? "";
      const rawCsrfNonce = input.csrfNonce?.trim() ?? "";
      if (rawState.length === 0 || rawCsrfNonce.length === 0) {
        return yield* new SlackOAuthValidationError({
          reason: "Missing OAuth state or CSRF cookie. Please restart from B3 Settings.",
        });
      }

      const [stateHash, csrfNonceHash] = yield* Effect.all([
        sha256Hex(rawState),
        sha256Hex(rawCsrfNonce),
      ]).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })),
      );

      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);

      // Atomically verify double-submit CSRF hash + state hash and consume the state row.
      const stateRow = yield* transactions
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* db
              .select()
              .from(relaySlackOAuthStates)
              .where(
                and(
                  eq(relaySlackOAuthStates.stateHash, stateHash),
                  eq(relaySlackOAuthStates.csrfNonceHash, csrfNonceHash),
                  isNull(relaySlackOAuthStates.consumedAt),
                ),
              )
              .limit(1);
            const row = rows[0];
            if (!row || row.expiresAt <= nowIso) {
              return null;
            }
            const updated = yield* db
              .update(relaySlackOAuthStates)
              .set({ consumedAt: nowIso })
              .where(
                and(
                  eq(relaySlackOAuthStates.stateId, row.stateId),
                  isNull(relaySlackOAuthStates.consumedAt),
                ),
              )
              .returning({ stateId: relaySlackOAuthStates.stateId });
            return updated.length === 1 ? row : null;
          }),
        )
        .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

      if (stateRow === null) {
        return yield* new SlackOAuthValidationError({
          reason: "OAuth session expired or invalid CSRF token. Please restart from B3 Settings.",
        });
      }

      if (input.error && input.error.trim().length > 0) {
        return {
          outcome: "cancelled",
          returnSurface: stateRow.returnSurface,
        };
      }

      const code = input.code?.trim() ?? "";
      if (code.length === 0) {
        return yield* new SlackOAuthValidationError({
          reason: "Missing Slack authorization code.",
        });
      }

      yield* requireActiveManagedLink({
        userId: stateRow.ownerUserId,
        environmentId: stateRow.environmentId,
        environmentPublicKey: stateRow.environmentPublicKey,
      });
      yield* requireAdmittedUser(stateRow.ownerUserId);

      const apiBaseUrl = (slackConfig.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(
        /\/+$/u,
        "",
      );
      const formBody = new URLSearchParams({
        code,
        client_id: slackConfig.clientId,
        client_secret: Redacted.value(slackConfig.clientSecret),
        redirect_uri: redirectUri(),
      }).toString();

      const tokenRequest = HttpClientRequest.post(`${apiBaseUrl}/oauth.v2.access`).pipe(
        HttpClientRequest.setHeader("accept", "application/json"),
        HttpClientRequest.bodyText(formBody, "application/x-www-form-urlencoded"),
      );
      const tokenJson = yield* withoutRedirects(httpClient.execute(tokenRequest)).pipe(
        Effect.flatMap((response) =>
          response.status >= 200 && response.status < 300
            ? response.json.pipe(
                Effect.mapError(
                  () => new SlackOAuthUpstreamError({ reason: "invalid_oauth_json" }),
                ),
              )
            : Effect.fail(new SlackOAuthUpstreamError({ reason: `http_${response.status}` })),
        ),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.timeout(SLACK_OAUTH_EXCHANGE_TIMEOUT),
        Effect.mapError((cause) =>
          isSlackOAuthUpstreamError(cause)
            ? cause
            : new SlackOAuthUpstreamError({ reason: "oauth_exchange_failed" }),
        ),
      );

      const parsed = yield* decodeSlackOAuthAccessResponse(tokenJson).pipe(
        Effect.mapError(() => new SlackOAuthUpstreamError({ reason: "invalid_oauth_response" })),
      );
      if (!parsed.ok) {
        return yield* new SlackOAuthUpstreamError({
          reason: parsed.error ?? "oauth_access_rejected",
        });
      }
      if (parsed.is_enterprise_install === true) {
        return yield* new SlackOAuthValidationError({
          reason: "Slack Enterprise Grid org-wide installs are not supported.",
        });
      }
      const appId = readNonEmptyString(parsed.app_id);
      if (appId !== slackConfig.appId) {
        return yield* new SlackOAuthValidationError({
          reason: "Slack app_id mismatch.",
        });
      }
      const botToken = readNonEmptyString(parsed.access_token);
      const teamId = readNonEmptyString(parsed.team?.id);
      const teamName = readNonEmptyString(parsed.team?.name) ?? teamId ?? "Slack Workspace";
      const botUserId = readNonEmptyString(parsed.bot_user_id);
      const slackUserId = readNonEmptyString(parsed.authed_user?.id);
      const scopes = readNonEmptyString(parsed.scope) ?? RELAY_SLACK_BOT_SCOPES.join(",");
      if (!botToken || !teamId || !botUserId || !slackUserId) {
        return yield* new SlackOAuthUpstreamError({
          reason: "incomplete_oauth_identity",
        });
      }

      const encrypted = yield* encryptBotToken({
        key: slackConfig.tokenEncryptionKey,
        plaintext: botToken,
        teamId,
        appId,
      }).pipe(
        Effect.provideService(WebCrypto.WebCrypto, webCrypto),
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })),
      );

      const newInstallationId = yield* random.uuidV4();
      const persisted = yield* transactions
        .withTransaction(
          Effect.gen(function* () {
            yield* db
              .insert(relaySlackWorkspaces)
              .values({
                teamId,
                teamName,
                appId,
                botUserId,
                botTokenCiphertext: encrypted.ciphertextBase64,
                botTokenIv: encrypted.ivBase64,
                tokenKeyVersion: encrypted.keyVersion,
                scopes,
                status: "active",
                installedAt: nowIso,
                revokedAt: null,
                updatedAt: nowIso,
              })
              .onConflictDoUpdate({
                target: relaySlackWorkspaces.teamId,
                set: {
                  teamName,
                  appId,
                  botUserId,
                  botTokenCiphertext: encrypted.ciphertextBase64,
                  botTokenIv: encrypted.ivBase64,
                  tokenKeyVersion: encrypted.keyVersion,
                  scopes,
                  status: "active",
                  revokedAt: null,
                  updatedAt: nowIso,
                },
              });

            // Supersede any prior active installation on a different environment for the same (team_id, slack_user_id).
            const existingForUser = yield* db
              .select({
                installationId: relaySlackInstallations.installationId,
                ownerUserId: relaySlackInstallations.ownerUserId,
                environmentId: relaySlackInstallations.environmentId,
                environmentPublicKey: relaySlackInstallations.environmentPublicKey,
              })
              .from(relaySlackInstallations)
              .where(
                and(
                  eq(relaySlackInstallations.teamId, teamId),
                  eq(relaySlackInstallations.slackUserId, slackUserId),
                  eq(relaySlackInstallations.status, "active"),
                ),
              );

            const superseded: Array<{
              readonly installationId: string;
              readonly ownerUserId: string;
              readonly environmentId: string;
              readonly environmentPublicKey: string;
            }> = [];
            for (const prior of existingForUser) {
              if (
                prior.environmentId === stateRow.environmentId &&
                prior.environmentPublicKey === stateRow.environmentPublicKey
              ) {
                continue;
              }
              yield* db
                .delete(relaySlackInstallations)
                .where(eq(relaySlackInstallations.installationId, prior.installationId));
              superseded.push(prior);
            }

            // Upsert this environment's installation row.
            const existingForEnv = yield* db
              .select({
                installationId: relaySlackInstallations.installationId,
                teamId: relaySlackInstallations.teamId,
                slackUserId: relaySlackInstallations.slackUserId,
              })
              .from(relaySlackInstallations)
              .where(
                and(
                  eq(relaySlackInstallations.environmentId, stateRow.environmentId),
                  eq(relaySlackInstallations.environmentPublicKey, stateRow.environmentPublicKey),
                ),
              )
              .limit(1);

            const currentEnvRow = existingForEnv[0];
            let installationId: string;
            if (currentEnvRow) {
              installationId = currentEnvRow.installationId;
              const identityChanged =
                currentEnvRow.teamId !== teamId || currentEnvRow.slackUserId !== slackUserId;
              if (identityChanged) {
                yield* db
                  .delete(relaySlackThreadRoutes)
                  .where(eq(relaySlackThreadRoutes.installationId, installationId));
              }
              yield* db
                .update(relaySlackInstallations)
                .set({
                  teamId,
                  slackUserId,
                  ownerUserId: stateRow.ownerUserId,
                  status: "active",
                  ...(identityChanged ? { dmChannelId: null, homeChannelsJson: [] } : {}),
                  updatedAt: nowIso,
                })
                .where(eq(relaySlackInstallations.installationId, installationId));
              // Clean up old workspace if this env switched workspaces and left it orphaned.
              if (currentEnvRow.teamId !== teamId) {
                const remainingOld = yield* db
                  .select({ installationId: relaySlackInstallations.installationId })
                  .from(relaySlackInstallations)
                  .where(eq(relaySlackInstallations.teamId, currentEnvRow.teamId))
                  .limit(1);
                if (remainingOld.length === 0) {
                  yield* db
                    .delete(relaySlackWorkspaces)
                    .where(eq(relaySlackWorkspaces.teamId, currentEnvRow.teamId));
                }
              }
            } else {
              installationId = newInstallationId;
              yield* db.insert(relaySlackInstallations).values({
                installationId,
                teamId,
                slackUserId,
                ownerUserId: stateRow.ownerUserId,
                environmentId: stateRow.environmentId,
                environmentPublicKey: stateRow.environmentPublicKey,
                status: "active",
                dmChannelId: null,
                homeChannelsJson: [],
                createdAt: nowIso,
                updatedAt: nowIso,
              });
            }

            return { installationId, superseded };
          }),
        )
        .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

      const displayName = yield* lookupSlackDisplayName(apiBaseUrl, botToken, slackUserId);

      // Deliver signed oauth_completed immediately over the tunnel, falling back to the queue if unreachable.
      const completedDeliveryId = yield* random.uuidV4();
      const completedJob: SlackDeliveryJob = {
        deliveryId: completedDeliveryId,
        ownerUserId: stateRow.ownerUserId,
        environmentId: stateRow.environmentId,
        environmentPublicKey: stateRow.environmentPublicKey,
        envelope: {
          kind: "oauth_completed",
          deliveryId: completedDeliveryId,
          clientAttemptId: stateRow.clientAttemptId,
          installationId: persisted.installationId,
          teamId,
          teamName,
          appId,
          botUserId,
          slackUserId,
          slackUserDisplayName: displayName,
          installedAt: nowIso,
        },
      };
      const directResult = yield* deliveryService.deliverToTunnel(completedJob);
      if (directResult.outcome !== "delivered") {
        yield* queueSender.send(completedJob).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to enqueue fallback Slack oauth_completed event", {
              installationId: persisted.installationId,
              cause,
            }),
          ),
        );
      }

      // Notify any superseded environment (best-effort via queue).
      for (const prior of persisted.superseded) {
        const supersededDeliveryId = yield* random.uuidV4();
        yield* queueSender
          .send({
            deliveryId: supersededDeliveryId,
            ownerUserId: prior.ownerUserId,
            environmentId: prior.environmentId,
            environmentPublicKey: prior.environmentPublicKey,
            envelope: {
              kind: "superseded",
              deliveryId: supersededDeliveryId,
              teamId,
              installationId: prior.installationId,
              supersededByEnvironmentId: EnvironmentId.make(stateRow.environmentId),
            },
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to enqueue Slack superseded notification", {
                installationId: prior.installationId,
                cause,
              }),
            ),
          );
      }

      return {
        outcome: "connected",
        teamId,
        teamName,
        returnSurface: stateRow.returnSurface,
      };
    },
  );

  const getStatus: SlackOAuth["Service"]["getStatus"] = Effect.fn("relay.slack.oauth.getStatus")(
    function* ({ caller }) {
      const rows = yield* db
        .select({
          installationId: relaySlackInstallations.installationId,
          teamId: relaySlackInstallations.teamId,
          slackUserId: relaySlackInstallations.slackUserId,
          status: relaySlackInstallations.status,
          dmChannelId: relaySlackInstallations.dmChannelId,
          homeChannelsJson: relaySlackInstallations.homeChannelsJson,
          updatedAt: relaySlackInstallations.updatedAt,
          teamName: relaySlackWorkspaces.teamName,
          appId: relaySlackWorkspaces.appId,
          botUserId: relaySlackWorkspaces.botUserId,
          workspaceStatus: relaySlackWorkspaces.status,
        })
        .from(relaySlackInstallations)
        .innerJoin(
          relaySlackWorkspaces,
          eq(relaySlackInstallations.teamId, relaySlackWorkspaces.teamId),
        )
        .where(
          and(
            eq(relaySlackInstallations.environmentId, caller.environmentId),
            eq(relaySlackInstallations.environmentPublicKey, caller.environmentPublicKey),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

      const row = rows[0];
      if (!row) {
        return { connected: false, installation: null };
      }
      const effectiveStatus =
        row.status === "active" && row.workspaceStatus === "active"
          ? ("active" as const)
          : ("reauth_required" as const);
      return {
        connected: effectiveStatus === "active",
        installation: {
          installationId: row.installationId,
          teamId: row.teamId,
          teamName: row.teamName,
          appId: row.appId,
          botUserId: row.botUserId,
          slackUserId: row.slackUserId,
          status: effectiveStatus,
          dmChannelId: row.dmChannelId,
          homeChannelIds: row.homeChannelsJson,
          updatedAt: row.updatedAt,
        },
      };
    },
  );

  const disconnect: SlackOAuth["Service"]["disconnect"] = Effect.fn("relay.slack.oauth.disconnect")(
    function* ({ caller }) {
      yield* transactions
        .withTransaction(
          Effect.gen(function* () {
            const deleted = yield* db
              .delete(relaySlackInstallations)
              .where(
                and(
                  eq(relaySlackInstallations.environmentId, caller.environmentId),
                  eq(relaySlackInstallations.environmentPublicKey, caller.environmentPublicKey),
                ),
              )
              .returning({ teamId: relaySlackInstallations.teamId });
            for (const row of deleted) {
              const remaining = yield* db
                .select({ installationId: relaySlackInstallations.installationId })
                .from(relaySlackInstallations)
                .where(eq(relaySlackInstallations.teamId, row.teamId))
                .limit(1);
              if (remaining.length === 0) {
                yield* db
                  .delete(relaySlackWorkspaces)
                  .where(eq(relaySlackWorkspaces.teamId, row.teamId));
              }
            }
          }),
        )
        .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));
      return { ok: true };
    },
  );

  const syncHomeChannels: SlackOAuth["Service"]["syncHomeChannels"] = Effect.fn(
    "relay.slack.oauth.syncHomeChannels",
  )(function* ({ caller, channelIds }) {
    if (channelIds.length > MAX_RELAY_SLACK_HOME_CHANNELS) {
      return yield* new SlackOAuthValidationError({
        reason: `At most ${MAX_RELAY_SLACK_HOME_CHANNELS} home channels are allowed.`,
      });
    }
    const deduped: Array<string> = [];
    const seen = new Set<string>();
    for (const rawId of channelIds) {
      const id = rawId.trim();
      if (id.startsWith("D")) {
        return yield* new SlackOAuthValidationError({
          reason: "DM channel IDs (D...) cannot be registered as home channels.",
        });
      }
      if (!SLACK_HOME_CHANNEL_ID_PATTERN.test(id)) {
        return yield* new SlackOAuthValidationError({
          reason: `Invalid Slack channel ID: ${id}`,
        });
      }
      if (!seen.has(id)) {
        seen.add(id);
        deduped.push(id);
      }
    }

    const rows = yield* db
      .select({
        installationId: relaySlackInstallations.installationId,
        status: relaySlackInstallations.status,
      })
      .from(relaySlackInstallations)
      .where(
        and(
          eq(relaySlackInstallations.environmentId, caller.environmentId),
          eq(relaySlackInstallations.environmentPublicKey, caller.environmentPublicKey),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

    const installation = rows[0];
    if (!installation) {
      return yield* new SlackOAuthNotFoundError({});
    }
    if (installation.status !== "active") {
      return yield* new SlackOAuthReauthRequiredError({ reason: "installation_reauth_required" });
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* db
      .update(relaySlackInstallations)
      .set({
        homeChannelsJson: deduped,
        updatedAt: nowIso,
      })
      .where(eq(relaySlackInstallations.installationId, installation.installationId))
      .pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

    return { ok: true, channelIds: deduped };
  });

  const pruneExpired: SlackOAuth["Service"]["pruneExpired"] = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const consumedBeforeIso = DateTime.formatIso(DateTime.subtract(now, { hours: 1 }));

    const [deletedStates, deletedRoutes] = yield* Effect.all([
      db
        .delete(relaySlackOAuthStates)
        .where(
          or(
            lte(relaySlackOAuthStates.expiresAt, nowIso),
            and(
              isNotNull(relaySlackOAuthStates.consumedAt),
              lte(relaySlackOAuthStates.createdAt, consumedBeforeIso),
            ),
          ),
        )
        .returning({ stateId: relaySlackOAuthStates.stateId }),
      db
        .delete(relaySlackThreadRoutes)
        .where(lte(relaySlackThreadRoutes.expiresAt, nowIso))
        .returning({ threadTs: relaySlackThreadRoutes.threadTs }),
    ]).pipe(Effect.mapError((cause) => new SlackOAuthPersistenceError({ cause })));

    return {
      deletedStates: deletedStates.length,
      deletedThreadRoutes: deletedRoutes.length,
    };
  }).pipe(Effect.withSpan("relay.slack.oauth.pruneExpired"));

  return SlackOAuth.of({
    startOAuth,
    authorize,
    callback,
    getStatus,
    disconnect,
    syncHomeChannels,
    pruneExpired,
  });
});

export const layer = Layer.effect(SlackOAuth, make);

function parseCookieHeader(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    if (key === name) {
      return part.slice(eqIndex + 1).trim();
    }
  }
  return undefined;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderOAuthHtmlPage(input: {
  readonly title: string;
  readonly heading: string;
  readonly bodyHtml: string;
  readonly returnButton?: boolean;
}): string {
  const buttonHtml = input.returnButton
    ? `<p style="margin-top:20px"><a href="projecthub://app/settings/project-hub" style="display:inline-block;padding:10px 16px;border-radius:8px;background:#111;color:#fff;text-decoration:none;font-weight:500">Return to B3 Project Hub</a></p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(input.title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#fafafa;color:#111;margin:0;padding:48px 20px;display:flex;justify-content:center}main{max-width:460px;width:100%;background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:28px}h1{font-size:20px;margin:0 0 12px}p{font-size:15px;line-height:1.5;margin:0;color:#444}</style>
</head>
<body><main><h1>${escapeHtml(input.heading)}</h1><p>${input.bodyHtml}</p>${buttonHtml}</main></body>
</html>`;
}

const SANDBOXED_HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
} as const;

const CLEAR_CSRF_COOKIE_HEADER = `${SLACK_OAUTH_CSRF_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;

function buildSetCsrfCookieHeader(csrfNonce: string): string {
  return `${SLACK_OAUTH_CSRF_COOKIE}=${csrfNonce}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`;
}

export const layerPublicApi = HttpApiBuilder.group(
  RelayApi,
  "slackPublic",
  Effect.fnUntraced(function* (handlers) {
    const slackOAuth = yield* SlackOAuth;
    const rateLimiter = yield* SlackRateLimiter.SlackRateLimiter;

    return handlers
      .handleRaw(
        "authorizeSlackOAuth",
        Effect.fn("relay.api.slack.authorize")(function* ({ request }) {
          const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
          if (!(yield* rateLimiter.allowOAuth(`slack-oauth-ip:${clientIp}`))) {
            return HttpServerResponse.text("Too many requests", {
              status: 429,
              headers: {
                "retry-after": String(SlackRateLimiter.SLACK_OAUTH_RATE_LIMIT.periodSeconds),
                "cache-control": "no-store",
              },
            });
          }
          const urlOpt = HttpServerRequest.toURL(request);
          const launchToken =
            urlOpt._tag === "Some" ? (urlOpt.value.searchParams.get("t") ?? "") : "";
          return yield* slackOAuth.authorize({ launchToken }).pipe(
            Effect.map(({ redirectUrl, csrfNonce }) =>
              HttpServerResponse.empty({
                status: 302,
                headers: {
                  location: redirectUrl,
                  "set-cookie": buildSetCsrfCookieHeader(csrfNonce),
                  "cache-control": "no-store",
                  "referrer-policy": "no-referrer",
                },
              }),
            ),
            Effect.catchTags({
              SlackOAuthNotConfiguredError: () =>
                Effect.succeed(
                  HttpServerResponse.text(
                    renderOAuthHtmlPage({
                      title: "Slack not configured",
                      heading: "Slack integration unavailable",
                      bodyHtml: "Slack OAuth is not configured on this relay.",
                    }),
                    { status: 503, headers: SANDBOXED_HTML_HEADERS },
                  ),
                ),
              SlackOAuthValidationError: (error) =>
                Effect.succeed(
                  HttpServerResponse.text(
                    renderOAuthHtmlPage({
                      title: "Link expired",
                      heading: "Could not start Slack connection",
                      bodyHtml: escapeHtml(error.reason),
                    }),
                    { status: 400, headers: SANDBOXED_HTML_HEADERS },
                  ),
                ),
              SlackOAuthPersistenceError: () =>
                Effect.succeed(
                  HttpServerResponse.text(
                    renderOAuthHtmlPage({
                      title: "Error",
                      heading: "Something went wrong",
                      bodyHtml: "Please try again from B3 Settings.",
                    }),
                    { status: 500, headers: SANDBOXED_HTML_HEADERS },
                  ),
                ),
            }),
          );
        }),
      )
      .handleRaw(
        "callbackSlackOAuth",
        Effect.fn("relay.api.slack.callback")(function* ({ request }) {
          const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
          if (!(yield* rateLimiter.allowOAuth(`slack-oauth-ip:${clientIp}`))) {
            return HttpServerResponse.text("Too many requests", {
              status: 429,
              headers: {
                "retry-after": String(SlackRateLimiter.SLACK_OAUTH_RATE_LIMIT.periodSeconds),
                "cache-control": "no-store",
                "set-cookie": CLEAR_CSRF_COOKIE_HEADER,
              },
            });
          }
          const urlOpt = HttpServerRequest.toURL(request);
          const searchParams = urlOpt._tag === "Some" ? urlOpt.value.searchParams : null;
          const code = searchParams?.get("code") ?? undefined;
          const state = searchParams?.get("state") ?? undefined;
          const errorParam = searchParams?.get("error") ?? undefined;
          const csrfNonce = parseCookieHeader(request.headers.cookie, SLACK_OAUTH_CSRF_COOKIE);

          const htmlResponse = (status: number, page: Parameters<typeof renderOAuthHtmlPage>[0]) =>
            HttpServerResponse.text(renderOAuthHtmlPage(page), {
              status,
              headers: {
                ...SANDBOXED_HTML_HEADERS,
                "set-cookie": CLEAR_CSRF_COOKIE_HEADER,
              },
            });

          return yield* slackOAuth.callback({ code, state, csrfNonce, error: errorParam }).pipe(
            Effect.map((result) => {
              if (result.outcome === "cancelled") {
                return htmlResponse(200, {
                  title: "Slack connection cancelled",
                  heading: "Slack connection cancelled",
                  bodyHtml: "No changes were made. You can close this tab.",
                  returnButton:
                    result.returnSurface === "desktop" || result.returnSurface === "mobile",
                });
              }
              return htmlResponse(200, {
                title: "Connected to Slack",
                heading: "Slack connected",
                bodyHtml: `Connected <strong>${escapeHtml(result.teamName)}</strong> to B3 Project Hub — you can close this tab.`,
                returnButton:
                  result.returnSurface === "desktop" || result.returnSurface === "mobile",
              });
            }),
            Effect.catchTags({
              SlackOAuthNotConfiguredError: () =>
                Effect.succeed(
                  htmlResponse(503, {
                    title: "Slack not configured",
                    heading: "Slack integration unavailable",
                    bodyHtml: "Slack OAuth is not configured on this relay.",
                  }),
                ),
              SlackOAuthValidationError: (error) =>
                Effect.succeed(
                  htmlResponse(400, {
                    title: "Connection failed",
                    heading: "Could not complete Slack connection",
                    bodyHtml: escapeHtml(error.reason),
                  }),
                ),
              SlackOAuthUnauthorizedError: (error) =>
                Effect.succeed(
                  htmlResponse(403, {
                    title: "Unauthorized",
                    heading: "Environment not linked",
                    bodyHtml: escapeHtml(error.reason),
                  }),
                ),
              SlackOAuthUserNotAllowedError: () =>
                Effect.succeed(
                  htmlResponse(403, {
                    title: "Access denied",
                    heading: "Account not permitted",
                    bodyHtml: "Your account is not permitted to use this relay.",
                  }),
                ),
              SlackOAuthAdmissionUnavailableError: () =>
                Effect.succeed(
                  htmlResponse(503, {
                    title: "Temporarily unavailable",
                    heading: "Could not verify account",
                    bodyHtml: "Please try again in a moment.",
                  }),
                ),
              SlackOAuthUpstreamError: () =>
                Effect.succeed(
                  htmlResponse(502, {
                    title: "Slack error",
                    heading: "Slack authorization failed",
                    bodyHtml:
                      "Slack rejected the authorization exchange. Please try again from B3 Settings.",
                  }),
                ),
              SlackOAuthPersistenceError: () =>
                Effect.succeed(
                  htmlResponse(500, {
                    title: "Error",
                    heading: "Could not save connection",
                    bodyHtml: "An unexpected error occurred. Please try again from B3 Settings.",
                  }),
                ),
            }),
          );
        }),
      );
  }),
);
