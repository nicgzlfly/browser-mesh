# Security policy

## Reporting a vulnerability

Please report security issues **privately** through GitHub's [private vulnerability reporting](https://github.com/nicgzlfly/browser-mesh/security/advisories/new) (the repository's **Security** tab → **Report a vulnerability**). Do not open a public issue, pull request or discussion for a vulnerability.

Include what you can: the affected component (daemon, extension, UI helper, relay, controller client), platform and versions, steps to reproduce, and what an attacker gains. Leave out real credentials, cookies and personal data — redact them from logs and screenshots.

This is a personal open-source project maintained in spare time. Reports are acknowledged as soon as practical; there is no bug bounty.

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x (latest) | yes |
| anything older | no |

Fixes go into the latest release only.

## What counts as a vulnerability

Browser Mesh lets AI agents act in a real browser, so read the [security model and its limitations](docs/security.md) first. Examples of issues we want to hear about:

- an agent or remote peer gets a scope, site or tab it was not granted, or goes around the emergency stop;
- a privilege change takes effect without a person approving it in the confirmation dialog;
- a process other than the daemon gets the UI helper to act, or the helper touches anything that is not Chrome;
- saved passwords, typed passwords or other secrets reach an agent, the audit log or a remote peer;
- the relay or remote-support channel can be read or hijacked without the check code being compared.

Known, documented limitations — for example that processes running as the same OS user can change the daemon's code and data, or that a hostile page can remove the overlay — are not vulnerabilities by themselves; see [docs/security.md](docs/security.md#limitations--what-this-does-not-protect-against).
