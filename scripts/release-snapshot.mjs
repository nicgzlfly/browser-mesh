#!/usr/bin/env node
// Exports a commit, never the worktree or its history. No network or publishing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

process.umask(0o077);
const repo = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
let ref = 'main', personalCheck;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--ref' && args[i + 1]) ref = args[++i];
  else if (args[i] === '--personal-check' && args[i + 1]) personalCheck = args[++i];
  else throw new Error('Usage: node scripts/release-snapshot.mjs --personal-check /path/to/private-check.sh [--ref main]');
}
if (!personalCheck || !path.isAbsolute(personalCheck) || !fs.statSync(personalCheck).isFile()) throw new Error('Pass an absolute path to the external personal-information scanner');
if (ref.startsWith('-')) throw new Error('Invalid ref');
// Do not let an inherited Git index/worktree/config redirect snapshot operations.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0' });
function run(command, argv, opts = {}) {
  const r = spawnSync(command, argv, { cwd: repo, env, maxBuffer: 100 * 1024 * 1024, timeout: 120000, ...opts });
  if (r.error || r.status !== 0) throw new Error(command + ' failed (' + (r.error?.code || r.status) + ')');
  return r.stdout;
}
const commit = run('git', ['rev-parse', '--verify', ref + '^{commit}']).toString().trim();
// Never overwrite a caller-selected directory. Failed scans remain private for inspection.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-mesh-snapshot-'));
const source = path.join(root, 'source');
const logs = path.join(root, 'scan-results');
const gitDir = path.join(root, 'verification.git');
fs.mkdirSync(source); fs.mkdirSync(logs);
try {
  const archive = run('git', ['archive', '--format=tar', commit]);
  run('tar', ['-xf', '-', '-C', source], { input: archive });
  // External symlinks can evade directory scans. Refuse all symlinks in release snapshots.
  function inspect(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (item.isSymbolicLink()) throw new Error('Snapshot contains a symlink; review before export');
      if (item.name === '.git') throw new Error('Unexpected Git metadata in archive');
      if (item.isDirectory()) inspect(path.join(dir, item.name));
    }
  }
  inspect(source);
  // A separate, new repository supplies git ls-files to the private scanner.
  // It is NOT part of source/, and imports no old commits or configuration.
  run('git', ['init', '--bare', '--template=', '--initial-branch=main', gitDir]);
  const scanEnv = { ...env, GIT_DIR: gitDir, GIT_WORK_TREE: source };
  const git = argv => run('git', argv, { cwd: source, env: scanEnv });
  git(['add', '--all', '--force', '.']);
  const files = git(['ls-files', '-z']).toString().split('\0').filter(Boolean);
  if (!files.length) throw new Error('Empty snapshot; refusing a vacuous scan');
  const config = path.join(source, '.gitleaks.toml');
  if (!fs.statSync(config).isFile()) throw new Error('Snapshot must contain its reviewed gitleaks config');
  function scan(name, command, argv) {
    const r = spawnSync(command, argv, { cwd: source, env: scanEnv, maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
    fs.writeFileSync(path.join(logs, name + '.log'), Buffer.concat([r.stdout || Buffer.alloc(0), r.stderr || Buffer.alloc(0)]));
    if (r.error || r.status !== 0) throw new Error(name + ' failed (' + (r.error?.code || r.status) + '); inspect private scan-results');
  }
  scan('gitleaks', 'gitleaks', ['dir', source, '--config', config, '--redact', '--no-banner', '--no-color', '--report-format', 'json', '--report-path', path.join(logs, 'gitleaks.json')]);
  const findings = JSON.parse(fs.readFileSync(path.join(logs, 'gitleaks.json'), 'utf8'));
  if (!Array.isArray(findings) || findings.length) throw new Error('Gitleaks report is not zero findings');
  scan('personal', 'bash', [personalCheck, source]);
  // Only the verification repository gets one fresh root commit, with neutral identity.
  git(['-c', 'user.name=Browser Mesh Contributors', '-c', 'user.email=contributors@browsermesh.invalid', '-c', 'commit.gpgSign=false', 'commit', '-m', 'Initial source snapshot']);
  if (git(['rev-list', '--count', 'HEAD']).toString().trim() !== '1') throw new Error('Unexpected verification history');
  const result = { status: 'passed', ref, sourceCommit: commit, files: files.length, gitleaks: 0, personalScannerExit: 0, sourceHasGitMetadata: false, verificationCommits: 1, author: 'Browser Mesh Contributors <contributors@browsermesh.invalid>' };
  fs.writeFileSync(path.join(logs, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ ...result, source, reports: logs }, null, 2));
} catch (e) {
  console.error('Snapshot NOT approved: ' + e.message + '\nPrivate inspection directory: ' + root);
  process.exitCode = 1;
}
