# Cross-device control (Tailscale)

An agent on one device can drive a browser on another device of the same [Tailscale](https://tailscale.com) network (tailnet). Each device runs its own daemon; the agent talks to its local daemon as usual and adds `node` to a tool call. The local daemon forwards the call to the other daemon's peer port, and the **host** — the device that owns the browser — decides whether to allow it.

```
 agent ──MCP──► daemon (laptop) ──TCP, tailnet──► daemon (host) :47800 ──► extension ──► Chrome
                 forwards, audits                   whois → identity, grants, audit
```

## Requirements

- Tailscale installed and signed in on both devices. The CLI is looked up in the usual install locations (macOS: `/usr/local/bin`, `/opt/homebrew/bin`, the app bundle; Windows: `%ProgramFiles%\Tailscale\tailscale.exe`; Linux: `/usr/bin`, `/usr/sbin`, `/usr/local/bin`, `/snap/bin`), then `PATH`; override with `BM_TAILSCALE`. Without it, cross-device features are disabled and calls with `node` fail with `PEER_UNAVAILABLE`; everything local keeps working.
- The **host** (the device with the browser) runs the full install — macOS or Linux (Windows untested, see [install.md](install.md#windows)). The **controlling** device runs either the full install or just the [controller client](#controlling-from-windows--linux) (Windows, Linux, macOS).

## Peer port

- Port **47800**, bound to the device's **Tailscale IPv4 address only**. If Tailscale is not running yet when the daemon starts, the daemon retries every 10 s; it never falls back to `0.0.0.0` or any other interface.
- Protocol: newline-delimited JSON over TCP. One connection per local session and target device.

## Identity

When a connection arrives, the host runs `tailscale whois <source ip:port>` and uses the resulting **`Node.StableID`** as the device identity. Nothing the other side says about itself is trusted, except the agent name, which is only a label *within* that device:

```
tailnet:<StableID>:<agent>
```

`whois` tells devices apart, not people — every device signed in to your tailnet belongs to the same user. Sign cross-device grants per device (`StableID`), not per agent, unless you trust every process on that device equally.

## First contact and grants

1. **Joining.** The first time a new device calls a tool, the host shows a native dialog: *新节点接入* (*new node wants to join*), with the device name and StableID. Approving adds it to the host's node table. A denied device is not asked about again for 10 minutes. Discovery (`mesh_list_nodes`) never triggers the dialog.
2. **Joining grants nothing.** A joined device starts with `NO_GRANT`. It can call `mesh_request_grant` with `node` (the host approves it like any other request), or the host signs one in advance:

   ```bash
   node packages/daemon/cli.mjs grant '{"controller":"tailnet:<StableID>:*","scopes":["read","act"],"validity_type":"period","expires_at":"2026-11-07T18:00:00Z","approval":"pre_approved"}'
   ```

   Every cross-device grant goes through the confirmation dialog, which names the device and says whether it has joined yet.
3. **Validity** works as for local agents: `temporary` grants are bound to the requesting connection and end when the caller's session ends; `period` grants stop working at `expires_at`; `schedule` grants only inside their window; `standing` until revoked.
4. **Removing a device** (`cli.mjs node-rm <StableID>`) deletes it from the node table, revokes all its grants and drops its connections. It takes effect without a dialog (it lowers privileges).

## Controlling from Windows / Linux

Any device with Node.js ≥ 18 and Tailscale can be a **controller** with `packages/client/mesh-client.mjs`: a stdio MCP server that forwards every tool call straight to a host's peer port. It has no host features, never touches a local browser and keeps no data on disk. Its dependencies are plain JavaScript (`@modelcontextprotocol/sdk`, `zod`), so a normal `npm install` works on every platform.

```bash
git clone … browser-mesh && cd browser-mesh && npm install
claude mcp add browser-mesh -- node /path/to/browser-mesh/packages/client/mesh-client.mjs --node studio-mac
```

| Option | Env | |
|---|---|---|
| `--node <name>` | `BM_NODE` | default target node; without it every call needs `node` |
| `--peer <ip:port>` | `BM_EXTRA_PEERS` (comma-separated) | extra peer addresses to probe (non-default ports) |
| `--agent <name>` | `BM_CONTROLLER` | label shown to the host (default `mesh-client@<hostname>`) |

The client is one session: when the agent's MCP process exits, its connection closes and any `temporary` grant it obtained ends. Identity is still decided by the host's `whois` on the connection — `--agent` is only a label, and any identity fields added to the protocol are ignored.

## Using it from an agent

```
mesh_list_nodes                                   → local, plus every tailnet device running Browser Mesh:
                                                    joined or not, browsers, the grants you hold there
tabs_list   { "node": "studio-mac" }              → runs on that device's browser
navigate    { "node": "studio-mac", "url": "…" }
mesh_request_grant { "node": "studio-mac", "scopes": ["read", "act"], "validity_type": "period", "expires_in_minutes": 60 }
```

`node` accepts the name shown by `mesh_list_nodes`, the device's host name, StableID or Tailscale IP, optionally with `:port`. Omitted or `local` means this device. Calls are not relayed further: a host refuses a forwarded call that names yet another node.

## Emergency stop and audit

- Stopping either side cuts cross-device control: the host drops all peer connections and refuses new calls with `STOPPED`; a stopped caller refuses to forward.
- Both sides audit. The host records the call under `tailnet:<StableID>:<agent>` with the grant that allowed it; the caller records it with the target `node`.

## Configuration

| Key | Default | |
|---|---|---|
| `extraPeers` | `[]` | additional `ip:port` peers to probe — devices on a non-default port, or several instances on one machine for testing |

`cli.mjs nodes` shows the peer port state and the node table.

## Testing on one machine

`e2e/peer.mjs` runs two isolated daemons on the same Mac (different data directories and ports, `extraPeers` pointing one at the other). Both connect from the same Tailscale address, so `whois` resolves both to this machine's StableID — the protocol, identity lookup, join dialog, grants, expiry and emergency stop are all exercised, but a second physical device has not been part of the automated tests.

```bash
e2e/isolated.sh e2e/peer.mjs     # daemon → daemon
e2e/isolated.sh e2e/client.mjs   # controller client → daemon
```

The controller client has only been run on macOS so far; Windows and Linux are untested.
