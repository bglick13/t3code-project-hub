export function normalizeSecureRelayUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (
      url.protocol !== "https:" ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.search.length > 0 ||
      url.hash.length > 0 ||
      !/^\/+$/u.test(url.pathname)
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function isSecureRelayUrl(value: string): boolean {
  return normalizeSecureRelayUrl(value) !== null;
}

/** Every host under this domain counts as T3's, so a sibling relay host is rejected too. */
const OFFICIAL_T3_DOMAIN = "t3.codes";
/** The hosted B3 Connect relay origin and its Clerk beta waitlist destination. */
const FORK_RELAY_HOST = "relay.b3hub.dev";
export const FORK_WAITLIST_URL = "https://accounts.b3hub.dev/waitlist";

const relayUrlHost = (value: string): string | undefined => {
  try {
    return new URL(value.trim()).hostname.toLowerCase().replace(/\.+$/u, "");
  } catch {
    return undefined;
  }
};

export function isForkRelayUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  return relayUrlHost(value) === FORK_RELAY_HOST;
}

/**
 * True when `value` names a T3 relay host however it is spelled (case, trailing dot, port,
 * path, credentials). `extraRelayUrls` adds T3 hosts from elsewhere, such as .env.example.
 */
export function isT3RelayUrl(
  value: string,
  extraRelayUrls: ReadonlyArray<string | undefined> = [],
): boolean {
  const host = relayUrlHost(value);
  if (host === undefined) return false;
  if (host === OFFICIAL_T3_DOMAIN || host.endsWith(`.${OFFICIAL_T3_DOMAIN}`)) return true;
  return extraRelayUrls.some((url) => url !== undefined && relayUrlHost(url) === host);
}
