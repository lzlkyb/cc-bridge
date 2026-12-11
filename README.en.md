# cc-bridge — Install it where your files live; connect AI from anywhere

[![Latest release](https://img.shields.io/github/v/release/lzlkyb/cc-bridge)](https://github.com/lzlkyb/cc-bridge/releases)
[![License](https://img.shields.io/github/license/lzlkyb/cc-bridge)](LICENSE)
[![Stars](https://img.shields.io/github/stars/lzlkyb/cc-bridge)](https://github.com/lzlkyb/cc-bridge/stargazers)
[![Downloads](https://img.shields.io/github/downloads/lzlkyb/cc-bridge/total)](https://github.com/lzlkyb/cc-bridge/releases)

> **中文** | [README.md](README.md)（更详细，含架构细节与部署流程）

**cc-bridge** is a **bidirectional MCP bridge** — a native desktop app (Windows / macOS, Tauri 2 + Rust) that you install **on the machine where your files live**. Any MCP-capable AI client — Claude Code, Codex, WorkBuddy, or any generic MCP client — can then connect to it from anywhere and work on those files with full protection: path whitelist, audit log, automatic backups, one-click restore.

Installer size: **11.8 MB** (Windows `.exe`) / **15.2 MB** (macOS `.zip`).

The same app also packs four tools you will actually use: an **SSH workbench** (tabs, split panes, SFTP, remote file editing, port forwarding), a **Claude Code GUI** (multi-session, diff preview on approval), **phone pairing** (approve tool calls from your phone's browser), and a **model relay** (expose your own model endpoint to the remote side).

## Screenshots

> All captured from the **v3.5.3 release build** on Windows (light theme), unedited. Paths, host names and user names are redacted.

**Connect** — the left card tells you whether the chain is up, the right side carries metrics and health; the onboarding wizard sits below.

![Connect page](docs/images/ui-connect.png)

**SSH workbench** — connection list on the left (groupable, importable), terminal / file panel / split panes on the right.

![SSH workbench](docs/images/ui-terminal.png)

**Claude Code GUI** — several sessions side by side, with the actual diff shown at approval time.

![Chat page](docs/images/ui-chat.png)

**Security** — whitelist roots, read-only mode and command execution as three separate gates, with risky states flagged inline.

![Security page](docs/images/ui-security.png)

**Audit log** — every call recorded (tool, param summary, source, duration, status), filterable.

![Audit log](docs/images/ui-logs.png)

**Network & access (settings)** — relay toggle, listen address, port, MCP transport, HTTPS remote access and firewall status all on one card.

![Settings page](docs/images/ui-settings.png)

## Two modes, one app

| | **Mode A** — remote AI → local files | **Mode B** — local AI → remote files |
|---|---|---|
| Where the AI runs | Remote Linux server (VPS, cluster) | Your laptop / local machine |
| Where the files live | Your local Windows / macOS | Another Windows / macOS box (home desktop, office machine) |
| Network | Same LAN / VPN (HTTP + Bearer), or any network via an SSH reverse tunnel (bridge stays loopback-only) | Across the internet (**built-in self-signed HTTPS**, or reverse proxy + Let's Encrypt) |
| Typical story | "Claude Code on my VPS edits the repo on my Windows workstation — no more scp / SSHFS." | "My cloud Codex works on the toolchain that only exists on my office Windows machine." |

> The rule is simple: **install the bridge where the files are; the AI connects from the other side.** Both directions use the same installer, the same port, and the same security model.

## Four things in one app

Using it purely as an MCP bridge is fine, but the installer gives you four:

| | What it does | Who uses it |
|---|---|---|
| **① MCP bridge** | 25 tools: read/write files, search, run commands, direct large-file transfer, view images, batch round trips. The remote AI operates everything inside the whitelist | Claude Code on a VPS / remote Linux |
| **② SSH workbench** | Multi-tab terminal, left/right and top/bottom split panes, SFTP manager, **remote file editor** (edit server code in the panel), port forwarding (`-L`/`-D`/`-R`), import from Xshell / FinalShell / MobaXterm / SecureCRT / WinSCP / WindTerm / electerm / Tabby / Termius / mRemoteNG / OpenSSH config | You |
| **③ Claude Code GUI** | Graphical Claude Code: multiple sessions side by side, Markdown rendering, `@` file references, diff shown at approval time, resumable after interrupt | You |
| **④ Phone pairing** | Scan a QR code on your phone and get in: see what a session is waiting for, **approve or reject from the phone**, send messages, watch the terminal. Approve while away from your desk | When you are not at the keyboard |

Plus a **model relay**: point your own (or your company's) model endpoint at the remote side — pick a provider and the address and auth style fill themselves in, and the config can be written to the remote host in one click.

> All four share one security model: path whitelist, audit log, backup before write, group restore. ②③④ go over local Tauri IPC only — **never through MCP, so the remote AI cannot touch them**.

## Three real setups

| Setup | AI runs on | Files live on | Mode |
|---|---|---|---|
| **Claude Code on a VPS edits the repo on my laptop** (the one people ask about) | rented VPS / work cluster | your Windows / macOS | A |
| **Laptop at home works on the project on the office machine** | laptop | office Windows desktop | B |
| **Local AI tidies assets sitting on the NAS** | your machine | that other box | B |

The first one, step by step:

1. Install cc-bridge **on the machine that holds the files** (11.8 MB, double-click).
2. The connect page shows an MCP endpoint and a bearer token; add one MCP entry in **Claude Code on the VPS**.
3. After that, "read `src/app.tsx`" and "change these three spots" land on **your machine** — the code is never uploaded anywhere, and the edit shows up in your editor immediately.
4. Every write is audited and auto-backed-up; a bad batch can be reverted as a group.
5. Anything outside the allow-list is refused.

> **The AI can run anywhere; the files stay where they are.** Putting Claude Code on a VPS buys compute and bandwidth — it is not a reason to hand over your source. The same setup covers "code must not leave the intranet, but we want a cloud model".

## Quick start (~1 minute)

**Step 1 (both modes)** — download and install on **the machine where the files live**, from [Releases](https://github.com/lzlkyb/cc-bridge/releases):

| OS | Download | Install |
|---|---|---|
| **Windows 10/11** | `cc-bridge_x.x.x_x64-setup.exe` | Run the installer |
| **macOS** (Apple Silicon) | `cc-bridge_x.x.x_aarch64-apple-darwin.zip` | Unzip into Applications; first launch is blocked by Gatekeeper — see the [macOS notes in the Chinese README](README.md#macos-安装与更新说明) |

> Intel Mac (x86_64) and Linux builds are not available yet.

**Step 2** — open the **Security** page and add your working directories to the path whitelist (default: deny everything).

### Mode A: remote AI → local files (LAN / VPN / SSH reverse tunnel)

3. On the **Connect** page, copy the generated command and run it on the remote Linux box:

   ```bash
   claude mcp add --transport http cc-bridge http://<LAN-IP>:7823/mcp --header "Authorization: Bearer <token>"
   ```

4. Done — the remote AI client can now read, search, and edit your local files.

> **Two ways to reach your machine:**
>
> **Same LAN / VPN** — the generated command works as-is.
>
> **Claude Code on a server (recommended tunnel connection)** — under **Connect → Connect Claude Code**, select the tunnel method and your server to configure a fixed address. After about 45 seconds without a heartbeat, the old SSH session releases its listener; when the network returns, the app reconnects on the same port without adding MCP again. The server needs Linux 5.3+ and Python 3.9+; no service installation or SSH configuration changes are required.
>
> **Across networks** (your machine is behind NAT, there is no VPN, or the VPS cannot route back): click the port-forward button on that connection in the [SSH workbench](#ssh-workbench-for-humans-not-the-ai) and add a row to the **server → local** table — server port `7823` (or your actual port), local target `127.0.0.1`, local target port `7823`. Then point the command at `http://127.0.0.1:7823/mcp`. No inbound port, no public IP, no self-signed certificate — traffic rides the existing SSH connection.
>
> ⚠️ This is not a general NAT-traversal service: no relay, so it **fails when both ends are behind NAT**; `-R` binds the server loopback by default, so other users on that host can still reach the port (the token is the remaining guard); binding `0.0.0.0` depends on sshd's `GatewayPorts`.
>
> Either way, never expose the bridge as plain HTTP on the public internet (see Known limitations).

### Mode B: local AI → remote files (across the internet)

3. In **Settings › Security › HTTPS remote access**, enable HTTPS with one click — a self-signed certificate is generated (bound to all NIC IPs), and a **SHA-256 fingerprint** is displayed.
4. On **the machine running the bridge**, open the Connect page wizard, pick your AI tool, and copy the snippet — URLs switch to `https://` automatically; then carry the URL and token over to your local AI tool's config.
5. **Verify the fingerprint** between the settings page and your local copy of the cert (man-in-the-middle protection).
6. Wire it into your tool: Claude Code (CLI + `NODE_EXTRA_CA_CERTS`), Codex (`~/.codex/config.toml`, TOML), WorkBuddy (`~/.workbuddy/mcp.json`, JSON), or any MCP client (bare URL + headers). Details: [client compatibility matrix](docs/client-compatibility.md).

> Public-internet guardrails: strong-token enforcement when remote access is on, automatic IP ban after repeated 401s (default 5 → 15 min), fail-closed path whitelist. With a domain, prefer a reverse proxy + Let's Encrypt — templates in [reverse-proxy.md](docs/reverse-proxy.md).

## Architecture

```
Mode A                                Mode B
┌──────────────────────┐             ┌────────────────────────────┐
│ Remote Linux (any MCP AI)  │       │ Laptop (any MCP client)    │
└──────────┬───────────┘             └──────────┬─────────────────┘
           │ MCP / HTTP (LAN/VPN)               │ MCP / HTTPS (self-signed or proxy)
           ▼                                    ▼
┌─────────────────────────────────────────────────────────────┐
│  The machine with the files (Windows / macOS)               │
│  └─ cc-bridge ── single-process Tauri 2 desktop app         │
│       ├─ Embedded axum HTTP(S) server ── MCP JSON-RPC       │
│       │        + 25 tools + validation + backups + rate      │
│       │          limiting + 401 ban + audit log             │
│       ├─ SQLite config store (atomic updates)               │
│       ├─ Built-in SSH (russh + PTY) ── terminal / SFTP /    │
│       │          port forwarding                            │
│       └─ React frontend (Tauri IPC, management panel)       │
│            Local-only (not over MCP, invisible to the AI):  │
│            SSH workbench · Claude Code GUI · phone · relay  │
└─────────────────────────────────────────────────────────────┘
```

Key decisions: pure-Rust backend compiled into the Tauri binary (no Node sidecar), axum embedded in the Tauri process exposing the MCP port, frontend talks over Tauri IPC only (the token is for remote clients), SQLite instead of config.json, append-only JSONL audit log.

## What the AI gets: 25 MCP tools

File operations: `list_allowed_roots` (discover the whitelist), `list_directory`, `read_files` (batch, line ranges, encoding detection incl. GBK→UTF-8; oversized results return actionable guidance instead of a truncated body), `write_files` (auto-backup before overwrite), `edit_files` (unique-match string replace, preserves encoding, `expectCount` assertion), `notebook_edit` (Jupyter), `delete_files`, `move_files`, `copy_files`, `create_directory`, `remove_directory`, `search_files` (glob + content/regex, with a soft deadline that returns partial results labeled as incomplete), `analyze_file` (encoding + language + heuristic symbol counts), `view_image` (returns an image as an MCP image block — a few thousand tokens instead of hundreds of thousands of base64 chars; optional crop/downscale/re-encode). File transfer: `prepare_upload` / `prepare_download` — one-time signed URLs so bytes never enter the conversation (sha256-verified, streamed, atomic, backed up).

Efficiency & control: `batch` (N tool calls in one round trip; oversized sub-results are replaced by `omitted:true` placeholders with a pointer to the standalone tool), `run_command` (shell, **off by default**; foreground or background), `wait_command` (wait for a background command to finish, or until a regex matches, in one round trip — no polling loop; filters output server-side, does not kill on timeout), `get_command_output` (incremental stdout/stderr pull), `stop_command` (kills the whole process tree; the entry survives so the last output is still retrievable), `push_notification` (desktop notification, optional compile-time feature), `change_sets` (per-requirement change log for external review — **off by default**).

External MCP bridging: `mcp_list_servers` (list bridged external MCP servers + their tools), `mcp_proxy` (invoke a tool on an external server — ⚠️ separate process, **not** constrained by the path whitelist, blocked entirely in read-only mode).

## Security model

- **Path whitelist** — canonicalize + ancestor traversal checks; symlink escape and path traversal rejected; error messages include the current whitelist so the AI never guesses.
- **Bearer token** — constant-time comparison, 32-char random.
- **Rate limiting** — sliding window (default 100 req/min → 429).
- **401 ban** — repeated auth failures ban the source IP (default 5 → 15 min) when remote access is on.
- **Automatic backups** — before every write/delete/overwrite, timestamped, auto-pruned, with per-file diff and group restore in the panel.
- **Audit log** — every call with tool, params, result, source IP, duration; retention configurable (default 30 days).
- **Transport** — HTTP + Bearer for trusted LAN/VPN only (over an SSH reverse tunnel the traffic is SSH-encrypted and the bridge stays on loopback, so that is not a public exposure); built-in **self-signed HTTPS** (fingerprint verification advised) or reverse proxy + Let's Encrypt for the public internet. Defaults are conservative: remote access off until explicitly enabled, fail-closed whitelist, command execution off.

## SSH workbench (for humans, not the AI)

The **Terminal** page (Ctrl+2) is a full SSH workbench, not an MCP tool — remote AI clients cannot reach it. It goes over local Tauri IPC only.

- **Terminal** — system OpenSSH + PTY + xterm.js; password or key auth (credentials encrypted at rest with aes-gcm), multi-tab sessions with keepalive, copy/paste through the WebView clipboard.
- **Split panes** — left/right and top/bottom, so one pane can `tail -f` while you type in the other. Reconnecting does not wipe the previous output.
- **File transfer over a russh long connection** — Windows' bundled OpenSSH has no ControlMaster, so every `ssh.exe` / `scp.exe` pays a full handshake (measured at ~11 s on this setup, dominated by server-side PAM). The file panel therefore speaks **russh + the SFTP subsystem**: directory listing, read/write, upload and download multiplexed over one connection, zero handshakes. If russh fails to negotiate with an old server, or the server disables the sftp subsystem, it falls back to the older helper / scp path.
- **SFTP manager** — browse, upload/download with progress and cancel (batch transfers reuse the same connection instead of reconnecting per file), mkdir, delete, rename. Dropping files onto the terminal puts them in the remote current directory.
- **Remote file editor** — double-click a source file on the server and edit it in a CodeMirror pane with encoding detection and a backup before save; no download-edit-upload cycle.
- **Import existing connections** — the app probes for Xshell / FinalShell / MobaXterm / SecureCRT / WinSCP / WindTerm / electerm / Tabby / Termius / mRemoteNG / OpenSSH config, and imports the ones you tick (groups, order and saved passwords included). PuTTY keeps its sessions in the registry: export a `.reg` first, then use "import from file".
- **Port forwarding** (`-L` local → server, `-D` SOCKS5, `-R` server → local) is configured per connection and runs in its own process, so it keeps working with no terminal open. The `-R` rule is what makes Mode A work across networks: the remote Claude Code connects to its own `127.0.0.1:7823` and the traffic comes back over the SSH tunnel. Reconnects back off from 2 s to 60 s, but stop immediately on auth failure or when the server asks for interactive input (2FA, forced password change) instead of hammering it; listening on a non-loopback address is flagged in the UI as an exposure risk. Manual start/stop each write one audit entry (connection name + rule summary; automatic reconnects are not logged) — this is a long-lived network channel, so "when was it opened, and to where" has to stay answerable afterwards.

## Claude Code GUI

The **Chat** page (Ctrl+5) is a graphical Claude Code that sits next to the terminal rather than replacing it: multiple sessions side by side, Markdown with syntax highlighting, `@` file references, the actual diff shown when a tool call needs approval, a per-round change set, and interrupt-then-resume without losing the conversation.

## Phone pairing

Scan a QR code with your phone's browser — no app to install. See which session is waiting, approve or reject tool calls from the phone, send a message, and watch the terminal (long lines wrap to the screen width, with mouse clicks and on-screen keys). Pairing codes are single-use and expire in 60 seconds; each device gets its own token (stored only as a hash), and a new pairing fires a notification you can revoke from the device list. The phone-facing entry is deliberately minimal — `/mcp` and `/transfer` are not served there, so pointing a tunnel at it does not expose the MCP port to the internet.

## Tech stack

| Layer | Tech |
|---|---|
| Desktop framework | Tauri 2 (system WebView: WebView2 / WKWebView) |
| Backend | Rust, axum 0.8, tokio |
| Config store | SQLite (rusqlite 0.32 bundled) |
| Concurrency | DashMap 6 |
| Built-in SSH | russh 0.63 + russh-sftp 4 (persistent file-panel connection) |
| PTY | portable-pty 0.8 (ConPTY / Unix pty) |
| Crypto | subtle 2 (constant-time), aes-gcm 0.10, rand, rcgen 0.13 |
| TLS | rustls + axum-server |
| Frontend | React 18 + TypeScript 5 + Vite 6, TailwindCSS 4, TanStack Query 5 |
| Terminal | xterm.js 6 (fit / webgl / search / unicode11 addons) |
| Editor | CodeMirror 6 (remote file editing, 15 languages) |
| Packaging | NSIS (Windows), `.app` + `ditto` zip (macOS) |
| Platforms | Windows 10/11, macOS (Apple Silicon) |

## Known limitations

- Windows 10/11 and macOS (Apple Silicon) only — no Intel Mac or Linux builds yet.
- **Platform differences.** Firewall auto-allow, desktop-shortcut creation, and instant IP-change events are Windows-only. On macOS the app polls for IP changes every 5 s, and desktop notifications have not been verified on real hardware yet (they may report `pushed: false`).
- **Direct** public-internet access to the bridge is supported only via the built-in self-signed HTTPS or a reverse proxy + Let's Encrypt. The bridge does no tunneling or NAT traversal itself — for Mode A across networks use the SSH reverse tunnel (`-R`) in the terminal, which reuses your existing SSH connection rather than acting as a relay. Plain HTTP must not be exposed publicly.
- **Port-forward listen addresses accept `0.0.0.0` / `*`.** The UI shows a one-line exposure warning but does not block it (this project deliberately has no confirmation dialogs — safety comes from allowlists, full auditing and reversible backups). With `-L` / `-D`, a non-loopback listen address means anyone on that network segment can reach that local port; with `-R`, whether the server's network can reach it also depends on the remote `GatewayPorts` setting. The default is `127.0.0.1`, which is safe unless you change it.
- Self-signed-certificate compatibility varies by client — see the [honest compatibility matrix](docs/client-compatibility.md) instead of promises.
- `analyze_file` uses regex heuristics, not a parser. `delete_files` only deletes single files, not directories (by design).
- **Light theme × Claude Code theme tracking**: the terminal answers OSC 10/11 color queries on behalf of xterm.js, so Claude Code's `theme: auto` correctly follows the bridge's light/dark theme (no black user-message blocks on light backgrounds). Older Claude Code versions without auto mode need a manual `/theme light`.
- MCP is implemented as manual JSON-RPC dispatch (no rmcp SDK macros, no protocol negotiation).
- The SSH terminal needs an OpenSSH client on the machine (bundled with Windows 10/11 and macOS; a few trimmed images need `Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0`).

## Docs (Chinese, more detailed)

- [Architecture / flows / build & deploy](README.md)
- [Client compatibility matrix](docs/client-compatibility.md)
- [Reverse proxy templates (Caddy / nginx)](docs/reverse-proxy.md)
- [Security review of all MCP tools](docs/MCP工具安全审查报告-2026-07-12.md)

## Contributing

Issues and PRs are welcome. Read these first:

- [CONTRIBUTING.md](CONTRIBUTING.md) — branch model, local gates, code conventions, commit format
- [docs/dev-setup.md](docs/dev-setup.md) — toolchain, WebView2, common setup errors
- [SECURITY.md](SECURITY.md) — report vulnerabilities privately, not in a public issue

Fast path:

```bash
git clone git@github.com:lzlkyb/cc-bridge.git
cd cc-bridge/desktop
npm ci && npm run setup:hooks
npm run dev
```

Before pushing: `npm run check` (frontend) and `npm run check:rust` (Rust) — same gates CI runs.

## License

See [LICENSE](LICENSE).