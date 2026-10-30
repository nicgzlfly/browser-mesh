# MCP tool reference

Generated from `packages/daemon/mcp-tools.mjs` by `scripts/gen-tools-doc.mjs`; edit prose in `scripts/tools-doc.template.md`.

Every tool except `mesh_list_nodes` also accepts `node` (run it on another tailnet device — see [networking.md](networking.md); default: this device). Every browser tool also accepts `browser` (target browser: `daily`, `dedicated`, `dedicated:<name>`, `profile:<dir>`; default from the daemon's `mode`) and most accept `tabId` (default: the tab the caller last used, else the active tab).
Errors come back as MCP tool errors with a code in brackets, e.g. `[SCOPE_DENIED] ...` — see the end of this page.

## Scopes

| Scope | Default | Covers |
|---|---|---|
| `read` | on | list tabs, read pages (snapshot / text / screenshot), console |
| `act` | on | navigate, click, type, scroll, open / close tabs, evaluate |
| `storage` | off | cookies, local / session storage (not implemented yet) |
| `browser_admin` | off | start / stop / restart browsers, windows |
| `settings` | off | browser settings, proxy, site permissions, staged enterprise policy |
| `system` | off | local files in opened directories, clipboard, full-screen capture |
| `cdp_raw` | off | raw CDP passthrough (not implemented yet) |
| `browser_ui` | off | fixed actions on Chrome's own interface through the optional UI helper |

"Default" is what `defaultGrant` gives local agents on first start (configurable).

## Tools

| Tool | Scope | Parameters | Description |
|---|---|---|---|
| `tabs_list` | `read` | — | List all tabs (id, title, URL, whether controlled / paused). |
| `tab_new` | `act` | `url?`: string<br>`new_window?`: boolean | Open a new tab (optionally at `url`) and make it the current target. `new_window: true` opens it in its own window; this is the default when another controller is already working in that browser, because the browser does not deliver simulated input to a tab that is not the one shown in its window. |
| `tab_close` | `act` | — | Close a tab. |
| `tab_select` | `act` | `tabId`: number | Activate a tab and make it the current target. |
| `navigate` | `act` | `url`: string | Load `url` in the target tab and wait for the load event. Destinations matching a `deny` site rule are refused. |
| `go_back` | `act` | — | History back. |
| `go_forward` | `act` | — | History forward. |
| `reload` | `act` | `ignore_cache?`: boolean | Reload the page. |
| `snapshot` | `read` | `interactive_only?`: boolean<br>`max_chars?`: number | Accessibility-tree snapshot; interactive elements carry `[ref=eN]`. The default way to perceive a page — cheaper than screenshots. Refs expire on navigation. |
| `screenshot` | `read` | `full_page?`: boolean<br>`ref?`: string<br>`format?`: "png" \| "jpeg"<br>`quality?`: number<br>`include_overlay?`: boolean | Screenshot of the viewport, the full page, or one element (`ref`). The control overlay is hidden unless `include_overlay` is true. |
| `get_text` | `read` | `ref?`: string<br>`max_chars?`: number | Visible text of the page or of one element. |
| `find` | `read` | `text?`: string<br>`selector?`: string<br>`limit?`: number | Find elements by visible text in the accessibility tree (`text`, refreshes all refs) or by CSS selector (`selector`). |
| `click` | `act` | `ref?`: string<br>`x?`: number<br>`y?`: number<br>`button?`: "left" \| "right" \| "middle"<br>`double?`: boolean | Click an element (`ref`) or viewport coordinates (`x`, `y`). The virtual cursor animates to the target first. |
| `type` | `act` | `ref?`: string<br>`text`: string<br>`clear?`: boolean<br>`submit?`: boolean | Type text into an element (or the focused element). `clear` empties it first, `submit` presses Enter afterwards. |
| `fill_form` | `act` | `fields`: object[] | Fill several fields at once: text inputs take strings, checkboxes `true`/`false`, selects an option label or value. |
| `press_key` | `act` | `key`: string | Press a key or chord, e.g. `Enter`, `Escape`, `ArrowDown`, `Meta+a`. |
| `scroll` | `act` | `ref?`: string<br>`x?`: number<br>`y?`: number<br>`delta_x?`: number<br>`delta_y?`: number | Mouse-wheel scroll, by default 500px down at the viewport centre. |
| `hover` | `act` | `ref?`: string<br>`x?`: number<br>`y?`: number | Move the mouse over an element or coordinates. |
| `evaluate` | `act` | `expression`: string | Evaluate a JavaScript expression in the page and return the JSON result. Refused on pages with a password field or a password Chrome filled in (`PASSWORD_PROTECTED`, see [security](security.md#other-safeguards)). |
| `handle_dialog` | `act` | `accept?`: boolean<br>`prompt_text?`: string | Accept or dismiss an alert / confirm / prompt / beforeunload dialog. |
| `download_get` | `read` | `download_id?`: number<br>`as_base64?`: boolean | Return a finished download that this tab started (the latest by default; up to 20 are remembered per tab). Only downloads Chrome reports as starting in this tab within 30 s of an agent action there (and not while the user has taken over) count; anything else belongs to no one. The download's own URL and its originating page are authorized again, and the file must still be the one Chrome finished (not a link, same size, not modified since). Text files come back as text (up to 200 KB); other types only with `as_base64: true` (up to 5 MB), otherwise just the file information. Works across devices; in remote support only the file information is returned, never the supported person's local path. |
| `set_download_dir` | `act` | `browser?`: string<br>`path`: string | Change where a dedicated profile started by the daemon saves downloads (until it restarts). The directory must be inside `systemDirs` and the caller also needs the `system` scope. The everyday profile is not supported. |
| `handle_auth` | `act` | `username?`: string<br>`password?`: string<br>`cancel?`: boolean | Answer an HTTP Basic / Digest login prompt in a controlled tab: give `username` + `password`, or `cancel`. `navigate` and the `auth_required` event say when one is waiting. Proxy authentication and tabs that are not controlled are left to the browser's own prompt. The password is never written to the audit log; in remote support, sending credentials is confirmed by the supported person. |
| `select_account` | `act` | `index?`: number<br>`account?`: string<br>`cancel?`: boolean | Answer the browser's own account chooser (FedCM, "Sign in with …"): pick an account by `index` or `account` (email / id / name), or `cancel`. A click result or the `account_chooser` event lists the accounts. **Only in dedicated profiles started by the daemon**: the extension's `chrome.debugger` has no FedCm domain, so in the everyday profile the person has to choose. Automatic re-authentication of a returning user completes on its own and is not reported. |
| `upload_file` | `act` | `ref`: string<br>`files`: { name?, content_base64?, mime?, path? }[] | Put files into a file input, or into the file chooser a button opens (`ref`). Give the content (`name` + `content_base64`) or a path on the host (`path`: only inside `systemDirs`, and the caller also needs the `system` scope — otherwise `act` alone could send local files to any site). Up to 20 files, 5 MB per host file, 25 MB in total. The audit log keeps file names and sizes, never content; in remote support every upload is confirmed by the supported person. |
| `console_logs` | `read` | `limit?`: number<br>`clear?`: boolean | Console messages and exceptions recorded since the tab came under control. |
| `browser_status` | `browser_admin` | — | List browser instances (everyday / dedicated profiles) and whether they run and are connected. |
| `browser_launch` | `browser_admin` | — | Start a browser and wait until the extension connects (defaults to the dedicated profile). |
| `browser_close` | `browser_admin` | — | Close a browser. Closing the everyday Chrome is refused unless `allowDailyLifecycle` is enabled. |
| `browser_restart` | `browser_admin` | — | Close and start again; a dedicated profile keeps its sign-ins. |
| `window_resize` | `browser_admin` | `width?`: number<br>`height?`: number | Resize the window of a tab. |
| `window_focus` | `browser_admin` | — | Bring the window of a tab to the front and activate the tab. |
| `settings_get` | `settings` | `key?`: string<br>`url?`: string | Read a browser setting (`proxy`, `privacy.<group>.<name>`, `content.<type>` with `url`, `font.<name>`, `pref.<name>` on dedicated profiles, `policy.<Name>` from the staged enterprise policies). Without `key`: the recent setting changes. See [settings.md](settings.md). |
| `settings_set` | `settings` | `key`: string<br>`value`: any<br>`pattern?`: string | Change a browser setting; the previous value is recorded and the change id returned for `settings_rollback`. `policy.*` only stages the policy — a human installs it with admin rights. |
| `settings_rollback` | `settings` | `change_id?`: number | Undo a setting change (default: the caller's latest change that has not been rolled back). Later changes to the same setting must be rolled back first. |
| `permission_grant` | `settings` | `origin`: string<br>`permissions`: "location" \| "notifications" \| "camera" \| "microphone" \| "popups" \| "automaticDownloads" \| "javascript" \| "images" \| "cookies"[]<br>`setting?`: "allow" \| "block" \| "ask" | Allow / block / ask a site permission (location, notifications, camera, microphone, popups, automatic downloads, …) for an origin. Recorded and reversible like `settings_set`. |
| `system_file_read` | `system` | `path`: string<br>`encoding?`: "utf8" \| "base64"<br>`max_bytes?`: number | Read a local file inside a directory the user opened with `systemDirs` (none by default). |
| `system_file_write` | `system` | `path`: string<br>`content`: string<br>`encoding?`: "utf8" \| "base64"<br>`append?`: boolean | Write a local file inside a directory the user opened with `systemDirs` (none by default). |
| `system_clipboard` | `system` | `action`: "read" \| "write"<br>`text?`: string | Read or write the system clipboard; off unless the user enables `allowClipboard`. |
| `system_screenshot` | `system` | `display?`: number | Capture the whole screen. On macOS it needs the Screen Recording permission; on Linux it needs ImageMagick (X11) or `grim` (wlroots Wayland compositors only). When it is not available the call fails with `NO_PERMISSION` and the reason — the daemon never triggers a system prompt. |
| `browser_ui` | `browser_ui` | `action`: list \| password_save \| password_never \| password_dismiss \| permission_allow \| permission_block<br>`browser?`: string | Act on Chrome's own interface through the [UI helper](install.md#browser-ui-helper) (macOS needs Accessibility permission; Windows is implemented but awaits real-machine validation): `list` what is open; the "Save password?" bubble (`password_save` / `password_never` / `password_dismiss`); a site permission request (`permission_block`, or `permission_allow`, which requires human confirmation). Multi-account autofill selection, keeping dangerous downloads and print cancellation are not provided. Fixed actions only — no arbitrary clicking or password reading. Off by default (`browser_ui` scope). |
| `batch` | each step's own | `actions`: { tool, args? }[]<br>`stop_on_error?`: boolean | Run 1–50 tool calls in order in one round trip; each step is authorised and audited separately. Stops at the first failure unless `stop_on_error` is false. Steps cannot carry `node` — give `node` to the batch to run it all on another device. |
| `mesh_request_grant` | — (always allowed) | `scopes`: string[]<br>`validity_type?`: "temporary" \| "period" \| "schedule" \| "standing"<br>`expires_in_minutes?`: number<br>`schedule?`: object<br>`reason?`: string<br>`wait_seconds?`: number | Ask the host for a grant (use it after `SCOPE_DENIED` / `NO_GRANT`). Blocks up to `wait_seconds` for the human decision. |
| `mesh_my_grants` | — (always allowed) | — | Show the caller's grants and recent requests. |
| `mesh_list_nodes` | `read` | — | List this device and every tailnet device running Browser Mesh: online, joined or not, browsers, and the grants the caller holds there. |

## Error codes

| Code | Meaning |
|---|---|
| `NO_BROWSER` | no browser connected (or the named one is not running) — try `browser_launch` |
| `STOPPED` | emergency stop is active; a human must resume |
| `USER_TAKEOVER` | the user is interacting with the tab (yield mode, 「接管」 in lock mode, or the address bar); wait until they hand it back |
| `TAB_LOCKED` | another controller holds the tab's write lock; read tools still work, or open your own tab with `tab_new` |
| `INPUT_NOT_DELIVERED` | the tab is not the one shown in its window and the browser did not deliver the simulated click; nothing happened on the page. Bring it to the front with `tab_select`, or work in your own window (`tab_new` with `new_window: true`) |
| `SCREEN_LOCKED` | the host's screen is locked (macOS): Chrome's own bubbles (`browser_ui`) cannot be seen or pressed and a full-screen capture would only be black. Web-page tools still work — see [install.md](install.md#when-the-screen-is-locked-macos) |
| `PASSWORD_PROTECTED` | the page has a password field, or Chrome filled a saved password on it: scripts are refused (on a filled page until you leave it) — the agent can use saved accounts but never see the password |
| `NO_GRANT` / `SCOPE_DENIED` / `GRANT_EXPIRED` / `OUTSIDE_SCHEDULE` | not authorised — use `mesh_request_grant` |
| `APPROVAL_PENDING` | the grant requires the host to approve this session first |
| `SITE_DENIED` / `SITE_READ_ONLY` | blocked by a site rule (read-only sites allow `read` tools only) |
| `NOT_CONFIRMED` | a privileged operation was not approved in the confirmation dialog |
| `NOT_ALLOWED` | disabled by configuration (e.g. closing the everyday Chrome) |
| `BAD_REF` | element ref expired — take a new `snapshot` |
| `CANNOT_ATTACH` | page cannot be controlled (`chrome://`, extension pages, …) |
| `DIALOG_OPEN` | a JavaScript dialog is open — call `handle_dialog` |
| `PEER_UNAVAILABLE` | cross-device control unavailable (no Tailscale CLI) or the target device's peer port cannot be reached |
| `NO_NODE` | `node` matches no reachable device, or several — see `mesh_list_nodes` |
| `NODE_REJECTED` | the target device's owner did not approve this device joining |
| `NO_PERMISSION` | a macOS permission is missing (e.g. Screen Recording); the message says where to grant it |
| `NO_TAB` / `BAD_ARGS` / `TIMEOUT` / `TOO_LARGE` / `INTERNAL` | as named |
