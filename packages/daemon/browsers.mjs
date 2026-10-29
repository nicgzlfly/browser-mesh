// 浏览器实例(spec §5): 日常 profile(用户自己的 Default) / 专用 profile(daemon 持 pipe 拉起) / 其他(如开发测试实例)
// 页面操作两种模式都走扩展(同一套 tools.js); 专用 profile 的 pipe 只管生命周期和浏览器级的事
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './config.mjs';
import { syncExtension, extensionId, EXT_DIR } from './extsync.mjs';
import { platform } from './platform/index.mjs';

let CHROME = platform.chromePath;
export const setChromePath = (p) => { if (p) CHROME = p; };
export const PROFILES = path.join(HOME, 'profiles');
const NM_HOST_BIN = platform.nmHostBin(path.join(HOME, 'bin'));
const log = (...a) => console.log(new Date().toISOString(), '[browsers]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dedicated = new Map(); // profile 名 → { proc, pid, pipe, startedAt }

// Windows 路径不区分大小写(命令行里的盘符 / 目录大小写可能和配置不同)
const samePath = (a, b) => (platform.name === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// 日常 Chrome 主进程: Google Chrome 本体, 不带 --user-data-dir、不是 --type= 子进程
export function dailyPid() {
  for (const { pid, args } of platform.listProcs()) {
    if (samePath(args.replace(/^"/, '').slice(0, CHROME.length), CHROME) && !args.includes('--user-data-dir') && !args.includes('--type=')) return pid;
  }
  return null;
}

// 扩展连接(按 stub 上报的 Chrome 主进程 PID) → 浏览器 id
export function identify(chromePid) {
  for (const [name, d] of dedicated) if (d.pid === chromePid) return name === 'default' ? 'dedicated' : `dedicated:${name}`;
  const args = platform.procArgs(chromePid) || '';
  const udd = args.match(/--user-data-dir=(?:"([^"]+)"|(\S+))/)?.slice(1).find(Boolean);
  if (!udd) return 'daily';
  if (samePath(udd.slice(0, PROFILES.length + 1), PROFILES + path.sep)) return `dedicated:${path.basename(udd)}`; // daemon 重启前拉起的专用实例
  return `profile:${path.basename(udd)}`;
}

export function profileName(id) {
  if (id === 'dedicated') return 'default';
  return id.startsWith('dedicated:') ? id.slice(10) : null;
}

// ---------- 专用 profile ----------
function preparePipe(proc, onEvent) {
  const [w, r] = [proc.stdio[3], proc.stdio[4]];
  let buf = ''; let id = 0; const wait = new Map();
  r.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\0')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (m.id && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } else if (m.method) onEvent?.(m); } });
  r.on('error', () => {}); w.on('error', () => {});
  // Chrome 退出 / 崩溃时把挂着的调用全部收尾, 否则调用方会一直等
  r.on('close', () => { for (const [k, f] of wait) { wait.delete(k); f({ error: { message: 'Chrome 的 pipe 已断开(浏览器退出或崩溃)' } }); } });
  return (method, params = {}, sessionId) => new Promise((res) => {
    const i = ++id; wait.set(i, res);
    try { w.write(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0'); } catch { res({ error: { message: 'pipe closed' } }); }
  });
}

export async function launchDedicated(name = 'default') {
  if (!/^[\w-]{1,40}$/.test(name)) throw new Error(`profile 名只能是字母数字下划线连字符: ${name}`);
  const cur = dedicated.get(name);
  if (cur && alive(cur.pid)) return { already: true, pid: cur.pid };
  const dir = path.join(PROFILES, name);
  fs.mkdirSync(dir, { recursive: true });
  // 扩展是会话级装载(docs/chrome-notes.md), NM manifest 也写进这个 profile 自己的目录, 不进日常 Chrome 的目录(Windows 只认注册表, 见 platform/win32.mjs)
  const host = syncExtension();
  platform.registerNm(host, {
    name: host, description: 'Browser Mesh native host', path: NM_HOST_BIN, type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId()}/`],
  }, { profileDir: dir, bmHome: HOME });
  const sw = path.join(dir, 'Default/Service Worker'); // 会话级重装会复用旧 SW 缓存(docs/chrome-notes.md)
  if (fs.existsSync(sw)) { fs.rmSync(sw + '.prev', { recursive: true, force: true }); fs.renameSync(sw, sw + '.prev'); }
  const out = fs.openSync(path.join(dir, 'chrome.log'), 'a');
  const proc = spawn(CHROME, [
    `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--silent-debugger-extension-api',
    // 被别的窗口盖住的窗口也照常渲染: 否则几秒后被当成隐藏, 扩展派发的模拟输入延迟或丢失(多个 agent 各用一个窗口时)
    '--disable-backgrounding-occluded-windows', 'about:blank',
  ], { stdio: ['ignore', out, out, 'pipe', 'pipe'] });
  const d = { proc, pid: proc.pid, startedAt: new Date().toISOString(), dir, sessions: new Map(), choosers: new Map() };
  const pipe = preparePipe(proc, (m) => onPipeEvent(name, d, m));
  d.pipe = pipe;
  dedicated.set(name, d);
  proc.on('exit', (code, sig) => { log(`dedicated:${name} pid ${proc.pid} exit code=${code} sig=${sig}`); if (dedicated.get(name) === d) dedicated.delete(name); });
  const r = await Promise.race([pipe('Extensions.loadUnpacked', { path: EXT_DIR }), sleep(15000).then(() => ({ error: { message: '15s 无响应' } }))]);
  if (r.error) { proc.kill('SIGKILL'); throw new Error(`装载扩展失败: ${r.error.message}`); }
  await pipe('Target.setDiscoverTargets', { discover: true }); // 每个页面都接上, 开 FedCm(账号选择框只有浏览器级 CDP 拿得到)
  log(`dedicated:${name} launched pid ${proc.pid}`);
  return { pid: proc.pid, dir };
}

export async function closeDedicated(name = 'default') {
  const d = dedicated.get(name);
  if (!d || !alive(d.pid)) { dedicated.delete(name); return { already: true }; }
  const exited = new Promise((r) => d.proc.once('exit', () => r(true)));
  d.pipe('Browser.close');
  let how = 'Browser.close';
  if (!(await Promise.race([exited, sleep(8000).then(() => false)]))) {
    how = 'SIGTERM'; d.proc.kill('SIGTERM');
    if (!(await Promise.race([exited, sleep(4000).then(() => false)]))) { how = 'SIGKILL'; d.proc.kill('SIGKILL'); await exited; }
  }
  return { pid: d.pid, how };
}

export function dedicatedStatus() {
  const out = [];
  for (const [name, d] of dedicated) out.push({ id: name === 'default' ? 'dedicated' : `dedicated:${name}`, pid: d.pid, running: alive(d.pid), startedAt: d.startedAt, dir: d.dir });
  let names = [];
  try { names = fs.readdirSync(PROFILES).filter((n) => fs.statSync(path.join(PROFILES, n)).isDirectory()); } catch {}
  for (const n of names) if (!dedicated.has(n)) out.push({ id: n === 'default' ? 'dedicated' : `dedicated:${n}`, pid: null, running: false, dir: path.join(PROFILES, n) });
  return out;
}

// M5 设置第二层(spec §10): 在专用 profile 里开一个后台 chrome://settings 页, 用页面自带的 chrome.settingsPrivate 读写偏好
// (不点页面 DOM, 不怕设置页改版); 日常 profile 没有 daemon 持有的 pipe, 不支持
export async function settingsPageEval(id, expression) {
  const name = profileName(id);
  const d = name && dedicated.get(name);
  if (!d) throw new Error(`pref.* 只支持 daemon 拉起的专用 profile(dedicated / dedicated:<名>), ${id} 不是或没在运行`);
  const t = await d.pipe('Target.createTarget', { url: 'chrome://settings/', background: true });
  const targetId = t.result?.targetId;
  if (!targetId) throw new Error(`打不开 chrome://settings: ${t.error?.message}`);
  try {
    const sid = (await d.pipe('Target.attachToTarget', { targetId, flatten: true })).result?.sessionId;
    for (let i = 0; i < 50; i++) {
      const r = await d.pipe('Runtime.evaluate', { expression: 'typeof chrome.settingsPrivate', returnByValue: true }, sid);
      if (r.result?.result?.value === 'object') break;
      await sleep(100);
    }
    const r = await d.pipe('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid);
    if (r.error || r.result?.exceptionDetails) throw new Error(r.error?.message || r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
    return r.result.result.value;
  } finally { await d.pipe('Target.closeTarget', { targetId }); }
}

// ---------- 浏览器自己的账号选择框(FedCM) ----------
// 扩展的 chrome.debugger 没有 FedCm 域, 只有 daemon 持有的浏览器级 pipe 能看到 / 代选; 所以只支持专用 profile
let onChooser = () => {};
export const setChooserListener = (f) => { onChooser = f; };
function onPipeEvent(name, d, m) {
  const p = m.params || {};
  if (m.method === 'Target.targetCreated' && p.targetInfo.type === 'page') d.pipe('Target.attachToTarget', { targetId: p.targetInfo.targetId, flatten: true });
  else if (m.method === 'Target.attachedToTarget' && p.targetInfo.type === 'page') { d.sessions.set(p.sessionId, p.targetInfo.targetId); d.pipe('FedCm.enable', { disableRejectionDelay: true }, p.sessionId); }
  else if (m.method === 'Target.detachedFromTarget') { if (d.choosers.has(d.sessions.get(p.sessionId))) log(`${name}: 账号选择框所在页面断开了`); d.choosers.delete(d.sessions.get(p.sessionId)); d.sessions.delete(p.sessionId); }
  else if (m.method === 'FedCm.dialogShown') {
    const targetId = d.sessions.get(m.sessionId);
    // 回访用户的自动重新登录: 浏览器自己完成, 不要 agent 选, 只记一笔
    if (p.dialogType === 'AutoReauthn') { log(`${name}: 浏览器自动重新登录(回访用户) target ${targetId}`); return; }
    d.choosers.set(targetId, { ...p, sessionId: m.sessionId });
    log(`${name}: 账号选择框 ${p.dialogType} ${p.accounts?.length ?? 0} 个账号 target ${targetId}`);
    onChooser(name === 'default' ? 'dedicated' : `dedicated:${name}`, targetId, p);
  } else if (m.method === 'FedCm.dialogClosed') { log(`${name}: 账号选择框关闭 target ${d.sessions.get(m.sessionId)}`); d.choosers.delete(d.sessions.get(m.sessionId)); }
}
const dedicatedOf = (id) => { const n = profileName(id); return n && dedicated.get(n); };
export const accountChooser = (id, targetId) => dedicatedOf(id)?.choosers.get(targetId) || null;
export async function answerChooser(id, targetId, accountIndex) {
  const d = dedicatedOf(id), c = d?.choosers.get(targetId);
  if (!c) throw new Error('没有账号选择框');
  const r = accountIndex == null ? await d.pipe('FedCm.dismissDialog', { dialogId: c.dialogId }, c.sessionId) : await d.pipe('FedCm.selectAccount', { dialogId: c.dialogId, accountIndex }, c.sessionId);
  if (r.error) throw new Error(r.error.message);
  d.choosers.delete(targetId);
}

// 专用 profile 的下载目录(经 daemon 持有的 pipe); 日常 profile 没有 pipe, 不支持
export async function setDownloadDir(id, dir) {
  const name = profileName(id);
  const d = name && dedicated.get(name);
  if (!d) throw new Error(`set_download_dir 只支持 daemon 拉起的专用 profile(dedicated / dedicated:<名>), ${id} 不是或没在运行`);
  const r = await d.pipe('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
  if (r.error) throw new Error(r.error.message);
}

// daemon 退出时把自己拉起的专用实例关掉(pipe 断了 Chrome 也会退, 这里只是走正常关闭)
export async function closeAllDedicated() { for (const n of [...dedicated.keys()]) await closeDedicated(n); }

// ---------- 日常 profile(只给启动; 关闭走扩展关窗口, 由 daemon 编排) ----------
export async function launchDaily() {
  const pid = dailyPid();
  if (pid) return { already: true, pid };
  platform.launchDaily(CHROME);
  for (let i = 0; i < 40; i++) { await sleep(250); const p = dailyPid(); if (p) return { pid: p }; }
  throw new Error('日常 Chrome 10 秒内没起来');
}

export async function waitExit(pid, ms) {
  for (let t = 0; t < ms; t += 250) { if (!alive(pid)) return true; await sleep(250); }
  return !alive(pid);
}
