import type { LiveActivity } from "expo-widgets";
import type { MessageResolver } from "../../i18n/messages";
import type { AgentActivityProps } from "../../widgets/AgentActivity";

export function syncAgentLiveActivityLocale(_resolve: MessageResolver, _locale?: string): void {}

export function dismissEndedAgentLiveActivities(): void {}

export function getAgentLiveActivities(): Array<LiveActivity<AgentActivityProps>> {
  return [];
}

export function startAgentLiveActivity(
  _props: AgentActivityProps,
  _staleDate?: Date,
): LiveActivity<AgentActivityProps> | null {
  return null;
}
