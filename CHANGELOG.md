# Changelog

## 0.1.0 — first public release

First release. An early preview: read the [platform table](README.md#platform-support-and-verification) for what has been verified where.

### Browser control

- MCP server over stdio and Streamable HTTP (loopback only) with 45 tools — tabs, navigation, accessibility snapshots with element refs, screenshots, click / type / fill forms / keys / scroll / hover, JS evaluation, dialogs, console logs, file upload, downloads, HTTP Basic authentication, FedCM account choice, browser lifecycle and windows, and `batch` for several steps in one round trip. See the [tool reference](docs/tools.md).
- Works with your everyday Chrome profile (MV3 extension + Native Messaging + `chrome.debugger`) or with dedicated profiles the daemon launches over `--remote-debugging-pipe`; never `--remote-debugging-port`.
- A visible control overlay with yield and lock modes, and clicks that report `INPUT_NOT_DELIVERED` instead of pretending when a background tab did not receive them.

### Safety

- Scoped grants (`read`, `act`, `browser_admin`, `settings`, `system`, `browser_ui`, …) that agents can request and a person approves.
- Site policies (`allow` / `read_only` / `deny`), read-only defaults for password managers, payment dashboards and account-security pages, and opt-in regional presets.
- A human confirmation gate for every privilege change: a native dialog on macOS, Windows Hello on Windows; environments where other programs could answer the dialog refuse by default.
- Emergency stop and a local audit log that never stores typed text.
- Saved passwords can be used but never read: after Chrome autofills a password, scripts are refused on that page and `find` never returns password values.

### Chrome's own interface (opt-in)

- A separate UI helper — `BrowserMeshUIHelper.app` on macOS (Accessibility), `BrowserMeshUIHelper.exe` on Windows (UI Automation) — that answers only the daemon and touches only Chrome. Fixed actions for the "Save password?" bubble and site permission requests, checked afterwards so a press that the browser ignored is reported, not claimed.

### Across devices

- Control a host's browser from another device on your Tailscale network, or from any device with only the [controller client](docs/networking.md#controlling-from-windows--linux).
- Remote support: help someone who installs only the extension, over an end-to-end encrypted relay you open on demand, with a check code both people compare.

### Platforms

- macOS and Linux hosts; Windows hosting as a preview. On a real Windows laptop: installation, Windows Hello confirmation, local control of a dedicated profile and control from a Mac. The Windows UI helper has passed end to end in CI on a Windows VM but not on a real machine; uninstall and Windows as a controller are not verified yet.

### Fixed during Windows testing

- The daemon decided whether it was in a desktop session from the `SESSIONNAME` variable, which a logon task does not have, so Windows Hello was never shown and every privilege change was refused. It now asks Windows for its session id and whether it is interactive.
- `schtasks /End` left the daemon running (it ends only `conhost`, not the `.cmd` wrapper's child). The daemon and the Windows UI helper now exit when the processes that started them are gone, and install / uninstall end a daemon or helper left from an earlier install.
- Reinstalling on Linux now restarts the running daemon instead of leaving the old one.
- Errors from external commands that are expected and ignored (a task that is not running, a process that already exited) are no longer printed.

### Known limitations

See [README](README.md#known-limitations), [the UI helper's limitations](docs/install.md#known-limitations-of-the-ui-helper), [working with the screen locked](docs/install.md#when-the-screen-is-locked-macos) and [what the security model does not protect against](docs/security.md#limitations--what-this-does-not-protect-against). The in-browser interface and the messages returned to agents are in Chinese for now.
