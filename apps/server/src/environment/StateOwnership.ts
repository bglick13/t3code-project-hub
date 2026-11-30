import { EnvironmentId } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "./ServerEnvironment.ts";

export const ADOPT_COPIED_STATE_ENV = "T3CODE_ADOPT_COPIED_STATE";

const adoptCopiedState = Config.Boolean(ADOPT_COPIED_STATE_ENV).pipe(Config.withDefault(false));

/**
 * Whether this server's database was written by another server, found by the environment ID the
 * database records against this server's own. A copy shares the original's worktrees and provider
 * sessions, so it must not start agent work by itself.
 */
export class StateOwnership extends Context.Service<
  StateOwnership,
  {
    /** The environment that owns the copied state, or null when this server owns it. */
    readonly copiedFrom: EnvironmentId | null;
  }
>()("t3/environment/StateOwnership") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const adopt = yield* adoptCopiedState;
  // Created here, not in Migrations.ts: upstream T3 Code shares this database and its migrations.
  yield* sql`
    CREATE TABLE IF NOT EXISTS server_state_owner (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      environment_id TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    )
  `;
  const [owner] = yield* sql<{ readonly environment_id: string }>`
    SELECT environment_id FROM server_state_owner WHERE id = 1
  `;
  if (owner !== undefined && owner.environment_id !== environmentId && !adopt) {
    yield* Effect.logWarning(
      `This server's database was copied from environment ${owner.environment_id}. Its in-flight sessions are marked interrupted and not resumed, and Project Hubs, scheduled tasks, workflows and pull request watches stay off. Start once with ${ADOPT_COPIED_STATE_ENV}=1 to make this server the owner, only if the original server will never run on this state again.`,
      { environmentId, copiedFrom: owner.environment_id },
    );
    return StateOwnership.of({ copiedFrom: EnvironmentId.make(owner.environment_id) });
  }
  if (owner?.environment_id !== environmentId) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO server_state_owner (id, environment_id, recorded_at)
      VALUES (1, ${environmentId}, ${now})
      ON CONFLICT (id) DO UPDATE SET
        environment_id = excluded.environment_id,
        recorded_at = excluded.recorded_at
    `;
    if (owner !== undefined) {
      yield* Effect.logWarning(
        `Adopted a database copied from environment ${owner.environment_id}.`,
        {
          environmentId,
        },
      );
    }
  }
  return StateOwnership.of({ copiedFrom: null });
}).pipe(Effect.withSpan("StateOwnership.make"));

export const layer = Layer.effect(StateOwnership, make);

export const layerOwned = Layer.succeed(StateOwnership, StateOwnership.of({ copiedFrom: null }));
