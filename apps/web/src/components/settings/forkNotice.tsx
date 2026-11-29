// B3 Project Hub (fork) notices. The brand overlay leaves `**/forkNotice.*` alone.
import {
  connectRelayNoticeText,
  FORK_PRODUCT_NAME,
  forkNoticeText,
} from "@t3tools/shared/forkNotice";
import { useMessages } from "gt-react";

import { SettingsRow } from "./settingsLayout";

export function ForkNoticeRow() {
  const messages = useMessages();
  return <SettingsRow title={FORK_PRODUCT_NAME} description={forkNoticeText(messages)} />;
}

export function ConnectRelayNotice() {
  const messages = useMessages();
  return (
    <p className="px-4 pb-3 text-xs text-muted-foreground sm:px-5">
      {connectRelayNoticeText(messages)}
    </p>
  );
}
