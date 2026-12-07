# Security policy

B3 Project Hub is an unofficial fork of T3 Code. It is not affiliated with, endorsed by, or
maintained by T3 Tools, Inc.

## Report a vulnerability

Report vulnerabilities privately through
[GitHub private vulnerability reporting](https://github.com/pangramlabs/t3code-project-hub/security/advisories/new).
Do not open a public issue, pull request, or discussion for a security problem, and please do not
disclose it publicly until we have had a reasonable chance to investigate and ship a fix.

Include what you can of:

- The affected component, host, or release version.
- Steps to reproduce, or a proof of concept.
- The impact: which trust boundary is crossed and what an attacker gains.

[SECURITY.md](../SECURITY.md) describes the trust model (who is trusted with what and which
behavior is intended). Reading it first saves both of us time.

## Scope

In scope:

- Code in this repository, including Project Hub, the B3 relay, and the B3 release builds.
- B3-operated infrastructure: `b3hub.dev`, `app.b3hub.dev`, `relay.b3hub.dev`, and
  `clerk.b3hub.dev`.

Out of scope here:

- Vulnerabilities in upstream T3 Code that are not specific to this fork, and anything affecting
  T3 Tools-operated infrastructure (`t3.codes`, `app.t3.codes`, and their services). Report those to
  upstream T3 Code by following [its security policy](https://github.com/pingdotgg/t3code/security).
- Denial-of-service, spam, and social engineering of maintainers or users.

If you are not sure whether a problem is fork-specific, report it here. We will coordinate with
upstream when it affects them too.

## What to expect

This fork has a small maintainer team. We aim to acknowledge reports within a week and will keep
you updated in the advisory thread until it is resolved. We credit reporters in the published
advisory unless you ask us not to.

## Safe harbor

We will not pursue legal action against good-faith research that follows this policy: test only
against accounts and environments you own or have permission to use, avoid privacy violations and
service disruption, and give us a reasonable chance to fix the problem before disclosure.
