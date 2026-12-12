# agy-webui

Self-hosted web UI for the `agy` CLI: streaming chat, tool-call inspection, browsable history, and **multi-machine control** (local + remote hosts over SSH).

<p align="center">
  <img src="docs/picker-dark.png" alt="Machine picker" width="820" />
</p>

[中文文档](README.zh-CN.md) · [Deployment examples](deploy/) · MIT licensed

```
browser ──HTTP(S)──> server.mjs ──stdin/stdout (stream-json)──> agy
                        │
                        ├── local:  spawn agy
                        └── remote: ssh <host> agy
```

## Features

- **Two agents** — `agy` and `codex`; pick one per hostname (see [Agents](#agents)).
- **Streaming output** — consumes `agy --input-format stream-json --output-format stream-json` and renders text deltas as they arrive.
- **Tool-call cards** — arguments and output are collapsible; long output is fetched on demand so opening a history entry stays fast.
- **Real history** — reads the CLI's own storage (agy's `~/.gemini/antigravity*/conversations/*.db`, codex's `~/.codex/sessions/**/rollout-*.jsonl`), so sessions created by the CLI or other clients show up too. Read-only: existing data is never modified.
- **Paged history** — only the latest 10 turns load first; older turns stream in on demand, so even 30 MB conversations open instantly.
- **Multi-machine** — declare local and SSH hosts in `machines.json`; the home page shows online state and latency, and `/<machineId>` opens that machine.
- **Auth** — scrypt password hashing, HMAC-signed cookies, login rate limiting, optional Cloudflare Access (SSO).
- **Settings popover** — model, reasoning effort, mode, working directory and `--dangerously-skip-permissions` in one panel, with a compact summary row under the composer. The working directory is an autocomplete combobox: type a prefix, arrow-key through matching folders, Enter to descend, `↑` to go up.
- **Responsive** — drawer sidebar on phones, safe-area padding, touch-friendly targets, 16 px inputs (no iOS zoom).
- **Light / dark themes** — follows the system preference, manual override is remembered.

## Requirements

| Dependency | Version | Notes |
|---|---|---|
| Node.js | ≥ 23.4 | Uses the built-in `node:sqlite` (Node 22.5+ works with `--experimental-sqlite`); Node 24 recommended |
| agy | any recent version | Must be on `PATH`, or set `AGY_BIN` |
| OpenSSH | any | Only for remote machines; key-based login required |

Remote hosts also need `agy` installed and a `python3` interpreter (used to read their conversation databases read-only).

## Quick start

```bash
git clone https://github.com/starwinks/agy-webui.git
cd agy-webui
cp machines.example.json machines.json   # edit as needed
npm start
```

Open <http://127.0.0.1:7788>. On first start a random access password is generated:

```
[auth] generated access password: XXXXXXXXXXXX
[auth] also written to .../data/password.txt (0600)
```

Or supply your own:

```bash
AGY_WEBUI_PASSWORD='a-strong-password' npm start
```

> To rotate the password, delete `data/auth.json` and `data/password.txt` and restart, or set `AGY_WEBUI_PASSWORD`.

## Configuration

### Session settings

<p align="center">
  <img src="docs/settings-dark.png" alt="Session settings" width="560" />
</p>

The gear button next to **Send** opens the session settings: model, reasoning effort, mode, working directory (with directory autocomplete) and the `--dangerously-skip-permissions` switch. Choices are stored per machine in `localStorage` and applied on the next turn; changing them restarts the underlying agy process with the new flags.

Models whose name already encodes an effort level (e.g. `gemini-4-neon-xhigh`) lock the effort control, since agy rejects a conflicting `--effort`.

### Agents

Two CLI agents are supported. Each request is resolved to exactly one agent:

1. `x-agent` header (used by the UI),
2. `?agent=` query parameter,
3. the `hosts` map in `machines.json`,
4. a `codex.` / `agy.` hostname prefix,
5. otherwise `agy`.

```json
{
  "hosts": { "agy.example.com": "agy", "codex.example.com": "codex" },
  "machines": [ /* ... */ ]
}
```

| | `agy` | `codex` |
|---|---|---|
| Transport | one long-lived process, `--input-format stream-json` | one process per turn, `codex exec --json` (resumed with `codex exec resume <id>`) |
| Text output | token deltas | whole message when the item completes |
| History | conversation DB (`steps` table) | rollout JSONL (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`) |
| Titles | summary DB | `~/.codex/session_index.jsonl`, else first user message |
| Effort | `--effort low…max` | `-c model_reasoning_effort=low|medium|high` |
| Mode | `--mode accept-edits|auto|plan` | `-s read-only|workspace-write` / `--dangerously-bypass-approvals-and-sandbox` |
| Models | `agy models` | `~/.codex/models_cache.json` |

Because codex prints a message only once the item is complete, its replies appear in blocks rather than character by character; tool cards still appear as each command starts and finishes.

### Machines

`machines.json` (see `machines.example.json`; the real file is git-ignored):

```json
{
  "hosts": { "agy.example.com": "agy", "codex.example.com": "codex" },
  "machines": [
    { "id": "local", "label": "This host", "kind": "local", "cwd": "~" },
    { "id": "gpu1", "label": "GPU node", "kind": "ssh", "host": "gpu1", "cwd": "~/projects" }
  ]
}
```

| Field | Meaning |
|---|---|
| `id` | Appears in the URL (`/<id>`); lowercase letters, digits, `_`, `-` |
| `label` | Display name |
| `kind` | `local` or `ssh` |
| `host` | For `ssh`: a host from `~/.ssh/config`, or `user@host` |
| `cwd` | Default working directory; absolute for local (relative resolves against the repo), `~` allowed for remote |
| `agy` | Optional path to the agy binary (useful remotely when the login shell is not a full environment) |
| `codex` | Optional path to the codex binary |

Remote connections run with `BatchMode=yes`, so password-less key auth must already work (`ssh <host> true` succeeds). Connect timeout is 8 s; online status is cached for 15 s and is probed for the agent the hostname selects (`agy --version` vs `codex --version`).

`~` is expanded on the remote side before use, so `"cwd": "~"` works even though the path is quoted.

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `7788` | Listen port |
| `HOST` | `127.0.0.1` | Listen address; keep loopback when behind a proxy |
| `AGY_BIN` | `agy` | Local agy binary |
| `AGY_WEBUI_PASSWORD` | — | Fixed access password (≥ 8 chars) |
| `AGY_WEBUI_MACHINES` | `./machines.json` | Machine list path |
| `AGY_HOME` | — | Override agy data dir (defaults to scanning both `~/.gemini/antigravity-cli` and `~/.gemini/antigravity`) |
| `AGY_IDLE_MS` | `1200000` | Idle session reaping time (ms) |
| `CF_ACCESS_TEAM_DOMAIN` | — | e.g. `yourteam.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | — | Access application audience tag |

## Exposing it publicly

The server only listens on `127.0.0.1`. The recommended path is a Cloudflare Tunnel — no open ports:

```bash
cloudflared tunnel create agy-webui
cloudflared tunnel route dns agy-webui agy.example.com
```

`~/.cloudflared/agy-webui.yml`:

```yaml
tunnel: <tunnel-id>
credentials-file: /home/<user>/.cloudflared/<tunnel-id>.json

ingress:
  - hostname: agy.example.com
    service: http://127.0.0.1:7788
    originRequest:
      httpHostHeader: agy.example.com
  - service: http_status:404
```

```bash
cloudflared --config ~/.cloudflared/agy-webui.yml tunnel run
```

`deploy/` contains `cloudflared.yml.example`, `agy-webui.service.example` and `agy-tunnel.service.example` — adapt them into systemd units for auto-start.

### Cloudflare Access (optional)

Create an Access application for the hostname in Zero Trust, then set:

```bash
CF_ACCESS_TEAM_DOMAIN=yourteam.cloudflareaccess.com
CF_ACCESS_AUD=<application audience tag>
```

With this enabled, requests carrying a valid `Cf-Access-Jwt-Assertion` (RS256 signature, `aud`/`iss`/`exp` checked) pass through; everyone else still needs the password.

## API

Everything except `/api/session`, `/api/login` and `/api/logout` requires authentication.

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/session` | Current auth state and mode |
| `POST` | `/api/login` | `{ password }` → HttpOnly cookie |
| `POST` | `/api/logout` | Clears the cookie |
| `GET` | `/api/machines` | Machines with online state, version, latency |
| `GET` | `/api/m/<id>/models` | Available models on that machine |
| `GET` | `/api/m/<id>/conversations?force=1` | Conversation list (id / title / time / size) |
| `GET` | `/api/m/<id>/history/<conv>?limit=10&before=N` | Paged history: `turns`, `from`, `totalTurns` |
| `GET` | `/api/m/<id>/history/<conv>/step/<idx>/output` | Full output of one tool call |
| `POST` | `/api/m/<id>/chat` | Sends a message, returns `application/x-ndjson` |
| `POST` | `/api/m/<id>/turns/<turnId>/stop` | Interrupts the running turn |

Stream events from `/api/m/<id>/chat`:

```jsonc
{"event":"turn","turnId":"…","conversationId":null,"sessionKey":"…"}
{"event":"init","conversation_id":"…","cwd":"…"}
{"event":"step_update","step_update":{"step_index":2,"step_type":"tool","state":"ACTIVE","tool_name":"run_command","tool_info":{"parameters":{}}}}
{"event":"step_update","step_update":{"step_index":3,"step_type":"agent_response","state":"ACTIVE","text_delta":"…"}}
{"event":"result","result":{"status":"SUCCESS","response":"…","usage":{}}}
```

Send `conversationId` and `sessionKey` on follow-up requests to reuse the long-lived agy child process; if it was reaped, the session resumes cold with `--conversation <id>`.

## How it works

- `server.mjs` — HTTP routing, auth gating, NDJSON streaming, static files.
- `agy-store.mjs` — read-only parser for agy's SQLite conversation databases (with its own protobuf decoder) that rebuilds turns and tool cards from the `steps` table.
- `machines.mjs` — machine registry, SSH invocation, remote conversation-reader script, online probing.
- `auth.mjs` — password hashing, signed cookies, rate limiting, Cloudflare Access JWT verification.
- `public/` — build-free front end (native ES modules, hand-rolled Markdown rendering).

Remote history is fetched with a single `ssh` call that pipes a small Python script into the remote `python3`; the raw steps come back base64-encoded and are parsed by the same local parser — so both local and remote machines render identically.

## Security notes

- The server runs `agy` as its own user, and `agy` can read/write files and execute commands. **Treat it as a shell exposure**: password or Access is mandatory, never expose it unprotected.
- Passwords are stored as salted scrypt hashes (`data/auth.json`, mode 0600); cookies are HMAC-signed, HttpOnly, SameSite=Lax, and gain `Secure` over HTTPS.
- Failed logins are rate-limited per source IP (`cf-connecting-ip` / `x-real-ip` preferred).
- Responses carry a CSP (no inline scripts/styles), `X-Frame-Options: DENY`, `nosniff`, `no-referrer`.
- Static serving rejects path traversal; conversation IDs are validated as UUIDs.
- Remote mode adds no sandbox — permissions equal those of the SSH account.

## Known limitations

- codex replies are delivered per completed message item, not as token deltas.
- One hostname should be served by **one** tunnel connector. If you split hostnames across machines, give each machine its own tunnel — two connectors on the same tunnel with different ingress rules make requests fail intermittently (404) on the connector that lacks the rule.

- agy's stream-json protocol is undocumented; the implementation follows the observed event format and needs occasional adjustment when agy changes.
- History parsing is read-only; if agy changes its protobuf schema, old history may degrade to "no record" without affecting new chats.
- Remote mode requires `python3` and password-less SSH; Windows remotes are not supported.
- No multi-user support: one instance, one password.

## License

[MIT](LICENSE)
