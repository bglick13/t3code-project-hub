// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

import { APP_ASSETS_CONFIG } from "./src/appWorker.ts";

// Only prod attaches the public hostnames; any other stage would take them over from prod.
const PROD_STAGE = "prod";

const LANDING_HEADERS = `/*
  Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
`;

const compatibility = { date: "2026-05-22" };

export default Alchemy.Stack(
  "B3HubWeb",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    const zone = yield* Config.NonEmptyString("HUB_WEB_ZONE_NAME");
    const isProd = stage === PROD_STAGE;

    // The workflow builds apps/web/dist first (hub-web-deploy.yml); this stack only serves it.
    const app = yield* Cloudflare.Worker("App", {
      main: `${import.meta.dirname}/src/appWorker.ts`,
      compatibility,
      assets: {
        directory: `${import.meta.dirname}/../../apps/web/dist`,
        ...APP_ASSETS_CONFIG,
      },
      domain: isProd ? `app.${zone}` : null,
      // In prod the custom domain is the only origin Clerk and the relay expect.
      workersDev: !isProd,
    });

    const landing = yield* Cloudflare.Worker("Landing", {
      compatibility,
      assets: {
        directory: `${import.meta.dirname}/landing`,
        headers: LANDING_HEADERS,
      },
      domain: isProd ? { name: zone, redirects: [`www.${zone}`] } : null,
      workersDev: !isProd,
    });

    return { appUrl: app.url, landingUrl: landing.url };
  }).pipe(Effect.orDie),
);
