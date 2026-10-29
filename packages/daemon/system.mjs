// M5 系统能力(spec §11): 白名单目录文件读写 / 剪贴板 / 整屏截图
// 默认全部拒绝: 目录白名单(config.systemDirs)为空, 剪贴板(config.allowClipboard)关; 都要人在本机打开(会弹确认框)
// 整屏截图要系统授权的平台(macOS「屏幕录制」)只查不申请, 没授权就报错说明, 绝不触发系统授权弹窗
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { RUN, IS_DEFAULT_HOME, INSTALL } from './config.mjs';
import { platform } from './platform/index.mjs';

const MAX_READ = 5 * 1024 * 1024;
// 解析真实路径(跟随符号链接)后必须落在某个白名单目录里; 写入时目标本身不许是符号链接(含悬空链接)
const rootsOf = (dirs) => dirs.map((d) => { try { return fs.realpathSync(d); } catch { return null; } }).filter(Boolean);
const inside = (real, roots) => roots.some((r) => real === r || real.startsWith(r + path.sep));
export function allowedPath(p, dirs, forWrite = false) {
  if (!dirs?.length) throw new Error('没有开放任何目录(config.systemDirs 为空, 默认全部拒绝); 需要用户在本机执行 cli.mjs config systemDirs <目录,...>(会弹确认框)');
  if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error(`path 必须是绝对路径: ${p}`);
  let real;
  if (forWrite) {
    real = path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
    // 用 lstat 而不是 existsSync: existsSync 跟随链接, 悬空链接会被当成「不存在」放过去, 写入时再顺着链接建到白名单外
    let st = null;
    try { st = fs.lstatSync(real); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (st?.isSymbolicLink()) throw new Error(`不写符号链接: ${p}`);
  } else real = fs.realpathSync(p);
  if (!inside(real, rootsOf(dirs))) throw new Error(`${p}(实际 ${real})不在开放目录里: ${dirs.join(', ')}`);
  return real;
}

// Windows 没有 O_NOFOLLOW: 那里只靠写入前的 lstat 检查和打开后的 dev/ino 核对(建符号链接在 Windows 上要管理员或开发者模式)
const { O_RDONLY, O_WRONLY, O_CREAT, O_APPEND } = fs.constants, O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
// 打开后再核对一次: 打开的就是检查过的那个文件(dev/ino 一致)、父目录解析结果没变且仍在白名单里 —— 防检查和打开之间被换成链接
function openChecked(real, dirs, flags) {
  const fd = fs.openSync(real, flags | O_NOFOLLOW, 0o644); // 最后一段是链接 → ELOOP
  try {
    const a = fs.fstatSync(fd), b = fs.lstatSync(real);
    const parent = fs.realpathSync(path.dirname(real));
    if (a.dev !== b.dev || a.ino !== b.ino || parent !== path.dirname(real) || !inside(real, rootsOf(dirs))) throw new Error('打开过程中路径被替换, 已中止');
    return fd;
  } catch (e) { fs.closeSync(fd); throw e; }
}

export function fileRead(p, dirs, { encoding = 'utf8', max_bytes } = {}) {
  const real = allowedPath(p, dirs);
  const fd = openChecked(real, dirs, O_RDONLY);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`不是普通文件: ${p}`);
    const limit = Math.min(max_bytes || MAX_READ, MAX_READ);
    const buf = Buffer.alloc(Math.min(st.size, limit));
    fs.readSync(fd, buf, 0, buf.length, 0);
    return { text: buf.toString(encoding === 'base64' ? 'base64' : 'utf8'), size: st.size, truncated: st.size > limit };
  } finally { fs.closeSync(fd); }
}

export function fileWrite(p, dirs, { content = '', encoding = 'utf8', append = false } = {}) {
  const real = allowedPath(p, dirs, true);
  const data = Buffer.from(String(content), encoding === 'base64' ? 'base64' : 'utf8');
  // 不带 O_TRUNC 打开: 核对通过之后才截断, 核对失败不会把别处的文件清空
  const fd = openChecked(real, dirs, O_WRONLY | O_CREAT | (append ? O_APPEND : 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`不是普通文件: ${p}`);
    if (!append) fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, data, 0, data.length, append ? null : 0);
  } finally { fs.closeSync(fd); }
  return { path: real, bytes: data.length };
}

// 剪贴板 / 截图走平台层。隔离测试用私有剪贴板(macOS: 命名 pasteboard), 不碰用户的通用剪贴板; 正式 BM_HOME 不认这个开关
const TEST_PB = !IS_DEFAULT_HOME && process.env.BM_TEST_PASTEBOARD;
export const clipboardRead = () => platform.clipboardRead({ testName: TEST_PB || null });
export const clipboardWrite = (text) => platform.clipboardWrite(text, { testName: TEST_PB || null });

// 只查不申请, 绝不触发系统授权弹窗
export async function screenAccess() {
  if (process.env.BM_TEST_NO_SCREEN === '1' && !IS_DEFAULT_HOME) return false; // 只给隔离测试模拟「没授权」
  return platform.screenAccess();
}

// 截图落到 run/ 下的随机文件名(600), 读出后立刻删除
export async function screenshot({ display } = {}) {
  if (!(await screenAccess())) throw Object.assign(new Error(platform.screenHelp(INSTALL.label || 'dev.browsermesh.daemon')), { code: 'NO_PERMISSION' });
  // 锁屏时 screencapture 照样「成功」, 拿到的是一张全黑的图(实测): 不交出去, 免得被当成真画面
  if (await platform.screenLocked?.()) throw Object.assign(new Error('屏幕锁着, 整屏截图只会是一张黑图; 要看网页请用 screenshot(网页截图在锁屏下照常可用)'), { code: 'SCREEN_LOCKED' });
  const f = path.join(RUN, `shot-${crypto.randomBytes(6).toString('hex')}.png`);
  try {
    await platform.screenshot(f, { display });
    fs.chmodSync(f, 0o600);
    return fs.readFileSync(f).toString('base64');
  } finally { fs.rmSync(f, { force: true }); }
}
