import * as Notifications from "expo-notifications";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import {
  startProjectHubNotificationCoordinator,
  type ProjectHubLocalNotificationAdapter,
} from "./projectHubNotifications.logic";

function createExpoLocalNotificationAdapter(): ProjectHubLocalNotificationAdapter {
  return {
    isSupportedPlatform: () =>
      (Platform.OS === "ios" || Platform.OS === "android") &&
      typeof Notifications.getPermissionsAsync === "function" &&
      typeof Notifications.scheduleNotificationAsync === "function",
    hasPermission: async () => {
      try {
        const status = await Notifications.getPermissionsAsync();
        if (status.granted) return true;
        const provisional = Notifications.IosAuthorizationStatus?.PROVISIONAL;
        return provisional !== undefined && status.ios?.status === provisional;
      } catch {
        return false;
      }
    },
    schedule: async ({ identifier, title, body, data }) => {
      try {
        await Notifications.scheduleNotificationAsync({
          identifier,
          content: {
            title,
            body,
            data,
            sound: "default",
          },
          trigger: Platform.OS === "android" ? { channelId: "agent-alerts" } : null,
        });
      } catch {
        // Native notification module may be unavailable in Expo Go or headless test runtimes.
      }
    },
    dismiss: async (identifier) => {
      if (typeof Notifications.dismissNotificationAsync !== "function") return;
      try {
        await Notifications.dismissNotificationAsync(identifier);
      } catch {
        // Ignore platform dismissal errors for already-cleared notifications.
      }
    },
  };
}

/**
 * Watches connected environments advertising `capabilities.projectHub === true` and presents
 * local iOS/Android notifications for newly delivered urgent Project Hub outbox alerts,
 * dismissing them automatically on acknowledge or disconnect.
 */
export function installProjectHubNotifications(
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
  adapter: ProjectHubLocalNotificationAdapter = createExpoLocalNotificationAdapter(),
): () => void {
  return startProjectHubNotificationCoordinator({
    getConnectedEnvironmentIds: () => registry.get(connectedEnvironmentIdsAtom),
    getServerConfigs: () => registry.get(environmentServerConfigsAtom),
    subscribeTopology: (onChange) => {
      const unsubscribeConnected = registry.subscribe(connectedEnvironmentIdsAtom, onChange);
      const unsubscribeConfigs = registry.subscribe(environmentServerConfigsAtom, onChange);
      return () => {
        unsubscribeConnected();
        unsubscribeConfigs();
      };
    },
    subscribeSummaries: (environmentId, onSummaries) => {
      const atom = serverEnvironment.projectHubSummariesLive({ environmentId, input: {} });
      return registry.subscribe(
        atom,
        (result) => {
          const snapshot = AsyncResult.getOrElse(result, () => null);
          if (snapshot === null) return;
          onSummaries(snapshot.summaries);
        },
        { immediate: true },
      );
    },
    resolveProjectTitle: (environmentId, projectId) => {
      const project = registry.get(environmentProjects.projectAtom({ environmentId, projectId }));
      return project?.title ?? String(projectId);
    },
    adapter,
  });
}
