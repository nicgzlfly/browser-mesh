# Installation & configuration

## Requirements

- macOS (Apple silicon or Intel), Linux (see [Linux](#linux)) or Windows (preview, see [Windows](#windows)).
- Google Chrome (stable). Other Chromium builds can work for the dedicated-profile mode via `chromePath`, but are untested.
- Node.js ≥ 22.13 (the daemon uses the built-in `node:sqlite`).

## Install

```bash
npm install
scripts/install.sh --chrome
```

`install.sh` is idempotent. It:

1. finds `node` (`--node PATH`, then `PATH`, Homebrew, `/usr/local`, Volta, nvm) and checks the version;
2. writes the extension's protocol file with your Native Messaging host name;
3. writes a small host wrapper to `$BM_HOME/bin/browsermesh-nm-host` (absolute paths — Chrome does not pass `PATH` to native hosts);
4. registers the Native Messaging manifest in the target Chrome user-data directory;
5. records what it installed in `$BM_HOME/install.json` (used by the daemon and by `uninstall.sh`);
6. installs and loads a LaunchAgent for the daemon (`RunAtLoad` + `KeepAlive`, logs in `~/Library/Logs/BrowserMesh/`).

Target profile — one of these is required, there is no default on purpose:

| Flag | Meaning |
|---|---|
| `--chrome` | Your normal Chrome (`~/Library/Application Support/Google/Chrome`) |
| `--profile-dir DIR` | Any other Chrome `--user-data-dir` (development / test instances) |

Other flags: `--no-launchd` (skip the LaunchAgent), `--launchd-dry-run` (write the plist to a temp file and lint it only).

Environment overrides:

| Variable | Default | |
|---|---|---|
| `BM_HOME` | `~/Library/Application Support/BrowserMesh` | data directory (audit DB, grants, config, sockets, dedicated profiles) |
| `BM_NM_HOST` | `dev.browsermesh` | Native Messaging host name |
| `BM_LABEL` | `dev.browsermesh.daemon` | LaunchAgent label |

After installing, load the extension: `chrome://extensions` → **Developer mode** → **Load unpacked** → `packages/extension`. The extension ID is fixed by the `key` in its manifest, so the Native Messaging manifest keeps working across reloads. If you fork the project and want a different ID, replace `key` in `packages/extension/manifest.json` and re-run `install.sh`.


### Setup page in the extension

If the extension cannot reach a daemon — nothing is installed, or the daemon is not running — it opens a setup page (`onboarding.html`) once per browser session: the install commands for your operating system with a copy button, a checklist (Node.js ≥ 22.13, git / npm, Chrome version and location; Windows Hello on Windows, a graphical session on Linux), and the connection status, which turns into the next steps as soon as the daemon answers. It tells apart "not installed" (no native messaging host registered), "installed but the host exits" and "installed but the daemon is not running", and shows the matching command. A Chrome extension cannot run programs or register a native messaging host, so the page only shows commands; it never downloads or runs anything. It does not open again after the first successful connection, or if you tick *don't open automatically* (for example when you only receive remote support). The popup has a *Setup guide…* button while disconnected.

### Not yet available

A signed installer, an npm package and a Chrome Web Store listing would make installation one step, but they involve paid signing certificates and publishing under an account, so they are planned rather than provided. Until then, install from a clone as above.

## Linux

```bash
npm install
node scripts/install.mjs --chrome        # or --profile-dir DIR
```

Same steps as on macOS, with Linux locations: data in `$XDG_DATA_HOME/browsermesh` (`~/.local/share/browsermesh`, mode 700), logs in `$XDG_STATE_HOME/browsermesh/logs`, the Native Messaging manifest in `<user-data-dir>/NativeMessagingHosts/` (`~/.config/google-chrome` for `--chrome`, `~/.config/chromium` for Chromium), and a `systemd --user` unit (`~/.config/systemd/user/<label>.service`, `WantedBy=graphical-session.target`, `Restart=always`). `--no-service` skips the unit, `--service-dry-run` only writes it to a temp file. Uninstall with `node scripts/uninstall.mjs [--purge [--yes]]`.

The daemon needs your desktop session's `DISPLAY` or `WAYLAND_DISPLAY` (desktop environments import them into `systemd --user`). What works depends on the session:

| | Wayland | X11 | no graphical session |
|---|---|---|---|
| confirmation dialog | zenity / kdialog (forced to the native Wayland backend) | **refused by default** — see [security.md](security.md#who-can-answer-the-dialog) | refused |
| clipboard (`system_clipboard`) | `wl-clipboard` | `xclip` | — |
| full-screen screenshot | `grim` (wlroots compositors such as sway only; GNOME / KDE need a portal prompt each time, not supported) | ImageMagick `import` | — |

Tested in a Debian container (Xvfb) with `e2e/linux.sh`: unit tests, install, daemon, the Native Messaging path, the confirmation gate, clipboard, screenshot and uninstall. Chrome with the extension has not been run on Linux yet.


## Windows

> **Status: preview, verified on one real machine.** On a Windows laptop with Chrome: installation (logon task, Native Messaging registration), the Windows Hello confirmation, local control of a dedicated profile (tabs, navigation, snapshots, find, text, Chinese typing and clicks, screenshots, emergency stop and lifting it), control from a Mac through the controller client (the first connection approved with Windows Hello), and stopping / restarting / reinstalling the logon task. Unit tests cover the rest with every external command mocked, and the PowerShell scripts pass a syntax check (`e2e/win-ps.sh`).

```powershell
npm install
node scripts\install.mjs --chrome        # or --profile-dir DIR
```

| | Windows |
|---|---|
| data / logs | `%LOCALAPPDATA%\BrowserMesh`, `%LOCALAPPDATA%\BrowserMesh\Logs` |
| daemon | a **logon task** in Task Scheduler (`BrowserMesh\<label>`): runs at your logon with your interactive token and normal privileges, restarts a minute after it exits, no console window (`conhost --headless`). Not a Windows service — services run in session 0 and cannot show the confirmation dialog. |
| Native Messaging | `HKCU\Software\Google\Chrome\NativeMessagingHosts\<host>` (and the Chromium key) → `%LOCALAPPDATA%\BrowserMesh\nm\<host>.json`; the host is a `.cmd` wrapper. Windows looks only at the registry, so this applies to every profile. |
| local channels | named pipes whose name includes a random id kept in your data directory, so another user cannot create the pipe first and pose as the daemon |
| confirmation | **Windows Hello** (PIN / fingerprint / face). Without Hello every privilege change is refused unless `confirmFallback` is `"dialog"` — a plain dialog that any program running as you can click |
| clipboard / screenshot | PowerShell (`Get-Clipboard` / `Set-Clipboard`, `System.Drawing`); no extra permission, but only inside your desktop session |

The daemon checks that it runs in your desktop session by asking Windows for its session id (not 0) and whether it is interactive — a logon task has no `SESSIONNAME` variable. `schtasks /End` ends only the top of the task (`conhost`), so the daemon watches the processes that started it and exits when they are gone; `install.mjs` and `uninstall.mjs` also end a daemon left running from an earlier install.

Not verified yet on a real Windows machine: the UI helper, uninstalling, Windows as a controller, your everyday Chrome profile with the extension (including the `.cmd` wrapper's parent-process lookup: the stub reports Chrome's PID as its parent's parent when the parent is `cmd.exe`), `RestartOnFailure` restarting the task after the daemon exits, the clipboard and full-screen capture. `O_NOFOLLOW` does not exist on Windows, so `system_file_*` relies on the `lstat` check before writing and the identity check after opening. Uninstall with `node scripts\uninstall.mjs [--purge [--yes]]`.


## Browser UI helper

Chrome's own interface — the "Save password?" bubble, the autofill dropdown, the dangerous-download warning, the print dialog — is outside the web page, so CDP cannot reach it. A small separate helper program handles it, and the daemon talks to it over a local channel. Agents use it through the `browser_ui` scope, which is off by default.

### macOS

Handling Chrome's interface needs the macOS Accessibility permission, and Browser Mesh never asks for it for `node`: every agent on a machine is a `node` process, so granting `node` would let any of them click the confirmation dialog. Instead a separate helper, `BrowserMeshUIHelper.app`, gets the permission:

```bash
scripts/install-ui-helper.sh            # builds the app into $BM_HOME/bin and registers a LaunchAgent <label>.ui
node packages/daemon/cli.mjs ui-status  # "trusted": false until you allow it
```

Then add `$BM_HOME/bin/BrowserMeshUIHelper.app` in **System Settings → Privacy & Security → Accessibility** and switch it on — the script cannot do this for you, by design. `ui-status` then shows `"trusted": true`. The helper is signed ad hoc, so rebuilding it (after its source changes) invalidates the permission: remove the entry and add it again. `scripts/install-ui-helper.sh --uninstall` removes the LaunchAgent; remove the Accessibility entry yourself.

What the helper enforces, in its own code: it only answers the daemon (the socket is mode 600, and every connection's process must be the PID in `run/daemon.pid`, be `node`, and have the daemon script on its command line); it only touches Chrome-family processes (by bundle id), so the Browser Mesh confirmation dialog, System Settings and the keychain are out of reach; it has no "click anything" or "read any element" command and never reads the value of a text field. Agents use it through the `browser_ui` scope, which is off by default.

Status: the actions were written after observing the real interface with the permission granted (Chrome 156, Chinese UI): the "Save password?" bubble and site permission requests, including the newer style used for location (*Allow while visiting the site* / *Never allow*). A bubble often ignores the first press while it is still animating in, so `browser_ui` checks that it actually closed and presses once more if needed. The helper never presses *Show password*. On macOS the English labels follow Chrome's English strings but have not been seen on a real machine (on Windows they have). See [Known limitations](#known-limitations-of-the-ui-helper) for what it cannot do.

### Windows

> **Status: being verified on a real machine in CI.** The helper's logic (caller check, command-line parsing, refusal list, protocol) is unit-tested with UI Automation mocked (`e2e/win-ui-helper.sh`, runs in a Linux container); the end-to-end test below runs on GitHub Actions `windows-latest`.

`BrowserMeshUIHelper.exe` (C#, .NET 8, `packages/ui-helper/windows`) speaks the same protocol as the macOS helper, through UI Automation:

```powershell
node scripts\install-ui-helper.mjs        # dotnet publish into %LOCALAPPDATA%\BrowserMesh\bin\ui-helper + logon task BrowserMesh\<label>.ui
node packages\daemon\cli.mjs ui-status   # "trusted": true, "isolation": "none"
```

It needs the .NET 8 SDK to build (or pass `--exe <path>` to use a built `BrowserMeshUIHelper.exe`); `--dry-run` writes the task file without registering it, `--uninstall` removes the task (so does `node scripts\uninstall.mjs`). The logon task runs like the daemon's — your interactive token, normal privileges, restarted a minute after it exits — and starts the helper with `--serve \\.\pipe\browsermesh-<id>-ui --daemon-pid-file <...>\run\daemon.pid --daemon-script <absolute path of packages\daemon\daemon.mjs>`. If the helper is not running, `ui-status` prints that exact command.

End-to-end test on a real Windows desktop (CI: `windows-latest`; needs Node ≥ 22.13, the .NET 8 SDK and Chrome): `node e2e/windows/ui-helper.mjs`. It builds the helper, checks the caller rules with real impostors (another node script, the same script started by a relative path, PowerShell, a second helper on the same pipe), refuses non-Chrome processes, and blocks / allows a real MIDI permission request. It also saves what Chrome's windows look like through UI Automation (`describe-*.json` in `BM_E2E_OUT`, default `e2e/runs/windows-ui-<time>`) so the first run shows the real structure even when the actions fail.

**There is no permission to grant, and no isolation to rely on.** Windows has nothing like macOS's Accessibility permission: any program running as you can already drive other windows through UI Automation. The helper therefore adds no new power; what it adds is a narrow door for agents — fixed, named actions instead of raw clicks. The real safety line on Windows is the [Windows Hello confirmation](#windows): it runs in a separate system process (`CredentialUIBroker.exe`) that ordinary programs cannot answer. `ui-status` reports `"trusted": true, "isolation": "none"` to make this explicit.

What the helper enforces, in its own code:
- it only answers the daemon: the pipe accepts connections from your user only (and the helper refuses to start if another program already created the pipe), and every connection's process — taken from `GetNamedPipeClientProcessId`, which the caller cannot fake — must be the PID in `run\daemon.pid`, be `node.exe`, and have the daemon script's absolute path as an argument. Relative paths are not accepted, because reading another process's current folder would mean reading its memory; the logon task always starts the daemon with an absolute path;
- it only touches `chrome.exe` / `chromium.exe` outside the Windows folder, and refuses by name the Windows Hello / credential dialog, UAC, the lock and logon screens, Windows Security, Settings, Task Manager and itself;
- it only presses buttons that belong to that Chrome process, never looks inside web content, skips password fields, and never reads the value of a text field;
- it has no "click anything" or "read any element" command. `print_cancel` is not offered on Windows.

Observed on a real machine (GitHub Actions `windows-latest`, Chrome 156, English UI): Chrome's bubbles are not separate top-level windows. Each one sits inside the browser window's UI Automation tree — a `Chrome_WidgetWin_1` pane under `BrowserRootView`, holding a `RootView` element whose name is the bubble's title (for example `… wants to: Control and reprogram your MIDI devices`, or `Save password?`). The helper looks there, and still accepts owned top-level windows as a fallback. Button labels seen: `Allow` / `Block` (MIDI, notifications), `Allow while visiting the site` / `Allow this time` / `Never allow` (location), `Save` / `Never` / `No thanks` (passwords). The password bubble also has a *Show password* button; the helper never presses it and never descends into the password field.

### Known limitations of the UI helper

- **No `print_cancel`.** The print dialog is recognised, but its buttons are in Chrome's built-in print page, and Chrome does not expose web pages to the Accessibility API unless a client asks it to (`AXManualAccessibility` / `AXEnhancedUserInterface`). Turning that on would let every Accessibility client on the machine read every page, which is too much exposure for one button, so Browser Mesh does not do it. Possible later direction: a read-only check whether the print window itself offers a cancel action, without exposing page content. Until then, a person closes the print dialog.
- **No choosing between saved accounts in the autofill dropdown.** With one saved account, clicking the username field already fills it. With several, no dropdown appeared when the field was clicked from CDP, so its structure could not be observed and nothing was written.
- **No "Keep" on a dangerous download.** No download triggered Chrome's warning locally, so its structure could not be observed.
- **Not while the screen is locked** (macOS): see [below](#when-the-screen-is-locked-macos).
- **Linux** (AT-SPI) is not implemented.

## When the screen is locked (macOS)

Measured on 2026-10-29 with the screen locked the whole time (`CGSSessionScreenIsLocked = Yes`, checked before and after every part), on the isolated test instance, both with `--disable-backgrounding-occluded-windows` (like a dedicated profile) and without it (like an everyday Chrome) — `e2e/lockscreen.mjs`:

| | while locked |
|---|---|
| Web pages: `tab_new`, `navigate`, `snapshot`, `find`, `get_text`, page `screenshot`, `click`, `type`, `upload_file`, downloads + `download_get`, `batch` | **work** — the same in both variants. 10 of 10 clicks reached the page as trusted clicks, no `INPUT_NOT_DELIVERED`; the page screenshot shows the real page |
| `browser_ui` (Chrome's own bubbles and dialogs) | **does not work** — while the screen is locked, the Accessibility API shows only Chrome's menu bar, not its windows. Browser Mesh checks the lock and answers `SCREEN_LOCKED` instead of listing anything |
| `system_screenshot` | **does not work** — macOS returns an all-black image without an error. Browser Mesh checks the lock and answers `SCREEN_LOCKED` instead of handing over the black image |
| confirmation dialog | nobody can answer it, so it times out and counts as **refused**: privilege changes (`resume`, new grants, …) wait until someone unlocks the screen |

Locking does not slow web work down: the same script with the screen unlocked gave the same timings — a click about 0.6 s and typing about 0.5 s (both include the wait for the page to settle). Clicking a download link takes about 10.6 s to return whether locked or not.

Recommendations:
- Locking the screen is fine for unattended web work. Logging out is not: the daemon and the UI helper are LaunchAgents and only run while you are logged in.
- Anything that needs a person — the confirmation dialog, Chrome's own bubbles through `browser_ui` — has to wait until the screen is unlocked. Grant what an unattended job needs before you lock the screen.
- The same applies to background tabs as when unlocked: work in the foreground tab of a window, or open a new window per agent (`tab_new` with `new_window`).
- Not measured: the display asleep without a lock, and Windows / Linux lock screens.

## Register the MCP server

stdio (one process per agent session; tools are proxied to the daemon):

```bash
claude mcp add browser-mesh -- node /path/to/browser-mesh/packages/daemon/mcp-stdio.mjs
```

Streamable HTTP (stateless, bound to `127.0.0.1` only):

```bash
claude mcp add --transport http browser-mesh http://127.0.0.1:47801/mcp
```

Any MCP client works; the tool list is in [tools.md](tools.md).

## Configuration

`$BM_HOME/config.json` is created with all defaults on first start. It lives in the data directory, never in the repository.

| Key | Default | |
|---|---|---|
| `mode` | `"auto"` | default target browser: `auto` (the only connected one), `daily`, `dedicated`, `dedicated:<name>`, `profile:<dir>` |
| `allowDailyLifecycle` | `false` | allow `browser_close` / `browser_restart` on your everyday Chrome |
| `confirmTimeoutSec` | `120` | confirmation dialogs auto-deny after this |
| `confirmFallback` | `null` | where the platform's confirmation dialog could be clicked by other programs (Linux on X11, Windows without Windows Hello), every privilege change is refused; `"dialog"` uses a plain dialog anyway — see [security.md](security.md#who-can-answer-the-dialog) |
| `guardMode` | `"yield"` | `yield`: the agent pauses when you touch the page; `lock`: your clicks and keys on controlled pages are blocked (a grant's `guard` overrides it) |
| `writeLockIdleSec` | `60` | with several controllers, how long a tab's write lock survives its holder being idle |
| `defaultGrant` | `{"agent":"*","scopes":["read","act"]}` | grant issued to local agents when the database is first created; `null` for none |
| `sitePresets` | `[]` | enabled site-policy presets |
| `systemDirs` | `[]` | directories `system_file_*` may read / write; empty = none ([settings.md](settings.md)) |
| `allowClipboard` | `false` | allow `system_clipboard` |
| `relayPort` | `0` | remote-support relay port; `0` = random each time ([remote-support.md](remote-support.md)) |
| `relayPublicUrl` | `null` | public address announced by `support-open external` |
| `extraPeers` | `[]` | extra `ip:port` peers to probe ([networking.md](networking.md)) |
| `chromePath` | Google Chrome's binary | browser used for dedicated profiles |

Change settings with the CLI (changes that relax security show a confirmation dialog):

```bash
node packages/daemon/cli.mjs config                          # show
node packages/daemon/cli.mjs mode dedicated
node packages/daemon/cli.mjs config sitePresets cn-banks,brokers
node packages/daemon/cli.mjs config allowDailyLifecycle true # asks for confirmation
```

### Site-policy presets

Built-in presets (`packages/daemon/presets/`), all `read_only`, none enabled by default:

| Preset | Contents |
|---|---|
| `cn-banks` | Mainland China online banking |
| `us-banks` | US online banking (Chase, Bank of America, Wells Fargo, Citi, U.S. Bank, Capital One, PNC) |
| `brokers` | Brokerage and investment accounts: common US, international and Hong Kong brokers (Schwab, Fidelity, Vanguard, E*TRADE, Merrill Edge, Robinhood, Webull, Firstrade, Public, Interactive Brokers, eToro, Trading 212, Hargreaves Lansdown, Tiger, Futu / moomoo) |
| `cn-payments` | Mainland China payment services |
| `account-login` | Account sign-in pages (Google, Microsoft personal and work / school, Apple). Enabling this stops agents from signing in for you |

Put your own presets in `$BM_HOME/presets/<name>.json` (same format; a user preset with the same name overrides the built-in one):

```json
{ "name": "my-banks", "description": "...", "rules": [ { "pattern": "*.mybank.example", "policy": "read_only", "note": "" } ] }
```

Patterns: `example.com` (that host only), `*.example.com` (the domain and all subdomains), `host/path` (that path prefix). The most specific rule wins; hosts are normalized (case, punycode, trailing dot) — see [security.md](security.md#site-policies).

## CLI

```
node packages/daemon/cli.mjs status | stop | resume | audit [n]
                             call <tool> [json] [screenshot.png]
                             mode <id> | config [key value]
                             grants [--all] | approve|deny <id> | grant <json> | revoke <id> [reason]
                             site-add <pattern> <allow|read_only|deny> [note] | site-rm <id>
                             nodes | node-rm <StableID>
                             policy-export <dir> | quiet [dedicated|dedicated:<name>]
                             support-open [upnp|natpmp|lan|local|external] | support-join <code> [name] | support-status | support-end <id> | support-close
```

`stop` is the emergency stop. `resume`, `grant`, `approve`, `site-add … allow`, `site-rm`, enabling `allowDailyLifecycle` or `allowClipboard`, adding `systemDirs` and disabling presets all ask for confirmation on the host (a native dialog on macOS, Windows Hello on Windows). `policy-export` writes the staged enterprise policies to a directory for a human to install ([settings.md](settings.md)). `quiet` applies the fewer-pop-ups preset to a dedicated profile ([settings.md](settings.md#fewer-pop-ups-for-unattended-profiles)).

Status page: <http://127.0.0.1:47801/status> — connected browsers, pending requests (approve / deny), grants (revoke), recent audit entries.

## Uninstall

```bash
scripts/uninstall.sh            # LaunchAgent, plist, Native Messaging manifests, host wrapper
scripts/uninstall.sh --purge    # ... and the data directory (asks you to type yes; --yes when not interactive)
```

`--purge` first resolves the real path of the data directory and refuses `/`, your home folder and other broad locations, anything that contains the repository or your home folder, and any directory without a Browser Mesh marker (`install.json` or `audit.db`); it shows the exact target before deleting.

The extension itself has to be removed in `chrome://extensions`.
