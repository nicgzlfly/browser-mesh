# Remote support

Help someone who is **not** on your tailnet: they install only the extension, you run the daemon. Your agent then operates their browser for a limited time, with them watching and confirming the risky steps.

```
 your agent ─► your daemon ──ws──► relay (on your machine, opened on demand) ◄──ws── their extension ─► their Chrome
               (helper)            forwards ciphertext only                         (supported, lite mode)
```

## Flow

1. **You open the relay**: `node packages/daemon/cli.mjs support-open auto upnp` (see [Several candidate addresses](#several-candidate-addresses)). It prints a connection code `bm1.…`; send it to the other person. The single-address methods below still work and print a plain address.
2. **They request support**: extension icon → 「远程支援（请别人帮我）…」 → paste the code (or address) → 「请求支援」. Their window shows a **6-digit pairing code**; they read it to you.
3. **You join**: `cli.mjs support-join <code> "<your name>"`. Both sides now show a **6-digit check code**. Compare them over the phone. If they differ, someone is intercepting the connection — they must click 「拒绝」.
4. **They confirm**: the window shows your name, what you may do (view pages; click and type) and a time limit (10 / 30 / 60 minutes, default 30). Nothing happens until they click 「允许」.
5. **Your agent works** with `node: "support"` (or `support:<id>` when several sessions exist) on any `read` / `act` tool.
6. **It ends** when either side disconnects, the time limit is reached, they click 「结束协助」 or 「停止」 on the page label, you run `cli.mjs support-end <id>`, or you trigger the emergency stop. When the last session ends, the relay stops listening and the port mapping is deleted.

## What the supported person controls

- Only `read` and `act` tools. Anything else fails with `SCOPE_DENIED`.
- **Yield mode**: as soon as they move the mouse or type in the controlled tab, the agent pauses until they click 「交还」 (*hand back*).
- **Per-step confirmation** in the extension's own window (agents cannot control extension pages): typing into a password field, clicking a submit button or pressing Enter in a form, any action on payment-looking pages (`checkout`, `payment`, `pay`, `billing`, PayPal, Stripe, Alipay, …), and text typed into a page dialog. `evaluate` is asked about **every time**, showing the code to run (truncated after 600 characters, with the full length noted). No answer within 60 s counts as *no*. Detecting forms and payment pages is heuristic — a script-driven submit may not be recognised, so not every submission is guaranteed to be asked about.
- A log of every step in the support window.

## Security

**End-to-end encryption.** X25519 key agreement, HKDF-SHA-256, one AES-256-GCM key per direction. Nonces are the direction plus a strictly increasing counter that is also bound into the authenticated data, so replayed, reordered, reflected or modified frames are rejected and end the session. Frames are decrypted strictly one at a time, so the same frame delivered twice concurrently is still accepted only once. When a session ends, both sides drop their keys. The relay only sees ciphertext.

**Man-in-the-middle.** The relay has no certificate, and the pairing code travels from the relay to the supported person in the clear, so the code alone does not stop someone on the network path. What does:

- the helper first sends a *commitment* (hash) to its public key and reveals the key only after receiving the other side's key, so an attacker cannot try keys until the check codes collide;
- both sides derive the 6-digit check code from both public keys and the pairing code; an attacker who replaces keys produces different check codes on the two sides, except with a one-in-a-million chance. **The protection depends on actually comparing the check codes.**

**Who can join.** A relay opened by `support-open` accepts *joins* (entering a pairing code) only from your own machine. People on the internet can only open rooms; they cannot guess pairing codes. Codes are single-use and expire after 5 minutes. The relay also caps unauthenticated use: at most 200 connections, a connection must open a room or join within 15 s, a message may have at most 1024 fragments and 16 MB, and protocol violations (wrong WebSocket version, RSV bits, unknown opcodes, oversized or fragmented control frames) close the connection.

**Exposure.** No public port is open by default. `support-open` opens one only for the duration:

| Method | |
|---|---|
| `upnp` | relay on the LAN address + a UPnP-IGD port mapping with a 10-minute lease, renewed at half-life while the relay is open (it expires on its own within 10 minutes if the daemon crashes), deleted when the relay closes |
| `natpmp` | same with NAT-PMP |
| `lan` | LAN address, no mapping (both on the same network) |
| `local` | `127.0.0.1` only (testing, or behind your own tunnel) |
| `external` | your own public entry point (`config relayPublicUrl wss://…`) such as a reverse tunnel or a relay you run elsewhere (`node packages/relay/relay.mjs --host 0.0.0.0 --port 47900 --join any` — then joins are allowed from anywhere and wrong codes are rate-limited per IP) |

Every method except `local` asks for confirmation in the native dialog first, like other privilege changes.

### Several candidate addresses

You usually do not know whether the other person is on your network, behind a router that accepts UPnP, or on a network that only lets ports 80/443 out. `support-open auto [upnp|natpmp]` offers every address that can work at once and packs them into one connection code:

| Candidate | When it is offered |
|---|---|
| `lan` | always (the relay listens on your LAN address) |
| `public` | with `upnp` / `natpmp`, if the port mapping succeeds (if it fails, the other candidates are still offered and the reason is shown) |
| `external` | if `relayPublicUrl` is configured (the relay also listens on `127.0.0.1` for your tunnel) |

The extension tries them in order, 5 seconds each, and when none works it lists what went wrong for each, with the usual cause: a LAN address that does not answer (not on the same network, Wi-Fi client isolation, a firewall between subnets), a LAN address that refuses (the macOS incoming-connections prompt or a firewall), a public address that does not answer (the router mapping did not take, or the network only lets 80/443 out), an entry point that does not answer (a company PAC proxy taking WebSocket connections).

Security is the same for every candidate — pairing code, end-to-end encryption, per-step confirmation. As soon as the pairing succeeds, the daemon sees which address the other side used and closes what is not needed: the port mapping unless they came in through it, and the `127.0.0.1` listener unless they came through your tunnel; the LAN listener stays open while the port mapping forwards to it.

The relay closes after 10 minutes without a session.

## Commands

```
cli.mjs support-open auto [upnp|natpmp]
cli.mjs support-open [upnp|natpmp|lan|local|external]
cli.mjs support-join <pairing code> [your name]
cli.mjs support-status
cli.mjs support-end <id>
cli.mjs support-close
```

## Limits

- The helper's name shown to the supported person is self-declared; the check code is what authenticates the connection.
- `storage` with per-step confirmation (spec) is not offered yet, because the `storage` tools do not exist yet.
- Ending a session releases every controlled tab in that browser, including tabs controlled through a local daemon if one is also installed.
- Tested on one machine (loopback relay). A real session across the internet and the UPnP mapping on your router have not been part of the automated tests (`e2e/upnp-once.mjs` performs one add / verify / delete cycle when run with `BM_E2E_TOUCH_NETWORK=1`).
