import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { msg } from "gt-react-native";

import { getActiveLocale, m, type MessageResolver } from "../i18n/messages";

import type {
  AgentActivityChildrenTemplates,
  AgentActivityProps,
  AgentActivityRowProps,
  AgentActivityText,
} from "./AgentActivity";
import { DEFAULT_WIDGET_APP_IDENTITY, type WidgetAppIdentity } from "./widgetAppIdentity";

// The widget only refreshes while the app is open, so after this long it stops
// claiming an agent is still working. Matches the Live Activity's stale date.
export const AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS = 10 * 60_000;

export type AgentActivityWidgetSource =
  | { readonly kind: "signed-out" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "loading" }
  | { readonly kind: "snapshot"; readonly aggregate: RelayAgentActivityAggregateState | null };

function countTable(maxCount: number, format: (count: number) => string) {
  return Object.fromEntries(
    Array.from({ length: maxCount }, (_, index) => [String(index + 1), format(index + 1)]),
  );
}

function childrenLabelTable(
  activities: ReadonlyArray<Pick<AgentActivityRowProps, "children">> | undefined,
  resolve: MessageResolver,
): Readonly<Record<string, string>> | undefined {
  if (!activities || activities.length === 0) return undefined;
  const entries: Array<readonly [string, string]> = [];
  const seen = new Set<string>();
  for (const row of activities) {
    const children = row.children;
    if (!children || children.activeCount < 1) continue;
    const key = `${children.activeCount}:${children.waitingCount}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label =
      children.waitingCount === 0
        ? resolve(
            msg("{count, plural, one {{count} agent working} other {{count} agents working}}", {
              count: children.activeCount,
            }),
          )
        : children.waitingCount >= children.activeCount
          ? resolve(
              msg("{count, plural, one {{count} agent waiting} other {{count} agents waiting}}", {
                count: children.activeCount,
              }),
            )
          : resolve(
              msg(
                "{activeCount, plural, one {{activeCount} agent} other {{activeCount} agents}} · {waitingCount, plural, one {{waitingCount} waiting} other {{waitingCount} waiting}}",
                { activeCount: children.activeCount, waitingCount: children.waitingCount },
              ),
            );
    entries.push([key, label]);
  }
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

const PLURAL_PROBES = [1, 2, 5, 10] as const;

function pluralProbesForLocale(locale: string): ReadonlyMap<string, number> {
  const probes = new Map<string, number>();
  let rules: Intl.PluralRules | null = null;
  try {
    rules = new Intl.PluralRules(locale);
  } catch {
    rules = null;
  }
  for (const count of PLURAL_PROBES) {
    const category = rules ? rules.select(count) : count === 1 ? "one" : "other";
    if (!probes.has(category)) {
      probes.set(category, count);
    }
  }
  if (!probes.has("other")) {
    probes.set("other", probes.get("many") ?? probes.get("few") ?? 10);
  }
  return probes;
}

function replaceFirst(text: string, search: string, replacement: string): string {
  const index = text.indexOf(search);
  return index === -1
    ? text
    : `${text.slice(0, index)}${replacement}${text.slice(index + search.length)}`;
}

function childrenTemplatesForLocale(
  resolve: MessageResolver,
  locale: string,
): AgentActivityChildrenTemplates {
  const probes = pluralProbesForLocale(locale);
  const working: Record<string, string> = {};
  const waiting: Record<string, string> = {};
  const mixed: Record<string, string> = {};
  for (const [category, count] of probes) {
    working[category] = replaceFirst(
      resolve(
        msg("{count, plural, one {{count} agent working} other {{count} agents working}}", {
          count,
        }),
      ),
      String(count),
      "{count}",
    );
    waiting[category] = replaceFirst(
      resolve(
        msg("{count, plural, one {{count} agent waiting} other {{count} agents waiting}}", {
          count,
        }),
      ),
      String(count),
      "{count}",
    );
    for (const [waitingCategory, waitingCount] of probes) {
      const resolved = resolve(
        msg(
          "{activeCount, plural, one {{activeCount} agent} other {{activeCount} agents}} · {waitingCount, plural, one {{waitingCount} waiting} other {{waitingCount} waiting}}",
          { activeCount: count, waitingCount },
        ),
      );
      mixed[`${category}:${waitingCategory}`] = replaceFirst(
        replaceFirst(resolved, String(count), "{activeCount}"),
        String(waitingCount),
        "{waitingCount}",
      );
    }
  }
  return { locale, working, waiting, mixed };
}

/** Translated widget copy, with count tables for counts up to `maxCount`. */
export function agentActivityText(
  maxCount: number,
  resolve: MessageResolver = m,
  activities?: ReadonlyArray<Pick<AgentActivityRowProps, "children">>,
  locale: string = getActiveLocale(),
): AgentActivityText {
  const childrenLabels = childrenLabelTable(activities, resolve);
  const childrenTemplates = childrenTemplatesForLocale(resolve, locale);
  return {
    outOfDate: resolve(msg("Out of date")),
    failed: resolve(msg("Failed", { $context: "agent work status" })),
    done: resolve(msg("Done", { $context: "agent work status" })),
    workFailed: resolve(msg("Agent work failed")),
    workCompleted: resolve(msg("Agent work completed")),
    statusOutOfDate: resolve(msg("Agent status out of date")),
    approval: resolve(msg("Approval", { $context: "agent waits for an approval" })),
    input: resolve(msg("Input", { $context: "agent waits for user input" })),
    noActiveAgents: resolve(msg("No active agents")),
    activeAgents: countTable(maxCount, (count) =>
      resolve(
        msg("{count, plural, one {{count} active agent} other {{count} active agents}}", {
          count,
        }),
      ),
    ),
    active: countTable(maxCount, (count) =>
      resolve(
        msg("{count, plural, one {{count} active} other {{count} active}}", {
          count,
          $context: "number of agents working",
        }),
      ),
    ),
    needAttention: countTable(maxCount, (count) =>
      resolve(
        msg("{count, plural, one {{count} needs attention} other {{count} need attention}}", {
          count,
        }),
      ),
    ),
    needYou: countTable(maxCount, (count) =>
      resolve(msg("{count, plural, one {{count} needs you} other {{count} need you}}", { count })),
    ),
    ...(childrenLabels === undefined ? {} : { childrenLabels }),
    childrenTemplates,
  };
}

export function agentActivityWidgetTimeline(
  source: AgentActivityWidgetSource,
  now: number,
  resolve: MessageResolver = m,
  identity: WidgetAppIdentity = DEFAULT_WIDGET_APP_IDENTITY,
) {
  const updatedAt = new Date(now).toISOString();
  const identityProps = {
    urlScheme: identity.urlScheme,
    appName: identity.appName,
    showBrandLogo: identity.showBrandLogo,
  };
  if (source.kind !== "snapshot" || !source.aggregate) {
    const props: AgentActivityProps = {
      ...identityProps,
      text: agentActivityText(0, resolve),
      title: identity.appName,
      subtitle:
        source.kind === "signed-out"
          ? resolve(msg("Sign in to {product} to see agents", { product: "T3 Connect" }))
          : source.kind === "unavailable"
            ? resolve(msg("Couldn't reach {product}", { product: "T3 Connect" }))
            : source.kind === "loading"
              ? resolve(msg("Loading agents…"))
              : resolve(msg("No active agents")),
      activeCount: 0,
      updatedAt,
      activities: [],
    };
    return [{ date: new Date(now), props }];
  }

  const { aggregate } = source;
  const props: AgentActivityProps = {
    ...identityProps,
    text: agentActivityText(
      Math.max(aggregate.activeCount, aggregate.activities.length),
      resolve,
      aggregate.activities,
    ),
    title: identity.showBrandLogo ? aggregate.title : identity.appName,
    subtitle: aggregate.subtitle,
    activeCount: aggregate.activeCount,
    updatedAt: aggregate.updatedAt,
    activities: aggregate.activities,
  };
  const hasInFlightRows = props.activities.some(
    (row) => row.phase !== "completed" && row.phase !== "failed",
  );
  if (!hasInFlightRows) {
    return [{ date: new Date(now), props }];
  }
  const staleProps: AgentActivityProps = {
    ...props,
    activities: props.activities.map((row) => {
      if (row.phase === "completed" || row.phase === "failed") return row;
      const { children: _children, ...rest } = row;
      return { ...rest, phase: "stale", status: resolve(msg("Out of date")) };
    }),
  };
  return [
    { date: new Date(now), props },
    { date: new Date(now + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS), props: staleProps },
  ];
}
