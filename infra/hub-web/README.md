# B3 Project Hub web hosting

The fork's public web surfaces, deployed with Alchemy as stack `B3HubWeb` (stage `prod`):

- **`app.b3hub.dev`**: the hosted web app. It's the personal-flavor web client, built against our relay and Clerk (`HUB_*` repository variables). It never sets `VITE_HTTP_URL` or `VITE_WS_URL`, so it picks a backend at pairing time, like app.t3.codes.
- **`b3hub.dev`**: static landing page ([`landing/index.html`](./landing/index.html)), setup guide at `/start` ([`landing/start/index.html`](./landing/start/index.html)), and the canonical CLI installers staged from `scripts/install.{sh,ps1}` at `/install.sh` and `/install.ps1`, served with `htmlHandling: "drop-trailing-slash"`. `www.b3hub.dev` 301-redirects to it. This is also Clerk's home URL.

Both sites are Cloudflare Workers static assets in the account and state store the relay already uses. We chose Workers over Pages because Alchemy's Cloudflare provider deploys Workers natively. That gives custom domains, the www redirect rule and plan/deploy modes in one stack, with no second vendor or deploy path.

The app's assets sit behind a small Worker ([`src/appWorker.ts`](./src/appWorker.ts)) because a `_headers` file can't express these headers:

- **Artifact Studio frame.** `/artifact-frame.html` gets the shared `ARTIFACT_FRAME_HEADERS` (CSP plus `Connection-Allowlist`), the same headers `apps/web/vercel.ts` and the t3 server send.
- **App pages.** Every other HTML response gets the server's `frame-ancestors 'none'` / `X-Frame-Options: DENY`.
- **Why not `_headers`.** It joins overlapping rules' CSPs, and Workers static assets don't apply it to Worker responses.
- **Navigations.** `runWorkerFirst: true` makes SPA navigations hit the Worker too.
- **Caching.** Vite's hashed `/assets/*` files are served `immutable`.

## Deploying

Run **Hub Web Deploy** ([`hub-web-deploy.yml`](../../.github/workflows/hub-web-deploy.yml)) from `main`. Use `plan` first, then `deploy`:

```sh
gh workflow run hub-web-deploy.yml --ref main -f mode=plan
gh workflow run hub-web-deploy.yml --ref main -f mode=deploy
```

The workflow does these steps in order:

1. Applies the personal brand overlay.
2. Resolves the relay config with `scripts/projectHub/relay-build-config.ts`. These are the same checks hub-release runs, and the build fails unless it is on our relay.
3. Builds `apps/web/dist` and drops T3's `.well-known` app-link files.
4. Deploys.

Only stage `prod` attaches the public hostnames. Any other stage serves from workers.dev, so a personal stage can't take a hostname away from prod.

## One-time setup

Replace `$ACCOUNT_ID`, `$CF_ADMIN_TOKEN` (a token allowed to create tokens and read zones), `$ZONE_ID` (`b3hub.dev`'s zone) and `$CLERK_SECRET_KEY` (the hub Clerk production instance).

### 1. Cloudflare API token for the deploy

Create an account-owned token. Account permissions:

- **Workers Scripts Write**: upload the two Workers.
- **Account Settings Write** and **Secrets Store Write**: Alchemy's state store. It binds its auth token from the Secrets Store on every run, which takes Write. This is Alchemy's documented CI set.

Zone permissions, on `b3hub.dev` only:

- **Zone Read**
- **DNS Write** and **Workers Routes Write**: custom domains.
- **Single Redirect Write**, listed as "Dynamic URL Redirects Write" in some tables: the www → apex rule.

```sh
groups="$(curl -s "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/tokens/permission_groups" \
  -H "Authorization: Bearer $CF_ADMIN_TOKEN")"
id() { jq -r --arg n "$1" '.result[] | select(.name == $n) | .id' <<<"$groups"; }
curl -s -X POST "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/tokens" \
  -H "Authorization: Bearer $CF_ADMIN_TOKEN" -H "Content-Type: application/json" \
  --data "$(jq -n --arg acct "$ACCOUNT_ID" --arg zone "$ZONE_ID" \
    --arg scripts "$(id 'Workers Scripts Write')" --arg settings "$(id 'Account Settings Write')" \
    --arg secrets "$(id 'Secrets Store Write')" --arg zoneRead "$(id 'Zone Read')" \
    --arg dns "$(id 'DNS Write')" --arg routes "$(id 'Workers Routes Write')" \
    --arg redirect "$(id 'Dynamic URL Redirects Write')" '{
    name: "hub-web-deploy",
    policies: [
      { effect: "allow", resources: { ("com.cloudflare.api.account." + $acct): "*" },
        permission_groups: [{id: $scripts}, {id: $settings}, {id: $secrets}] },
      { effect: "allow", resources: { ("com.cloudflare.api.account.zone." + $zone): "*" },
        permission_groups: [{id: $zoneRead}, {id: $dns}, {id: $routes}, {id: $redirect}] }
    ] }')" | jq '{success, errors, value: .result.value}'
```

If any `id` comes back empty, look up the exact name with `jq -r '.result[].name' <<<"$groups"`. Cloudflare has renamed some groups ("Single Redirect Write" vs "Dynamic URL Redirects Write").

### 2. GitHub `web-prod` environment

```sh
repo=pangramlabs/t3code-project-hub
gh api -X PUT "repos/$repo/environments/web-prod" --input - <<<'{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
gh api -X POST "repos/$repo/environments/web-prod/deployment-branch-policies" -f name=main -f type=branch
gh variable set CLOUDFLARE_ACCOUNT_ID --env web-prod --repo "$repo" --body "$ACCOUNT_ID"
gh secret set CLOUDFLARE_API_TOKEN --env web-prod --repo "$repo"   # paste the token from step 1
```

The build reads the existing repository variables `HUB_RELAY_URL`, `HUB_CLERK_PUBLISHABLE_KEY`, `HUB_CLERK_JWT_TEMPLATE` and `HUB_CLERK_CLI_OAUTH_CLIENT_ID`. They need no change.

### 3. DNS

`b3hub.dev` is already an active zone (the relay's). There are no records to create: Worker custom domains create proxied records for `app.b3hub.dev`, `b3hub.dev` and `www.b3hub.dev` themselves. Attaching fails if one of those names already has an A, AAAA or CNAME record, so check first:

```sh
for name in b3hub.dev www.b3hub.dev app.b3hub.dev; do
  curl -s "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/dns_records?name=$name" \
    -H "Authorization: Bearer $CF_ADMIN_TOKEN" | jq -r '.result[] | "\(.id) \(.type) \(.name) \(.content)"'
done
# Delete only conflicting A/AAAA/CNAME records (keep MX/TXT):
curl -s -X DELETE "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/dns_records/<record_id>" \
  -H "Authorization: Bearer $CF_ADMIN_TOKEN"
```

### 4. Clerk (hub production instance)

- **Home URL → `https://b3hub.dev`.** Set it in the dashboard: Configure → Paths (`https://dashboard.clerk.com/~/paths`). The Backend API has no standalone setter. `home_url` exists only on `POST /v1/instance/change_domain`, which also moves the production domain, so don't use it for this.
- **Origins.** None needed. A production instance's Frontend API accepts any subdomain of its root domain (`b3hub.dev`) by default. Add `app` there only if you turn on the dashboard's subdomain allowlist. If Clerk still rejects the origin, set `allowed_origins`. This call replaces the whole list:

  ```sh
  curl -s -X PATCH https://api.clerk.com/v1/instance -H "Authorization: Bearer $CLERK_SECRET_KEY" \
    -H "Content-Type: application/json" -d '{"allowed_origins":["https://app.b3hub.dev"]}'
  ```

- **Redirect URL** allowlist entry for sign-in redirects back to the app:

  ```sh
  curl -s -X POST https://api.clerk.com/v1/redirect_urls -H "Authorization: Bearer $CLERK_SECRET_KEY" \
    -H "Content-Type: application/json" -d '{"url":"https://app.b3hub.dev/"}'
  ```

- **CLI OAuth application.** No change. `t3 connect` redirects to a loopback URL, not the hosted app.

### 5. First deploy and checks

Run the workflow in `plan` mode, then `deploy` (see [Deploying](#deploying)). Then:

```sh
curl -sI https://app.b3hub.dev/artifact-frame.html | grep -i -E 'connection-allowlist|content-security-policy'
curl -sI https://app.b3hub.dev/threads/x | grep -i -E 'x-frame-options|content-security-policy'
curl -sI https://www.b3hub.dev/ | grep -i -E '^(HTTP|location)'   # 301 → https://b3hub.dev/
curl -sI https://b3hub.dev/start | grep -i -E '^(HTTP|content-security-policy)'
curl -sI https://b3hub.dev/start/ | grep -i -E '^(HTTP|location)' # 307 → /start
curl -sI https://b3hub.dev/install.sh | grep -i -E '^(HTTP|content-type|cache-control)'
```
