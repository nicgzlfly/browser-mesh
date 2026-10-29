#!/usr/bin/env node
// Sync a scanned commit into an existing publication checkout. Never fetch or push.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

process.umask(0o077);
const repo = fs.realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
let ref = 'main', target, checker;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--ref' && args[i + 1]) ref = args[++i];
  else if (args[i] === '--target' && args[i + 1]) target = args[++i];
  else if (args[i] === '--personal-check' && args[i + 1]) checker = args[++i];
  else throw new Error('Usage: release-sync.mjs --target /path/to/publication-checkout --personal-check /path/to/private-check.sh [--ref main]');
}
if (!target || !path.isAbsolute(target) || !checker || !path.isAbsolute(checker)) throw new Error('Target and personal checker must be absolute paths');
target = fs.realpathSync(target);
const inside = (a, b) => { const r = path.relative(a, b); return r === '' || (!r.startsWith('..' + path.sep) && r !== '..' && !path.isAbsolute(r)); };
if (inside(repo, target) || inside(target, repo)) throw new Error('Source and publication checkout must be separate directories');
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0' });
const identity = ['-c', 'user.name=Browser Mesh Contributors', '-c', 'user.email=contributors@browsermesh.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=' + os.devNull];
function run(bin, argv, cwd = target, opts = {}) {
  const r = spawnSync(bin, argv, { cwd, env, timeout: 120000, maxBuffer: 100 * 1024 * 1024, ...opts });
  if (r.error || r.status !== 0) throw new Error(bin + ' failed (' + (r.error?.code || r.status) + ')');
  return r.stdout;
}
const git = argv => run('git', argv).toString().trim();
const root = git(['rev-parse', '--show-toplevel']);
if (fs.realpathSync(root) !== target || !fs.lstatSync(path.join(target, '.git')).isDirectory()) throw new Error('Target must be the root of a standalone Git checkout');
if (git(['rev-parse', '--git-common-dir']) !== '.git') throw new Error('Linked worktrees are not publication checkouts');
const sourceCommon = fs.realpathSync(run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], repo).toString().trim());
if (sourceCommon === fs.realpathSync(path.join(target, '.git'))) throw new Error('Refusing to sync into development history');
if (git(['status', '--porcelain=v1', '--untracked-files=all', '--ignored'])) throw new Error('Publication checkout must be clean, including ignored files');
if (!git(['symbolic-ref', '--quiet', 'HEAD'])) throw new Error('Publication checkout needs an attached branch');
const before = git(['rev-parse', '--verify', 'HEAD']);
const oldFiles = run('git', ['ls-files', '-z']).toString().split('\0').filter(Boolean);
// Refuse links, submodules and nested Git metadata before touching the destination.
function inspect(dir, top = false) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (top && e.name === '.git') continue;
    if (e.name === '.git' || e.isSymbolicLink()) throw new Error('Publication files must not contain links or nested Git metadata');
    if (e.isDirectory()) inspect(path.join(dir, e.name));
    else if (!e.isFile()) throw new Error('Unexpected publication file type');
  }
}
inspect(target, true);
if (git(['ls-files', '--stage']).split('\n').some(l => l.startsWith('160000 '))) throw new Error('Publication submodules are unsupported');

// The existing exporter archives only the requested commit and performs both scans
// in a fresh verification repository. Failed scans leave the target untouched.
const snapshot = JSON.parse(run(process.execPath, [path.join(repo, 'scripts/release-snapshot.mjs'), '--ref', ref, '--personal-check', checker], repo).toString());
if (snapshot.status !== 'passed' || snapshot.gitleaks !== 0 || snapshot.personalScannerExit !== 0) throw new Error('Snapshot did not pass both scans');
if (git(['rev-parse', 'HEAD']) !== before || git(['status', '--porcelain=v1', '--untracked-files=all', '--ignored'])) throw new Error('Publication checkout changed while scanning');

// Replace only tracked publication files; preserve its Git directory and history.
// Missing files are removed so stale source cannot survive a sync.
for (const f of oldFiles) fs.unlinkSync(path.join(target, f));
function prune(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (dir === target && e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { prune(p); if (!fs.readdirSync(p).length) fs.rmdirSync(p); }
  }
}
prune(target);
for (const e of fs.readdirSync(snapshot.source)) fs.cpSync(path.join(snapshot.source, e), path.join(target, e), { recursive: true, preserveTimestamps: true });
run('git', ['add', '--all', '--force', '.']);
// Scan exactly the destination's staged files as well, before making a commit.
const logs = path.join(snapshot.reports, 'sync');
fs.mkdirSync(logs);
function scan(name, bin, argv) {
  const r = spawnSync(bin, argv, { cwd: target, env, timeout: 120000, maxBuffer: 32 * 1024 * 1024 });
  fs.writeFileSync(path.join(logs, name + '.log'), Buffer.concat([r.stdout || Buffer.alloc(0), r.stderr || Buffer.alloc(0)]));
  if (r.error || r.status !== 0) throw new Error(name + ' failed; no commit created. Inspect private scan logs: ' + logs);
}
scan('gitleaks', 'gitleaks', ['dir', target, '--config', path.join(target, '.gitleaks.toml'), '--redact', '--no-banner', '--no-color', '--report-format', 'json', '--report-path', path.join(logs, 'gitleaks.json')]);
const findings = JSON.parse(fs.readFileSync(path.join(logs, 'gitleaks.json'), 'utf8'));
if (!Array.isArray(findings) || findings.length) throw new Error('Destination gitleaks report is not zero findings');
scan('personal', 'bash', [checker, target]);
const diff = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: target, env });
if (diff.error || ![0, 1].includes(diff.status)) throw new Error('Unable to inspect staged changes');
if (diff.status === 1) run('git', [...identity, 'commit', '-m', 'sync: ' + new Date().toISOString().slice(0, 10)]);
console.log(JSON.stringify({ status: diff.status === 0 ? 'unchanged' : 'committed', target, commit: git(['rev-parse', 'HEAD']), files: snapshot.files, gitleaks: 0, personalScannerExit: 0, pushed: false, reports: snapshot.reports }, null, 2));
