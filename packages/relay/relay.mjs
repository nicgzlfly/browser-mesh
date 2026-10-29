// 远程支援中继(spec §4.3 / §8): 按配对码撮合两端, 只转发不解析(载荷是端到端密文)
// 自带最小 WebSocket 服务端(只收发文本帧), 零依赖, 可单独部署: node packages/relay/relay.mjs --host 0.0.0.0 --port 47900 --join any
//
// 消息(JSON 文本帧):
//   被支援方 → { t: 'host' }            ← { t: 'code', code, ttl }       开房间拿 6 位配对码(5 分钟内有效, 一次性)
//   支援方   → { t: 'join', code }      ← { t: 'paired' }(两边都收到)
//   配对后   → { t: 'fwd', d }          → 原样转给对方, 中继不看 d
//   出错     ← { t: 'error', code, message } 并断开
// join 默认只接受本机来源(中继跑在支援方自己机器上时, 外面的人只能开房间、没法猜码); 自备远端中继时用 join=any, 失败次数按 IP 限流
import http from 'node:http';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_MSG = 16 * 1024 * 1024;     // 截图等结果走这里, 留够
const CODE_TTL_MS = 5 * 60 * 1000;
const FAIL_WINDOW_MS = 10 * 60 * 1000, MAX_FAILS = 5, MAX_HOSTS_PER_IP = 10, MAX_ROOMS = 50;
// 未鉴权的公网连接也要有上限: 总连接数、升级后多久必须开房 / join、一条消息最多几个分片、待发字节
const MAX_CONNS = 200, IDLE_MS = 15000, MAX_FRAGMENTS = 1024, MAX_PENDING = 2 * MAX_MSG;

// —— 最小 WebSocket: RFC 6455 握手 + 文本帧 / close / ping / pong; 客户端帧必须带掩码 ——
// 协议错误一律断开: 版本不是 13、key 格式不对、RSV 位、未知 opcode、控制帧分片或超过 125 字节、续帧状态不对
function wsAccept(req, sock, head, { maxFragments = MAX_FRAGMENTS } = {}) {
  const key = req.headers['sec-websocket-key'];
  if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !/^[A-Za-z0-9+/]{22}==$/.test(key || '')) { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return null; }
  if (req.headers['sec-websocket-version'] !== '13') { sock.end('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\n\r\n'); return null; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sock.setNoDelay(true);
  const ws = { sock, onmessage: null, onclose: null, closed: false };
  let buf = Buffer.alloc(0), parts = null, partBytes = 0; // parts !== null: 正在收一条分片消息
  const frame = (op, payload) => {
    const n = payload.length;
    const h = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | op, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
    if (sock.destroyed) return;
    if (sock.writableLength > MAX_PENDING) return sock.destroy(); // 对方不读, 待发积压到上限就断开
    sock.write(Buffer.concat([h, payload]));
  };
  ws.send = (obj) => frame(1, Buffer.from(JSON.stringify(obj)));
  ws.close = (code = 1000, reason = '') => {
    if (ws.closed) return; ws.closed = true;
    const b = Buffer.alloc(2); b.writeUInt16BE(code);
    frame(8, Buffer.concat([b, Buffer.from(reason).subarray(0, 120)]));
    sock.end(); setTimeout(() => sock.destroy(), 1000).unref();
    ws.onclose?.();
  };
  const onData = (d) => {
    if (ws.closed) return;
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80, rsv = buf[0] & 0x70, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      if (rsv) return ws.close(1002, 'rsv');
      if (![0, 1, 2, 8, 9, 10].includes(op)) return ws.close(1002, 'bad opcode');
      if (!masked) return ws.close(1002, 'client frames must be masked');
      let len = buf[1] & 0x7f, off = 2;
      if (op >= 8 && (!fin || len > 125)) return ws.close(1002, 'bad control frame');
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; const big = buf.readBigUInt64BE(2); if (big > BigInt(MAX_MSG)) return ws.close(1009, 'too large'); len = Number(big); off = 10; }
      if (len > MAX_MSG || partBytes + len > MAX_MSG) return ws.close(1009, 'too large');
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(off + 4 + len);
      if (op === 8) return ws.close();
      if (op === 9) { frame(10, payload); continue; }
      if (op === 10) continue;
      if (op === 2) return ws.close(1003, 'text only');
      if (op === 0 && !parts) return ws.close(1002, 'continuation without start');
      if (op === 1 && parts) return ws.close(1002, 'new message inside fragmented one');
      if (op === 1) { parts = []; partBytes = 0; }
      parts.push(payload); partBytes += payload.length;
      if (parts.length > maxFragments) return ws.close(1009, 'too many fragments');
      if (!fin) continue;
      const text = Buffer.concat(parts).toString('utf8'); parts = null; partBytes = 0;
      let m; try { m = JSON.parse(text); } catch { return ws.close(1003, 'bad json'); }
      if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.t !== 'string') return ws.close(1003, 'bad message');
      try { ws.onmessage?.(m); } catch { ws.close(1011, 'internal'); } // 一条连接出错只断这条, 不影响中继和 daemon
      if (ws.closed) return;
    }
  };
  sock.on('data', onData);
  if (head?.length) queueMicrotask(() => onData(head)); // 和升级请求同一批到达的第一帧; 等调用方挂好 onmessage 再处理
  sock.on('error', () => {});
  sock.on('close', () => { if (!ws.closed) { ws.closed = true; ws.onclose?.(); } });
  return ws;
}

const localAddrs = () => new Set(['127.0.0.1', '::1', ...Object.values(os.networkInterfaces()).flat().map((i) => i.address)]);
const plain = (ip) => String(ip || '').replace(/^::ffff:/, '');

// hosts: 同时监听几个地址(同一个端口, 共用房间): 远程支援一次给出多个候选地址时用; closeHost 关掉没用上的那几个
export function startRelay({ host = '127.0.0.1', hosts: listenOn = [host], port = 0, joinFrom = 'local', log = () => {}, onEvent = () => {}, codeTtlMs = CODE_TTL_MS, isLocal = (ip) => localAddrs().has(ip),
  maxConns = MAX_CONNS, idleMs = IDLE_MS, maxFragments = MAX_FRAGMENTS } = {}) {
  const conns = new Set();     // 全部已升级的连接(含还没开房 / join 的), close 时一并关
  const rooms = new Map();     // code → { host: ws, peer: ws|null, at, timer }
  const fails = new Map();     // ip → [时间戳]
  const hosts = new Map();     // ip → [时间戳]
  const recent = (m, ip) => { const a = (m.get(ip) || []).filter((t) => Date.now() - t < FAIL_WINDOW_MS); m.set(ip, a); return a; };
  const stats = { rooms: () => rooms.size, paired: () => [...rooms.values()].filter((r) => r.peer).length };

  const onUpgrade = (req, sock, head) => {
    sock.on('error', () => {});
    let path; try { path = new URL(req.url, 'http://x').pathname; } catch { return sock.destroy(); }
    if (path !== '/bm-relay') return sock.end('HTTP/1.1 404 Not Found\r\n\r\n');
    if (conns.size >= maxConns) return sock.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    const ws = wsAccept(req, sock, head, { maxFragments });
    if (!ws) return;
    conns.add(ws);
    const ip = plain(sock.remoteAddress);
    let room = null;
    const idle = setTimeout(() => { if (!room) ws.close(1008, 'idle'); }, idleMs); // 升级后不开房也不 join 的连接不能一直占着
    const err = (code, message) => { ws.send({ t: 'error', code, message }); ws.close(4000, code); };
    ws.onclose = () => {
      conns.delete(ws); clearTimeout(idle);
      if (!room) return;
      const other = room.host === ws ? room.peer : room.host;
      rooms.delete(room.code); clearTimeout(room.timer);
      if (other && !other.closed) { other.send({ t: 'bye', reason: '对方已断开' }); other.close(1000, 'peer gone'); }
      onEvent({ type: 'room_closed', code: room.code, paired: !!room.peer });
      room = null;
    };
    ws.onmessage = (m) => {
      if (m.t === 'ping') return; // 扩展 service worker 的保活(30 秒没有 WebSocket 活动会被挂起)
      if (room?.peer) {
        if (m.t !== 'fwd') return;
        const other = room.host === ws ? room.peer : room.host;
        return other.send({ t: 'fwd', d: m.d });
      }
      if (room) return; // 房主在等人, 别的消息忽略
      if (m.t === 'host') {
        if (recent(hosts, ip).length >= MAX_HOSTS_PER_IP) return err('RATE_LIMITED', '开房间太频繁, 稍后再试');
        if (rooms.size >= MAX_ROOMS) return err('BUSY', '中继房间已满');
        hosts.get(ip).push(Date.now());
        let code; do code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); while (rooms.has(code));
        room = { code, host: ws, peer: null, at: Date.now(), timer: setTimeout(() => err('CODE_EXPIRED', '配对码没人使用, 已失效'), codeTtlMs) };
        rooms.set(code, room);
        ws.send({ t: 'code', code, ttl: codeTtlMs / 1000 });
        onEvent({ type: 'room_opened', code, from: ip });
        return;
      }
      if (m.t === 'join') {
        if (joinFrom === 'local' && !isLocal(ip)) return err('JOIN_LOCAL_ONLY', '这个中继只接受本机的支援方');
        if (recent(fails, ip).length >= MAX_FAILS) return err('RATE_LIMITED', '配对码错误次数过多, 10 分钟后再试');
        const r = rooms.get(String(m.code));
        if (!r || r.peer) { fails.get(ip).push(Date.now()); onEvent({ type: 'bad_code', from: ip }); return err('BAD_CODE', '配对码不存在、已过期或已被使用'); }
        clearTimeout(r.timer);
        r.peer = ws; room = r;
        r.host.send({ t: 'paired' }); ws.send({ t: 'paired' });
        onEvent({ type: 'paired', code: r.code });
        return;
      }
      err('BAD_MSG', `未知消息 ${m.t}`);
    };
  };
  const servers = new Map(); // host → http.Server
  const listen = (h, p) => new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
    server.headersTimeout = 10000; server.requestTimeout = 10000;
    server.on('clientError', (_e, sock) => sock.destroy());
    server.on('upgrade', onUpgrade);
    server.once('error', reject);
    server.listen(p, h, () => { servers.set(h, server); log(`[relay] listen ${h}:${server.address().port} · join=${joinFrom}`); resolve(server.address().port); });
  });
  const stop = (server) => new Promise((r) => server.close(() => r()));
  return (async () => {
    const p = await listen(listenOn[0], port); // 第一个地址定端口, 其余用同一个端口
    try { for (const h of listenOn.slice(1)) await listen(h, p); } catch (e) { for (const s of servers.values()) await stop(s); throw e; }
    return {
      port: p, host: listenOn[0], hosts: [...servers.keys()], stats,
      // 只停这个地址上的新连接; 已经连上的照常用
      // server.close() 的回调要等已有连接全断才来, 这里只要不再接新连接, 不等它
      closeHost: async (h) => { const s = servers.get(h); if (!s) return false; servers.delete(h); s.close(); log(`[relay] 停止监听 ${h}:${p}`); return true; },
      close: async () => {
        for (const ws of [...conns]) { ws.close(1001, 'relay closing'); ws.sock.destroy(); }
        for (const s of servers.values()) { const done = stop(s); s.closeAllConnections?.(); await done; }
        servers.clear();
      },
    };
  })();
}

// 单独运行
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  await startRelay({ host: arg('--host', '127.0.0.1'), port: Number(arg('--port', 47900)), joinFrom: arg('--join', 'local'), log: console.log, onEvent: (e) => console.log(new Date().toISOString(), e.type, e.from || '') });
}
