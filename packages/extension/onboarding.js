// 安装引导页: 按操作系统给安装命令和检查清单, 每秒问 service worker 连接状态, 连上后切到「下一步」
// 只显示命令让人自己运行, 不下载、不执行任何东西(扩展本来也做不到)
const $ = (id) => document.getElementById(id);
const REPO = 'https://github.com/nicgzlfly/browser-mesh.git';
const OS = {
  mac: {
    name: 'macOS',
    cmd: `git clone ${REPO}\ncd browser-mesh\nnpm ci\nscripts/install.sh --chrome`,
    restart: 'launchctl kickstart -k gui/$(id -u)/dev.browsermesh.daemon',
    mcp: 'claude mcp add browser-mesh -- node "$PWD/packages/daemon/mcp-stdio.mjs"',
    chrome: '/Applications/Google Chrome.app',
  },
  linux: {
    name: 'Linux',
    cmd: `git clone ${REPO}\ncd browser-mesh\nnpm ci\nnode scripts/install.mjs --chrome`,
    restart: 'systemctl --user restart dev.browsermesh.daemon',
    mcp: 'claude mcp add browser-mesh -- node "$PWD/packages/daemon/mcp-stdio.mjs"',
    chrome: '/opt/google/chrome/chrome(或 PATH 里的 google-chrome)',
    extra: '图形桌面会话(Wayland 下确认框用 zenity / kdialog; X11 下提升权限默认拒绝)',
  },
  win: {
    name: 'Windows(预览)· PowerShell',
    cmd: `git clone ${REPO}\ncd browser-mesh\nnpm ci\nnode scripts\\install.mjs --chrome`,
    restart: 'schtasks /Run /TN "BrowserMesh\\dev.browsermesh.daemon"',
    mcp: 'claude mcp add browser-mesh -- node "$PWD\\packages\\daemon\\mcp-stdio.mjs"',
    chrome: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    extra: '已设置 Windows Hello(PIN / 指纹 / 人脸): 提升权限的确认靠它, 没有就一律拒绝',
  },
};

const STATES = {
  connecting: ['', '正在检测…', ''],
  missing: ['bad', '还没安装: 这台电脑上没有注册 Browser Mesh 的本机程序', '按下面的步骤安装; 装好后本页会自动变成「已连接」。'],
  broken: ['bad', '装了, 但本机程序启动后立刻退出了', ''],
  waiting: ['bad', '装了, 但 daemon 没在运行', ''],
  connected: ['ok', '已连接 daemon', '安装完成。'],
};

let os = null;
function setup(o) {
  os = OS[o] || OS.linux;
  $('osname').textContent = `· ${os.name}`;
  $('cmd').textContent = os.cmd;
  $('mcp').textContent = os.mcp;
  $('cmdnote').textContent = '--chrome 注册的是 Chrome 的默认用户数据目录; 这个 Chrome 如果是用 --user-data-dir 启动的, 把 --chrome 换成 --profile-dir <那个目录>。';
  const chrome = navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1];
  const items = [
    'Node.js ≥ 22.13: 终端里 <code>node -v</code> 看版本(没有就到 nodejs.org 装 LTS)',
    'git 和 npm: <code>git --version</code>、<code>npm -v</code>',
    `Google Chrome: 当前是 ${chrome || '未知版本'}; 安装位置通常是 <code>${os.chrome}</code>`,
    ...(os.extra ? [os.extra] : []),
  ];
  $('checks').innerHTML = items.map((x) => `<li>${x}</li>`).join('');
}

async function tick() {
  let s;
  try { s = await chrome.runtime.sendMessage({ type: 'onboarding_state' }); } catch { s = null; }
  if (!s) return;
  if (!os) setup(s.os);
  const [cls, text, help] = STATES[s.state] || STATES.connecting;
  $('statecard').className = `card ${cls}`;
  $('state').textContent = text;
  document.body.dataset.state = s.state;
  let h = help;
  if (s.state === 'waiting') h = `启动它: <code>${os.restart}</code>; 还不行就重新运行安装命令。`;
  if (s.state === 'broken') h = `Chrome 报告: <code>${String(s.error || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</code>。常见原因是 node 路径变了或 browser-mesh 目录被挪走 —— 在目录里重新运行安装命令。`;
  $('statehelp').innerHTML = h;
  $('install').hidden = s.state === 'connected';
  $('done').hidden = s.state !== 'connected';
}

for (const b of document.querySelectorAll('[data-copy]')) {
  b.addEventListener('click', async () => {
    await navigator.clipboard.writeText($(b.dataset.copy).textContent);
    b.textContent = '已复制'; setTimeout(() => { b.textContent = '复制'; }, 1500);
  });
}
$('support').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'support_open' }));
chrome.storage.local.get('onboardingDismissed').then((v) => { $('dismiss').checked = !!v.onboardingDismissed; });
$('dismiss').addEventListener('change', (e) => chrome.storage.local.set({ onboardingDismissed: e.target.checked }));
tick();
setInterval(tick, 1000);
