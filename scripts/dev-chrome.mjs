// 测试实例常驻启动器: pipe 起 .dev-profile Chrome → 装 unpacked 扩展(会话级) → 持有 pipe 直到被 SIGTERM
// Chrome 137+ 正式版: --load-extension 被忽略; CDP Extensions.loadUnpacked 装的扩展重启即清, 所以每次启动都要装
// 用法: node scripts/dev-chrome.mjs [扩展目录] [-- 额外chrome flags]   (日常 profile 不用它: 那边由人手工「加载已解压」一次, 持久)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { syncExtension } from '../packages/daemon/extsync.mjs';
const root = new URL('..', import.meta.url).pathname;
const args = process.argv.slice(2); const dd = args.indexOf('--');
const extra = dd >= 0 ? args.slice(dd + 1) : [];
const ext = (dd >= 0 ? args.slice(0, dd) : args)[0] || root + 'packages/extension';
const RUN = root + '.dev-run/';
syncExtension();
// 会话级扩展每次重装时 Chrome 会复用 profile 里旧的 SW 脚本缓存(改 version 也不失效; CDP Storage.clearDataForOrigin 对扩展 origin 报 Internal error)
// → 启动前把测试 profile 的 SW 目录挪走, 只留上一份备查
const SW = root + '.dev-profile/Default/Service Worker';
if (fs.existsSync(SW)) { fs.rmSync(RUN + 'sw-cache-prev', { recursive: true, force: true }); fs.renameSync(SW, RUN + 'sw-cache-prev'); }
const p = spawn(process.env.BM_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  `--user-data-dir=${root}.dev-profile`, '--no-first-run', '--no-default-browser-check',
  // BM_DEV_DAILY_LIKE=1: 不带 --disable-backgrounding-occluded-windows, 模拟日常 Chrome(锁屏 / 被挡住时会降速)
  '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', ...(process.env.BM_DEV_DAILY_LIKE === '1' ? [] : ['--disable-backgrounding-occluded-windows']), ...extra, 'about:blank'],
  { stdio: ['ignore', fs.openSync(RUN + 'chrome.out', 'w'), fs.openSync(RUN + 'chrome.out', 'a'), 'pipe', 'pipe'] });
fs.writeFileSync(RUN + 'chrome.pid', String(p.pid));
const [w, r] = [p.stdio[3], p.stdio[4]]; let buf = ''; const wait = new Map(); let id = 0;
const subs = new Set(); // 发过 {subscribe:true} 的客户端才收 CDP 事件(老客户端按先进先出配对回包, 混进事件会乱)
r.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\0')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } else if (m.method) for (const c of subs) c.write(JSON.stringify(m) + '\n'); } });
r.on('error', () => {});
const call = (method, params = {}) => new Promise((res) => { const i = ++id; wait.set(i, res); w.write(JSON.stringify({ id: i, method, params }) + '\0'); });
p.on('exit', (c, s) => { console.log(`chrome exit code=${c} sig=${s}`); process.exit(0); });
const bye = async () => { const t = setTimeout(() => p.kill(), 5000); await call('Browser.close'); clearTimeout(t); };
process.on('SIGTERM', bye); process.on('SIGINT', bye);
console.log('chrome pid', p.pid, 'flags', extra.join(' '));
console.log('load', JSON.stringify(await call('Extensions.loadUnpacked', { path: ext })));

// 仅开发期: .dev-run/pipe.sock 转发浏览器级 CDP(e2e 用它「扮演用户」派发不在派发窗口内的输入); 换行分隔 JSON {method, params, sessionId}
const PSOCK = RUN + 'pipe.sock';
try { fs.unlinkSync(PSOCK); } catch {}
net.createServer((c) => {
  let b = '';
  c.on('data', async (d) => {
    b += d; let i;
    while ((i = b.indexOf('\n')) >= 0) {
      const q = JSON.parse(b.slice(0, i)); b = b.slice(i + 1);
      if (q.subscribe) { subs.add(c); continue; }
      c.write(JSON.stringify(await callS(q.method, q.params, q.sessionId)) + '\n');
    }
  });
  c.on('error', () => {}); c.on('close', () => subs.delete(c));
}).listen(PSOCK, () => fs.chmodSync(PSOCK, 0o600));
function callS(method, params = {}, sessionId) {
  return new Promise((res) => { const i = ++id; wait.set(i, res); w.write(JSON.stringify({ id: i, method, params, sessionId }) + '\0'); });
}

