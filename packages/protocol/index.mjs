// Browser Mesh 共享协议: daemon 与扩展共用(扩展侧由脚本复制为 packages/extension/lib/protocol.mjs)
// 不许 import 任何东西 —— 扩展 service worker 里也要能直接跑

export const VERSION = '0.1.0';
export const NM_HOST = 'dev.browsermesh'; // 缺省值; 安装时可用 BM_NM_HOST 覆盖(写进扩展的 lib/protocol.mjs 和 BM_HOME/install.json)
export const MCP_PORT = 47801;
export const PEER_PORT = 47800; // M4: 只绑 Tailscale IP

// spec §6.3
export const SCOPES = {
  read: { default: true, desc: '列 tab、读页面、读 console' },
  act: { default: true, desc: '导航、点击、输入、滚动、新建/关闭 tab' },
  storage: { default: false, desc: 'cookie / localStorage / sessionStorage' },
  browser_admin: { default: false, desc: '启停浏览器、窗口管理' },
  settings: { default: false, desc: '浏览器设置、代理、企业策略' },
  system: { default: false, desc: '本机文件、剪贴板、整屏截图' },
  cdp_raw: { default: false, desc: '原始 CDP 透传' },
  browser_ui: { default: false, desc: 'Chrome 自身界面(保存密码气泡 / 自动填充 / 危险下载确认…), 经独立 UI 助手; 只有语义化操作, 看不到密码' },
};

// 每个工具所属 scope; M3 的 grant 拦截按这张表查
export const TOOL_SCOPES = {
  tabs_list: 'read', tab_new: 'act', tab_close: 'act', tab_select: 'act',
  navigate: 'act', go_back: 'act', go_forward: 'act', reload: 'act',
  snapshot: 'read', screenshot: 'read', get_text: 'read', find: 'read', console_logs: 'read', download_get: 'read', set_download_dir: 'act',
  click: 'act', type: 'act', fill_form: 'act', press_key: 'act', scroll: 'act', hover: 'act',
  evaluate: 'act', handle_dialog: 'act', upload_file: 'act', handle_auth: 'act', select_account: 'act',
  browser_launch: 'browser_admin', browser_close: 'browser_admin', browser_restart: 'browser_admin', browser_status: 'browser_admin',
  window_resize: 'browser_admin', window_focus: 'browser_admin',
  mesh_list_nodes: 'read',
  settings_get: 'settings', settings_set: 'settings', settings_rollback: 'settings', permission_grant: 'settings',
  system_file_read: 'system', system_file_write: 'system', system_clipboard: 'system', system_screenshot: 'system',
  browser_ui: 'browser_ui',
};

// 授权自身的元工具: 不受 scope 限制(没授权的控制方也得能申请)
export const META_TOOLS = ['mesh_request_grant', 'mesh_my_grants'];
// 防干扰模式(spec §9.2): yield 让位 = 用户一动就暂停 agent; lock 锁定 = 页面挡住用户输入, agent 照常操作
export const GUARD_MODES = ['yield', 'lock'];

export const ERR = {
  NO_BROWSER: 'NO_BROWSER',         // 扩展没连上 daemon
  STOPPED: 'STOPPED',               // 急停中, 需 resume
  USER_TAKEOVER: 'USER_TAKEOVER',   // 让位: 用户正在操作这个 tab
  TAB_LOCKED: 'TAB_LOCKED',         // M7 写锁: 这个 tab 正被另一个控制方操作
  PASSWORD_PROTECTED: 'PASSWORD_PROTECTED', // 页面上有浏览器自动填充的密码: 离开这个页面之前不能执行脚本(能用不能看)
  SCREEN_LOCKED: 'SCREEN_LOCKED',   // 屏幕锁着: 浏览器自身界面看不到也按不了, 整屏截图只会是黑屏(网页里的操作不受影响)
  INPUT_NOT_DELIVERED: 'INPUT_NOT_DELIVERED', // 后台 tab 的页面没收到模拟的鼠标输入(在后台加载的页面浏览器不送), 切到前台再试
  NO_TAB: 'NO_TAB',
  BAD_REF: 'BAD_REF',               // ref 过期(重新 snapshot)
  CANNOT_ATTACH: 'CANNOT_ATTACH',   // chrome:// 等页面
  DIALOG_OPEN: 'DIALOG_OPEN',
  TIMEOUT: 'TIMEOUT',
  BAD_ARGS: 'BAD_ARGS',
  TOO_LARGE: 'TOO_LARGE',
  NOT_ALLOWED: 'NOT_ALLOWED',       // 配置禁止(如日常 Chrome 启停开关没开)
  // M3 授权(packages/daemon/authz.mjs 判定)
  NO_GRANT: 'NO_GRANT',             // 没有对这个控制方有效的授权
  SCOPE_DENIED: 'SCOPE_DENIED',     // 有授权但不含该 scope
  GRANT_EXPIRED: 'GRANT_EXPIRED',
  OUTSIDE_SCHEDULE: 'OUTSIDE_SCHEDULE',
  SITE_DENIED: 'SITE_DENIED',       // 站点策略 deny
  SITE_READ_ONLY: 'SITE_READ_ONLY', // 站点策略 read_only, 只允许 read
  APPROVAL_PENDING: 'APPROVAL_PENDING', // approval=prompt 的授权, 本会话还没被宿主批准
  NOT_CONFIRMED: 'NOT_CONFIRMED',   // 升权操作需要人在 macOS 对话框里点「批准」, 被拒 / 超时
  // M4 组网
  PEER_UNAVAILABLE: 'PEER_UNAVAILABLE', // 组网不可用(没装 Tailscale)/ 连不上目标节点
  NO_NODE: 'NO_NODE',               // node 参数找不到对应节点, 或匹配到多个
  NODE_REJECTED: 'NODE_REJECTED',   // 目标节点的宿主没批准本设备接入
  NO_PERMISSION: 'NO_PERMISSION',   // 缺系统授权或系统能力(如 macOS 屏幕录制), 需要用户手动处理
  INTERNAL: 'INTERNAL',
};

// NM 单条上限(docs/chrome-notes.md): host→扩展 1MB 超了 Chrome 直接断端口杀 host; 扩展→host 64MiB 但大包很慢
export const MAX_TO_EXT = 512 * 1024;
export const MAX_TO_HOST = 1024 * 1024;
export const NM_HARD_LIMIT = 1024 * 1024;

let cidSeq = 0;
const bytes = (s) => new TextEncoder().encode(s).length;
// 消息 → 若干帧; 按每帧最终 JSON 的 UTF-8 字节数控制(中文 3 字节、转义会膨胀, 不能按字符数估)
export function toFrames(msg, max) {
  const s = JSON.stringify(msg);
  if (bytes(s) <= max) return [msg];
  const cid = `${Date.now().toString(36)}-${++cidSeq}`;
  const parts = [];
  for (let i = 0; i < s.length;) {
    let n = Math.min(s.length - i, Math.floor(max / 2));
    for (;;) {
      const frame = { type: 'chunk', cid, seq: 0, total: 0, data: s.slice(i, i + n) };
      const b = bytes(JSON.stringify(frame)) + 40; // seq / total 写成真实数字后最多再多几十字节
      if (b <= max) break;
      n = Math.max(1, Math.floor(n * (max / b) * 0.98));
    }
    parts.push(s.slice(i, i + n)); i += n;
  }
  return parts.map((data, seq) => ({ type: 'chunk', cid, seq, total: parts.length, data }));
}

const MAX_CHUNKS = 4096, MAX_TOTAL_CHARS = 256 * 1024 * 1024;
export class Reassembler {
  constructor() { this.parts = new Map(); }
  // 返回完整消息, 或 null(还在等后续分片); 分片字段不合法直接抛错, 由调用方断开这条连接
  feed(frame) {
    if (frame?.type !== 'chunk') return frame;
    const { cid, seq, total, data } = frame;
    if (typeof cid !== 'string' || !Number.isInteger(total) || total < 1 || total > MAX_CHUNKS || !Number.isInteger(seq) || seq < 0 || seq >= total || typeof data !== 'string') throw new Error('分片字段不合法');
    let p = this.parts.get(cid);
    if (!p) { p = { got: 0, chars: 0, arr: new Array(total), total, t: Date.now() }; this.parts.set(cid, p); }
    if (p.total !== total) throw new Error('分片 total 前后不一致');
    if (p.arr[seq] === undefined) { p.arr[seq] = data; p.got++; p.chars += data.length; }
    if (p.chars > MAX_TOTAL_CHARS) { this.parts.delete(cid); throw new Error('分片总量超限'); }
    if (p.got < total) { this.gc(); return null; }
    this.parts.delete(cid);
    return JSON.parse(p.arr.join(''));
  }
  gc() { const now = Date.now(); for (const [k, v] of this.parts) if (now - v.t > 60000) this.parts.delete(k); }
}

// 4 字节小端长度 + UTF-8 JSON(NM 原生帧格式; stub↔daemon 也用它)
export function encodeFrame(obj, Buf) {
  const body = Buf.from(JSON.stringify(obj));
  const head = Buf.alloc(4); head.writeUInt32LE(body.length, 0);
  return Buf.concat([head, body]);
}

// ---------- 远程支援连接码: 支援方一次给出的多个候选地址 ----------
// bm1.<base64url(JSON [{ k: lan|public|external, u: ws(s)://… }])>; 被支援方按顺序逐个试, 也可以只填一个地址
const b64u = (s) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => atob(s.replace(/-/g, '+').replace(/_/g, '/'));
export const encodeCandidates = (list) => `bm1.${b64u(JSON.stringify(list.map(({ k, u }) => ({ k, u }))))}`;
export function parseTargets(input) {
  const s = String(input || '').trim();
  if (/^bm1\./.test(s)) {
    let list;
    try { list = JSON.parse(unb64u(s.slice(4))); } catch { throw new Error('连接码不完整(复制时漏了字?)'); }
    if (!Array.isArray(list) || !list.length || list.length > 5) throw new Error('连接码不对');
    return list.map((t) => ({ k: ['lan', 'public', 'external'].includes(t?.k) ? t.k : 'manual', u: normalizeRelay(t?.u) }));
  }
  return [{ k: 'manual', u: normalizeRelay(s) }];
}
export function normalizeRelay(a) {
  let url;
  try { url = new URL(/^wss?:\/\//.test(a) ? a : `ws://${a}`); } catch { throw new Error(`地址不对: ${a}`); }
  if (!/^wss?:$/.test(url.protocol)) throw new Error(`地址不对: ${a}`);
  if (!url.pathname || url.pathname === '/') url.pathname = '/bm-relay';
  return url.href;
}
// 连不上时给人看的原因。how: refused(很快就失败: 被拒 / 地址不通) | timeout(一直没有回应)
export function candidateFailure(k, u, how) {
  const host = (() => { try { return new URL(u).host; } catch { return u; } })();
  const T = {
    lan: { refused: `内网地址 ${host} 连接被拒: 对方电脑的防火墙可能拦了入站(macOS 会弹「是否允许传入连接」), 或中继已关`, timeout: `内网地址 ${host} 没有回应: 你和对方可能不在同一个网络, 或 Wi-Fi 开了客户端隔离 / 跨网段被防火墙挡了` },
    public: { refused: `公网地址 ${host} 连接被拒: 对方路由器上的临时端口可能已失效`, timeout: `公网地址 ${host} 没有回应: 对方路由器的端口映射可能没生效, 或你所在的网络只放行 80/443 端口` },
    external: { refused: `对方的公网入口 ${host} 连接被拒: 检查入口是否在运行`, timeout: `对方的公网入口 ${host} 没有回应: 你这边的代理(公司 PAC 代理)可能截走了 WebSocket 连接` },
    manual: { refused: `${host} 连接被拒: 地址不对, 或对方的中继没开 / 已关`, timeout: `${host} 没有回应: 检查地址, 或你们之间的网络不通` },
  };
  return (T[k] || T.manual)[how] || `${host} 连不上`;
}
