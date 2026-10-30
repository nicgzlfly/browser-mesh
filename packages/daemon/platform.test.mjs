// 宿主平台层单测: 接口齐全 / 确认门「点得到就默认拒绝」/ 各平台生成的命令与文件(外部命令一律 mock, 不弹真对话框)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadPlatform } from './platform/index.mjs';
import { gateRefusal } from './confirm.mjs';

const API = ['dirs', 'ipcPath', 'beforeListen', 'afterListen', 'procArgs', 'listProcs', 'chromePidOfStub', 'chromePath', 'dailyUserDataDir', 'launchDaily',
  'confirmMode', 'confirm', 'clipboardRead', 'clipboardWrite', 'screenAccess', 'screenHelp', 'screenshot',
  'writeNmWrapper', 'nmHostBin', 'registerNm', 'unregisterNm', 'service', 'installHint', 'uiHelper'];
// 三平台一致的约束: 平台层不给「点任意坐标 / 任意 UI 元素」, 也不给读凭据存储
const FORBIDDEN = /click|tap|press|mouse|uia|accessib|password|credential|keychain|secret/i;

// 记录所有外部命令, 按 bin 返回预设输出
test('darwin 锁屏判断: 读 ioreg 的 CGSSessionScreenIsLocked; 读不到按没锁算', async () => {
  const locked = await loadPlatform('darwin', { run: mockRun({ ioreg: '  | "IOConsoleUsers" = ({"CGSSessionScreenIsLocked"=Yes,"kCGSSessionOnConsoleKey"=Yes})' }).run, home: '/home-u' });
  assert.equal(await locked.screenLocked(), true);
  const open = await loadPlatform('darwin', { run: mockRun({ ioreg: '  | "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes})' }).run, home: '/home-u' });
  assert.equal(await open.screenLocked(), false);
  const broken = await loadPlatform('darwin', { run: mockRun({ ioreg: new Error('no ioreg') }).run, home: '/home-u' });
  assert.equal(await broken.screenLocked(), false);
});

function mockRun(replies = {}) {
  const calls = [];
  const run = async (bin, args, opts = {}) => {
    calls.push({ bin, args, input: opts.input, env: opts.env });
    const r = replies[path.basename(bin)];
    if (r instanceof Error) throw r;
    return Buffer.from(typeof r === 'function' ? r(args, opts) : (r ?? ''));
  };
  return { run, calls };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bm-plat-'));
const unixHost = { skip: process.platform === 'win32' ? 'POSIX paths / executable shell wrapper require a Unix host; covered by Linux and macOS CI' : false };

test('确认门: 弹不出 → 拒绝; 其他程序能代点 → 默认拒绝, 宿主设 confirmFallback=dialog 才用', () => {
  assert.match(gateRefusal({ available: false, how: '没有图形会话' }), /弹不出/);
  assert.match(gateRefusal({ available: true, agentProof: false, how: 'X11 对话框' }, null), /默认不用.*confirmFallback/);
  assert.equal(gateRefusal({ available: true, agentProof: false, how: 'X11 对话框' }, 'dialog'), null);
  assert.equal(gateRefusal({ available: true, agentProof: true, how: 'x' }, null), null);
  assert.match(gateRefusal({ available: true, agentProof: false, how: 'x' }, 'yes'), /默认不用/, '只认 "dialog" 这个值');
});

test('darwin: 接口齐全, 不导出点击 / 读凭据类接口', async () => {
  const p = await loadPlatform('darwin', { run: mockRun().run, home: '/home-u' });
  for (const k of API) assert.ok(k in p, `缺 ${k}`);
  for (const k of Object.keys(p)) assert.doesNotMatch(k, FORBIDDEN, `不该有 ${k}`);
});

test('darwin: 目录 / 通道 / Chrome 路径与原来一致', unixHost, async () => {
  const p = await loadPlatform('darwin', { run: mockRun().run, home: '/home-u' });
  assert.equal(p.dirs.home, '/home-u/Library/Application Support/BrowserMesh');
  assert.equal(p.dirs.logs, '/home-u/Library/Logs/BrowserMesh');
  assert.equal(p.ipcPath('/x/run', 'ctl'), '/x/run/ctl.sock');
  assert.equal(p.chromePath, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  assert.equal(p.nmHostBin('/h/bin'), '/h/bin/browsermesh-nm-host');
});

test('darwin 确认框: 正文里的引号 / 反斜杠被转义, 缺省按钮是拒绝; 超时 / 拒绝 / 批准 / 出错分别识别', async () => {
  const m = mockRun({ osascript: 'button returned:批准, gave up:false' });
  const p = await loadPlatform('darwin', { run: m.run });
  assert.deepEqual(await p.confirm('签发授权', 'say "hi" \\ end', 30), { ok: true });
  const script = m.calls[0].args[1];
  assert.match(script, /say \\"hi\\" \\\\ end/);
  assert.match(script, /default button "拒绝" cancel button "拒绝"/);
  assert.match(script, /giving up after 30/);
  const timeout = await loadPlatform('darwin', { run: mockRun({ osascript: 'button returned:, gave up:true' }).run });
  assert.equal((await timeout.confirm('t', 'd', 5)).ok, false);
  const cancel = await loadPlatform('darwin', { run: mockRun({ osascript: new Error('execution error: User canceled. (-128)') }).run });
  assert.deepEqual(await cancel.confirm('t', 'd', 5), { ok: false, why: '人点了拒绝' });
});

test('darwin 剪贴板: 走 UTF-8 locale; 测试模式用私有 pasteboard 不碰通用剪贴板', async () => {
  const m = mockRun({ pbpaste: '中文' });
  const p = await loadPlatform('darwin', { run: m.run, env: {} });
  assert.equal(await p.clipboardRead(), '中文');
  assert.equal(m.calls[0].env.LC_ALL, 'en_US.UTF-8');
  await p.clipboardWrite('x', { testName: 'dev.test' });
  assert.equal(path.basename(m.calls[1].bin), 'osascript');
  assert.match(m.calls[1].args.at(-1), /pasteboardWithName\("dev\.test"\)/);
});

test('unix NM host 包装脚本: 路径带空格和单引号也能正确拉起, 并带上 BM_HOME', unixHost, async () => {
  const p = await loadPlatform('darwin', { run: mockRun().run });
  const d = tmp(), bin = path.join(d, "b'in dir"), stub = path.join(d, 'stub.mjs');
  fs.writeFileSync(stub, 'process.stdout.write(process.env.BM_HOME + "|" + process.argv.slice(2).join(","))');
  const f = p.writeNmWrapper(bin, { node: process.execPath, stub, bmHome: path.join(d, "home 'x'") });
  assert.equal(f, p.nmHostBin(bin));
  assert.equal(execFileSync(f, ['chrome-extension://abc/'], { encoding: 'utf8' }), `${path.join(d, "home 'x'")}|chrome-extension://abc/`);
  assert.equal(fs.statSync(f).mode & 0o777, 0o755);
});

test('unix NM 注册: manifest 写进 profile 的 NativeMessagingHosts, 卸载删掉', async () => {
  const p = await loadPlatform('darwin', { run: mockRun().run });
  const d = tmp();
  const f = p.registerNm('dev.bm', { name: 'dev.bm', path: '/x', type: 'stdio', allowed_origins: [] }, { profileDir: d });
  assert.equal(f, path.join(d, 'NativeMessagingHosts', 'dev.bm.json'));
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).name, 'dev.bm');
  assert.equal(p.unregisterNm('dev.bm', { profileDir: d }), f);
  assert.ok(!fs.existsSync(f));
});

// ---------- Linux ----------
const linuxP = (env = {}, over = {}) => loadPlatform('linux', { home: '/home-u', env, exists: (f) => (over.bins || ['/usr/bin/zenity']).includes(f), ...over });
const exitErr = (code) => Object.assign(new Error(`exit ${code}`), { code });

test('linux: 接口齐全, 不导出点击 / 读凭据类接口; 目录走 XDG', unixHost, async () => {
  const p = await linuxP();
  for (const k of API) assert.ok(k in p, `缺 ${k}`);
  for (const k of Object.keys(p)) assert.doesNotMatch(k, FORBIDDEN, `不该有 ${k}`);
  assert.deepEqual(p.dirs, { home: '/home-u/.local/share/browsermesh', logs: '/home-u/.local/state/browsermesh/logs' });
  assert.equal((await linuxP({ XDG_DATA_HOME: '/d', XDG_STATE_HOME: '/s' })).dirs.home, '/d/browsermesh');
  assert.equal(p.ipcPath('/x/run', 'ext'), '/x/run/ext.sock');
  assert.equal(p.dailyUserDataDir, '/home-u/.config/google-chrome');
  const chromium = await linuxP({}, { bins: ['/usr/bin/chromium'] });
  assert.equal(chromium.chromePath, '/usr/bin/chromium');
  assert.equal(chromium.dailyUserDataDir, '/home-u/.config/chromium');
});

test('linux 确认门: Wayland 可用且点不到; X11 点得到; 没图形会话 / 没对话框程序 → 弹不出', async () => {
  const w = (await linuxP({ WAYLAND_DISPLAY: 'wayland-0' })).confirmMode();
  assert.equal(w.available && w.agentProof, true);
  const x = (await linuxP({ DISPLAY: ':0' })).confirmMode();
  assert.equal(x.available, true); assert.equal(x.agentProof, false);
  assert.ok(gateRefusal(x, null), 'X11 默认拒绝');
  assert.equal((await linuxP({})).confirmMode().available, false);
  assert.equal((await linuxP({ DISPLAY: ':0' }, { bins: [] })).confirmMode().available, false);
});

test('linux zenity: 不解析标记、缺省是拒绝、带超时; Wayland 下强制原生后端; 退出码 0/1/5 分别是批准/拒绝/超时', async () => {
  const m = mockRun();
  const p = await linuxP({ WAYLAND_DISPLAY: 'wayland-0' }, { run: m.run });
  assert.deepEqual(await p.confirm('签发授权', '<b>x</b>', 30), { ok: true });
  const { args, env } = m.calls[0];
  for (const a of ['--question', '--no-markup', '--default-cancel', '--timeout=30', '--ok-label=批准', '--cancel-label=拒绝']) assert.ok(args.includes(a), a);
  assert.ok(args.includes('--text=<b>x</b>\n\n(30 秒不处理视为拒绝)'));
  assert.equal(env.GDK_BACKEND, 'wayland', '走 XWayland 的话 X 客户端又能代点');
  const no = await linuxP({ DISPLAY: ':0' }, { run: mockRun({ zenity: exitErr(1) }).run });
  assert.deepEqual(await no.confirm('t', 'd', 5), { ok: false, why: '人点了拒绝' });
  const late = await linuxP({ DISPLAY: ':0' }, { run: mockRun({ zenity: exitErr(5) }).run });
  assert.deepEqual(await late.confirm('t', 'd', 5), { ok: false, why: '5 秒没人处理' });
  const broken = await linuxP({ DISPLAY: ':0' }, { run: mockRun({ zenity: exitErr(255) }).run });
  assert.match((await broken.confirm('t', 'd', 5)).why, /没弹成功/);
});

test('linux 进程查询读 /proc: 参数按 NUL 拆开; 不是数字的目录跳过', async () => {
  const root = tmp();
  for (const [pid, argv] of [[101, ['/opt/google/chrome/chrome', '--user-data-dir=/p/x']], [7, ['bash']]]) {
    fs.mkdirSync(path.join(root, String(pid))); fs.writeFileSync(path.join(root, String(pid), 'cmdline'), argv.join('\0') + '\0');
  }
  fs.mkdirSync(path.join(root, 'self'));
  const p = await linuxP({}, { procRoot: root });
  assert.equal(p.procArgs(101), '/opt/google/chrome/chrome --user-data-dir=/p/x');
  assert.equal(p.procArgs(999), null);
  assert.deepEqual(p.listProcs().map((x) => x.pid).sort((a, b) => a - b), [7, 101]);
});

test('linux 剪贴板: X11 用 xclip, 测试模式用 SECONDARY 选区; Wayland 用 wl-clipboard; 没图形会话报错', async () => {
  const writes = [];
  const m = mockRun({ xclip: 'abc' });
  const x = await linuxP({ DISPLAY: ':0' }, { run: m.run, input: async (bin, args, data) => { writes.push({ bin, args, data: String(data) }); } });
  assert.equal(await x.clipboardRead(), 'abc');
  assert.deepEqual(m.calls[0].args, ['-selection', 'clipboard', '-o']);
  await x.clipboardWrite('中文', { testName: 't' });
  assert.deepEqual(writes[0].args, ['-selection', 'secondary', '-i']); assert.equal(writes[0].data, '中文');
  const w = await linuxP({ WAYLAND_DISPLAY: 'w' }, { run: mockRun().run, input: async (bin, args) => writes.push({ bin, args }) });
  await w.clipboardWrite('x');
  assert.match(writes[1].bin, /wl-copy/);
  await assert.rejects((await linuxP({})).clipboardRead(), /没有图形会话/);
});

test('linux 截屏: X11 要 import, Wayland 只认 grim, 其余不支持(只查不申请)', async () => {
  assert.equal(await (await linuxP({ DISPLAY: ':0' }, { bins: ['/usr/bin/import'] })).screenAccess(), true);
  assert.equal(await (await linuxP({ DISPLAY: ':0' }, { bins: [] })).screenAccess(), false);
  assert.equal(await (await linuxP({ WAYLAND_DISPLAY: 'w' }, { bins: [] })).screenAccess(), false);
  assert.match((await linuxP({ WAYLAND_DISPLAY: 'w' })).screenHelp(), /grim/);
});

test('linux systemd --user 单元: 跟着图形会话、崩了重启、路径带空格和引号也正确转义', unixHost, async () => {
  const p = await linuxP();
  const u = p.service.render({ label: 'dev.bm', node: '/opt/n ode/node', daemon: '/r/"x"/daemon.mjs', repo: '/r', bmHome: '/h', logs: '/l' });
  assert.match(u, /^ExecStart="\/opt\/n ode\/node" "\/r\/\\"x\\"\/daemon.mjs"$/m);
  assert.match(u, /^Restart=always$/m);
  assert.match(u, /^WantedBy=graphical-session.target$/m);
  assert.match(u, /^Environment="BM_HOME=\/h" "BM_LOGS=\/l"/m);
  assert.equal(p.service.file('dev.bm'), '/home-u/.config/systemd/user/dev.bm.service');
  assert.deepEqual(p.service.install('dev.bm').slice(-2), [['systemctl', ['--user', 'enable', 'dev.bm.service']], ['systemctl', ['--user', 'restart', 'dev.bm.service']]], '覆盖安装要换掉在跑的旧 daemon');
});

test('卸载 --purge 核对: 用户目录 / 太宽 / 包含仓库 / 没有安装标识 → 拒绝; Browser Mesh 数据目录 → 放行', async () => {
  const { purgeRefusal } = await import('./purge.mjs');
  const h = tmp(), data = path.join(h, '.local/share/browsermesh');
  fs.mkdirSync(data, { recursive: true });
  assert.match(purgeRefusal(h, { home: h }), /范围太大/);
  assert.match(purgeRefusal(path.join(h, '.local/share'), { home: h }), /范围太大/);
  assert.match(purgeRefusal(data, { home: h }), /安装标识/);
  fs.writeFileSync(path.join(data, 'install.json'), '{}');
  assert.equal(purgeRefusal(data, { home: h }), null);
  fs.mkdirSync(path.join(h, 'sub'));
  assert.match(purgeRefusal(h, { home: path.join(h, 'sub') }), /包含用户目录/);
  const repo = path.join(data, 'repo'); fs.mkdirSync(repo);
  assert.match(purgeRefusal(data, { home: h, repo }), /包含本仓库/);
  assert.equal(purgeRefusal(path.join(h, 'nope'), { home: h }), null, '不存在就没什么可删');
});

// ---------- Windows(mock: 本机不是 Windows, 外部命令 / PowerShell 全部替身) ----------
const WENV = { LOCALAPPDATA: 'C:\\Home\\u\\AppData\\Local', ProgramFiles: 'C:\\Program Files', USERDOMAIN: 'PC', USERNAME: 'u' };
function winP(over = {}) {
  const ps = [], sync = [];
  const runPs = over.runPs || (async () => ({ code: 0, out: '', err: '' }));
  const runSync = over.runSync || ((b, a) => (/UserInteractive/.test(a.at(-1)) ? over.session ?? '1\tTrue' : ''));
  return loadPlatform('win32', { env: over.env || WENV, home: 'C:\\Home\\u', exists: () => false, ...over, runPs: async (s, i, t) => { ps.push({ script: s, input: i, timeout: t }); return runPs(s, i, t); }, runSync: (b, a) => { sync.push([b, ...a]); return runSync(b, a); } }).then((p) => Object.assign(p, { ps, sync }));
}

test('win32: 接口齐全, 不导出点击 / 读凭据类接口; 目录在 LOCALAPPDATA', async () => {
  const p = await winP();
  for (const k of API) assert.ok(k in p, `缺 ${k}`);
  for (const k of Object.keys(p)) if (!['ps', 'sync'].includes(k)) assert.doesNotMatch(k, FORBIDDEN, `不该有 ${k}`);
  assert.deepEqual(p.dirs, { home: 'C:\\Home\\u\\AppData\\Local\\BrowserMesh', logs: 'C:\\Home\\u\\AppData\\Local\\BrowserMesh\\Logs' });
  assert.equal(p.chromePath, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
  assert.equal(p.dailyUserDataDir, 'C:\\Home\\u\\AppData\\Local\\Google\\Chrome\\User Data');
  assert.equal(p.uiHelper.available, true); // UIA 助手: packages/ui-helper/windows
});

test('win32 命名管道: 名字带数据目录里的随机 id(别的用户读不到, 抢注不了); 重复取一致', async () => {
  const p = await winP(), run = tmp();
  const a = p.ipcPath(run, 'ctl'), b = p.ipcPath(run, 'ext');
  assert.match(a, /^\\\\\.\\pipe\\browsermesh-[0-9a-f]{32}-ctl$/);
  assert.equal(a.slice(0, -4), b.slice(0, -4));
  assert.equal(p.ipcPath(run, 'ctl'), a);
  assert.notEqual((await winP()).ipcPath(tmp(), 'ctl'), a, '另一个数据目录 → 另一个 id');
});

test('win32 stub 认 Chrome: 父进程是 cmd.exe 就再往上一层; 不是 cmd 就是父进程本身', async () => {
  const viaCmd = await winP({ runSync: () => '4321\tcmd.exe\tC:\\Windows\\system32\\cmd.exe /c ...', ppid: 99 });
  assert.equal(viaCmd.chromePidOfStub(), 4321);
  const direct = await winP({ runSync: () => '1\tchrome.exe\t"C:\\...\\chrome.exe"', ppid: 99 });
  assert.equal(direct.chromePidOfStub(), 99);
  const broken = await winP({ runSync: () => { throw new Error('no powershell'); }, ppid: 99 });
  assert.equal(broken.chromePidOfStub(), 99);
});

test('win32 进程查询: 解析 PID<TAB>命令行; 带引号的 --user-data-dir 也能认', async () => {
  const p = await winP({ runSync: () => '10\t"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="C:\\x y\\p1"\r\n11\t\r\nnoise\r\n' });
  assert.deepEqual(p.listProcs(), [{ pid: 10, args: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="C:\\x y\\p1"' }]);
});

test('win32 交互式会话: 查本进程 SessionId + UserInteractive, 不看 SESSIONNAME; 服务 / 查不到 = 不可用', async () => {
  const login = await winP({ pid: 30564 }); // 登录任务起的 daemon: 没有 SESSIONNAME, 但在 session 1
  assert.equal(login.confirmMode().available, true, '无 SESSIONNAME + SessionId=1 → 可用');
  assert.equal(await login.screenAccess(), true);
  assert.match(login.sync[0].at(-1), /Get-Process -Id 30564\)\.SessionId/);
  login.confirmMode(); assert.equal(login.sync.length, 1, '查一次就记住');
  const svc = await winP({ session: '0\tFalse', env: { ...WENV, SESSIONNAME: 'Console' } }); // 服务: 环境变量伪造了也不算
  assert.deepEqual([svc.confirmMode().available, svc.confirmMode().agentProof, await svc.screenAccess()], [false, false, false], 'SessionId=0 → 不可用');
  assert.match(svc.confirmMode().how, /SessionId=0/);
  assert.match(svc.screenHelp(), /SessionId=0/);
  assert.equal((await winP({ session: '1\tFalse' })).confirmMode().available, false, 'UserInteractive=False → 不可用');
  const broken = await winP({ runSync: () => { throw new Error('powershell 不在'); } });
  assert.equal(broken.confirmMode().available, false, '查不到 → 不可用');
  assert.match(broken.confirmMode().how, /查不到.*powershell 不在/);
  assert.equal((await winP({ session: '' })).confirmMode().available, false, '输出为空 → 不可用');
});

test('win32 确认门: 交互式会话才可用; Windows Hello 通过 = 批准, 取消 = 拒绝, 超时 = 拒绝; 正文走 stdin 不拼进脚本', async () => {
  const m = (await winP()).confirmMode();
  assert.equal(m.available && m.agentProof, true);
  const ok = await winP({ runPs: async () => ({ code: 0, out: 'RESULT:Verified\r\n', err: '' }) });
  assert.deepEqual(await ok.confirm('签发授权', '"; Remove-Item C:\\ -Recurse; "', 30), { ok: true });
  assert.ok(!ok.ps[0].script.includes('Remove-Item'), '正文不进脚本');
  assert.match(ok.ps[0].input, /Remove-Item/);
  assert.match(ok.ps[0].script, /UserConsentVerifier/);
  assert.equal(ok.ps[0].timeout, 30000);
  const cancel = await winP({ runPs: async () => ({ code: 0, out: 'RESULT:Canceled', err: '' }) });
  assert.deepEqual(await cancel.confirm('t', 'd', 5), { ok: false, why: '人点了取消' });
  const late = await winP({ runPs: async () => ({ code: null, killed: true, out: '', err: '' }) });
  assert.match((await late.confirm('t', 'd', 5)).why, /5 秒没人处理/);
});

test('win32 没有 Windows Hello: 默认拒绝且不弹普通对话框; confirmFallback=dialog 才弹(缺省按钮是「否」)', async () => {
  const p = await winP({ runPs: async (s) => ({ code: s.includes('UserConsentVerifier') ? 3 : 0, out: s.includes('UserConsentVerifier') ? 'UNAVAILABLE:DeviceNotPresent' : 'RESULT:Yes', err: '' }) });
  const r = await p.confirm('t', 'd', 5);
  assert.equal(r.ok, false); assert.match(r.why, /DeviceNotPresent.*confirmFallback/);
  assert.equal(p.ps.length, 1, '没弹普通对话框');
  assert.deepEqual(await p.confirm('t', 'd', 5, { fallback: 'dialog' }), { ok: true });
  assert.match(p.ps.at(-1).script, /MessageBox.*'YesNo', 'Warning', 'Button2'/);
});

test('win32 剪贴板: UTF-8 经 stdin 写入; 测试模式不支持(没有私有剪贴板)', async () => {
  const p = await winP({ runPs: async () => ({ code: 0, out: '中文\r\n', err: '' }) });
  assert.equal(await p.clipboardRead(), '中文');
  await p.clipboardWrite('a"b');
  assert.equal(p.ps.at(-1).input, 'a"b'); assert.ok(!p.ps.at(-1).script.includes('a"b'));
  await assert.rejects(p.clipboardWrite('x', { testName: 't' }), /私有剪贴板/);
});

test('win32 NM: .cmd 包装(CRLF, % 转义, 带引号的路径拒绝); 注册表 HKCU 指向 manifest(Chrome + Chromium), 卸载删键', async () => {
  const p = await winP(), d = tmp();
  const f = p.writeNmWrapper(path.join(d, 'bin'), { node: 'C:\\Program Files\\nodejs\\node.exe', stub: 'C:\\r\\nm-stub.mjs', bmHome: 'C:\\a%b' });
  assert.equal(f, p.nmHostBin(path.join(d, 'bin')));
  assert.equal(fs.readFileSync(f, 'utf8'), '@echo off\r\nset "BM_HOME=C:\\a%%b"\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\r\\nm-stub.mjs" %*\r\n');
  assert.throws(() => p.writeNmWrapper(path.join(d, 'bin'), { node: 'C:\\x"y\\node.exe', stub: 's', bmHome: 'h' }), /引号/);
  const man = p.registerNm('dev.bm', { name: 'dev.bm' }, { bmHome: d });
  assert.equal(JSON.parse(fs.readFileSync(man, 'utf8')).name, 'dev.bm');
  assert.deepEqual(p.sync.filter((c) => c[1] === 'add'), [
    ['reg', 'add', 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\dev.bm', '/ve', '/t', 'REG_SZ', '/d', man, '/f'],
    ['reg', 'add', 'HKCU\\Software\\Chromium\\NativeMessagingHosts\\dev.bm', '/ve', '/t', 'REG_SZ', '/d', man, '/f']]);
  assert.equal(p.unregisterNm('dev.bm', { bmHome: d }), man);
  assert.ok(!fs.existsSync(man));
  assert.equal(p.sync.filter((c) => c[1] === 'delete').length, 2);
});

test('win32 登录任务: 交互式令牌 + 普通权限 + 登录触发 + 失败重启, 不是服务; XML 转义; UTF-16 写出', async () => {
  const p = await winP(), d = tmp();
  const x = p.service.render({ label: 'dev.bm', node: 'C:\\n\\node.exe', daemon: 'C:\\r&d\\daemon.mjs', repo: 'C:\\r&d', bmHome: d, logs: path.join(d, 'Logs') });
  for (const want of ['<LogonType>InteractiveToken</LogonType>', '<RunLevel>LeastPrivilege</RunLevel>', '<LogonTrigger>', '<UserId>PC\\u</UserId>', '<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>', '<RestartOnFailure>', '<Command>conhost.exe</Command>', '<WorkingDirectory>C:\\r&amp;d</WorkingDirectory>'])
    assert.ok(x.includes(want), want);
  assert.doesNotMatch(x, /S4U|ServiceAccount|HighestAvailable|SYSTEM/);
  const wrapper = fs.readFileSync(path.join(d, 'bin', 'browsermesh-daemon.cmd'), 'utf8');
  assert.match(wrapper, /"C:\\n\\node\.exe" "C:\\r&d\\daemon\.mjs" >> ".*daemon\.out\.log" 2>> ".*daemon\.err\.log"/);
  assert.match(wrapper, /^set "BM_LAUNCHER=task"\r$/m, 'daemon 据此盯启动链');
  const f = path.join(d, 'task.xml');
  p.service.write(f, x);
  const buf = fs.readFileSync(f);
  assert.deepEqual([...buf.subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(buf.subarray(2).toString('utf16le'), x);
  assert.deepEqual(p.service.install('dev.bm', f)[0], ['schtasks', ['/Create', '/TN', 'BrowserMesh\\dev.bm', '/XML', f, '/F']]);
  if (fs.existsSync('/usr/bin/xmllint')) execFileSync('/usr/bin/xmllint', ['--noout', f]); // 良构(本机有 xmllint 时)
});

test('win32 停登录任务: /End 之后按 .cmd 包装精确结束残留的 cmd 和它的直接子进程; 不碰别的 node / 孙进程(专用 Chrome)', async () => {
  const d = tmp();
  const W = path.join(d, 'bin', 'browsermesh-daemon.cmd');
  const rows = [
    [100, 1, 'conhost.exe', `conhost.exe --headless cmd.exe /c "${W}"`],
    [101, 100, 'cmd.exe', `C:\\Windows\\system32\\cmd.exe /c "${path.join(d, 'BIN', 'BrowserMesh-Daemon.cmd')}"`], // 大小写不同也认
    [102, 101, 'node.exe', '"C:\\n\\node.exe" "C:\\r\\daemon.mjs"'],
    [103, 102, 'chrome.exe', '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir=p1'],
    [200, 1, 'cmd.exe', 'cmd.exe /c "C:\\other\\bin\\browsermesh-daemon.cmd"'],
    [201, 200, 'node.exe', '"C:\\n\\node.exe" "C:\\r\\daemon.mjs"'],
    [300, 1, 'node.exe', '"C:\\n\\node.exe" "C:\\r\\daemon.mjs"'],
    [400, 1, 'cmd.exe', `cmd.exe /c "${W}.backup"`], // P8: 前缀相同的别的脚本
    [401, 400, 'node.exe', 'node unrelated.mjs'],
    [500, 1, 'cmd.exe', `cmd.exe /c "${W}" && evil`], // 参数不完全等于包装
  ];
  // 进程表一行: PID, 父 PID, 名字, 启动时间(Ticks), 命令行; 结束前的单个复查返回 父 PID + 启动时间
  const fake = (born = (pid) => `T${pid}`) => (b, a) => {
    if (b === 'schtasks') throw new Error('任务没在运行');
    if (b !== 'powershell.exe') return '';
    const one = a.at(-1).match(/ProcessId=(\d+)/);
    if (one) { const r = rows.find(([pid]) => pid === Number(one[1])); return r ? `${r[1]}\t${born(r[0])}` : ''; }
    return /Win32_Process/.test(a.at(-1)) ? rows.map(([pid, pp, n, c]) => `${pid}\t${pp}\t${n}\tT${pid}\t${c}`).join('\r\n') : '';
  };
  const p = await winP({ runSync: fake() });
  assert.deepEqual(p.service.stop('dev.bm', { bmHome: d }), [102, 101], '先子进程再包装; conhost / .backup / 多带参数的都不算');
  assert.deepEqual(p.sync[0], ['schtasks', '/End', '/TN', 'BrowserMesh\\dev.bm'], '/End 失败(没在跑)不影响后面');
  assert.deepEqual(p.sync.filter(([b]) => b === 'taskkill'), [['taskkill', '/PID', '102', '/F'], ['taskkill', '/PID', '101', '/F']], '不带 /T');
  const reused = await winP({ runSync: fake((pid) => (pid === 102 ? 'T-other' : `T${pid}`)) });
  assert.deepEqual(reused.service.stop('dev.bm', { bmHome: d }), [101], '复查时启动时间变了(PID 被复用) → 不结束');
  const none = await winP({ runSync: (b) => { if (b === 'powershell.exe') throw new Error('powershell 不在'); return ''; } });
  assert.deepEqual(none.service.stop('dev.bm', { bmHome: d }), [], '查不到进程表 = 什么都不杀');
  rows.push([5, 4, 'cmd.exe', `cmd.exe /c "${path.join(d, 'bin', 'browsermesh-ui-helper.cmd')}"`], [6, 5, 'BrowserMeshUIHelper.exe', 'BrowserMeshUIHelper.exe --serve x']);
  const ui = await winP({ runSync: fake() });
  assert.deepEqual(ui.uiHelper.service.stop('dev.bm', { bmHome: d }), [6, 5]);
  assert.deepEqual(ui.sync[0], ['schtasks', '/End', '/TN', 'BrowserMesh\\dev.bm.ui']);
});

test('win32 daemon 盯启动链: 只在登录任务里(BM_LAUNCHER=task); cmd 或 conhost 没了就通知退出', async () => {
  assert.equal((await winP()).watchLauncher(() => {}), null, '手工 / 测试起的 daemon 不盯');
  const dead = new Set();
  const procs = (b, a) => (/ProcessId=11"/.test(a.at(-1)) ? '10\tcmd.exe\tcmd.exe /c x.cmd' : /ProcessId=10"/.test(a.at(-1)) ? '1\tconhost.exe\tconhost.exe --headless' : '');
  const p = await winP({ env: { ...WENV, BM_LAUNCHER: 'task' }, ppid: 11, runSync: procs, alive: (x) => !dead.has(x) });
  const gone = [];
  const w = p.watchLauncher((x) => gone.push(x), 60000);
  assert.deepEqual(w.watch, [11, 10]);
  assert.equal(w.check(), undefined); assert.deepEqual(gone, []);
  dead.add(10);
  assert.equal(w.check(), 10, 'conhost 被 /End 结束'); assert.deepEqual(gone, [10]);
  const q = await winP({ env: { ...WENV, BM_LAUNCHER: 'task' }, ppid: 11, runSync: (b, a) => (/ProcessId=11"/.test(a.at(-1)) ? '10\texplorer.exe\tx' : ''), alive: (x) => x !== 11 });
  const w2 = q.watchLauncher(() => {}, 60000);
  assert.deepEqual(w2.watch, [11], '上一层不是 conhost 就只盯 cmd');
  assert.equal(w2.check(), 11);
});

test('win32 UI 助手登录任务: 和 daemon 同样的交互式令牌 / 普通权限; 经 .cmd 包装带上管道名、pid 文件、daemon 绝对路径; 任务名 <label>.ui', async () => {
  const p = await winP(), d = tmp();
  const S = p.uiHelper.service;
  const x = S.render({ label: 'dev.bm', exe: 'C:\\h%x\\BrowserMeshUIHelper.exe', pipe: '\\\\.\\pipe\\browsermesh-abc-ui', pidFile: 'C:\\d\\run\\daemon.pid', daemon: 'C:\\r&d\\packages\\daemon\\daemon.mjs', logs: path.join(d, 'Logs'), bmHome: d });
  for (const want of ['<LogonType>InteractiveToken</LogonType>', '<RunLevel>LeastPrivilege</RunLevel>', '<LogonTrigger>', '<UserId>PC\\u</UserId>', '<Hidden>true</Hidden>', '<Command>conhost.exe</Command>', 'Browser Mesh UI helper (dev.bm)', '<WorkingDirectory>C:\\h%x</WorkingDirectory>'])
    assert.ok(x.includes(want), want);
  assert.doesNotMatch(x, /S4U|ServiceAccount|HighestAvailable|SYSTEM/);
  const wrapper = fs.readFileSync(path.join(d, 'bin', 'browsermesh-ui-helper.cmd'), 'utf8');
  // 批处理里 % 写成 %%(运行时还原); 管道名、pid 文件、daemon 脚本(绝对路径)都带引号
  assert.match(wrapper, /^@echo off\r\nset "BM_LAUNCHER=task"\r\n"C:\\h%%x\\BrowserMeshUIHelper\.exe" --serve "\\\\\.\\pipe\\browsermesh-abc-ui" --daemon-pid-file "C:\\d\\run\\daemon\.pid" --daemon-script "C:\\r&d\\packages\\daemon\\daemon\.mjs" >> ".*ui-helper\.out\.log" 2>> ".*ui-helper\.err\.log"\r\n$/);
  assert.throws(() => S.render({ label: 'x', exe: 'C:\\a"b\\h.exe', pipe: 'p', pidFile: 'f', daemon: 'd', logs: d, bmHome: d }), /引号/);
  assert.deepEqual(S.install('dev.bm', 'F')[0], ['schtasks', ['/Create', '/TN', 'BrowserMesh\\dev.bm.ui', '/XML', 'F', '/F']]);
  assert.deepEqual(S.uninstall('dev.bm')[1], ['schtasks', ['/Delete', '/TN', 'BrowserMesh\\dev.bm.ui', '/F']]);
  const f = path.join(d, 'ui.xml'); S.write(f, x);
  if (fs.existsSync('/usr/bin/xmllint')) execFileSync('/usr/bin/xmllint', ['--noout', f]);
});
