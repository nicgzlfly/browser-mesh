// 扩展弹出页: 状态 + 受控 tab + 急停按钮(M3 起也放授权审批)
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function render() {
  const s = await chrome.runtime.sendMessage({ type: 'popup_state' });
  const pill = $('pill');
  if (!s.connected) { pill.textContent = '未连接'; pill.className = 'pill'; }
  else if (s.stopped) { pill.textContent = '已急停'; pill.className = 'pill stop'; }
  else if (s.tabs.length) { pill.textContent = '控制中'; pill.className = 'pill ai'; }
  else { pill.textContent = '已连接'; pill.className = 'pill on'; }
  const why = { missing: '本机没装 Browser Mesh', broken: '本机程序启动失败', waiting: 'daemon 没在运行' }[s.link?.state];
  $('status').textContent = s.connected ? (s.stopped ? `急停中: ${s.stoppedBy || ''}` : 'daemon 已连接') : `daemon 未连接${why ? `: ${why}` : ''}(没有 agent 能控制这个浏览器)`;
  $('onboard').hidden = s.connected;
  $('tabs').innerHTML = s.tabs.length
    ? s.tabs.map((t) => `<li><span class="tag ${t.paused ? 'paused' : ''}">${t.paused ? '已暂停' : '受控'}</span>${esc(t.title)}<div class="mute">${esc(t.url)}</div></li>`).join('')
    : '<li class="mute">无</li>';
  const reqs = s.requests || [];
  $('reqbox').hidden = !reqs.length;
  $('req').innerHTML = reqs.map((r) => `<li data-id="${esc(r.id)}"><div><b>${esc(r.controller)}</b> 申请 <b>${esc(r.scopes.join(', '))}</b> · ${esc(r.validity)}</div>${r.reason ? `<div class="mute">${esc(r.reason)}</div>` : ''}<div class="acts"><button data-act="approve">批准</button><button data-act="deny">拒绝</button></div></li>`).join('');
  $('estop').disabled = !s.connected && !s.tabs.length;
  $('guardbox').hidden = !s.connected;
  for (const r of document.querySelectorAll('input[name=guard]')) r.checked = r.value === s.guardMode;
}

$('estop').addEventListener('click', async () => {
  $('estop').disabled = true;
  await chrome.runtime.sendMessage({ type: 'popup_estop' });
  render();
});
$('req').addEventListener('click', async (e) => {
  const act = e.target.dataset?.act; const li = e.target.closest('li');
  if (!act || !li) return;
  await chrome.runtime.sendMessage({ type: 'popup_decide', id: li.dataset.id, approve: act === 'approve' });
  render();
});
document.addEventListener('change', async (e) => {
  if (e.target.name === 'guard') { await chrome.runtime.sendMessage({ type: 'popup_guard', mode: e.target.value }); render(); }
});
$('support').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'support_open' }));
$('onboard').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'onboarding_open' }));
render();
setInterval(render, 1500);
