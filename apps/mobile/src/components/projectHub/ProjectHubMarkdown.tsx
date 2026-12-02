import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";

import { useMarkdownPreviewStyles } from "../../features/files/FileMarkdownPreview";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { resolveNativeMarkdownTypography } from "../../lib/appearancePreferences";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import {
  SelectableMarkdownText,
  type NativeMarkdownTextStyle,
} from "../../native/SelectableMarkdownText";
import { useLiveThreadLinkLabels } from "../../state/entities";

function useProjectHubMarkdownStyle(compact: boolean): NativeMarkdownTextStyle {
  const { nativeTextStyle } = useMarkdownPreviewStyles();
  if (!compact) return nativeTextStyle;
  const compactTypography = resolveNativeMarkdownTypography(
    Math.max(12, nativeTextStyle.fontSize - 2),
  );
  return {
    ...nativeTextStyle,
    fontSize: compactTypography.fontSize,
    lineHeight: compactTypography.lineHeight,
    headingFontSizes: compactTypography.headingFontSizes,
  };
}

export function ProjectHubMarkdown(props: {
  readonly environmentId: EnvironmentId;
  readonly markdown: string;
  readonly compact?: boolean;
  readonly onOpenThreadLink?: (threadId: ThreadId) => void;
  /** Handles a link inside the hub (such as another memory file) and returns true, or false to open it normally. */
  readonly onOpenLocalLink?: (href: string) => boolean;
}) {
  const textStyle = useProjectHubMarkdownStyle(props.compact === true);
  const labeledMarkdown = useLiveThreadLinkLabels(props.markdown, props.environmentId);
  const openThreadLink = useOpenThreadLink(props.environmentId);

  const handleLinkPress = (href: string) => {
    if (props.onOpenLocalLink?.(href)) return;
    const parsedThread = parseThreadLinkHref(href);
    if (parsedThread) {
      if (
        props.onOpenThreadLink &&
        (parsedThread.environmentId === null || parsedThread.environmentId === props.environmentId)
      ) {
        props.onOpenThreadLink(parsedThread.threadId);
        return;
      }
      openThreadLink(
        scopeThreadRef(parsedThread.environmentId ?? props.environmentId, parsedThread.threadId),
      );
      return;
    }
    void tryOpenWebLink(href, "markdown-link");
  };

  return (
    <SelectableMarkdownText
      markdown={labeledMarkdown}
      textStyle={textStyle}
      preserveSoftBreaks
      onLinkPress={handleLinkPress}
    />
  );
}
