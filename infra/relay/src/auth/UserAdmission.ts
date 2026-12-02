import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as RelayConfiguration from "../Config.ts";

const CLERK_API_BASE_URL = "https://api.clerk.com";
const CLERK_LOOKUP_TIMEOUT = Duration.seconds(5);
const ADMISSION_CACHE_CAPACITY = 1_000;
const POSITIVE_CACHE_TTL = Duration.seconds(60);
const NEGATIVE_CACHE_TTL = Duration.seconds(15);
const ERROR_CACHE_TTL = Duration.seconds(5);
const BATCH_ADMISSION_CONCURRENCY = 4;

const ClerkMetadata = Schema.Record(Schema.String, Schema.Unknown);

const ClerkEmailAddress = Schema.Struct({
  email_address: Schema.String,
  verification: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        status: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const ClerkUserResponse = Schema.Struct({
  id: Schema.String,
  banned: Schema.Boolean,
  locked: Schema.Boolean,
  deprovisioned: Schema.optional(Schema.Boolean),
  public_metadata: Schema.optional(Schema.NullOr(ClerkMetadata)),
  private_metadata: Schema.optional(Schema.NullOr(ClerkMetadata)),
  email_addresses: Schema.optional(Schema.Array(ClerkEmailAddress)),
});
type ClerkUserResponse = typeof ClerkUserResponse.Type;

const decodeClerkUser = Schema.decodeUnknownEffect(ClerkUserResponse);

class ClerkAdmissionLookupError extends Schema.TaggedError<ClerkAdmissionLookupError>()(
  "ClerkAdmissionLookupError",
  {
    userId: Schema.String,
    reason: Schema.Literals(["http_status", "request_failed", "timeout", "invalid_response"]),
    status: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    return this.status === undefined
      ? `Clerk user admission lookup failed (${this.reason})`
      : `Clerk user admission lookup failed (${this.reason}: ${this.status})`;
  }
}

interface UserAdmissionPolicy {
  readonly clerkSecretKey: Redacted.Redacted<string>;
  readonly allowedUserIds?: ReadonlySet<string> | undefined;
  readonly clerkApprovalEnabled?: boolean | undefined;
  readonly allowedEmailDomains?: ReadonlySet<string> | undefined;
}

export class UserAdmission extends Context.Service<
  UserAdmission,
  {
    readonly isAllowed: (userId: string) => Effect.Effect<boolean>;
    readonly filterAllowedUserIds: (
      userIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlySet<string>>;
  }
>()("t3code-relay/auth/UserAdmission") {}

const hasAdmissionControls = (policy: UserAdmissionPolicy): boolean =>
  policy.allowedUserIds !== undefined ||
  policy.clerkApprovalEnabled === true ||
  policy.allowedEmailDomains !== undefined;

const hasDynamicAdmissionControls = (policy: UserAdmissionPolicy): boolean =>
  policy.clerkApprovalEnabled === true ||
  (policy.allowedEmailDomains !== undefined && policy.allowedEmailDomains.size > 0);

const extractVerifiedEmailDomain = (email: typeof ClerkEmailAddress.Type): string | undefined => {
  if (email.verification?.status !== "verified") return undefined;
  const address = email.email_address;
  if (/\s/u.test(address)) return undefined;
  const atIndex = address.lastIndexOf("@");
  if (atIndex <= 0 || atIndex === address.length - 1 || address.indexOf("@") !== atIndex) {
    return undefined;
  }
  return RelayConfiguration.normalizeEmailDomain(address.slice(atIndex + 1));
};

const evaluateClerkUserAdmission = (
  user: ClerkUserResponse,
  policy: UserAdmissionPolicy,
): boolean => {
  if (user.banned || user.locked || user.deprovisioned === true) {
    return false;
  }
  if (
    policy.clerkApprovalEnabled === true &&
    (user.public_metadata?.relayApproved === true || user.private_metadata?.relayApproved === true)
  ) {
    return true;
  }
  const allowedDomains = policy.allowedEmailDomains;
  if (allowedDomains !== undefined && allowedDomains.size > 0) {
    for (const email of user.email_addresses ?? []) {
      const domain = extractVerifiedEmailDomain(email);
      if (domain !== undefined && allowedDomains.has(domain)) {
        return true;
      }
    }
  }
  return false;
};

// Layer constructor; spans belong on the service operations below, not construction.
const makeForPolicy = Effect.fnUntraced(function* (policy: UserAdmissionPolicy) {
  const httpClient = yield* HttpClient.HttpClient;
  const restricted = hasAdmissionControls(policy);
  const dynamic = hasDynamicAdmissionControls(policy);

  const lookupClerkUser = Effect.fn("UserAdmission.lookupClerkUser")(function* (userId: string) {
    return yield* Effect.gen(function* () {
      const response = yield* HttpClientRequest.get(
        `${CLERK_API_BASE_URL}/v1/users/${encodeURIComponent(userId)}`,
      ).pipe(
        HttpClientRequest.bearerToken(Redacted.value(policy.clerkSecretKey)),
        HttpClientRequest.acceptJson,
        httpClient.execute,
        Effect.mapError(() => new ClerkAdmissionLookupError({ userId, reason: "request_failed" })),
      );
      if (response.status !== 200) {
        yield* response.text.pipe(Effect.ignore);
        return yield* new ClerkAdmissionLookupError({
          userId,
          reason: "http_status",
          status: response.status,
        });
      }
      const body = yield* response.json.pipe(
        Effect.mapError(
          () => new ClerkAdmissionLookupError({ userId, reason: "invalid_response" }),
        ),
      );
      const user = yield* decodeClerkUser(body).pipe(
        Effect.mapError(
          () => new ClerkAdmissionLookupError({ userId, reason: "invalid_response" }),
        ),
      );
      if (user.id !== userId) {
        return yield* new ClerkAdmissionLookupError({ userId, reason: "invalid_response" });
      }
      return evaluateClerkUserAdmission(user, policy);
    }).pipe(
      Effect.timeoutOrElse({
        duration: CLERK_LOOKUP_TIMEOUT,
        orElse: () => Effect.fail(new ClerkAdmissionLookupError({ userId, reason: "timeout" })),
      }),
      Effect.tapError((error) =>
        Effect.logWarning("Clerk user admission lookup failed; denying access", {
          userId: error.userId,
          reason: error.reason,
          ...(error.status === undefined ? {} : { status: error.status }),
        }),
      ),
    );
  });

  const cache = yield* Cache.makeWith(lookupClerkUser, {
    capacity: ADMISSION_CACHE_CAPACITY,
    timeToLive: (exit) =>
      Exit.isFailure(exit) ? ERROR_CACHE_TTL : exit.value ? POSITIVE_CACHE_TTL : NEGATIVE_CACHE_TTL,
  });

  const isAllowed = Effect.fn("UserAdmission.isAllowed")(function* (userId: string) {
    if (!restricted) return true;
    if (policy.allowedUserIds?.has(userId)) return true;
    if (!dynamic || !RelayConfiguration.isClerkUserId(userId)) return false;
    const allowed = yield* Cache.get(cache, userId).pipe(Effect.orElseSucceed(() => false));
    yield* Effect.annotateCurrentSpan({ "relay.admission.allowed": allowed });
    return allowed;
  });

  const filterAllowedUserIds = Effect.fn("UserAdmission.filterAllowedUserIds")(function* (
    userIds: ReadonlyArray<string>,
  ) {
    if (userIds.length === 0) return new Set<string>();
    if (!restricted) return new Set(userIds);
    const uniqueUserIds = [...new Set(userIds)];
    const results = yield* Effect.forEach(
      uniqueUserIds,
      (userId) => isAllowed(userId).pipe(Effect.map((allowed) => [userId, allowed] as const)),
      { concurrency: BATCH_ADMISSION_CONCURRENCY },
    );
    const allowed = new Set<string>();
    for (const [userId, isUserAllowed] of results) {
      if (isUserAllowed) allowed.add(userId);
    }
    return allowed;
  });

  return UserAdmission.of({ isAllowed, filterAllowedUserIds });
});

export const layerForPolicy = (policy: UserAdmissionPolicy) =>
  Layer.effect(UserAdmission, makeForPolicy(policy));

export const layer = Layer.effect(
  UserAdmission,
  Effect.flatMap(RelayConfiguration.RelayConfiguration, makeForPolicy),
);
