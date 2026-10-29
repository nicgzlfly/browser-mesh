// 视觉层 + 防干扰(静态内容脚本, 每次导航后自动重新注入, 向 SW 问自己是否在被控)
// 黄框 / 虚拟光标 / 状态标签都在 closed Shadow DOM 里, 不受页面样式影响
// 防干扰(spec §9.2): 让位 = 用户一按 agent 就暂停; 锁定 = 遮罩 + 拦截用户的点击和按键, agent 派发的那一瞬间放行
// 锁定模式防的是人误触, 不是对恶意页面的安全边界(页面能动自己的 DOM); 遮罩被移除会重挂, 锁定时还会暂停 agent
// 所有 frame 都注入: 子 frame 里只做拦截 / 让位检测(iframe 里的事件不会冒泡到顶层), 画面和消息回复只由顶层负责
(() => {
  if (window.__bmOverlay) return;
  window.__bmOverlay = true;
  const TOP = window.top === window;

  let host = null, ui = null, state = { controlled: false, paused: false, guard: 'yield' };
  let expect = null; // 派发窗口: {kind, x, y, until} —— 窗口内且吻合的 trusted 事件是 agent 自己派发的
  let cursorPos = null;
  let confirmUntil = 0;
  let maskTimer = 0;

  const CSS = `
    :host { all: initial; --c: #f5c400; }
    .frame { position: fixed; inset: 0; pointer-events: none; z-index: 2147483646;
      box-shadow: inset 0 0 0 3px var(--c), inset 0 0 22px color-mix(in srgb, var(--c) 55%, transparent); }
    .frame.paused { box-shadow: inset 0 0 0 3px #f08c00, inset 0 0 22px rgba(240,140,0,.45); }
    .mask { position: fixed; inset: 0; z-index: 2147483645; display: none; cursor: not-allowed; background: transparent; }
    .label { position: fixed; bottom: 12px; right: 12px; z-index: 2147483647; pointer-events: auto;
      display: flex; align-items: center; gap: 8px; padding: 6px 8px 6px 12px; border-radius: 8px;
      background: #1c1c1c; color: #fff; font: 600 12px/1.2 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
      box-shadow: 0 2px 10px rgba(0,0,0,.35); user-select: none; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--c); }
    .paused .dot { background: #f08c00; }
    button { all: unset; cursor: pointer; padding: 3px 9px; border-radius: 5px; background: var(--c); color: #1c1c1c; font-weight: 700; }
    button.take { background: #3a3a3a; color: #fff; display: none; }
    .paused button { background: #f08c00; }
    .cursor { position: fixed; left: 0; top: 0; width: 22px; height: 22px; z-index: 2147483647; pointer-events: none;
      transition: transform 200ms cubic-bezier(.3,.7,.4,1); filter: drop-shadow(0 1px 2px rgba(0,0,0,.5)); }
    .cursor path { fill: var(--c); }
    .ripple { position: fixed; width: 10px; height: 10px; margin: -5px 0 0 -5px; border-radius: 50%; pointer-events: none;
      z-index: 2147483647; border: 2px solid var(--c); animation: rip 420ms ease-out forwards; }
    @keyframes rip { to { transform: scale(4.2); opacity: 0; } }
  `;
  const ARROW = '<svg viewBox="0 0 22 22" width="22" height="22"><path d="M3 2 L3 18 L7.5 13.8 L10.6 20.5 L13.4 19.2 L10.4 12.6 L16.5 12.4 Z" stroke="#1c1c1c" stroke-width="1.4" stroke-linejoin="round"/></svg>';

  // 遮罩被页面移除或改了样式: 重挂 / 改回; 锁定模式下顺带暂停 agent(页面在跟遮罩作对)
  let guard = null;
  function watch() {
    guard?.disconnect();
    guard = new MutationObserver(() => {
      if (!host) return;
      if (!host.isConnected) {
        (document.documentElement || document).appendChild(host);
        if (locking()) chrome.runtime.sendMessage({ type: 'takeover', reason: 'overlay_removed' }).catch(() => {});
      }
      const want = state.hidden ? 'none' : 'block';
      if (host.style.getPropertyValue('display') !== want || host.style.getPropertyPriority('display') !== 'important') host.style.setProperty('display', want, 'important');
    });
    guard.observe(document, { childList: true, subtree: true });
    guard.observe(host, { attributes: true });
  }

  function mount() {
    if (host) return;
    if (!TOP) return;
    const root = document.documentElement;
    if (!root) { document.addEventListener('readystatechange', mount, { once: true }); return; }
    host = document.createElement('browser-mesh-overlay');
    host.setAttribute('aria-hidden', 'true'); // 不进 a11y 树: 否则 snapshot 会把「停止」按钮当成页面元素交给 agent
    const sr = host.attachShadow({ mode: 'closed' });
    sr.innerHTML = `<style>${CSS}</style><div class="frame"></div><div class="mask"></div>
      <div class="label"><span class="dot"></span><span class="txt"></span><button class="take">接管</button><button class="stop"></button></div>
      <div class="cursor" style="display:none">${ARROW}</div>`;
    ui = { sr, frame: sr.querySelector('.frame'), mask: sr.querySelector('.mask'), label: sr.querySelector('.label'), txt: sr.querySelector('.txt'),
      take: sr.querySelector('.take'), btn: sr.querySelector('.stop'), cursor: sr.querySelector('.cursor') };
    // 锁定模式下用户随时能拿回页面: 「接管」= 暂停 agent, 之后点「交还」恢复
    ui.take.addEventListener('click', (e) => { e.stopPropagation(); chrome.runtime.sendMessage({ type: 'takeover', reason: 'manual' }); });
    ui.btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (state.paused) return chrome.runtime.sendMessage({ type: 'resume' });
      // 「停止」= 急停全部, 两步确认: 远程会话里单击太容易误点
      if (!confirmUntil || performance.now() > confirmUntil) {
        confirmUntil = performance.now() + 3000; render();
        setTimeout(() => { confirmUntil = 0; render(); }, 3000);
        return;
      }
      confirmUntil = 0;
      chrome.runtime.sendMessage({ type: 'stop' });
    });
    root.appendChild(host);
    watch();
    render();
  }
  function unmount() { guard?.disconnect(); guard = null; host?.remove(); host = null; ui = null; cursorPos = null; }

  const locking = () => state.controlled && !state.paused && state.guard === 'lock';
  const inWindow = () => expect && performance.now() <= expect.until;

  function render() {
    if (!state.controlled) return unmount();
    mount(); if (!ui) return;
    host.style.setProperty('--c', state.color || '#f5c400');
    ui.frame.classList.toggle('paused', state.paused);
    ui.label.classList.toggle('paused', state.paused);
    ui.txt.textContent = state.paused ? '已暂停 · 你在操作' : `${state.label || 'Agent'} 控制中${state.guard === 'lock' ? ' · 页面已锁定' : ''}`;
    const confirming = !state.paused && confirmUntil && performance.now() < confirmUntil;
    ui.btn.textContent = state.paused ? '交还' : confirming ? '再点一次 = 急停全部' : '停止';
    ui.btn.style.background = confirming ? '#c92a2a' : '';
    ui.btn.style.color = confirming ? '#fff' : '';
    ui.take.style.display = locking() ? 'inline-block' : 'none';
    ui.mask.style.display = locking() ? 'block' : 'none';
    ui.mask.style.pointerEvents = inWindow() && expect.kind !== 'key' ? 'none' : 'auto';
    host.style.setProperty('display', state.hidden ? 'none' : 'block', 'important'); // 盖过页面样式表里的 !important
  }

  function moveCursor(x, y, click) {
    return new Promise((res) => {
      if (!ui) return res();
      const c = ui.cursor;
      const first = !cursorPos;
      c.style.display = '';
      if (first) { c.style.transition = 'none'; c.style.transform = `translate(${x - 60}px, ${y - 40}px)`; c.offsetWidth; c.style.transition = ''; }
      requestAnimationFrame(() => { c.style.transform = `translate(${x - 3}px, ${y - 2}px)`; });
      cursorPos = { x, y };
      setTimeout(() => {
        if (click && ui) { const r = document.createElement('div'); r.className = 'ripple'; r.style.left = x + 'px'; r.style.top = y + 'px'; ui.sr.appendChild(r); setTimeout(() => r.remove(), 450); }
        res();
      }, 220);
    });
  }

  function isAgentEvent(e) {
    if (!inWindow()) return false;
    if (e.type.startsWith('key')) return expect.kind === 'key';
    if (e.type === 'beforeinput') return true; // agent 的 insertText / 按键 / 点复选框都会产生
    if (expect.kind !== 'mouse' && !(expect.kind === 'wheel' && e.type === 'wheel')) return false;
    if (!TOP) return true; // 子 frame 的坐标系和顶层不同, 只按派发窗口和种类认
    return Math.abs(e.clientX - expect.x) <= 4 && Math.abs(e.clientY - expect.y) <= 4;
  }
  // shadow 是 closed 的, window 上的监听器从 composedPath 里看不到 shadow 内部节点(只看到 host), 所以按标签的位置判断
  const fromLabel = (e) => {
    if (!ui || e.target !== host || e.clientX == null) return false;
    const r = ui.label.getBoundingClientRect();
    return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  };

  // 让位: 只认「按下 / 滚轮 / 按键 / 触摸」, 不听 mousemove(会误报)
  function onUserInput(e) {
    if (!state.controlled || state.paused || !e.isTrusted || state.guard === 'lock') return;
    // 浏览器自动填充已保存的账号时会模拟一个键值为空的 keydown(实测), 不是人在打字
    if (e.type === 'keydown' && !e.key) return;
    if (host && e.composedPath().includes(host)) return; // 点的是我们自己的标签
    if (isAgentEvent(e)) return;
    state.paused = true; render();
    chrome.runtime.sendMessage({ type: 'takeover', reason: e.type });
  }
  for (const t of ['pointerdown', 'keydown', 'wheel', 'touchstart']) addEventListener(t, onUserInput, { capture: true, passive: true });

  // 锁定: 在 window 捕获阶段最先拦下(内容脚本 document_start 注册, 早于页面所有监听), 页面一个事件都收不到。
  // 遮罩负责挡住悬停 / 选中文字 / 光标样式, 真正的保证是这里; 自己的标签按钮照常可点
  const LOCKED = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'wheel',
    'touchstart', 'touchend', 'touchmove', 'keydown', 'keyup', 'keypress', 'beforeinput', 'paste', 'drop', 'dragstart'];
  function onLocked(e) {
    if (!locking() || !e.isTrusted || fromLabel(e) || isAgentEvent(e)) return;
    e.stopImmediatePropagation();
    if (e.cancelable) e.preventDefault();
  }
  for (const t of LOCKED) addEventListener(t, onLocked, { capture: true, passive: false });

  // 后台 tab 里在后台加载的页面收不到 CDP 派发的鼠标事件(浏览器不送), 工具却会以为点到了:
  // 记下最近一次可信的 mousedown, 扩展派发后来问(每个 frame 都记, 点在 iframe 里也算)
  let lastDown = 0;
  // 浏览器往密码框里自动填充(键值为空的可信 keydown): 告诉扩展, 这个页面之后不许执行脚本(内容脚本在隔离环境, 页面伪造不了 isTrusted)
  addEventListener('keydown', (e) => { if (e.isTrusted && !e.key && e.target instanceof HTMLInputElement && e.target.type === 'password') chrome.runtime.sendMessage({ type: 'autofilled' }).catch(() => {}); }, true);
  addEventListener('mousedown', (e) => { if (e.isTrusted) lastDown = Date.now(); }, true);

  chrome.runtime.onMessage.addListener((m, _s, reply) => {
    // 看到了的 frame 立刻答 true; 顶层没看到就稍等再答 false(给 iframe 先答的机会)
    if (m.type === 'saw') {
      if (lastDown >= m.since) { reply(true); return; }
      if (!TOP) return;
      setTimeout(() => reply(false), 80);
      return true;
    }
    if (!TOP) { // 子 frame 只跟着更新状态, 不回复(回复由顶层给), 不画东西
      if (m.type === 'state') state = { ...state, ...m.state };
      else if (m.type === 'expect') expect = { ...m, until: performance.now() + (m.ms || 600) };
      return;
    }
    if (m.type === 'state') { state = { ...state, ...m.state }; render(); reply(true); }
    else if (m.type === 'expect') {
      expect = { ...m, until: performance.now() + (m.ms || 600) }; render(); // 锁定时派发窗口内遮罩让开, CDP 鼠标事件才能命中页面
      clearTimeout(maskTimer); maskTimer = setTimeout(render, (m.ms || 600) + 20);
      reply(true); // 不等 rAF: 后台 tab 不跑 rAF; 命中测试前浏览器会自己重算样式
    }
    else if (m.type === 'cursor') { moveCursor(m.x, m.y, m.click).then(() => reply(true)); return true; }
    else if (m.type === 'hide') { state.hidden = m.hidden; render(); requestAnimationFrame(() => requestAnimationFrame(() => reply(true))); return true; }
  });
  chrome.runtime.sendMessage({ type: 'overlay_hello' }).then((s) => { if (s) { state = { ...state, ...s }; render(); } }).catch(() => {});
})();
