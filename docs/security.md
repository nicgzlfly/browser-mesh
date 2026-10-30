# Security model and limitations

Browser Mesh gives an AI agent the same power over a browser that you have. In your everyday profile that means every site you are signed in to. Read this page before connecting it.

## Network exposure

- MCP over HTTP binds `127.0.0.1:47801` only and rejects requests whose `Host` header is not `127.0.0.1` / `localhost` (DNS-rebinding protection).
- Browsers connect through Unix sockets in the data directory (mode `600`).
- No `--remote-debugging-port` is ever used. Dedicated profiles are driven over `--remote-debugging-pipe`, which only the daemon holds.
- The cross-device peer port (47800) binds the Tailscale IPv4 address only; if Tailscale is not up yet the daemon retries and never falls back to `0.0.0.0`. See [networking.md](networking.md).

## Grants and scopes

Every tool belongs to a scope ([tools.md](tools.md#scopes)). A call succeeds only if the caller holds a valid grant that includes the scope:

- **Controller identity**: local agents are `local:<agent name>`; tailnet devices are `tailnet:<StableID>:<agent>`, where the `Node.StableID` comes from `tailscale whois` on the connection's source address, never from what the other side claims. The local entry points (`ctl.sock`, HTTP) refuse `tailnet:` / `relay:` identities.
- **Validity**: `temporary` (bound to the requesting session), `period` (until a time), `schedule` (weekly time window in a given time zone; a window that crosses midnight belongs to the day it starts: `days: [1]`, `22:00`–`02:00` runs from Monday 22:00 to Tuesday 02:00, and Monday 01:00 is outside it; the end time is exclusive), `standing` (until revoked).
- **Approval**: `pre_approved`, or `prompt` (the host approves each new session).
- By default (`defaultGrant`) local agents get `read` + `act`; everything else must be requested with `mesh_request_grant` and approved by you. Revoking a grant takes effect immediately.

## Site policies

Rules are `allow`, `read_only` or `deny`, matched by host, wildcard domain or host + path prefix; the most specific rule wins (not the strictest), and a grant can carry its own overrides. Hosts are compared after normalization on both sides — lower case, internationalized names converted to punycode, a trailing dot removed — and percent-encoded unreserved characters in paths are decoded, so `example.test.`, `EXAMPLE.test` and `bücher.example` / `xn--bcher-kva.example` all hit the same rule. Rules from older versions that are no longer built-in defaults are kept as `legacy` rules on upgrade instead of being dropped. `read_only` sites allow `read` tools only; `deny` sites cannot be opened at all. Policies apply to the page a tool actually acts on: tab and window management never consults the current page, so an agent on a read-only page can still leave it.

Defaults (read-only): password managers, PayPal and the Stripe dashboard, account-security pages of the large mail / account providers. Regional and personal categories (banks, brokers, payment services, sign-in pages) are opt-in presets — see [install.md](install.md#site-policy-presets).

## Human confirmation

Operations that **raise** privileges require a human to approve them on the host — 「批准」 (*Approve*) in a native dialog on macOS, Windows Hello on Windows (see [who can answer the dialog](#who-can-answer-the-dialog)) — whatever started them (CLI, extension popup, status page):

- lifting the emergency stop;
- issuing a grant (the dialog lists every limit that will be stored: scopes, expiry or weekly window, session approval, site overrides); approving a grant request or a session;
- a new tailnet device joining (first cross-device call), issuing a cross-device grant;
- opening local directories (`systemDirs`) or the clipboard (`allowClipboard`) to `system_*` tools;
- adding a site rule that makes any site less restricted than before (any `allow`; also a `read_only` that would override a broader `deny`), deleting any site rule, disabling a preset, or enabling a preset whose rules would override stricter ones;
- enabling `allowDailyLifecycle`.

The text of every dialog is kept in the audit log. The default button is 「拒绝」 (*Deny*); no answer within `confirmTimeoutSec`, a closed dialog or a failure to show it all count as denial. Every outcome is audited. Operations that **lower** privileges (emergency stop, revoke, deny, adding `read_only` / `deny` rules) take effect immediately.

### Who can answer the dialog

The dialog is only a boundary if other programs running as you cannot answer it. Agents can still be told about pending approvals (e.g. by a notification), but they must not be able to answer them.

| Host | Dialog | Can another program answer it? |
|---|---|---|
| macOS | native dialog | only a process with the **Accessibility** permission (see limitation 2) |
| Windows | Windows Hello verification (PIN / biometrics) | no — it needs your PIN or fingerprint |
| Windows without Hello | — | refused by default |
| Linux, Wayland | zenity / kdialog | no — Wayland clients cannot inject input into other windows |
| Linux, X11 | — | refused by default: any X11 client can inject clicks (XTest) |
| no graphical session | — | refused |

"Refused by default" means every privilege change returns `NOT_CONFIRMED` with the reason. Setting `"confirmFallback": "dialog"` in `config.json` shows a plain dialog instead and accepts that a program running as you could click it.

## Settings and system access

`settings` and `system` are off by default. Every settings change records the previous value and can be rolled back; enterprise policies are only staged and exported, never written by the daemon (that needs administrator rights and a human). `system_*` file access is limited to directories you open, with symlinks resolved; the clipboard is off until you enable it; screen capture only checks for the Screen Recording permission and never prompts for it. Details: [settings.md](settings.md).

## Remote support

Helping someone outside your tailnet goes through a relay that runs on your machine only while needed (no public port by default; UPnP / NAT-PMP mappings carry a lease and are deleted when the session ends). Traffic is end-to-end encrypted; protection against a man in the middle relies on both people comparing a 6-digit check code. The supported person confirms the session, keeps yield mode, and confirms each risky step. Details: [remote-support.md](remote-support.md).

## Emergency stop

Extension popup → 「断开全部（急停）」 (*disconnect all*), the page label → 「停止」 (*stop*, press twice within 3 s), or `cli.mjs stop`. All tabs are detached (measured end-to-end in single-digit milliseconds) and every tool call fails with `STOPPED` until a human resumes. The stop state is written to disk, so restarting the daemon does not lift it.

## Audit log

Every tool call and security event is recorded in `$BM_HOME/audit.db` with time, controller, grant, tool, scope, argument summary, URL, result and duration. Typed text and form values are stored as their length; tools that return page content (snapshot, text, screenshot, evaluate, …) are stored as a length too. Browser screenshots are never written to disk; a full-screen capture (`system_screenshot`) exists only as a mode-600 temporary file that is deleted as soon as it is read.

## Other safeguards

- Extension pages (including the approval popup) cannot be controlled by agents.
- `chrome://` pages cannot be controlled in the everyday-profile mode (a `chrome.debugger` restriction).
- Messages larger than Native Messaging allows are refused by the stub instead of breaking the connection.
- Saved passwords can be used, not read. Page scripts can read a password Chrome has filled in, so `evaluate` is refused on any page that has a password field (in the page, a same-origin frame or an open shadow root) — otherwise a script could be planted first and wait for the fill — and on a page where Chrome filled a password, until the agent leaves it. A result is withheld if a fill happened while the script ran. If a page where the agent did run a script later gets a password filled in (a form that appears without navigating, as in single-page apps), Browser Mesh reloads the page at once, drops its console output and tells the agent (`password_isolated`). `find` never returns the value of a password field, snapshots show it as dots, and the audit log only records the account name. See limitation 7 for what this cannot cover.
- Page content is data: the daemon never interprets text from pages as commands. Pushed events keep page-supplied text (titles, URLs, dialog messages, download names) in a separate `page` field, stripped of control characters, length-capped, serialized as JSON and explicitly labelled as untrusted — agents should treat it the same way.
- Events go only to the controller holding (or last using) the tab, and are dropped for a controller that is now denied that site. A download is attributed to a tab only when Chrome reports it as starting in that controlled tab within 30 seconds of an agent action there (not while the user has taken over); downloads that cannot be attributed this way are not reported or handed to anyone. `download_get` authorizes the download's own URL and originating page again and checks that the file is still the one Chrome finished.

## Limitations — what this does **not** protect against

1. **Processes running as your macOS user can bypass the policy layer.** The daemon, its data directory and its code belong to your user. An agent that can run shell commands as you can edit `estop.json`, `config.json` or `audit.db`, modify the daemon's code, and restart it. The confirmation gate stops agents from escalating *through the interfaces*; it does not stop an agent with file-system access from going around them. A real boundary requires running the daemon as a separate macOS user with its own data directory and a root-owned install (not provided yet).
2. **Accessibility permission defeats the confirmation dialog.** If any automation tool on the machine has the Accessibility permission (desktop "computer use" agents, keyboard macro tools, …), it can click *Approve*. Check System Settings → Privacy & Security → Accessibility. Browser Mesh's own [UI helper](install.md#browser-ui-helper) has the permission only if you grant it, answers only the daemon, and refuses every process that is not Chrome — but it runs as you, so the same-user caveat in limitation 1 applies to it too. On Windows there is no such permission at all: any program running as you can drive other windows through UI Automation, so the Windows UI helper isolates nothing — it only gives agents a narrow set of named actions. There the confirmation gate relies on Windows Hello, which ordinary programs cannot answer.
3. **Default grant covers all local agents.** `defaultGrant.agent` is `"*"`. Set it to a specific agent name, or `null`, before the database is first created, or revoke the default grant afterwards.
4. **Lock mode guards against accidental human input, not against a hostile page.** The mask and event blocking live in the page's own DOM, so a page can remove or restyle them (Browser Mesh re-attaches the overlay and, in lock mode, pauses the agent when that happens) and page scripts are never locked. Blocking also covers iframes, but within the agent's dispatch window (≤ 800 ms) an iframe accepts any mouse event of the expected kind. IME composition cannot be cancelled from a page. Treat it as protection against fat fingers; isolation from a malicious page needs a browser-level boundary (a dedicated profile or separate machine).
5. **Everyday profile = your sessions.** With the extension loaded in your everyday profile, `read` + `act` is enough to read and act on any signed-in site that no rule restricts. Consider a dedicated profile for unattended work.
6. **Cross-device identity is per device, not per person.** Every device in your tailnet belongs to you, and any process on a joined device can use that device's grants (the agent name is self-reported). Grant other devices only what you would grant every process on them.
7. **A script that runs before the password field appears can still see a filled password for a moment.** On a page with no password field yet, the agent may run scripts; if the page later shows a login form and Chrome fills it (tested on Chrome 156: it fills on its own, and the value is readable by page scripts), the script can read it in the milliseconds before Browser Mesh reloads the page. The reload removes the script and what it left in the page and console, but not what it already sent over the network. Treat sites whose saved passwords matter as `read_only` or `deny` for agents that can run scripts, or use a dedicated profile without saved passwords.
8. The host runs on macOS, Linux and Windows; Windows is a preview, verified on one real machine (see [install.md](install.md#windows)). How the confirmation dialog is protected differs per platform — see [Who can answer the dialog](#who-can-answer-the-dialog).
