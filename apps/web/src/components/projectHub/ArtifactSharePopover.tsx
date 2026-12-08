import { useAtomValue } from "@effect/atom-react";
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
import { msg, T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  LockIcon,
  PlusIcon,
  RefreshCwIcon,
  Share2Icon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Separator } from "../ui/separator";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";

interface ArtifactSharePopoverProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly artifact: ProjectArtifactMeta;
  readonly share: ArtifactShareSummary | null;
  readonly relayConnected: boolean;
  readonly isStudioHtml?: boolean | undefined;
  readonly studioDeclaredSlugs?: ReadonlyArray<string> | undefined;
  readonly studioInspectedVersion?: number | null | undefined;
  readonly viewingVersion?: number | undefined;
  readonly openRequestNonce?: number | undefined;
  readonly onConsumeOpenRequest?: (() => void) | undefined;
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

export function ArtifactSharePopover(props: ArtifactSharePopoverProps) {
  return <ArtifactSharePopoverInner key={props.artifact.id} {...props} />;
}

function ArtifactSharePopoverInner({
  environmentId,
  projectId,
  artifact,
  share,
  relayConnected,
  isStudioHtml = false,
  studioDeclaredSlugs = [],
  studioInspectedVersion,
  viewingVersion,
  openRequestNonce = 0,
  onConsumeOpenRequest,
  onShareChanged,
}: ArtifactSharePopoverProps) {
  const gt = useGT();
  const canReadShare = useAtomValue(
    serverEnvironment.projectHubArtifactShareGet.permissionAtom(environmentId),
  );
  const canManageShare = useAtomValue(
    serverEnvironment.projectHubArtifactSharePublish.permissionAtom(environmentId),
  );

  const getShareCmd = useAtomCommand(serverEnvironment.projectHubArtifactShareGet, {
    reportFailure: false,
  });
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
  const [open, setOpen] = useState(openRequestNonce > 0);
  const [syncedOpenRequestNonce, setSyncedOpenRequestNonce] = useState(openRequestNonce);
  const [loadingStatus, setLoadingStatus] = useState(openRequestNonce > 0 && canReadShare);
  const [liveRelayConnected, setLiveRelayConnected] = useState(relayConnected);
  const [syncedRelayConnected, setSyncedRelayConnected] = useState(relayConnected);
  const [syncedShareSignature, setSyncedShareSignature] = useState(shareSignature);
  const [isDirty, setIsDirty] = useState(false);
  const dirtyRef = useRef(false);
  const openRef = useRef(openRequestNonce > 0);
  const refreshSeqRef = useRef(0);
  const handledExternalOpenNonceRef = useRef(0);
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
  const [secretWarnings, setSecretWarnings] = useState<ReadonlyArray<ArtifactShareSecretWarning>>(
    [],
  );
  const [pendingSecretAction, setPendingSecretAction] = useState<PendingSecretAction | null>(null);

  if (syncedOpenRequestNonce !== openRequestNonce) {
    setSyncedOpenRequestNonce(openRequestNonce);
    if (openRequestNonce > 0) {
      setOpen(true);
      if (canReadShare) {
        setLoadingStatus(true);
        setActionError(null);
      }
    }
  }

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
        setFreezeToggledKey(null);
      }
    }
  }

  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "share-link",
      unavailableMessage: msg("Clipboard API is unavailable while copying share link."),
      failureMessage: msg("Failed to copy share link to the clipboard."),
    },
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Consumes one-shot command palette open requests and syncs live share status.
  useEffect(() => {
    openRef.current = open;
    if (
      !open ||
      openRequestNonce <= 0 ||
      openRequestNonce === handledExternalOpenNonceRef.current ||
      (!canReadShare && !canManageShare)
    ) {
      return;
    }
    handledExternalOpenNonceRef.current = openRequestNonce;
    onConsumeOpenRequest?.();
    if (!canReadShare) {
      return;
    }
    const seq = ++refreshSeqRef.current;
    void (async () => {
      const result = await getShareCmd({
        environmentId,
        input: { projectId, artifactId: artifact.id },
      });
      if (seq !== refreshSeqRef.current || !openRef.current) {
        return;
      }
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
          formatEnvironmentQueryError(result.cause) || gt`Failed to load share status.`,
        );
      }
      setLoadingStatus(false);
    })();
  }, [
    artifact.id,
    canManageShare,
    canReadShare,
    environmentId,
    getShareCmd,
    gt,
    onConsumeOpenRequest,
    onShareChanged,
    open,
    openRequestNonce,
    projectId,
  ]);

  if (!canReadShare && !canManageShare) {
    return null;
  }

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
  const shareable = isShareableArtifactKind(artifact.kind);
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

  const refreshShareStatus = async () => {
    if (!canReadShare) return;
    const seq = ++refreshSeqRef.current;
    setLoadingStatus(true);
    setActionError(null);
    const result = await getShareCmd({
      environmentId,
      input: { projectId, artifactId: artifact.id },
    });
    if (seq !== refreshSeqRef.current || !openRef.current) {
      return;
    }
    if (result._tag === "Success") {
      setLiveRelayConnected(result.value.relayConnected);
      if (!dirtyRef.current) {
        syncDraftFromShare(result.value.share);
      }
      onShareChanged(artifact.id, result.value.share);
    } else {
      setActionError(formatEnvironmentQueryError(result.cause) || gt`Failed to load share status.`);
    }
    setLoadingStatus(false);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    openRef.current = nextOpen;
    setOpen(nextOpen);
    if (nextOpen) {
      syncDraftFromShare(share);
      void refreshShareStatus();
    } else {
      refreshSeqRef.current += 1;
      setLoadingStatus(false);
      setSecretWarnings([]);
      setPendingSecretAction(null);
      setActionError(null);
      setGrantError(null);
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

  const handleChangeGrantRole = (target: ArtifactShareGrant, role: ShareRole) => {
    markDirty();
    setGrants((prev) =>
      prev.map((item) =>
        item.grantType === target.grantType && item.principal === target.principal
          ? { ...item, role }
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
      setActionError(formatEnvironmentQueryError(result.cause) || gt`Failed to create share link.`);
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
    toastManager.add({
      type: "success",
      title: gt`Share link created`,
    });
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
      setActionError(formatEnvironmentQueryError(result.cause) || gt`Failed to update share.`);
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
    toastManager.add({
      type: "success",
      title: republishSnapshot ? gt`Shared snapshot updated` : gt`Share settings saved`,
    });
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
      setActionError(formatEnvironmentQueryError(result.cause) || gt`Failed to rotate share link.`);
      return;
    }
    onShareChanged(artifact.id, result.value.share);
    toastManager.add({
      type: "success",
      title: gt`Share link rotated`,
    });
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
      setActionError(formatEnvironmentQueryError(result.cause) || gt`Failed to revoke share link.`);
      return;
    }
    syncDraftFromShare(null);
    onShareChanged(artifact.id, null);
    toastManager.add({
      type: "success",
      title: gt`Share link revoked`,
    });
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant={share ? "secondary" : "outline"}
            disabled={!shareable && share === null}
            title={
              !shareable && share === null
                ? gt`File reference artifacts cannot be shared`
                : share
                  ? gt`Manage shared artifact link`
                  : gt`Share artifact`
            }
          />
        }
      >
        <Share2Icon />
        {share ? <T>Shared</T> : <T>Share</T>}
      </PopoverTrigger>
      <PopoverPopup width="lg" align="end" side="bottom">
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-foreground">
                <T>Share artifact</T>
              </span>
              {share ? (
                <Badge variant="secondary" size="sm">
                  {share.accessMode === "public" ? (
                    <>
                      <GlobeIcon className="size-3" />
                      <T>Public</T>
                    </>
                  ) : (
                    <>
                      <LockIcon className="size-3" />
                      <T>Email list</T>
                    </>
                  )}
                </Badge>
              ) : null}
            </div>
            {loadingStatus ? <Spinner size="sm" /> : null}
          </div>

          {!shareable && share === null ? (
            <p className="text-xs text-muted-foreground">
              <T>File reference artifacts cannot be published as shared snapshots.</T>
            </p>
          ) : !liveRelayConnected ? (
            <div className="rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
              <T>Link B3 Connect in Settings → Connections to share artifacts.</T>
            </div>
          ) : (
            <>
              {isViewingOlderVersion ? (
                <div className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground">
                  <T>
                    Viewing v<Var>{viewingVersion}</Var>; sharing publishes the latest version (v
                    <Var>{artifact.currentVersion}</Var>).
                  </T>
                </div>
              ) : null}
              {share ? (
                <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/30 p-2.5">
                  <div className="flex items-center gap-1.5">
                    <Input
                      readOnly
                      value={share.shareUrl}
                      aria-label={gt`Share link URL`}
                      size="sm"
                    />
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => copyToClipboard(share.shareUrl)}
                    >
                      {isCopied ? <CheckIcon /> : <CopyIcon />}
                      {isCopied ? <T>Copied</T> : <T>Copy</T>}
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="outline"
                      aria-label={gt`Open share link`}
                      render={<a href={share.shareUrl} target="_blank" rel="noopener noreferrer" />}
                    >
                      <ExternalLinkIcon />
                    </Button>
                  </div>
                  {!shareable ? (
                    <p className="text-xs text-muted-foreground">
                      <T>File reference artifacts cannot be published as shared snapshots.</T>
                    </p>
                  ) : isOutdated ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2 py-1.5 text-xs">
                      <span className="text-muted-foreground">
                        <T>
                          Outdated: v<Var>{share.publishedVersion}</Var> shared, v
                          <Var>{artifact.currentVersion}</Var> local
                        </T>
                      </span>
                      {canManageShare ? (
                        <Button
                          size="xs"
                          variant="default"
                          disabled={busy}
                          onClick={() => void runUpdate(true)}
                        >
                          <RefreshCwIcon />
                          <T>Update shared snapshot</T>
                        </Button>
                      ) : null}
                    </div>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      <T>
                        Published snapshot: v<Var>{share.publishedVersion}</Var>
                      </T>
                    </span>
                  )}
                </div>
              ) : null}

              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-foreground">
                    <T>Access</T>
                  </span>
                  <Select
                    value={accessMode}
                    disabled={!canManageShare || busy}
                    onValueChange={(value) => {
                      if (value === "email_list" || value === "public") {
                        markDirty();
                        setAccessMode(value);
                      }
                    }}
                  >
                    <SelectTrigger size="xs" aria-label={gt`Share access mode`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="email_list">{gt`Invited emails`}</SelectItem>
                      <SelectItem value="public">{gt`Anyone with link`}</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-foreground">
                    <T>Default role</T>
                  </span>
                  <Select
                    value={defaultRole}
                    disabled={!canManageShare || busy}
                    onValueChange={(value) => {
                      if (value === "viewer" || value === "commenter") {
                        markDirty();
                        setDefaultRole(value);
                      }
                    }}
                  >
                    <SelectTrigger size="xs" aria-label={gt`Default share role`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="viewer">{gt`Viewer`}</SelectItem>
                      <SelectItem value="commenter">{gt`Commenter`}</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
              </div>

              {accessMode === "email_list" ? (
                <div className="flex flex-col gap-2">
                  <span className="text-xs font-medium text-foreground">
                    <T>Invited emails or domains</T>
                  </span>
                  {canManageShare ? (
                    <div className="flex items-center gap-1.5">
                      <Input
                        value={grantInput}
                        onChange={(event) => {
                          setGrantInput(event.target.value);
                          if (grantError) setGrantError(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            handleAddGrant();
                          }
                        }}
                        placeholder={gt`alice@acme.com or @acme.com`}
                        aria-label={gt`Invite email or domain`}
                        size="sm"
                        disabled={busy}
                      />
                      <div className="w-28 shrink-0">
                        <Select
                          value={grantRole}
                          disabled={busy}
                          onValueChange={(value) => {
                            if (value === "viewer" || value === "commenter") {
                              setGrantRole(value);
                            }
                          }}
                        >
                          <SelectTrigger size="xs" aria-label={gt`Invite role`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="viewer">{gt`Viewer`}</SelectItem>
                            <SelectItem value="commenter">{gt`Commenter`}</SelectItem>
                          </SelectPopup>
                        </Select>
                      </div>
                      <Button
                        size="icon-xs"
                        variant="outline"
                        aria-label={gt`Add invite`}
                        disabled={busy || grantInput.trim().length === 0}
                        onClick={handleAddGrant}
                      >
                        <PlusIcon />
                      </Button>
                    </div>
                  ) : null}
                  {grantError ? (
                    <p role="alert" className="text-xs text-destructive">
                      {grantError}
                    </p>
                  ) : null}
                  {grants.length > 0 ? (
                    <ul className="flex max-h-36 flex-col gap-1 overflow-y-auto rounded-md border border-border p-1.5">
                      {grants.map((entry) => (
                        <li
                          key={`${entry.grantType}:${entry.principal}`}
                          className="flex items-center justify-between gap-2 rounded px-1.5 py-1 text-xs"
                        >
                          <span className="min-w-0 truncate font-mono text-foreground">
                            {entry.grantType === "domain" ? `@${entry.principal}` : entry.principal}
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            <div className="w-24">
                              <Select
                                value={entry.role}
                                disabled={!canManageShare || busy}
                                onValueChange={(value) => {
                                  if (value === "viewer" || value === "commenter") {
                                    handleChangeGrantRole(entry, value);
                                  }
                                }}
                              >
                                <SelectTrigger size="xs" aria-label={gt`Grant role`}>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectPopup>
                                  <SelectItem value="viewer">{gt`Viewer`}</SelectItem>
                                  <SelectItem value="commenter">{gt`Commenter`}</SelectItem>
                                </SelectPopup>
                              </Select>
                            </div>
                            {canManageShare ? (
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label={gt`Remove invite`}
                                disabled={busy}
                                onClick={() => handleRemoveGrant(entry)}
                              >
                                <XIcon />
                              </Button>
                            ) : null}
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      <T>Only you can view until you invite an email or company domain.</T>
                    </p>
                  )}
                </div>
              ) : null}

              <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground">
                  <T>Show owner name on shared page</T>
                </span>
                <Switch
                  size="sm"
                  checked={showOwnerName}
                  disabled={!canManageShare || busy}
                  onCheckedChange={(checked) => {
                    markDirty();
                    setShowOwnerName(checked);
                  }}
                />
              </label>

              {isStudioHtml ? (
                <div className="flex flex-col gap-1 rounded-md border border-border bg-muted/20 px-2.5 py-2">
                  <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-foreground">
                      <T>Freeze declared JSON datasets</T>
                    </span>
                    <Switch
                      size="sm"
                      checked={freezeStudioDatasets}
                      disabled={!canManageShare || busy || !canFreezeStudioDatasets}
                      onCheckedChange={(checked) => {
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
                  </label>
                  <p className="text-2xs text-muted-foreground">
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
                  </p>
                </div>
              ) : null}

              {secretWarnings.length > 0 && pendingSecretAction !== null ? (
                <div
                  role="alert"
                  className="flex flex-col gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs"
                >
                  <div className="flex items-center gap-1.5 font-medium text-destructive">
                    <AlertTriangleIcon className="size-3.5 shrink-0" />
                    <T>Potential secrets detected in artifact</T>
                  </div>
                  <ul className="flex max-h-28 flex-col gap-1 overflow-y-auto text-muted-foreground">
                    {secretWarnings.map((warning) => (
                      <li key={`${warning.ruleId}:${warning.line}`} className="font-mono">
                        <T>
                          Line <Var>{warning.line}</Var>: <Var>{warning.label}</Var> (
                          <Var>{warning.snippet}</Var>)
                        </T>
                      </li>
                    ))}
                  </ul>
                  <div className="flex items-center justify-end gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setSecretWarnings([]);
                        setPendingSecretAction(null);
                      }}
                    >
                      <T>Cancel</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={busy}
                      onClick={() => {
                        if (pendingSecretAction.kind === "publish") {
                          void runPublish(pendingSecretAction.snapshotSha256);
                        } else {
                          void runUpdate(
                            pendingSecretAction.republishSnapshot,
                            pendingSecretAction.snapshotSha256,
                          );
                        }
                      }}
                    >
                      <T>Publish anyway</T>
                    </Button>
                  </div>
                </div>
              ) : null}

              {actionError ? (
                <p role="alert" className="text-xs text-destructive">
                  {actionError}
                </p>
              ) : null}

              {canManageShare ? (
                <>
                  <Separator />
                  {share === null ? (
                    <Button size="xs" disabled={busy} onClick={() => void runPublish()}>
                      <Share2Icon />
                      {busy ? <T>Publishing...</T> : <T>Create share link</T>}
                    </Button>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void handleRotate()}
                        >
                          <RefreshCwIcon />
                          <T>Rotate link</T>
                        </Button>
                        <Button
                          size="xs"
                          variant="destructive"
                          disabled={busy}
                          onClick={() => void handleRevoke()}
                        >
                          <Trash2Icon />
                          <T>Revoke</T>
                        </Button>
                      </div>
                      {hasConfigChanges ? (
                        <Button
                          size="xs"
                          disabled={busy}
                          onClick={() => void runUpdate(freezeStudioToggled)}
                        >
                          <T>Save changes</T>
                        </Button>
                      ) : null}
                    </div>
                  )}
                </>
              ) : null}
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
