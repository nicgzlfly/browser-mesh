// MCP 工具在扩展侧的实现; 返回 {text} / {text, image:{data,mime}}
import { ERR } from './lib/protocol.mjs';
import { tabs, ctx, tabState, ToolError, cdp, ensureAttached, toOverlay, isolateIfScripted } from './sw.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, fallback) => Promise.race([p, sleep(ms).then(() => fallback)]);

async function resolveTab(tabId) {
  if (tabId != null) {
    try { await chrome.tabs.get(tabId); } catch { throw new ToolError(ERR.NO_TAB, `tab ${tabId} 不存在`); }
    ctx.currentTab = tabId; return tabId;
  }
  if (ctx.currentTab != null) { try { await chrome.tabs.get(ctx.currentTab); return ctx.currentTab; } catch { ctx.currentTab = null; } }
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!t) throw new ToolError(ERR.NO_TAB, '没有可用的 tab, 先 tab_new');
  ctx.currentTab = t.id; return t.id;
}

// 读: attach + 对话框检查(对话框弹着时页面 JS 被阻塞, 任何 CDP 调用都会挂住); 写: 还要检查让位
async function readTab(args) {
  const id = await resolveTab(args.tabId);
  const t = await ensureAttached(id);
  if (t.dialog) throw new ToolError(ERR.DIALOG_OPEN, `页面有未处理的 ${t.dialog.type} 对话框: "${t.dialog.message}", 先 handle_dialog`);
  return [id, t];
}
async function actTab(args) {
  const [id, t] = await readTab(args);
  if (t.paused) throw new ToolError(ERR.USER_TAKEOVER, '用户接管了这个 tab(agent 已暂停), 等用户在页面右下角点「交还」后再试');
  return [id, t];
}

// 页面(含同源 iframe、开放的 shadow root)里有没有密码框; 查不了的(跨源 iframe)主世界脚本本来也碰不到
const HAS_PW_FIELD = `(() => {
  const has = (root) => { if (root.querySelector('input[type=password]')) return true; for (const el of root.querySelectorAll('*')) if (el.shadowRoot && has(el.shadowRoot)) return true; return false; };
  const docs = [document]; for (let i = 0; i < docs.length; i++) for (const f of docs[i].querySelectorAll('iframe, frame')) { try { if (f.contentDocument) docs.push(f.contentDocument); } catch {} }
  return docs.some(has);
})()`;
const pwRefusal = () => new ToolError(ERR.PASSWORD_PROTECTED, '这个页面上有浏览器自动填充的密码, 离开这个页面之前不能执行脚本(agent 能用已存的账号登录, 但看不到密码)');
async function pwFilled(id, t) {
  if (t.pwAutofilled) return true;
  if (!(await cdp(id, 'Runtime.evaluate', { expression: '!!document.querySelector("input[type=password]:autofill")', returnByValue: true })).result?.value) return false;
  t.pwAutofilled = true;
  isolateIfScripted(id, t);
  return true;
}

async function pageInfo(tabId) {
  const tab = await chrome.tabs.get(tabId);
  return `tab ${tabId} · ${tab.title || ''}\n${tab.url}`;
}

function waitLoad(t, ms = 15000) {
  return withTimeout(new Promise((r) => t.loadWaiters.push(() => r(true))), ms, false);
}
// 点击 / 回车可能触发导航: 动作后稍等, 主 frame 开始加载了就等 load 完, 返回的才是新页面
async function settle(t) {
  await sleep(300);
  if (t.loading && !t.dialog) await waitLoad(t, 10000);
}
// 页面要 HTTP 认证时请求挂着, load 等不来: 跟它赛跑
const authAsked = (t) => (t.auth ? Promise.resolve(true) : new Promise((r) => t.authWaiters.push(() => r(true))));
function authNote(t) { return t.auth ? `\n⚠ 页面要求 HTTP 认证(${t.auth.scheme}, realm "${t.auth.realm}", ${t.auth.url}) —— 用 handle_auth 给用户名密码或取消` : ''; }
function dialogNote(t) { return t.dialog ? `\n⚠ 弹出了 ${t.dialog.type} 对话框: "${t.dialog.message}" —— 用 handle_dialog 处理` : ''; }

// 派发输入时: 弹出对话框会让 CDP 命令一直挂着, 所以和「对话框出现」赛跑
async function input(tabId, t, method, params) {
  const dlg = new Promise((r) => t.dialogWaiters.push(r));
  await Promise.race([cdp(tabId, method, params), dlg]);
}

// ---------- 元素定位 ----------
async function refNode(t, ref) {
  const r = t.refs.get(ref);
  if (!r) throw new ToolError(ERR.BAD_REF, `ref ${ref} 不存在或已过期(页面导航后 ref 失效), 重新 snapshot`);
  return r;
}
async function centerOf(tabId, backendNodeId) {
  try { await cdp(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }); } catch {}
  let quads;
  try { ({ quads } = await cdp(tabId, 'DOM.getContentQuads', { backendNodeId })); }
  catch (e) { throw new ToolError(ERR.BAD_REF, `元素已不在页面上: ${e.message}`); }
  if (!quads?.length) throw new ToolError(ERR.BAD_REF, '元素不可见(没有布局盒)');
  const q = quads[0];
  return { x: Math.round((q[0] + q[2] + q[4] + q[6]) / 4), y: Math.round((q[1] + q[3] + q[5] + q[7]) / 4) };
}
async function point(tabId, t, args) {
  if (args.ref) { const r = await refNode(t, args.ref); return { ...(await centerOf(tabId, r.backendNodeId)), desc: `${r.role} "${r.name}"` }; }
  if (args.x != null && args.y != null) return { x: args.x, y: args.y, desc: `(${args.x},${args.y})` };
  throw new ToolError(ERR.BAD_ARGS, '需要 ref, 或者 x + y');
}
async function callOn(tabId, backendNodeId, fn, args = []) {
  const { object } = await cdp(tabId, 'DOM.resolveNode', { backendNodeId });
  const r = await cdp(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new ToolError(ERR.INTERNAL, r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

// ---------- a11y 快照 ----------
const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'switch', 'slider', 'spinbutton', 'listbox', 'treeitem', 'textField', 'TextField']);
const SKIP = new Set(['none', 'generic', 'InlineTextBox', 'LineBreak', 'presentation', 'RootWebArea', 'paragraph', 'Section', 'group', 'div', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell']);
const PROPS = ['checked', 'expanded', 'selected', 'disabled', 'focused', 'pressed', 'level', 'required'];

async function buildSnapshot(tabId, t, { interactiveOnly = false } = {}) {
  const { nodes } = await cdp(tabId, 'Accessibility.getFullAXTree', {});
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const fallback = await fallbackNames(tabId, nodes);
  const root = nodes.find((n) => !n.parentId) || nodes[0];
  t.refs.clear(); t.nextRef = 1;
  const lines = [];
  const walk = (n, depth, parentName) => {
    if (!n) return;
    const role = n.role?.value || '';
    let name = (n.name?.value || '').replace(/\s+/g, ' ').trim();
    const fb = !name && fallback.get(n.backendDOMNodeId);
    if (fb) name = fb.name;
    let emitted = false;
    if (!n.ignored) {
      if (role === 'StaticText') {
        if (!interactiveOnly && name && !(parentName && parentName.includes(name))) lines.push({ depth, text: `text: ${name.slice(0, 300)}` });
      } else if (INTERACTIVE.has(role) || (role === 'heading') || (!SKIP.has(role) && name && !interactiveOnly)) {
        let ref = null;
        if (INTERACTIVE.has(role) && n.backendDOMNodeId) {
          ref = `e${t.nextRef++}`;
          t.refs.set(ref, { backendNodeId: n.backendDOMNodeId, role, name: name.slice(0, 80) });
        }
        const props = (n.properties || []).filter((p) => PROPS.includes(p.name) && p.value?.value !== false && p.value?.value != null)
          .map((p) => (p.value.value === true ? p.name : `${p.name}=${p.value.value}`));
        const value = n.value?.value != null && n.value.value !== '' ? ` value="${String(n.value.value).slice(0, 200)}"` : '';
        if (!interactiveOnly || ref || role === 'heading')
          lines.push({ depth, ref, text: `${role}${name ? ` "${name.slice(0, 200)}"` : INTERACTIVE.has(role) ? ' (无名称)' : ''}${fb ? ` (名称取自 ${fb.from})` : ''}${props.length ? ` [${props.join(', ')}]` : ''}${ref ? ` [ref=${ref}]` : ''}${value}` });
        emitted = true;
      }
    }
    for (const c of n.childIds || []) walk(byId.get(c), emitted ? depth + 1 : depth, emitted && name ? name : parentName);
  };
  walk(root, 0, '');
  return lines;
}
// a11y 名称为空的交互元素(如 DDG 的搜索框/图标按钮)按 aria-label → label → placeholder → value → name → title → type 兜底
const FALLBACK_FN = `function(){
  const t = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const l = this.labels && this.labels[0];
  const tries = [['aria-label', this.getAttribute('aria-label')], ['label', l && l.innerText], ['placeholder', this.getAttribute('placeholder')],
    ['value', this.type === 'password' ? '' : this.value], ['name', this.getAttribute('name')], ['title', this.getAttribute('title')],
    ['type', /^(submit|search|reset)$/.test(this.type) ? this.type : '']];
  for (const [from, v] of tries) if (t(v)) return { from, name: t(v).slice(0, 80) };
  return null;
}`;
async function fallbackNames(tabId, nodes) {
  const out = new Map();
  const todo = nodes.filter((n) => !n.ignored && n.backendDOMNodeId && INTERACTIVE.has(n.role?.value) && !(n.name?.value || '').trim()).slice(0, 100);
  await Promise.all(todo.map(async (n) => {
    try {
      const { object } = await cdp(tabId, 'DOM.resolveNode', { backendNodeId: n.backendDOMNodeId });
      const r = await cdp(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: FALLBACK_FN, returnByValue: true });
      if (r.result.value) out.set(n.backendDOMNodeId, r.result.value);
    } catch {}
  }));
  return out;
}
const fmt = (lines) => lines.map((l) => `${'  '.repeat(Math.min(l.depth, 20))}- ${l.text}`).join('\n');

// ---------- 按键 ----------
const KEYS = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab'], Escape: [27, 'Escape'], Backspace: [8, 'Backspace'], Delete: [46, 'Delete'],
  ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'], ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
  Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'], Space: [32, 'Space', ' '], ' ': [32, 'Space', ' '],
};
for (let i = 1; i <= 12; i++) KEYS[`F${i}`] = [111 + i, `F${i}`];
const MODS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Command: 4, Shift: 8 };
const MAC_CMDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' };

function parseKey(combo) {
  const parts = combo.split('+'); let key = parts.pop(); if (key === '' && combo.endsWith('+')) key = '+';
  let modifiers = 0; for (const p of parts) { if (!MODS[p]) throw new ToolError(ERR.BAD_ARGS, `未知修饰键 ${p}`); modifiers |= MODS[p]; }
  let keyCode, code, text, k = key;
  if (KEYS[key]) [keyCode, code, text] = KEYS[key];
  else if (key.length === 1) {
    const up = key.toUpperCase();
    keyCode = up.charCodeAt(0); code = /[A-Z]/.test(up) ? `Key${up}` : /[0-9]/.test(key) ? `Digit${key}` : undefined;
    text = modifiers & 8 ? up : key; k = text;
  } else throw new ToolError(ERR.BAD_ARGS, `未知按键 ${key}`);
  if (modifiers & 6) text = undefined; // Ctrl/Meta 组合不产生字符
  const commands = (modifiers & 4) && MAC_CMDS[key.toLowerCase()] ? [MAC_CMDS[key.toLowerCase()]] : undefined;
  return { key: k, code, keyCode, text, modifiers, commands };
}

// ---------- 工具 ----------
export function createTools() {
  return {
    async tabs_list() {
      const all = await chrome.tabs.query({});
      const rows = all.map((x) => {
        const s = tabs.get(x.id);
        return `${x.id === ctx.currentTab ? '*' : ' '} tab ${x.id}${x.active ? ' [active]' : ''}${s?.attached ? ' [controlled]' : ''}${s?.paused ? ' [paused]' : ''} · ${x.title || ''} · ${x.url}`;
      });
      return { text: `${rows.length} 个 tab(* = 当前目标):\n${rows.join('\n')}` };
    },

    async tab_new({ url, new_window }) {
      // new_window: 开独立窗口(每个窗口都有自己的前台 tab; 同一窗口里没被选中的 tab 浏览器不送模拟输入)
      const tab = new_window ? (await chrome.windows.create({ url: 'about:blank', focused: true })).tabs[0] : await chrome.tabs.create({ url: 'about:blank', active: true });
      ctx.currentTab = tab.id;
      if (!url) return { text: await pageInfo(tab.id), tabId: tab.id }; // tabId: daemon 按它记新 tab 的归属, 不靠全局当前 tab
      const t = tabState(tab.id); t.busy++; // 新 tab 的加载是这次调用自己的, 不当事件推
      try { const r = await this.navigate({ tabId: tab.id, url }); return { ...r, text: `${new_window ? '(新窗口) ' : ''}${r.text}`, tabId: tab.id }; } finally { t.busy--; }
    },

    async tab_close({ tabId }) {
      const id = await resolveTab(tabId);
      await chrome.tabs.remove(id);
      return { text: `已关闭 tab ${id}` };
    },

    async tab_select({ tabId }) {
      const id = await resolveTab(tabId);
      const tab = await chrome.tabs.update(id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return { text: `当前目标 → ${await pageInfo(id)}` };
    },

    async navigate(args) {
      if (!args.url) throw new ToolError(ERR.BAD_ARGS, '需要 url');
      if (/^(chrome|chrome-extension|devtools|edge|about|view-source):/i.test(args.url) && !/^about:blank/i.test(args.url))
        throw new ToolError(ERR.CANNOT_ATTACH, `${args.url.split('/')[0]} 内部页在日常 profile 模式下不能被调试控制(chrome.debugger 不允许 attach), 专用 profile 模式(M2)才支持`);
      const [id, t] = await actTab(args);
      const loaded = waitLoad(t);
      // 页面要 HTTP 认证时请求挂起, 连 Page.navigate 本身都不返回: 和「要认证」赛跑
      const r = await Promise.race([cdp(id, 'Page.navigate', { url: args.url, transitionType: 'link' }), authAsked(t).then(() => ({ auth: true }))]); // 不能是 typed: 地址栏导航是「用户接管」的信号
      if (r.errorText) throw new ToolError(ERR.INTERNAL, `导航失败: ${r.errorText}`);
      const ok = r.auth || (r.loaderId ? await Promise.race([loaded, authAsked(t)]) : true); // 没有 loaderId = 同文档跳转(锚点), 不会有 load 事件
      return { text: `${await pageInfo(id)}${ok ? '' : '\n(15s 内 load 未完成, 页面可能还在加载)'}${dialogNote(t)}${authNote(t)}` };
    },

    async go_back(args) { return history(args, -1); },
    async go_forward(args) { return history(args, +1); },

    async reload(args) {
      const [id, t] = await actTab(args);
      const loaded = waitLoad(t);
      await cdp(id, 'Page.reload', { ignoreCache: !!args.ignore_cache });
      const ok = await loaded;
      return { text: `${await pageInfo(id)}${ok ? '' : '\n(15s 内 load 未完成)'}` };
    },

    async snapshot(args) {
      const [id, t] = await readTab(args);
      const lines = await buildSnapshot(id, t, { interactiveOnly: !!args.interactive_only });
      const max = args.max_chars || 30000;
      let body = fmt(lines);
      if (body.length > max) body = `${body.slice(0, max)}\n…(截断: 共 ${lines.length} 行 ${body.length} 字符; 用 find / interactive_only / get_text 缩小范围)`;
      return { text: `${await pageInfo(id)}\n\n${body}` };
    },

    async find(args) {
      const [id, t] = await readTab(args);
      const limit = args.limit || 20;
      if (args.selector) {
        const { root } = await cdp(id, 'DOM.getDocument', { depth: 0 });
        const { nodeIds } = await cdp(id, 'DOM.querySelectorAll', { nodeId: root.nodeId, selector: args.selector });
        const out = [];
        for (const nodeId of nodeIds.slice(0, limit)) {
          const { node } = await cdp(id, 'DOM.describeNode', { nodeId });
          const ref = `e${t.nextRef++}`;
          // 密码框的值永远不返回
          const text = await callOn(id, node.backendNodeId, 'function(){return (this.innerText||(this.type==="password"?"":this.value)||this.getAttribute("aria-label")||this.getAttribute("placeholder")||"").trim().replace(/\\s+/g," ").slice(0,100)}');
          t.refs.set(ref, { backendNodeId: node.backendNodeId, role: node.localName, name: text });
          out.push(`- ${node.localName} "${text}" [ref=${ref}]`);
        }
        return { text: `selector ${args.selector}: ${nodeIds.length} 个匹配${nodeIds.length > limit ? `, 显示前 ${limit}` : ''}\n${out.join('\n')}` };
      }
      if (!args.text) throw new ToolError(ERR.BAD_ARGS, '需要 text 或 selector');
      const q = args.text.toLowerCase();
      const hits = (await buildSnapshot(id, t)).filter((l) => l.text.toLowerCase().includes(q));
      return { text: `"${args.text}": ${hits.length} 处${hits.length > limit ? `, 显示前 ${limit}` : ''}(注意: find 按文本搜索会刷新全部 ref)\n${hits.slice(0, limit).map((l) => `- ${l.text}`).join('\n')}` };
    },

    async get_text(args) {
      const [id, t] = await readTab(args);
      const max = args.max_chars || 20000;
      let text;
      if (args.ref) text = await callOn(id, (await refNode(t, args.ref)).backendNodeId, 'function(){return this.innerText ?? this.textContent}');
      else {
        const r = await cdp(id, 'Runtime.evaluate', { expression: 'document.body ? document.body.innerText : ""', returnByValue: true });
        text = r.result.value;
      }
      text = String(text || '');
      return { text: `${await pageInfo(id)}\n\n${text.length > max ? `${text.slice(0, max)}\n…(截断, 共 ${text.length} 字符)` : text}` };
    },

    async screenshot(args) {
      const [id, t] = await readTab(args);
      const format = args.format === 'jpeg' ? 'jpeg' : 'png';
      const p = { format, ...(format === 'jpeg' ? { quality: args.quality || 80 } : {}) };
      if (args.ref) {
        const r = await refNode(t, args.ref);
        await cdp(id, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: r.backendNodeId }).catch(() => {});
        const { model } = await cdp(id, 'DOM.getBoxModel', { backendNodeId: r.backendNodeId });
        const xs = model.border.filter((_, i) => i % 2 === 0), ys = model.border.filter((_, i) => i % 2 === 1);
        const { cssVisualViewport: vv } = await cdp(id, 'Page.getLayoutMetrics');
        p.clip = { x: Math.min(...xs) + vv.pageX, y: Math.min(...ys) + vv.pageY, width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys), scale: 1 };
      } else if (args.full_page) {
        const { cssContentSize: s } = await cdp(id, 'Page.getLayoutMetrics');
        p.clip = { x: 0, y: 0, width: s.width, height: Math.min(s.height, 16000), scale: 1 };
        p.captureBeyondViewport = true;
      }
      const hide = !args.include_overlay;
      if (hide) await toOverlay(id, { type: 'hide', hidden: true });
      try {
        const { data } = await cdp(id, 'Page.captureScreenshot', p);
        return { text: `${await pageInfo(id)}\n截图 ${format}${args.full_page ? ' 整页' : args.ref ? ` 元素 ${args.ref}` : ' 视口'}`, image: { data, mime: `image/${format}` } };
      } finally { if (hide) await toOverlay(id, { type: 'hide', hidden: false }); }
    },

    async click(args) {
      const [id, t] = await actTab(args);
      const p = await point(id, t, args);
      const background = !(await chrome.tabs.get(id)).active, t0 = Date.now();
      const button = args.button || 'left';
      await toOverlay(id, { type: 'cursor', x: p.x, y: p.y, click: true });
      await toOverlay(id, { type: 'expect', kind: 'mouse', x: p.x, y: p.y, ms: 800 });
      // 后台 tab 不出帧, 浏览器处理 mouseMoved 要等下一帧, 会卡到超时(实测 5s+), 之后的按下就落在派发窗口外被当成用户操作; 后台时不发
      if (!background) await input(id, t, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
      const n = args.double ? 2 : 1;
      for (let i = 1; i <= n; i++) {
        await input(id, t, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button, clickCount: i, buttons: 1 });
        await input(id, t, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button, clickCount: i });
      }
      if (background && !t.dialog && !(await chrome.tabs.sendMessage(id, { type: 'saw', since: t0 }).catch(() => true)))
        throw new ToolError(ERR.INPUT_NOT_DELIVERED, `tab ${id} 在后台, 浏览器没把这次点击送进页面(在后台加载的页面收不到模拟输入), 页面上什么都没发生。用 tab_select 把它切到前台再点(会切走这个窗口当前显示的 tab); 多个 agent 并行时用 tab_new new_window=true 各开一个窗口`);
      const tClick = Date.now();
      await settle(t);
      // 这次点击让浏览器自动填充了已保存的账号: 只说账号名(用户名框的值), 不碰密码
      let filled = '';
      if (t.autofillAt >= tClick - 1000) filled = `(浏览器自动填充了已保存的账号 ${(await cdp(id, 'Runtime.evaluate', { expression: 'document.querySelector("input:autofill:not([type=password])")?.value || ""', returnByValue: true })).result?.value || '(没有用户名)'})`;
      return { text: `已${args.double ? '双击' : '点击'} ${p.desc}${filled}\n${await pageInfo(id)}${dialogNote(t)}` };
    },

    // 文件放进 <input type=file>: 在页面里用 DataTransfer 造 File(不用 DOM.setFileInputFiles —— 扩展下它受「允许访问文件网址」限制,
    // 远程支援轻量模式也没有宿主路径可给)。ref 不是文件框而是上传按钮时: 拦截文件选择框, 点它, 从 fileChooserOpened 拿到真正的 input
    async upload_file(args) {
      const [id, t] = await actTab(args);
      const files = (args.files || []).map((f) => ({ name: String(f.name || ''), mime: String(f.mime || ''), data: f.data ?? f.content_base64 }));
      if (!files.length || files.some((f) => !f.name || typeof f.data !== 'string')) throw new ToolError(ERR.BAD_ARGS, 'files 每一项要有 name 和内容(content_base64); 宿主上的文件(path)要经 daemon 读取');
      const r = await refNode(t, args.ref);
      let node = r.backendNodeId, how = '';
      const isFileInput = await callOn(id, node, 'function() { return this instanceof HTMLInputElement && this.type === "file"; }');
      if (!isFileInput) {
        await cdp(id, 'Page.setInterceptFileChooserDialog', { enabled: true });
        try {
          const opened = withTimeout(new Promise((res) => t.chooserWaiters.push(res)), 3000, null);
          await this.click({ tabId: id, ref: args.ref });
          const ev = await opened;
          if (!ev) throw new ToolError(ERR.BAD_ARGS, `点了 ${r.role} "${r.name}" 但没有弹出文件选择框; 换成文件输入框或上传按钮的 ref`);
          if (ev.mode === 'selectSingle' && files.length > 1) throw new ToolError(ERR.BAD_ARGS, '这个文件选择框只能选一个文件');
          node = ev.backendNodeId; how = '(经它弹出的文件选择框)';
        } finally { await cdp(id, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {}); }
      }
      const n = await callOn(id, node, `function(files) {
        if (!this.multiple && files.length > 1) throw new Error('这个文件框只能放一个文件(没有 multiple)');
        const dt = new DataTransfer();
        for (const f of files) {
          const b = atob(f.data), u = new Uint8Array(b.length);
          for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
          dt.items.add(new File([u], f.name, { type: f.mime }));
        }
        this.files = dt.files;
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return this.files.length;
      }`, [files]).catch((e) => { throw new ToolError(ERR.BAD_ARGS, String(e.message).split('\n')[0].replace(/^Error: /, '')); });
      await settle(t);
      const size = (f) => Math.floor((f.data.length * 3) / 4 - (f.data.endsWith('==') ? 2 : f.data.endsWith('=') ? 1 : 0));
      return { text: `已放入 ${n} 个文件到 ${r.role} "${r.name}"${how}: ${files.map((f) => `${f.name}(${size(f)} 字节)`).join(', ')}\n${await pageInfo(id)}${dialogNote(t)}` };
    },

    async hover(args) {
      const [id, t] = await actTab(args);
      const p = await point(id, t, args);
      await toOverlay(id, { type: 'cursor', x: p.x, y: p.y });
      await toOverlay(id, { type: 'expect', kind: 'mouse', x: p.x, y: p.y, ms: 500 });
      await input(id, t, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
      return { text: `已悬停 ${p.desc}` };
    },

    async scroll(args) {
      const [id, t] = await actTab(args);
      let p;
      if (args.ref || (args.x != null && args.y != null)) p = await point(id, t, args);
      else { const { cssLayoutViewport: v } = await cdp(id, 'Page.getLayoutMetrics'); p = { x: Math.round(v.clientWidth / 2), y: Math.round(v.clientHeight / 2), desc: '视口中心' }; }
      const dy = args.delta_y ?? (args.delta_x ? 0 : 500), dx = args.delta_x || 0;
      await toOverlay(id, { type: 'expect', kind: 'wheel', x: p.x, y: p.y, ms: 600 });
      await input(id, t, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: dx, deltaY: dy });
      await sleep(200);
      const pos = (await cdp(id, 'Runtime.evaluate', { expression: '[scrollX, scrollY, document.documentElement.scrollHeight]', returnByValue: true })).result.value;
      return { text: `在${p.desc}滚动 dx=${dx} dy=${dy}; 现在 scrollX=${pos[0]} scrollY=${pos[1]} / 页面高 ${pos[2]}` };
    },

    async type(args) {
      if (args.text == null) throw new ToolError(ERR.BAD_ARGS, '需要 text');
      const [id, t] = await actTab(args);
      let desc = '当前焦点';
      if (args.ref) {
        const r = await refNode(t, args.ref);
        const c = await centerOf(id, r.backendNodeId);
        await toOverlay(id, { type: 'cursor', x: c.x, y: c.y, click: true });
        await cdp(id, 'DOM.focus', { backendNodeId: r.backendNodeId });
        if (args.clear) await clearField(id, r.backendNodeId);
        desc = `${r.role} "${r.name}"`;
      }
      await toOverlay(id, { type: 'expect', kind: 'key', ms: 500 + args.text.length * 5 });
      await input(id, t, 'Input.insertText', { text: args.text });
      if (args.submit) await pressKey(id, t, 'Enter');
      await settle(t);
      return { text: `已在 ${desc} 输入 ${args.text.length} 个字符${args.submit ? ' 并回车' : ''}\n${await pageInfo(id)}${dialogNote(t)}` };
    },

    async fill_form(args) {
      if (!Array.isArray(args.fields) || !args.fields.length) throw new ToolError(ERR.BAD_ARGS, '需要 fields: [{ref, value}]');
      const [id, t] = await actTab(args);
      const done = [];
      for (const f of args.fields) {
        const r = await refNode(t, f.ref);
        const c = await centerOf(id, r.backendNodeId);
        await toOverlay(id, { type: 'cursor', x: c.x, y: c.y, click: true });
        const kind = await callOn(id, r.backendNodeId, 'function(){return this.tagName==="SELECT"?"select":(this.type==="checkbox"||this.type==="radio"||this.getAttribute("role")==="checkbox"||this.getAttribute("role")==="switch")?"check":"text"}');
        if (kind === 'check') {
          const want = f.value === true || f.value === 'true' || f.value === 'on' || f.value === 1;
          const cur = await callOn(id, r.backendNodeId, 'function(){return this.checked ?? this.getAttribute("aria-checked")==="true"}');
          if (cur !== want) {
            await toOverlay(id, { type: 'expect', kind: 'mouse', x: c.x, y: c.y, ms: 600 });
            await input(id, t, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', clickCount: 1, buttons: 1 });
            await input(id, t, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', clickCount: 1 });
          }
          done.push(`${f.ref} → ${want ? '勾选' : '取消勾选'}`);
        } else if (kind === 'select') {
          const got = await callOn(id, r.backendNodeId, 'function(v){const o=[...this.options].find(o=>o.value===v||o.text.trim()===v);if(!o)return null;this.value=o.value;this.dispatchEvent(new Event("input",{bubbles:true}));this.dispatchEvent(new Event("change",{bubbles:true}));return o.text.trim()}', [String(f.value)]);
          if (got == null) throw new ToolError(ERR.BAD_ARGS, `${f.ref} 没有选项 "${f.value}"`);
          done.push(`${f.ref} → 选择 "${got}"`);
        } else {
          await cdp(id, 'DOM.focus', { backendNodeId: r.backendNodeId });
          await clearField(id, r.backendNodeId);
          const v = String(f.value ?? '');
          await toOverlay(id, { type: 'expect', kind: 'key', ms: 500 + v.length * 5 });
          await input(id, t, 'Input.insertText', { text: v });
          done.push(`${f.ref} → ${v.length} 个字符`);
        }
      }
      return { text: `已填写 ${done.length} 个字段:\n${done.join('\n')}${dialogNote(t)}` };
    },

    async press_key(args) {
      if (!args.key) throw new ToolError(ERR.BAD_ARGS, '需要 key, 例如 Enter / Escape / Meta+a');
      const [id, t] = await actTab(args);
      await pressKey(id, t, args.key);
      await settle(t);
      return { text: `已按 ${args.key}\n${await pageInfo(id)}${dialogNote(t)}` };
    },

    async evaluate(args) {
      // 能用不能看: 页面脚本能读到浏览器自动填充的密码明文。所以 ① 自动填充过的页面离开之前不许执行脚本;
      // ② 页面上有密码框就不许执行(否则脚本可以先埋好定时器 / 监听, 等自动填充后再读);
      // ③ 执行完、返回结果前再查一次, 期间填进了密码就不返回; ④ 执行过脚本的页面后来被自动填充, sw.js 会立刻重载它(清掉埋下的脚本)
      { const [id0, t0] = await readTab(args); if (await pwFilled(id0, t0)) throw pwRefusal(); }
      if (!args.expression) throw new ToolError(ERR.BAD_ARGS, '需要 expression');
      const [id, t] = await actTab(args);
      if ((await cdp(id, 'Runtime.evaluate', { expression: HAS_PW_FIELD, returnByValue: true })).result?.value !== false)
        throw new ToolError(ERR.PASSWORD_PROTECTED, '这个页面上有密码输入框, 不能执行脚本(脚本可以等浏览器自动填充后读出已保存的密码); 用 snapshot / find / click / type 等工具操作');
      t.scripted = t.mainFrame; // 这个文档执行过 agent 的脚本
      const r = await Promise.race([
        cdp(id, 'Runtime.evaluate', { expression: args.expression, returnByValue: true, awaitPromise: true, userGesture: true }),
        new Promise((res) => t.dialogWaiters.push(() => res({ dialog: true }))),
      ]);
      if (await pwFilled(id, t).catch(() => true)) throw pwRefusal();
      if (r.dialog) return { text: `执行中弹出了对话框${dialogNote(t)}` };
      if (r.exceptionDetails) throw new ToolError(ERR.INTERNAL, `页面 JS 异常: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      const v = r.result.value === undefined ? r.result.description ?? 'undefined' : JSON.stringify(r.result.value, null, 1);
      return { text: String(v).length > 50000 ? `${String(v).slice(0, 50000)}\n…(截断)` : String(v) };
    },

    async handle_dialog(args) {
      const id = await resolveTab(args.tabId);
      const t = tabState(id);
      if (!t.dialog) throw new ToolError(ERR.BAD_ARGS, '当前没有对话框');
      const d = t.dialog;
      await cdp(id, 'Page.handleJavaScriptDialog', { accept: args.accept !== false, ...(args.prompt_text != null ? { promptText: args.prompt_text } : {}) });
      t.dialog = null;
      return { text: `已${args.accept !== false ? '确认' : '取消'} ${d.type} 对话框 "${d.message}"` };
    },

    // 这个 tab 触发、已完成的下载(最近 20 个)。扩展只给元数据和路径, 文件内容由宿主 daemon 读(远程支援轻量模式没有 daemon, 只有元数据)
    async download_get(args) {
      const [id, t] = await readTab(args);
      if (!t.downloads.length) throw new ToolError(ERR.BAD_ARGS, '这个 tab 还没有完成的下载(只算被控期间由它触发的)');
      const d = args.download_id != null ? t.downloads.find((x) => x.id === args.download_id) : t.downloads[0];
      if (!d) throw new ToolError(ERR.BAD_ARGS, `没有下载 ${args.download_id}; 这个 tab 的: ${t.downloads.map((x) => x.id).join(', ')}`);
      const name = d.file.split(/[\\/]/).pop();
      return { text: `下载 #${d.id} ${name}(${d.bytes} 字节${d.mime ? `, ${d.mime}` : ''}) ← ${d.url}${t.downloads.length > 1 ? `\n这个 tab 还有: ${t.downloads.filter((x) => x !== d).map((x) => `#${x.id} ${x.file.split(/[\\/]/).pop()}`).join(', ')}` : ''}`, download: { ...d, name } };
    },

    async handle_auth(args) {
      const [id, t] = await actTab(args);
      const a = t.auth;
      if (!a) throw new ToolError(ERR.BAD_ARGS, '这个 tab 没有待处理的 HTTP 认证');
      clearTimeout(a.timer); t.auth = null;
      const loaded = waitLoad(t);
      if (args.cancel || args.username == null) a.callback({ cancel: true });
      else a.callback({ authCredentials: { username: String(args.username), password: String(args.password ?? '') } });
      const ok = await Promise.race([loaded, authAsked(t)]);
      const again = t.auth ? '\n⚠ 又要求认证了(用户名或密码不对?)' : '';
      return { text: `${args.cancel || args.username == null ? '已取消 HTTP 认证' : `已提交 HTTP 认证(用户 ${args.username})`}\n${await pageInfo(id)}${ok ? '' : '\n(15s 内 load 未完成)'}${again}${authNote(t)}` };
    },

    async window_resize(args) {
      if (!args.width && !args.height) throw new ToolError(ERR.BAD_ARGS, '需要 width 和/或 height');
      const id = await resolveTab(args.tabId);
      const tab = await chrome.tabs.get(id);
      const w = await chrome.windows.update(tab.windowId, { state: 'normal', ...(args.width ? { width: args.width } : {}), ...(args.height ? { height: args.height } : {}) });
      return { text: `窗口 ${w.id} → ${w.width}x${w.height}` };
    },

    async window_focus(args) {
      const id = await resolveTab(args.tabId);
      const tab = await chrome.tabs.update(id, { active: true });
      const w = await chrome.windows.update(tab.windowId, { focused: true });
      return { text: `窗口 ${w.id} 已置前, 当前 tab ${id}` };
    },

    // daemon 做站点策略判定前查目标 tab 的 URL(不 attach), 不暴露给 MCP
    async _tab_of_target({ targetId }) {
      const t = (await chrome.debugger.getTargets()).find((x) => x.id === targetId);
      return { text: '', tabId: t?.tabId ?? null };
    },

    async _target(args) {
      const id = await resolveTab(args.tabId);
      const tab = await chrome.tabs.get(id);
      // targetId: daemon 经自己的 pipe 操作同一个页面时用(专用 profile 的账号选择框)
      const targetId = args.withTarget ? (await chrome.debugger.getTargets()).find((x) => x.tabId === id)?.id : undefined;
      return { text: '', tabId: id, url: tab.url || tab.pendingUrl || '', targetId };
    },

    // M5 设置第一层(spec §10 运行时 API), 只给 daemon 的 settings_* 用, 不暴露给 MCP
    //   op: get / set / clear; key: proxy · privacy.<组>.<名> · content.<类型>(带 pattern / url) · font.<defaultFontSize|defaultFixedFontSize|minimumFontSize>
    async _setting({ op, key, value, pattern, url }) {
      const [head, ...rest] = String(key || '').split('.');
      const scope = 'regular';
      // ChromeSetting(代理 / 隐私): get 返回 { value, levelOfControl }, clear 交还给浏览器默认 / 其他扩展
      const cs = head === 'proxy' ? chrome.proxy?.settings : head === 'privacy' ? chrome.privacy?.[rest[0]]?.[rest[1]] : null;
      if (cs) {
        if (op === 'get') { const r = await cs.get({}); return { text: JSON.stringify(r.value), value: r.value, level: r.levelOfControl }; }
        if (op === 'set') { await cs.set({ value, scope }); return { text: 'ok' }; }
        if (op === 'clear') { await cs.clear({ scope }); return { text: 'ok' }; }
      }
      if (head === 'content') {
        const cs2 = chrome.contentSettings?.[rest[0]];
        if (!cs2) throw new ToolError(ERR.BAD_ARGS, `不认识的站点权限类型 ${rest[0]}`);
        if (op === 'get') { const r = await cs2.get({ primaryUrl: url }); return { text: r.setting, value: r.setting }; }
        if (op === 'set') { await cs2.set({ primaryPattern: pattern, setting: value, scope }); return { text: 'ok' }; }
        if (op === 'clear') { await cs2.clear({ scope }); return { text: 'ok' }; } // 清掉本扩展在这个类型上设的全部规则
      }
      if (head === 'font') {
        const F = { defaultFontSize: 'DefaultFontSize', defaultFixedFontSize: 'DefaultFixedFontSize', minimumFontSize: 'MinimumFontSize' }[rest[0]];
        if (!F) throw new ToolError(ERR.BAD_ARGS, `不认识的字体设置 ${rest[0]}`);
        if (op === 'get') { const r = await chrome.fontSettings[`get${F}`]({}); return { text: String(r.pixelSize), value: r.pixelSize, level: r.levelOfControl }; }
        if (op === 'set') { await chrome.fontSettings[`set${F}`]({ pixelSize: Number(value) }); return { text: 'ok' }; }
        if (op === 'clear') { await chrome.fontSettings[`clear${F}`]({}); return { text: 'ok' }; }
      }
      throw new ToolError(ERR.BAD_ARGS, `扩展 API 层不支持 ${op} ${key}`);
    },

    // 远程支援的高危判定(spec §8 第 5 条): 返回要请被支援方逐次确认的理由, 不需要确认返回 null; 不暴露给 MCP
    async _risk({ tool, args = {} }) {
      if (tool === 'evaluate') return '在页面里执行脚本(可以读写页面上的任何内容)';
      if (tool === 'handle_auth' && !args.cancel && args.username != null) return `在网站的 HTTP 登录框里填用户名 ${String(args.username).slice(0, 40)} 和密码`;
      if (tool === 'upload_file') {
        const id = await resolveTab(args.tabId).catch(() => null);
        const host = id == null ? '' : new URL((await chrome.tabs.get(id)).url || 'about:blank').host;
        return `把文件上传到网页${host ? `(${host})` : ''}: ${(args.files || []).map((f) => f.name || f.path).join(', ').slice(0, 200)}`;
      }
      if (!['click', 'type', 'fill_form', 'press_key', 'handle_dialog'].includes(tool)) return null;
      const id = await resolveTab(args.tabId).catch(() => null);
      if (id == null) return null;
      const tab = await chrome.tabs.get(id);
      if (/checkout|payment|\bpay\b|billing|cashier|alipay|paypal|stripe|wxpay|收银/i.test(tab.url || '')) return `在支付相关页面上操作(${new URL(tab.url).host})`;
      const t = await ensureAttached(id);
      const KIND = `function() { const e = this; if (!e || !e.tagName) return null;
        if (e.tagName === 'INPUT' && e.type === 'password') return 'password';
        const f = e.form || (e.closest && e.closest('form'));
        if ((e.tagName === 'BUTTON' && (e.getAttribute('type') || 'submit') === 'submit' && f) || (e.tagName === 'INPUT' && /^(submit|image)$/i.test(e.type))) return 'submit';
        return f && e.tagName === 'INPUT' ? 'form-input' : null; }`;
      const ofRef = async (ref) => { const r = t.refs.get(ref); return r ? callOn(id, r.backendNodeId, KIND) : null; };
      const ofExpr = async (expr) => { const { result } = await cdp(id, 'Runtime.evaluate', { expression: `(${KIND}).call(${expr})`, returnByValue: true }); return result.value; };
      if (tool === 'type') return (await (args.ref ? ofRef(args.ref) : ofExpr('document.activeElement'))) === 'password' ? '在密码框里输入' : (args.submit ? '输入后回车提交' : null);
      if (tool === 'fill_form') { for (const f of args.fields || []) if ((await ofRef(f.ref)) === 'password') return '在密码框里输入'; return null; }
      if (tool === 'click') {
        const k = args.ref ? await ofRef(args.ref) : args.x != null ? await ofExpr(`document.elementFromPoint(${Number(args.x)}, ${Number(args.y)})`) : null;
        return k === 'submit' ? '点击提交按钮(提交表单)' : null;
      }
      if (tool === 'press_key') return /enter/i.test(args.key || '') && ['form-input', 'password', 'submit'].includes(await ofExpr('document.activeElement')) ? '在表单里按回车(提交表单)' : null;
      if (tool === 'handle_dialog') return args.prompt_text != null ? '在网页对话框里输入' : null;
      return null;
    },

    // daemon 关日常 Chrome 用(spec §5: chrome.windows.remove 全部窗口), 不暴露给 MCP
    async _close_windows() {
      const ws = await chrome.windows.getAll();
      for (const w of ws) await chrome.windows.remove(w.id).catch(() => {});
      return { text: `关闭 ${ws.length} 个窗口` };
    },

    async console_logs(args) {
      const t = tabState(await resolveTab(args.tabId)); // 只读缓冲, 对话框弹着也能看
      const n = args.limit || 100;
      const rows = t.console.slice(-n).map((c) => `[${c.level}] ${c.text}`);
      if (args.clear) t.console.length = 0;
      return { text: rows.length ? `最近 ${rows.length} 条(只含 attach 之后的):\n${rows.join('\n')}` : '没有 console 输出(只记录 attach 之后的)' };
    },
  };
}

async function history(args, step) {
  const [id, t] = await actTab(args);
  const { currentIndex, entries } = await cdp(id, 'Page.getNavigationHistory');
  const e = entries[currentIndex + step];
  if (!e) throw new ToolError(ERR.BAD_ARGS, step < 0 ? '没有可后退的历史' : '没有可前进的历史');
  const loaded = waitLoad(t);
  await cdp(id, 'Page.navigateToHistoryEntry', { entryId: e.id });
  await withTimeout(loaded, 5000, false); // bfcache 恢复时不一定有 load 事件, 不等满
  return { text: await pageInfo(id) };
}

async function clearField(tabId, backendNodeId) {
  await callOn(tabId, backendNodeId, 'function(){if("value" in this){this.select&&this.select();this.value="";this.dispatchEvent(new Event("input",{bubbles:true}))}else if(this.isContentEditable){this.textContent=""}}');
}

async function pressKey(tabId, t, combo) {
  const k = parseKey(combo);
  await toOverlay(tabId, { type: 'expect', kind: 'key', ms: 500 });
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: k.modifiers };
  await input(tabId, t, 'Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...base, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}), ...(k.commands ? { commands: k.commands } : {}) });
  await input(tabId, t, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
