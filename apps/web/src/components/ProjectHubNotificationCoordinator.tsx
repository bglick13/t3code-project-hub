import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { CircleAlertIcon } from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { isWindowsPlatform } from "../lib/utils";
import { environmentSummaries } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "../threadNotifications";
import {
  createProjectHubUrgentNotificationGate,
  projectHubOutboxNotificationTag,
  type ProjectHubUrgentDelivery,
} from "./ProjectHubNotificationCoordinator.logic";
import { toastManager } from "./ui/toast";

/**
 * Watches Project Hub summaries across connected environments and surfaces newly delivered
 * `urgent` outbox messages via in-app toasts, notification sound, and native desktop/web
 * Notifications (deduped per message ID across reconnects).
 */
export function startProjectHubNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const gate = createProjectHubUrgentNotificationGate();
  const watched = new Map<EnvironmentId, () => void>();
  const openNotifications = new Map<string, Notification>();

  const resolveProjectTitle = (environmentId: EnvironmentId, projectId: ProjectId): string => {
    const shell = registry.get(environmentShell.stateValueAtom(environmentId));
    if (shell.status === "live" && Option.isSome(shell.snapshot)) {
      const project = shell.snapshot.value.projects.find((item) => item.id === projectId);
      if (project?.title) return project.title;
    }
    return projectId;
  };

  const isViewingProjectHub = (environmentId: EnvironmentId, projectId: ProjectId): boolean => {
    const match = router.state.matches.at(-1);
    if (match?.routeId !== "/_chat/project-hub/$environmentId/$projectId") return false;
    const params = (match.params ?? {}) as {
      environmentId?: EnvironmentId;
      projectId?: ProjectId;
    };
    return params.environmentId === environmentId && params.projectId === projectId;
  };

  const present = ({ environmentId, projectId, alert }: ProjectHubUrgentDelivery) => {
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const projectTitle = resolveProjectTitle(environmentId, projectId);
    const headline = `${projectTitle}: ${alert.title}`;
    const openHub = () => {
      void router.navigate({
        to: "/project-hub/$environmentId/$projectId",
        params: { environmentId, projectId },
      });
    };

    if (hasNotificationSound(mode)) {
      void playNotificationSound("input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }

    const looking = document.visibilityState === "visible" && document.hasFocus();
    if (inAppNotificationsEnabled && looking && !isViewingProjectHub(environmentId, projectId)) {
      const toastId = toastManager.add({
        type: "error",
        title: headline,
        description: alert.body || m(msg("Urgent project alert")),
        data: {
          hideCopyButton: true,
          leadingIcon: (
            <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
          ),
        },
        actionProps: {
          children: m(msg("Open Project Hub")),
          onClick: () => {
            toastManager.close(toastId);
            openHub();
          },
        },
      });
      return;
    }

    if (
      !hasDesktopNotifications(mode) ||
      looking ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    ) {
      return;
    }

    const tag = projectHubOutboxNotificationTag(environmentId, alert.id);
    try {
      openNotifications.get(tag)?.close();
      const notification = new Notification(headline, {
        body: alert.body || m(msg("Urgent project alert")),
        tag,
        silent: true,
        requireInteraction: isWindowsPlatform(navigator.platform),
      });
      openNotifications.set(tag, notification);
      notification.addEventListener("close", () => {
        if (openNotifications.get(tag) === notification) {
          openNotifications.delete(tag);
        }
      });
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        openHub();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): (() => void) => {
    const atom = serverEnvironment.projectHubSummariesLive({ environmentId, input: {} });
    return registry.subscribe(
      atom,
      (result) => {
        const snapshot = AsyncResult.getOrElse(result, () => null);
        if (snapshot === null) return;
        const newlyDelivered = gate.observe(environmentId, snapshot.summaries);
        for (const delivery of newlyDelivered) {
          present(delivery);
        }
      },
      { immediate: true },
    );
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    const environmentIds = enabled ? registry.get(environmentSummaries.environmentIdsAtom) : [];
    const activeIds = new Set(environmentIds);

    for (const [environmentId, unsubscribe] of watched) {
      if (activeIds.has(environmentId)) continue;
      unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) {
        watched.set(environmentId, watchEnvironment(environmentId));
      }
    }
  };

  const unsubscribeSettings = subscribeClientSettings(syncEnvironments);
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    syncEnvironments,
  );
  syncEnvironments();

  return () => {
    unsubscribeSettings();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of watched.values()) unsubscribe();
    watched.clear();
    for (const notification of openNotifications.values()) notification.close();
    openNotifications.clear();
    gate.clear();
  };
}
