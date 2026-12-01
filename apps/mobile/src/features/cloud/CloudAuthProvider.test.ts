import { it as effectIt } from "@effect/vitest";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  resetClientAnalyticsStateForTest,
  runConnectedClientAnalytics,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, WS_METHODS, type ClientAnalyticsEventInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  activateCloudRelayAccount,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import { setAgentAwarenessRelayTokenProvider } from "../agent-awareness/remoteRegistration";
import { requestConnectOnboarding } from "./connectOnboarding";
import { restoreCloudComposerDrafts } from "../../state/use-composer-drafts";

vi.mock("@clerk/expo", () => ({
  ClerkProvider: vi.fn(),
  useAuth: vi.fn(),
}));

vi.mock("@clerk/expo/token-cache", () => ({
  tokenCache: {},
}));

vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: vi.fn(),
  },
}));

vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {},
  },
}));

vi.mock("./cloud-drafts", () => ({ removeCloudEnvironments: {} }));
vi.mock("./connectOnboarding", () => ({
  clearConnectOnboardingRequest: vi.fn(),
  requestConnectOnboarding: vi.fn(),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerCloudAccountId: vi.fn(async () => null),
  restoreCloudComposerDrafts: vi.fn(async () => undefined),
}));

vi.mock("./publicConfig", () => ({
  resolveCloudPublicConfig: vi.fn(() => ({
    clerk: { publishableKey: null },
    relay: { url: null },
  })),
  resolveRelayClerkTokenOptions: vi.fn(),
}));

vi.mock("../agent-awareness/remoteRegistration", () => ({
  releaseAgentAwarenessRelayTokenProvider: vi.fn(),
  setAgentAwarenessRelayTokenProvider: vi.fn(),
  unregisterAgentAwarenessDeviceForCurrentUser: vi.fn(),
}));

type ClerkListener = (resources: {
  readonly client?: { readonly id?: string | null } | null;
  readonly user: { readonly id: string } | null;
}) => void;

function fakeClerk() {
  const listeners = new Set<ClerkListener>();
  const clerk = {
    session: null,
    addListener: (listener: ClerkListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as Parameters<typeof cloudAccountService.attach>[0];
  const emit = (userId: string | null) => {
    for (const listener of listeners) {
      listener({ client: { id: "client_test" }, user: userId === null ? null : { id: userId } });
    }
  };
  return { clerk, emit };
}

afterEach(() => {
  deactivateCloudRelayAccount();
  resetClientAnalyticsStateForTest();
  vi.clearAllMocks();
});

describe("CloudAuthProvider relay account isolation", () => {
  it("clears relay and agent-awareness credentials before cleanup can fail", async () => {
    const tokenProvider = async () => "account-1-token";
    activateCloudRelayAccount("account-1", tokenProvider);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");

    deactivateCloudRelayAccount();
    const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(() => undefined);

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(vi.mocked(setAgentAwarenessRelayTokenProvider)).toHaveBeenLastCalledWith(null);
    await cleanup;
  });
});

describe("cloudAccountService", () => {
  it("activates the signed-in account once its drafts are restored", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };

    emit("account-1");
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
    expect(vi.mocked(restoreCloudComposerDrafts)).toHaveBeenCalledWith("account-1");
    // Clerk already had this account on its first emission, so this is not a fresh sign-in.
    expect(vi.mocked(requestConnectOnboarding)).not.toHaveBeenCalled();
  });

  it("retries an activation whose draft restore failed on the next emission", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
    vi.mocked(restoreCloudComposerDrafts).mockRejectedValueOnce(new Error("Storage busy."));

    emit("account-1");
    await vi.waitFor(() => expect(cloudAccountService.getState()._tag).toBe("Failed"));
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    emit("account-1");
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
  });

  effectIt.effect(
    "enqueues onboarding.signed_in on a sign-in transition without leaking account ids",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { clerk, emit } = fakeClerk();
          const detach = cloudAccountService.attach(clerk);
          yield* Effect.addFinalizer(() => Effect.sync(detach));

          emit(null);
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(cloudAccountService.getState()._tag).toBe("SignedOut")),
          );
          emit("secret-clerk-user-42");
          yield* Effect.promise(() =>
            vi.waitFor(() =>
              expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe(
                "secret-clerk-user-42",
              ),
            ),
          );

          const recorded: Array<ClientAnalyticsEventInput> = [];
          const client = {
            [WS_METHODS.serverRecordClientAnalytics]: (event: ClientAnalyticsEventInput) =>
              Effect.sync(() => {
                recorded.push(event);
                return { recorded: true };
              }),
          };
          const fiber = yield* runConnectedClientAnalytics({
            prepared: {
              environmentId: EnvironmentId.make("env:mobile-test"),
              socketUrl: "wss://relay.example/ws?connectionMethod=relay",
              target: {
                _tag: "RelayConnectionTarget",
                environmentId: EnvironmentId.make("env:mobile-test"),
                label: "Devbox",
              } as never,
            },
            client: client as never,
          }).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber);

          expect(recorded).toEqual([
            {
              event: "client.session.started",
              connectionMethod: "relay",
              environmentKind: "relay",
            },
            {
              event: "onboarding.signed_in",
              isAccountSwitch: false,
            },
          ]);
          expect(JSON.stringify(recorded)).not.toContain("secret-clerk-user-42");
        }),
      ),
  );
});
