export const LANDING_HEADERS = `/*
  Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
/.well-known/security.txt
  Content-Type: text/plain; charset=utf-8
`;

export const LANDING_ASSETS_CONFIG = {
  // Serves /start directly (200) from landing/start/index.html and redirects /start/ to /start.
  htmlHandling: "drop-trailing-slash",
  headers: LANDING_HEADERS,
} as const;
