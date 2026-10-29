// 远程支援窗口(扩展页, 不允许被 agent 控制): 填地址 → 读配对码 → 核对校验码并确认 → 高危动作逐次确认 → 结束
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const send = (type, extra = {}) => chrome.runtime.sendMessage({ type, ...extra });
let last = '';

function html(s) {
  const err = s.error ? `<p class="err" style="white-space:pre-wrap">${esc(s.error)}</p>` : '';
  if (s.status === 'idle' || s.status === 'ended') return `${s.status === 'ended' ? `<p>上一次支援已结束${s.endedWhy ? `: ${esc(s.endedWhy)}` : ''}</p>` : ''}${err}
    <p>把对方(帮你的人)发给你的连接码或地址粘贴在下面:</p>
    <input id="relay" placeholder="连接码 bm1.… 或地址, 例如 203.0.113.5:51234" value="">
    <p class="row"><button class="primary" data-act="start">请求支援</button></p>
    <p class="mute">只有你点「允许」之后对方才能操作, 你可以随时结束。对方只能看页面、点击和输入; 输密码、提交表单、支付页上的操作都会先问你。</p>`;
  if (s.status === 'connecting') return `<p>正在连接 ${esc(s.relay)} …</p>${err}<button data-act="end">取消</button>`;
  if (s.status === 'waiting') return `<p>把这个配对码读给对方:</p><div class="big">${esc(s.code)}</div><p class="mute">5 分钟内有效, 只能用一次</p>${err}<button data-act="end">取消</button>`;
  if (s.status === 'handshake' && !s.sas) return `<p>对方已输入配对码, 正在建立加密连接…</p>${err}<button data-act="end">取消</button>`;
  if (s.status === 'handshake' || s.status === 'confirm') return `
    <div class="card"><p><b>先核对校验码</b>: 请对方念出他屏幕上的校验码, 必须和这里<b>完全一样</b>。不一样说明有人在中间截了连接, 请点「拒绝」。</p><div class="big">${esc(s.sas)}</div></div>
    ${s.status === 'confirm' ? `<div class="card"><p><b>${esc(s.name)}</b> 请求协助你</p>
      <p>能做的事: ${s.scopes.map((x) => (x === 'read' ? '看页面' : '点击和输入')).join('、')}<br><span class="mute">(对方自报的名字, 以校验码为准)</span></p>
      <p class="row">时长上限 <select id="min">${s.minutes.filter((m) => m <= s.maxMinutes).map((m) => `<option ${m === 30 ? 'selected' : ''}>${m}</option>`).join('')}</select> 分钟</p>
      <p class="row"><button class="primary" data-act="accept">校验码一致, 允许</button><button class="danger" data-act="decline">拒绝</button></p></div>` : '<p class="mute">等对方的请求…</p>'}${err}`;
  if (s.status === 'active') return `${s.asks.map((a) => `<div class="card ask"><p><b>${esc(s.name)}</b> 想要: <b style="white-space:pre-wrap;word-break:break-all">${esc(a.why)}</b></p><p class="row"><button class="primary" data-act="yes" data-id="${esc(a.id)}">允许这一次</button><button class="danger" data-act="no" data-id="${esc(a.id)}">不允许</button></p><p class="mute">60 秒不处理视为不允许</p></div>`).join('')}
    <div class="card"><p><b>${esc(s.name)}</b> 正在协助你 · 到 ${new Date(s.expiresAt).toLocaleTimeString()} 自动结束</p><p class="mute">你一动鼠标或键盘, 对方就会暂停; 在页面右下角点「交还」才继续。</p>
    <button class="danger" data-act="end">结束协助</button></div>`;
  return `<p>${esc(s.status)}</p>${err}`;
}

async function render() {
  const res = await send('support_state');
  const s = res?.r; if (!s) return;
  const key = JSON.stringify({ ...s, log: null });
  if (key !== last) { last = key; const keep = $('relay')?.value; $('body').innerHTML = html(s); if (keep && $('relay')) $('relay').value = keep; }
  $('log').innerHTML = s.log.slice().reverse().map((l) => `<li>${new Date(l.at).toLocaleTimeString()} ${esc(l.text)}</li>`).join('') || '<li class="mute">无</li>';
}

document.addEventListener('click', async (e) => {
  const act = e.target.dataset?.act; if (!act) return;
  e.target.disabled = true;
  let r;
  if (act === 'start') { await send('support_reset'); r = await send('support_start', { relay: $('relay').value.trim() }); }
  else if (act === 'accept') r = await send('support_accept', { minutes: Number($('min').value) });
  else if (act === 'decline') r = await send('support_decline');
  else if (act === 'end') r = await send('support_end');
  else if (act === 'yes' || act === 'no') r = await send('support_answer', { id: e.target.dataset.id, ok: act === 'yes' });
  if (r && !r.ok) alert(r.error);
  last = ''; render();
});
render();
setInterval(render, 500);
