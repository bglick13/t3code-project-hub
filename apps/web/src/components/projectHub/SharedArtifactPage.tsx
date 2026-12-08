import { useAuth, useClerk } from "@clerk/react";
import type { ShareReportReason } from "@t3tools/contracts";
import type { RelayPublicShareViewResponse } from "@t3tools/contracts/relay";
import {
  ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE,
  ARTIFACT_FRAME_READY_MESSAGE_TYPE,
  DEFAULT_SHARED_ARTIFACT_SANDBOX_ORIGIN,
  SHARED_ARTIFACT_SANDBOX_PATH,
} from "@t3tools/shared/artifactFrame";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  AlertTriangleIcon,
  FlagIcon,
  GlobeIcon,
  LockIcon,
  LogInIcon,
  LogOutIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  hasCloudPublicConfig,
  resolveCloudPublicConfig,
  resolveRelayClerkTokenOptions,
} from "../../cloud/publicConfig";
import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import {
  artifactKindLabel,
  formatByteSize,
  formatHubTimestamp,
  formatJsonContent,
} from "./projectHubUtils";

export interface SharedArtifactAuthController {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly getToken: () => Promise<string | null>;
  readonly signIn: () => void;
  readonly signOut: () => Promise<void>;
}

const REPORT_REASONS: ReadonlyArray<{
  readonly value: ShareReportReason;
  readonly label: string | Msg;
}> = [
  { value: "phishing", label: msg("Phishing or impersonation") },
  { value: "malware", label: msg("Malware or unsafe content") },
  { value: "spam", label: msg("Spam or unwanted link") },
  { value: "copyright", label: msg("Copyright violation") },
  { value: "other", label: msg("Other") },
];

function resolveSharedArtifactSandboxOrigin(): string {
  const configured = (
    import.meta.env.VITE_SHARED_ARTIFACT_SANDBOX_ORIGIN as string | undefined
  )?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (
        parsed.protocol === "https:" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1"
      ) {
        return parsed.origin;
      }
    } catch {
      // Fall back to the production cross-eTLD+1 sandbox origin.
    }
  }
  return DEFAULT_SHARED_ARTIFACT_SANDBOX_ORIGIN;
}

type ShareFetchState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly share: RelayPublicShareViewResponse }
  | { readonly status: "sign_in_required" }
  | { readonly status: "access_denied" }
  | { readonly status: "not_found" }
  | { readonly status: "unavailable"; readonly message: string };

function generateMountNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface SharedHtmlSandboxFrameProps {
  readonly html: string;
  readonly title: string;
  readonly sandboxFrameUrl: string;
}

function SharedHtmlSandboxFrame({ html, title, sandboxFrameUrl }: SharedHtmlSandboxFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [nonce] = useState(generateMountNonce);
  const frameSrc = `${sandboxFrameUrl}#nonce=${nonce}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- completes the opaque-origin MessagePort handshake with the sandboxed iframe to mount untrusted HTML
  useEffect(() => {
    let mounted = false;
    const onMessage = (event: MessageEvent) => {
      if (mounted) return;
      const targetWindow = iframeRef.current?.contentWindow;
      if (!targetWindow || event.source !== targetWindow || event.origin !== "null") {
        return;
      }
      const data = event.data as { readonly type?: unknown; readonly nonce?: unknown } | null;
      if (data?.type !== ARTIFACT_FRAME_READY_MESSAGE_TYPE || data.nonce !== nonce) {
        return;
      }
      const port = event.ports[0];
      if (!port) return;
      mounted = true;
      port.postMessage({ type: ARTIFACT_FRAME_MOUNT_MESSAGE_TYPE, html });
      port.close();
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [html, nonce]);

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <iframe
        ref={iframeRef}
        title={title}
        src={frameSrc}
        // Strict cross-eTLD+1 opaque-origin sandbox: no allow-same-origin, allow-top-navigation, allow-forms, or allow-popups.
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        className="h-[72vh] min-h-[420px] w-full border-0 bg-background"
      />
    </div>
  );
}

interface SharedImageViewerProps {
  readonly blobUrl: string;
  readonly title: string;
  readonly auth: SharedArtifactAuthController;
  readonly fetchImpl: typeof fetch;
}

function SharedImageViewer({ blobUrl, title, auth, fetchImpl }: SharedImageViewerProps) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads authenticated raster image blob into an object URL and revokes it on cleanup
  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;

    void (async () => {
      try {
        const token = auth.isSignedIn ? await auth.getToken().catch(() => null) : null;
        const headers: Record<string, string> = {};
        if (token) headers.authorization = `Bearer ${token}`;
        const response = await fetchImpl(blobUrl, { headers });
        if (!response.ok) {
          if (active) setLoadFailed(true);
          return;
        }
        const blob = await response.blob();
        createdUrl = URL.createObjectURL(blob);
        if (active) {
          setObjectUrl(createdUrl);
        } else {
          URL.revokeObjectURL(createdUrl);
          createdUrl = null;
        }
      } catch {
        if (active) setLoadFailed(true);
      }
    })();

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [auth, blobUrl, fetchImpl]);

  if (loadFailed) {
    return (
      <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive-foreground">
        <T>Unable to load shared image.</T>
      </div>
    );
  }

  if (!objectUrl) {
    return (
      <div className="flex items-center justify-center gap-2 rounded-lg border border-border bg-card py-12 text-xs text-muted-foreground">
        <Spinner size="sm" />
        <T>Loading image...</T>
      </div>
    );
  }

  return (
    <div className="flex justify-center rounded-lg border border-border bg-card p-4">
      <img src={objectUrl} alt={title} className="max-h-[75vh] max-w-full rounded object-contain" />
    </div>
  );
}

interface ReportAbuseDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly relayUrl: string;
  readonly shareToken: string;
  readonly auth: SharedArtifactAuthController;
  readonly fetchImpl: typeof fetch;
}

function ReportAbuseDialog({
  open,
  onOpenChange,
  relayUrl,
  shareToken,
  auth,
  fetchImpl,
}: ReportAbuseDialogProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const [reason, setReason] = useState<ShareReportReason>("phishing");
  const [details, setDetails] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) {
      setSubmitted(false);
      setError(null);
      setDetails("");
      setReason("phishing");
    }
  };

  const handleSubmit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const token = auth.isSignedIn ? await auth.getToken().catch(() => null) : null;
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (token) headers.authorization = `Bearer ${token}`;
      const response = await fetchImpl(
        `${relayUrl.replace(/\/+$/u, "")}/v1/shares/${encodeURIComponent(shareToken)}/report`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            reason,
            details: details.trim(),
          }),
        },
      );
      if (response.status === 429) {
        setError(gt`Too many reports submitted recently. Please try again later.`);
        setSubmitting(false);
        return;
      }
      if (!response.ok) {
        setError(gt`Unable to submit report right now. Please try again.`);
        setSubmitting(false);
        return;
      }
      setSubmitted(true);
      setSubmitting(false);
    } catch {
      setError(gt`Network error while submitting report.`);
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Report abuse</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Flag this shared artifact if it contains phishing, malware, spam, or unauthorized
              material.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {submitted ? (
            <div className="rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground">
              <T>Thank you. Your abuse report has been recorded for review.</T>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Reason</T>
                </span>
                <Select
                  value={reason}
                  onValueChange={(value) => {
                    if (value) setReason(value as ShareReportReason);
                  }}
                >
                  <SelectTrigger aria-label={gt`Abuse reason`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {REPORT_REASONS.map((entry) => (
                      <SelectItem key={entry.value} value={entry.value}>
                        {resolveMessage(entry.label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Additional details (optional)</T>
                </span>
                <Textarea
                  value={details}
                  onChange={(event) => setDetails(event.target.value)}
                  maxLength={2000}
                  rows={4}
                  placeholder={gt`Describe what looks suspicious or harmful...`}
                />
              </div>
              {error ? (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => handleOpenChange(false)}>
            {submitted ? <T>Close</T> : <T>Cancel</T>}
          </Button>
          {!submitted ? (
            <Button
              variant="destructive"
              size="sm"
              disabled={submitting}
              onClick={() => void handleSubmit()}
            >
              {submitting ? <T>Submitting...</T> : <T>Submit report</T>}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export interface SharedArtifactPageContentProps {
  readonly shareToken: string;
  readonly auth: SharedArtifactAuthController;
  readonly relayUrl?: string | null;
  readonly sandboxOrigin?: string;
  readonly sandboxFrameUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export function SharedArtifactPageContent({
  shareToken,
  auth,
  relayUrl: relayUrlProp,
  sandboxOrigin: sandboxOriginProp,
  sandboxFrameUrl: sandboxFrameUrlProp,
  fetchImpl = globalThis.fetch.bind(globalThis),
}: SharedArtifactPageContentProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const relayUrl = relayUrlProp !== undefined ? relayUrlProp : resolveCloudPublicConfig().relayUrl;
  const sandboxOrigin = sandboxOriginProp ?? resolveSharedArtifactSandboxOrigin();
  const sandboxFrameUrl = sandboxFrameUrlProp ?? `${sandboxOrigin}${SHARED_ARTIFACT_SANDBOX_PATH}`;
  const [fetched, setFetched] = useState<{
    readonly requestKey: string;
    readonly state: ShareFetchState;
  } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [reportOpen, setReportOpen] = useState(false);

  const requestKey = `${relayUrl ?? ""}:${shareToken}:${auth.isSignedIn ? "1" : "0"}:${reloadNonce}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the shared artifact snapshot from the cloud relay whenever the token, auth state, or retry trigger changes
  useEffect(() => {
    if (!auth.isLoaded || !relayUrl) return;

    let cancelled = false;

    void (async () => {
      try {
        const bearer = auth.isSignedIn ? await auth.getToken().catch(() => null) : null;
        const headers: Record<string, string> = { accept: "application/json" };
        if (bearer) {
          headers.authorization = `Bearer ${bearer}`;
        }
        const response = await fetchImpl(
          `${relayUrl.replace(/\/+$/u, "")}/v1/shares/${encodeURIComponent(shareToken)}`,
          { method: "GET", headers },
        );
        if (cancelled) return;

        if (response.status === 401) {
          setFetched({ requestKey, state: { status: "sign_in_required" } });
          return;
        }
        if (response.status === 403) {
          setFetched({ requestKey, state: { status: "access_denied" } });
          return;
        }
        if (response.status === 404) {
          setFetched({ requestKey, state: { status: "not_found" } });
          return;
        }
        if (response.status === 429) {
          setFetched({
            requestKey,
            state: {
              status: "unavailable",
              message: gt`Too many requests. Please wait a moment and try again.`,
            },
          });
          return;
        }
        if (!response.ok) {
          setFetched({
            requestKey,
            state: {
              status: "unavailable",
              message: gt`Shared artifact service is temporarily unavailable.`,
            },
          });
          return;
        }
        const share = (await response.json()) as RelayPublicShareViewResponse;
        if (!cancelled) {
          setFetched({ requestKey, state: { status: "ready", share } });
        }
      } catch {
        if (!cancelled) {
          setFetched({
            requestKey,
            state: {
              status: "unavailable",
              message: gt`Could not reach the shared artifact service.`,
            },
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [auth, fetchImpl, gt, relayUrl, requestKey, shareToken]);

  const state: ShareFetchState = !relayUrl
    ? {
        status: "unavailable",
        message: gt`Shared artifact service is not configured in this environment.`,
      }
    : fetched !== null && fetched.requestKey === requestKey
      ? fetched.state
      : { status: "loading" };

  const normalizedRelayUrl = relayUrl?.replace(/\/+$/u, "") ?? "";

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      {/* Persistent unforgeable UGC header bar rendered outside any artifact iframe. */}
      <header
        role="banner"
        className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/95 px-4 py-2 backdrop-blur-xs"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <Badge variant="secondary" size="sm">
            <T>Shared Artifact</T>
          </Badge>
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <ShieldAlertIcon className="size-3.5 shrink-0" />
            <T>User-generated content. Not affiliated with B3 Project Hub.</T>
          </span>
        </div>
        <div className="flex items-center gap-2">
          {state.status === "ready" && normalizedRelayUrl ? (
            <Button size="xs" variant="outline" onClick={() => setReportOpen(true)}>
              <FlagIcon />
              <T>Report abuse</T>
            </Button>
          ) : null}
        </div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col">
        {state.status === "loading" ? (
          <div className="flex flex-1 items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
            <Spinner size="sm" />
            <T>Loading shared artifact...</T>
          </div>
        ) : state.status === "sign_in_required" ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-card p-6 text-center">
              <LockIcon className="size-6 text-muted-foreground" />
              <h1 className="text-base font-semibold text-foreground">
                <T>Sign in to view this artifact</T>
              </h1>
              <p className="text-sm text-muted-foreground">
                <T>
                  This shared artifact is restricted to invited email addresses. Sign in with an
                  invited account to continue.
                </T>
              </p>
              <Button size="sm" onClick={auth.signIn}>
                <LogInIcon />
                <T>Sign in</T>
              </Button>
            </div>
          </div>
        ) : state.status === "access_denied" ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-card p-6 text-center">
              <LockIcon className="size-6 text-muted-foreground" />
              <h1 className="text-base font-semibold text-foreground">
                <T>Access denied</T>
              </h1>
              <p className="text-sm text-muted-foreground">
                <T>Your signed-in account does not have permission to view this shared artifact.</T>
              </p>
              {auth.isSignedIn ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    void auth.signOut().then(() => auth.signIn());
                  }}
                >
                  <LogOutIcon />
                  <T>Switch account</T>
                </Button>
              ) : null}
            </div>
          </div>
        ) : state.status === "not_found" ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-card p-6 text-center">
              <AlertTriangleIcon className="size-6 text-muted-foreground" />
              <h1 className="text-base font-semibold text-foreground">
                <T>Shared artifact not found</T>
              </h1>
              <p className="text-sm text-muted-foreground">
                <T>This link is invalid or the owner has revoked sharing for this artifact.</T>
              </p>
            </div>
          </div>
        ) : state.status === "unavailable" ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-card p-6 text-center">
              <AlertTriangleIcon className="size-6 text-muted-foreground" />
              <h1 className="text-base font-semibold text-foreground">
                <T>Unable to load artifact</T>
              </h1>
              <p className="text-sm text-muted-foreground">{state.message}</p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setReloadNonce((prev) => prev + 1)}
              >
                <RefreshCwIcon />
                <T>Try again</T>
              </Button>
            </div>
          </div>
        ) : (
          <ScrollArea className="min-h-0 flex-1">
            <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 px-4 py-6 sm:px-6">
              <div className="flex flex-col gap-2 border-b border-border pb-4">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-lg font-semibold text-foreground">{state.share.title}</h1>
                  <Badge variant="secondary" size="sm">
                    {artifactKindLabel(state.share.kind, resolveMessage)}
                  </Badge>
                  <Badge variant="outline" size="sm">
                    {state.share.accessMode === "public" ? (
                      <>
                        <GlobeIcon className="size-3" />
                        <T>Public link</T>
                      </>
                    ) : (
                      <>
                        <LockIcon className="size-3" />
                        <T>Invited only</T>
                      </>
                    )}
                  </Badge>
                  {state.share.effectiveRole === "commenter" ? (
                    <Badge variant="outline" size="sm">
                      <T>Commenter · Comments coming soon</T>
                    </Badge>
                  ) : null}
                </div>
                {state.share.summary ? (
                  <p className="text-sm text-muted-foreground">{state.share.summary}</p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="font-mono">{state.share.slug}</span>
                  <span>
                    <T>
                      Version v<Var>{state.share.publishedVersion}</Var>
                    </T>
                  </span>
                  <span>{formatByteSize(state.share.contentByteSize)}</span>
                  <span>{formatHubTimestamp(state.share.updatedAt, resolveMessage)}</span>
                  {state.share.ownerDisplayName ? (
                    <span>
                      <T>
                        Shared by <Var>{state.share.ownerDisplayName}</Var>
                      </T>
                    </span>
                  ) : null}
                </div>
              </div>

              {state.share.kind === "markdown" ? (
                <div className="rounded-lg border border-border bg-card p-6">
                  <ChatMarkdown text={state.share.content ?? ""} cwd={undefined} />
                </div>
              ) : state.share.kind === "html" ? (
                <SharedHtmlSandboxFrame
                  key={`${sandboxFrameUrl}:${state.share.shareId}:${state.share.snapshotSeq}`}
                  html={state.share.content ?? ""}
                  title={state.share.title}
                  sandboxFrameUrl={sandboxFrameUrl}
                />
              ) : state.share.kind === "image" ? (
                <SharedImageViewer
                  key={`${normalizedRelayUrl}/v1/shares/${encodeURIComponent(shareToken)}/blob:${state.share.snapshotSeq}`}
                  blobUrl={`${normalizedRelayUrl}/v1/shares/${encodeURIComponent(shareToken)}/blob`}
                  title={state.share.title}
                  auth={auth}
                  fetchImpl={fetchImpl}
                />
              ) : (
                <pre className="overflow-x-auto whitespace-pre-wrap rounded-lg border border-border bg-card p-4 font-mono text-xs text-foreground">
                  <code>
                    {state.share.kind === "json"
                      ? formatJsonContent(state.share.content ?? "")
                      : (state.share.content ?? "")}
                  </code>
                </pre>
              )}
            </div>
          </ScrollArea>
        )}
      </main>

      {normalizedRelayUrl ? (
        <ReportAbuseDialog
          open={reportOpen}
          onOpenChange={setReportOpen}
          relayUrl={normalizedRelayUrl}
          shareToken={shareToken}
          auth={auth}
          fetchImpl={fetchImpl}
        />
      ) : null}
    </div>
  );
}

function ClerkBackedSharedArtifactPage({ shareToken }: { readonly shareToken: string }) {
  const { isLoaded, isSignedIn } = useAuth();
  const clerk = useClerk();
  const auth: SharedArtifactAuthController = {
    isLoaded,
    isSignedIn: Boolean(isSignedIn),
    getToken: async () =>
      clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null,
    signIn: () => {
      void clerk.redirectToSignIn({ redirectUrl: window.location.href });
    },
    signOut: async () => {
      await clerk.signOut();
    },
  };
  return <SharedArtifactPageContent shareToken={shareToken} auth={auth} />;
}

const ANONYMOUS_AUTH_CONTROLLER: SharedArtifactAuthController = {
  isLoaded: true,
  isSignedIn: false,
  getToken: async () => null,
  signIn: () => {},
  signOut: async () => {},
};

export default function SharedArtifactPage({ shareToken }: { readonly shareToken: string }) {
  if (hasCloudPublicConfig()) {
    return <ClerkBackedSharedArtifactPage shareToken={shareToken} />;
  }
  return <SharedArtifactPageContent shareToken={shareToken} auth={ANONYMOUS_AUTH_CONTROLLER} />;
}
