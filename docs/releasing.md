# Preparing a source snapshot

This workflow prepares files for a human to publish. It does not create a remote repository, push, install services or run browser/confirmation end-to-end tests.

## Tool documentation

Edit prose, error explanations and table ordering in `scripts/tools-doc.template.md`. Parameter cells and tool scopes come from the implementation; `batch` explicitly uses each step's scope. New tools need both a scope and a parameter placeholder in the template; missing or duplicate placeholders fail before writing.

```sh
npm ci --ignore-scripts
npm run gen:tools-doc
npm run check:tools-doc
```

The generator must say `zero diff` on a repeated run. Review intentional schema/documentation changes and commit them before exporting; the exporter never includes uncommitted changes.

## Export and scan

Requirements: Node.js, Git, tar, bash, gitleaks with the `dir` command, and a trusted external personal-information checker. The checker must accept a directory argument and exit nonzero for any finding or execution failure. Keep its private keyword list outside this repository.

```sh
node scripts/release-snapshot.mjs --personal-check /path/to/private-check.sh
# Explicitly export a different committed ref (e.g. the integrated release branch):
node scripts/release-snapshot.mjs --ref release-prep --personal-check /path/to/private-check.sh
```

The default ref is local `main`; there is no automatic fetch. The ref is resolved once to a commit before export, so later branch movement does not change that run. Ensure all intended release changes have been integrated into the ref you select. No historical commits, ignored runtime files or working-tree changes are copied by `git archive`.

The script creates a new private temporary directory each time:

- `source/`: the exported files, **without `.git` or old history**. Only this directory is a publication candidate.
- `scan-results/`: redacted gitleaks output, personal-checker output and, only after success, `result.json`. Keep these private; the personal checker may print matching personal text on failure.
- `verification.git/`: a separate fresh Git repository used to supply the checker's file list. It has one new root commit with a neutral author, no old history and no remote. Do not publish this directory or the whole temporary parent.

Success requires gitleaks to return zero findings using the snapshot's reviewed `.gitleaks.toml`, and the personal checker to exit zero. Symlinks and empty exports are refused. Failed commands or scans exit nonzero and do not create a success record; their private temporary directory is retained for inspection, not automatically deleted. Scan success is not a security-audit certification: review the scope and allowlist, binary artifacts and platform limitations before publishing.

For a new public or private repository, copy **only `source/`** into a new directory and initialize a new repository there. Use a non-personal author and committer identity (the verification commit uses `Browser Mesh Contributors <contributors@browsermesh.invalid>`). Never push or mirror the development repository's existing history. Publishing is a separate human-authorized step.

## Sync an existing publication checkout

```sh
node scripts/release-sync.mjs --target /path/to/publication-checkout --personal-check /path/to/private-check.sh
# Include committed release preparation changes explicitly:
node scripts/release-sync.mjs --ref release-prep --target /path/to/publication-checkout --personal-check /path/to/private-check.sh
```

The target must be a separate, standalone Git checkout on an attached branch, with an existing commit and a completely clean tree (including ignored files). Development worktrees, symlinks, submodules and nested Git repositories are refused. This command replaces the target's tracked source, including removing files absent from the exported ref, while preserving its publication history and remote configuration. It never imports development history, fetches or pushes.

Both scans run on the exported snapshot before the target is touched, and again on the destination before committing. Failure creates no commit; if a destination scan fails, the staged changes remain for inspection. Private scan logs stay outside the checkout. A successful change creates one commit authored and committed by `Browser Mesh Contributors <contributors@browsermesh.invalid>`, with only `sync: YYYY-MM-DD` (UTC date) as its message. An identical snapshot creates no extra commit. Local source hashes are kept out of publication commit messages.

## CI coverage

The workflow runs Node 24 unit tests on Ubuntu, Windows and macOS. Ubuntu also runs the Linux host integration test under Xvfb with real desktop utilities and a fake browser. Windows parses generated PowerShell, runs the helper's .NET 8 logic tests, then uses runner-provided Chrome for `e2e/windows/ui-helper.mjs`. Its `BM_E2E_OUT` directory is uploaded even after failure. The runner's first results are required before claiming real Windows UI verification; macOS runs unit tests only.
