import type { LiveActivityLayout } from "expo-widgets";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@expo/ui/swift-ui", () => ({
  HStack: "HStack",
  Image: "Image",
  Spacer: "Spacer",
  Text: "Text",
  VStack: "VStack",
  ZStack: "ZStack",
}));

vi.mock("@expo/ui/swift-ui/modifiers", () => {
  const modifier = (value: unknown) => value;
  return {
    accessibilityElement: modifier,
    accessibilityLabel: modifier,
    activityBackgroundTint: modifier,
    containerBackground: modifier,
    font: modifier,
    foregroundStyle: modifier,
    frame: modifier,
    layoutPriority: modifier,
    lineLimit: modifier,
    minimumScaleFactor: modifier,
    padding: modifier,
    resizable: modifier,
    widgetURL: (value: string) => ({ widgetURL: value }),
  };
});

// Hand back the layout function so the test can render it with a chosen environment.
vi.mock("expo-widgets", () => ({
  createLiveActivity: (_name: string, layout: unknown) => layout,
  createWidget: (_name: string, layout: unknown) => layout,
}));

import AgentActivity, {
  type AgentActivityProps,
  type AgentActivityRowProps,
} from "./AgentActivity";
import { AgentActivityWidget } from "./AgentActivityWidget";
import { buildWidgetDeepLink, resolveWidgetAppIdentity } from "./widgetAppIdentity";

const render = AgentActivity as unknown as (
  props: AgentActivityProps,
  environment: unknown,
) => LiveActivityLayout;

function row(overrides: Partial<AgentActivityRowProps>): AgentActivityRowProps {
  return {
    environmentId: "env-1",
    threadId: "thread-1",
    projectTitle: "Project",
    threadTitle: "Thread",
    modelTitle: "Model",
    phase: "running",
    status: "Working",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deepLink: "/threads/env-1/thread-1",
    ...overrides,
  };
}

describe("AgentActivity", () => {
  it("drops the agent count from the expanded Dynamic Island once the activity is stale", () => {
    const layout = render(
      {
        title: "Agents",
        subtitle: "",
        activeCount: 2,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [row({}), row({ threadId: "thread-2", phase: "starting" })],
      },
      {
        colorScheme: "dark",
        isLuminanceReduced: false,
        isLiquidGlassAvailable: false,
        isStale: true,
        widgetRenderingMode: "fullColor",
      },
    );
    const expandedLeading = JSON.stringify(layout.expandedLeading);
    expect(expandedLeading).not.toContain('"children":"2"');
    expect(expandedLeading).toContain('"children":"Out of date"');
  });

  it("routes Live Activity and Home Screen widget taps via the personal custom URL scheme and hides T3Mark when showBrandLogo is false", () => {
    const identity = resolveWidgetAppIdentity({
      scheme: "project-hub",
      name: "Project Hub",
      extra: { personalOverlay: true },
    });
    expect(identity).toEqual({
      urlScheme: "project-hub",
      appName: "Project Hub",
      showBrandLogo: false,
    });
    expect(buildWidgetDeepLink("/threads/env-1/thread-1", identity.urlScheme)).toBe(
      "project-hub://threads/env-1/thread-1",
    );

    const liveLayout = render(
      {
        urlScheme: identity.urlScheme,
        appName: identity.appName,
        showBrandLogo: identity.showBrandLogo,
        title: identity.appName,
        subtitle: "",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [row({})],
      },
      {
        colorScheme: "dark",
        isLuminanceReduced: false,
        isLiquidGlassAvailable: false,
        isStale: false,
        widgetRenderingMode: "fullColor",
      },
    );
    const liveBannerJson = JSON.stringify(liveLayout.banner);
    expect(liveBannerJson).toContain('"widgetURL":"project-hub://threads/env-1/thread-1"');
    expect(liveBannerJson).not.toContain("t3code://");
    expect(liveBannerJson).not.toContain("T3Mark");

    const widgetTree = AgentActivityWidget(
      {
        urlScheme: identity.urlScheme,
        appName: identity.appName,
        showBrandLogo: identity.showBrandLogo,
        activities: [row({})],
      },
      {
        colorScheme: "dark",
        widgetFamily: "systemMedium",
        widgetRenderingMode: "fullColor",
        isLuminanceReduced: false,
      } as Parameters<typeof AgentActivityWidget>[1],
    );
    const widgetJson = JSON.stringify(widgetTree);
    expect(widgetJson).toContain('"widgetURL":"project-hub://threads/env-1/thread-1"');
    expect(widgetJson).not.toContain("t3code://");
    expect(widgetJson).not.toContain("T3Mark");

    const emptyWidgetTree = AgentActivityWidget(
      {
        appName: identity.appName,
        showBrandLogo: identity.showBrandLogo,
      },
      {
        colorScheme: "dark",
        widgetFamily: "accessoryRectangular",
        widgetRenderingMode: "fullColor",
        isLuminanceReduced: false,
      } as Parameters<typeof AgentActivityWidget>[1],
    );
    const emptyWidgetJson = JSON.stringify(emptyWidgetTree);
    expect(emptyWidgetJson).toContain("Open Project Hub to load agent activity");
    expect(emptyWidgetJson).toContain('"children":"Project Hub"');
  });
});
