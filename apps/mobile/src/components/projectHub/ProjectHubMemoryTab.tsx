import { RegistryContext } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectHubSnapshot,
  ProjectId,
  ProjectMemoryFile,
  ProjectMemorySearchHit,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react-native";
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
import { ProjectHubMarkdown } from "./ProjectHubMarkdown";
import { formatByteSize, formatHubTimestamp } from "./projectHubUtils";

export function ProjectHubMemoryTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: ProjectHubSnapshot;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);
  const { environmentId, projectId, snapshot } = props;

  const sortedFiles = [...snapshot.memoryFiles].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return a.relPath.localeCompare(b.relPath);
  });

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loadedFile, setLoadedFile] = useState<ProjectMemoryFile | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<ReadonlyArray<ProjectMemorySearchHit> | null>(null);

  const searchMemory = useAtomCommand(serverEnvironment.projectHubMemorySearch, {
    reportFailure: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads the selected memory file content from the server RPC.
  useEffect(() => {
    if (selectedPath === null) return;
    let cancelled = false;
    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubMemoryRead,
        { environmentId, input: { projectId, relPath: selectedPath } },
        { reportFailure: false },
      );
      if (cancelled) return;
      if (result._tag === "Success") {
        setLoadedFile(result.value);
        setLoadError(null);
      } else {
        setLoadedFile(null);
        setLoadError(formatEnvironmentQueryError(result.cause));
      }
      setLoadingFile(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [registry, environmentId, projectId, selectedPath]);

  const handleSelectFile = (relPath: string) => {
    setLoadingFile(true);
    setLoadError(null);
    setSelectedPath(relPath);
  };

  const handleSearch = async () => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setSearchHits(null);
      return;
    }
    setSearching(true);
    const result = await searchMemory({
      environmentId,
      input: { projectId, query: trimmed, limit: 25 },
    });
    setSearching(false);
    if (result._tag === "Success") {
      setSearchHits(result.value.hits);
    } else {
      setSearchHits([]);
    }
  };

  const normalizedFilter = searchQuery.trim().toLowerCase();
  const visibleFiles =
    normalizedFilter.length === 0
      ? sortedFiles
      : sortedFiles.filter(
          (file) =>
            file.relPath.toLowerCase().includes(normalizedFilter) ||
            file.summary.toLowerCase().includes(normalizedFilter),
        );

  if (selectedPath !== null) {
    const selectedMeta = sortedFiles.find((file) => file.relPath === selectedPath) ?? null;
    return (
      <View className="flex-1 bg-screen">
        <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
          <Chip
            label={gt("All files")}
            icon="chevron.left"
            size="small"
            onPress={() => {
              setSelectedPath(null);
              setLoadedFile(null);
              setLoadError(null);
            }}
          />
          <Text
            textRole="caption"
            numberOfLines={1}
            className="min-w-0 flex-1 text-right font-t3-semibold text-foreground-muted"
          >
            {selectedPath}
          </Text>
        </View>

        <ScrollView className="flex-1" contentContainerClassName="gap-3 px-4 py-4 pb-10">
          <View className="gap-1.5 rounded-2xl border border-border-subtle bg-card p-4">
            <View className="flex-row flex-wrap items-center gap-2">
              {selectedMeta?.pinned || loadedFile?.pinned ? (
                <SymbolView name="pin" size={14} tintColorClassName="accent-primary-text" />
              ) : null}
              <Text textRole="footnote" className="font-t3-semibold text-foreground" selectable>
                {selectedPath}
              </Text>
              {loadedFile ? (
                <View className="rounded-full bg-subtle px-2 py-0.5">
                  <Text textRole="micro" className="font-t3-semibold text-foreground-muted">
                    {gt("r{revision}", { revision: loadedFile.revision })}
                  </Text>
                </View>
              ) : null}
            </View>
            {loadedFile?.summary || selectedMeta?.summary ? (
              <Text textRole="label" className="text-foreground-muted">
                {loadedFile?.summary || selectedMeta?.summary}
              </Text>
            ) : null}
            {loadedFile ? (
              <Text textRole="caption" className="text-foreground-muted">
                {gt("Updated {when} · {size}", {
                  when: formatHubTimestamp(loadedFile.updatedAt, resolveMessage),
                  size: formatByteSize(loadedFile.byteSize),
                })}
              </Text>
            ) : null}
          </View>

          {loadingFile ? (
            <View className="items-center justify-center py-8">
              <AppActivityIndicator colorClassName="accent-icon-muted" />
            </View>
          ) : loadError ? (
            <View className="rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-danger-foreground">
                {loadError}
              </Text>
            </View>
          ) : loadedFile ? (
            <View className="rounded-2xl border border-border-subtle bg-card p-4">
              {loadedFile.content.trim().length > 0 ? (
                <ProjectHubMarkdown
                  environmentId={environmentId}
                  markdown={loadedFile.content}
                  onOpenThreadLink={props.onOpenThread}
                />
              ) : (
                <Text textRole="footnote" className="text-foreground-muted">
                  <T>This memory file is currently empty.</T>
                </Text>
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
      <View className="flex-row items-center gap-2">
        <AppTextInput
          accessibilityLabel={gt("Search project memory")}
          value={searchQuery}
          onChangeText={(value) => {
            setSearchQuery(value);
            if (value.trim().length === 0) setSearchHits(null);
          }}
          onSubmitEditing={() => void handleSearch()}
          returnKeyType="search"
          placeholder={gt("Search memory files…")}
          className="min-h-11 min-w-0 flex-1 py-2"
        />
        <Button
          label={searching ? gt("…") : gt("Search")}
          icon="magnifyingglass"
          tone="secondary"
          size="compact"
          disabled={searching || searchQuery.trim().length === 0}
          loading={searching}
          onPress={() => void handleSearch()}
        />
      </View>

      {searchHits !== null ? (
        <View className="gap-2">
          <View className="flex-row items-center justify-between">
            <Text textRole="label" className="font-t3-semibold text-foreground">
              <T>
                Search matches (<Var>{searchHits.length}</Var>)
              </T>
            </Text>
            <Chip
              label={gt("Clear")}
              icon="xmark"
              size="small"
              onPress={() => {
                setSearchQuery("");
                setSearchHits(null);
              }}
            />
          </View>
          {searchHits.length === 0 ? (
            <View className="rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-foreground-muted">
                <T>No memory files matched that search.</T>
              </Text>
            </View>
          ) : (
            searchHits.map((hit) => (
              <Pressable
                key={`${hit.relPath}:${hit.revision}`}
                accessibilityRole="button"
                accessibilityLabel={gt("Open memory file {path}", { path: hit.relPath })}
                onPress={() => handleSelectFile(hit.relPath)}
                className="gap-1.5 rounded-2xl border border-border-subtle bg-card p-3.5 active:opacity-75"
              >
                <View className="flex-row items-center justify-between gap-2">
                  <Text textRole="footnote" className="font-t3-semibold text-foreground">
                    {hit.relPath}
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    {gt("r{revision}", { revision: hit.revision })}
                  </Text>
                </View>
                <Text textRole="label" numberOfLines={3} className="text-foreground-muted">
                  {hit.snippet}
                </Text>
              </Pressable>
            ))
          )}
        </View>
      ) : null}

      <View className="gap-2">
        <Text textRole="label" className="font-t3-semibold text-foreground">
          {gt("Memory files ({count})", { count: visibleFiles.length })}
        </Text>
        {visibleFiles.length === 0 ? (
          <View className="rounded-2xl border border-border-subtle bg-card p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              <T>No memory files yet.</T>
            </Text>
          </View>
        ) : (
          visibleFiles.map((file) => (
            <Pressable
              key={file.relPath}
              accessibilityRole="button"
              accessibilityLabel={gt("Open memory file {path}", { path: file.relPath })}
              onPress={() => handleSelectFile(file.relPath)}
              className="gap-1.5 rounded-2xl border border-border-subtle bg-card p-3.5 active:opacity-75"
            >
              <View className="flex-row items-center justify-between gap-2">
                <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                  <SymbolView
                    name={file.pinned ? "pin" : "doc.text"}
                    size={15}
                    tintColorClassName={
                      file.pinned ? "accent-primary-text" : "accent-foreground-muted"
                    }
                  />
                  <Text
                    textRole="footnote"
                    numberOfLines={1}
                    className="min-w-0 flex-1 font-t3-semibold text-foreground"
                  >
                    {file.relPath}
                  </Text>
                </View>
                <View className="flex-row items-center gap-1.5">
                  <Text textRole="caption" className="text-foreground-muted">
                    {gt("r{revision}", { revision: file.revision })}
                  </Text>
                  <SymbolView
                    name="chevron.right"
                    size={13}
                    tintColorClassName="accent-foreground-muted"
                  />
                </View>
              </View>
              {file.summary.trim().length > 0 ? (
                <Text textRole="label" numberOfLines={2} className="text-foreground-muted">
                  {file.summary}
                </Text>
              ) : null}
              <Text textRole="caption" className="text-foreground-muted">
                {gt("{size} · {when}", {
                  size: formatByteSize(file.byteSize),
                  when: formatHubTimestamp(file.updatedAt, resolveMessage),
                })}
              </Text>
            </Pressable>
          ))
        )}
      </View>
    </ScrollView>
  );
}
