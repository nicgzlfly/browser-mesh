// MCP 工具定义(HTTP 与 stdio 两个入口共用); 执行统一交给 run(name, args)
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { TOOL_SCOPES, META_TOOLS, VERSION } from '../protocol/index.mjs';

const tabId = z.number().int().optional().describe('目标 tab id(tabs_list 里看); 缺省 = 上次操作的 tab, 再缺省 = 当前激活 tab');
const ref = z.string().optional().describe('snapshot / find 返回的元素 ref, 如 e12');
const xy = { x: z.number().optional().describe('视口 CSS 像素坐标(不用 ref 时)'), y: z.number().optional() };
const browser = z.string().optional().describe('目标浏览器: daily(日常 profile) / dedicated(专用 profile) / dedicated:<名>; 缺省按 daemon 当前模式, 只连着一个浏览器时自动用它');

const node = z.string().optional().describe('目标节点(mesh_list_nodes 里的 node 列): 缺省 / local = 本机; 别的节点要该节点宿主给本设备签授权');

export const TOOLS = {
  tabs_list: ['列出所有 tab(id / 标题 / URL / 是否被控)', {}],
  tab_new: ['新建 tab 并设为当前目标, 可直接打开 url。new_window=true 开成独立窗口: 浏览器只往各窗口当前显示的 tab 里送模拟输入, 多个 agent 并行时各用一个窗口', { url: z.string().optional(), new_window: z.boolean().optional() }],
  tab_close: ['关闭 tab', { tabId }],
  tab_select: ['切换到某个 tab 并设为当前目标', { tabId: z.number().int() }],
  navigate: ['在当前目标 tab 打开 url, 等到 load 完成', { url: z.string(), tabId }],
  go_back: ['后退', { tabId }],
  go_forward: ['前进', { tabId }],
  reload: ['刷新', { tabId, ignore_cache: z.boolean().optional() }],
  snapshot: ['页面 a11y 树快照, 可交互元素带 [ref=eN]。默认的感知方式, 比截图省。页面导航后 ref 失效', {
    tabId, interactive_only: z.boolean().optional().describe('只要可交互元素和标题'), max_chars: z.number().int().optional() }],
  screenshot: ['截图(视口 / 整页 / 某个元素)', {
    tabId, full_page: z.boolean().optional(), ref, format: z.enum(['png', 'jpeg']).optional(), quality: z.number().int().optional(),
    include_overlay: z.boolean().optional().describe('截图里保留黄框和光标, 默认不保留') }],
  get_text: ['页面或某个元素的可见文本', { tabId, ref, max_chars: z.number().int().optional() }],
  find: ['找元素: text 在 a11y 树里按文本搜(会刷新全部 ref), 或 selector 按 CSS 选择器找', {
    tabId, text: z.string().optional(), selector: z.string().optional(), limit: z.number().int().optional() }],
  click: ['点击元素(ref 或坐标); 页面上会先显示虚拟光标移动', { tabId, ref, ...xy, button: z.enum(['left', 'right', 'middle']).optional(), double: z.boolean().optional() }],
  type: ['向元素(或当前焦点)输入文本', { tabId, ref, text: z.string(), clear: z.boolean().optional().describe('先清空'), submit: z.boolean().optional().describe('输完回车') }],
  fill_form: ['一次填多个字段: 文本框填字符串, 复选框填 true/false, 下拉框填选项文本或值', {
    tabId, fields: z.array(z.object({ ref: z.string(), value: z.union([z.string(), z.boolean(), z.number()]) })).max(200) }],
  press_key: ['按键或组合键, 如 Enter / Escape / ArrowDown / Meta+a', { tabId, key: z.string() }],
  scroll: ['滚动(滚轮), 默认在视口中心向下 500px', { tabId, ref, ...xy, delta_x: z.number().optional(), delta_y: z.number().optional() }],
  hover: ['鼠标悬停', { tabId, ref, ...xy }],
  evaluate: ['在页面里执行 JS 表达式并返回结果(JSON)', { tabId, expression: z.string() }],
  handle_dialog: ['处理 alert / confirm / prompt / beforeunload 对话框', { tabId, accept: z.boolean().optional(), prompt_text: z.string().optional() }],
  download_get: ['取回这个 tab 触发、已完成的下载(缺省最近一个)。文本类文件直接返回内容(最多 200K 字符), 别的类型给 as_base64=true 返回 base64(最多 5MB), 否则只返回文件信息', {
    tabId, download_id: z.number().int().optional(), as_base64: z.boolean().optional() }],
  set_download_dir: ['把下载目录改到宿主上用户开放的目录(只支持 daemon 拉起的专用 profile; 另需 system 授权)', { browser: z.string().optional().describe('dedicated / dedicated:<名>'), path: z.string().describe('开放目录里的绝对路径') }],
  select_account: ['处理浏览器自己弹出的账号选择框(FedCM「用 xx 账号登录」; click 结果或事件里会提示): 按序号 / 邮箱选一个账号, 或取消', { tabId, index: z.number().int().optional(), account: z.string().optional().describe('账号的邮箱 / id / 名字'), cancel: z.boolean().optional() }],
  handle_auth: ['处理页面的 HTTP 登录框(Basic / Digest; navigate 或事件里会提示): 给用户名密码, 或取消', { tabId, username: z.string().optional(), password: z.string().optional(), cancel: z.boolean().optional() }],
  upload_file: ['把文件放进网页的文件框(snapshot 里的文件输入框, 或点了会弹出文件选择框的上传按钮)。文件给内容(name + content_base64), 或给宿主上用户开放目录里的路径(path, 另需 system 授权)。最多 20 个, 路径文件单个 5MB, 总量 25MB', {
    tabId, ref: z.string().describe('文件输入框或上传按钮的 ref'),
    files: z.array(z.object({ name: z.string().optional(), content_base64: z.string().optional(), mime: z.string().optional(), path: z.string().optional().describe('宿主上的绝对路径(只限开放目录)') })).max(20) }],
  console_logs: ['页面 console 输出与异常(只含被控之后的)', { tabId, limit: z.number().int().optional(), clear: z.boolean().optional() }],
  browser_status: ['列出浏览器实例(日常 / 专用 profile)及运行、扩展连接状态', {}],
  browser_launch: ['启动浏览器并等扩展连上(缺省启动专用 profile)。关着的浏览器用它拉起来后可直接继续任务', {}],
  browser_close: ['关闭浏览器。日常 Chrome 默认禁止关闭', {}],
  browser_restart: ['重启浏览器(先关再起), 专用 profile 的登录态保留', {}],
  window_resize: ['调整 tab 所在窗口的大小', { tabId, width: z.number().int().optional(), height: z.number().int().optional() }],
  window_focus: ['把 tab 所在窗口置前并激活该 tab', { tabId }],
  settings_get: ['读浏览器设置。key: proxy / privacy.<组>.<名> / content.<类型>(配 url) / font.<名> / pref.<偏好名>(仅专用 profile) / policy.<策略名>(企业策略暂存)。不给 key = 列最近的设置修改', {
    key: z.string().optional(), url: z.string().optional().describe('content.* 要查的站点 URL') }],
  settings_set: ['改浏览器设置, 改前记旧值, 返回变更编号(settings_rollback 可回滚)。policy.* 只写暂存, 要人用管理员权限导出安装并重启浏览器才生效', {
    key: z.string(), value: z.any().describe('新值: proxy 如 {"mode":"fixed_servers","rules":{"singleProxy":{"host":"127.0.0.1","port":8080}}} 或 {"mode":"direct"}; content.* 如 allow / block / ask'),
    pattern: z.string().optional().describe('content.* 必填, 如 https://example.com/*') }],
  settings_rollback: ['回滚一次设置修改(缺省 = 我最近一次没回滚的修改)', { change_id: z.number().int().optional() }],
  permission_grant: ['给站点授予 / 拒绝浏览器权限(定位、通知、摄像头、麦克风、弹窗、自动下载…), 可回滚', {
    origin: z.string().describe('如 https://example.com'), permissions: z.array(z.enum(['location', 'notifications', 'camera', 'microphone', 'popups', 'automaticDownloads', 'javascript', 'images', 'cookies'])).max(20),
    setting: z.enum(['allow', 'block', 'ask']).optional().describe('缺省 allow') }],
  system_file_read: ['读本机文件(只限用户开放的目录)', { path: z.string(), encoding: z.enum(['utf8', 'base64']).optional(), max_bytes: z.number().int().optional() }],
  system_file_write: ['写本机文件(只限用户开放的目录)', { path: z.string(), content: z.string(), encoding: z.enum(['utf8', 'base64']).optional(), append: z.boolean().optional() }],
  system_clipboard: ['读 / 写系统剪贴板(需用户在本机开启)', { action: z.enum(['read', 'write']), text: z.string().optional() }],
  system_screenshot: ['整屏截图(macOS 要屏幕录制授权, Linux Wayland 只支持 wlroots 系; 不可用时返回 NO_PERMISSION 和原因)', { display: z.number().int().optional().describe('第几块屏, 缺省主屏') }],
  browser_ui: ['操作 Chrome 自身的界面(不在网页里, CDP 碰不到): list 列出现在弹着的; 保存密码气泡 password_save / password_never / password_dismiss; 网站权限请求 permission_allow(要人在本机确认) / permission_block; 打印对话框暂不支持。只有这些固定动作, 看不到任何密码', {
    action: z.enum(['list', 'password_save', 'password_never', 'password_dismiss', 'permission_allow', 'permission_block']), browser: z.string().optional() }],
  mesh_request_grant: ['向宿主申请授权(工具返回 SCOPE_DENIED / NO_GRANT 时用)。会阻塞等待宿主审批, 最长 wait_seconds 秒', {
    scopes: z.array(z.string()).max(20).describe('要申请的 scope: read / act / storage / browser_admin / settings / system / cdp_raw'),
    validity_type: z.enum(['temporary', 'period', 'schedule', 'standing']).optional().describe('缺省: stdio 接入为 temporary(本会话结束即失效), HTTP 接入为 period 30 分钟(HTTP 没有会话, 不能用 temporary)'),
    expires_in_minutes: z.number().int().optional(), schedule: z.object({ days: z.array(z.number().int()).max(7), start: z.string(), end: z.string(), tz: z.string().optional() }).optional(),
    reason: z.string().optional().describe('给宿主看的申请理由'), wait_seconds: z.number().int().optional().describe('等审批的秒数, 缺省 60, 最多 300') }],
  mesh_my_grants: ['查看我当前有哪些授权、最近的申请状态', {}],
  batch: ['一次执行多个动作(按顺序), 只有一次往返; 跨节点时整批在目标节点上执行。每一步照常单独授权、单独审计。缺省遇到失败就停', {
    actions: z.array(z.object({ tool: z.string().describe('工具名, 如 click / type / snapshot'), args: z.record(z.string(), z.any()).optional().describe('这一步的参数(不能带 node)') })).max(50).describe('1–50 步'),
    stop_on_error: z.boolean().optional().describe('缺省 true: 某一步失败就不再执行后面的') }],
  mesh_list_nodes: ['列出 tailnet 里可达的 Browser Mesh 节点: 在线状态、是否已接入、浏览器实例、我在该节点持有的授权', {}],
};

// opts.node: 覆盖 node 参数的说明(跨平台控制端没有本机浏览器, 缺省节点不是本机)
export function buildMcpServer(run, opts = {}) {
  const nodeArg = opts.node ? z.string().optional().describe(opts.node) : node;
  const server = new McpServer({ name: 'browser-mesh', version: VERSION }, { capabilities: { logging: {} } }); // logging: 事件推送用 notifications/message
  for (const [name, [description, inputSchema]] of Object.entries(TOOLS)) {
    const scope = TOOL_SCOPES[name];
    const meta = META_TOOLS.includes(name);
    server.registerTool(name, {
      description: `${description} [scope: ${meta ? '无(授权元工具)' : name === 'batch' ? '按每一步各自的' : scope}]`,
      inputSchema: name === 'mesh_list_nodes' ? inputSchema : meta ? { ...inputSchema, node: nodeArg } : { ...inputSchema, browser, node: nodeArg },
      annotations: { readOnlyHint: scope === 'read' || name === 'mesh_my_grants' },
    }, async (args) => {
      const r = await run(name, args || {});
      if (!r.ok) return { isError: true, content: [{ type: 'text', text: `[${r.error.code}] ${r.error.message}` }] };
      const content = [];
      if (r.result.text) content.push({ type: 'text', text: r.result.text });
      for (const im of [r.result.image, ...(r.result.images || [])].filter(Boolean)) content.push({ type: 'image', data: im.data, mimeType: im.mime });
      return { content };
    });
  }
  return server;
}
