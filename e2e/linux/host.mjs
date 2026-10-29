// Linux 宿主 e2e(在 e2e/linux.sh 起的容器里跑, X11 = Xvfb): 安装 → daemon → NM 链路 → 确认门 → 剪贴板 / 截屏 → 卸载
// 容器里没有 Chrome: 用一个命令行带 --user-data-dir 的「假 Chrome」进程拉起 NM host 包装脚本, 验证 stub → daemon → /proc 认浏览器这条链
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = os.homedir();
const DATA = path.join(HOME, '.local/share/browsermesh');
const PROFILE = path.join(os.tmpdir(), 'fake-chrome-profile');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, failN = 0;
setTimeout(() => { console.log('✘ 整体超时(120s), 中止'); process.exit(2); }, 120000).unref();
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };
const node = (args, opts = {}) => spawnSync(process.execPath, args, { cwd: REPO, encoding: 'utf8', ...opts });
const cli = (...a) => { const r = node(['packages/daemon/cli.mjs', ...a]); return r.stdout + r.stderr; };
const have = (bin) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;

console.log('== 0. 环境');
if (process.env.BM_E2E_ALLOW_PS === '1') console.log('  · CI runner 保留 ps; NM 链路仍用 /proc 核对真实父进程');
else expect('没有 ps(进程查询必须走 /proc)', !have('ps'));
expect('X11 会话(Xvfb)', !!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY, process.env.DISPLAY);

console.log('== 1. 安装');
let r = node(['scripts/install.mjs', '--profile-dir', PROFILE, '--service-dry-run']);
expect('install.mjs 成功', r.status === 0, (r.stderr || '').trim().split('\n')[0]);
const nm = path.join(PROFILE, 'NativeMessagingHosts/dev.browsermesh.json');
const man = JSON.parse(fs.readFileSync(nm, 'utf8'));
const wrapper = path.join(DATA, 'bin/browsermesh-nm-host');
expect('NM manifest 写进 profile 的 NativeMessagingHosts, 指向包装脚本', man.path === wrapper && /^chrome-extension:\/\/[a-p]{32}\/$/.test(man.allowed_origins[0]), nm);
expect('包装脚本可执行', (fs.statSync(wrapper).mode & 0o111) !== 0);
expect('数据目录在 XDG 位置, 只给本用户', (fs.statSync(DATA).mode & 0o777) === 0o700, DATA);
const unitFile = r.stdout.match(/systemd-user (\S+\.service)/)?.[1];
const unit = unitFile && fs.readFileSync(unitFile, 'utf8');
expect('dry-run 生成 systemd --user 单元(ExecStart 是 node + daemon.mjs, 跟着图形会话)', !!unit && unit.includes(`ExecStart="${process.execPath}" "${path.join(REPO, 'packages/daemon/daemon.mjs')}"`) && /WantedBy=graphical-session.target/.test(unit), unitFile);
expect('安装提示里说明 X11 确认框默认拒绝', /X11/.test(r.stdout) && /默认拒绝/.test(r.stdout));
r = node(['scripts/install.mjs', '--profile-dir', PROFILE, '--no-service']);
expect('重复安装结果一致', r.status === 0 && JSON.parse(fs.readFileSync(path.join(DATA, 'install.json'), 'utf8')).profiles.length === 1);

console.log('== 2. daemon');
let daemon;
async function startDaemon() {
  daemon = spawn(process.execPath, ['packages/daemon/daemon.mjs'], { cwd: REPO, env: { ...process.env, BM_MCP_PORT: '47811', BM_PEER_PORT: '47810' }, stdio: ['ignore', 'pipe', 'pipe'] });
  daemon.log = ''; daemon.stdout.on('data', (d) => { daemon.log += d; }); daemon.stderr.on('data', (d) => { daemon.log += d; });
  for (let i = 0; i < 40 && !/listen .*ctl\.sock/.test(daemon.log); i++) await sleep(250);
}
async function stopDaemon() { const done = new Promise((res) => daemon.once('exit', res)); daemon.kill(); await done; }
await startDaemon();
const ctlSock = path.join(DATA, 'run/ctl.sock');
expect('daemon 起来, ctl.sock 只给本用户读写', fs.existsSync(ctlSock) && (fs.statSync(ctlSock).mode & 0o777) === 0o600, daemon.log.split('\n').find((l) => /ctl\.sock/.test(l)));
expect('cli status 通', /"ok": true/.test(cli('status')));

console.log('== 3. NM 链路: 假 Chrome → 包装脚本 → nm-stub → daemon, 按 /proc 认出 profile');
const fake = path.join(os.tmpdir(), 'fake-chrome.mjs');
fs.writeFileSync(fake, `
import { spawn } from 'node:child_process';
const h = spawn(${JSON.stringify(wrapper)}, ['chrome-extension://x/'], { stdio: ['pipe', 'pipe', 'inherit'] });
const body = Buffer.from(JSON.stringify({ type: 'hello', version: '0.0-linux', ua: 'Chrome/999.0 fake' }));
const len = Buffer.alloc(4); len.writeUInt32LE(body.length);
h.stdin.write(Buffer.concat([len, body]));
h.stdout.on('data', (d) => process.stdout.write('FROM_DAEMON ' + d.subarray(4).toString() + '\\n'));
setTimeout(() => process.exit(0), 4000);
`);
const fc = spawn(process.execPath, [fake, `--user-data-dir=${PROFILE}`], { stdio: ['ignore', 'pipe', 'inherit'] });
let fcOut = ''; fc.stdout.on('data', (d) => { fcOut += d; });
await sleep(2000);
const st = JSON.parse(cli('status')).result;
const b = st.browsers.find((x) => x.version === '0.0-linux');
expect('daemon 看到这个浏览器, 按假 Chrome 的 --user-data-dir 认成 profile:<目录名>', b?.id === `profile:${path.basename(PROFILE)}` && b.pid === fc.pid, JSON.stringify(b));
expect('daemon 经 stub 回了 latch 帧', /FROM_DAEMON .*"type":"latch"/.test(fcOut));
if (fc.exitCode === null) await new Promise((res) => fc.once('exit', res));

console.log('== 4. 确认门: X11 下默认拒绝一切升权');
cli('stop');
const dialogs = () => spawnSync('xdotool', ['search', '--name', 'Browser Mesh'], { encoding: 'utf8' }).stdout.trim();
r = cli('resume');
expect('cli resume → NOT_CONFIRMED, 说明 X11 能被代点、怎么打开', /NOT_CONFIRMED/.test(r) && /X11/.test(r) && /confirmFallback/.test(r), r.match(/"message": "([^"]*)/)?.[1]);
expect('没有弹任何对话框', !dialogs());
expect('急停仍然有效', /"stopped": true/.test(cli('status')));

console.log('== 5. 打开 confirmFallback=dialog 后: 弹 zenity, 而且本机别的程序(xdotool)真能代点「批准」—— 这就是默认拒绝的原因');
await stopDaemon();
const cfgFile = path.join(DATA, 'config.json');
const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, confirmFallback: 'dialog', confirmTimeoutSec: 20 }, null, 2));
await startDaemon();
const resume = spawn(process.execPath, ['packages/daemon/cli.mjs', 'resume'], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
let resumeOut = ''; resume.stdout.on('data', (d) => { resumeOut += d; });
const resumeDone = new Promise((res) => resume.once('exit', res)); // 先挂上: 它可能在我们找窗口时就已经退出了
let win = '';
for (let i = 0; i < 40 && !win; i++) { await sleep(250); win = dialogs().split('\n')[0]; }
const title = win && spawnSync('xdotool', ['getwindowname', win], { encoding: 'utf8' }).stdout.trim();
expect('弹出了 zenity 确认框', !!win, title);
// 缺省按钮是「拒绝」: Tab 到「批准」再回车 —— 一个普通 X11 客户端就能做到
// 用 XTest 发给当前焦点窗口(不带 --window: 那走 XSendEvent, 合成事件 GTK 会忽略, CI 上实测没生效)
// 只发一次: 重发的 Tab 会把焦点挪回「拒绝」。先给焦点(Xvfb 没有窗口管理器, 不用 windowactivate), 等刚映射的窗口能接键盘
spawnSync('xdotool', ['windowfocus', '--sync', win]);
await sleep(500);
spawnSync('xdotool', ['key', '--clearmodifiers', 'Tab', 'Return']);
await resumeDone;
expect('X11 下另一个程序代点成功: 急停被解除(所以默认不用这种对话框)', /"ok": true/.test(resumeOut) && /"stopped": false/.test(cli('status')), resumeOut.trim().replace(/\s+/g, ' ').slice(0, 300));
await stopDaemon();

console.log('== 6. 剪贴板 / 截屏(平台层直接调, 真 xclip / ImageMagick)');
const { loadPlatform } = await import('../../packages/daemon/platform/index.mjs');
const P = await loadPlatform('linux');
await P.clipboardWrite('中文 clipboard ✓');
expect('剪贴板写入后读回一致(中文不坏)', (await P.clipboardRead()) === '中文 clipboard ✓');
await P.clipboardWrite('test-only', { testName: 't' });
expect('测试模式走 SECONDARY 选区, 不碰用户剪贴板', (await P.clipboardRead({ testName: 't' })) === 'test-only' && (await P.clipboardRead()) === '中文 clipboard ✓');
expect('有 import → 截屏可用(只查不申请)', await P.screenAccess());
const shot = path.join(os.tmpdir(), 'shot.png');
await P.screenshot(shot);
expect('整屏截图是 PNG', fs.readFileSync(shot).subarray(1, 4).toString() === 'PNG', `${fs.statSync(shot).size} 字节`);

console.log('== 7. 卸载');
r = node(['scripts/uninstall.mjs', '--purge'], { env: { ...process.env, BM_HOME: HOME } });
expect('BM_HOME 指到用户目录 → 拒绝 purge, 什么都不删', r.status !== 0 && /范围太大/.test(r.stderr) && fs.existsSync(wrapper));
r = node(['scripts/uninstall.mjs', '--purge'], { input: '' });
expect('非交互又没加 --yes → 拒绝', r.status !== 0 && /--yes/.test(r.stderr) && fs.existsSync(DATA));
r = node(['scripts/uninstall.mjs', '--purge', '--yes']);
expect('卸载: NM manifest / 包装 / 数据目录都删掉', r.status === 0 && !fs.existsSync(nm) && !fs.existsSync(wrapper) && !fs.existsSync(DATA), r.stdout.trim().split('\n').filter((l) => l.startsWith('[ok]')).length + ' 项');

console.log(`\n结果: ${pass} 通过, ${failN} 失败`);
process.exit(failN ? 1 : 0);
