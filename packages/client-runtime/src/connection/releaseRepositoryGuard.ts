import { cliReleaseRepositoryOf, foreignCliReleaseRepository } from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import type { RpcSession } from "../rpc/session.ts";

export class ForeignReleaseRepositoryError extends Schema.TaggedError<ForeignReleaseRepositoryError>()(
  "ForeignReleaseRepositoryError",
  {
    environmentId: Schema.String,
    serverRepository: Schema.String,
    targetVersion: Schema.String,
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
  },
) {}

/**
 * Every server update passes here right before its request, with the host's freshest report.
 * A version from one release repository is not published in another, so a host that installs
 * from a different one is refused rather than sent a version it cannot download.
 * `releaseRepository` is where the version came from; undefined means upstream.
 */
export const guardReleaseRepository = (input: {
  readonly environmentId: string;
  readonly serverRepository: string | undefined;
  readonly releaseRepository: string | undefined;
  readonly targetVersion: string;
}) => {
  const serverRepository = foreignCliReleaseRepository(
    input.serverRepository,
    input.releaseRepository,
  );
  return serverRepository === null
    ? Effect.void
    : Effect.fail(
        new ForeignReleaseRepositoryError({
          environmentId: input.environmentId,
          serverRepository,
          targetVersion: input.targetVersion,
          ...translatableMessage(
            msg("This server installs releases from {repository}; {version} comes from {source}.", {
              repository: serverRepository,
              version: input.targetVersion,
              source: cliReleaseRepositoryOf(input.releaseRepository),
            }),
          ),
        }),
      );
};

/**
 * The check for a request about to ride `session`: the repository comes from that session's own
 * config, so the host checked is the host the request reaches. A session that never delivered its
 * config fails here, so the request is not sent unchecked.
 */
export const guardSessionReleaseRepository = (
  session: Pick<RpcSession, "initialConfig">,
  input: {
    readonly environmentId: string;
    readonly releaseRepository: string | undefined;
    readonly targetVersion: string;
  },
) =>
  session.initialConfig.pipe(
    Effect.flatMap((config) =>
      guardReleaseRepository({
        ...input,
        serverRepository: config.environment.releaseRepository,
      }),
    ),
  );
