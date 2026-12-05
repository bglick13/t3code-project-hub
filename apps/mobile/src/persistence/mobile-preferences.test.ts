import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => {}),
  deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock("expo-sqlite", () => ({
  openDatabaseAsync: vi.fn(),
}));

import * as MobileDatabase from "./mobile-database";
import * as MobilePreferences from "./mobile-preferences";
import * as MobileSecureStorage from "./mobile-secure-storage";

function makeTestLayer(initialJson: string | null) {
  let stored = initialJson ? { payload: initialJson, updatedAt: 100 } : null;
  const secure = new Map<string, string>();

  const databaseLayer = Layer.succeed(
    MobileDatabase.MobileDatabase,
    MobileDatabase.MobileDatabase.of({
      loadPreferencesJson: Effect.sync(() => (stored ? Option.some(stored) : Option.none())),
      savePreferencesJson: (payload: string, updatedAt: number) =>
        Effect.sync(() => {
          stored = { payload, updatedAt };
        }),
    } as unknown as (typeof MobileDatabase.MobileDatabase)["Service"]),
  );

  const secureLayer = Layer.succeed(
    MobileSecureStorage.MobileSecureStorage,
    MobileSecureStorage.MobileSecureStorage.of({
      getItem: (key) => Effect.sync(() => secure.get(key) ?? null),
      setItem: (key, value) =>
        Effect.sync(() => {
          secure.set(key, value);
        }),
      removeItem: (key) =>
        Effect.sync(() => {
          secure.delete(key);
        }),
    }),
  );

  return MobilePreferences.layer.pipe(Layer.provide(Layer.mergeAll(databaseLayer, secureLayer)));
}

describe("MobilePreferencesStore projectHubSplitOrder", () => {
  it.effect("persists valid projectHubSplitOrder values and drops invalid ones", () =>
    Effect.gen(function* () {
      const store = yield* MobilePreferences.MobilePreferencesStore;
      expect((yield* store.load).projectHubSplitOrder).toBeUndefined();

      const updated = yield* store.savePatch({ projectHubSplitOrder: "hub-left" });
      expect(updated.projectHubSplitOrder).toBe("hub-left");
      expect((yield* store.load).projectHubSplitOrder).toBe("hub-left");

      const flippedBack = yield* store.savePatch({ projectHubSplitOrder: "coordinator-left" });
      expect(flippedBack.projectHubSplitOrder).toBe("coordinator-left");

      const collapsed = yield* store.savePatch({ sidebarHubsExpanded: false });
      expect(collapsed.sidebarHubsExpanded).toBe(false);
      expect((yield* store.load).sidebarHubsExpanded).toBe(false);
    }).pipe(
      Effect.provide(makeTestLayer(JSON.stringify({ projectHubSplitOrder: "invalid-side" }))),
    ),
  );
});
