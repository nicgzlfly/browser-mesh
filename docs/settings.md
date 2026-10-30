# Browser settings and system access

Tools in the `settings` and `system` scopes. Both scopes are **off** by default: an agent has to request them (`mesh_request_grant`) and you approve.

## Settings: three layers

The key decides the layer:

| Key | Layer | Works on | |
|---|---|---|---|
| `proxy` | extension API (`chrome.proxy`) | every profile | per-profile proxy, e.g. `{"mode":"fixed_servers","rules":{"singleProxy":{"host":"127.0.0.1","port":8080}}}`, `{"mode":"direct"}`, `{"mode":"system"}` |
| `privacy.<group>.<name>` | extension API (`chrome.privacy`) | every profile | e.g. `privacy.services.passwordSavingEnabled`, `privacy.network.webRTCIPHandlingPolicy` |
| `content.<type>` + `pattern` | extension API (`chrome.contentSettings`) | every profile | site permissions; `permission_grant` is a shortcut |
| `font.defaultFontSize` / `defaultFixedFontSize` / `minimumFontSize` | extension API (`chrome.fontSettings`) | every profile | |
| `pref.<name>` | `chrome://settings` (`chrome.settingsPrivate`) | dedicated profiles only | any preference the settings page exposes, e.g. `pref.browser.show_home_button`. The daemon opens a background settings tab over the profile's debugging pipe and closes it afterwards; it does not click the page, so settings-page redesigns do not break it. Values are type-checked against the preference first (a wrong type would crash Chrome). |
| `policy.<PolicyName>` | enterprise policy | — | **staged only**, see below |

Editing the profile's `Preferences` file directly is not used: Chrome protects many keys with an HMAC and resets them.

### Change log and rollback

Every `settings_set` / `permission_grant` reads the current value and records it in `audit.db` (`settings_changes`, state `pending`) **before** writing, then marks the change `applied` or `failed`. A change that failed halfway still has its record and can be rolled back; the error message names the change id. Changes to the same setting are serialized.

- `settings_rollback` undoes one change (default: the caller's latest one). If the setting was not controlled by Browser Mesh before, rollback releases control (`clear`) instead of writing the old value, so browser defaults or other extensions take over again. Site permissions (`content.*`) can only be cleared per type through the extension API, so rolling one back clears Browser Mesh's rules of that type and re-applies the others that are still active: the rolled-back site is left with no explicit rule and follows the browser default again.
- Changes to the same setting are undone newest first; rolling back an older one while a newer one is active is refused.
- `settings_get` without a key lists recent changes.

A value that another extension or a policy overrides is reported in the result (`levelOfControl`).

## Fewer pop-ups for unattended profiles

Browser bubbles that nobody is there to click block an unattended agent. `cli.mjs quiet [dedicated|dedicated:<name>]` turns these off in a **dedicated profile** started by the daemon (it refuses any other profile — your everyday profile is left alone):

| Preference | Effect |
|---|---|
| `credentials_enable_service` = false | no "Save password?" |
| `profile.password_manager_leak_detection` = false | no "Password found in a data breach" |
| `autofill.profile_enabled` = false | no "Save address?" |
| `autofill.credit_card_enabled` = false | no "Save card?" |
| `download.prompt_for_download` = false | downloads do not ask where to save |
| `download_bubble.partial_view_enabled` = false | the download bubble does not open by itself |
| `translate.enabled` = false | no "Translate this page?" |

Each item goes through the normal settings path, so it gets its own change number in the change log and can be undone with `settings_rollback`. The default for site notification prompts is not included: the preference that controls it could not be verified, so block notifications per site with `permission_grant` instead. To get the same behaviour in the everyday profile, change these in `chrome://settings` yourself.

## Enterprise policies (staged, never written by the daemon)

Writing Chrome policies needs administrator rights, so the daemon only keeps a staging file (`$BM_HOME/policy-staging.json`) and exports it:

```bash
node packages/daemon/cli.mjs policy-export ~/Desktop/chrome-policy
```

| File | Platform | Install (by a human, with admin rights) |
|---|---|---|
| `browser-mesh-chrome.mobileconfig` | macOS (recommended) | double-click → System Settings → Privacy & Security → Profiles |
| `com.google.Chrome.plist` | macOS without MDM | copy to `/Library/Managed Preferences/` (root-owned) |
| `chrome-policy.reg` | Windows | import as administrator (`HKLM\SOFTWARE\Policies\Google\Chrome`) |
| `browser-mesh.json` | Linux | copy to `/etc/opt/chrome/policies/managed/` |

`APPLY.txt` in the same directory repeats these steps. Restart Chrome afterwards and check `chrome://policy`. The daemon never runs `sudo`, never writes `/Library/Managed Preferences` and never calls `defaults` on system domains.

## System access

| Tool | Off until | |
|---|---|---|
| `system_file_read` / `system_file_write` | you open directories: `cli.mjs config systemDirs /path/a,/path/b` | Paths are resolved with symlinks followed and must stay inside an opened directory; writing through a symlink is refused. Reads are capped at 5 MB. |
| `system_clipboard` | `cli.mjs config allowClipboard true` | plain text |
| `system_screenshot` | macOS: Screen Recording granted to the daemon's `node`; Linux: a desktop session and a capture tool ([install.md](install.md#linux)); Windows: a desktop session | see below |

Opening a directory or the clipboard is a privilege increase and shows the confirmation dialog; closing them does not. File contents, clipboard text and screenshots are never written to the audit log (only their length).

**Screen Recording (macOS).** Before capturing, the daemon calls `CGPreflightScreenCaptureAccess`, which only checks and never prompts. Without the permission the tool returns `NO_PERMISSION` with instructions: System Settings → Privacy & Security → Screen & System Audio Recording → enable the `node` binary that runs the daemon, then restart the daemon. Browser Mesh never triggers the system permission prompt itself. The capture is written to a random file in `$BM_HOME/run/` (mode 600) and deleted as soon as it is read.

Native dialogs outside the browser (print, keychain) are not covered yet.
