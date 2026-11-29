import type { ProjectHubCatchUpBrief } from "@t3tools/contracts";

export interface ProjectHubCatchUpState {
  readonly brief: ProjectHubCatchUpBrief | null;
  readonly autoFocusedGeneratedAt: string | null;
}

export type ProjectHubVisitAckOutcome =
  | { readonly ok: true; readonly brief: ProjectHubCatchUpBrief | null }
  | { readonly ok: false };

const EMPTY_STATE: ProjectHubCatchUpState = {
  brief: null,
  autoFocusedGeneratedAt: null,
};

interface CatchUpEntry {
  state: ProjectHubCatchUpState;
  inFlight: Promise<ProjectHubVisitAckOutcome> | null;
  listeners: Set<() => void>;
}

const entries = new Map<string, CatchUpEntry>();

function getOrCreateEntry(visitKey: string): CatchUpEntry {
  let entry = entries.get(visitKey);
  if (entry === undefined) {
    entry = {
      state: EMPTY_STATE,
      inFlight: null,
      listeners: new Set(),
    };
    entries.set(visitKey, entry);
  }
  return entry;
}

function notify(entry: CatchUpEntry): void {
  for (const listener of entry.listeners) {
    listener();
  }
}

function cleanupIfIdle(visitKey: string, entry: CatchUpEntry): void {
  if (
    entry.listeners.size === 0 &&
    entry.inFlight === null &&
    entry.state.brief === null &&
    entry.state.autoFocusedGeneratedAt === null
  ) {
    entries.delete(visitKey);
  }
}

export function getProjectHubCatchUpState(visitKey: string): ProjectHubCatchUpState {
  return entries.get(visitKey)?.state ?? EMPTY_STATE;
}

export function subscribeProjectHubCatchUp(visitKey: string, listener: () => void): () => void {
  const entry = getOrCreateEntry(visitKey);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    cleanupIfIdle(visitKey, entry);
  };
}

export function acknowledgeProjectHubVisit(
  visitKey: string,
  runAcknowledge: () => Promise<ProjectHubVisitAckOutcome>,
): Promise<ProjectHubVisitAckOutcome> {
  const entry = getOrCreateEntry(visitKey);
  if (entry.inFlight !== null) {
    return entry.inFlight;
  }

  let started: Promise<ProjectHubVisitAckOutcome>;
  try {
    started = Promise.resolve(runAcknowledge());
  } catch {
    started = Promise.resolve({ ok: false });
  }

  const promise = started
    .catch((): ProjectHubVisitAckOutcome => ({ ok: false }))
    .then((outcome) => {
      if (entry.inFlight === promise) {
        entry.inFlight = null;
      }
      if (outcome.ok) {
        if (outcome.brief !== null) {
          const sameBrief =
            entry.state.brief !== null &&
            entry.state.brief.generatedAt === outcome.brief.generatedAt;
          const nextAutoFocused =
            entry.state.autoFocusedGeneratedAt === outcome.brief.generatedAt
              ? entry.state.autoFocusedGeneratedAt
              : null;
          if (!sameBrief || entry.state.autoFocusedGeneratedAt !== nextAutoFocused) {
            entry.state = {
              brief: outcome.brief,
              autoFocusedGeneratedAt: nextAutoFocused,
            };
            notify(entry);
          }
        } else if (entry.state.brief !== null || entry.state.autoFocusedGeneratedAt !== null) {
          entry.state = EMPTY_STATE;
          notify(entry);
        }
      }
      cleanupIfIdle(visitKey, entry);
      return outcome;
    });

  entry.inFlight = promise;
  return promise;
}

export function markProjectHubCatchUpBriefAutoFocused(visitKey: string, generatedAt: string): void {
  const entry = entries.get(visitKey);
  if (entry === undefined || entry.state.autoFocusedGeneratedAt === generatedAt) {
    return;
  }
  entry.state = {
    ...entry.state,
    autoFocusedGeneratedAt: generatedAt,
  };
  notify(entry);
}

export function dismissProjectHubCatchUpBrief(visitKey: string): void {
  const entry = entries.get(visitKey);
  if (entry === undefined) {
    return;
  }
  const hadState = entry.state.brief !== null || entry.state.autoFocusedGeneratedAt !== null;
  entry.state = EMPTY_STATE;
  if (hadState) {
    notify(entry);
  }
  cleanupIfIdle(visitKey, entry);
}

export function resetProjectHubCatchUpStoreForTests(): void {
  entries.clear();
}
