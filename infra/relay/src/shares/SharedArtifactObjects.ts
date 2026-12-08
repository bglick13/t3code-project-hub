import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { relayResourceNameForStage } from "../deploymentConfig.ts";

export class SharedArtifactObjectError extends Schema.TaggedError<SharedArtifactObjectError>()(
  "SharedArtifactObjectError",
  {
    operation: Schema.Literals(["put", "get", "delete", "list"]),
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Shared artifact object store ${this.operation} failed for '${this.key}'`;
  }
}

export class SharedArtifactObjects extends Context.Service<
  SharedArtifactObjects,
  {
    readonly put: (
      key: string,
      bytes: Uint8Array,
      options?: { readonly contentType?: string },
    ) => Effect.Effect<void, SharedArtifactObjectError>;
    readonly get: (key: string) => Effect.Effect<Uint8Array | null, SharedArtifactObjectError>;
    readonly delete: (
      keys: ReadonlyArray<string>,
    ) => Effect.Effect<void, SharedArtifactObjectError>;
    readonly deletePrefix: (prefix: string) => Effect.Effect<void, SharedArtifactObjectError>;
  }
>()("t3code-relay/shares/SharedArtifactObjects") {}

export const sharedArtifactsBucketName = (stage: string) =>
  relayResourceNameForStage("b3-shared-artifacts", stage);

export const SharedArtifactsBucket = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  return yield* Cloudflare.R2.Bucket("SharedArtifactsBucket", {
    name: sharedArtifactsBucketName(stage),
    // R2 refuses to delete a non-empty bucket on non-prod teardown.
    forceDestroy: stage !== "prod",
  });
});

export const layerCloudflareR2 = (
  bucket: Cloudflare.R2.ReadWriteBucketClient,
  runtimeContext: Alchemy.BaseRuntimeContext,
) =>
  Layer.succeed(SharedArtifactObjects, {
    put: Effect.fn("SharedArtifactObjects.put")(function* (key, bytes, options) {
      yield* bucket
        .put(key, bytes, {
          contentLength: bytes.byteLength,
          ...(options?.contentType ? { httpMetadata: { contentType: options.contentType } } : {}),
        })
        .pipe(
          Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
          Effect.mapError(
            (cause) => new SharedArtifactObjectError({ operation: "put", key, cause }),
          ),
          Effect.asVoid,
        );
    }),
    get: Effect.fn("SharedArtifactObjects.get")(
      function* (key) {
        const object = yield* bucket
          .get(key)
          .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
        if (object === null) return null;
        return yield* object
          .bytes()
          .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
      },
      (effect, key) =>
        Effect.mapError(
          effect,
          (cause) => new SharedArtifactObjectError({ operation: "get", key, cause }),
        ),
    ),
    delete: Effect.fn("SharedArtifactObjects.delete")(function* (keys) {
      if (keys.length === 0) return;
      yield* bucket.delete([...keys]).pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        Effect.mapError(
          (cause) =>
            new SharedArtifactObjectError({
              operation: "delete",
              key: keys[0] ?? "",
              cause,
            }),
        ),
      );
    }),
    deletePrefix: Effect.fn("SharedArtifactObjects.deletePrefix")(function* (prefix) {
      let cursor: string | undefined;
      for (;;) {
        const page = yield* bucket
          .list({
            prefix,
            ...(cursor ? { cursor } : {}),
          })
          .pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.mapError(
              (cause) => new SharedArtifactObjectError({ operation: "list", key: prefix, cause }),
            ),
          );
        const keys = page.objects.map((object) => object.key);
        if (keys.length > 0) {
          yield* bucket.delete(keys).pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.mapError(
              (cause) =>
                new SharedArtifactObjectError({
                  operation: "delete",
                  key: keys[0] ?? prefix,
                  cause,
                }),
            ),
          );
        }
        if (!page.truncated) break;
        cursor = page.cursor;
      }
    }),
  });

export const makeMemorySharedArtifactObjects = (
  initial?: ReadonlyMap<string, Uint8Array>,
): {
  readonly store: Map<string, Uint8Array>;
  readonly layer: Layer.Layer<SharedArtifactObjects>;
} => {
  const store = new Map<string, Uint8Array>(initial);
  const layer = Layer.succeed(SharedArtifactObjects, {
    put: Effect.fn("SharedArtifactObjects.memory.put")((key, bytes) =>
      Effect.sync(() => {
        store.set(key, new Uint8Array(bytes));
      }),
    ),
    get: Effect.fn("SharedArtifactObjects.memory.get")((key) =>
      Effect.sync(() => {
        const value = store.get(key);
        return value ? new Uint8Array(value) : null;
      }),
    ),
    delete: Effect.fn("SharedArtifactObjects.memory.delete")((keys) =>
      Effect.sync(() => {
        for (const key of keys) store.delete(key);
      }),
    ),
    deletePrefix: Effect.fn("SharedArtifactObjects.memory.deletePrefix")((prefix) =>
      Effect.sync(() => {
        for (const key of store.keys()) {
          if (key.startsWith(prefix)) store.delete(key);
        }
      }),
    ),
  });
  return { store, layer };
};
