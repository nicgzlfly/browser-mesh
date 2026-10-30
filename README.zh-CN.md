# Browser Mesh

**浏览器层面的 Computer Use：** 让 AI agent 在真实的 Chrome 里干活——就是你已经登录的那个，或者单独的一个——每个网站、每项权限都由你掌控。

[English](README.md)

1. **浏览器层面的 Computer Use。** agent 不只读写网页内容，还能处理 Chrome 自身的界面——「保存密码」气泡、网站权限请求、下载、HTTP 登录框、账号选择——就在你平时用、已登录的 Chrome 里。因为只管浏览器，控制比通用 computer use 更细：按网站和 scope 授权，提升权限要人确认，一键急停，本地审计日志，已保存的密码 agent 能用但看不到。
2. **跨设备的浏览器组网。** Tailscale 网络里任一设备上的 agent 可以控制另一台设备的浏览器。设备身份用 `tailscale whois` 认，授权按设备给，设备第一次接入要被控端的主人批准。
3. **远程协助（一步步演示给对方看）。** 对方只装扩展：端到端加密的中继只在协助期间在你电脑上打开，对方全程看得见，危险步骤由对方自己确认，会话有时限。

> **状态：** 早期版本（0.1.1）。宿主支持 macOS、Linux 和 Windows（Windows 属于预览：核心宿主功能已在一台真实 Windows 笔记本上跑通），见下表和 [docs/install.md](docs/install.md#windows)。已支持基于 Tailscale 的跨设备控制（[docs/networking.md](docs/networking.md)），测过单机双实例和 Mac 控制 Windows 宿主。任何设备也可以只装[控制端](docs/networking.md#controlling-from-windows--linux)来控制宿主上的浏览器。

## 工作原理

**① 同一台电脑。** 每次工具调用在到达浏览器之前都在 daemon 里过同样几道检查；提升权限的操作还要人在宿主上确认——agent 自己答不了这个确认。

```mermaid
flowchart LR
  agent["AI agent<br/>Claude Code、Codex 等"]
  subgraph host["宿主电脑"]
    daemon["daemon<br/>🛑 急停<br/>🔑 授权与 scope<br/>🌐 站点策略<br/>📝 审计日志"]
    confirm["✋ 人工确认<br/>macOS 对话框 · Windows Hello · zenity / kdialog"]
    helper["界面助手（可选）<br/>Chrome 自身的气泡和提示"]
    stub["Native Messaging 程序"]
    subgraph chrome["Chrome"]
      ext["Browser Mesh 扩展<br/>chrome.debugger"]
      tabs["你的 tab"]
    end
  end
  agent -- "MCP：stdio，或 127.0.0.1 上的 HTTP" --> daemon
  daemon <--> stub <--> ext --> tabs
  daemon -- "提升权限" --> confirm
  daemon --> helper -.-> chrome
  daemon -. "专用 profile：经 --remote-debugging-pipe<br/>启动 / 关闭" .-> chrome
```

**② 跨设备。** 控制端只需要一个很小的控制端程序（或完整安装）；每台设备能做什么由被控端决定。

```mermaid
flowchart LR
  subgraph laptop["另一台设备"]
    a2["AI agent"] -- "MCP" --> m2["mesh-client"]
  end
  subgraph home["宿主电脑"]
    d2["daemon<br/>🔍 设备身份 = tailscale whois<br/>✋ 第一次接入要批准<br/>🔑 授权按设备<br/>🛑 急停 · 📝 审计"]
    c2["Chrome"]
  end
  m2 -- "只走 Tailscale，端口 47800" --> d2 --> c2
```

**③ 远程协助。** 对方电脑上除了扩展什么都不装，中继只看得到密文。

```mermaid
flowchart LR
  subgraph you["你的电脑"]
    a3["你的 agent"] --> d3["你的 daemon"]
    r3["中继<br/>只在协助期间打开<br/>只转发密文"]
  end
  subgraph them["对方的电脑"]
    e3["只装扩展<br/>✋ 电话里核对校验码<br/>✋ 对方点「允许」· 危险步骤自己确认<br/>⏱ 有时限 · 🛑 随时停止"]
    c3["对方的 Chrome"]
  end
  d3 -- "端到端加密" --> r3
  e3 -- "端到端加密" --> r3
  e3 --> c3
```

详见（英文）：[架构](docs/architecture.md)、[跨设备](docs/networking.md)、[远程协助](docs/remote-support.md)、[安全模型](docs/security.md)。

## 平台与验证情况

| 宿主 | 已验证 | 发布前的限制 |
|---|---|---|
| macOS | 浏览器控制与扩展（屏幕解锁和锁屏时都测过）；原生确认框；可选的界面助手在 Chrome 156 **中文**界面上（保存密码气泡、网站权限，包括定位） | 界面助手的英文按钮文字没在 macOS 上见过（在 Windows 上见过）；只提供[安装文档](docs/install.md#browser-ui-helper)里列出的固定动作 |
| Linux | Debian 容器 + Xvfb：安装 / 卸载、daemon、Native Messaging 链路、确认门、剪贴板和截屏 | 没有在 Linux 上跑过带扩展的 Chrome；X11 下提升权限的操作默认拒绝 |
| Windows | 真实 Windows 笔记本 + Chrome：安装（登录任务、Native Messaging 注册）；Windows Hello 确认门；本机控制专用 profile（新建 tab、导航、快照、查找、读文本、中文输入和点击、截图、急停及用 Windows Hello 解除）；Mac 经[控制端](docs/networking.md#controlling-from-windows--linux)控制（列出 / 新建 / 关闭 tab、读文本、截图；首次接入用 Windows Hello 批准）；结束登录任务（`schtasks /End`）、重新启动、在 daemon 运行时覆盖安装。GitHub Actions `windows-latest`：全部单测、界面助手端到端 25/25（runner 自带的**英文** Chrome） | 预览功能。还没在真机上跑过：界面助手、卸载、Windows 作控制端、日常 Chrome profile + 扩展、剪贴板和整屏截图 |

以上是实现和测试现状，不是安全审计结论，也不表示各平台都已可用于生产。

## 已知限制

- Chrome 自身界面（`browser_ui`，默认关闭）：能处理保存密码气泡和网站权限请求；不能取消打印对话框、不能在自动填充下拉里挑选多个已存账号、不能在危险下载上点「保留」，原因见 [install.md](docs/install.md#known-limitations-of-the-ui-helper)。
- macOS 锁屏时网页操作照常可用，但 `browser_ui`、整屏截图和确认框不可用，见 [install.md](docs/install.md#when-the-screen-is-locked-macos)。
- Linux 还没有界面助手。

## 能做什么

- **MCP 服务**（stdio，以及只绑 `127.0.0.1` 的 Streamable HTTP），提供约 40 个浏览器工具：tab 管理、导航、带元素 ref 的无障碍树快照、截图、点击 / 输入 / 填表 / 按键 / 滚动 / 悬停、执行 JS、处理对话框、读 console、浏览器启停和窗口管理。
- **可以直接用你的日常 Chrome**：走 MV3 扩展 + Native Messaging + `chrome.debugger`（Chrome 136 起默认 profile 不允许远程调试参数，这是唯一的路）；也可以用 daemon 通过 `--remote-debugging-pipe` 拉起的**专用 profile**。任何情况下都不使用 `--remote-debugging-port`。
- **看得见、随时能打断**：被控的 tab 有黄色边框、带动画的虚拟光标和状态标签。**让位模式**下你一点击或按键，agent 立刻暂停；点一下「交还」再继续。无人值守时可改用**锁定模式**：被控页面挡住你的点击和按键，页面上的「接管」随时可以拿回控制。
- **授权与 scope**：每个工具属于一个 scope（`read`、`act`、`storage`、`browser_admin`、`settings`、`system`、`cdp_raw`），agent 只能用授权范围内的工具，需要更多权限时可以申请，等你批准。
- **站点策略**：按域名设 `allow` / `read_only` / `deny`。密码管理器、支付后台、账号安全设置页默认只读；地区性的预设（银行、券商、支付）按需启用。
- **人工确认门**：解除急停、签发或批准授权、放宽站点规则、允许 agent 关闭 / 重启日常 Chrome，这些操作都必须由人在宿主上确认（macOS 原生对话框、Windows 上的 Windows Hello），光靠命令行做不到。
- **设置与系统能力**（默认关闭）：代理、隐私、字体、站点权限以及任意 `chrome://settings` 偏好，修改可回滚；企业策略导出给管理员安装；开放目录里的文件、剪贴板、整屏截图——见 [docs/settings.md](docs/settings.md)。
- **跨设备、帮别人**：从 Tailscale 网络里的另一台设备控制 Mac 上的浏览器（[docs/networking.md](docs/networking.md)），或者帮网络外只装了扩展的人，经按需开启、端到端加密的中继（[docs/remote-support.md](docs/remote-support.md)）。
- **急停和审计**：一个按钮在毫秒级断开全部控制；每个动作都写进本地 SQLite 审计日志（输入的文字只记录长度）。

## 快速开始

需要：Google Chrome、Node.js ≥ 22.13、npm，以及受支持宿主上的交互式桌面会话。下面的安装脚本是 **macOS** 的；**Linux** 上 `npm install` 后用 `node scripts/install.mjs --chrome`，**Windows（预览）** 上在 PowerShell 里用 `node scripts\install.mjs --chrome`。详见[安装文档](docs/install.md)。

```bash
git clone <本仓库> browser-mesh && cd browser-mesh
npm install
scripts/install.sh --chrome          # 注册 Native Messaging host 和 daemon 的 LaunchAgent
```

然后在 Chrome 里打开 `chrome://extensions`，打开「开发者模式」，点「加载已解压的扩展程序」，选择 `packages/extension`。

把 MCP 服务注册给你的 agent，以 Claude Code 为例：

```bash
claude mcp add browser-mesh -- node "$PWD/packages/daemon/mcp-stdio.mjs"
# 或者用 HTTP:
claude mcp add --transport http browser-mesh http://127.0.0.1:47801/mcp
```

确认连上了：`node packages/daemon/cli.mjs status`，或者打开 <http://127.0.0.1:47801/status>。

不想让 agent 碰你的日常 profile？那就别在日常 Chrome 里装扩展，让 agent 调 `browser_launch`：它会在 `~/Library/Application Support/BrowserMesh/profiles/` 下启动一个专用 profile（需要 `browser_admin` scope，你批准一次即可）。

## 文档（英文）

- [安装与配置](docs/install.md)
- [架构](docs/architecture.md)
- [MCP 工具参考](docs/tools.md)
- [安全模型与限制](docs/security.md)：把日常 profile 接进来之前请先读这篇
- [Chrome 技术备忘](docs/chrome-notes.md)：Chrome 136+ 对自动化允许什么、禁止什么
- [FAQ](docs/faq.md)

## 卸载

```bash
scripts/uninstall.sh           # 保留数据（审计日志、授权、配置）
scripts/uninstall.sh --purge   # 全部删除
```

扩展请在 `chrome://extensions` 里手动移除。

Linux 和 Windows 上用 `node scripts/uninstall.mjs`（Windows 可写反斜杠），`--purge` 同样会删除运行数据，需要的先备份。

## 许可

[MIT](LICENSE)，Copyright (c) 2026 nicgzlfly。运行时依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。安全问题请私下报告，见 [SECURITY.md](SECURITY.md)。变更记录：[CHANGELOG.md](CHANGELOG.md)；参与贡献：[CONTRIBUTING.md](CONTRIBUTING.md)。
