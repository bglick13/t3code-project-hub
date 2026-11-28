import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type {
  EnvironmentId,
  ProjectArtifactMeta,
  ProjectBoardTask,
  ProjectHubSnapshot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  FileTextIcon,
  GitBranchIcon,
  ImageIcon,
  LayoutIcon,
  PinIcon,
  SearchIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useThreadShellsForProjectRefs } from "../../state/entities";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { artifactKindLabel, formatHubTimestamp, formatTimerSchedule } from "./projectHubUtils";

function artifactKindIcon(kind: ProjectArtifactMeta["kind"]) {
  switch (kind) {
    case "html":
      return LayoutIcon;
    case "image":
      return ImageIcon;
    case "json":
    case "code_ref":
    case "file_ref":
      return FileCodeIcon;
    case "markdown":
      return FileTextIcon;
  }
}

function isThreadWaitingOnUser(thread: EnvironmentThreadShell): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.hasActionableProposedPlan ||
    (thread.pendingGuestMessageCount ?? 0) > 0
  );
}

function isThreadActiveWorking(thread: EnvironmentThreadShell): boolean {
  return isThreadWorking(thread) || thread.pendingBackgroundTasks.length > 0;
}

function isThreadSettled(thread: EnvironmentThreadShell): boolean {
  if (thread.settledOverride === "settled") return true;
  if (thread.settledOverride === "active") return false;
  return thread.settledAt !== null;
}

function ThreadRow({
  environmentId,
  thread,
  bucket,
  claimedTasks,
  artifacts,
  onSelectThread,
  onOpenArtifact,
}: {
  readonly environmentId: EnvironmentId;
  readonly thread: EnvironmentThreadShell;
  readonly bucket: "waiting" | "working" | "idle" | "reminder" | "settled";
  readonly claimedTasks: ReadonlyArray<ProjectBoardTask>;
  readonly artifacts: ReadonlyArray<ProjectArtifactMeta>;
  readonly onSelectThread: (threadId: ThreadId) => void;
  readonly onOpenArtifact: (artifactId: string) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();

  const statusDotClass =
    bucket === "waiting"
      ? "bg-warning"
      : bucket === "working"
        ? "bg-info"
        : bucket === "reminder"
          ? "bg-info/70"
          : bucket === "settled"
            ? "bg-muted-foreground/40"
            : "bg-primary/60";

  return (
    <div className="group flex flex-col gap-1.5 rounded-lg border border-transparent px-2.5 py-2 transition-colors hover:border-border/70 hover:bg-card">
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left"
          onClick={() => onSelectThread(thread.id)}
        >
          <span className="mt-1 flex size-3.5 shrink-0 items-center justify-center">
            {bucket === "working" ? (
              <Spinner size="xs" />
            ) : (
              <span className={cn("size-2 rounded-full", statusDotClass)} />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-foreground">
              {thread.title}
            </span>
            {thread.branch ? (
              <span className="mt-0.5 flex items-center gap-1 truncate text-xs text-muted-foreground">
                <GitBranchIcon className="size-3 shrink-0" />
                <span className="truncate font-mono">{thread.branch}</span>
              </span>
            ) : null}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {bucket === "reminder" && thread.snoozedUntil ? (
            <Badge variant="info" size="sm">
              <ClockIcon className="size-2.5" />
              {formatHubTimestamp(thread.snoozedUntil, resolveMessage)}
            </Badge>
          ) : null}
          <span className="text-xs tabular-nums text-muted-foreground">
            {formatHubTimestamp(thread.updatedAt, resolveMessage)}
          </span>
          <Button
            size="icon-xs"
            variant="ghost"
            className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
            aria-label={gt("Open {title} full screen", { title: thread.title })}
            render={
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId: thread.id }}
              />
            }
          >
            <ExternalLinkIcon className="size-3" />
          </Button>
        </div>
      </div>

      {claimedTasks.length > 0 || thread.pullRequests.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 pl-5.5">
          {claimedTasks.map((task) => (
            <Badge key={task.id} variant="warning" size="sm">
              #{task.seq} {task.title}
            </Badge>
          ))}
          {thread.pullRequests.slice(0, 3).map((pr) => {
            const prState = pr.snapshot?.state ?? "open";
            const checksFailed = pr.snapshot?.checksState === "failing";
            const PrIcon =
              prState === "merged"
                ? PullRequestGlyph.merged
                : prState === "closed"
                  ? PullRequestGlyph.closed
                  : pr.snapshot?.isDraft
                    ? PullRequestGlyph.draft
                    : PullRequestGlyph.pullRequest;
            const variant =
              prState === "merged"
                ? "success"
                : checksFailed
                  ? "destructive"
                  : prState === "closed"
                    ? "secondary"
                    : "outline";
            return (
              <a
                key={`${pr.repository}#${pr.number}`}
                href={pr.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex"
              >
                <Badge variant={variant} size="sm">
                  <PrIcon className="size-2.5" />#{pr.number}
                  {checksFailed ? ` (${gt("Checks failed")})` : ""}
                </Badge>
              </a>
            );
          })}
        </div>
      ) : null}

      {artifacts.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 pl-5.5 pt-0.5">
          {artifacts.slice(0, 3).map((artifact) => {
            const KindIcon = artifactKindIcon(artifact.kind);
            return (
              <button
                key={artifact.id}
                type="button"
                onClick={() => onOpenArtifact(artifact.id)}
                className="flex max-w-44 cursor-pointer items-center gap-1.5 rounded-md border border-border/80 bg-background px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground"
              >
                <KindIcon className="size-3 shrink-0" />
                <span className="truncate">{artifact.title}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function ThreadGroupSection({
  title,
  count,
  dotClass,
  defaultOpen,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly dotClass: string;
  readonly defaultOpen: boolean;
  readonly children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (count === 0) return null;

  return (
    <section className="flex flex-col gap-1">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="flex cursor-pointer items-center justify-between gap-2 px-1 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <span className="flex items-center gap-1.5">
          {open ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
          <span>{title}</span>
          <span className="tabular-nums opacity-70">{count}</span>
        </span>
        <span className={cn("size-1.5 rounded-full", dotClass)} />
      </button>
      {open ? <div className="flex flex-col gap-0.5">{children}</div> : null}
    </section>
  );
}

export function ProjectHubThreadsTab({
  environmentId,
  projectId,
  snapshot,
  onSelectThread,
  onOpenArtifact,
  onSwitchToOverview,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
  readonly onSelectThread: (threadId: ThreadId) => void;
  readonly onOpenArtifact: (artifactId: string) => void;
  readonly onSwitchToOverview: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const [searchQuery, setSearchQuery] = useState("");
  const [artifactsOpen, setArtifactsOpen] = useState(true);

  const projectThreads = useThreadShellsForProjectRefs([scopeProjectRef(environmentId, projectId)]);
  const coordinatorThreadId = snapshot.config?.coordinatorThreadId ?? null;
  const query = searchQuery.trim().toLowerCase();

  const visibleThreads = projectThreads
    .filter((thread) => {
      if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
      if (coordinatorThreadId !== null && thread.id === coordinatorThreadId) return false;
      if (query.length === 0) return true;
      return (
        thread.title.toLowerCase().includes(query) ||
        (thread.branch?.toLowerCase().includes(query) ?? false)
      );
    })
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const waitingThreads: EnvironmentThreadShell[] = [];
  const workingThreads: EnvironmentThreadShell[] = [];
  const idleThreads: EnvironmentThreadShell[] = [];
  const reminderThreads: EnvironmentThreadShell[] = [];
  const settledThreads: EnvironmentThreadShell[] = [];

  for (const thread of visibleThreads) {
    if (isThreadSettled(thread)) {
      settledThreads.push(thread);
    } else if (isThreadWaitingOnUser(thread)) {
      waitingThreads.push(thread);
    } else if (isThreadActiveWorking(thread)) {
      workingThreads.push(thread);
    } else if (thread.snoozedUntil !== null) {
      reminderThreads.push(thread);
    } else {
      idleThreads.push(thread);
    }
  }

  const activeArtifacts = [...snapshot.artifacts]
    .filter((artifact) => artifact.archivedAt === null)
    .toSorted((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

  const activeTimers = snapshot.timers.filter((timer) => timer.enabled);

  const claimedTasksByThreadId = new Map<string, ProjectBoardTask[]>();
  for (const task of snapshot.tasks) {
    if (task.status === "claimed" && task.claimedByThreadId !== null) {
      const existing = claimedTasksByThreadId.get(task.claimedByThreadId) ?? [];
      existing.push(task);
      claimedTasksByThreadId.set(task.claimedByThreadId, existing);
    }
  }

  const artifactsByThreadId = new Map<string, ProjectArtifactMeta[]>();
  for (const artifact of activeArtifacts) {
    if (artifact.sourceThreadId !== null) {
      const existing = artifactsByThreadId.get(artifact.sourceThreadId) ?? [];
      existing.push(artifact);
      artifactsByThreadId.set(artifact.sourceThreadId, existing);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-border/60 px-3 py-2">
        <div className="flex items-center gap-2">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <Input
            size="sm"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={gt("Search threads...")}
            aria-label={gt("Search project threads")}
          />
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-4 p-3">
          {activeArtifacts.length > 0 ? (
            <section className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => setArtifactsOpen((prev) => !prev)}
                className="flex cursor-pointer items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                {artifactsOpen ? (
                  <ChevronDownIcon className="size-3.5" />
                ) : (
                  <ChevronRightIcon className="size-3.5" />
                )}
                <span>
                  <T>Artifacts</T>
                </span>
                <span className="tabular-nums opacity-70">{activeArtifacts.length}</span>
              </button>

              {artifactsOpen ? (
                <div className="flex gap-2.5 overflow-x-auto pb-1">
                  {activeArtifacts.slice(0, 12).map((artifact) => {
                    const KindIcon = artifactKindIcon(artifact.kind);
                    return (
                      <button
                        key={artifact.id}
                        type="button"
                        onClick={() => onOpenArtifact(artifact.id)}
                        className="group relative flex w-36 shrink-0 cursor-pointer flex-col gap-1.5 rounded-lg border border-border bg-card p-2.5 text-left transition-colors hover:border-foreground/30 hover:bg-accent/30"
                      >
                        <div className="flex h-14 flex-col justify-between rounded border border-border/60 bg-background/80 p-2">
                          <div className="flex items-center justify-between gap-1">
                            <span className="flex items-center gap-1 text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                              <KindIcon className="size-3 shrink-0" />
                              {artifactKindLabel(artifact.kind, resolveMessage)}
                            </span>
                            {artifact.pinned ? (
                              <PinIcon className="size-3 shrink-0 text-foreground" />
                            ) : null}
                          </div>
                          <p className="line-clamp-2 text-3xs leading-tight text-muted-foreground">
                            {artifact.summary || artifact.slug}
                          </p>
                        </div>
                        <div className="flex items-center justify-between gap-1">
                          <span className="truncate text-xs font-medium text-foreground">
                            {artifact.title}
                          </span>
                          <span className="shrink-0 text-3xs tabular-nums text-muted-foreground">
                            {formatHubTimestamp(artifact.updatedAt, resolveMessage)}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </section>
          ) : null}

          <ThreadGroupSection
            title={gt("Waiting on you")}
            count={waitingThreads.length}
            dotClass="bg-warning"
            defaultOpen
          >
            {waitingThreads.map((thread) => (
              <ThreadRow
                key={thread.id}
                environmentId={environmentId}
                thread={thread}
                bucket="waiting"
                claimedTasks={claimedTasksByThreadId.get(thread.id) ?? []}
                artifacts={artifactsByThreadId.get(thread.id) ?? []}
                onSelectThread={onSelectThread}
                onOpenArtifact={onOpenArtifact}
              />
            ))}
          </ThreadGroupSection>

          <ThreadGroupSection
            title={gt("Working")}
            count={workingThreads.length}
            dotClass="bg-info"
            defaultOpen
          >
            {workingThreads.map((thread) => (
              <ThreadRow
                key={thread.id}
                environmentId={environmentId}
                thread={thread}
                bucket="working"
                claimedTasks={claimedTasksByThreadId.get(thread.id) ?? []}
                artifacts={artifactsByThreadId.get(thread.id) ?? []}
                onSelectThread={onSelectThread}
                onOpenArtifact={onOpenArtifact}
              />
            ))}
          </ThreadGroupSection>

          <ThreadGroupSection
            title={gt("Idle")}
            count={idleThreads.length}
            dotClass="bg-primary/60"
            defaultOpen
          >
            {idleThreads.map((thread) => (
              <ThreadRow
                key={thread.id}
                environmentId={environmentId}
                thread={thread}
                bucket="idle"
                claimedTasks={claimedTasksByThreadId.get(thread.id) ?? []}
                artifacts={artifactsByThreadId.get(thread.id) ?? []}
                onSelectThread={onSelectThread}
                onOpenArtifact={onOpenArtifact}
              />
            ))}
          </ThreadGroupSection>

          {reminderThreads.length > 0 || activeTimers.length > 0 ? (
            <ThreadGroupSection
              title={gt("Reminder set")}
              count={reminderThreads.length + activeTimers.length}
              dotClass="bg-info/70"
              defaultOpen
            >
              {reminderThreads.map((thread) => (
                <ThreadRow
                  key={thread.id}
                  environmentId={environmentId}
                  thread={thread}
                  bucket="reminder"
                  claimedTasks={claimedTasksByThreadId.get(thread.id) ?? []}
                  artifacts={artifactsByThreadId.get(thread.id) ?? []}
                  onSelectThread={onSelectThread}
                  onOpenArtifact={onOpenArtifact}
                />
              ))}
              {activeTimers.map((timer) => (
                <button
                  key={timer.id}
                  type="button"
                  onClick={onSwitchToOverview}
                  className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-transparent px-2.5 py-2 text-left transition-colors hover:border-border/70 hover:bg-card"
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <ClockIcon className="mt-0.5 size-3.5 shrink-0 text-info" />
                    <div className="min-w-0">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {timer.title}
                      </span>
                      {timer.promptHint ? (
                        <span className="block truncate text-xs text-muted-foreground">
                          {timer.promptHint}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <Badge variant="info" size="sm" className="shrink-0">
                    {timer.nextFireAt
                      ? formatHubTimestamp(timer.nextFireAt, resolveMessage)
                      : formatTimerSchedule(timer.schedule, resolveMessage)}
                  </Badge>
                </button>
              ))}
            </ThreadGroupSection>
          ) : null}

          <ThreadGroupSection
            title={gt("Settled")}
            count={settledThreads.length}
            dotClass="bg-muted-foreground/40"
            defaultOpen={false}
          >
            {settledThreads.map((thread) => (
              <ThreadRow
                key={thread.id}
                environmentId={environmentId}
                thread={thread}
                bucket="settled"
                claimedTasks={claimedTasksByThreadId.get(thread.id) ?? []}
                artifacts={artifactsByThreadId.get(thread.id) ?? []}
                onSelectThread={onSelectThread}
                onOpenArtifact={onOpenArtifact}
              />
            ))}
          </ThreadGroupSection>

          {visibleThreads.length === 0 && activeTimers.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border p-8 text-center">
              <p className="text-sm font-medium text-foreground">
                {query.length > 0 ? (
                  <T>
                    No threads match <Var>{searchQuery}</Var>
                  </T>
                ) : (
                  <T>No worker threads yet</T>
                )}
              </p>
              <p className="max-w-xs text-xs text-muted-foreground">
                <T>
                  Ask the Coordinator on the left to kick off tasks, or click + above to start a
                  thread in this project.
                </T>
              </p>
            </div>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
