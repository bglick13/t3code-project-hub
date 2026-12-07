# Contributing to B3 Project Hub

B3 Project Hub is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). It is not
affiliated with, endorsed by, or maintained by T3 Tools, Inc. The fork adds Project Hub (shared
boards, memory, artifacts, and coordinators across projects) plus the B3-hosted app and relay at
`b3hub.dev`.

A small team maintains it, so review time is the bottleneck. Small, well-evidenced changes land
fastest.

## Where things go

- **Bugs in B3 Project Hub:** open a
  [bug report](https://github.com/pangramlabs/t3code-project-hub/issues/new?template=bug_report.yml).
- **Ideas and improvements:** open a
  [feature request](https://github.com/pangramlabs/t3code-project-hub/issues/new?template=feature_request.yml).
- **Security vulnerabilities:** report them
  [privately](https://github.com/pangramlabs/t3code-project-hub/security/advisories/new). See the
  [security policy](.github/SECURITY.md).
- **Problems that also happen in upstream T3 Code** and have nothing to do with Project Hub or the
  B3-hosted services: report them to [pingdotgg/t3code](https://github.com/pingdotgg/t3code), where
  the fix reaches everyone and can be merged into this fork from there.

Search open issues and PRs first. A comment with a repro on an existing issue beats a duplicate.

## Pull requests

Open PRs against `main` on
[pangramlabs/t3code-project-hub](https://github.com/pangramlabs/t3code-project-hub). For anything larger
than an obvious bug fix, open an issue first so we can agree on the approach before you write it.
Changes that diverge from upstream T3 Code outside the Project Hub areas make every upstream merge
harder, so we are cautious about them.

A PR can follow every rule here and still be closed. We do not owe a review or a merge, but we will
say why when we close one.

<a id="one-problem"></a>

### One problem per PR

Fix one problem. Include every change that fix needs across contracts, server, clients, tests, and
docs. Cleanup, refactors, and a second fix go in their own PRs.

<a id="verification"></a>

### Show that it works

Say what was wrong (or what your change adds), how you checked it, and what you saw. "Tests pass"
is not evidence. Run `vp run check:changed` before you push.

UI changes need before and after screenshots, and a short video when motion or timing matters.
Upload them to the PR; do not commit them.

Name the model and harness that wrote the code, if any.

<a id="open-pr-limit"></a>

### Review process

Fork PRs require maintainer approval before CI runs, and PRs are reviewed manually rather than by
automated triage bots. Keep PRs small, focused, and rebased against `main`; stale or conflicting
PRs may be closed to keep the queue manageable.

<a id="conflict-window"></a><a id="closure-and-reconsideration"></a>

### When your PR is closed

Address the reason and comment on the PR, or open a focused replacement PR that links the old one.

## Conduct

Spamming the repository with automation or repeated pings may result in issues or PRs being closed
and accounts being blocked.

## Branding

The MIT license covers source code only. Do not add T3 Code names, logos, or other
branding that suggests this fork is official; see [TRADEMARK.md](TRADEMARK.md).

## Setup

See the [development runbook](docs/operations/00_development.md#first-checkout).
