// macOS UI 助手: 只认 daemon(PID + node + 命令行带 daemon 脚本), socket 600, 没授权不弹系统框、只报 NO_PERMISSION
// 本测试进程扮演 daemon(把自己的 PID 写进 pid 文件, 把自己的脚本路径当 daemon 脚本); 另起进程扮演想冒充的 agent
// 用法: node e2e/ui-helper.mjs(只在 macOS; 会先编译助手到 .dev-run/ui)
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ME = fileURLToPath(import.meta.url);
let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const app = execFileSync(path.join(REPO, 'scripts/build-ui-helper.sh'), [path.join(REPO, '.dev-run/ui')], { encoding: 'utf8' }).trim().split('\n').at(-1).replace(/\(.*$/, '');
const BIN = path.join(app, 'Contents/MacOS/BrowserMeshUIHelper');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bmui-'));
const SOCK = path.join(dir, 'ui.sock'), PIDF = path.join(dir, 'daemon.pid');

console.log('== 1. 只查授权, 不弹系统框');
const chk = JSON.parse(execFileSync(BIN, ['--check'], { encoding: 'utf8' }));
expect('--check 返回版本和授权状态', chk.version && typeof chk.trusted === 'boolean', JSON.stringify(chk));

const helper = spawn(BIN, ['--serve', SOCK, '--daemon-pid-file', PIDF, '--daemon-script', ME], { stdio: ['ignore', 'pipe', 'inherit'] });
process.on('exit', () => helper.kill()); // 中途出错也停掉助手
for (let i = 0; i < 40 && !fs.existsSync(SOCK); i++) await sleep(100);
expect('socket 只给本用户读写', (fs.statSync(SOCK).mode & 0o777) === 0o600);

const ask = (cmd, args = {}) => new Promise((res) => {
  const c = net.connect(SOCK); let b = '';
  c.on('data', (d) => { b += d; if (b.includes('\n')) { res(JSON.parse(b.split('\n')[0])); c.end(); } });
  c.on('error', (e) => res({ ok: false, error: { code: 'CONNECT', message: e.message } }));
  c.write(JSON.stringify({ id: 1, cmd, args }) + '\n');
});

console.log('== 2. 调用方核对');
fs.writeFileSync(PIDF, String(process.pid));
let r = await ask('status');
expect('daemon(PID 对、是 node、命令行带 daemon 脚本) → 放行', r.ok && r.result.version === chk.version, JSON.stringify(r));
r = await ask('describe', { pid: process.pid });
expect('没授权 → NO_PERMISSION(不弹系统授权框)', !chk.trusted ? r.error?.code === 'NO_PERMISSION' : r.error?.code === 'NOT_ALLOWED', JSON.stringify(r.error));

fs.writeFileSync(PIDF, '1');
r = await ask('status');
expect('pid 文件里不是我 → 拒绝', r.error?.code === 'NOT_ALLOWED' && /PID 对不上/.test(r.error.message), r.error?.message);

// 冒充者 1: 另一个 node 进程, 把自己的 PID 写进 pid 文件(同用户能改这个文件), 但命令行里没有 daemon 脚本
const imposter = path.join(dir, 'imposter.mjs');
fs.writeFileSync(imposter, `import fs from 'node:fs'; import net from 'node:net';
fs.writeFileSync(${JSON.stringify(PIDF)}, String(process.pid));
const c = net.connect(${JSON.stringify(SOCK)}); let b = '';
c.on('data', (d) => { b += d; if (b.includes('\\n')) { process.stdout.write(b.split('\\n')[0]); c.end(); } });
c.write(JSON.stringify({ id: 1, cmd: 'status' }) + '\\n');`);
r = JSON.parse(execFileSync(process.execPath, [imposter], { encoding: 'utf8' }));
expect('别的 node 进程改了 pid 文件也不行(命令行里没有 daemon 脚本)', r.error?.code === 'NOT_ALLOWED' && /命令行/.test(r.error.message), r.error?.message);

// 冒充者 2: 不是 node(python), 命令行里还特意带上 daemon 脚本路径
const py = `import os, socket, sys
open(${JSON.stringify(PIDF)}, 'w').write(str(os.getpid()))
s = socket.socket(socket.AF_UNIX); s.connect(${JSON.stringify(SOCK)}); s.sendall(b'{"id":1,"cmd":"status"}\\n')
print(s.makefile().readline().strip())`;
r = JSON.parse(execFileSync('/usr/bin/python3', ['-c', py, ME], { encoding: 'utf8' }));
expect('不是 node 的进程(哪怕命令行带 daemon 脚本) → 拒绝', r.error?.code === 'NOT_ALLOWED' && /不是 node/.test(r.error.message), r.error?.message);

fs.writeFileSync(PIDF, String(process.pid));
r = await ask('click_anything', { x: 1, y: 1 });
expect('没有通用点击命令', r.error?.code === 'BAD_ARGS' && /未知命令/.test(r.error.message));

helper.kill();
console.log(`\n结果: ${pass} 通过, ${failN} 失败`);
process.exit(failN ? 1 : 0);
