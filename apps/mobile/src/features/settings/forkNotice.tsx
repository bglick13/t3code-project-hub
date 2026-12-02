// B3 Project Hub (fork) notices. The brand overlay leaves `**/forkNotice.*` alone.
import type { ServerConfig } from "@t3tools/contracts";
import {
  FORK_PRODUCT_NAME,
  FORK_UPSTREAM_NAME,
  forkNoticeText,
  relayNoticeText,
} from "@t3tools/shared/forkNotice";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";

export const HUB_SERVER_SWITCH_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/bglick13/t3code-project-hub/main/scripts/install.sh | T3CODE_CHANNEL=nightly sh && ~/.local/bin/t3 service install";

export function isUpstreamNonHubServer(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
): boolean {
  return serverConfig != null && serverConfig.environment.capabilities.projectHub !== true;
}

export function ForkNoticeFooter() {
  const messages = useMessages();
  return (
    <Text textRole="footnote" className="px-2 text-foreground-muted">
      {forkNoticeText(messages)}
    </Text>
  );
}

export function ConnectRelayNotice(props: { readonly className?: string }) {
  const messages = useMessages();
  const text = relayNoticeText(resolveCloudPublicConfig().relay.url, messages);
  if (text === null) return null;
  return <Text className={props.className}>{text}</Text>;
}

export function UpstreamServerUpgradeRows({ serverLabel }: { readonly serverLabel: string }) {
  const gt = useGT();
  const [copied, setCopied] = useState(false);

  return (
    <>
      <View className="gap-1 px-4 pb-3">
        <Text className="text-sm font-t3-medium text-foreground">
          <T>
            Running upstream <Var>{FORK_UPSTREAM_NAME}</Var>
          </T>
        </Text>
        <Text className="text-sm text-foreground-muted">
          <T>
            Switch <Var>{serverLabel}</Var> to <Var>{FORK_PRODUCT_NAME}</Var> to enable Project Hub
            on this host:
          </T>
        </Text>
        <Text selectable className="font-mono text-xs text-foreground">
          {HUB_SERVER_SWITCH_COMMAND}
        </Text>
      </View>
      <SettingsActionRow
        icon="doc.on.doc"
        label={copied ? gt`Copied upgrade command` : gt`Copy upgrade command`}
        onPress={() => {
          void tryCopyTextWithHaptic(HUB_SERVER_SWITCH_COMMAND, {
            target: "upgrade command",
          }).then((ok) => {
            if (ok) setCopied(true);
          });
        }}
      />
    </>
  );
}
