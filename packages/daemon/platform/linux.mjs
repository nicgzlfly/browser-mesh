// Linux: systemd --user 托管 / zenity·kdialog 确认框(只在 Wayland 下算 agent 点不到) / wl-clipboard·xclip / grim·import
// 进程查询读 /proc(精简发行版可能没有 ps)
import fs from 'node:fs';
import { posix as path } from 'node:path'; // 拼的都是 Linux 路径: 用 posix, 单测在 Windows 上跑也一致(对应 win32.mjs 的 path.win32)
import { spawn } from 'node:child_process';
import { unixIpc, writeShWrapper, nmHostBin, writeProfileNm, removeProfileNm } from './unix.mjs';

const CHROMES = ['/opt/google/chrome/chrome', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/lib/chromium/chromium', '/usr/lib/chromium-browser/chromium-browser', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
const BIN_DIRS = ['/usr/local/bin', '/usr/bin', '/bin'];

// 往 stdin 写完就等它退出; xclip / wl-copy 会 fork 一个后台进程继续持有剪贴板, 它的 stdout 不能接到我们这边, 否则一直等不到 EOF
function spawnInput(bin, args, input, env) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { env, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve(Buffer.alloc(0)) : reject(new Error(err.trim() || `${bin} 退出码 ${code}`))));
    p.stdin.end(input);
  });
}

export default function linux({ env, home, run, exists = fs.existsSync, input = spawnInput, procRoot = '/proc' }) {
  const which = (name) => BIN_DIRS.map((d) => path.join(d, name)).find((f) => exists(f)) || null;
  const xdg = (k, d) => env[k] || path.join(home, d);
  const session = env.WAYLAND_DISPLAY ? 'wayland' : env.DISPLAY ? 'x11' : null;
  const ENV = { ...env, LANG: env.LANG || 'C.UTF-8', LC_ALL: env.LC_ALL || 'C.UTF-8' };
  const chromePath = CHROMES.find((c) => exists(c)) || '/usr/bin/google-chrome';
  const chromium = /chromium/.test(chromePath);

  // Wayland 下强制对话框用原生 Wayland 后端: 走 XWayland 的话别的 X 客户端又能往里注入点击了
  const dialog = () => {
    const z = which('zenity'), k = which('kdialog');
    if (z) return { kind: 'zenity', bin: z, env: session === 'wayland' ? { ...ENV, GDK_BACKEND: 'wayland' } : ENV };
    if (k) return { kind: 'kdialog', bin: k, env: session === 'wayland' ? { ...ENV, QT_QPA_PLATFORM: 'wayland' } : ENV };
    return null;
  };

  const readCmdline = (pid) => {
    try { return fs.readFileSync(path.join(procRoot, String(pid), 'cmdline'), 'utf8').replace(/\0+$/, '').split('\0').join(' '); } catch { return null; }
  };

  return {
    name: 'linux',
    dirs: { home: path.join(xdg('XDG_DATA_HOME', '.local/share'), 'browsermesh'), logs: path.join(xdg('XDG_STATE_HOME', '.local/state'), 'browsermesh', 'logs') },
    ...unixIpc,

    procArgs: (pid) => readCmdline(pid),
    listProcs() {
      let ids = [];
      try { ids = fs.readdirSync(procRoot).filter((n) => /^\d+$/.test(n)); } catch {}
      return ids.map((n) => ({ pid: Number(n), args: readCmdline(n) })).filter((p) => p.args);
    },
    chromePidOfStub: () => process.ppid, // 包装脚本是 sh + exec

    chromePath,
    dailyUserDataDir: path.join(xdg('XDG_CONFIG_HOME', '.config'), chromium ? 'chromium' : 'google-chrome'),
    launchDaily: (chrome = chromePath) => { spawn(chrome, [], { detached: true, stdio: 'ignore', env: ENV }).unref(); },

    session,
    confirmMode() {
      const d = dialog();
      if (!session) return { available: false, agentProof: false, how: '没有图形会话(DISPLAY / WAYLAND_DISPLAY 都没设; systemd --user 服务要从桌面会话继承这两个变量)' };
      if (!d) return { available: false, agentProof: false, how: '没装 zenity 或 kdialog' };
      return session === 'wayland'
        ? { available: true, agentProof: true, how: `Wayland 下的 ${d.kind} 对话框(别的程序不能往里注入输入)` }
        : { available: true, agentProof: false, how: `X11 下的 ${d.kind} 对话框(任何 X 客户端都能经 XTest 代点)` };
    },
    async confirm(title, detail, timeoutS) {
      const d = dialog();
      if (!d) return { ok: false, why: '没装 zenity 或 kdialog' };
      const text = `${detail}\n\n(${timeoutS} 秒不处理视为拒绝)`;
      const args = d.kind === 'zenity'
        ? ['--question', `--title=Browser Mesh · ${title}`, `--text=${text}`, '--no-markup', '--ok-label=批准', '--cancel-label=拒绝', '--default-cancel', `--timeout=${timeoutS}`, '--icon-name=dialog-warning']
        : ['--title', `Browser Mesh · ${title}`, '--warningyesno', text, '--yes-label', '批准', '--no-label', '拒绝'];
      try {
        await run(d.bin, args, { env: d.env, timeout: timeoutS * 1000 + 2000 });
        return { ok: true };
      } catch (e) {
        if (e.code === 1) return { ok: false, why: '人点了拒绝' };
        if (e.code === 5 || e.code === null || e.code === 'ETIMEDOUT') return { ok: false, why: `${timeoutS} 秒没人处理` }; // zenity 超时退出码 5; kdialog 没有超时, 被我们杀掉
        return { ok: false, why: `对话框没弹成功或被关掉(${String(e.message).split('\n')[0]})` };
      }
    },

    // 测试模式用 X11 的 SECONDARY 选区 / Wayland 的 primary, 不碰用户的剪贴板
    async clipboardRead({ testName } = {}) {
      if (session === 'wayland') return (await run(which('wl-paste') || 'wl-paste', ['--no-newline', ...(testName ? ['--primary'] : [])], { env: ENV })).toString('utf8');
      if (session === 'x11') return (await run(which('xclip') || 'xclip', ['-selection', testName ? 'secondary' : 'clipboard', '-o'], { env: ENV }).catch((e) => (/target STRING not available|no .*selection/i.test(e.message) ? Buffer.alloc(0) : Promise.reject(e)))).toString('utf8');
      throw new Error('没有图形会话, 没有剪贴板');
    },
    clipboardWrite(text, { testName } = {}) {
      const data = Buffer.from(String(text), 'utf8');
      if (session === 'wayland') return input(which('wl-copy') || 'wl-copy', testName ? ['--primary'] : [], data, ENV);
      if (session === 'x11') return input(which('xclip') || 'xclip', ['-selection', testName ? 'secondary' : 'clipboard', '-i'], data, ENV);
      return Promise.reject(new Error('没有图形会话, 没有剪贴板'));
    },

    // X11: ImageMagick import 截整个根窗口; Wayland: 只有 wlroots 系(sway 等)能用 grim, GNOME / KDE 要走桌面门户(每次弹框问用户), 不支持
    async screenAccess() {
      if (session === 'x11') return !!which('import');
      if (session === 'wayland') return !!which('grim');
      return false;
    },
    screenHelp: () => (session === 'wayland'
      ? '这个 Wayland 桌面不能后台截整屏: 只支持 wlroots 系(sway 等)并装 grim; GNOME / KDE 要经桌面门户逐次弹框授权, Browser Mesh 不触发'
      : session === 'x11' ? '整屏截图要 ImageMagick 的 import 命令(装 imagemagick)' : '没有图形会话, 不能截屏'),
    screenshot: (file) => (session === 'wayland' ? run(which('grim'), [file], { env: ENV }) : run(which('import'), ['-window', 'root', file], { env: ENV })),

    writeNmWrapper: writeShWrapper,
    nmHostBin,
    // Chrome / Chromium 在 Linux 也认 <user-data-dir>/NativeMessagingHosts/(日常 profile 就是 ~/.config/google-chrome)
    registerNm: (host, manifest, { profileDir }) => writeProfileNm(profileDir, host, manifest),
    unregisterNm: (host, { profileDir }) => removeProfileNm(profileDir, host),

    service: {
      kind: 'systemd-user',
      file: (label) => path.join(xdg('XDG_CONFIG_HOME', '.config'), 'systemd/user', `${label}.service`),
      // 跟着图形会话起停: 确认框 / 剪贴板 / 截图都要 DISPLAY 或 WAYLAND_DISPLAY(桌面环境会把它们导入 systemd --user)
      render({ label, node, daemon, repo, bmHome, logs }) {
        // systemd 会展开 % 说明符(所有这些字段)和 ExecStart 里的 $变量: 都按字面转义; 换行能塞进新指令, 直接拒
        if (!/^[A-Za-z0-9_.@-]+$/.test(String(label))) throw new Error(`服务名只能用字母数字和 _ . @ -: ${label}`);
        for (const v of [node, daemon, repo, bmHome, logs]) if (/[\r\n]/.test(String(v))) throw new Error(`路径里不能有换行: ${JSON.stringify(v)}`);
        const pct = (s) => String(s).replace(/%/g, '%%');
        const q = (s) => `"${pct(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
        const qx = (s) => q(s).replace(/\$/g, '$$$$');
        return [
          '[Unit]', `Description=Browser Mesh daemon (${label})`, 'PartOf=graphical-session.target', 'After=graphical-session.target', '',
          '[Service]', `ExecStart=${qx(node)} ${qx(daemon)}`, `WorkingDirectory=${q(repo)}`,
          `Environment=${q(`BM_HOME=${bmHome}`)} ${q(`BM_LOGS=${logs}`)} "LANG=C.UTF-8"`,
          'Restart=always', 'RestartSec=2',
          `StandardOutput=append:${pct(logs)}/daemon.out.log`, `StandardError=append:${pct(logs)}/daemon.err.log`, '',
          '[Install]', 'WantedBy=graphical-session.target', '',
        ].join('\n');
      },
      install: (label) => [['systemctl', ['--user', 'daemon-reload']], ['systemctl', ['--user', 'enable', `${label}.service`]], ['systemctl', ['--user', 'restart', `${label}.service`]]], // restart 而不是 --now: 覆盖安装时旧 daemon 在跑, --now 不会换成新的
      uninstall: (label) => [['systemctl', ['--user', 'disable', '--now', `${label}.service`]], ['systemctl', ['--user', 'daemon-reload']]],
      restartHint: (label) => `systemctl --user restart ${label}`,
    },
    installHint: 'scripts/install.mjs',
    uiHelper: { available: false, how: 'Linux 版(AT-SPI)还没实现; Wayland 下普通程序不能向别的窗口注入输入, 能做的只有读和按 AT-SPI 动作' },
  };
}
