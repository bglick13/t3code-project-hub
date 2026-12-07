<p align="center">
  <img src="../brand/icon-macos.svg" width="96" height="96" alt="B3 Project Hub icon" />
</p>

<h1 align="center">B3 Project Hub</h1>

<p align="center"><strong>An unofficial fork based on the T3 Code source code. Not affiliated with T3 Tools, Inc.</strong></p>

B3 Project Hub is a personal fork of [T3 Code](https://github.com/pingdotgg/t3code). It adds Project Hub: shared memory, versioned artifacts, a task board, and always-on coordinator agents for each project. Everything else, including the providers it can run, comes from T3 Code.

It is not an official T3 Code build. T3 Tools, Inc. does not make, endorse, or support it. It is shared as-is, with no support or warranty, so please don't report problems with it to T3 Code.

## Install

Current GitHub Releases ship the desktop app for Apple Silicon macOS (`.dmg`) and Linux `x64`/`arm64` CLI/server archives for remote devboxes.

1. Download the latest `.dmg` from [Releases](https://github.com/pangramlabs/t3code-project-hub/releases) (or follow the [get-started guide](https://b3hub.dev/start)).
2. Drag B3 Project Hub into Applications and open it.
3. On iPhone, install the public beta via [TestFlight](https://testflight.apple.com/join/13ycxvTs).

The app uses the `projecthub://` URL scheme and stores its data in `~/.t3` for seamless upgrades.

## Remote access

The desktop app and direct pairing over your local network or Tailscale work with no account. Hosted remote access (**B3 Connect** in the app) uses the self-hosted B3 Project Hub relay (`relay.b3hub.dev`, with tunnels isolated on `b3tunnels.dev`) and hosted web client (`app.b3hub.dev`), and is open to public sign-ups during free beta (up to 3 active managed tunnels and 20 linked environments per account) at [accounts.b3hub.dev](https://accounts.b3hub.dev). B3 Project Hub is not affiliated with T3 Tools.

## Privacy

Source builds send no product analytics or feedback reports. Official B3 Project Hub releases only send analytics or opt-in feedback to our own PostHog project when configured at build time (never to T3 Tools), and respect Do Not Track and in-app settings.

## Building from source

The source in this repository still says "T3 Code", so it rebases cleanly onto upstream. Release builds apply the B3 Project Hub name and icons from [`brand/`](../brand/brand.json) to a throwaway worktree:

```sh
node scripts/projectHub/brand-overlay.ts apply
node scripts/projectHub/brand-overlay.ts verify --worktree ../t3code-brand-<sha>
```

## License and trademarks

The source code is MIT licensed; see [LICENSE](../LICENSE). "T3 Code", "T3 Connect", "T3 Tools", and the T3 logos are trademarks of T3 Tools, Inc. This fork uses them only to say where it comes from; see upstream's [TRADEMARK.md](../TRADEMARK.md).
