# Architecture

```mermaid
flowchart LR
  agent["agent (Claude Code, …)"]
  cli["cli.mjs"]
  subgraph daemon_box["daemon.mjs — one per host"]
    direction TB
    entry["entry points<br/>ctl socket · MCP HTTP 127.0.0.1:47801 · peer port"]
    gate["every call: 🛑 estop → 🔑 authz.mjs (grant, scope, session, schedule) → 🌐 site policy → write lock"]
    audit["📝 audit.mjs — SQLite"]
    confirm["✋ confirm.mjs → platform/*.mjs<br/>macOS dialog · Windows Hello · zenity / kdialog"]
    browsers["browsers.mjs — dedicated profiles"]
    peer["peer.mjs — Tailscale peers"]
    support["support.mjs + relay — remote support"]
    ui["ui.mjs → UI helper (AX / UIA)"]
  end
  subgraph chrome["Chrome (everyday or dedicated profile)"]
    sw["extension sw.js / tools.js<br/>chrome.debugger"]
    overlay["overlay.js — frame, cursor, yield / lock"]
    popup["popup.html — status, approvals, emergency stop"]
  end
  stub["nm-stub.mjs — one per Chrome, spawned by Chrome<br/>drops frames ≥ 1 MB"]
  agent -- "MCP stdio → mcp-stdio.mjs" --> entry
  cli --> entry
  entry --> gate --> stub
  stub <--> sw
  sw --- overlay
  gate --> audit
  entry -- "raising privileges" --> confirm
  gate --> ui
  browsers -. "--remote-debugging-pipe" .-> chrome
  entry --- peer
  entry --- support
```

### One tool call

```mermaid
sequenceDiagram
  participant A as agent
  participant D as daemon
  participant E as extension
  participant P as page
  A->>D: tool call (MCP)
  D->>D: 🛑 emergency stop?
  D->>E: _target: which tab, which URL?
  E-->>D: tab id + URL (from the browser, not the page)
  D->>D: 🔑 grant · scope · session · schedule, 🌐 site policy, write lock
  D->>D: caller still connected? stop still lifted? (else nothing is dispatched)
  D->>E: dispatch
  E->>P: CDP over chrome.debugger
  P-->>E: result
  E-->>D: result (+ events, page text marked untrusted)
  D->>D: 📝 audit (typed text and passwords as length only)
  D-->>A: result
  Note over D: Raising privileges (grants, lifting a stop, relaxing a site rule)<br/>goes through ✋ confirmation on the host instead
```

### Across devices and remote support

```mermaid
flowchart LR
  subgraph B["controlling device"]
    ag["agent"] --> mc["mesh-client.mjs<br/>(or a full install)"]
  end
  subgraph H["host"]
    pr["peer.mjs on Tailscale IP :47800"] --> wh["tailscale whois → device StableID"]
    wh --> j{"first time?"}
    j -- yes --> cf["✋ host confirms the device"]
    j -- no --> g["🔑 grants for tailnet:&lt;device&gt;:&lt;agent&gt;"]
    cf --> g --> ch["same tool path as local calls"]
  end
  mc -- "Tailscale" --> pr
  subgraph S["remote support"]
    hd["helper's daemon"] -- "wss, E2E (X25519 + AES-GCM)" --> rl["relay on the helper's computer<br/>opened on demand, ciphertext only"]
    ex["supported person's extension<br/>✋ 6-digit check code · Allow · time limit · Stop"] -- "wss, E2E" --> rl
  end
```

## Components

**Daemon** (`packages/daemon/daemon.mjs`) — long-running, managed by a LaunchAgent (macOS), a `systemd --user` unit (Linux) or a logon task (Windows). Listens on two local channels — Unix sockets in `$BM_HOME/run/`, named pipes on Windows (`ext` for browsers, `ctl` for the stdio MCP proxy and the CLI) and on `127.0.0.1:47801` (Streamable HTTP MCP + status page). Every tool call from any entry point goes through one function: emergency-stop check → look up the target tab's URL → authorization (scope, validity, session, site rules) → forward to the browser → audit.

**Native Messaging stub** (`nm-stub.mjs`) — Chrome spawns one per `connectNative` call and ties its lifetime to the browser. The stub only shuttles length-prefixed frames between Chrome's stdio and `ext.sock`, reports its parent PID (the Chrome main process, used to tell browsers apart), and refuses to forward frames of 1 MB or more (Chrome would drop the port and kill the host). If the daemon goes away the stub exits and the extension reconnects a second later with a fresh one.

**Extension** (`packages/extension`) — implements the tools with `chrome.debugger` and the tabs / windows APIs, so the same code serves both the everyday profile and dedicated profiles. Large messages are chunked in both directions (512 KB towards the extension, 1 MB back). The overlay content script runs on every page, asks the service worker whether its tab is controlled, and reports genuine user input for yield mode.

**Dedicated profiles** (`browsers.mjs`) — the daemon starts Chrome with `--user-data-dir=$BM_HOME/profiles/<name> --remote-debugging-pipe --silent-debugger-extension-api`, loads the extension over the pipe (`Extensions.loadUnpacked`, session-scoped), and closes it with `Browser.close`. Page tools still go through the extension, so behaviour is identical in both modes. No TCP debugging port is ever opened.

**Protocol** (`packages/protocol`) — scope table, error codes, frame chunking; shared by the daemon and (as a generated copy) the extension.

**Peer** (`peer.mjs`) — cross-device control. Finds the `tailscale` CLI, binds the peer port to the Tailscale IPv4 address, resolves each incoming connection with `tailscale whois` and hands calls to the same tool path under the identity `tailnet:<StableID>:<agent>`. Outgoing: a tool call with `node` is forwarded over one connection per local session and target. See [networking.md](networking.md).

## Identifying browsers

Each connection is labelled by the Chrome main process that spawned its stub:

| id | |
|---|---|
| `daily` | Chrome running without `--user-data-dir` (your everyday profile) |
| `dedicated`, `dedicated:<name>` | a profile under `$BM_HOME/profiles/` |
| `profile:<dir>` | any other `--user-data-dir` (e.g. a development instance) |

Tools take an optional `browser` argument; otherwise the daemon's `mode` decides, and in `auto` mode the single connected browser is used (with several connected, the call fails and lists the ids).

## Sessions

A stdio MCP process holds one `ctl.sock` connection for its lifetime; that connection is a *session*. `temporary` grants are bound to the session that requested them and expire when it disconnects. HTTP requests are stateless and have no session, so they cannot hold temporary grants (requests default to a 30-minute `period` grant instead). A connection from another device's daemon is a session on the host too; it carries the caller's session, so a temporary grant obtained across devices ends when the caller's session does.

## Yield mode

Before dispatching input, the extension tells the overlay what to expect ("a mouse press at (x, y) within the next 800 ms", "key events for 500 ms"). The overlay listens for trusted `pointerdown` / `keydown` / `wheel` / `touchstart`; anything that does not match an expected dispatch is treated as the user taking over, the tab is paused, and write tools return `USER_TAKEOVER` until the user clicks 「交还」 (*hand back*) in the page label. CDP-dispatched events are `isTrusted` too, so this window matching is what tells them apart — see [chrome-notes.md](chrome-notes.md).

## Lock mode

For unattended runs the page can be locked instead (`guardMode: "lock"` in the config or the extension popup; a grant can set its own `guard`, which takes precedence). The overlay covers the page with a transparent mask and, in the window-capture phase — the content script registers at `document_start`, before any page listener — swallows the user's mouse, wheel, touch, key and `beforeinput` events, so the page never sees them. During an expected dispatch the mask steps aside and matching events pass, exactly as in yield mode. The page label stays clickable: 「接管」 (*take over*) pauses the agent and frees the page, 「交还」 locks it again, 「停止」 is the emergency stop.

`Input.setIgnoreInputEvents` is not used: it also swallows CDP-dispatched mouse and key events but lets `Input.insertText` through, so it would have to be toggled around every dispatch. Browser chrome (tab strip, address bar, shortcuts) cannot be locked; instead the agent is paused when the user navigates the controlled tab from the address bar (either mode) or switches away from a locked tab in its window. The content script runs in every frame, so clicks and keys inside iframes are blocked too (only the top frame draws the overlay). If the page removes or restyles the overlay it is put back, and in lock mode the agent is paused. Known gaps: IME composition text cannot be cancelled from a page, the user's own events that land inside the agent's dispatch window (≤ 800 ms) get through, and none of this is a boundary against a hostile page — see [security.md](security.md#limitations--what-this-does-not-protect-against).

## Several controllers

Chrome only delivers simulated mouse input reliably to the tab that is shown in its window: in a background tab of the same window, clicks dispatched through the extension are delayed by seconds or dropped. So when a controller opens a tab while another controller is already working in that browser, `tab_new` opens it in a separate window, and every click into a tab that is not shown is checked — if the page did not receive it, the call fails with `INPUT_NOT_DELIVERED` instead of reporting success. Dedicated profiles (and the development instance) start with `--disable-backgrounding-occluded-windows`, so a window covered by another one keeps receiving input; in the everyday profile, keep agent windows uncovered or side by side.

Write tools (scope `act`) take a per-tab write lock for the calling controller *before* the call is dispatched (check and take happen with no await in between, so two controllers cannot both get through); if the call fails, a lock it just took is released. Another controller gets `TAB_LOCKED` on that tab (reads still work, and cannot change the holder's guard mode) until the holder has been idle for `writeLockIdleSec` (60 s) with no call in flight, its session ends, the tab closes or an emergency stop happens. The lock is keyed on the tab the call resolved, never on the extension's global current tab. Each controller also keeps its own "current tab": a call without `tabId` targets the tab that controller used last, not whichever tab another agent touched. Lock holders get distinct frame and cursor colours, and `/status.json` lists the locks.

## Events

Navigation completing on its own (a redirect, a delayed `location` change), a JavaScript dialog opening and a download finishing are pushed to the controller that holds — or last used — the tab, unless that controller is now denied the site. A download is attributed to a controlled tab only when that tab's own debugger session reports it starting (`Page.downloadWillBegin`) within 30 s of an agent action there and the user has not taken over; downloads that cannot be attributed this way are not reported. Events caused by the agent's own call are not repeated, because its result already says so. A stdio session receives them immediately as MCP `notifications/message`; since clients do not always surface notifications to the model, any event not yet delivered is also appended to that controller's next tool result under `[浏览器事件 N 条 …]`. HTTP callers (stateless) get only the appended form. Event kind, tab and explanation come from Browser Mesh; everything the page supplied is in a separate `page` field (control characters stripped, length-capped, JSON-encoded) under a note that it is untrusted and not an instruction.

## Batch

`batch` runs up to 50 steps in order in one round trip. Each step is authorised and audited on its own, so a batch never needs more than the scopes of its steps. With `node`, the whole batch is forwarded once and runs on the target device. A batch is bound to the connection it came from: if that ctl or peer connection closes, the remaining steps are cancelled.

## Data on disk (`$BM_HOME`)

| | |
|---|---|
| `audit.db` | SQLite: audit log, grants, grant requests, site rules, joined tailnet devices |
| `config.json` | settings ([install.md](install.md#configuration)) |
| `install.json` | written by the installer: host name, label, node path, profiles |
| `estop.json` | present while the emergency stop is active (survives daemon restarts) |
| `presets/` | your own site-policy presets |
| `profiles/` | dedicated Chrome profiles |
| `run/` | sockets |
