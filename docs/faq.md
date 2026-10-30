# FAQ

**Why not just use `--remote-debugging-port`?**
It opens an unauthenticated control port to anything on the machine, and since Chrome 136 it does not work on your default profile anyway. Browser Mesh uses an extension for the everyday profile and `--remote-debugging-pipe` (held by the daemon only) for dedicated profiles.

**Everyday profile or dedicated profile?**
Everyday: zero setup, the agent uses your existing sign-ins — and can act on them. Dedicated: sign in once inside the dedicated profile; the agent only reaches what you signed in to there, there is no debugging infobar, and agents can start / stop it. For unattended work prefer dedicated.

**The "started debugging this browser" bar appears in my everyday Chrome.**
That is Chrome's own warning for `chrome.debugger`. It cannot be hidden unless Chrome is started with `--silent-debugger-extension-api`, which only applies to browsers the launcher controls (dedicated profiles).

**An agent got `SCOPE_DENIED` / `NO_GRANT`.**
It needs a grant for that scope. It can call `mesh_request_grant`; approve the request in the extension popup or on <http://127.0.0.1:47801/status>, then confirm on the host (a native dialog on macOS, Windows Hello on Windows, zenity / kdialog on Linux under Wayland — see [who can answer the dialog](security.md#who-can-answer-the-dialog)).

**I never see the confirmation dialog.**
The daemon runs in your login session (LaunchAgent on macOS, a `systemd --user` unit on Linux, a logon task on Windows — never a Windows service, which runs in session 0 and cannot show dialogs) and shows the dialog there. If nobody is logged in to the GUI (or the screen is not visible, e.g. no remote-desktop session), requests time out and are denied after `confirmTimeoutSec`.

**I pressed the emergency stop. How do I continue?**
`node packages/daemon/cli.mjs resume` and approve the dialog. Restarting the daemon does not lift a stop.

**The agent stopped with `USER_TAKEOVER`.**
You (or something) clicked or typed in the controlled tab. Click 「交还」 (*hand back*) in the label at the bottom right of the page.

**Can an agent on another computer use my browser?**
Yes, over Tailscale: daemons on different devices peer on port 47800 (Tailscale address only), identify each other with `tailscale whois`, and every new device and every cross-device grant goes through the confirmation dialog. See [networking.md](networking.md).

**Windows / Linux?**
Both can host a browser. Windows is a preview: installation, the Windows Hello confirmation, local control of a dedicated profile and control from another device have run on a real Windows machine; the UI helper, uninstall and Windows as a controller have not — see [README](../README.md#platform-support-and-verification). On Linux the daemon, Native Messaging and the confirmation gate have run in a container with Xvfb, but not with Chrome and the extension; there is no UI helper. Install with `node scripts/install.mjs` on both ([install.md](install.md)). Any device with Node.js can also be just a [controller](networking.md#controlling-from-windows--linux).

**Can I install only the extension?**
Not for your own use. The extension has no agent interface of its own: agents talk to the daemon, and the daemon drives the browser through the extension. Without a daemon the extension retries the Native Messaging connection every second, shows no badge (the icon's tooltip says 「未连接 daemon」, *not connected*) and does nothing. Run the full install on the machine whose browser you want agents to use.
The one exception is [remote support](remote-support.md): the person **being helped** installs only the extension and connects to the helper's daemon through a relay, for a limited time and with their confirmation.

**Is it safe?**
Read [security.md](security.md), especially the limitations: any process running as your user can tamper with the daemon's files, and on macOS anything with the Accessibility permission can click the confirmation dialog.
