import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectArtifactContent,
  ProjectArtifactKind,
  ProjectArtifactVersion,
  ProjectHubSnapshot,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useContext, useEffect, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppActivityIndicator } from "../ui/AppActivityIndicator";
import { SymbolView } from "../ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { ProjectHubMarkdown } from "./ProjectHubMarkdown";
import { shouldReloadArtifactVersion } from "./projectHubRequestState";
import {
  ARTIFACT_KIND_FILTERS,
  artifactKindLabel,
  formatByteSize,
  formatHubTimestamp,
  formatJsonContent,
} from "./projectHubUtils";

type ArtifactKindFilter = "all" | ProjectArtifactKind;

export function ProjectHubArtifactsTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
  readonly requestedArtifactId?: string | null;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);
  const { environmentId, projectId, snapshot } = props;

  const activeArtifacts = [...snapshot.artifacts]
    .filter((artifact) => artifact.archivedAt === null)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

  const [filterText, setFilterText] = useState("");
  const [kindFilter, setKindFilter] = useState<ArtifactKindFilter>("all");
  const [syncedRequestedArtifactId, setSyncedRequestedArtifactId] = useState(
    props.requestedArtifactId ?? null,
  );
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(
    () => props.requestedArtifactId ?? null,
  );
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [requestNonce, setRequestNonce] = useState(0);
  const [rawView, setRawView] = useState(false);

  const [loaded, setLoaded] = useState<ProjectArtifactContent | null>(null);
  const [versions, setVersions] = useState<ReadonlyArray<ProjectArtifactVersion>>([]);
  const [resolvedNonce, setResolvedNonce] = useState(-1);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pinning, setPinning] = useState(false);

  const nextRequestedArtifactId = props.requestedArtifactId ?? null;
  if (syncedRequestedArtifactId !== nextRequestedArtifactId) {
    setSyncedRequestedArtifactId(nextRequestedArtifactId);
    if (nextRequestedArtifactId !== null) {
      setSelectedArtifactId(nextRequestedArtifactId);
      setSelectedVersion(null);
      setRawView(false);
      setLoadError(null);
      setRequestNonce((prev) => prev + 1);
    }
  }

  const canPin = useAtomValue(
    serverEnvironment.projectHubArtifactPin.permissionAtom(environmentId),
  );
  const pinArtifact = useAtomCommand(serverEnvironment.projectHubArtifactPin, {
    reportFailure: false,
  });

  const loadingContent = selectedArtifactId !== null && resolvedNonce !== requestNonce;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads the selected artifact content and version history from server RPCs.
  useEffect(() => {
    if (selectedArtifactId === null) return;
    let cancelled = false;
    const expectedNonce = requestNonce;
    void (async () => {
      const [contentResult, historyResult] = await Promise.all([
        runAtomCommand(
          registry,
          serverEnvironment.projectHubArtifactRead,
          {
            environmentId,
            input: {
              projectId,
              artifactIdOrSlug: selectedArtifactId,
              ...(selectedVersion !== null ? { version: selectedVersion } : {}),
            },
          },
          { reportFailure: false },
        ),
        runAtomCommand(
          registry,
          serverEnvironment.projectHubArtifactHistory,
          {
            environmentId,
            input: { projectId, artifactId: selectedArtifactId },
          },
          { reportFailure: false },
        ),
      ]);
      if (cancelled) return;
      if (contentResult._tag === "Success") {
        setLoaded(contentResult.value);
        setLoadError(null);
      } else {
        setLoaded(null);
        setLoadError(formatEnvironmentQueryError(contentResult.cause));
      }
      if (historyResult._tag === "Success") {
        setVersions(historyResult.value.versions);
      }
      setResolvedNonce(expectedNonce);
    })();
    return () => {
      cancelled = true;
    };
  }, [registry, environmentId, projectId, selectedArtifactId, selectedVersion, requestNonce]);

  const handleSelectArtifact = (artifactId: string) => {
    setLoadError(null);
    setSelectedArtifactId(artifactId);
    setSelectedVersion(null);
    setRawView(false);
    setRequestNonce((prev) => prev + 1);
  };

  const handleSelectVersion = (targetVersion: number, activeVersion: number | null) => {
    if (
      !shouldReloadArtifactVersion({
        activeVersion,
        targetVersion,
        hasLoadedVersion: loaded !== null,
        hasError: loadError !== null,
      })
    ) {
      return;
    }
    setLoadError(null);
    setSelectedVersion(targetVersion);
    setRequestNonce((prev) => prev + 1);
  };

  const handleRetryLoad = () => {
    if (selectedArtifactId === null) return;
    setLoadError(null);
    setRequestNonce((prev) => prev + 1);
  };

  const handleTogglePin = async () => {
    const meta =
      (selectedArtifactId
        ? activeArtifacts.find((artifact) => artifact.id === selectedArtifactId)
        : null) ?? loaded?.artifact;
    if (!meta || pinning) return;
    setPinning(true);
    const result = await pinArtifact({
      environmentId,
      input: {
        projectId,
        artifactId: meta.id,
        pinned: !meta.pinned,
      },
    });
    setPinning(false);
    if (result._tag === "Success") {
      setLoaded((prev) =>
        prev && prev.artifact.id === result.value.id ? { ...prev, artifact: result.value } : prev,
      );
    } else {
      Dialog.alert(
        gt("Failed to update pin state"),
        formatEnvironmentQueryError(result.cause, resolveMessage),
      );
    }
  };

  const normalizedFilter = filterText.trim().toLowerCase();
  const filteredArtifacts = activeArtifacts.filter((artifact) => {
    if (kindFilter !== "all" && artifact.kind !== kindFilter) return false;
    if (normalizedFilter.length === 0) return true;
    return (
      artifact.title.toLowerCase().includes(normalizedFilter) ||
      artifact.slug.toLowerCase().includes(normalizedFilter) ||
      artifact.summary.toLowerCase().includes(normalizedFilter) ||
      artifact.tags.some((tag) => tag.toLowerCase().includes(normalizedFilter))
    );
  });

  if (selectedArtifactId !== null) {
    const selectedMeta =
      activeArtifacts.find((artifact) => artifact.id === selectedArtifactId) ?? loaded?.artifact;
    const isMarkdown = (loaded?.artifact.kind ?? selectedMeta?.kind) === "markdown";
    const isJson = (loaded?.artifact.kind ?? selectedMeta?.kind) === "json";
    const activeVersion =
      selectedVersion ?? loaded?.version.version ?? selectedMeta?.currentVersion ?? null;

    return (
      <View className="flex-1 bg-screen">
        <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
          <Chip
            label={gt("All artifacts")}
            icon="chevron.left"
            size="small"
            onPress={() => {
              setSelectedArtifactId(null);
              setSelectedVersion(null);
              setLoaded(null);
              setVersions([]);
              setLoadError(null);
            }}
          />
          <View className="flex-row items-center gap-1.5">
            {isMarkdown ? (
              <Chip
                label={rawView ? gt("Preview") : gt("Raw")}
                icon={rawView ? "eye" : "chevron.left.forwardslash.chevron.right"}
                size="small"
                onPress={() => setRawView((prev) => !prev)}
              />
            ) : null}
            {canPin && selectedMeta ? (
              <Chip
                label={selectedMeta.pinned ? gt("Unpin") : gt("Pin")}
                icon={selectedMeta.pinned ? "pin.slash" : "pin"}
                size="small"
                selected={selectedMeta.pinned}
                disabled={pinning}
                onPress={() => void handleTogglePin()}
              />
            ) : null}
          </View>
        </View>

        <ScrollView className="flex-1" contentContainerClassName="gap-3 px-4 py-4 pb-10">
          {selectedMeta ? (
            <View className="gap-2 rounded-2xl border border-border-subtle bg-card p-4">
              <View className="flex-row flex-wrap items-center gap-1.5">
                {selectedMeta.pinned ? (
                  <SymbolView name="pin" size={14} tintColorClassName="accent-primary-text" />
                ) : null}
                <View className="rounded-full bg-update px-2 py-0.5">
                  <Text textRole="micro" className="font-t3-semibold text-update-foreground">
                    {artifactKindLabel(selectedMeta.kind, resolveMessage)}
                  </Text>
                </View>
                <View className="rounded-full bg-subtle px-2 py-0.5">
                  <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                    {gt("v{version}", {
                      version: loaded?.version.version ?? selectedMeta.currentVersion,
                    })}
                  </Text>
                </View>
              </View>

              <Text textRole="headline" className="font-t3-semibold text-foreground">
                {selectedMeta.title}
              </Text>
              {selectedMeta.summary.trim().length > 0 ? (
                <Text textRole="label" className="text-foreground-muted">
                  {selectedMeta.summary}
                </Text>
              ) : null}
              <Text textRole="caption" className="text-foreground-muted">
                {gt("{slug} · {when}", {
                  slug: selectedMeta.slug,
                  when: formatHubTimestamp(
                    loaded?.version.createdAt ?? selectedMeta.updatedAt,
                    resolveMessage,
                  ),
                })}
                {loaded ? ` · ${formatByteSize(loaded.version.byteSize)}` : ""}
              </Text>

              {versions.length > 1 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerClassName="gap-1.5 pt-1"
                >
                  {versions.map((ver) => {
                    const active = activeVersion === ver.version;
                    return (
                      <Chip
                        key={ver.id}
                        label={gt("v{version}", { version: ver.version })}
                        size="small"
                        selected={active}
                        onPress={() => handleSelectVersion(ver.version, activeVersion)}
                      />
                    );
                  })}
                </ScrollView>
              ) : null}
            </View>
          ) : null}

          {loadingContent ? (
            <View className="items-center justify-center py-8">
              <AppActivityIndicator colorClassName="accent-icon-muted" />
            </View>
          ) : loadError ? (
            <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-danger-foreground">
                {loadError}
              </Text>
              <View className="flex-row justify-start">
                <Button
                  label={gt("Retry")}
                  icon="arrow.clockwise"
                  tone="secondary"
                  size="compact"
                  onPress={handleRetryLoad}
                />
              </View>
            </View>
          ) : loaded ? (
            <View className="rounded-2xl border border-border-subtle bg-card p-4">
              {isMarkdown && !rawView ? (
                <ProjectHubMarkdown
                  environmentId={environmentId}
                  markdown={loaded.content}
                  onOpenThreadLink={props.onOpenThread}
                />
              ) : (
                <ScrollView horizontal showsHorizontalScrollIndicator>
                  <Text textRole="caption" selectable className="font-mono text-foreground">
                    {isJson ? formatJsonContent(loaded.content) : loaded.content}
                  </Text>
                </ScrollView>
              )}
            </View>
          ) : null}
        </ScrollView>
      </View>
    );
  }

  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentContainerClassName="gap-3 px-4 py-3 pb-10"
      keyboardShouldPersistTaps="handled"
    >
      <AppTextInput
        accessibilityLabel={gt("Filter artifacts")}
        value={filterText}
        onChangeText={setFilterText}
        placeholder={gt("Filter by title, slug, or tag…")}
        className="min-h-11 py-2"
      />

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="gap-1.5"
      >
        {ARTIFACT_KIND_FILTERS.map((filter) => (
          <Chip
            key={filter.value}
            label={resolveMessage(filter.label)}
            size="small"
            selected={kindFilter === filter.value}
            onPress={() => setKindFilter(filter.value)}
          />
        ))}
      </ScrollView>

      <Text textRole="label" className="font-t3-semibold text-foreground">
        {gt("Artifacts ({count})", { count: filteredArtifacts.length })}
      </Text>

      {filteredArtifacts.length === 0 ? (
        <View className="rounded-2xl border border-border-subtle bg-card p-4">
          <Text textRole="footnote" className="text-foreground-muted">
            <T>No artifacts match the current filter.</T>
          </Text>
        </View>
      ) : (
        filteredArtifacts.map((artifact) => (
          <Pressable
            key={artifact.id}
            accessibilityRole="button"
            accessibilityLabel={gt("Open artifact {title}", { title: artifact.title })}
            onPress={() => handleSelectArtifact(artifact.id)}
            className="gap-2 rounded-2xl border border-border-subtle bg-card p-3.5 active:opacity-75"
          >
            <View className="flex-row items-center justify-between gap-2">
              <View className="flex-row flex-wrap items-center gap-1.5">
                {artifact.pinned ? (
                  <SymbolView name="pin" size={14} tintColorClassName="accent-primary-text" />
                ) : null}
                <View className="rounded-full bg-update px-2 py-0.5">
                  <Text textRole="micro" className="font-t3-semibold text-update-foreground">
                    {artifactKindLabel(artifact.kind, resolveMessage)}
                  </Text>
                </View>
                <View className="rounded-full bg-subtle px-2 py-0.5">
                  <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                    {gt("v{version}", { version: artifact.currentVersion })}
                  </Text>
                </View>
              </View>
              <Text textRole="caption" className="text-foreground-muted">
                {formatHubTimestamp(artifact.updatedAt, resolveMessage)}
              </Text>
            </View>

            <Text textRole="footnote" className="font-t3-semibold text-foreground">
              {artifact.title}
            </Text>

            {artifact.summary.trim().length > 0 ? (
              <Text textRole="label" numberOfLines={2} className="text-foreground-muted">
                {artifact.summary}
              </Text>
            ) : null}

            {artifact.tags.length > 0 ? (
              <View className="flex-row flex-wrap gap-1.5">
                {artifact.tags.map((tag) => (
                  <View key={tag} className="rounded-full bg-subtle px-2 py-0.5">
                    <Text textRole="micro" className="text-foreground-muted">
                      {tag}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </Pressable>
        ))
      )}
    </ScrollView>
  );
}
