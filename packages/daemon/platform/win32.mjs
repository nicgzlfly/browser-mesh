// Windows: 登录任务托管(不用服务: 服务跑在 session 0, 弹不出确认框) / Windows Hello 确认 / 注册表 NM / PowerShell 剪贴板·截屏 / 命名管道
// 本实现只做过 mock 单测和代码审读, 没有在真机上跑过(见 docs/install.md)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';

const W = path.win32; // 从环境变量拼 Windows 默认路径用它; 对传入目录做文件操作用原生 path(在 Windows 上两者一致, 测试能在别的系统上跑)
const PS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];
// PowerShell 的输入输出一律 UTF-8(中文正文 / 剪贴板)
const UTF8 = '[Console]::InputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; ';
const NM_KEYS = ['HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts', 'HKCU\\Software\\Chromium\\NativeMessagingHosts'];

// Windows Hello(UserConsentVerifier): 要 PIN / 指纹 / 人脸, 同用户的别的程序代点不了。正文从 stdin 读, 不拼进脚本
export const HELLO_PS = `${UTF8}
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, $t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); [void]$task.Wait(-1); $task.Result }
$V = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType = WindowsRuntime]
$a = Await ($V::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])
if ("$a" -ne 'Available') { Write-Output "UNAVAILABLE:$a"; exit 3 }
$msg = [Console]::In.ReadToEnd()
$r = Await ($V::RequestVerificationAsync($msg)) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])
Write-Output "RESULT:$r"`;

// 普通对话框(只在宿主设 confirmFallback=dialog 时用): 缺省按钮是「否」, 置顶
export const DIALOG_PS = `${UTF8}
Add-Type -AssemblyName System.Windows.Forms
$lines = [Console]::In.ReadToEnd() -split "\`n", 2
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }
$r = [System.Windows.Forms.MessageBox]::Show($owner, $lines[1], $lines[0], 'YesNo', 'Warning', 'Button2')
Write-Output "RESULT:$r"`;

const SHOT_PS = `${UTF8}
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
$bmp.Save([Console]::In.ReadToEnd(), [System.Drawing.Imaging.ImageFormat]::Png)`;

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// cmd 里: 引号不能出现在路径里; % 要写成 %%
function cmdQuote(s) {
  if (/["\r\n]/.test(s)) throw new Error(`路径里不能有引号或换行: ${s}`);
  return `"${String(s).replace(/%/g, '%%')}"`;
}

function runInput(bin, args, input, timeout) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    const t = timeout ? setTimeout(() => p.kill(), timeout) : null;
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('exit', (code, sig) => { clearTimeout(t); resolve({ code, killed: !!sig, out, err }); });
    p.stdin.end(input);
  });
}

export default function win32({ env, home, exists = fs.existsSync, runSync = (bin, args) => execFileSync(bin, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }), runPs = (script, input, timeout) => runInput('powershell.exe', [...PS, script], input, timeout), ppid = process.ppid, pid = process.pid, alive = (p) => { try { process.kill(p, 0); return true; } catch (e) { return e.code === 'EPERM'; } } }) {
  const local = env.LOCALAPPDATA || W.join(home, 'AppData', 'Local');
  const dataHome = W.join(local, 'BrowserMesh');
  const CHROMES = [
    env.ProgramFiles && W.join(env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    env['ProgramFiles(x86)'] && W.join(env['ProgramFiles(x86)'], 'Google/Chrome/Application/chrome.exe'),
    W.join(local, 'Google/Chrome/Application/chrome.exe'),
  ].filter(Boolean);
  const chromePath = CHROMES.find((c) => exists(c)) || CHROMES[0];
  const psSync = (script) => runSync('powershell.exe', [...PS, script]).trim();
  // 交互式桌面 = 本进程 SessionId > 0(不是服务的 session 0)且 UserInteractive。不看 SESSIONNAME: 登录任务起的进程没有这个变量。查不到一律当不是(拒绝)
  let session;
  const desktop = () => {
    if (session) return session;
    try {
      const [id, ui] = psSync(`"$((Get-Process -Id ${Number(pid)}).SessionId)\`t$([Environment]::UserInteractive)"`).split('\t');
      if (!/^\d+$/.test(id)) return { ok: false, err: `输出看不懂: ${JSON.stringify(id)}` };
      session = { ok: Number(id) > 0 && ui === 'True', id: Number(id), ui };
    } catch (e) { return { ok: false, err: String(e.message || e).split('\n')[0] }; } // 查失败不缓存, 下次再查
    return session;
  };
  const notDesktop = () => {
    const d = desktop();
    return d.err ? `查不到 daemon 所在的会话(${d.err})` : `daemon 不在交互式桌面会话里(SessionId=${d.id}, UserInteractive=${d.ui})`;
  };
  const proc = (pid) => psSync(`$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; if ($p) { "$($p.ParentProcessId)\`t$($p.Name)\`t$($p.CommandLine)" }`).split('\t');
  const taskName = (label) => `BrowserMesh\\${label}`;
  // 登录任务: 登录时以本用户的交互式令牌运行(能弹确认框 / 能碰桌面窗口), 普通权限, 无运行时限, 退出后 1 分钟重启; 用 conhost --headless 不留控制台窗口
  const taskXml = (description, conhostArgs, workdir) => {
    const user = `${env.USERDOMAIN ? `${env.USERDOMAIN}\\` : ''}${env.USERNAME || ''}`;
    return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>${xml(description)}</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xml(user)}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
    <Hidden>true</Hidden>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>conhost.exe</Command><Arguments>${xml(conhostArgs)}</Arguments><WorkingDirectory>${xml(workdir)}</WorkingDirectory></Exec>
  </Actions>
</Task>
`;
  };
  const writeTask = (file, content) => fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, 'utf16le')])); // 任务计划程序要 UTF-16
  const taskOps = {
    install: (label, file) => [['schtasks', ['/Create', '/TN', taskName(label), '/XML', file, '/F']], ['schtasks', ['/Run', '/TN', taskName(label)]]],
    uninstall: (label) => [['schtasks', ['/End', '/TN', taskName(label)]], ['schtasks', ['/Delete', '/TN', taskName(label), '/F']]],
  };
  // 停掉登录任务起的进程。schtasks /End 只结束任务顶层的 conhost, 经 .cmd 包装起的 node / 助手不跟着退(Windows 真机实测),
  // 所以再按包装文件精确找: 进程名是 cmd.exe、/c 后面的脚本参数规范化后正好等于这个 .cmd, 加它的直接子进程。
  // 结束前逐个重查父进程和启动时间, 和快照一致才结束(PID 可能已被复用)。不带 /T: daemon 拉起的专用 Chrome 不受影响
  const winNorm = (p) => String(p).replace(/\//g, '\\').toLowerCase();
  const cmdScript = (args) => { const m = String(args).match(/\s\/c\s+(.*)$/i); return m ? m[1].trim().replace(/^"(.*)"$/, '$1') : null; };
  const stopTask = (label, wrapper) => {
    try { runSync('schtasks', ['/End', '/TN', taskName(label)]); } catch {}
    let rows = [];
    try {
      rows = psSync('Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)`t$(if ($_.CreationDate) { $_.CreationDate.Ticks })`t$($_.CommandLine)" }')
        .split(/\r?\n/).map((l) => l.split('\t')).filter(([p, pp, , , a]) => /^\d+$/.test(p) && /^\d+$/.test(pp) && a).map(([p, pp, name, born, a]) => ({ pid: Number(p), ppid: Number(pp), name, born, args: a }));
    } catch {}
    const w = winNorm(wrapper);
    const cmds = new Set(rows.filter((r) => /^cmd\.exe$/i.test(r.name) && winNorm(cmdScript(r.args) ?? '') === w).map((r) => r.pid));
    const same = (r) => { try { const [pp, born] = psSync(`$p = Get-CimInstance Win32_Process -Filter "ProcessId=${r.pid}"; if ($p) { "$($p.ParentProcessId)\`t$(if ($p.CreationDate) { $p.CreationDate.Ticks })" }`).split('\t'); return Number(pp) === r.ppid && born === r.born; } catch { return false; } };
    const killed = [];
    for (const r of [...rows.filter((r) => cmds.has(r.ppid)), ...rows.filter((r) => cmds.has(r.pid))]) {
      if (!same(r)) continue;
      try { runSync('taskkill', ['/PID', String(r.pid), '/F']); killed.push(r.pid); } catch {}
    }
    return killed;
  };
  const daemonWrapper = (bmHome) => path.join(bmHome, 'bin', 'browsermesh-daemon.cmd');
  const helperWrapper = (bmHome) => path.join(bmHome, 'bin', 'browsermesh-ui-helper.cmd');

  return {
    name: 'win32',
    dirs: { home: dataHome, logs: W.join(dataHome, 'Logs') },
    // 命名管道: 名字带一个只存在本用户数据目录里的随机 id —— 别的用户读不到它, 就没法抢先建同名管道冒充 daemon
    ipcPath(runDir, name) {
      const f = path.join(runDir, 'pipe.id');
      let id;
      try { id = fs.readFileSync(f, 'utf8').trim(); } catch {}
      if (!/^[0-9a-f]{32}$/.test(id || '')) { fs.mkdirSync(runDir, { recursive: true }); id = crypto.randomBytes(16).toString('hex'); fs.writeFileSync(f, id); }
      return `\\\\.\\pipe\\browsermesh-${id}-${name}`;
    },
    beforeListen() {},
    afterListen() {},
    // 登录任务里(conhost → cmd 包装 → node): /End 只结束 conhost, node 成了孤儿也不会自己退。daemon 盯着这两层, 任一没了就退出(UI 助手同样, 见 Rules.LauncherDepth)
    watchLauncher(onGone, intervalMs = 5000) {
      if (env.BM_LAUNCHER !== 'task') return null;
      const watch = [ppid];
      try { const [up] = proc(ppid); if (/^\d+$/.test(up) && /^conhost\.exe$/i.test(proc(Number(up))[1] || '')) watch.push(Number(up)); } catch {}
      const check = () => { const gone = watch.find((p) => !alive(p)); if (gone) { clearInterval(t); onGone(gone); } return gone; };
      const t = setInterval(check, intervalMs); t.unref?.();
      return { watch, check, stop: () => clearInterval(t) };
    },

    procArgs(pid) { try { return proc(pid)[2] || null; } catch { return null; } },
    listProcs() {
      const out = psSync('Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }');
      return out.split(/\r?\n/).map((l) => l.split('\t')).filter(([p, a]) => /^\d+$/.test(p) && a).map(([p, a]) => ({ pid: Number(p), args: a }));
    },
    // NM host 是 .cmd, Chrome 经 cmd.exe 拉起它: stub 的父进程是 cmd.exe, 再上一层才是 Chrome 主进程
    chromePidOfStub() {
      try {
        const [parent, name] = proc(ppid);
        return /^cmd\.exe$/i.test(name) && /^\d+$/.test(parent) ? Number(parent) : ppid;
      } catch { return ppid; }
    },

    chromePath,
    dailyUserDataDir: W.join(local, 'Google/Chrome/User Data'),
    launchDaily: (chrome = chromePath) => { spawn(chrome, [], { detached: true, stdio: 'ignore' }).unref(); },

    confirmMode: () => (desktop().ok
      ? { available: true, agentProof: true, how: 'Windows Hello 验证(PIN / 指纹 / 人脸)' }
      : { available: false, agentProof: false, how: `${notDesktop()}; daemon 要以登录任务运行, 不能是 Windows 服务` }),
    // Hello 不可用时: 宿主设了 confirmFallback=dialog 才退回普通对话框(同用户的程序能代点), 否则拒绝
    async confirm(title, detail, timeoutS, { fallback } = {}) {
      const ms = timeoutS * 1000;
      const text = `Browser Mesh · ${title}\n${detail}\n\n验证身份 = 批准; 取消 = 拒绝(${timeoutS} 秒不处理视为拒绝)`;
      const h = await runPs(HELLO_PS, text, ms);
      if (h.killed) return { ok: false, why: `${timeoutS} 秒没人处理` };
      const res = h.out.match(/RESULT:(\w+)/)?.[1];
      if (res) return res === 'Verified' ? { ok: true } : { ok: false, why: res === 'Canceled' ? '人点了取消' : `Windows Hello: ${res}` };
      const unavailable = h.out.match(/UNAVAILABLE:(\w+)/)?.[1];
      if (!unavailable) return { ok: false, why: `确认框没弹成功(${(h.err || `退出码 ${h.code}`).trim().split('\n')[0]})` };
      if (fallback !== 'dialog') return { ok: false, why: `这台机器没有可用的 Windows Hello(${unavailable}); 普通对话框同用户的程序能代点, 默认不用。确需使用请在 config.json 设 "confirmFallback": "dialog"(风险见 docs/security.md)` };
      const d = await runPs(DIALOG_PS, text, ms);
      if (d.killed) return { ok: false, why: `${timeoutS} 秒没人处理` };
      const r = d.out.match(/RESULT:(\w+)/)?.[1];
      return r === 'Yes' ? { ok: true } : { ok: false, why: r ? '人点了拒绝' : `对话框没弹成功(${(d.err || `退出码 ${d.code}`).trim().split('\n')[0]})` };
    },

    // Windows 没有私有剪贴板, 测试模式不支持(避免测试碰用户剪贴板)
    async clipboardRead({ testName } = {}) {
      if (testName) throw new Error('Windows 上没有私有剪贴板, 测试模式不支持');
      const r = await runPs(`${UTF8}Get-Clipboard -Raw`, '', 15000);
      if (r.code) throw new Error(r.err.trim() || `退出码 ${r.code}`);
      return r.out.replace(/\r?\n$/, '');
    },
    async clipboardWrite(text, { testName } = {}) {
      if (testName) throw new Error('Windows 上没有私有剪贴板, 测试模式不支持');
      const r = await runPs(`${UTF8}Set-Clipboard -Value ([Console]::In.ReadToEnd())`, String(text), 15000);
      if (r.code) throw new Error(r.err.trim() || `退出码 ${r.code}`);
    },

    // Windows 截屏不需要系统授权, 只要在交互式桌面会话里
    screenAccess: async () => desktop().ok,
    screenHelp: () => `${notDesktop()}, 截不到屏幕(以 Windows 服务运行或用户没登录); 请用 scripts/install.mjs 装成登录任务`,
    async screenshot(file) {
      const r = await runPs(SHOT_PS, file, 15000);
      if (r.code) throw new Error(r.err.trim() || `退出码 ${r.code}`);
    },

    writeNmWrapper(binDir, { node, stub, bmHome }) {
      const f = path.join(binDir, 'browsermesh-nm-host.cmd');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(f, ['@echo off', `set "BM_HOME=${String(bmHome).replace(/%/g, '%%')}"`, `${cmdQuote(node)} ${cmdQuote(stub)} %*`, ''].join('\r\n'));
      return f;
    },
    nmHostBin: (binDir) => path.join(binDir, 'browsermesh-nm-host.cmd'),
    // Chrome 在 Windows 只从注册表找 NM host(与 profile / user-data-dir 无关): 值指向 manifest 文件
    registerNm(host, manifest, { bmHome }) {
      const f = path.join(bmHome, 'nm', `${host}.json`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify(manifest, null, 2) + '\n');
      for (const k of NM_KEYS) runSync('reg', ['add', `${k}\\${host}`, '/ve', '/t', 'REG_SZ', '/d', f, '/f']);
      return f;
    },
    unregisterNm(host, { bmHome }) {
      let hit = false;
      for (const k of NM_KEYS) { try { runSync('reg', ['delete', `${k}\\${host}`, '/f']); hit = true; } catch {} }
      const f = path.join(bmHome, 'nm', `${host}.json`);
      try { fs.unlinkSync(f); hit = true; } catch {}
      return hit ? f : null;
    },

    service: {
      kind: 'scheduled-task',
      file: (label) => W.join(dataHome, `task-${label}.xml`),
      write: writeTask,
      render({ label, node, daemon, repo, bmHome, logs }) {
        const wrapper = daemonWrapper(bmHome);
        fs.mkdirSync(path.dirname(wrapper), { recursive: true });
        fs.writeFileSync(wrapper, ['@echo off', `set "BM_HOME=${String(bmHome).replace(/%/g, '%%')}"`, `set "BM_LOGS=${String(logs).replace(/%/g, '%%')}"`, 'set "BM_LAUNCHER=task"',
          `${cmdQuote(node)} ${cmdQuote(daemon)} >> ${cmdQuote(path.join(logs, 'daemon.out.log'))} 2>> ${cmdQuote(path.join(logs, 'daemon.err.log'))}`, ''].join('\r\n'));
        return taskXml(`Browser Mesh daemon (${label})`, `--headless cmd.exe /c ${cmdQuote(wrapper)}`, repo);
      },
      ...taskOps,
      stop: (label, { bmHome }) => stopTask(label, daemonWrapper(bmHome)),
      restartHint: (label) => `schtasks /End /TN "${taskName(label)}" 然后 schtasks /Run /TN "${taskName(label)}"`,
    },
    installHint: 'node scripts\\install.mjs',
    // 没有 TCC 式授权: 同用户的程序本来都能经 UIA 操作窗口, 助手靠自己的调用方核对和硬拒名单只给 agent 语义化动作; 安全底线是 Windows Hello 确认门
    uiHelper: {
      available: true, how: 'UIA 助手 BrowserMeshUIHelper.exe(node scripts/install-ui-helper.mjs; 真机未测)',
      // 助手自己的登录任务 BrowserMesh\<label>.ui: 和 daemon 一样跑在登录会话里(UIA 要碰得到桌面窗口); 助手按 pid 文件 + 命令行认 daemon, 先后启动都行
      service: {
        file: (label) => W.join(dataHome, `task-${label}.ui.xml`),
        write: writeTask,
        // 和 daemon 一样经 .cmd 包装启动: cmdQuote 的 %% 只在批处理文件里还原成 %, 直接 cmd /c 不会
        render({ label, exe, pipe, pidFile, daemon, logs, bmHome }) {
          const wrapper = helperWrapper(bmHome);
          fs.mkdirSync(path.dirname(wrapper), { recursive: true });
          fs.writeFileSync(wrapper, ['@echo off', 'set "BM_LAUNCHER=task"', `${cmdQuote(exe)} --serve ${cmdQuote(pipe)} --daemon-pid-file ${cmdQuote(pidFile)} --daemon-script ${cmdQuote(daemon)} >> ${cmdQuote(path.join(logs, 'ui-helper.out.log'))} 2>> ${cmdQuote(path.join(logs, 'ui-helper.err.log'))}`, ''].join('\r\n'));
          return taskXml(`Browser Mesh UI helper (${label})`, `--headless cmd.exe /c ${cmdQuote(wrapper)}`, W.dirname(exe));
        },
        install: (label, file) => taskOps.install(`${label}.ui`, file),
        uninstall: (label) => taskOps.uninstall(`${label}.ui`),
        stop: (label, { bmHome }) => stopTask(`${label}.ui`, helperWrapper(bmHome)),
      },
    },
  };
}
