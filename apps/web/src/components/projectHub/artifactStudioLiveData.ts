import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentPresentations } from "~/state/presentation";

/**
 * Whether Artifact Studio frames on this environment may receive live project data (Settings >
 * Labs). Unknown config counts as off; the server also refuses Studio dataset reads while off.
 */
export const artifactLiveDataEnabledAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.settings
        .artifactLiveDataEnabled === true,
  ).pipe(Atom.withLabel(`artifact-studio:live-data:${environmentId}`)),
);
