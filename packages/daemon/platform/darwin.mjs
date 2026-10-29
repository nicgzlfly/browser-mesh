// macOS: LaunchAgent 托管 / osascript 确认框 / pbcopy·pbpaste / screencapture
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { unixIpc, psProcs, writeShWrapper, nmHostBin, writeProfileNm, removeProfileNm } from './unix.mjs';

export default function darwin({ env, home, run }) {
  // launchd 下没有 locale, pbcopy / pbpaste 会把中文弄坏
  const ENV = { ...env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };
  const sh = (bin, args, input) => run(bin, args, { input, env: ENV });
  const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  // 测试用私有 pasteboard(NSPasteboard pasteboardWithName), 不碰用户的通用剪贴板
  const jxaPb = (name, body) => sh('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `ObjC.import('AppKit'); const pb = $.NSPasteboard.pasteboardWithName(${JSON.stringify(name)}); ${body}`]);

  return {
    name: 'darwin',
    dirs: { home: path.join(home, 'Library/Application Support/BrowserMesh'), logs: path.join(home, 'Library/Logs/BrowserMesh') },
    ...unixIpc,
    ...psProcs(),

    chromePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    dailyUserDataDir: path.join(home, 'Library/Application Support/Google/Chrome'),
    launchDaily: () => execFileSync('/usr/bin/open', ['-a', 'Google Chrome']),

    // 原生对话框: 没有「辅助功能」授权的进程点不了它; 远程桌面(ARD 等)的用户也能点
    confirmMode: () => ({ available: true, agentProof: true, how: 'macOS 原生对话框(需要「辅助功能」授权的进程才能点)' }),
    confirm(title, detail, timeoutS) {
      const script = `display dialog "${q(detail)}\n\n(${timeoutS} 秒不处理视为拒绝)" with title "Browser Mesh · ${q(title)}" buttons {"拒绝", "批准"} default button "拒绝" cancel button "拒绝" with icon caution giving up after ${timeoutS}`;
      return run('/usr/bin/osascript', ['-e', script], { timeout: (timeoutS + 10) * 1000 }).then((out) => {
        const s = out.toString();
        if (/gave up:true/.test(s)) return { ok: false, why: `${timeoutS} 秒没人处理` };
        return /button returned:批准/.test(s) ? { ok: true } : { ok: false, why: '人点了拒绝' };
      }, (err) => ({ ok: false, why: /-128|User canceled/i.test(String(err.message) + (err.stdout || '')) ? '人点了拒绝' : `对话框没弹成功或被关掉(${String(err.message).split('\n')[0]})` }));
    },

    clipboardRead: async ({ testName } = {}) => (testName
      ? (await jxaPb(testName, "const s = pb.stringForType($.NSPasteboardTypeString); s.isNil() ? '' : s.js")).toString('utf8').replace(/\n$/, '')
      : (await sh('/usr/bin/pbpaste', [])).toString('utf8')),
    clipboardWrite: (text, { testName } = {}) => (testName
      ? jxaPb(testName, `pb.clearContents; pb.setStringForType(${JSON.stringify(String(text))}, $.NSPasteboardTypeString); ''`)
      : sh('/usr/bin/pbcopy', [], Buffer.from(String(text), 'utf8'))),

    // 屏幕锁着没有(ioreg 读登录会话的 CGSSessionScreenIsLocked; 读不到按没锁算, 由后面的操作自己报错)
    async screenLocked() {
      try { return /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test((await sh('/usr/sbin/ioreg', ['-n', 'Root', '-d1'])).toString()); } catch { return false; }
    },
    // 只查不申请: CGPreflightScreenCaptureAccess 不会弹系统授权框(CGRequestScreenCaptureAccess 才会, 这里不用)
    async screenAccess() {
      try {
        const out = await sh('/usr/bin/osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("CoreGraphics"); ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]); $.CGPreflightScreenCaptureAccess()']);
        return out.toString().trim() === 'true';
      } catch { return false; }
    },
    screenHelp: (label) => `没有「屏幕录制」授权。请在 系统设置 → 隐私与安全性 → 屏幕与系统录音 里给运行 daemon 的 node 打开权限, 然后重启 daemon(launchctl kickstart -k gui/$(id -u)/${label})。Browser Mesh 不会主动弹出系统授权框`,
    // 截到 file(调用方负责删)
    screenshot: (file, { display } = {}) => sh('/usr/sbin/screencapture', ['-x', '-t', 'png', ...(display ? ['-D', String(display)] : []), file]),

    // NM: manifest 写进目标 profile 的 user-data-dir; host 是 sh 包装脚本
    writeNmWrapper: writeShWrapper,
    nmHostBin,
    registerNm: (host, manifest, { profileDir }) => writeProfileNm(profileDir, host, manifest),
    unregisterNm: (host, { profileDir }) => removeProfileNm(profileDir, host),

    service: {
      kind: 'launchd',
      restartHint: (label) => `launchctl kickstart gui/$(id -u)/${label}`,
    },
    installHint: 'scripts/install.sh',
    // 操作 Chrome 自身界面的 UI 助手(独立程序, 只有它有辅助功能授权; packages/ui-helper/macos)
    uiHelper: { available: true, how: 'AX 助手 BrowserMeshUIHelper.app(scripts/install-ui-helper.sh)' },
  };
}
