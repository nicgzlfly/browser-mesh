// Windows 真机: UI 助手(UIA)端到端 + 只读诊断(第一次跑就把 Chrome 弹出界面在 UIA 里的真实结构存下来)
// 本测试进程扮演 daemon(自己的 PID 写进 pid 文件, 自己的脚本当 daemon 脚本); 另起进程扮演冒充者
// 要求: Windows 桌面会话(GitHub Actions windows-latest 即可)、Node >= 22.13、.NET 8 SDK、Chrome(缺省找 Program Files, 或 CHROME_PATH)
// 用法: node e2e/windows/ui-helper.mjs        诊断文件写到 BM_E2E_OUT(缺省 e2e/runs/windows-ui-<时间>), 失败时也有
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ME = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(ME), '../..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 冒充者模式: 把自己的 PID 写进 pid 文件, 连上管道问一句 status, 把回复打出来
if (process.argv[2] === '--client') {
  const [, , , pipe, pidf] = process.argv;
  fs.writeFileSync(pidf, String(process.pid));
  const c = net.connect(pipe); let b = '';
  c.on('data', (d) => { b += d; if (b.includes('\n')) { process.stdout.write(b.split('\n')[0]); c.end(); } });
  c.on('error', (e) => { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'CONNECT', message: e.message } })); });
  c.write(JSON.stringify({ id: 1, cmd: 'status' }) + '\n');
  await new Promise((r) => c.on('close', r));
  process.exit(0);
}
if (process.platform !== 'win32') { console.error('只在 Windows 上跑'); process.exit(2); }
// 助手只认命令行里带 daemon 脚本「绝对路径」的进程: 不是用绝对路径启动的就用绝对路径重启自己
if (!process.env.BM_E2E_ABS) process.exit(spawnSync(process.execPath, [ME, ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, BM_E2E_ABS: '1' } }).status ?? 1);

let pass = 0, failN = 0;
const expect = (label, cond, detail = '') => { cond ? pass++ : failN++; console.log(`  ${cond ? '✔' : '✘'} ${label}${detail ? ` · ${detail}` : ''}`); };
const info = (label, detail = '') => console.log(`  ℹ ${label}${detail ? ` · ${detail}` : ''}`);
const OUT = path.resolve(process.env.BM_E2E_OUT || path.join(REPO, 'e2e/runs', `windows-ui-${new Date().toISOString().replace(/[:.]/g, '-')}`));
fs.mkdirSync(OUT, { recursive: true });
process.env.BM_HOME = path.join(OUT, 'bm-home');
const { pressAndVerify } = await import('../../packages/daemon/ui.mjs');
const save = (name, data) => { fs.writeFileSync(path.join(OUT, name), JSON.stringify(data, null, 2)); return path.join(OUT, name); };
const procs = [];
const cleanup = () => { for (const p of procs) try { p.kill(); } catch {} };
process.on('exit', cleanup);
console.log(`诊断输出: ${OUT}`);

console.log('== 0. 编译助手(dotnet publish)');
const BIN = path.join(OUT, 'helper');
const pub = spawnSync('dotnet', ['publish', path.join(REPO, 'packages/ui-helper/windows/App/App.csproj'), '-c', 'Release', '-o', BIN, '--nologo'], { encoding: 'utf8' });
if (pub.status) { console.log(pub.stdout, pub.stderr); console.log('✘ dotnet publish 失败'); process.exit(1); }
const EXE = path.join(BIN, 'BrowserMeshUIHelper.exe');
const chk = JSON.parse(execFileSync(EXE, ['--check'], { encoding: 'utf8' }));
expect('--check: 版本 + trusted=true + isolation=none(Windows 没有授权隔离)', chk.version && chk.trusted === true && chk.isolation === 'none', JSON.stringify(chk));

console.log('== 1. 起助手(本进程扮演 daemon)');
const PIPE = `\\\\.\\pipe\\bm-e2e-${process.pid}-${Date.now().toString(36)}`;
const PIDF = path.join(OUT, 'daemon.pid');
fs.writeFileSync(PIDF, String(process.pid));
const startHelper = () => {
  const h = spawn(EXE, ['--serve', PIPE, '--daemon-pid-file', PIDF, '--daemon-script', ME], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; h.stdout.on('data', (d) => { out += d; }); h.stderr.on('data', (d) => { out += d; });
  return { h, out: () => out };
};
const helper = startHelper(); procs.push(helper.h);
for (let i = 0; i < 50 && !/listen/.test(helper.out()); i++) await sleep(100);
expect('助手起来了, 在听管道', /listen/.test(helper.out()), helper.out().trim());

const ask = (cmd, args = {}) => new Promise((res) => {
  const c = net.connect(PIPE); let b = '';
  const t = setTimeout(() => { c.destroy(); res({ ok: false, error: { code: 'TIMEOUT', message: '15s 没回' } }); }, 15000);
  c.on('data', (d) => { b += d; if (b.includes('\n')) { clearTimeout(t); res(JSON.parse(b.split('\n')[0])); c.end(); } });
  c.on('error', (e) => { clearTimeout(t); res({ ok: false, error: { code: 'CONNECT', message: e.message } }); });
  c.write(JSON.stringify({ id: 1, cmd, args }) + '\n');
});
const err = (r) => (r.ok ? 'ok' : `[${r.error?.code}] ${r.error?.message}`);

console.log('== 2. 只认 daemon');
let r = await ask('status');
expect('daemon(PID 对、node.exe、命令行带脚本绝对路径) → 放行', r.ok && r.result.version === chk.version, JSON.stringify(r));
const sq = spawnSync(EXE, ['--serve', PIPE, '--daemon-pid-file', PIDF, '--daemon-script', ME], { encoding: 'utf8', timeout: 10000 });
expect('同名管道已被占 → 第二个助手拒绝启动(防抢先建管道冒充)', sq.status === 2, `exit=${sq.status} ${(sq.stderr || '').trim()}`);
fs.writeFileSync(PIDF, '4');
r = await ask('status');
expect('pid 文件里不是我 → 拒绝', r.error?.code === 'NOT_ALLOWED' && /PID 对不上/.test(r.error.message), err(r));
const client = (args, opts = {}) => { const o = spawnSync(args[0], args.slice(1), { encoding: 'utf8', timeout: 20000, ...opts }); try { return JSON.parse(o.stdout); } catch { return { ok: false, error: { code: 'PARSE', message: `${o.stdout} ${o.stderr}` } }; } };
const imp = path.join(OUT, 'imposter.mjs');
fs.copyFileSync(ME, imp);
r = client([process.execPath, imp, '--client', PIPE, PIDF]);
expect('别的 node 脚本改了 pid 文件也不行(命令行里没有 daemon 脚本)', r.error?.code === 'NOT_ALLOWED' && /命令行里没有/.test(r.error.message), err(r));
r = client([process.execPath, path.relative(REPO, ME), '--client', PIPE, PIDF], { cwd: REPO });
expect('用相对路径启动的同一个脚本 → 拒绝(助手不猜对方当前目录)', r.error?.code === 'NOT_ALLOWED' && /命令行里没有/.test(r.error.message), err(r));
const ps = `Set-Content -Path '${PIDF}' -Value $PID -NoNewline; $c = New-Object System.IO.Pipes.NamedPipeClientStream('.', '${PIPE.replace(/^\\\\\.\\pipe\\/, '')}', 'InOut'); $c.Connect(5000); $w = New-Object System.IO.StreamWriter($c); $w.AutoFlush = $true; $w.Write('{"id":1,"cmd":"status"}' + [char]10); (New-Object System.IO.StreamReader($c)).ReadLine() # ${ME}`;
r = client(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', ps]);
expect('不是 node(PowerShell, 命令行里还带着 daemon 脚本路径) → 拒绝', r.error?.code === 'NOT_ALLOWED' && /不是 node/.test(r.error.message), err(r));
fs.writeFileSync(PIDF, String(process.pid));
r = await ask('click_anything', { x: 1, y: 1 });
expect('没有通用点击命令', r.error?.code === 'BAD_ARGS', err(r));

console.log('== 3. 只碰 Chrome');
r = await ask('list', { pid: process.pid });
expect('node 自己 → 拒绝, 说明不是 Chrome', r.error?.code === 'NOT_ALLOWED' && /不是 Chrome/.test(r.error.message), err(r));
const explorer = Number(spawnSync('powershell.exe', ['-NoProfile', '-Command', '(Get-Process explorer -ErrorAction SilentlyContinue | Select-Object -First 1).Id'], { encoding: 'utf8' }).stdout.trim());
if (explorer) { r = await ask('describe', { pid: explorer }); expect('资源管理器 → 拒绝', r.error?.code === 'NOT_ALLOWED', err(r)); }
else info('没有 explorer 进程, 跳过');

console.log('== 4. 起 Chrome + 测试页');
const CHROME = process.env.CHROME_PATH || [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'), path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'), path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')].find((p) => fs.existsSync(p));
if (!CHROME) { console.log('✘ 找不到 Chrome(设 CHROME_PATH)'); process.exit(1); }
const serve = spawn(process.execPath, [path.join(REPO, 'e2e/serve.mjs')], { stdio: 'ignore' }); procs.push(serve);
const UDD = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-e2e-chrome-'));
const chrome = spawn(CHROME, [`--user-data-dir=${UDD}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--disable-backgrounding-occluded-windows', '--window-size=1200,900', 'about:blank'], { stdio: 'ignore' });
procs.push(chrome);
let port;
for (let i = 0; i < 100 && !port; i++) { try { port = Number(fs.readFileSync(path.join(UDD, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch {} await sleep(100); }
if (!port) { console.log('✘ Chrome 没开调试端口'); process.exit(1); }
const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl); await new Promise((res) => ws.addEventListener('open', res));
let seq = 0; const wait = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } });
const cdp = (method, params = {}, sessionId) => new Promise((res, rej) => { const id = ++seq; wait.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result))); ws.send(JSON.stringify({ id, method, params, sessionId })); });
const chromePid = chrome.pid;
info(`Chrome ${ver.Browser} pid ${chromePid}`);
const fresh = () => `http://p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.localhost:47899`;
const openTab = async (url) => {
  const { targetId } = await cdp('Target.createTarget', { url });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await cdp('Runtime.enable', {}, sessionId);
  await cdp('Page.bringToFront', {}, sessionId).catch(() => {}); // 权限框只在前台 tab 上弹
  for (let i = 0; i < 50; i++) { const v = await cdp('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, sessionId).catch(() => null); if (v?.result?.value === 'complete') break; await sleep(100); }
  return { targetId, sessionId, ev: async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)).result.value };
};
// 只读诊断(不经助手, 测试自己用 PowerShell 读 UIA): 所有顶层窗口 + Chrome 窗口的树 + 整屏截图, 不计分
const dumpUia = (tag) => {
  const o = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO, 'e2e/windows/uia-dump.ps1'), '-Out', path.join(OUT, `uia-${tag}.txt`), '-ChromePid', String(chromePid), '-Shot', path.join(OUT, `screen-${tag}.png`)], { encoding: 'utf8', timeout: 60000 });
  info(`UIA 全树 + 截图: uia-${tag}.txt / screen-${tag}.png`, o.status ? `powershell exit ${o.status} ${(o.stderr || '').trim().slice(0, 200)}` : '');
};
const waitKind = async (kind) => { let l; for (let i = 0; i < 40; i++) { l = await ask('list', { pid: chromePid }); if (l.ok && l.result.open.some((x) => x.kind === kind)) break; await sleep(250); } return l; };
const openStr = (l) => (l.ok ? l.result.open.map((x) => `${x.kind}: ${x.title}`).join(' | ') || '(无)' : err(l));

console.log('== 5. 只读诊断: 没有弹窗时 Chrome 的顶层窗口');
r = await ask('describe', { pid: chromePid });
expect('describe Chrome 成功', r.ok, err(r));
info('窗口(标题 / class / 是否被拥有)', (r.result?.windows || []).map((w) => `${w.title} / ${w.class} / owned=${w.owned}`).join(' | '));
info('存档', save('describe-idle.json', r));
dumpUia('idle');
r = await ask('list', { pid: chromePid });
expect('没有弹窗时 list 为空(浏览器主窗口不算弹窗)', r.ok && r.result.open.length === 0, openStr(r));

console.log('== 6. 网站权限(MIDI): list / 屏蔽 / 允许');
let tab = await openTab(`${fresh()}/login.html?perm`);
await tab.ev('navigator.requestMIDIAccess({ sysex: true }).catch(() => {}), 1');
let l = await waitKind('permission');
const d1 = await ask('describe', { pid: chromePid });
info('权限框弹出时的窗口', (d1.result?.windows || []).map((w) => `${w.title} / ${w.class} / owned=${w.owned} / 按钮 ${w.buttons.join(',')}`).join(' | '));
info('存档', save('describe-midi.json', d1));
dumpUia('midi');
expect('list: 看得到网站权限请求', l.ok && l.result.open.some((x) => x.kind === 'permission'), openStr(l));
if (!(l.ok && l.result.open.some((x) => x.kind === 'permission'))) {
  info('MIDI 没认出来: 换定位 / 通知试试(诊断, 不计分)');
  for (const [name, expr] of [['geolocation', 'navigator.geolocation.getCurrentPosition(() => {}, () => {}), 1'], ['notifications', 'Notification.requestPermission(), 1']]) {
    const t2 = await openTab(`${fresh()}/login.html?probe`);
    await t2.ev(expr); await sleep(3000);
    const l2 = await ask('list', { pid: chromePid });
    info(`${name}: list`, openStr(l2));
    save(`describe-${name}.json`, await ask('describe', { pid: chromePid }));
    dumpUia(name);
    await cdp('Target.closeTarget', { targetId: t2.targetId });
  }
}
const state0 = () => tab.ev("navigator.permissions.query({ name: 'midi', sysex: true }).then((p) => p.state)");
// 按下后 Chrome 要一会儿才落定: 最多等 5 秒变成想要的结果
const state = async (want) => { let v; for (let i = 0; i < 25; i++) { v = await state0(); if (v === want) break; await sleep(200); } return v; };
// 按按钮一律走 daemon 的同一条路径(pressAndVerify): 气泡还在动画里时第一下常被忽略, 只信界面没了, 没关再按一次
const pv = async (action) => { const t0 = Date.now(); const r = await pressAndVerify(chromePid, action, { call: ask }); return { ...r, ms: Date.now() - t0 }; };
const tries = (r) => `按了 ${r.result?.attempts ?? '-'} 次, ${r.ms}ms`;
r = await pv('permission_block');
expect(`permission_block(经 daemon 的按后核对)→ 按了「屏蔽」且界面关了(${tries(r)})`, r.ok && /屏蔽|Block|一律不允许|Never allow/.test(r.result.pressed), err(r));
await sleep(800);
{ const v = await state('denied'); expect('页面看到的结果是 denied', v === 'denied', v); }
r = await ask('act', { pid: chromePid, action: 'permission_block' });
expect('没有权限请求时 → NOT_FOUND, 不乱按', r.error?.code === 'NOT_FOUND' && /没有 permission 类/.test(r.error.message), err(r));
await cdp('Target.closeTarget', { targetId: tab.targetId });
tab = await openTab(`${fresh()}/login.html?perm`);
await tab.ev('navigator.requestMIDIAccess({ sysex: true }).catch(() => {}), 1');
l = await waitKind('permission');
expect('换一个源再请求 → 又弹出来', l.ok && l.result.open.some((x) => x.kind === 'permission'), openStr(l));
// 「允许」走 daemon 的同一条路径(pressAndVerify): 只信界面没了, 第一次没响应会再按, 两次都没关报 INPUT_NOT_DELIVERED
r = await pv('permission_allow');
expect(`permission_allow(经 daemon 的按后核对)→ 按了「允许」且界面关了(${tries(r)})`, r.ok && /允许|Allow/.test(r.result.pressed), err(r));
info('按完马上看界面', openStr(await ask('list', { pid: chromePid })));
dumpUia('allow');
await sleep(800);
{
  const v = await state('granted');
  expect('页面看到的结果是 granted', v === 'granted', v);
  if (v !== 'granted') {
    // 对照: 换通知(状态直接读 Notification.permission)再走一遍, 分清是「没按成」还是「MIDI 的状态在这台机器上读不出来」
    const t2 = await openTab(`${fresh()}/login.html?notif`);
    await t2.ev('Notification.requestPermission(), 1');
    const l2 = await waitKind('permission');
    info('对照 · 通知请求', openStr(l2));
    const r2 = await pressAndVerify(chromePid, 'permission_allow', { call: ask });
    info('对照 · 通知 允许', `${err(r2)}${r2.ok ? ` · 按了 ${r2.result.attempts} 次` : ''}`);
    let n; for (let i = 0; i < 25; i++) { n = await t2.ev('Notification.permission'); if (n === 'granted') break; await sleep(200); }
    info('对照 · 通知 页面结果', n);
    dumpUia('allow-notifications');
    await cdp('Target.closeTarget', { targetId: t2.targetId });
  }
}
await cdp('Target.closeTarget', { targetId: tab.targetId });

console.log('== 7. 保存密码气泡: list / 不用了(只用无害的 dismiss, 不碰保存)');
tab = await openTab(`${fresh()}/login.html?pw`);
const typeInto = async (sel, text) => { await tab.ev(`document.querySelector('${sel}').focus(), 1`); await cdp('Input.insertText', { text }, tab.sessionId); };
await typeInto('#u', 'win-e2e@example.test');
await typeInto('#p', 'not-a-real-pw-win');
const rect = await tab.ev("(() => { const b = document.querySelector('#go')?.getBoundingClientRect(); return b ? [b.x + b.width / 2, b.y + b.height / 2] : null; })()");
if (rect) for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x: rect[0], y: rect[1], button: 'left', clickCount: 1 }, tab.sessionId);
else info('登录页没有登录按钮(测试页没加载出来?)', await tab.ev('document.title + " | " + location.href'));
l = await waitKind('password_save');
const d2 = await ask('describe', { pid: chromePid });
info('提交登录后的窗口', (d2.result?.windows || []).map((w) => `${w.title} / ${w.class} / owned=${w.owned} / 按钮 ${w.buttons.join(',')}`).join(' | '));
info('存档', save('describe-password.json', d2));
dumpUia('password');
expect('诊断里没有密码明文', !JSON.stringify(d2).includes('not-a-real-pw-win'));
expect('list: 看得到「保存密码」气泡(只有类型和标题)', l.ok && l.result.open.some((x) => x.kind === 'password_save') && !JSON.stringify(l).includes('not-a-real-pw-win'), openStr(l));
r = await pv('password_dismiss');
expect(`password_dismiss(经 daemon 的按后核对)→ 按的是「No thanks / 不用了」且气泡关了(${tries(r)})`, r.ok && /No thanks|Not now|不用了/.test(r.result.pressed), err(r));
l = await ask('list', { pid: chromePid });
expect('再看一次: 气泡确实不在了', l.ok && !l.result.open.some((x) => x.kind === 'password_save'), openStr(l));
r = await ask('act', { pid: chromePid, action: 'password_dismiss' });
expect('没有气泡时 → NOT_FOUND, 不乱按', r.error?.code === 'NOT_FOUND', err(r));

ws.close();
console.log(`\n结果: ${pass} 通过, ${failN} 失败 · 诊断在 ${OUT}`);
cleanup();
process.exit(failN ? 1 : 0);
