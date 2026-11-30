# Hub release: desktop self-update

The fork's release train is [`.github/workflows/hub-release.yml`](../../.github/workflows/hub-release.yml). Its personal desktop build ("B3 Project Hub") updates itself the way upstream does: electron-updater's GitHub provider reads this repository's Releases, `nightly-mac.yml` on nightly prereleases (`v<upstream>-nightly.<date>.<run>`) and `latest-mac.yml` on the stable release marked latest (`v<upstream>-hub.<N>`). Every published personal build ships the feed file, the zip electron-updater installs, and both blockmaps.

electron-updater reads Releases without credentials, so while the repository is private every check gets a 404. The app treats that, an empty feed, a track with no release yet, and a release without its feed file as nothing to offer: no error and no app row in the Update dialog. A failed connection is still an error, even when electron-updater's retry of `latest-mac.yml` then 404s.

Hub versions do not line up with the npm `t3` releases a track switch checks (`0.1.13-hub.2` sorts below `0.1.13`), so the Hub switches tracks to whatever its own feed offers on the new track.

macOS installs an update only into a Developer ID signed and notarized app. The macOS job signs with `CSC_LINK` and `CSC_KEY_PASSWORD` and notarizes with `APPLE_API_KEY`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`. A publishing run fails without all five. Jobs in the `hub-release` environment also read repository-level secrets, so any of them can live at either level.

## CLI runtime archives

Each release attaches `t3-<version>-linux-{x64,arm64}.tar.gz` and `SHA256SUMS` in upstream's layout. The brand overlay points `CLI_RELEASE_REPOSITORY` in [`cliRelease.ts`](../../packages/shared/src/cliRelease.ts) at `releaseRepository` in `brand/brand.json`. So when a Hub desktop sets up an SSH host, it installs the desktop's own version from this repository. The remote's `t3 update`, `t3 service install`, and updates started from a client download from here too. Builds without the overlay, like local dev and `devbox-release.sh`, still use upstream's releases.

- No `darwin-arm64` archive is published yet, so a Mac cannot be an SSH host for a Hub desktop.
- `scripts/install.sh` still looks up upstream's releases. To install a Hub build by hand, run it with `T3CODE_VERSION=<version>` and `T3CODE_RELEASE_BASE_URL=https://github.com/bglick13/t3code-project-hub/releases/download`.

## Public flip checklist

- [ ] Publish a nightly after this change and install it by hand once. Builds before it have updates turned off at build time and ship no feed file, so they never update themselves.
- [ ] After the flip, `curl -sI https://github.com/bglick13/t3code-project-hub/releases.atom` answers 200, and so does `curl -sIL` on the newest nightly's `releases/download/<tag>/nightly-mac.yml`.
- [ ] The newest nightly tag carries `nightly-mac.yml`. electron-updater reads only the newest nightly, and an older release without the file offers nothing until the next nightly is published.
- [ ] Stable-track installs need a published `v<upstream>-hub.<N>` release marked latest. Until one exists, they are offered nothing.
- [ ] Do not create a release named `update-feed`. Upstream's updater reads `update-feed/nightly.json` from it, and the fork does not maintain that file.
