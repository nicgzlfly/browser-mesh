// Windows PowerShell 脚本语法校验(e2e/win-ps.sh 调用): 经替身跑一遍 win32 平台的各个功能, 把生成的 PowerShell 脚本落成 .ps1(只给语法解析用)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [repo, out] = process.argv.slice(2);
const { loadPlatform } = await import(pathToFileURL(path.resolve(repo, 'packages/daemon/platform/index.mjs')).href);
fs.mkdirSync(out, { recursive: true });
const seen = new Map();
const keep = (s) => { if (!seen.has(s)) seen.set(s, seen.size); };
const p = await loadPlatform('win32', {
  env: { LOCALAPPDATA: 'C:\\x' }, home: 'C:\\u', exists: () => false, ppid: 1,
  runPs: async (s) => { keep(s); return { code: 0, out: s.includes('UserConsent') ? 'UNAVAILABLE:x' : 'RESULT:Yes', err: '' }; },
  runSync: (bin, args) => { if (bin === 'powershell.exe') keep(args.at(-1)); return /ForEach-Object/.test(args.at(-1)) && /CreationDate/.test(args.at(-1)) ? '7\t1\tcmd.exe\tT\tcmd.exe /c "C:\\h\\bin\\browsermesh-daemon.cmd"' : ''; }, // 给 stop 一行进程表, 复查脚本才会生成
});
await p.confirm('t', 'd', 5, { fallback: 'dialog' });
await p.clipboardRead(); await p.clipboardWrite('x'); await p.screenshot('C:\\s.png');
p.confirmMode(); p.service.stop('l', { bmHome: 'C:\\h' }); p.procArgs(5); p.listProcs(); p.chromePidOfStub();
for (const [s, i] of seen) fs.writeFileSync(path.join(out, `s${i}.ps1`), s);
console.log(`${seen.size} 个脚本 → ${out}`);
