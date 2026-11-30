<p align="center">
  <img src="../brand/icon-macos.svg" width="96" height="96" alt="B3 Project Hub icon" />
</p>

<h1 align="center">B3 Project Hub</h1>

<p align="center"><strong>An unofficial fork based on the T3 Code source code. Not affiliated with T3 Tools, Inc.</strong></p>

B3 Project Hub is a personal fork of [T3 Code](https://github.com/pingdotgg/t3code). It adds Project Hub: shared memory, versioned artifacts, a task board, and always-on coordinator agents for each project. Everything else, including the providers it can run, comes from T3 Code.

It is not an official T3 Code build. T3 Tools, Inc. does not make, endorse, or support it. It is shared as-is, with no support or warranty, so please don't report problems with it to T3 Code.

## Install

macOS is the only supported platform for now.

1. Download the latest `.dmg` from [Releases](https://github.com/bglick13/t3code-project-hub/releases).
2. Drag B3 Project Hub into Applications and open it.

The app installs beside official T3 Code and keeps its own data in `~/.projecthub`.

## T3 Connect

Remote access through T3 Connect uses the T3 Connect relay run by T3 Tools, Inc. B3 Project Hub is not affiliated with T3 Tools. You can also connect over your local network or Tailscale without it.

Sign in to T3 Connect with an email code. Apple, GitHub, Google, and Microsoft sign-in and passkeys aren't available in this app.

## Privacy

This app sends no product analytics or feedback reports.

## Building from source

The source in this repository still says "T3 Code", so it rebases cleanly onto upstream. Release builds apply the B3 Project Hub name and icons from [`brand/`](../brand/brand.json) to a throwaway worktree:

```sh
node scripts/projectHub/brand-overlay.ts apply --flavor public
node scripts/projectHub/brand-overlay.ts verify --worktree ../t3code-brand-public-<sha>
```

## License and trademarks

The source code is MIT licensed; see [LICENSE](../LICENSE). "T3 Code", "T3 Connect", "T3 Tools", and the T3 logos are trademarks of T3 Tools, Inc. This fork uses them only to say where it comes from; see upstream's [TRADEMARK.md](../TRADEMARK.md).
