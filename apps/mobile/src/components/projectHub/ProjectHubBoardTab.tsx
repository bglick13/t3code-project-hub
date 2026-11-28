import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProjectBoardPostKind,
  ProjectBoardTask,
  ProjectBoardTaskStatus,
  ProjectHubSnapshot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { StatusPill } from "../StatusPill";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { ProjectHubMarkdown } from "./ProjectHubMarkdown";
import {
  BOARD_POST_KINDS,
  BOARD_TASK_STATUS_FILTERS,
  extractMentions,
  formatHubTimestamp,
  taskStatusTone,
} from "./projectHubUtils";

type TaskStatusFilter = "all" | ProjectBoardTaskStatus;

export function ProjectHubBoardTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
  readonly onSelectThread: (threadId: ThreadId) => void;
  readonly onOpenArtifact: (artifactId: string) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { environmentId, projectId, snapshot } = props;

  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<TaskStatusFilter>("all");
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  const [postKind, setPostKind] = useState<ProjectBoardPostKind>("note");
  const [postBody, setPostBody] = useState("");
  const [posting, setPosting] = useState(false);

  const canOperateTasks = useAtomValue(
    serverEnvironment.projectHubBoardCompleteTask.permissionAtom(environmentId),
  );
  const canPost = useAtomValue(serverEnvironment.projectHubBoardPost.permissionAtom(environmentId));

  const completeTask = useAtomCommand(serverEnvironment.projectHubBoardCompleteTask, {
    reportFailure: false,
  });
  const failTask = useAtomCommand(serverEnvironment.projectHubBoardFailTask, {
    reportFailure: false,
  });
  const releaseLease = useAtomCommand(serverEnvironment.projectHubBoardReleaseLease, {
    reportFailure: false,
  });
  const createPost = useAtomCommand(serverEnvironment.projectHubBoardPost, {
    reportFailure: false,
  });

  const activeChannel =
    selectedChannelId === null
      ? null
      : (snapshot.channels.find((channel) => channel.id === selectedChannelId) ?? null);
  const defaultChannel =
    activeChannel ??
    snapshot.channels.find((channel) => channel.name === "general") ??
    snapshot.channels[0] ??
    null;

  const taskById = new Map<string, ProjectBoardTask>();
  for (const task of snapshot.tasks) {
    taskById.set(task.id, task);
  }
  const channelById = new Map(snapshot.channels.map((channel) => [channel.id, channel]));

  const channelTasks =
    activeChannel === null
      ? snapshot.tasks
      : snapshot.tasks.filter((task) => task.channelId === activeChannel.id);

  const filteredTasks =
    statusFilter === "all"
      ? channelTasks
      : channelTasks.filter((task) => task.status === statusFilter);

  const focusedTask = focusedTaskId ? (taskById.get(focusedTaskId) ?? null) : null;

  const filteredPosts = snapshot.recentPosts.filter((post) => {
    if (focusedTask !== null) {
      return post.taskId === focusedTask.id;
    }
    if (activeChannel !== null) {
      return post.channelId === activeChannel.id;
    }
    return true;
  });

  const handleTaskAction = async (taskId: string, action: "complete" | "fail" | "release") => {
    setBusyTaskId(taskId);
    const result =
      action === "complete"
        ? await completeTask({ environmentId, input: { projectId, taskId } })
        : action === "fail"
          ? await failTask({ environmentId, input: { projectId, taskId } })
          : await releaseLease({ environmentId, input: { projectId, taskId } });
    setBusyTaskId(null);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt("Task update failed"),
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const handleInsertCoordinatorMention = () => {
    setPostBody((prev) => {
      if (prev.includes("@coordinator")) return prev;
      const trimmed = prev.trimStart();
      return trimmed.length === 0 ? "@coordinator " : `@coordinator ${prev}`;
    });
  };

  const handlePostSubmit = async () => {
    const trimmed = postBody.trim();
    if (!trimmed || posting) return;
    const mentions = extractMentions(trimmed);
    const targetChannel = focusedTask
      ? (channelById.get(focusedTask.channelId) ?? defaultChannel)
      : defaultChannel;

    setPosting(true);
    const result = await createPost({
      environmentId,
      input: {
        projectId,
        ...(targetChannel ? { channelId: targetChannel.id } : { channelName: "general" }),
        ...(focusedTask ? { taskId: focusedTask.id } : {}),
        kind: postKind,
        body: trimmed,
        ...(mentions.length > 0 ? { mentions } : {}),
      },
    });
    setPosting(false);
    if (result._tag === "Success") {
      setPostBody("");
    } else {
      Dialog.alert(
        gt("Failed to post message"),
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  return (
    <View className="flex-1 bg-screen">
      <View className="border-b border-border-subtle py-2">
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerClassName="gap-1.5 px-4"
        >
          <Chip
            label={gt("All", { $context: "board channel filter" })}
            size="small"
            selected={selectedChannelId === null}
            onPress={() => {
              setSelectedChannelId(null);
              setFocusedTaskId(null);
            }}
          />
          {snapshot.channels.map((channel) => (
            <Chip
              key={channel.id}
              label={`#${channel.name}`}
              size="small"
              selected={selectedChannelId === channel.id}
              onPress={() => {
                setSelectedChannelId(channel.id);
                setFocusedTaskId(null);
              }}
            />
          ))}
        </ScrollView>
      </View>

      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-4 px-4 py-3 pb-10"
        keyboardShouldPersistTaps="handled"
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerClassName="gap-1.5"
        >
          {BOARD_TASK_STATUS_FILTERS.map((filter) => (
            <Chip
              key={filter.value}
              label={resolveMessage(filter.label)}
              size="small"
              selected={statusFilter === filter.value}
              onPress={() => setStatusFilter(filter.value)}
            />
          ))}
        </ScrollView>

        <View className="gap-2.5">
          <View className="flex-row items-center justify-between">
            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              {gt("Tasks ({count})", { count: filteredTasks.length })}
            </Text>
            {focusedTask ? (
              <Chip
                label={gt("Clear #{seq} filter", { seq: focusedTask.seq })}
                icon="xmark"
                size="small"
                onPress={() => setFocusedTaskId(null)}
              />
            ) : null}
          </View>

          {filteredTasks.length === 0 ? (
            <View className="rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-foreground-muted">
                <T>No tasks match the current channel and status filter.</T>
              </Text>
            </View>
          ) : (
            filteredTasks.map((task) => {
              const isFocused = focusedTaskId === task.id;
              const isBusy = busyTaskId === task.id;
              const canCompleteOrFail =
                canOperateTasks &&
                task.status !== "completed" &&
                task.status !== "failed" &&
                task.status !== "canceled";
              const canRelease = canOperateTasks && task.status === "claimed";

              return (
                <View
                  key={task.id}
                  className={
                    isFocused
                      ? "gap-2.5 rounded-2xl border border-primary bg-card p-3.5"
                      : "gap-2.5 rounded-2xl border border-border-subtle bg-card p-3.5"
                  }
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt("Focus task #{seq}: {title}", {
                      seq: task.seq,
                      title: task.title,
                    })}
                    onPress={() => setFocusedTaskId(isFocused ? null : task.id)}
                    className="gap-1.5"
                  >
                    <View className="flex-row flex-wrap items-center gap-1.5">
                      <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
                        #{task.seq}
                      </Text>
                      <StatusPill {...taskStatusTone(task.status, resolveMessage)} size="compact" />
                      {task.priority > 0 ? (
                        <View className="rounded-full bg-subtle px-2 py-0.5">
                          <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                            {gt("P{priority}", { priority: task.priority })}
                          </Text>
                        </View>
                      ) : null}
                    </View>

                    <Text textRole="footnote" className="font-t3-semibold text-foreground">
                      {task.title}
                    </Text>
                  </Pressable>

                  {task.description.trim().length > 0 ? (
                    <ProjectHubMarkdown
                      environmentId={environmentId}
                      markdown={task.description}
                      compact
                      onOpenThreadLink={props.onSelectThread}
                    />
                  ) : null}

                  {task.labels.length > 0 || task.dependsOn.length > 0 ? (
                    <View className="flex-row flex-wrap gap-1.5">
                      {task.dependsOn.map((depId) => {
                        const depTask = taskById.get(depId);
                        const depLabel = depTask
                          ? `#${depTask.seq} (${depTask.status})`
                          : depId.slice(0, 8);
                        return (
                          <View
                            key={depId}
                            className="flex-row items-center gap-1 rounded-full bg-subtle px-2 py-0.5"
                          >
                            <SymbolView
                              name="link"
                              size={11}
                              tintColorClassName="accent-foreground-muted"
                            />
                            <Text textRole="micro" className="text-foreground-muted">
                              {depLabel}
                            </Text>
                          </View>
                        );
                      })}
                      {task.labels.map((label) => (
                        <View
                          key={label}
                          className="flex-row items-center gap-1 rounded-full bg-subtle px-2 py-0.5"
                        >
                          <SymbolView
                            name="tag"
                            size={11}
                            tintColorClassName="accent-foreground-muted"
                          />
                          <Text textRole="micro" className="text-foreground-muted">
                            {label}
                          </Text>
                        </View>
                      ))}
                    </View>
                  ) : null}

                  <View className="flex-row flex-wrap items-center gap-2 pt-0.5">
                    {task.claimedByThreadId ? (
                      <Chip
                        label={gt("Open worker thread")}
                        icon="robot"
                        size="small"
                        selected
                        onPress={() => props.onSelectThread(task.claimedByThreadId!)}
                      />
                    ) : null}
                    {task.resultArtifactIds.map((artifactId) => (
                      <Chip
                        key={artifactId}
                        label={gt("Artifact")}
                        icon="cube"
                        size="small"
                        onPress={() => props.onOpenArtifact(artifactId)}
                      />
                    ))}
                    {canCompleteOrFail ? (
                      <>
                        <Chip
                          label={gt("Complete")}
                          icon="checkmark.circle"
                          size="small"
                          disabled={isBusy}
                          onPress={() => void handleTaskAction(task.id, "complete")}
                        />
                        <Chip
                          label={gt("Fail")}
                          icon="xmark.circle.fill"
                          size="small"
                          disabled={isBusy}
                          onPress={() => void handleTaskAction(task.id, "fail")}
                        />
                      </>
                    ) : null}
                    {canRelease ? (
                      <Chip
                        label={gt("Release")}
                        icon="arrow.uturn.backward"
                        size="small"
                        disabled={isBusy}
                        onPress={() => void handleTaskAction(task.id, "release")}
                      />
                    ) : null}
                  </View>
                </View>
              );
            })
          )}
        </View>

        <View className="gap-2.5">
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            {focusedTask ? (
              <T>
                Discussion for #<Var>{focusedTask.seq}</Var> (<Var>{filteredPosts.length}</Var>)
              </T>
            ) : activeChannel ? (
              <T>
                #<Var>{activeChannel.name}</Var> posts (<Var>{filteredPosts.length}</Var>)
              </T>
            ) : (
              <T>
                Recent posts (<Var>{filteredPosts.length}</Var>)
              </T>
            )}
          </Text>

          {filteredPosts.length === 0 ? (
            <View className="rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-foreground-muted">
                <T>No posts here yet. Mention @coordinator below to wake the coordinator.</T>
              </Text>
            </View>
          ) : (
            filteredPosts.map((post) => {
              const postChannel = channelById.get(post.channelId);
              return (
                <View
                  key={post.id}
                  className="gap-2 rounded-2xl border border-border-subtle bg-card p-3.5"
                >
                  <View className="flex-row flex-wrap items-center justify-between gap-2">
                    <View className="flex-row flex-wrap items-center gap-1.5">
                      <Text textRole="label" className="font-t3-semibold text-foreground">
                        {post.authorLabel}
                      </Text>
                      <View className="rounded-full bg-subtle px-2 py-0.5">
                        <Text textRole="micro" className="text-foreground-muted">
                          {post.kind}
                        </Text>
                      </View>
                      {postChannel && !activeChannel ? (
                        <Text textRole="caption" className="text-foreground-muted">
                          #{postChannel.name}
                        </Text>
                      ) : null}
                    </View>
                    <Text textRole="caption" className="text-foreground-muted">
                      {formatHubTimestamp(post.createdAt, resolveMessage)}
                    </Text>
                  </View>

                  <ProjectHubMarkdown
                    environmentId={environmentId}
                    markdown={post.body}
                    compact
                    onOpenThreadLink={props.onSelectThread}
                  />

                  {post.authorThreadId || post.artifactIds.length > 0 ? (
                    <View className="flex-row flex-wrap gap-1.5 pt-0.5">
                      {post.authorThreadId ? (
                        <Chip
                          label={gt("View thread")}
                          icon="bubble.left"
                          size="small"
                          onPress={() => props.onSelectThread(post.authorThreadId!)}
                        />
                      ) : null}
                      {post.artifactIds.map((artifactId) => (
                        <Chip
                          key={artifactId}
                          label={gt("Artifact")}
                          icon="cube"
                          size="small"
                          onPress={() => props.onOpenArtifact(artifactId)}
                        />
                      ))}
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </View>

        {canPost ? (
          <View className="gap-2.5 rounded-2xl border border-border-subtle bg-card p-3.5">
            <View className="flex-row items-center justify-between gap-2">
              <Text textRole="label" className="font-t3-semibold text-foreground">
                {focusedTask ? (
                  <T>
                    Reply on #<Var>{focusedTask.seq}</Var>
                  </T>
                ) : (
                  <T>
                    Post to #<Var>{defaultChannel?.name ?? "general"}</Var>
                  </T>
                )}
              </Text>
              <Chip
                label="@coordinator"
                icon="robot"
                size="small"
                onPress={handleInsertCoordinatorMention}
              />
            </View>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerClassName="gap-1.5"
            >
              {BOARD_POST_KINDS.map((kind) => (
                <Chip
                  key={kind.value}
                  label={resolveMessage(kind.label)}
                  size="small"
                  selected={postKind === kind.value}
                  onPress={() => setPostKind(kind.value)}
                />
              ))}
            </ScrollView>

            <AppTextInput
              accessibilityLabel={gt("Board post message")}
              multiline
              numberOfLines={3}
              value={postBody}
              onChangeText={setPostBody}
              placeholder={gt("Write a Markdown note… Mention @coordinator to wake it.")}
              textAlignVertical="top"
              className="min-h-20"
            />

            <View className="flex-row justify-end">
              <Button
                label={posting ? gt("Posting…") : gt("Post")}
                icon="arrow.up.circle"
                tone="primary"
                size="compact"
                disabled={posting || postBody.trim().length === 0}
                loading={posting}
                onPress={() => void handlePostSubmit()}
              />
            </View>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}
