// 远程支援 · 被支援方(spec §8, 轻量模式: 只要这个扩展, 不需要 daemon)
// 流程: 填支援方给的中继地址 → 拿 6 位配对码读给对方 → 对方输入后自动握手 → 核对校验码、确认 scope 与时长 → 会话开始
// 会话期间: 只给 read + act; 高危动作(密码框、提交表单、支付页、执行脚本)逐次在本扩展的窗口里问你; 默认让位模式
// 任一方断开、到时长、你点「结束协助」或页面标签上的「停止」→ 会话结束, 全部断开
import { TOOL_SCOPES, ERR, parseTargets, candidateFailure } from './lib/protocol.mjs';
import { keyPair, checkCommit, session as e2eSession } from './lib/e2e.mjs';

const MINUTES = [10, 30, 60];
const ASK_TIMEOUT_MS = 60000;

export function createSupport({ tools, releaseAll, refreshOverlays }) {
  let st = idle();
  function idle() { return { status: 'idle', log: [], asks: [] }; }
  const view = () => ({
    status: st.status, relay: st.relay, code: st.code, sas: st.sas, name: st.name, scopes: st.scopes, maxMinutes: st.maxMinutes,
    minutes: MINUTES, expiresAt: st.expiresAt, error: st.error, log: st.log.slice(-30), asks: st.asks.map(({ id, tool, why }) => ({ id, tool, why })),
  });
  const note = (text) => { st.log.push({ at: Date.now(), text }); };

  // 连一个地址: 连上返回 ws; 连不上分「很快失败(被拒 / 不通)」和「一直没回应」, 给人看的原因不同
  const TRY_MS = 5000;
  function tryOpen(u) {
    return new Promise((resolve) => {
      const t0 = Date.now(), ws = new WebSocket(u);
      const timer = setTimeout(() => { ws.onclose = ws.onerror = null; try { ws.close(); } catch {} resolve({ how: 'timeout' }); }, TRY_MS);
      ws.onopen = () => { clearTimeout(timer); resolve({ ws }); };
      ws.onerror = ws.onclose = () => { clearTimeout(timer); ws.onclose = ws.onerror = null; resolve({ how: Date.now() - t0 < 1500 ? 'refused' : 'timeout' }); };
    });
  }

  // input: 支援方给的连接码(多个候选地址, 按顺序逐个试)或一个地址
  async function start(input) {
    if (st.status !== 'idle' && st.status !== 'ended') throw new Error('已经有一个支援会话');
    const targets = parseTargets(input);
    st = { ...idle(), status: 'connecting', relay: targets[0].u };
    const me = st, why = [];
    let ws = null;
    for (const t of targets) {
      me.relay = t.u;
      const r = await tryOpen(t.u);
      if (st !== me) { r.ws?.close(); return; } // 等的时候被取消了
      if (r.ws) { ws = r.ws; break; }
      why.push(candidateFailure(t.k, t.u, r.how)); note(why.at(-1));
    }
    if (!ws) { me.error = why.join('\n'); end(targets.length > 1 ? '支援方给的地址都连不上' : '连不上', me); return; }
    st.ws = ws;
    let kp = null;
    ws.send(JSON.stringify({ t: 'host' })); me.keep = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'ping' })); }, 20000);
    ws.onclose = () => end('连接断开', me);
    ws.onerror = () => { me.error = `和 ${new URL(me.relay).host} 的连接出错`; };
    // 每次 await 之后都确认还是这个会话: 期间结束了或换成新会话, 旧回调只碰自己的 me, 派生出的密钥立即销毁
    const alive = () => st === me;
    ws.onmessage = async (e) => {
      if (!alive()) return;
      const m = JSON.parse(e.data);
      try {
        if (m.t === 'code') { me.code = m.code; me.status = 'waiting'; note(`配对码 ${m.code}, 请读给支援方`); }
        else if (m.t === 'paired') { me.status = 'handshake'; note('支援方已输入配对码, 正在建立加密连接'); }
        else if (m.t === 'error') { me.error = m.message; }
        else if (m.t === 'bye') end('支援方断开', me);
        else if (m.t === 'fwd' && !me.e2e) {
          // 握手: 先收承诺 → 发我的公钥 → 收对方公钥并核对承诺
          if (m.d?.k === 'commit') {
            me.commit = m.d.c;
            const k = await keyPair();
            if (!alive()) return;
            kp = k; me.pubS = kp.pub; ws.send(JSON.stringify({ t: 'fwd', d: { k: 'pub', pub: kp.pub } }));
          } else if (m.d?.k === 'reveal') {
            await checkCommit(me.commit, m.d.pub);
            if (!alive()) return;
            const s = await e2eSession({ role: 'supported', priv: kp.priv, pubH: m.d.pub, pubS: me.pubS, code: me.code });
            if (!alive()) { s.destroy(); return; }
            me.e2e = s; me.sas = s.sas; kp = null; // 握手私钥用完就放掉
          } else throw new Error('握手消息不对');
        } else if (m.t === 'fwd') await onBox(m.d, me);
      } catch (err) { if (alive()) { me.error = err.message; end(err.message, me); } }
    };
  }

  // 绑定到具体会话对象: 等待期间会话结束或换了新会话, 旧调用的结果不能发到新会话上
  const send = async (obj, s = st) => { if (!s.e2e) throw new Error('会话已结束'); const d = await s.e2e.seal(obj); if (s.ws?.readyState === 1) s.ws.send(JSON.stringify({ t: 'fwd', d })); };

  async function onBox(d, me = st) {
    const m = await me.e2e.open(d); // 重放 / 篡改会抛错 → 会话终止; 解密是串行的, 同一密文只会通过一次
    if (st !== me) return;
    if (m.k === 'hello') {
      me.name = String(m.name || '支援方').slice(0, 40);
      me.scopes = (m.scopes || []).filter((x) => x === 'read' || x === 'act');
      me.maxMinutes = Math.min(Number(m.maxMinutes) || 30, 60);
      me.status = 'confirm';
      note(`${me.name} 申请 ${me.scopes.join(' + ')}, 最长 ${me.maxMinutes} 分钟`);
    } else if (m.k === 'call') {
      const r = await runCall(m.tool, m.args || {});
      if (st === me && me.status === 'active') await send({ k: 'result', id: m.id, r }, me);
    } else if (m.k === 'end') end(`支援方结束了协助${m.why ? `: ${m.why}` : ''}`, me);
  }

  async function runCall(tool, args) {
    const fail = (code, message) => ({ ok: false, error: { code, message } });
    if (st.status !== 'active') return fail(ERR.APPROVAL_PENDING, '被支援方还没允许');
    // 每次 await 之后都要确认还是同一个、仍在进行的会话(等确认期间会话可能已结束, 甚至换成了新会话)
    const me = st;
    const gone = () => st !== me || me.status !== 'active';
    const GONE = () => fail('SUPPORT_ENDED', '支援会话已结束, 这一步没有执行');
    const scope = TOOL_SCOPES[tool];
    if (!scope || tool.startsWith('_')) return fail(ERR.BAD_ARGS, `未知工具 ${tool}`);
    if (!me.scopes.includes(scope)) return fail(ERR.SCOPE_DENIED, `远程支援只允许 ${me.scopes.join(' + ')}, ${tool} 属于 ${scope}`);
    try {
      // evaluate 每次都问, 并把要执行的代码给被支援方看(过长截断并注明)
      const code = String(args.expression ?? '');
      const why = tool === 'evaluate'
        ? `在页面里执行脚本(可以读写页面上的任何内容):\n${code.slice(0, 600)}${code.length > 600 ? `\n…(共 ${code.length} 字符, 只显示前 600)` : ''}`
        : await tools._risk({ tool, args });
      if (gone()) return GONE();
      if (why) {
        const ok = await askUser(tool, why);
        if (gone()) return GONE();
        note(`${ok ? '允许' : '拒绝'}: ${why.split('\n')[0]}`);
        if (!ok) return fail(ERR.NOT_CONFIRMED, `被支援方没有允许这一步: ${why.split('\n')[0]}`);
      }
      const { download, ...result } = await tools[tool](args); // download_get 的本机路径不发给支援方
      note(`${tool}${result.text ? ` · ${String(result.text).split('\n')[0].slice(0, 60)}` : ''}`);
      return { ok: true, result };
    } catch (e) { note(`${tool} 失败: ${e.message}`); return fail(e.code || ERR.INTERNAL, String(e.message || e)); }
  }

  // 高危动作: 在本扩展的支援窗口里问(扩展页不允许被控制, 支援方点不到「允许」)
  function askUser(tool, why) {
    return new Promise((resolve) => {
      const a = { id: `q${Date.now()}`, tool, why, resolve };
      st.asks.push(a);
      openWindow();
      setTimeout(() => answer(a.id, false), ASK_TIMEOUT_MS);
    });
  }
  function answer(id, ok) {
    const i = st.asks.findIndex((x) => x.id === id);
    if (i < 0) return false;
    const [a] = st.asks.splice(i, 1);
    a.resolve(!!ok);
    return true;
  }

  async function accept(minutes) {
    if (st.status !== 'confirm') throw new Error('现在没有待确认的支援');
    const m = MINUTES.includes(Number(minutes)) && Number(minutes) <= st.maxMinutes ? Number(minutes) : Math.min(30, st.maxMinutes);
    st.status = 'active'; st.expiresAt = Date.now() + m * 60000;
    st.timer = setTimeout(() => end(`到达时长上限 ${m} 分钟`), m * 60000);
    await send({ k: 'accepted', minutes: m });
    note(`已允许, ${m} 分钟`);
    refreshOverlays();
  }

  async function decline() { if (st.e2e) await send({ k: 'declined' }).catch(() => {}); end('你拒绝了支援'); }

  function end(why, which = st) {
    if (which !== st || st.status === 'idle' || st.status === 'ended') return;
    const me = st;
    const wasActive = me.status === 'active';
    clearTimeout(me.timer); clearInterval(me.keep);
    for (const a of me.asks.splice(0)) a.resolve(false);
    // 告别消息和关连接绑定到这个会话自己的 ws / e2e, 发完就销毁密钥
    const { e2e, ws } = me;
    if (e2e && ws?.readyState === 1) e2e.seal({ k: 'end', why }).then((d) => { ws.send(JSON.stringify({ t: 'fwd', d })); ws.close(); }).catch(() => ws.close()).finally(() => e2e.destroy());
    else { try { ws?.close(); } catch {} e2e?.destroy(); }
    st = { ...me, status: 'ended', endedWhy: why, e2e: null, ws: null, commit: null, pubS: null };
    note(`会话结束: ${why}`);
    if (wasActive) releaseAll().then(refreshOverlays);
  }

  function openWindow() { chrome.windows.create({ url: chrome.runtime.getURL('support.html'), type: 'popup', width: 420, height: 620, focused: true }).catch(() => {}); }

  return {
    view, start, accept, decline, answer, openWindow,
    end: (why = '你结束了协助') => end(why),
    reset: () => { if (st.status === 'ended' || st.status === 'idle') st = idle(); },
    active: () => st.status === 'active',
    label: () => (st.status === 'active' ? `${st.name} 正在协助你` : null),
  };
}
