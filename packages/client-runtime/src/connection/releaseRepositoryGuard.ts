import { foreignCliReleaseRepository } from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { MarkedText, translatableMessage } from "../errors/translatable.ts";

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
            msg(
              "This server installs releases from {repository}, which does not publish {version}.",
              { repository: serverRepository, version: input.targetVersion },
            ),
          ),
        }),
      );
};
