# Chrome technical notes

Findings that shaped the design, measured on Chrome stable (macOS). They may change with Chrome versions.

## Debugging switches and profiles

- Since Chrome 136, `--remote-debugging-port` and `--remote-debugging-pipe` are ignored for the **default** user-data directory. An everyday profile can only be automated from inside — an extension using `chrome.debugger`.
- Branded Chrome (137+) ignores `--load-extension`, also with `--disable-features=DisableLoadExtensionCommandLineSwitch`.
- With a non-default `--user-data-dir`, `--remote-debugging-pipe --enable-unsafe-extension-debugging` allows CDP `Extensions.loadUnpacked`. Extensions loaded this way are **session-scoped**: they are gone after the next start, even with developer mode enabled. Browser Mesh therefore reloads its extension each time it launches a dedicated profile.
- After such a reload Chrome may keep running the previously cached service-worker script (even with a bumped manifest version). Moving `Default/Service Worker` out of the profile before launch fixes it. CDP `Storage.clearDataForOrigin` fails for extension origins.
- Native Messaging host manifests are looked up in `<user-data-dir>/NativeMessagingHosts/` — a custom profile does not need anything in the default Chrome directory.

## `chrome.debugger`

- The "… started debugging this browser" infobar is **browser-wide**: attaching to one tab shrinks the viewport of the active tab (≈56 px) even if it is a different one, and it lingers a few seconds after detaching.
- `--silent-debugger-extension-api` still suppresses it (it can only be set by whoever launches Chrome, so it is used for dedicated profiles).
- Concurrent attach is robust: 50 tabs attached in parallel in ~20 ms, 2,000 concurrent `Runtime.evaluate` calls with no errors or crossed replies; background tabs work.
- Attaching twice to the same tab fails with "Another debugger is already attached".
- Cross-site navigation keeps the attachment; navigating to `chrome://` detaches immediately; closing the tab produces `onDetach` with reason `target_closed`.
- While a JavaScript dialog is open, CDP calls into that page hang — check for an open dialog first.

## Native Messaging message size

The limits are **asymmetric**:

| Direction | Limit | Over the limit |
|---|---|---|
| host → extension | 1 MB | Chrome **closes the port and kills the host** |
| extension → host | 64 MiB | `postMessage` throws; the port survives |

Large messages extension → host are also slow (40 MB took ~13 s). Typical payloads: viewport PNG ≈0.3 MB, full-page PNG of a long article ≈4 MB, full accessibility tree of a long page ≈3 MB. Browser Mesh chunks both directions and turns the accessibility tree into compact text inside the extension.

## Service worker lifetime

- While a `connectNative` port is open, the MV3 service worker is not suspended (no reclaim after 90 s idle).
- If the host process dies, the extension can reconnect after ~1 s; if Chrome is killed, the host sees EOF on stdin within a second.

## Input

- Events dispatched with `Input.dispatchMouseEvent` / `dispatchKeyEvent` are `isTrusted === true`, and their `screenX/Y` are computed from the real window position — page scripts cannot tell them apart from user input by their properties. (One observable difference: `pointerdown.pressure` is `0` for CDP mouse presses; real mouse presses report `0.5` per the Pointer Events spec. Not used as a signal.)
- `Input.setIgnoreInputEvents(true)` blocks CDP mouse and key dispatch to that tab, but **not** `Input.insertText`. It only affects the tab of the debugger session that set it.
- On macOS, editing shortcuts dispatched over CDP (`Meta+A`, `Meta+C`, …) need the `commands` field (`selectAll`, `copy`, …) to take effect.
- Lock mode therefore does not use `setIgnoreInputEvents`; it masks the page and cancels the user's events in the window-capture phase (see [architecture.md](architecture.md#lock-mode)). A shadow root in `closed` mode hides its nodes from `composedPath()` for listeners outside it, so a window listener only sees the host element — hits on the overlay's own buttons have to be recognised by position.
- `Page.navigate` defaults to a *typed* transition. Browser Mesh passes `transitionType: "link"` so that `webNavigation`'s `from_address_bar` qualifier only appears when a person used the address bar.

## Verification status (spec §16)

| # | Question | Status |
|---|---|---|
| 1 | Does `setIgnoreInputEvents` also block CDP input? | Yes for mouse / key, not for `insertText` → lock mode uses mask + dispatch window (verified, `e2e/m7.mjs`) |
| 2 | `--silent-debugger-extension-api` on the everyday profile | Still honoured by Chrome 156 (viewport height unchanged) |
| 3 | `chrome.debugger` with many tabs | 50 tabs attached concurrently in 16 ms; 2000 concurrent evaluations, no errors or cross-talk |
| 4 | Native Messaging 1 MB limit | Asymmetric (above); chunked both ways |
| 5 | Service worker after Chrome is killed | Reconnects within ~1 s. **Open:** cold start of a *persistently* installed extension (test instances reinstall it on every launch) — check once on an everyday profile |
| 6 | Telling user input from CDP input | Dispatch-window matching; all automated tests drive the "user" over a second CDP session, which takes the same hit-test path. **Open:** one run with a real mouse and keyboard in front of the machine (yield takeover, lock-mode blocking, `pressure`) |
| 7 | Tailscale identity | `tailscale whois --json` CLI, keyed on `Node.StableID` |
