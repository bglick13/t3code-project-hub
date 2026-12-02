// B3 Project Hub (fork) copy. The brand overlay leaves `**/forkNotice.*` alone, so these keep
// naming the upstream project and company even in a rebranded build.
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { isT3RelayUrl } from "./relayUrl.ts";

/** The fork's name and notice live only here; the brand overlay (brand/brand.json) reads them. */
export const FORK_PRODUCT_NAME = "B3 Project Hub";
export const FORK_UPSTREAM_NAME = "T3 Code";
// No trailing period: the notices end their sentences after it.
export const FORK_UPSTREAM_COMPANY = "T3 Tools, Inc";
const FORK_CONNECT_RELAY_COMPANY = "T3 Tools";

const FORK_NOTICE = msg`An unofficial fork based on the ${{ upstream: FORK_UPSTREAM_NAME }} source code. Not affiliated with ${{ company: FORK_UPSTREAM_COMPANY }}.`;

const CONNECT_RELAY_NOTICE = msg`Uses the ${{ relay: "T3 Connect" }} relay run by ${{ company: FORK_UPSTREAM_COMPANY }}. ${{ product: FORK_PRODUCT_NAME }} is not affiliated with ${{ shortCompany: FORK_CONNECT_RELAY_COMPANY }}.`;

export function forkNoticeText(resolve: M = mFallback): string {
  return resolve(FORK_NOTICE);
}

/** The relay line for a build's configured relay origin; `null` when it has none. */
export function relayNoticeText(
  relayUrl: string | null | undefined,
  resolve: M = mFallback,
): string | null {
  if (!relayUrl) return null;
  if (isT3RelayUrl(relayUrl)) return resolve(CONNECT_RELAY_NOTICE);
  let host: string;
  try {
    host = new URL(relayUrl).host;
  } catch {
    return null;
  }
  return resolve(
    msg`Uses a self-hosted relay (${{ host }}). ${{ product: FORK_PRODUCT_NAME }} is not affiliated with ${{ shortCompany: FORK_CONNECT_RELAY_COMPANY }}.`,
  );
}
