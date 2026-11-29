import type {
  EnvironmentId,
  ProjectHubSummary,
  ProjectId,
  ProjectOutboxLevel,
  ProjectOutboxUrgentAlert,
  ServerConfig,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { filterProjectHubSupportedEnvironmentIds } from "../../components/projectHub/projectHubCapabilities";
import { m, type MessageResolver } from "../../i18n/messages";
import { encodeProjectHubDeepLink } from "../agent-awareness/notificationPayload";

const HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const HASH_PRIME = 0x100000001b3n;
const HASH_MASK = 0xffffffffffffffffn;

export type MobileProjectHubOutboxAlert = ProjectOutboxUrgentAlert & {
  readonly level?: ProjectOutboxLevel | undefined;
};

export interface MobileProjectHubUrgentDelivery {
  readonly identifier: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly alert: MobileProjectHubOutboxAlert;
}

export interface MobileProjectHubGateObservation {
  readonly toNotify: ReadonlyArray<MobileProjectHubUrgentDelivery>;
  readonly toDismissIdentifiers: ReadonlyArray<string>;
}

export interface MobileProjectHubWatermark {
  readonly deliveredAtMs: number;
  readonly seq: number | null;
  readonly id: string;
}

export interface ExpoNotificationsModuleLike {
  readonly getPermissionsAsync?: () => Promise<{
    readonly granted: boolean;
    readonly ios?: { readonly status?: number } | undefined;
  }>;
  readonly scheduleNotificationAsync?: (request: {
    readonly identifier: string;
    readonly content: {
      readonly title: string;
      readonly body: string;
      readonly data: Record<string, unknown>;
      readonly sound: string;
    };
    readonly trigger: { readonly channelId: string } | null;
  }) => Promise<string>;
  readonly cancelScheduledNotificationAsync?: (identifier: string) => Promise<void>;
  readonly dismissNotificationAsync?: (identifier: string) => Promise<void>;
  readonly IosAuthorizationStatus?: { readonly PROVISIONAL?: number } | undefined;
}

export function createExpoLocalNotificationAdapter(deps: {
  readonly notifications: ExpoNotificationsModuleLike;
  readonly platformOs: string;
}): ProjectHubLocalNotificationAdapter {
  const { notifications, platformOs } = deps;

  return {
    isSupportedPlatform: () =>
      (platformOs === "ios" || platformOs === "android") &&
      typeof notifications.getPermissionsAsync === "function" &&
      typeof notifications.scheduleNotificationAsync === "function",
    hasPermission: async () => {
      if (typeof notifications.getPermissionsAsync !== "function") return false;
      try {
        const status = await notifications.getPermissionsAsync();
        if (status.granted) return true;
        const provisional = notifications.IosAuthorizationStatus?.PROVISIONAL;
        return provisional !== undefined && status.ios?.status === provisional;
      } catch {
        return false;
      }
    },
    schedule: async ({ identifier, title, body, data }) => {
      if (typeof notifications.scheduleNotificationAsync !== "function") return;
      try {
        await notifications.scheduleNotificationAsync({
          identifier,
          content: {
            title,
            body,
            data,
            sound: "default",
          },
          trigger: platformOs === "android" ? { channelId: "agent-alerts" } : null,
        });
      } catch {
        // Native notification module may be unavailable in Expo Go or headless test runtimes.
      }
    },
    dismiss: async (identifier) => {
      const cleanupTasks: Array<Promise<void>> = [];
      if (typeof notifications.cancelScheduledNotificationAsync === "function") {
        cleanupTasks.push(
          Promise.resolve()
            .then(() => notifications.cancelScheduledNotificationAsync!(identifier))
            .catch(() => {
              // Ignore platform cancellation errors for already-fired or missing scheduled requests.
            }),
        );
      }
      if (typeof notifications.dismissNotificationAsync === "function") {
        cleanupTasks.push(
          Promise.resolve()
            .then(() => notifications.dismissNotificationAsync!(identifier))
            .catch(() => {
              // Ignore platform dismissal errors for already-cleared delivered notifications.
            }),
        );
      }
      await Promise.all(cleanupTasks);
    },
  };
}

export interface ProjectHubLocalNotificationAdapter {
  readonly isSupportedPlatform: () => boolean;
  readonly hasPermission: () => Promise<boolean>;
  readonly schedule: (input: {
    readonly identifier: string;
    readonly title: string;
    readonly body: string;
    readonly data: Record<string, unknown>;
  }) => Promise<void>;
  readonly dismiss: (identifier: string) => Promise<void>;
}

export interface ProjectHubNotificationCoordinatorSource {
  readonly getConnectedEnvironmentIds: () => ReadonlyArray<EnvironmentId>;
  readonly getServerConfigs: () => ReadonlyMap<EnvironmentId, ServerConfig>;
  readonly subscribeTopology: (onChange: () => void) => () => void;
  readonly subscribeSummaries: (
    environmentId: EnvironmentId,
    onSummaries: (summaries: ReadonlyArray<ProjectHubSummary>) => void,
  ) => () => void;
  readonly resolveProjectTitle: (environmentId: EnvironmentId, projectId: ProjectId) => string;
  readonly adapter: ProjectHubLocalNotificationAdapter;
  readonly resolveMessage?: MessageResolver;
}

interface EnvironmentAlertTrackingState {
  watermark: MobileProjectHubWatermark | null;
  activeIdentifiersByAlertKey: Map<string, string>;
}

function summaryAlerts(summary: ProjectHubSummary): ReadonlyArray<MobileProjectHubOutboxAlert> {
  return [
    ...(summary.unreadUrgentOutbox as ReadonlyArray<MobileProjectHubOutboxAlert>),
    ...(summary.unreadAttentionOutbox ?? []).map((alert) => ({
      ...alert,
      level: "attention" as const,
    })),
  ];
}

function isNotifiableLevel(level: ProjectOutboxLevel | undefined): boolean {
  return level === undefined || level === "urgent" || level === "attention";
}

function parseAlertTimestampMs(alert: ProjectOutboxUrgentAlert): number {
  if (alert.deliveredAt !== null) {
    const deliveredMs = Date.parse(alert.deliveredAt);
    if (Number.isFinite(deliveredMs)) return deliveredMs;
  }
  const createdMs = Date.parse(alert.createdAt);
  return Number.isFinite(createdMs) ? createdMs : 0;
}

function alertWatermark(alert: ProjectOutboxUrgentAlert): MobileProjectHubWatermark {
  return {
    deliveredAtMs: parseAlertTimestampMs(alert),
    seq: typeof alert.seq === "number" && Number.isFinite(alert.seq) ? alert.seq : null,
    id: alert.id,
  };
}

function compareWatermarks(a: MobileProjectHubWatermark, b: MobileProjectHubWatermark): number {
  if (a.deliveredAtMs !== b.deliveredAtMs) {
    return a.deliveredAtMs - b.deliveredAtMs;
  }
  if (a.seq !== null && b.seq !== null && a.seq !== b.seq) {
    return a.seq - b.seq;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function projectHubAlertKey(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  alertId: string,
): string {
  return `${environmentId}:${projectId}:${alertId}`;
}

export function projectHubNotificationIdentifier(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  alertId: string,
): string {
  const key = `project-hub-outbox:${environmentId}:${projectId}:${alertId}`;
  let hash = HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * HASH_PRIME) & HASH_MASK;
  }
  return `project-hub-outbox-${hash.toString(16).padStart(16, "0")}`;
}

export function buildProjectHubUrgentNotificationContent(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly alert: MobileProjectHubOutboxAlert;
  readonly resolveMessage?: MessageResolver;
}) {
  const resolve = input.resolveMessage ?? m;
  const trimmedProjectTitle = input.projectTitle.trim();
  const title =
    trimmedProjectTitle.length > 0
      ? `${trimmedProjectTitle}: ${input.alert.title}`
      : input.alert.title;
  const trimmedBody = input.alert.body.trim();
  const body =
    trimmedBody.length > 0
      ? trimmedBody
      : input.alert.level === "attention"
        ? resolve(msg("Attention", { $context: "outbox severity" }))
        : resolve(msg("Urgent project alert"));
  const deepLink = encodeProjectHubDeepLink({
    environmentId: String(input.environmentId),
    projectId: String(input.projectId),
    tab: "overview",
  });
  return {
    identifier: projectHubNotificationIdentifier(
      input.environmentId,
      input.projectId,
      input.alert.id,
    ),
    title,
    body,
    data: {
      kind: "project-hub-outbox" as const,
      environmentId: String(input.environmentId),
      projectId: String(input.projectId),
      alertId: input.alert.id,
      tab: "overview" as const,
      ...(deepLink ? { deepLink } : {}),
    },
  };
}

export function resolveSupportedConnectedProjectHubEnvironments(
  connectedIds: ReadonlyArray<EnvironmentId>,
  serverConfigs: ReadonlyMap<EnvironmentId, ServerConfig>,
): ReadonlyArray<EnvironmentId> {
  if (connectedIds.length === 0) return [];
  const connectedSet = new Set(connectedIds);
  return filterProjectHubSupportedEnvironmentIds(serverConfigs).filter((id) =>
    connectedSet.has(id),
  );
}

/**
 * Mirrors web's `ProjectHubNotificationCoordinator` monotonic watermark gate with per-alert ID
 * deduplication plus active-notification tracking so acknowledged or disconnected alerts dismiss.
 */
export function createMobileProjectHubNotificationGate() {
  const stateByEnvironment = new Map<EnvironmentId, EnvironmentAlertTrackingState>();
  const deliveredAlertKeys = new Set<string>();

  return {
    observe(
      environmentId: EnvironmentId,
      summaries: ReadonlyArray<ProjectHubSummary>,
    ): MobileProjectHubGateObservation {
      const existing = stateByEnvironment.get(environmentId);
      const isInitial = existing === undefined;
      const prevWatermark = existing?.watermark ?? null;
      const prevActive = existing?.activeIdentifiersByAlertKey ?? new Map<string, string>();

      let nextWatermark = prevWatermark;
      const nextActive = new Map<string, string>();
      const toNotify: Array<MobileProjectHubUrgentDelivery> = [];

      for (const summary of summaries) {
        if (!summary.enabled) continue;
        for (const alert of summaryAlerts(summary)) {
          if (!isNotifiableLevel(alert.level)) continue;
          const alertKey = projectHubAlertKey(environmentId, summary.projectId, alert.id);
          const identifier = projectHubNotificationIdentifier(
            environmentId,
            summary.projectId,
            alert.id,
          );
          const cursor = alertWatermark(alert);
          nextActive.set(alertKey, identifier);

          if (!isInitial && !deliveredAlertKeys.has(alertKey)) {
            const isNew = prevWatermark === null || compareWatermarks(cursor, prevWatermark) > 0;
            if (isNew) {
              deliveredAlertKeys.add(alertKey);
              toNotify.push({
                identifier,
                environmentId,
                projectId: summary.projectId,
                alert,
              });
            }
          }

          if (nextWatermark === null || compareWatermarks(cursor, nextWatermark) > 0) {
            nextWatermark = cursor;
          }
        }
      }

      const toDismissIdentifiers: Array<string> = [];
      for (const [alertKey, identifier] of prevActive) {
        if (!nextActive.has(alertKey)) {
          toDismissIdentifiers.push(identifier);
        }
      }

      stateByEnvironment.set(environmentId, {
        watermark: nextWatermark,
        activeIdentifiersByAlertKey: nextActive,
      });

      return { toNotify, toDismissIdentifiers };
    },

    isAlertActive(environmentId: EnvironmentId, alertKey: string): boolean {
      return (
        stateByEnvironment.get(environmentId)?.activeIdentifiersByAlertKey.has(alertKey) ?? false
      );
    },

    disconnectEnvironment(environmentId: EnvironmentId): ReadonlyArray<string> {
      const existing = stateByEnvironment.get(environmentId);
      if (!existing) return [];
      const identifiers = [...existing.activeIdentifiersByAlertKey.values()];
      stateByEnvironment.delete(environmentId);
      return identifiers;
    },

    clear(): ReadonlyArray<string> {
      const identifiers: Array<string> = [];
      for (const entry of stateByEnvironment.values()) {
        identifiers.push(...entry.activeIdentifiersByAlertKey.values());
      }
      stateByEnvironment.clear();
      deliveredAlertKeys.clear();
      return identifiers;
    },
  };
}

interface WatchedEnvironmentEntry {
  readonly generation: number;
  unsubscribe: () => void;
}

/**
 * Pure, testable coordinator loop driving local notifications for capability-gated Project Hub
 * environments; `projectHubNotifications.ts` supplies the Expo + AtomRegistry bindings.
 */
export function startProjectHubNotificationCoordinator(
  source: ProjectHubNotificationCoordinatorSource,
): () => void {
  if (!source.adapter.isSupportedPlatform()) {
    return () => {};
  }

  const gate = createMobileProjectHubNotificationGate();
  const watched = new Map<EnvironmentId, WatchedEnvironmentEntry>();
  let nextSubscriptionGeneration = 0;
  let disposed = false;

  const dismissIdentifiers = (identifiers: ReadonlyArray<string>): void => {
    for (const identifier of identifiers) {
      void source.adapter.dismiss(identifier).catch(() => {});
    }
  };

  const isDeliveryStillValid = (
    environmentId: EnvironmentId,
    subscriptionGeneration: number,
    alertKey: string,
  ): boolean => {
    if (disposed) return false;
    const entry = watched.get(environmentId);
    if (!entry || entry.generation !== subscriptionGeneration) return false;
    return gate.isAlertActive(environmentId, alertKey);
  };

  const deliverUrgentAlert = async (
    delivery: MobileProjectHubUrgentDelivery,
    subscriptionGeneration: number,
  ): Promise<void> => {
    const alertKey = projectHubAlertKey(
      delivery.environmentId,
      delivery.projectId,
      delivery.alert.id,
    );
    if (!isDeliveryStillValid(delivery.environmentId, subscriptionGeneration, alertKey)) return;

    let permitted = false;
    try {
      permitted = await source.adapter.hasPermission();
    } catch {
      return;
    }
    if (
      !permitted ||
      !isDeliveryStillValid(delivery.environmentId, subscriptionGeneration, alertKey)
    ) {
      return;
    }

    const content = buildProjectHubUrgentNotificationContent({
      environmentId: delivery.environmentId,
      projectId: delivery.projectId,
      projectTitle: source.resolveProjectTitle(delivery.environmentId, delivery.projectId),
      alert: delivery.alert,
      ...(source.resolveMessage ? { resolveMessage: source.resolveMessage } : {}),
    });

    let scheduled = false;
    try {
      await source.adapter.schedule({
        identifier: content.identifier,
        title: content.title,
        body: content.body,
        data: content.data,
      });
      scheduled = true;
    } catch {
      // Gracefully ignore scheduling failures in unsupported or restricted runtimes.
    }

    if (
      scheduled &&
      !isDeliveryStillValid(delivery.environmentId, subscriptionGeneration, alertKey)
    ) {
      void source.adapter.dismiss(content.identifier).catch(() => {});
    }
  };

  const syncEnvironments = (): void => {
    if (disposed) return;
    const eligibleIds = resolveSupportedConnectedProjectHubEnvironments(
      source.getConnectedEnvironmentIds(),
      source.getServerConfigs(),
    );
    const eligibleSet = new Set(eligibleIds);

    for (const [environmentId, entry] of watched) {
      if (eligibleSet.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
      dismissIdentifiers(gate.disconnectEnvironment(environmentId));
    }

    for (const environmentId of eligibleIds) {
      if (watched.has(environmentId)) continue;
      const subscriptionGeneration = ++nextSubscriptionGeneration;
      const entry: WatchedEnvironmentEntry = {
        generation: subscriptionGeneration,
        unsubscribe: () => {},
      };
      watched.set(environmentId, entry);
      entry.unsubscribe = source.subscribeSummaries(environmentId, (summaries) => {
        if (disposed) return;
        const current = watched.get(environmentId);
        if (!current || current.generation !== subscriptionGeneration) return;
        const observation = gate.observe(environmentId, summaries);
        dismissIdentifiers(observation.toDismissIdentifiers);
        for (const delivery of observation.toNotify) {
          void deliverUrgentAlert(delivery, subscriptionGeneration);
        }
      });
    }
  };

  const unsubscribeTopology = source.subscribeTopology(syncEnvironments);
  syncEnvironments();

  return () => {
    disposed = true;
    unsubscribeTopology();
    for (const entry of watched.values()) entry.unsubscribe();
    watched.clear();
    dismissIdentifiers(gate.clear());
  };
}
