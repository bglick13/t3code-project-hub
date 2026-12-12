import { DndContext, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { OrbitIcon, PlusIcon, XIcon } from "lucide-react";
import { Schema } from "effect";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useQuietThreadShell } from "../../state/entities";
import type { SidebarHubEntry } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import type { ProjectHubTab } from "../projectHub/projectHubUtils";
import { resolveSidebarFolderDot } from "../Sidebar.logic";
import { SidebarPointerSensor } from "../Sidebar.pointer";
import { ProjectFavicon } from "../ProjectFavicon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { FOLDER_DOT_CLASS_NAME, FOLDER_DOT_LABEL } from "./SidebarProjectFolderHeader";

const HUBS_EXPANDED_KEY = "t3code:sidebar:hubs-expanded";
const HUB_SETUP_DISMISSED_KEY = "t3code:sidebar:hub-setup-dismissed";
const noop = () => {};
// useSensor memoizes options by identity, so they live at module scope.
const HUB_SENSOR_OPTIONS = { distance: 6, onAttach: noop, onFinish: noop };
const HUB_DRAG_MODIFIERS = [restrictToVerticalAxis, restrictToParentElement];

/** Every enabled Hub, whatever the sidebar's project scope, so any of them is one click away. */
export const SidebarHubSection = memo(function SidebarHubSection(props: {
  entries: readonly SidebarHubEntry[];
  activeKey: string | null;
  onOpen: (
    projectRef: ScopedProjectRef,
    options?: { readonly tab?: ProjectHubTab | undefined },
  ) => void;
  onNewHub?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useLocalStorage(HUBS_EXPANDED_KEY, true, Schema.Boolean);
  const reorderHubs = useUiStateStore((store) => store.reorderHubs);
  const sensors = useSensors(useSensor(SidebarPointerSensor, HUB_SENSOR_OPTIONS));
  const keys = props.entries.map((entry) => entry.key);
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) reorderHubs(keys, String(active.id), String(over.id));
  };
  let unreadCount = 0;
  let urgentCount = 0;
  for (const entry of props.entries) {
    unreadCount += entry.unreadCount;
    urgentCount += entry.urgentCount;
  }
  return (
    <section aria-label={gt`Project Hubs`} className="mb-2">
      <div className="mx-0.5 flex items-center gap-0.5">
        <div className="min-w-0 flex-1">
          <CollapsibleSectionHeader
            expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            data-testid="sidebar-hubs-toggle"
            accessory={
              expanded || props.entries.length === 0 ? undefined : (
                <span className="flex items-center gap-1.5">
                  <span className="font-normal tabular-nums">{props.entries.length}</span>
                  {unreadCount > 0 ? (
                    <Badge variant={urgentCount > 0 ? "destructive" : "warning"} size="sm">
                      {unreadCount}
                    </Badge>
                  ) : null}
                </span>
              )
            }
          >
            {gt({ context: "sidebar section listing Project Hubs" })`Hubs`}
          </CollapsibleSectionHeader>
        </div>
        {props.onNewHub ? (
          <Button
            size="icon-xs"
            variant="ghost-muted"
            data-testid="sidebar-new-hub-button"
            aria-label={gt`New Project Hub`}
            title={gt`New Project Hub`}
            onClick={props.onNewHub}
          >
            <PlusIcon aria-hidden />
          </Button>
        ) : null}
      </div>
      {expanded && props.entries.length > 0 ? (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={HUB_DRAG_MODIFIERS}
          onDragEnd={handleDragEnd}
        >
          <SortableContext items={keys} strategy={verticalListSortingStrategy}>
            <ul className="flex flex-col gap-px">
              {props.entries.map((entry) => (
                <SidebarHubRow
                  key={entry.key}
                  entry={entry}
                  isActive={entry.key === props.activeKey}
                  onOpen={props.onOpen}
                />
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      ) : null}
    </section>
  );
});

const SidebarHubRow = memo(function SidebarHubRow(props: {
  entry: SidebarHubEntry;
  isActive: boolean;
  onOpen: (
    projectRef: ScopedProjectRef,
    options?: { readonly tab?: ProjectHubTab | undefined },
  ) => void;
}) {
  const m = useMessages();
  const { entry } = props;
  // Pointer only: the sidebar's other sortable lists have no keyboard reordering either.
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({
    id: entry.key,
  });
  const coordinator = useQuietThreadShell(
    entry.coordinatorThreadId
      ? scopeThreadRef(entry.projectRef.environmentId, entry.coordinatorThreadId)
      : null,
  );
  // The unread badge already says the Coordinator has news, so "done" adds no dot.
  const status = coordinator ? resolveSidebarFolderDot([coordinator]) : null;
  const dot = status === "unread" ? null : status;
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn("list-none", isDragging && "relative z-10")}
    >
      <button
        type="button"
        data-testid="sidebar-hub-row"
        {...listeners}
        aria-current={props.isActive ? "page" : undefined}
        onClick={() =>
          props.onOpen(entry.projectRef, entry.unreadCount > 0 ? { tab: "inbox" } : undefined)
        }
        className={cn(
          "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-md px-(--sidebar-row-content-inset) text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive
            ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
            : "text-sidebar-foreground/90 hover:bg-sidebar-row-hover",
        )}
      >
        <ProjectFavicon
          project={entry.member}
          fallbackProjects={groupIconFallbacks(entry.group.memberProjects, entry.member)}
          monogramTitle={entry.group.displayName}
          className="size-4 shrink-0"
        />
        <span className="min-w-0 flex-1 truncate">
          {entry.group.displayName}
          {entry.environmentLabel ? (
            <span className="text-sidebar-muted-foreground"> · {entry.environmentLabel}</span>
          ) : null}
        </span>
        {dot ? (
          <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
            <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
          </span>
        ) : null}
        {entry.unreadCount > 0 ? (
          <Badge variant={entry.urgentCount > 0 ? "destructive" : "warning"} size="sm">
            {entry.unreadCount}
          </Badge>
        ) : null}
      </button>
    </li>
  );
});

/** Shown in the Hubs slot until the first Hub exists. Dismissal is per device. */
export function SidebarHubSetupCard(props: { onSetUp: () => void }) {
  const gt = useGT();
  const [dismissed, setDismissed] = useLocalStorage(HUB_SETUP_DISMISSED_KEY, false, Schema.Boolean);
  if (dismissed) return null;
  return (
    <section
      aria-label={gt`Project Hub`}
      data-testid="sidebar-hub-setup"
      className="relative mx-0.5 mb-2 rounded-lg border border-sidebar-border p-3"
    >
      <div className="flex items-center gap-2 pe-6 text-xs font-medium text-sidebar-foreground">
        <OrbitIcon aria-hidden className="size-3.5 shrink-0" />
        <T>Project Hub</T>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-sidebar-muted-foreground">
        <T>A Hub gives one project an always-on Coordinator, shared memory and a task board.</T>
      </p>
      <Button size="xs" variant="outline" className="mt-2.5" onClick={props.onSetUp}>
        <T>Set up a Hub</T>
      </Button>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={gt`Dismiss`}
        className="absolute top-2 right-2"
        onClick={() => setDismissed(true)}
      >
        <XIcon aria-hidden />
      </Button>
    </section>
  );
}
