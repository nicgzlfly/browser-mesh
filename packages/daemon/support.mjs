// 远程支援 · 支援方(spec §8): 按需开中继 → 输入对方给的配对码 → 端到端握手 → 等对方确认 → 转发工具调用
// 中继跑在本机, 会话全部结束(或 10 分钟没人用)就关掉中继、删掉端口映射
import { startRelay } from '../relay/relay.mjs';
import { expose, bindHostFor, lanIp } from './expose.mjs';
import { encodeCandidates } from '../protocol/index.mjs';
import { keyPair, commitOf, session as e2eSession } from '../protocol/e2e.mjs';

const IDLE_CLOSE_MS = 10 * 60 * 1000;
const fail = (code, message) => ({ ok: false, error: { code, message } });

export function createSupport({ log, record, relayPort = () => 0, publicUrl = () => null }) {
  let relay = null, exposure = null, idleTimer = null, seq = 0;
  let candidates = null, roomFrom = new Map(), pathNote = null; // auto: 给出的候选地址 / 每个房间是从哪个 IP 开的 / 实际走了哪条
  let opGen = 0, opening = null; // close / 急停让 opGen 变化: 还在打开中的那次发现后自己把刚建的中继和映射收掉
  const sessions = new Map(); // id → { id, ws, e2e, sas, status, peer, minutes, expiresAt, calls, callSeq, code }

  function armIdle() {
    clearTimeout(idleTimer);
    if (relay && ![...sessions.values()].some((s) => s.status !== 'closed')) idleTimer = setTimeout(() => close('10 分钟没有会话'), IDLE_CLOSE_MS);
  }

  async function open({ method = 'local', public: pub = null } = {}) {
    if (relay) return status();
    if (opening) return opening;
    if (method === 'auto') return openAuto(pub);
    if (method === 'external' && !publicUrl()) throw new Error('external 方式要先配置 relayPublicUrl(你的公网入口, 如 wss://relay.example.com/bm-relay)');
    const host = bindHostFor(method);
    if (!host) throw new Error('没找到局域网 IP');
    const g = ++opGen;
    const CLOSED = () => new Error('打开过程中中继被关闭了(手动关闭或急停), 已收回');
    opening = (async () => {
      const r = await startRelay({ host, port: relayPort(), joinFrom: 'local', log, onEvent: (e) => record({ kind: 'event', tool: `relay_${e.type}`, controller: 'relay', result: e.from || e.code || null }) });
      r.method = method;
      let x = null;
      try {
        if (g !== opGen) throw CLOSED();
        if (method === 'upnp' || method === 'natpmp') x = await expose({ method, internalPort: r.port, leaseSec: 600, log });
        if (g !== opGen) throw CLOSED();
      } catch (e) { await x?.close(); await r.close(); throw e; }
      relay = r; exposure = x;
      record({ kind: 'event', tool: 'support_open', controller: 'cli', result: `${method} ${addressFor()}` });
      armIdle();
      return status();
    })().finally(() => { opening = null; });
    return opening;
  }

  // auto: 一次给出多个候选(局域网 / 路由器临时公网端口 / 你配置的公网入口), 打成一个连接码; 被支援方按顺序逐个试。
  // 配对成功后按对方实际走的路, 关掉没用上的监听和端口映射
  async function openAuto(pub) {
    const lan = lanIp(), ext = publicUrl();
    const hosts = [...(lan ? [lan] : []), ...(ext ? ['127.0.0.1'] : [])];
    if (!hosts.length) throw new Error('没找到局域网 IP, 也没配置 relayPublicUrl, 没有可给的地址');
    const g = ++opGen;
    roomFrom = new Map(); pathNote = null;
    opening = (async () => {
      const r = await startRelay({ hosts, port: relayPort(), joinFrom: 'local', log, onEvent: (e) => { onRelayEvent(e); record({ kind: 'event', tool: `relay_${e.type}`, controller: 'relay', result: e.from || e.code || null }); } });
      r.method = 'auto';
      const cands = [];
      if (lan) cands.push({ k: 'lan', u: `ws://${lan}:${r.port}/bm-relay` });
      let x = null, pubErr = null;
      try {
        if (g !== opGen) throw new Error('打开过程中中继被关闭了(手动关闭或急停), 已收回');
        // 公网映射失败不影响别的候选: 记下原因照常给出其余地址
        if (pub && lan) { try { x = await expose({ method: pub, internalPort: r.port, leaseSec: 600, log }); cands.push({ k: 'public', u: `ws://${x.publicHost}:${x.publicPort}/bm-relay` }); } catch (e) { pubErr = `${pub} 端口映射没成功(${e.message}), 公网候选没给出`; } }
        if (g !== opGen) throw new Error('打开过程中中继被关闭了(手动关闭或急停), 已收回');
      } catch (e) { await x?.close(); await r.close(); throw e; }
      if (ext) cands.push({ k: 'external', u: ext });
      relay = r; exposure = x; candidates = cands; pathNote = pubErr;
      record({ kind: 'event', tool: 'support_open', controller: 'cli', result: `auto ${cands.map((c) => c.k).join('+')}${pubErr ? ` · ${pubErr}` : ''}` });
      armIdle();
      return status();
    })().finally(() => { opening = null; });
    return opening;
  }
  // 房间从哪个 IP 开的 → 配对成功时就知道被支援方走的哪条路
  const privateIp = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|fe80:|f[cd])/i.test(ip);
  function onRelayEvent(e) {
    if (relay?.method !== 'auto' && !opening) return;
    if (e.type === 'room_opened') roomFrom.set(e.code, e.from);
    if (e.type !== 'paired' || !relay || relay.method !== 'auto') return;
    const ip = roomFrom.get(e.code) || '';
    const used = ip === '127.0.0.1' || ip === '::1' ? 'external' : privateIp(ip) || ip === relay.host ? 'lan' : 'public';
    pathNote = `被支援方走的是 ${used} 候选(${ip})`;
    prune(used).catch((err) => log('[support] 收掉没用上的候选失败:', err.message));
  }
  async function prune(used) {
    const closed = [];
    // 公网映射: 走的不是它就删掉; 本机入口(127.0.0.1, 给反向隧道用): 走的不是它就停掉; 局域网监听: 公网映射要转发到它, 只有走公网入口时才停
    if (used !== 'public' && exposure) { await exposure.close(); exposure = null; closed.push('公网端口映射'); }
    if (used !== 'external' && relay.hosts.includes('127.0.0.1') && (await relay.closeHost('127.0.0.1'))) closed.push('本机入口监听');
    if (used === 'external' && relay.host !== '127.0.0.1' && (await relay.closeHost(relay.host))) closed.push('局域网监听');
    if (closed.length) { pathNote += `; 已关闭没用上的: ${closed.join('、')}`; record({ kind: 'event', tool: 'support_prune', controller: 'relay', result: pathNote }); log('[support]', pathNote); }
  }

  function addressFor() {
    if (!relay) return null;
    if (relay.method === 'auto') return encodeCandidates(candidates);
    if (relay.method === 'external') return publicUrl();
    if (exposure) return `ws://${exposure.publicHost}:${exposure.publicPort}/bm-relay`;
    return `ws://${relay.host}:${relay.port}/bm-relay`;
  }

  async function close(why = '手动关闭') {
    opGen++;
    for (const s of sessions.values()) end(s, why);
    clearTimeout(idleTimer);
    if (exposure) { await exposure.close(); exposure = null; }
    if (relay) { await relay.close(); relay = null; record({ kind: 'event', tool: 'support_close', controller: 'cli', result: why }); log('[support] 中继已关闭:', why); }
    return status();
  }

  function end(s, why) {
    if (s.status === 'closed') return;
    s.status = 'closed'; s.endedWhy = why; s.closedAt = Date.now();
    clearTimeout(s.timer);
    try { s.ws?.close(); } catch {}
    // 密钥结束即销毁, 会话记录只留状态摘要(状态输出还要显示一小时)
    s.e2e?.destroy(); s.e2e = null; s.ws = null;
    for (const [, w] of s.calls) w(fail('SUPPORT_ENDED', `支援会话已结束: ${why}`));
    s.calls.clear();
    record({ kind: 'event', tool: 'support_ended', controller: `support:${s.id}`, result: why });
    log(`[support] 会话 ${s.id} 结束: ${why}`);
    // 真正建立过的会话结束后才收中继; 输错码之类的失败只重新计空闲时间, 让人重输
    if (s.paired && ![...sessions.values()].some((x) => x.status !== 'closed')) setTimeout(() => close('会话已全部结束'), 0);
    else armIdle();
  }

  // 输入对方读给你的 6 位码; 返回校验码(和对方屏幕上的对一下), 对方确认后会话才生效
  async function join(code, helperName = 'Browser Mesh 支援方') {
    if (!relay) throw new Error('中继没开: 先 support-open');
    const s = { id: ++seq, status: 'handshake', calls: new Map(), callSeq: 0, code: String(code), helperName };
    sessions.set(s.id, s);
    clearTimeout(idleTimer);
    const ws = new WebSocket(`ws://${relay.host}:${relay.port}/bm-relay`);
    s.ws = ws;
    const inbox = []; let waiter = null;
    // 拿到回应 / 会话结束就清掉计时器(不然会话结束后它还挂 30 秒)
    // 连接断开时正在等的那一步立刻以失败结束(比如输错配对码, 中继报错后断开), 不用干等 30 秒
    let waitTimer = null, waitFail = null;
    const next = (ms = 30000) => (inbox.length ? Promise.resolve(inbox.shift()) : new Promise((r, j) => {
      waiter = (m) => { clearTimeout(waitTimer); waitFail = null; r(m); };
      waitFail = (e) => { clearTimeout(waitTimer); waiter = waitFail = null; j(e); };
      waitTimer = setTimeout(() => waitFail?.(new Error('对方 30 秒没有响应')), ms);
    }));
    ws.onmessage = (e) => {
      // 中继来的数据也当不可信: 解析失败 / 不是对象就结束这个会话, 不能让异常冒出事件回调(会打死 daemon)
      let m; try { m = JSON.parse(e.data); } catch { return end(s, '中继发来的数据不合法'); }
      if (!m || typeof m !== 'object' || Array.isArray(m)) return end(s, '中继发来的数据不合法');
      if (m.t === 'error') { s.error = m.message; return end(s, `中继: ${m.message}`); }
      if (m.t === 'bye') return end(s, '对方断开');
      if (s.e2e && m.t === 'fwd') return onBox(s, m.d).catch((err) => end(s, `处理密文出错: ${err.message}`));
      const w = waiter; waiter = null; w ? w(m) : inbox.push(m);
    };
    ws.onclose = () => { waitFail?.(new Error(s.error || '连接断开')); end(s, s.error || '连接断开'); };
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('连不上本机中继')); });
    ws.send(JSON.stringify({ t: 'join', code: s.code }));
    try {
      const p = await next();
      if (p.t !== 'paired') throw new Error(s.error || '配对失败');
      s.paired = true;
      // 握手每次 await 之后都看会话是不是已经结束了; 结束后派生出的密钥立即销毁, 不装到会话上
      const alive = () => { if (s.status === 'closed') throw new Error('支援会话已结束'); };
      const kp = await keyPair();
      const c = await commitOf(kp.pub);
      alive(); ws.send(JSON.stringify({ t: 'fwd', d: { k: 'commit', c } }));
      const pub = await next();
      alive();
      if (pub.d?.k !== 'pub') throw new Error('对方握手消息不对');
      ws.send(JSON.stringify({ t: 'fwd', d: { k: 'reveal', pub: kp.pub } }));
      const e2e = await e2eSession({ role: 'helper', priv: kp.priv, pubH: kp.pub, pubS: pub.d.pub, code: s.code });
      if (s.status === 'closed') { e2e.destroy(); throw new Error('支援会话已结束'); }
      s.e2e = e2e; s.sas = e2e.sas;
      s.status = 'awaiting_confirm';
      await send(s, { k: 'hello', name: helperName, scopes: ['read', 'act'], maxMinutes: 30 });
      record({ kind: 'event', tool: 'support_paired', controller: `support:${s.id}`, result: `校验码 ${s.sas}` });
      return { id: s.id, sas: s.sas };
    } catch (e) { end(s, e.message); throw new Error(s.error || e.message); }
  }

  const send = async (s, obj) => {
    if (!s.e2e) throw new Error('支援会话已结束');
    const d = await s.e2e.seal(obj);
    if (!s.ws) throw new Error('支援会话已结束');
    s.ws.send(JSON.stringify({ t: 'fwd', d }));
  };

  async function onBox(s, d) {
    let m;
    try { m = await s.e2e.open(d); } catch (e) { return end(s, `${e.code}: ${e.message}`); }
    if (s.status === 'closed') return;
    if (m.k === 'accepted') {
      s.status = 'active'; s.minutes = m.minutes; s.expiresAt = Date.now() + m.minutes * 60000;
      s.timer = setTimeout(() => end(s, `到达时长上限 ${m.minutes} 分钟`), m.minutes * 60000);
      record({ kind: 'event', tool: 'support_accepted', controller: `support:${s.id}`, result: `${m.minutes} 分钟` });
    } else if (m.k === 'declined') end(s, '对方拒绝了支援');
    else if (m.k === 'result') { const w = s.calls.get(m.id); if (w) { s.calls.delete(m.id); w(m.r); } }
    else if (m.k === 'end') end(s, `对方结束了支援: ${m.why || ''}`);
  }

  function pick(spec) {
    const live = [...sessions.values()].filter((s) => s.status !== 'closed');
    if (spec === 'support') return live.length === 1 ? live[0] : null;
    return sessions.get(Number(String(spec).slice('support:'.length))) || null;
  }

  // 工具调用转给被支援方; 对方那边还会做 scope 检查和高危确认
  // halted(): 急停代次变了(等待期间急停过)就不发, 同 runTool 的二次检查
  async function call(spec, name, args, halted = () => false) {
    const s = pick(spec);
    if (!s) return fail('NO_NODE', spec === 'support' ? '没有进行中的支援会话(或有多个, 用 node=support:<id>)' : `没有支援会话 ${spec}`);
    if (s.status !== 'active') return fail('APPROVAL_PENDING', s.status === 'closed' ? `支援会话已结束: ${s.endedWhy}` : `对方还没确认(校验码 ${s.sas}), 请等对方在扩展里点「允许」`);
    if (halted()) return fail('STOPPED', '调用等待期间发生了急停, 没有发给被支援方');
    const { node, browser, ...rest } = args;
    const id = ++s.callSeq;
    const r = new Promise((resolve) => { s.calls.set(id, resolve); setTimeout(() => { if (s.calls.delete(id)) resolve(fail('TIMEOUT', '被支援方 120 秒没有返回(可能在等对方确认高危操作)')); }, 120000); });
    await send(s, { k: 'call', id, tool: name, args: rest });
    return { ...(await r), session: s.id };
  }

  function endSession(id, why = '支援方结束') {
    const s = sessions.get(Number(id));
    if (!s) return false;
    if (s.e2e && s.status !== 'closed') send(s, { k: 'end', why }).catch(() => {});
    setTimeout(() => end(s, why), 100);
    return true;
  }

  function status() {
    for (const [id, x] of sessions) if (x.status === 'closed' && Date.now() - x.closedAt > 3600000) sessions.delete(id);
    return {
      relay: relay ? { method: relay.method, bind: `${relay.host}:${relay.port}`, address: addressFor(), lease: exposure?.leaseSec || null, ...(relay.method === 'auto' ? { candidates, note: pathNote } : {}) } : null,
      sessions: [...sessions.values()].filter((s) => s.status !== 'closed' || Date.now() - (s.closedAt || 0) < 3600000).map((s) => ({ id: s.id, status: s.status, sas: s.sas, minutes: s.minutes, expiresAt: s.expiresAt && new Date(s.expiresAt).toISOString(), ended: s.endedWhy })),
    };
  }

  return { open, close, join, call, endSession, status, isSupportNode: (n) => n === 'support' || /^support:\d+$/.test(String(n)) };
}
