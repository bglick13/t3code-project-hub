// B3 Project Hub (fork) notices. The brand overlay leaves `**/forkNotice.*` alone.
import { FORK_PRODUCT_NAME, forkNoticeText, relayNoticeText } from "@t3tools/shared/forkNotice";
import { useMessages } from "gt-react";

import { resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { SettingsRow } from "./settingsLayout";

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
