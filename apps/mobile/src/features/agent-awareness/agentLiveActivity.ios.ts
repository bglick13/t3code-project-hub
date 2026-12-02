import { requireOptionalNativeModule } from "expo";
import { createLiveActivity } from "expo-widgets";

import type { MessageResolver } from "../../i18n/messages";
import AgentActivity, {
  AgentActivityLayout,
  defaultAgentActivityWidgetIdentity,
  type AgentActivityProps,
} from "../../widgets/AgentActivity";
import { agentActivityText } from "../../widgets/agentActivityWidgetTimeline";
import { bindWidgetLayoutDefaultIdentity } from "../../widgets/widgetAppIdentity";

const REMOTE_LIVE_ACTIVITY_MAX_COUNT = 20;
let activeFactory = AgentActivity;

export function syncAgentLiveActivityLocale(resolve: MessageResolver, locale?: string): void {
  if (!requireOptionalNativeModule("ExpoWidgets")) return;
  const defaultText = agentActivityText(REMOTE_LIVE_ACTIVITY_MAX_COUNT, resolve, undefined, locale);
  activeFactory = createLiveActivity<AgentActivityProps>(
    "AgentActivity",
    bindWidgetLayoutDefaultIdentity(
      AgentActivityLayout,
      defaultAgentActivityWidgetIdentity,
      defaultText,
    ),
  );
}

export function dismissEndedAgentLiveActivities() {
  activeFactory.dismissEnded();
}

export function getAgentLiveActivities() {
  return activeFactory.getInstances();
}

export function startAgentLiveActivity(props: AgentActivityProps, staleDate?: Date) {
  return activeFactory.start(props, undefined, staleDate);
}
