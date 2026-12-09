import * as Notifications from "expo-notifications";

import { whenRootNavigationReady } from "../../lib/rootNavigation";
import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import { setAndroidThreadOnScreen } from "./androidNotifications";
import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";
import { routeAgentNotificationResponseOnce } from "./notificationPayload";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";
import {
  getAgentNotificationDeepLinkOnScreen,
  recordAgentNotificationPathname,
  type AgentNotificationRouteTarget,
} from "./notificationScreenState";

/** Called with the active foreground route on every root navigation state change. */
export function setAgentNotificationPathname(target: string | AgentNotificationRouteTarget): void {
  const threadOnScreen = recordAgentNotificationPathname(target);
  setAndroidThreadOnScreen(threadOnScreen);
}

/**
 * App-lifetime notification routing: foreground presentation suppresses the
 * thread or Project Hub pane already on screen, and taps (including the cold-start tap) open the
 * notification's deep link through `navigate`.
 */
export function installAgentNotificationNavigation(
  navigate: (href: string) => void,
  onResponse?: (response: Notifications.NotificationResponse) => void,
): () => void {
  let disposed = false;
  const handledResponseIds = new Set<string>();
  Notifications.setNotificationHandler({
    handleNotification: (notification) =>
      Promise.resolve(
        foregroundNotificationBehavior(notification, getAgentNotificationDeepLinkOnScreen()),
      ),
  });

  const handleResponse = (response: Notifications.NotificationResponse): void => {
    routeAgentNotificationResponseOnce({
      handledResponseIds,
      response,
      navigate,
      ...(onResponse ? { onResponse: () => onResponse(response) } : {}),
    });
  };
  const subscription = Notifications.addNotificationResponseReceivedListener(handleResponse);
  void consumeLastAgentNotificationResponse({
    getLastResponse: () => Notifications.getLastNotificationResponseAsync(),
    clearLastResponse: async () => {
      await Notifications.clearLastNotificationResponseAsync();
      if (disposed) return;
      // Wait for root navigation readiness so Android's ReactContext has an attached currentActivity.
      whenRootNavigationReady(() => {
        if (disposed) return;
        void consumeAndroidLaunchIntent("notification").catch((error: unknown) => {
          console.warn("[notifications] failed to consume launch notification intent", error);
        });
      });
    },
    handleResponse,
  });

  return () => {
    disposed = true;
    subscription.remove();
    Notifications.setNotificationHandler(null);
  };
}
