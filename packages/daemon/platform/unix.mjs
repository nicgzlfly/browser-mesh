// macOS / Linux 共用: unix socket 通道、ps 查进程、sh 包装的 NM host、写进 user-data-dir 的 NM manifest
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const unixIpc = {
  ipcPath: (runDir, name) => path.join(runDir, `${name}.sock`),
  // 监听前清掉上次留下的 socket 文件; 监听后只给本用户读写
  beforeListen: (file) => { try { fs.unlinkSync(file); } catch {} },
  afterListen: (file) => fs.chmodSync(file, 0o600),
};

export function psProcs(ps = '/bin/ps') {
  return {
    procArgs(pid) { try { return execFileSync(ps, ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).trim(); } catch { return null; } },
    listProcs() {
      const out = execFileSync(ps, ['-axo', 'pid=,args='], { encoding: 'utf8' });
      return out.split('\n').map((l) => l.trim().match(/^(\d+) (.*)$/)).filter(Boolean).map((m) => ({ pid: Number(m[1]), args: m[2] }));
    },
    // NM host 包装脚本是 sh + exec, stub 的父进程就是 Chrome 主进程
    chromePidOfStub: () => process.ppid,
  };
}

// NM host 包装: 绝对路径 + 写死 BM_HOME(Chrome 拉起 host 时不带我们的环境变量)
export function writeShWrapper(binDir, { node, stub, bmHome }) {
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const f = path.join(binDir, 'browsermesh-nm-host');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(f, `#!/bin/sh\nBM_HOME=${q(bmHome)} exec ${q(node)} ${q(stub)} "$@"\n`);
  fs.chmodSync(f, 0o755);
  return f;
}
export const nmHostBin = (binDir) => path.join(binDir, 'browsermesh-nm-host');

// Chrome 在 macOS / Linux 都在 <user-data-dir>/NativeMessagingHosts/ 里找用户级 manifest
export function profileNm(profileDir, host) { return path.join(profileDir, 'NativeMessagingHosts', `${host}.json`); }
export function writeProfileNm(profileDir, host, manifest) {
  const f = profileNm(profileDir, host);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(manifest, null, 2) + '\n');
  return f;
}
export function removeProfileNm(profileDir, host) {
  const f = profileNm(profileDir, host);
  try { fs.unlinkSync(f); return f; } catch { return null; }
}
