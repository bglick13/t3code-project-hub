// B3 Project Hub (fork) copy. The brand overlay leaves `**/forkNotice.*` alone, so these keep
// naming the upstream project and company even in a rebranded build.
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { isT3RelayUrl } from "./relayUrl.ts";

/** The fork's name and notice live only here; the brand overlay (brand/brand.json) reads them. */
export const FORK_PRODUCT_NAME = "B3 Project Hub";
export const FORK_UPSTREAM_NAME = "T3 Code";
// No trailing period: the notices end their sentences after it.
export const FORK_UPSTREAM_COMPANY = "T3 Tools, Inc";
const FORK_CONNECT_RELAY_COMPANY = "T3 Tools";

const FORK_NOTICE = msg(
  "An unofficial fork based on the {upstream} source code. Not affiliated with {company}.",
  {
    upstream: FORK_UPSTREAM_NAME,
    company: FORK_UPSTREAM_COMPANY,
  },
);

const CONNECT_RELAY_NOTICE = msg(
  "Uses the {relay} relay run by {company}. {product} is not affiliated with {shortCompany}.",
  {
    relay: "T3 Connect",
    company: FORK_UPSTREAM_COMPANY,
    product: FORK_PRODUCT_NAME,
    shortCompany: FORK_CONNECT_RELAY_COMPANY,
  },
);

export function forkNoticeText(resolve: MFunctionType = mFallback): string {
  return resolve(FORK_NOTICE);
}

/** The relay line for a build's configured relay origin; `null` when it has none. */
export function relayNoticeText(
  relayUrl: string | null | undefined,
  resolve: MFunctionType = mFallback,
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
    msg("Uses a self-hosted relay ({host}). {product} is not affiliated with {shortCompany}.", {
      host,
      product: FORK_PRODUCT_NAME,
      shortCompany: FORK_CONNECT_RELAY_COMPANY,
    }),
  );
}
