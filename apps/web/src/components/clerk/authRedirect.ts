export interface ClerkSignInProps {
  forceRedirectUrl?: string;
  signUpForceRedirectUrl?: string;
}

const PENDING_REDIRECT_SIGN_IN_KEY = "t3code:pending_redirect_sign_in_v1";
const PENDING_REDIRECT_SIGN_IN_TTL_MS = 15 * 60 * 1_000;

function defaultSessionStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function markPendingRedirectSignIn(
  storage: Pick<Storage, "setItem"> | null | undefined = defaultSessionStorage(),
  nowMs: number = Date.now(),
): void {
  if (!storage) return;
  try {
    storage.setItem(PENDING_REDIRECT_SIGN_IN_KEY, String(nowMs));
  } catch {
    // Best-effort marker for redirect-based sign-in analytics.
  }
}

export function consumePendingRedirectSignIn(
  storage: Pick<Storage, "getItem" | "removeItem"> | null | undefined = defaultSessionStorage(),
  nowMs: number = Date.now(),
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(PENDING_REDIRECT_SIGN_IN_KEY);
    if (raw === null) return false;
    storage.removeItem(PENDING_REDIRECT_SIGN_IN_KEY);
    const markedAt = Number(raw);
    return (
      Number.isFinite(markedAt) &&
      nowMs >= markedAt &&
      nowMs - markedAt <= PENDING_REDIRECT_SIGN_IN_TTL_MS
    );
  } catch {
    return false;
  }
}

export function resolveClerkSignInProps(href: string, isElectron: boolean): ClerkSignInProps {
  if (isElectron) {
    // Electron routes through the hash, so reset any Clerk virtual pathname without losing the T3 page.
    const redirectUrl = new URL(href);
    redirectUrl.pathname = "/";
    redirectUrl.search = "";

    return {
      forceRedirectUrl: redirectUrl.toString(),
      signUpForceRedirectUrl: redirectUrl.toString(),
    };
  }
  // Set sign-up's redirect too; switching from sign-in otherwise falls back to the modal's opening URL.
  return { forceRedirectUrl: href, signUpForceRedirectUrl: href };
}
