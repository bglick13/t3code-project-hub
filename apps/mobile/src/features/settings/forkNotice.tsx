// B3 Project Hub (fork) notices. The brand overlay leaves `**/forkNotice.*` alone.
import { forkNoticeText, relayNoticeText } from "@t3tools/shared/forkNotice";
import { useMessages } from "gt-react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";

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
