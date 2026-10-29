// M4 组网(spec §6.1): Tailscale 探测 / whois / peer 端口(换行分隔 JSON over TCP)
// 身份只认 whois: 对方连进来的源地址 → tailscale whois → Node.StableID, 不信对方自报
// 监听只绑本机 Tailscale IP; Tailscale 没装 → 组网能力降级; 没就绪 → 重试, 绝不退回 0.0.0.0
import net from 'node:net';
import fs from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';

// 按平台的常见安装位置, 再查 PATH; BM_TAILSCALE 可指定路径(测试降级时指向不存在的文件)
const CANDIDATES = {
  darwin: ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'],
  win32: [`${process.env.ProgramFiles || 'C:\\Program Files'}\\Tailscale\\tailscale.exe`, `${process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'}\\Tailscale\\tailscale.exe`],
  linux: ['/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale', '/snap/bin/tailscale'],
};

export function findTailscale(platform = process.platform) {
  if (process.env.BM_TAILSCALE) return fs.existsSync(process.env.BM_TAILSCALE) ? process.env.BM_TAILSCALE : null;
  for (const p of CANDIDATES[platform] || []) if (fs.existsSync(p)) return p;
  try {
    const out = platform === 'win32' ? execFileSync('where', ['tailscale'], { encoding: 'utf8', windowsHide: true }) : execFileSync('/bin/sh', ['-c', 'command -v tailscale'], { encoding: 'utf8' });
    return out.split(/\r?\n/)[0].trim() || null;
  } catch { return null; }
}

function tsJson(bin, args, timeout = 5000) {
  return new Promise((resolve, reject) => execFile(bin, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
    if (err) return reject(new Error(String(stderr || err.message).trim().split('\n')[0]));
    try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`tailscale ${args[0]} 输出不是 JSON`)); }
  }));
}

const host = (n) => ({ id: n.ID, name: n.HostName, dns: (n.DNSName || '').replace(/\.$/, ''), ips: n.TailscaleIPs || [], online: !!n.Online, os: n.OS });

export async function tsStatus(bin) {
  const s = await tsJson(bin, ['status', '--json']);
  return { state: s.BackendState, self: host(s.Self || {}), peers: Object.values(s.Peer || {}).map(host) };
}

// addr = 'ip:port'(IPv6 要写成 [ip]:port)
export async function whois(bin, addr) {
  const w = await tsJson(bin, ['whois', '--json', addr], 3000);
  return { id: w.Node.StableID, name: w.Node.ComputedName || w.Node.Hostinfo?.Hostname || w.Node.Name, user: w.UserProfile?.LoginName };
}

const hostPort = (ip, port) => (ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`);
// IPv4-mapped IPv6(::ffff:100.x) 还原成 IPv4, whois 才认
const plainIp = (ip) => ip.replace(/^::ffff:/, '');

// —— 换行分隔 JSON 连接: 双向请求/响应, 按 id 配对 ——
// 对端只经过 whois、还没过授权, 输入一律当不可信: 单行 / 缓冲上限、帧必须是对象且字段类型对, 不合法就只断这条连接
export const MAX_LINE = 32 * 1024 * 1024, MAX_INFLIGHT = 16, MAX_BUFFERED = 128 * 1024 * 1024, MAX_PEER_CONNS = 64;
let buffered = 0; // 所有连接未成行的缓冲字节总和: 多条连接各自压着接近上限的半行, 合起来也不能撑爆内存
export function lineConn(sock, onRequest) {
  let parts = [], partLen = 0, seq = 0, inflight = 0;
  const wait = new Map();
  const kill = () => { buffered -= partLen; partLen = 0; parts = []; sock.destroy(); };
  // 按字节分帧: 当前这一行(上一个换行之后)累计超过 MAX_LINE 立即断开, 不等换行; 整行到齐再按 UTF-8 解码
  sock.on('data', (d) => {
    let start = 0, nl;
    while ((nl = d.indexOf(10, start)) >= 0) {
      const piece = d.subarray(start, nl); start = nl + 1;
      if (partLen + piece.length > MAX_LINE) return kill();
      const line = (parts.length ? Buffer.concat([...parts, piece]) : piece).toString('utf8');
      buffered -= partLen; parts = []; partLen = 0;
      if (!line.trim()) continue;
      let m; try { m = JSON.parse(line); } catch { return kill(); }
      if (!m || typeof m !== 'object' || Array.isArray(m)) return kill();
      if ('re' in m) {
        const w = wait.get(m.re);
        if (w) { wait.delete(m.re); clearTimeout(w.timer); w.resolve(m.res); }
        continue;
      }
      if (!onRequest) continue;
      if (!(typeof m.id === 'number' || typeof m.id === 'string') || typeof m.op !== 'string') return kill();
      const reply = (res) => { if (!sock.destroyed) sock.write(JSON.stringify({ re: m.id, res }) + '\n'); };
      if (inflight >= MAX_INFLIGHT) { reply({ ok: false, error: { code: 'BUSY', message: `同一连接最多 ${MAX_INFLIGHT} 个并发请求` } }); continue; }
      inflight++;
      Promise.resolve().then(() => onRequest(m))
        .catch((e) => ({ ok: false, error: { code: 'INTERNAL', message: String(e?.message || e) } }))
        .then((res) => { inflight--; reply(res); });
      if (sock.destroyed) return;
    }
    const rest = d.subarray(start);
    if (rest.length) {
      if (partLen + rest.length > MAX_LINE || buffered + rest.length > MAX_BUFFERED) return kill();
      partLen += rest.length; buffered += rest.length; parts.push(rest);
    }
  });
  sock.on('close', () => { buffered -= partLen; partLen = 0; parts = []; for (const [id, w] of wait) { wait.delete(id); clearTimeout(w.timer); w.resolve(w.onClose()); } });
  return {
    sock,
    call(msg, ms, onTimeout, onClose) {
      return new Promise((resolve) => {
        if (sock.destroyed || !sock.writable) return resolve(onClose());
        const id = ++seq;
        const timer = setTimeout(() => { wait.delete(id); resolve(onTimeout()); }, ms);
        wait.set(id, { resolve, timer, onClose });
        sock.write(JSON.stringify({ ...msg, id }) + '\n');
      });
    },
  };
}

// —— 服务端 ——
// handlers: { opened(session, peer, sock), request(peer, msg, session) → Promise<res>, closed(session) }
// 返回状态对象 { bin, port, listening, error } 给状态页 / mesh_list_nodes 用
export function startPeerServer({ bin, port, log, handlers, retryMs = 10000, epoch = '' }) {
  const st = { bin, port, listening: null, error: null };
  if (!bin) { st.error = '没找到 tailscale CLI, 组网能力已停用(装 Tailscale 或用 BM_TAILSCALE 指定路径)'; log('[peer]', st.error); return st; }
  let seq = 0;
  let open = 0;
  const srv = net.createServer((sock) => {
    if (open >= MAX_PEER_CONNS) return sock.destroy(); // 连接数上限
    open++; sock.on('close', () => open--);
    const session = `peer:${epoch}:${++seq}`;
    const ip = plainIp(sock.remoteAddress || '');
    sock.on('error', () => {});
    sock.pause(); // whois 出结果之前不读数据
    whois(bin, hostPort(ip, sock.remotePort)).then((peer) => {
      if (sock.destroyed) return;
      handlers.opened(session, peer, sock);
      sock.on('close', () => handlers.closed(session));
      lineConn(sock, (m) => handlers.request(peer, m, session));
      sock.resume();
    }).catch((e) => { log('[peer] whois 失败, 断开', ip, e.message); sock.destroy(); });
  });
  srv.on('error', (e) => {
    st.listening = null; st.error = `监听失败: ${e.code || e.message}`;
    log('[peer]', st.error, `, ${retryMs / 1000}s 后重试`); setTimeout(tryListen, retryMs);
  });
  async function tryListen() {
    let ip = null;
    try {
      const s = await tsStatus(bin);
      if (s.state !== 'Running') throw new Error(`Tailscale 状态 ${s.state}`);
      ip = s.self.ips.find((x) => !x.includes(':'));
      if (!ip) throw new Error('没拿到本机 Tailscale IPv4');
    } catch (e) {
      st.error = `Tailscale 未就绪(${e.message}), ${retryMs / 1000}s 后重试`;
      log('[peer]', st.error); setTimeout(tryListen, retryMs); return;
    }
    srv.listen(port, ip, () => { st.listening = hostPort(ip, port); st.error = null; log('[peer] listen', st.listening); });
  }
  tryListen();
  return st;
}

// —— 客户端: 连到对方 peer 端口。源地址指定为本机 Tailscale IP, 对方 whois 才认得出我 ——
export function dialPeer({ ip, port, localIp, timeoutMs = 3000 }) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: ip, port, localAddress: localIp || undefined });
    const t = setTimeout(() => { sock.destroy(); reject(new Error(`连 ${hostPort(ip, port)} 超时`)); }, timeoutMs);
    sock.on('connect', () => { clearTimeout(t); resolve(lineConn(sock)); });
    sock.on('error', (e) => { clearTimeout(t); reject(new Error(`连 ${hostPort(ip, port)} 失败: ${e.code || e.message}`)); });
  });
}

// —— 控制方路由(daemon 与跨平台薄客户端共用): 发现节点 → 解析 node 参数 → 每个(本机会话, 节点)一条连接转发 ——
// opts: { bin, extraPeers: () => ['ip:port'], selfPort: 本机 peer 端口(没有则 null), waitSec: () => 对方确认框超时秒数 }
const fail = (code, message) => ({ ok: false, error: { code, message } });
export function createRouter({ bin, extraPeers = () => [], selfPort = null, waitSec = () => 120, defaultPort, status = () => tsStatus(bin) }) {
  let cache = null, selfIp = null;
  const links = new Map(); // `${会话}|ip:port` → Promise<连接>

  // 可达节点: tailnet 在线设备(缺省 peer 端口) + extraPeers; tailscale status 要 20ms 左右, 缓存 10 秒
  async function discover(fresh = false) {
    if (!fresh && cache && Date.now() - cache.at < 10000) return cache.list;
    const s = await status();
    selfIp = s.self.ips.find((x) => !x.includes(':')) || null;
    const short = (n) => (n.dns || n.name || '').split('.')[0];
    const v4 = (n) => n.ips.find((x) => !x.includes(':'));
    const out = s.peers.filter((n) => n.online && v4(n)).map((n) => ({ id: n.id, name: short(n), ip: v4(n), port: defaultPort, handle: short(n) }));
    for (const e of extraPeers() || []) {
      const i = e.lastIndexOf(':'); const ip = e.slice(0, i), port = Number(e.slice(i + 1));
      if (!ip || !port) continue;
      const who = [s.self, ...s.peers].find((n) => n.ips.includes(ip));
      if (who === s.self && port === selfPort) continue; // 就是本机自己
      out.push({ id: who?.id || null, name: who ? short(who) : ip, ip, port, handle: `${who ? short(who) : ip}:${port}` });
    }
    cache = { at: Date.now(), list: out };
    return out;
  }

  // node 参数: mesh_list_nodes 列出的 node 名, 或 设备名 / StableID / Tailscale IP, 可带 :端口
  async function resolve(spec) {
    let list;
    try { list = await discover(); } catch (e) { return { error: fail('PEER_UNAVAILABLE', `读 Tailscale 状态失败: ${e.message}`) }; }
    const m = spec.match(/^(.*):(\d+)$/);
    const base = (m ? m[1] : spec).toLowerCase(), port = m ? Number(m[2]) : null;
    const hits = list.filter((n) => n.handle.toLowerCase() === spec.toLowerCase() || ([n.name, n.id, n.ip].some((x) => x && x.toLowerCase() === base) && (!port || n.port === port)));
    const uniq = [...new Map(hits.map((n) => [`${n.ip}:${n.port}`, n])).values()];
    if (uniq.length === 1) return { node: uniq[0] };
    const names = list.map((n) => n.handle).join(', ') || '(无)';
    return { error: fail('NO_NODE', uniq.length ? `node「${spec}」匹配到多个节点(${uniq.map((n) => n.handle).join(', ')}), 请写全` : `没有可达的节点「${spec}」; 当前 tailnet 在线: ${names}(mesh_list_nodes 看哪些跑着 Browser Mesh)`) };
  }

  // agent: 调用方标签(对方只把它当设备内的名字, 身份以 whois 为准); session: 本机会话键, 同一会话复用连接(对方据此绑 temporary 授权)
  // abort(): 发出前最后核对(如等待期间发生了急停), 返回非空就不发, 直接把它当结果
  async function call(nodeSpec, name, args, { agent, session, sessionless = false, abort = () => null }) {
    const { node: n, error } = await resolve(String(nodeSpec));
    if (error) return error;
    const key = `${session}|${n.ip}:${n.port}`;
    const stop0 = abort(); // 解析(discover)期间急停了: 不再新建连接
    if (stop0) return stop0;
    let link = links.get(key), mine = false;
    if (!link) {
      mine = true;
      link = dialPeer({ ip: n.ip, port: n.port, localIp: selfIp });
      links.set(key, link);
      link.then((c) => c.sock.on('close', () => { if (links.get(key) === link) links.delete(key); }), () => links.delete(key));
    }
    let c;
    try { c = await link; } catch (e) { cache = null; return fail('PEER_UNAVAILABLE', `${n.handle}: ${e.message}(对方没跑 Browser Mesh, 或 peer 端口不通)`); }
    const stop = abort();
    if (stop) {
      // 拨号期间急停: 本次新建的连接丢掉(它不在急停时 destroyAll 的集合里)
      if (mine) { if (links.get(key) === link) links.delete(key); c.sock.destroy(); }
      return stop;
    }
    const { node, ...rest } = args;
    // 对方可能要弹「新节点接入」/「批准授权」对话框, 超时要留够
    const ms = (waitSec() + (name === 'mesh_request_grant' ? 330 : 80)) * 1000;
    return c.call({ op: 'tool', name, args: rest, agent, sessionless }, ms,
      () => fail('TIMEOUT', `节点 ${n.handle} ${ms / 1000}s 没有回应`), () => fail('PEER_UNAVAILABLE', `与节点 ${n.handle} 的连接断开(对方急停 / 重启 / 网络中断)`));
  }

  // 每个节点一行; 没跑 Browser Mesh 的地址不列
  async function list(agent) {
    const all = await discover(true);
    const rows = await Promise.all(all.map(async (n) => {
      let c;
      try { c = await dialPeer({ ip: n.ip, port: n.port, localIp: selfIp, timeoutMs: 1500 }); } catch { return null; }
      const h = await c.call({ op: 'hello', agent }, 3000, () => null, () => null);
      c.sock.end();
      if (!h?.ok) return `${n.handle} · peer 端口开着但没回应 hello`;
      const x = h.result;
      return `${n.handle} · ${n.id} · v${x.version}${x.stopped ? ' · 急停中' : ''} · ${x.joined ? `已接入 · 浏览器: ${x.browsers.join(', ') || '无'} · 我在该节点的授权 ${x.grants.length} 条${x.grants.map((g) => `\n    ${g}`).join('')}` : '未接入(第一次调用它的工具时, 对方宿主会弹框确认)'}`;
    }));
    const found = rows.filter(Boolean);
    return { rows: found, summary: `(tailnet 在线 ${all.length} 个地址, 其中 ${found.length} 个跑着 Browser Mesh; 调用别的节点: 工具参数 node=<上面的 node 名>)` };
  }

  const drop = (l, how = 'end') => l.then((c) => c.sock[how](), () => {});
  return {
    links, discover, resolve, call, list,
    invalidate() { cache = null; },
    endSession(session) { for (const [k, l] of links) if (k.startsWith(`${session}|`)) { links.delete(k); drop(l); } },
    destroyAll() { for (const l of links.values()) drop(l, 'destroy'); },
  };
}
