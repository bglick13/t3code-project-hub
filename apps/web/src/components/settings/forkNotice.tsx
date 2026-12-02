// B3 Project Hub (fork) notices. The brand overlay leaves `**/forkNotice.*` alone.
import type { ServerConfig } from "@t3tools/contracts";
import {
  FORK_PRODUCT_NAME,
  FORK_UPSTREAM_NAME,
  forkNoticeText,
  relayNoticeText,
} from "@t3tools/shared/forkNotice";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";

export const HUB_SERVER_SWITCH_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/bglick13/t3code-project-hub/main/scripts/install.sh | T3CODE_CHANNEL=nightly sh && ~/.local/bin/t3 service install";

export function isUpstreamNonHubServer(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
): boolean {
  return serverConfig != null && serverConfig.environment.capabilities.projectHub !== true;
}

export function ForkNoticeRow() {
  const messages = useMessages();
  return <SettingsRow title={FORK_PRODUCT_NAME} description={forkNoticeText(messages)} />;
}

// Prefer the environment's linked relay: the server may use a different relay than this build.
export function ConnectRelayNotice({
  linkedRelayUrl,
}: {
  readonly linkedRelayUrl?: string | null | undefined;
}) {
  const messages = useMessages();
  const text = relayNoticeText(linkedRelayUrl ?? resolveCloudPublicConfig().relayUrl, messages);
  if (text === null) return null;
  return <p className="px-4 pb-3 text-xs text-muted-foreground sm:px-5">{text}</p>;
}

export function UpstreamServerUpgradeNotice({
  serverLabel,
  serverVersion,
}: {
  readonly serverLabel: string;
  readonly serverVersion?: string | null | undefined;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    target: {
      target: "upgrade command",
      unavailableMessage: msg("Clipboard API is unavailable while copying upgrade command."),
      failureMessage: msg("Failed to copy upgrade command to the clipboard."),
    },
    onCopy: () => {
      toastManager.add({
        type: "success",
        title: gt`Upgrade command copied`,
        description: gt`Run it on ${{ serverLabel }} to switch to ${{ product: FORK_PRODUCT_NAME }}.`,
      });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: gt`Could not copy upgrade command`,
        description: error.message,
      });
    },
  });

  return (
    <div className="mt-2">
      <Alert variant="info" controlAlignment="first-line">
        <AlertTitle>
          {serverVersion ? (
            <T>
              Running upstream <Var>{FORK_UPSTREAM_NAME}</Var> (<Var>{serverVersion}</Var>)
            </T>
          ) : (
            <T>
              Running upstream <Var>{FORK_UPSTREAM_NAME}</Var>
            </T>
          )}
        </AlertTitle>
        <AlertDescription>
          <span>
            <T>
              Switch <Var>{serverLabel}</Var> to <Var>{FORK_PRODUCT_NAME}</Var> to enable Project
              Hub on this host:
            </T>
          </span>
          <code className="block overflow-x-auto rounded bg-muted/60 px-2 py-1 font-mono text-2xs text-foreground">
            {HUB_SERVER_SWITCH_COMMAND}
          </code>
        </AlertDescription>
        <AlertAction>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => copyToClipboard(HUB_SERVER_SWITCH_COMMAND, undefined)}
          >
            {isCopied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
            {isCopied ? gt`Copied` : gt`Copy`}
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
}
