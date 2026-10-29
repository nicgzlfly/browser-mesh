# Contributing

Thanks for helping. Browser Mesh controls real browsers with real sign-ins, so changes are judged first on whether they keep the [security model](docs/security.md) intact.

## Before you open a pull request

```bash
npm ci
npm test                    # unit tests (Node >= 22.13)
npm run check:tools-doc     # docs/tools.md must match the tool schemas
gitleaks git --config .gitleaks.toml --staged   # or `gitleaks protect --staged` on older gitleaks
```

- **Tool documentation is generated.** Don't edit `docs/tools.md` by hand: change the tool schema or `scripts/tools-doc.template.md`, then run `npm run gen:tools-doc`.
- **End-to-end tests** run against an isolated test instance (`e2e/isolated.sh e2e/<test>.mjs`) and never touch your everyday Chrome or your installed daemon. Tests that download files must point downloads at a test directory first.
- **Scan before every commit:** gitleaks with the repository's `.gitleaks.toml`, and read your own diff for personal data — names, accounts, email addresses, home-directory paths, machine names, IP addresses. Maintainers also run a separate personal-data scan before publishing.
- **No personal configuration in the repository.** Your own site rules, presets, grants, device names and paths belong in your data directory (`$BM_HOME`), not in the code or the built-in presets. Built-in presets list well-known institutions only.
- Security issues go through [private reporting](SECURITY.md), not pull requests or public issues.

## Style

Keep changes small and focused, match the surrounding code, and add a test — including a case that must be refused — for anything that grants, checks or crosses a boundary.
