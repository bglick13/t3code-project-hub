import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  isShareableArtifactKind,
  parseShareGrantInput,
  type ActiveShareAccessMode,
  type ArtifactShareGrant,
  type ArtifactShareSecretWarning,
  type ArtifactShareSummary,
  type EnvironmentId,
  type ProjectArtifactMeta,
  type ProjectId,
  type ShareRole,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { Modal, ScrollView, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { m } from "../../i18n/messages";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppActivityIndicator } from "../ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../ui/AppText";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import * as Dialog from "../ui/Dialog";
import { ThemedSwitch } from "../ui/ThemedSwitch";

export interface ArtifactShareModalProps {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly artifact: ProjectArtifactMeta;
  readonly share: ArtifactShareSummary | null;
  readonly relayConnected: boolean;
  readonly isStudioHtml?: boolean | undefined;
  readonly studioDeclaredSlugs?: ReadonlyArray<string> | undefined;
  readonly studioInspectedVersion?: number | null | undefined;
  readonly viewingVersion?: number | undefined;
  readonly onShareChanged: (artifactId: string, share: ArtifactShareSummary | null) => void;
}

type PendingSecretAction =
  | { readonly kind: "publish"; readonly snapshotSha256: string }
  | {
      readonly kind: "update";
      readonly republishSnapshot: boolean;
      readonly snapshotSha256: string;
    };

type StudioFreezeConsent = {
  readonly version: number;
  readonly sourceSignature: string;
};

function grantsEqual(
  a: ReadonlyArray<ArtifactShareGrant>,
  b: ReadonlyArray<ArtifactShareGrant>,
): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (entry, index) =>
      entry.grantType === b[index]?.grantType &&
      entry.principal === b[index]?.principal &&
      entry.role === b[index]?.role,
  );
}

function shareSummarySignature(share: ArtifactShareSummary | null): string {
  if (share === null) return "none";
  const grantKey = share.grants
    .map((entry) => `${entry.grantType}:${entry.principal}:${entry.role}`)
    .join(",");
  return `${share.shareId}:${share.updatedAt}:${share.accessMode}:${share.defaultRole}:${share.showOwnerName ? "1" : "0"}:${grantKey}`;
}

export function ArtifactShareModal(props: ArtifactShareModalProps) {
  return <ArtifactShareModalInner key={props.artifact.id} {...props} />;
}

function ArtifactShareModalInner({
  visible,
  onClose,
  environmentId,
  projectId,
  artifact,
  share,
  relayConnected,
  isStudioHtml = false,
  studioDeclaredSlugs = [],
  studioInspectedVersion,
  viewingVersion,
  onShareChanged,
}: ArtifactShareModalProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const registry = useContext(RegistryContext);
  const insets = useSafeAreaInsets();

  const canReadShare = useAtomValue(
    serverEnvironment.projectHubArtifactShareGet.permissionAtom(environmentId),
  );
  const canManageShare = useAtomValue(
    serverEnvironment.projectHubArtifactSharePublish.permissionAtom(environmentId),
  );

  const publishShareCmd = useAtomCommand(serverEnvironment.projectHubArtifactSharePublish, {
    reportFailure: false,
  });
  const updateShareCmd = useAtomCommand(serverEnvironment.projectHubArtifactShareUpdate, {
    reportFailure: false,
  });
  const rotateShareCmd = useAtomCommand(serverEnvironment.projectHubArtifactShareRotate, {
    reportFailure: false,
  });
  const revokeShareCmd = useAtomCommand(serverEnvironment.projectHubArtifactShareRevoke, {
    reportFailure: false,
  });

  const shareSignature = shareSummarySignature(share);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [liveRelayConnected, setLiveRelayConnected] = useState(relayConnected);
  const [syncedRelayConnected, setSyncedRelayConnected] = useState(relayConnected);
  const [syncedShareSignature, setSyncedShareSignature] = useState(shareSignature);
  const [isDirty, setIsDirty] = useState(false);
  const [syncedVisible, setSyncedVisible] = useState(visible);
  const dirtyRef = useRef(false);
  const visibleRef = useRef(visible);
  const refreshSeqRef = useRef(0);

  const [accessMode, setAccessMode] = useState<ActiveShareAccessMode>(
    share?.accessMode ?? "email_list",
  );
  const [defaultRole, setDefaultRole] = useState<ShareRole>(share?.defaultRole ?? "viewer");
  const [grants, setGrants] = useState<ReadonlyArray<ArtifactShareGrant>>(share?.grants ?? []);
  const [showOwnerName, setShowOwnerName] = useState<boolean>(share?.showOwnerName ?? false);
  const [freezeConsent, setFreezeConsent] = useState<StudioFreezeConsent | null>(null);
  const [freezeToggledKey, setFreezeToggledKey] = useState<string | null>(null);
  const [grantInput, setGrantInput] = useState("");
  const [grantRole, setGrantRole] = useState<ShareRole>("viewer");
  const [grantError, setGrantError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [secretWarnings, setSecretWarnings] = useState<ReadonlyArray<ArtifactShareSecretWarning>>(
    [],
  );
  const [pendingSecretAction, setPendingSecretAction] = useState<PendingSecretAction | null>(null);

  if (syncedRelayConnected !== relayConnected) {
    setSyncedRelayConnected(relayConnected);
    setLiveRelayConnected(relayConnected);
  }

  if (syncedShareSignature !== shareSignature) {
    setSyncedShareSignature(shareSignature);
    if (!isDirty) {
      setAccessMode(share?.accessMode ?? "email_list");
      setDefaultRole(share?.defaultRole ?? "viewer");
      setGrants(share?.grants ?? []);
      setShowOwnerName(share?.showOwnerName ?? false);
      if (share === null) {
        setFreezeConsent(null);
      }
      setFreezeToggledKey(null);
    }
  }

  if (syncedVisible !== visible) {
    setSyncedVisible(visible);
    if (visible) {
      if (share === null) {
        setFreezeConsent(null);
        setFreezeToggledKey(null);
      }
      if (canReadShare) {
        setLoadingStatus(true);
        setActionError(null);
      }
    } else {
      setLoadingStatus(false);
      setCopiedLink(false);
      setSecretWarnings([]);
      setPendingSecretAction(null);
      setActionError(null);
      setGrantError(null);
      if (share === null) {
        setFreezeConsent(null);
        setFreezeToggledKey(null);
      }
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads fresh share status from the server whenever the modal opens.
  useEffect(() => {
    visibleRef.current = visible;
    if (!visible || !canReadShare) {
      refreshSeqRef.current += 1;
      return;
    }
    const seq = ++refreshSeqRef.current;
    void (async () => {
      const result = await runAtomCommand(
        registry,
        serverEnvironment.projectHubArtifactShareGet,
        {
          environmentId,
          input: { projectId, artifactId: artifact.id },
        },
        { reportFailure: false },
      );
      if (seq !== refreshSeqRef.current || !visibleRef.current) return;
      if (result._tag === "Success") {
        setLiveRelayConnected(result.value.relayConnected);
        if (!dirtyRef.current) {
          dirtyRef.current = false;
          setIsDirty(false);
          setAccessMode(result.value.share?.accessMode ?? "email_list");
          setDefaultRole(result.value.share?.defaultRole ?? "viewer");
          setGrants(result.value.share?.grants ?? []);
          setShowOwnerName(result.value.share?.showOwnerName ?? false);
          setGrantInput("");
          setGrantError(null);
          if (result.value.share === null) {
            setFreezeConsent(null);
          }
          setFreezeToggledKey(null);
        }
        onShareChanged(artifact.id, result.value.share);
      } else {
        setActionError(
          formatEnvironmentQueryError(result.cause, m) || m(msg("Failed to load share status.")),
        );
      }
      setLoadingStatus(false);
    })();
  }, [artifact.id, canReadShare, environmentId, onShareChanged, projectId, registry, visible]);

  if (!canReadShare && !canManageShare) {
    return null;
  }

  const shareable = isShareableArtifactKind(artifact.kind);
  const resolvedStudioInspectedVersion =
    studioInspectedVersion === undefined
      ? isStudioHtml
        ? artifact.currentVersion
        : null
      : studioInspectedVersion;
  const isViewingOlderVersion =
    viewingVersion !== undefined && viewingVersion !== artifact.currentVersion;
  const canFreezeStudioDatasets =
    isStudioHtml &&
    studioDeclaredSlugs.length > 0 &&
    resolvedStudioInspectedVersion === artifact.currentVersion;
  const studioFreezeSourceSignature = studioDeclaredSlugs.join(",");
  const currentFreezeKey =
    canFreezeStudioDatasets && resolvedStudioInspectedVersion !== null
      ? `${resolvedStudioInspectedVersion}:${studioFreezeSourceSignature}`
      : null;
  const freezeConsentVersion =
    canFreezeStudioDatasets &&
    freezeConsent !== null &&
    freezeConsent.version === resolvedStudioInspectedVersion &&
    freezeConsent.version === artifact.currentVersion &&
    freezeConsent.sourceSignature === studioFreezeSourceSignature
      ? freezeConsent.version
      : null;
  const freezeStudioDatasets = freezeConsentVersion !== null;
  const freezeStudioToggled = currentFreezeKey !== null && freezeToggledKey === currentFreezeKey;
  const isOutdated = share !== null && artifact.currentVersion > share.publishedVersion;
  const hasConfigChanges =
    share !== null &&
    (accessMode !== share.accessMode ||
      defaultRole !== share.defaultRole ||
      showOwnerName !== share.showOwnerName ||
      freezeStudioToggled ||
      !grantsEqual(grants, share.grants));

  const markDirty = () => {
    dirtyRef.current = true;
    setIsDirty(true);
  };

  const syncDraftFromShare = (nextShare: ArtifactShareSummary | null) => {
    dirtyRef.current = false;
    setIsDirty(false);
    setAccessMode(nextShare?.accessMode ?? "email_list");
    setDefaultRole(nextShare?.defaultRole ?? "viewer");
    setGrants(nextShare?.grants ?? []);
    setShowOwnerName(nextShare?.showOwnerName ?? false);
    setGrantInput("");
    setGrantError(null);
    if (nextShare === null) {
      setFreezeConsent(null);
    }
    setFreezeToggledKey(null);
  };

  const handleCopyUrl = async (url: string) => {
    const ok = await tryCopyTextWithHaptic(url, { target: "share-link" });
    if (ok) {
      setCopiedLink(true);
    } else {
      Dialog.alert(gt`Copy failed`, gt`Failed to copy share link to the clipboard.`);
    }
  };

  const handleNativeShare = async (url: string) => {
    try {
      await Share.share({
        title: artifact.title,
        message: url,
        url,
      });
    } catch {
      Dialog.alert(gt`Share failed`, gt`Unable to open the system share sheet.`);
    }
  };

  const handleAddGrant = () => {
    setGrantError(null);
    const parsed = parseShareGrantInput(grantInput, grantRole);
    if (!parsed.ok) {
      setGrantError(
        parsed.reason === "consumer_webmail_domain"
          ? gt`Consumer webmail domains cannot be added as @domain wildcards. Invite exact email addresses instead.`
          : gt`Enter an email address (alice@acme.com) or company domain (@acme.com).`,
      );
      return;
    }
    const nextGrant = parsed.grant;
    markDirty();
    setGrants((prev) => {
      const exists = prev.some(
        (item) => item.grantType === nextGrant.grantType && item.principal === nextGrant.principal,
      );
      if (exists) {
        return prev.map((item) =>
          item.grantType === nextGrant.grantType && item.principal === nextGrant.principal
            ? nextGrant
            : item,
        );
      }
      return [...prev, nextGrant];
    });
    setGrantInput("");
  };

  const handleRemoveGrant = (target: ArtifactShareGrant) => {
    markDirty();
    setGrants((prev) =>
      prev.filter(
        (item) => !(item.grantType === target.grantType && item.principal === target.principal),
      ),
    );
  };

  const handleToggleGrantRole = (target: ArtifactShareGrant) => {
    markDirty();
    const nextRole: ShareRole = target.role === "commenter" ? "viewer" : "commenter";
    setGrants((prev) =>
      prev.map((item) =>
        item.grantType === target.grantType && item.principal === target.principal
          ? { ...item, role: nextRole }
          : item,
      ),
    );
  };

  const runPublish = async (acknowledgedSnapshotSha256?: string) => {
    setBusy(true);
    setActionError(null);
    const expectedArtifactVersion =
      freezeConsentVersion ?? resolvedStudioInspectedVersion ?? artifact.currentVersion;
    const result = await publishShareCmd({
      environmentId,
      input: {
        projectId,
        artifactId: artifact.id,
        accessMode,
        defaultRole,
        grants: [...grants],
        showOwnerName,
        expectedArtifactVersion,
        ...(freezeConsentVersion !== null ? { freezeStudioDatasets: true } : {}),
        ...(acknowledgedSnapshotSha256 ? { acknowledgedSnapshotSha256 } : {}),
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setActionError(
        formatEnvironmentQueryError(result.cause, resolveMessage) ||
          gt`Failed to create share link.`,
      );
      return;
    }
    if (result.value.status === "secret_warning") {
      setSecretWarnings(result.value.warnings);
      setPendingSecretAction({ kind: "publish", snapshotSha256: result.value.snapshotSha256 });
      return;
    }
    setSecretWarnings([]);
    setPendingSecretAction(null);
    syncDraftFromShare(result.value.share);
    onShareChanged(artifact.id, result.value.share);
  };

  const runUpdate = async (republishSnapshot: boolean, acknowledgedSnapshotSha256?: string) => {
    setBusy(true);
    setActionError(null);
    const expectedArtifactVersion =
      freezeConsentVersion ?? resolvedStudioInspectedVersion ?? artifact.currentVersion;
    const result = await updateShareCmd({
      environmentId,
      input: {
        projectId,
        artifactId: artifact.id,
        accessMode,
        defaultRole,
        grants: [...grants],
        showOwnerName,
        republishSnapshot,
        ...(republishSnapshot ? { expectedArtifactVersion } : {}),
        ...(republishSnapshot && canFreezeStudioDatasets
          ? { freezeStudioDatasets: freezeConsentVersion !== null }
          : {}),
        ...(acknowledgedSnapshotSha256 ? { acknowledgedSnapshotSha256 } : {}),
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setActionError(
        formatEnvironmentQueryError(result.cause, resolveMessage) || gt`Failed to update share.`,
      );
      return;
    }
    if (result.value.status === "secret_warning") {
      setSecretWarnings(result.value.warnings);
      setPendingSecretAction({
        kind: "update",
        republishSnapshot,
        snapshotSha256: result.value.snapshotSha256,
      });
      return;
    }
    setSecretWarnings([]);
    setPendingSecretAction(null);
    syncDraftFromShare(result.value.share);
    onShareChanged(artifact.id, result.value.share);
  };

  const handleRotate = async () => {
    setBusy(true);
    setActionError(null);
    const result = await rotateShareCmd({
      environmentId,
      input: { projectId, artifactId: artifact.id },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setActionError(
        formatEnvironmentQueryError(result.cause, resolveMessage) ||
          gt`Failed to rotate share link.`,
      );
      return;
    }
    setCopiedLink(false);
    onShareChanged(artifact.id, result.value.share);
  };

  const handleRevoke = async () => {
    setBusy(true);
    setActionError(null);
    const result = await revokeShareCmd({
      environmentId,
      input: { projectId, artifactId: artifact.id },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setActionError(
        formatEnvironmentQueryError(result.cause, resolveMessage) ||
          gt`Failed to revoke share link.`,
      );
      return;
    }
    setCopiedLink(false);
    syncDraftFromShare(null);
    onShareChanged(artifact.id, null);
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View
        className="flex-1 bg-screen"
        style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
      >
        <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            <Text textRole="headline" className="font-t3-semibold text-foreground">
              <T>Share artifact</T>
            </Text>
            {share ? (
              <View className="rounded-full bg-update px-2 py-0.5">
                <Text textRole="micro" className="font-t3-semibold text-update-foreground">
                  {share.accessMode === "public" ? <T>Public</T> : <T>Email list</T>}
                </Text>
              </View>
            ) : null}
            {loadingStatus ? <AppActivityIndicator colorClassName="accent-icon-muted" /> : null}
          </View>
          <Chip label={gt`Close`} icon="xmark" size="small" onPress={onClose} />
        </View>

        <ScrollView
          className="flex-1"
          contentContainerClassName="gap-4 px-4 py-4 pb-10"
          keyboardShouldPersistTaps="handled"
        >
          <Text textRole="footnote" className="font-t3-semibold text-foreground">
            {artifact.title}
          </Text>

          {!shareable && share === null ? (
            <View className="rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-foreground-muted">
                <T>File reference artifacts cannot be published as shared snapshots.</T>
              </Text>
            </View>
          ) : !liveRelayConnected ? (
            <View className="rounded-2xl border border-border-subtle bg-card p-4">
              <Text textRole="footnote" className="text-foreground-muted">
                <T>Link B3 Connect in Settings → Connections to share artifacts.</T>
              </Text>
            </View>
          ) : (
            <>
              {isViewingOlderVersion ? (
                <View className="rounded-xl border border-border-subtle bg-card px-3 py-2">
                  <Text textRole="caption" className="text-foreground-muted">
                    <T>
                      Viewing v<Var>{viewingVersion}</Var>; sharing publishes the latest version (v
                      <Var>{artifact.currentVersion}</Var>).
                    </T>
                  </Text>
                </View>
              ) : null}
              {share ? (
                <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
                  <Text textRole="caption" selectable className="font-mono text-foreground">
                    {share.shareUrl}
                  </Text>
                  <View className="flex-row flex-wrap items-center gap-2">
                    <Button
                      label={copiedLink ? gt`Copied` : gt`Copy link`}
                      icon={copiedLink ? "checkmark" : "doc.on.doc"}
                      tone="secondary"
                      size="compact"
                      onPress={() => void handleCopyUrl(share.shareUrl)}
                    />
                    <Button
                      label={gt`Share`}
                      icon="square.and.arrow.up"
                      tone="primary"
                      size="compact"
                      onPress={() => void handleNativeShare(share.shareUrl)}
                    />
                  </View>

                  {!shareable ? (
                    <Text textRole="caption" className="text-foreground-muted">
                      <T>File reference artifacts cannot be published as shared snapshots.</T>
                    </Text>
                  ) : isOutdated ? (
                    <View className="gap-2 rounded-xl border border-border-subtle bg-screen p-3">
                      <Text textRole="caption" className="text-foreground-muted">
                        <T>
                          Outdated: v<Var>{share.publishedVersion}</Var> shared, v
                          <Var>{artifact.currentVersion}</Var> local
                        </T>
                      </Text>
                      {canManageShare ? (
                        <Button
                          label={gt`Update shared snapshot`}
                          icon="arrow.clockwise"
                          tone="primary"
                          size="compact"
                          disabled={busy}
                          onPress={() => void runUpdate(true)}
                        />
                      ) : null}
                    </View>
                  ) : (
                    <Text textRole="caption" className="text-foreground-muted">
                      <T>
                        Published snapshot: v<Var>{share.publishedVersion}</Var>
                      </T>
                    </Text>
                  )}
                </View>
              ) : null}

              <View className="gap-3 rounded-2xl border border-border-subtle bg-card p-4">
                <View className="gap-1.5">
                  <Text textRole="label" className="font-t3-semibold text-foreground">
                    <T>Access</T>
                  </Text>
                  <View className="flex-row flex-wrap gap-2">
                    <Chip
                      label={gt`Invited emails`}
                      icon="envelope.badge"
                      size="small"
                      selected={accessMode === "email_list"}
                      disabled={!canManageShare || busy}
                      onPress={() => {
                        markDirty();
                        setAccessMode("email_list");
                      }}
                    />
                    <Chip
                      label={gt`Anyone with link`}
                      icon="globe"
                      size="small"
                      selected={accessMode === "public"}
                      disabled={!canManageShare || busy}
                      onPress={() => {
                        markDirty();
                        setAccessMode("public");
                      }}
                    />
                  </View>
                </View>

                <View className="gap-1.5">
                  <Text textRole="label" className="font-t3-semibold text-foreground">
                    <T>Default role</T>
                  </Text>
                  <View className="flex-row flex-wrap gap-2">
                    <Chip
                      label={gt`Viewer`}
                      size="small"
                      selected={defaultRole === "viewer"}
                      disabled={!canManageShare || busy}
                      onPress={() => {
                        markDirty();
                        setDefaultRole("viewer");
                      }}
                    />
                    <Chip
                      label={gt`Commenter`}
                      size="small"
                      selected={defaultRole === "commenter"}
                      disabled={!canManageShare || busy}
                      onPress={() => {
                        markDirty();
                        setDefaultRole("commenter");
                      }}
                    />
                  </View>
                </View>

                {accessMode === "email_list" ? (
                  <View className="gap-2 border-t border-border-subtle pt-3">
                    <Text textRole="label" className="font-t3-semibold text-foreground">
                      <T>Invited emails or domains</T>
                    </Text>
                    {canManageShare ? (
                      <View className="gap-2">
                        <AppTextInput
                          accessibilityLabel={gt`Invite email or domain`}
                          value={grantInput}
                          onChangeText={(value) => {
                            setGrantInput(value);
                            if (grantError) setGrantError(null);
                          }}
                          placeholder={gt`alice@acme.com or @acme.com`}
                          autoCapitalize="none"
                          autoCorrect={false}
                          keyboardType="email-address"
                          editable={!busy}
                          className="min-h-11 py-2"
                        />
                        <View className="flex-row flex-wrap items-center justify-between gap-2">
                          <View className="flex-row items-center gap-1.5">
                            <Chip
                              label={gt`Viewer`}
                              size="small"
                              selected={grantRole === "viewer"}
                              disabled={busy}
                              onPress={() => setGrantRole("viewer")}
                            />
                            <Chip
                              label={gt`Commenter`}
                              size="small"
                              selected={grantRole === "commenter"}
                              disabled={busy}
                              onPress={() => setGrantRole("commenter")}
                            />
                          </View>
                          <Button
                            label={gt`Add invite`}
                            icon="plus"
                            tone="secondary"
                            size="compact"
                            disabled={busy || grantInput.trim().length === 0}
                            onPress={handleAddGrant}
                          />
                        </View>
                      </View>
                    ) : null}

                    {grantError ? (
                      <Text textRole="caption" className="text-danger-foreground">
                        {grantError}
                      </Text>
                    ) : null}

                    {grants.length > 0 ? (
                      <View className="gap-2">
                        {grants.map((entry) => (
                          <View
                            key={`${entry.grantType}:${entry.principal}`}
                            className="flex-row items-center justify-between gap-2 rounded-xl border border-border-subtle bg-screen px-3 py-2"
                          >
                            <Text
                              textRole="caption"
                              numberOfLines={1}
                              className="min-w-0 flex-1 font-mono text-foreground"
                            >
                              {entry.grantType === "domain"
                                ? `@${entry.principal}`
                                : entry.principal}
                            </Text>
                            <View className="flex-row items-center gap-1.5">
                              <Chip
                                label={entry.role === "commenter" ? gt`Commenter` : gt`Viewer`}
                                size="small"
                                disabled={!canManageShare || busy}
                                onPress={() => handleToggleGrantRole(entry)}
                              />
                              {canManageShare ? (
                                <Chip
                                  label={gt`Remove`}
                                  icon="xmark"
                                  size="small"
                                  disabled={busy}
                                  onPress={() => handleRemoveGrant(entry)}
                                />
                              ) : null}
                            </View>
                          </View>
                        ))}
                      </View>
                    ) : (
                      <Text textRole="caption" className="text-foreground-muted">
                        <T>Only you can view until you invite an email or company domain.</T>
                      </Text>
                    )}
                  </View>
                ) : null}

                <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle pt-3">
                  <Text textRole="footnote" className="flex-1 text-foreground">
                    <T>Show owner name on shared page</T>
                  </Text>
                  <ThemedSwitch
                    value={showOwnerName}
                    disabled={!canManageShare || busy}
                    onValueChange={(checked) => {
                      markDirty();
                      setShowOwnerName(checked);
                    }}
                  />
                </View>

                {isStudioHtml ? (
                  <View className="gap-1.5 border-t border-border-subtle pt-3">
                    <View className="flex-row items-center justify-between gap-3">
                      <Text textRole="footnote" className="flex-1 font-t3-semibold text-foreground">
                        <T>Freeze declared JSON datasets</T>
                      </Text>
                      <ThemedSwitch
                        value={freezeStudioDatasets}
                        disabled={!canManageShare || busy || !canFreezeStudioDatasets}
                        onValueChange={(checked) => {
                          if (!canFreezeStudioDatasets || resolvedStudioInspectedVersion === null) {
                            return;
                          }
                          markDirty();
                          setFreezeConsent(
                            checked
                              ? {
                                  version: resolvedStudioInspectedVersion,
                                  sourceSignature: studioFreezeSourceSignature,
                                }
                              : null,
                          );
                          setFreezeToggledKey(
                            `${resolvedStudioInspectedVersion}:${studioFreezeSourceSignature}`,
                          );
                        }}
                      />
                    </View>
                    <Text textRole="caption" className="text-foreground-muted">
                      {canFreezeStudioDatasets ? (
                        <T>
                          Embeds read-only snapshots of declared JSON datasets (
                          <Var>{studioDeclaredSlugs.join(", ")}</Var>). Board tasks and project
                          metadata are never included.
                        </T>
                      ) : (
                        <T>
                          Studio HTML shares publish data-free. Declare JSON sources with
                          t3-studio-sources to freeze read-only datasets.
                        </T>
                      )}
                    </Text>
                  </View>
                ) : null}
              </View>

              {secretWarnings.length > 0 && pendingSecretAction !== null ? (
                <View className="gap-2 rounded-2xl border border-danger-border bg-danger/10 p-4">
                  <Text textRole="label" className="font-t3-semibold text-danger-foreground">
                    <T>Potential secrets detected in artifact</T>
                  </Text>
                  {secretWarnings.map((warning) => (
                    <Text
                      key={`${warning.ruleId}:${warning.line}`}
                      textRole="caption"
                      className="font-mono text-foreground-muted"
                    >
                      <T>
                        Line <Var>{warning.line}</Var>: <Var>{warning.label}</Var> (
                        <Var>{warning.snippet}</Var>)
                      </T>
                    </Text>
                  ))}
                  <View className="flex-row flex-wrap items-center justify-end gap-2 pt-1">
                    <Button
                      label={gt`Cancel`}
                      tone="secondary"
                      size="compact"
                      disabled={busy}
                      onPress={() => {
                        setSecretWarnings([]);
                        setPendingSecretAction(null);
                      }}
                    />
                    <Button
                      label={gt`Publish anyway`}
                      tone="danger"
                      size="compact"
                      disabled={busy}
                      onPress={() => {
                        if (pendingSecretAction.kind === "publish") {
                          void runPublish(pendingSecretAction.snapshotSha256);
                        } else {
                          void runUpdate(
                            pendingSecretAction.republishSnapshot,
                            pendingSecretAction.snapshotSha256,
                          );
                        }
                      }}
                    />
                  </View>
                </View>
              ) : null}

              {actionError ? (
                <Text textRole="caption" className="text-danger-foreground">
                  {actionError}
                </Text>
              ) : null}

              {canManageShare ? (
                <View className="gap-2">
                  {share === null ? (
                    <Button
                      label={busy ? gt`Publishing...` : gt`Create share link`}
                      icon="square.and.arrow.up"
                      tone="primary"
                      fullWidth
                      disabled={busy}
                      onPress={() => void runPublish()}
                    />
                  ) : (
                    <>
                      {hasConfigChanges ? (
                        <Button
                          label={gt`Save changes`}
                          tone="primary"
                          fullWidth
                          disabled={busy}
                          onPress={() => void runUpdate(freezeStudioToggled)}
                        />
                      ) : null}
                      <View className="flex-row flex-wrap items-center gap-2">
                        <Button
                          label={gt`Rotate link`}
                          icon="arrow.clockwise"
                          tone="secondary"
                          size="compact"
                          disabled={busy}
                          onPress={() => void handleRotate()}
                        />
                        <Button
                          label={gt`Revoke`}
                          icon="trash"
                          tone="danger"
                          size="compact"
                          disabled={busy}
                          onPress={() => void handleRevoke()}
                        />
                      </View>
                    </>
                  )}
                </View>
              ) : null}
            </>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}
