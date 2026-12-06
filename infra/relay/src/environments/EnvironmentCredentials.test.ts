import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "@effect/vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as RelayDb from "../db.ts";
import { relayEnvironmentCredentials, relayEnvironmentLinks } from "../persistence/schema.ts";
import * as EnvironmentCredentials from "./EnvironmentCredentials.ts";

describe("EnvironmentCredentials", () => {
  it.effect("does not retain credential tokens when lookup persistence fails", () => {
    const cause = new Error("database unavailable");
    const token = "t3env_sensitive-credential-token";
    const whereConditions: Array<unknown> = [];
    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          expect(table).toBe(relayEnvironmentCredentials);
          return {
            where: (condition: unknown) => ({
              limit: () => {
                whereConditions.push(condition);
                return Effect.fail(cause);
              },
            }),
          };
        },
      }),
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
      const error = yield* Effect.flip(credentials.authenticate(token));

      expect(error).toMatchObject({
        _tag: "EnvironmentCredentialAuthenticatePersistenceError",
        stage: "lookup-credential",
      });
      expect(error.cause).toBe(cause);
      expect(error).not.toHaveProperty("token");
      expect(whereConditions).toHaveLength(1);

      const query = new PgDialect().sqlToQuery(whereConditions[0] as never);
      expect(query.sql).toContain("exists");
      expect(query.sql).toContain('"relay_environment_links"."environment_id"');
      expect(query.sql).toContain('"relay_environment_links"."environment_public_key"');
      expect(query.sql).toContain('"relay_environment_links"."revoked_at" is null');
    }).pipe(
      Effect.provide(
        EnvironmentCredentials.layer.pipe(
          Layer.provide(NodeCryptoLayer.layer),
          Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb)),
        ),
      ),
    );
  });

  it.effect("creates opaque credentials and prunes older credentials for the same key", () => {
    const insertedValues: Array<{
      readonly credentialId: string;
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly credentialHash: string;
      readonly revokedAt: null;
      readonly createdAt: string;
      readonly updatedAt: string;
    }> = [];
    const staleCredentialDeletions: Array<unknown> = [];

    const fakeDb = {
      insert: (table: unknown) => {
        expect(table).toBe(relayEnvironmentCredentials);
        return {
          values: (values: (typeof insertedValues)[number]) => {
            insertedValues.push(values);
            return Effect.void;
          },
        };
      },
      delete: (table: unknown) => {
        expect(table).toBe(relayEnvironmentCredentials);
        return {
          where: (condition: unknown) => {
            staleCredentialDeletions.push(condition);
            return Effect.void;
          },
        };
      },
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
      const token = yield* credentials.create({
        environmentId: "env_test",
        environmentPublicKey: "environment-public-key",
      });
      const [, credentialId, secret] = token.split("_");

      expect(token).toMatch(/^t3env_[0-9a-f]{64}_[0-9a-f]{96}$/);
      expect(credentialId).toHaveLength(64);
      expect(secret).toHaveLength(96);
      expect(insertedValues).toHaveLength(1);
      expect(insertedValues[0]).toMatchObject({
        credentialId,
        environmentId: "env_test",
        environmentPublicKey: "environment-public-key",
        revokedAt: null,
      });
      expect(insertedValues[0]?.credentialHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(insertedValues[0]?.credentialHash).not.toContain(token);
      expect(insertedValues[0]?.createdAt).toBe(insertedValues[0]?.updatedAt);
      expect(staleCredentialDeletions).toHaveLength(1);

      const query = new PgDialect().sqlToQuery(staleCredentialDeletions[0] as never);
      expect(query.sql).toContain('"relay_environment_credentials"."environment_id" = $1');
      expect(query.sql).toContain('"relay_environment_credentials"."environment_public_key" = $2');
      expect(query.sql).toContain('"relay_environment_credentials"."credential_id" <> $3');
      expect(query.params).toEqual(["env_test", "environment-public-key", credentialId]);
    }).pipe(
      Effect.provide(
        EnvironmentCredentials.layer.pipe(
          Layer.provide(NodeCryptoLayer.layer),
          Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb)),
        ),
      ),
    );
  });

  it.effect("prunes active credentials when revoking an environment public key", () => {
    const whereConditions: Array<unknown> = [];
    const fakeDb = {
      delete: (table: unknown) => {
        expect(table).toBe(relayEnvironmentCredentials);
        return {
          where: (condition: unknown) => {
            whereConditions.push(condition);
            return {
              returning: () => Effect.succeed([{ credentialId: "credential-1", revokedAt: null }]),
            };
          },
        };
      },
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
      const revoked = yield* credentials.revokeForEnvironmentPublicKey({
        environmentId: "env_test",
        environmentPublicKey: "environment-public-key",
      });

      expect(revoked).toBe(true);
      expect(whereConditions).toHaveLength(1);

      const query = new PgDialect().sqlToQuery(whereConditions[0] as never);
      expect(query.sql).toContain('"relay_environment_credentials"."environment_id" = $1');
      expect(query.sql).toContain('"relay_environment_credentials"."environment_public_key" = $2');
      expect(query.sql).toContain("not exists");
      expect(query.sql).toContain('"relay_environment_links"."environment_id" = $3');
      expect(query.sql).toContain('"relay_environment_links"."environment_public_key" = $4');
      expect(query.sql).toContain('"relay_environment_links"."revoked_at" is null');
      expect(query.params).toEqual([
        "env_test",
        "environment-public-key",
        "env_test",
        "environment-public-key",
      ]);
    }).pipe(
      Effect.provide(
        EnvironmentCredentials.layer.pipe(
          Layer.provide(NodeCryptoLayer.layer),
          Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb)),
        ),
      ),
    );
  });

  it.effect(
    "keeps credential rows O(1) per environment across repeated relink and revoke churn",
    () =>
      Effect.gen(function* () {
        const pg = yield* Effect.acquireRelease(
          Effect.promise(() => PGlite.create()),
          (client) => Effect.promise(() => client.close()),
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const migrationsDir = yield* path.fromFileUrl(
          new URL("../../migrations/postgres/", import.meta.url),
        );
        for (const name of (yield* fs.readDirectory(migrationsDir)).toSorted()) {
          const migration = yield* fs.readFileString(`${migrationsDir}${name}/migration.sql`);
          yield* Effect.promise(() => pg.exec(migration));
        }

        const db = drizzle({ client: pg });
        const effectDb = {
          insert: (table: typeof relayEnvironmentCredentials) => ({
            values: (values: typeof relayEnvironmentCredentials.$inferInsert) =>
              Effect.promise(() => db.insert(table).values(values)),
          }),
          select: (fields: Record<string, unknown>) => ({
            from: (table: typeof relayEnvironmentCredentials) => ({
              where: (condition: SQL | undefined) => ({
                limit: (n: number) =>
                  Effect.promise(() =>
                    db
                      .select(fields as never)
                      .from(table)
                      .where(condition)
                      .limit(n),
                  ),
              }),
            }),
          }),
          delete: (table: typeof relayEnvironmentCredentials) => ({
            where: (condition: SQL | undefined) => {
              const base = db.delete(table).where(condition);
              return Object.assign(
                Effect.promise(() => base),
                {
                  returning: (fields: Record<string, unknown>) =>
                    Effect.promise(() => base.returning(fields as never)),
                },
              );
            },
          }),
        } as unknown as RelayDb.RelayDb["Service"];

        const timestamp = "2026-08-25T12:00:00.000Z";
        yield* Effect.promise(() =>
          db.insert(relayEnvironmentLinks).values({
            userId: "user-1",
            environmentId: "env-churn",
            environmentPublicKey: "pub-key-1",
            endpointHttpBaseUrl: "https://env-churn.b3tunnels.dev/",
            endpointWsBaseUrl: "wss://env-churn.b3tunnels.dev/ws",
            endpointProviderKind: "cloudflare_tunnel",
            createdAt: timestamp,
            updatedAt: timestamp,
          }),
        );

        const credentials = yield* Effect.service(
          EnvironmentCredentials.EnvironmentCredentials,
        ).pipe(
          Effect.provide(
            EnvironmentCredentials.layer.pipe(
              Layer.provide(NodeCryptoLayer.layer),
              Layer.provide(Layer.succeed(RelayDb.RelayDb, effectDb)),
            ),
          ),
        );

        let previousToken = "";
        let latestToken = "";
        for (let i = 0; i < 20; i++) {
          previousToken = latestToken;
          latestToken = yield* credentials.create({
            environmentId: "env-churn",
            environmentPublicKey: "pub-key-1",
          });
        }

        const storedAfterChurn = yield* Effect.promise(() =>
          db.select().from(relayEnvironmentCredentials),
        );
        expect(storedAfterChurn).toHaveLength(1);
        expect(Option.isNone(yield* credentials.authenticate(previousToken))).toBe(true);
        expect(Option.isSome(yield* credentials.authenticate(latestToken))).toBe(true);

        // Once no active link remains, revoking deletes all credential rows for the environment key.
        yield* Effect.promise(() => db.delete(relayEnvironmentLinks));
        expect(
          yield* credentials.revokeForEnvironmentPublicKey({
            environmentId: "env-churn",
            environmentPublicKey: "pub-key-1",
          }),
        ).toBe(true);
        expect(
          yield* Effect.promise(() => db.select().from(relayEnvironmentCredentials)),
        ).toHaveLength(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
