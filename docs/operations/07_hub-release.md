# Hub release: desktop self-update

The fork's release train is [`.github/workflows/hub-release.yml`](../../.github/workflows/hub-release.yml). Its desktop build ("B3 Project Hub") updates itself the way upstream does: electron-updater's GitHub provider reads this repository's Releases, `nightly-mac.yml` on nightly prereleases (`v<upstream>-nightly.<date>.<run>`) and `latest-mac.yml` on the stable release marked latest (`v<upstream>-hub.<N>`). Every published desktop build ships the feed file, the zip electron-updater installs, and both blockmaps.

electron-updater reads Releases without credentials, so while the repository is private every check gets a 404. The app treats that, an empty feed, a track with no release yet, and a release without its feed file as nothing to offer: no error and no app row in the Update dialog. A failed connection is still an error, even when electron-updater's retry of `latest-mac.yml` then 404s.

Hub versions are not on npm (`0.1.13-hub.2` sorts below `0.1.13`), so a Hub build's track switch looks up the newest release on the new track in this repository's releases. It reads that release's database migration head from its `t3-manifest.json` asset. The desktop app takes whatever its own feed offers on the new track. A remote is blocked from crossing tracks when the release has no manifest asset, because nothing proves the release can open its database. Servers report the repository they install from. Web, mobile and desktop send a server a version or a track only from its own repository, and list any other server as skipped. A server that reports no repository counts as upstream's. That includes Hub hosts built before the report existed: their updates do download from upstream, so they need one manual update to a Hub build (`T3CODE_RELEASE_BASE_URL` pointed at this repository's `releases/download`).

macOS installs an update only into a Developer ID signed and notarized app. The macOS job signs with `CSC_LINK` and `CSC_KEY_PASSWORD` and notarizes with `APPLE_API_KEY`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`. A publishing run fails without all five. Jobs in the `hub-release` environment also read repository-level secrets, so any of them can live at either level.

## Desktop Clerk OAuth callback and allowed origins

Branded desktop builds register only `projecthub://` in macOS `Info.plist` (and in Linux desktop entries), so `@clerk/electron` sends browser OAuth callbacks to `projecthub://app/`. Electron still loads the renderer from `t3code://app` so upgrades preserve Chromium `localStorage` and `IndexedDB`. Configure the Hub Clerk instance (`clerk.b3hub.dev`) so its SSO redirect allowlist includes `projecthub://app/` while `allowed_origins` keeps `t3code://app` (alongside `t3code-dev://app` for local dev).

## CLI runtime archives

Each release attaches `t3-<version>-linux-{x64,arm64}.tar.gz`, `t3-<version>-darwin-arm64.tar.gz`, `SHA256SUMS`, and `t3-manifest.json` in upstream's layout. The brand overlay points `CLI_RELEASE_REPOSITORY` in [`cliRelease.ts`](../../packages/shared/src/cliRelease.ts) at `releaseRepository` in `brand/brand.json`. So when a Hub desktop sets up an SSH host, it installs the desktop's own version from this repository. The remote's `t3 update`, `t3 service install`, and updates started from a client download from here too. Builds without the overlay, like local dev and `devbox-release.sh`, still use upstream's releases. That is why `build-ios-testflight.ts` builds an app only from a tree with the brand overlay.

- Hub releases publish Linux `x64`/`arm64` CLI archives and a Developer ID signed, notarized Apple Silicon macOS (`darwin-arm64`) CLI archive (built in `desktop_mac` using the same signing and notary credentials as the DMG), so Apple Silicon Macs can install the CLI via `scripts/install.sh` and act as SSH hosts for Hub desktops. Intel Macs (`darwin-x64`, where Node SEA is unsupported) and Windows (`win32-*`) remain unsupported for Hub CLI archives—Intel Mac users can run a server from source or use `https://app.b3hub.dev`, and Windows users can use `https://app.b3hub.dev`.
- `scripts/install.sh` and `scripts/install.ps1` default to this repository's releases (`T3CODE_CHANNEL=stable` resolves `v<upstream>-hub.<N>`; `T3CODE_VERSION` and `T3CODE_RELEASE_BASE_URL` override as upstream). `install.sh` supports Linux (`x64`/`arm64`) and Apple Silicon macOS (`darwin-arm64`) and fails early on Intel Macs (`darwin-x64`); without `T3CODE_RELEASE_BASE_URL`, `install.ps1` fails early on Windows with `https://app.b3hub.dev` instead of failing with a 404.

## Changelog (`b3hub.dev/changelog`)

`HUB_CHANGELOG.md` at the repo root is the single source of truth for both `b3hub.dev/changelog` and GitHub Release notes (which also feed the desktop app's Update dialog).

1. Edit [`HUB_CHANGELOG.md`](../../HUB_CHANGELOG.md): add plain-English bullets under `## Unreleased` (using `### New`, `### Improved`, or `### Fixed`), or stamp a dated section (`## <tag> — YYYY-MM-DD`) at the top (newest-first) once the release tag is known.
2. Regenerate the static page and verify it passes validation:
   ```bash
   vp run --filter @t3tools/hub-web changelog:build
   node scripts/projectHub/release-changelog.ts validate
   ```
3. Run `.github/workflows/hub-release.yml` as usual—its `assemble` job extracts the matching `<tag>` section (falling back to non-empty `## Unreleased` for nightly builds before stamping the run number) and embeds the curated notes plus a `https://b3hub.dev/changelog` link into `release-bundle/notes.md`. When curated notes are present, `publish` omits `--generate-notes` so GitHub's generated PR list does not crowd curated highlights out of the desktop Update dialog; if no curated notes are found, `publish` falls back to `--generate-notes`.
4. Deploy `.github/workflows/hub-web-deploy.yml` alongside `hub-release.yml` so `b3hub.dev/changelog` reflects the newly stamped release. (`infra/hub-web` tests enforce that `landing/changelog/index.html` matches `HUB_CHANGELOG.md` byte-for-byte.)

## External TestFlight distribution

Set `vars.HUB_IOS_EXTERNAL_BETA_GROUPS` (in the `hub-release` environment or repository variables) to a comma-separated list of external TestFlight beta group names/IDs—or `*` for all external groups—so `hub-release.yml`'s non-blocking `ios_distribute` job waits for Apple processing on Ubuntu, populates `en-US` What to Test from `HUB_CHANGELOG.md`, attaches the build, and submits Beta App Review. When unset, `ios_distribute` skips cleanly without touching App Store Connect.

## Public flip checklist

- [ ] Publish a nightly after this change and install it by hand once. Builds before it have updates turned off at build time and ship no feed file, so they never update themselves.
- [ ] After the flip, `curl -sI https://github.com/pangramlabs/t3code-project-hub/releases.atom` answers 200, and so does `curl -sIL` on the newest nightly's `releases/download/<tag>/nightly-mac.yml`.
- [ ] The newest nightly tag carries `nightly-mac.yml`. electron-updater reads only the newest nightly, and an older release without the file offers nothing until the next nightly is published.
- [ ] Stable-track installs need a published `v<upstream>-hub.<N>` release marked latest. Until one exists, they are offered nothing.
- [ ] Do not create a release named `update-feed`. Upstream's updater reads `update-feed/nightly.json` from it, and the fork does not maintain that file.
