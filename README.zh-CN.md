# agy-webui

`agy` CLI 的自托管 Web 界面：流式对话、工具调用可视化、历史会话浏览，以及**多机器管理**（本机 ＋ SSH 远程主机）。

<p align="center">
  <img src="docs/picker-dark.png" alt="机器选择" width="820" />
</p>

[English](README.md) · [部署示例](deploy/) · MIT 许可

```
浏览器 ──HTTP(S)──> server.mjs ──stdin/stdout (stream-json)──> agy
                      │
                      ├── 本机: spawn agy
                      └── 远程: ssh <host> agy
```

## 特性

- **双 agent** — `agy` 与 `codex`，按域名选择（见「Agent」）。
- **流式输出**：直接消费 `agy --input-format stream-json --output-format stream-json`，文本按增量渲染。
- **工具调用卡片**：参数与输出可折叠；输出较长时按需加载，打开历史不卡顿。
- **真实历史**：直接读取 agy 自己的会话库（`~/.gemini/antigravity*/conversations/*.db`），CLI 或其它客户端创建的对话也能看到；只读访问，绝不改动已有数据。
- **分页加载**：默认只取最近 10 轮，向上翻页按需加载，几十 MB 的会话也能秒开。
- **多机器**：在 `machines.json` 里声明本机 / SSH 主机，首页展示在线状态与延迟，`/<machineId>` 直接进入对应机器。
- **鉴权**：scrypt 密码哈希 + HMAC 签名 cookie，登录限流；可选 Cloudflare Access（SSO）免密。
- **设置面板**：模型、推理强度、模式、工作目录、`--dangerously-skip-permissions` 收在一个弹层里，输入框下方有一行状态摘要芯片。工作目录是可输入的自动补全框：输入前缀后方向键选择、Enter 进入、`↑` 返回上一级。
- **响应式**：手机端抽屉侧栏、安全区适配、触摸友好的点击区域、16px 输入（iOS 不缩放）。
- **深浅色主题**：跟随系统，手动切换会被记住。

## 环境要求

| 依赖 | 版本 | 说明 |
|---|---|---|
| Node.js | ≥ 23.4 | 用到内置 `node:sqlite`（Node 22.5+ 可用 `--experimental-sqlite`）；推荐 Node 24 |
| agy | 任意近期版本 | 需要在 `PATH` 中，或用 `AGY_BIN` 指定 |
| OpenSSH | 任意 | 仅远程模式需要，要求免密登录（密钥） |

远程主机同样需要安装 `agy`，并具备 `python3`（用于只读解析会话库）。

## 快速开始

```bash
git clone https://github.com/starwinks/agy-webui.git
cd agy-webui
cp machines.example.json machines.json   # 按需修改
npm start
```

打开 <http://127.0.0.1:7788>。首次启动会生成随机访问密码：

```
[auth] 已生成访问密码: XXXXXXXXXXXX
[auth] 同时保存在 .../data/password.txt（0600）
```

也可以自己指定：

```bash
AGY_WEBUI_PASSWORD='你的强密码' npm start
```

> 修改密码：删除 `data/auth.json` 与 `data/password.txt` 后重启，或设置 `AGY_WEBUI_PASSWORD`。

## 配置

### 会话设置

<p align="center">
  <img src="docs/settings-dark.png" alt="会话设置" width="560" />
</p>

点输入框右侧的齿轮打开会话设置：模型、推理强度、模式、工作目录（带目录补全）以及「跳过权限确认」开关。设置按机器保存在 `localStorage`，在下一轮生效；修改后会以新参数重启底层的 agy 进程。

模型名本身带强度后缀时（如 `gemini-4-neon-xhigh`），推理强度会被锁定，因为 agy 会拒绝冲突的 `--effort`。

### Agent

支持两种 CLI agent，每个请求只会落到其中一个：

1. `x-agent` 请求头（前端使用）
2. `?agent=` 查询参数
3. `machines.json` 里的 `hosts` 映射
4. 域名前缀 `codex.` / `agy.`
5. 其余情况默认 `agy`

```json
{
  "hosts": { "agy.example.com": "agy", "codex.example.com": "codex" },
  "machines": [ /* ... */ ]
}
```

| | `agy` | `codex` |
|---|---|---|
| 传输 | 常驻进程 + `--input-format stream-json` | 每轮一个进程，`codex exec --json`（续聊用 `codex exec resume <id>`） |
| 文本输出 | 逐 token 增量 | 消息项完成时整段给出 |
| 历史 | 会话库（`steps` 表） | rollout JSONL（`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`） |
| 标题 | 摘要库 | `~/.codex/session_index.jsonl`，否则取首条用户消息 |
| 强度 | `--effort low…max` | `-c model_reasoning_effort=low|medium|high` |
| 模式 | `--mode accept-edits|auto|plan` | `-s read-only|workspace-write` / `--dangerously-bypass-approvals-and-sandbox` |
| 模型 | `agy models` | `~/.codex/models_cache.json` |

codex 只在消息项完成时输出，所以回复是一段一段出现的，不会逐字滚动；工具卡片仍会随命令开始/结束即时更新。

### 机器

`machines.json`（参考 `machines.example.json`；真实文件已被 `.gitignore` 忽略）：

```json
{
  "hosts": { "agy.example.com": "agy", "codex.example.com": "codex" },
  "machines": [
    { "id": "local", "label": "本机", "kind": "local", "cwd": "~" },
    { "id": "gpu1", "label": "GPU 节点", "kind": "ssh", "host": "gpu1", "cwd": "~/projects" }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `id` | 出现在 URL 中（`/<id>`）；只允许小写字母、数字、`_`、`-` |
| `label` | 界面显示名 |
| `kind` | `local` 或 `ssh` |
| `host` | `ssh` 模式下的主机名，取自 `~/.ssh/config`，或 `user@host` |
| `cwd` | 默认工作目录；本机用绝对路径（相对路径基于项目目录），远程支持 `~` |
| `agy` | 可选，agy 可执行文件路径（远程登录 shell 环境不完整时有用） |

远程连接使用 `BatchMode=yes`，即必须已配置密钥登录（`ssh <host> true` 能直接成功）。连接超时 8 秒，在线状态缓存 15 秒。

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `7788` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；放在反向代理后面时保持本地回环 |
| `AGY_BIN` | `agy` | 本机 agy 路径 |
| `AGY_WEBUI_PASSWORD` | — | 固定访问密码（≥8 位） |
| `AGY_WEBUI_MACHINES` | `./machines.json` | 机器清单路径 |
| `AGY_HOME` | — | 覆盖 agy 数据目录（默认同时扫描 `~/.gemini/antigravity-cli` 与 `~/.gemini/antigravity`） |
| `AGY_IDLE_MS` | `1200000` | 空闲会话回收时间（毫秒） |
| `CF_ACCESS_TEAM_DOMAIN` | — | 例：`yourteam.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | — | Access 应用的 Audience Tag |

## 公网访问

服务默认只监听 `127.0.0.1`，推荐用 Cloudflare Tunnel 暴露，无需开放端口：

```bash
cloudflared tunnel create agy-webui
cloudflared tunnel route dns agy-webui agy.example.com
```

`~/.cloudflared/agy-webui.yml`：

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

`deploy/` 下提供了 `cloudflared.yml.example`、`agy-webui.service.example` 与 `agy-tunnel.service.example`，可改成 systemd 单元开机自启。

### Cloudflare Access（可选）

在 Zero Trust 里为该域名建 Access 应用，然后设置：

```bash
CF_ACCESS_TEAM_DOMAIN=yourteam.cloudflareaccess.com
CF_ACCESS_AUD=<application audience tag>
```

开启后，携带合法 `Cf-Access-Jwt-Assertion` 的请求直接通过（RS256 验签，校验 `aud`/`iss`/`exp`），其余访客仍走密码登录。

## API

除 `/api/session`、`/api/login`、`/api/logout` 外均需登录。

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/session` | 当前登录状态与鉴权模式 |
| `POST` | `/api/login` | `{ password }`，成功返回 HttpOnly cookie |
| `POST` | `/api/logout` | 清除 cookie |
| `GET` | `/api/machines` | 机器列表 + 在线状态、版本、延迟 |
| `GET` | `/api/m/<id>/models` | 该机器可用模型 |
| `GET` | `/api/m/<id>/conversations?force=1` | 会话列表（id / 标题 / 时间 / 大小） |
| `GET` | `/api/m/<id>/history/<conv>?limit=10&before=N` | 分页历史，返回 `turns`、`from`、`totalTurns` |
| `GET` | `/api/m/<id>/history/<conv>/step/<idx>/output` | 某次工具调用的完整输出 |
| `POST` | `/api/m/<id>/chat` | 发送消息，返回 `application/x-ndjson` 流 |
| `POST` | `/api/m/<id>/turns/<turnId>/stop` | 中断当前回合 |

`/api/m/<id>/chat` 的流事件：

```jsonc
{"event":"turn","turnId":"…","conversationId":null,"sessionKey":"…"}
{"event":"init","conversation_id":"…","cwd":"…"}
{"event":"step_update","step_update":{"step_index":2,"step_type":"tool","state":"ACTIVE","tool_name":"run_command","tool_info":{"parameters":{}}}}
{"event":"step_update","step_update":{"step_index":3,"step_type":"agent_response","state":"ACTIVE","text_delta":"…"}}
{"event":"result","result":{"status":"SUCCESS","response":"…","usage":{}}}
```

同一对话的后续请求带上 `conversationId` 与 `sessionKey` 即可复用常驻的 agy 子进程；进程被回收后会以 `--conversation <id>` 冷恢复上下文。

## 工作方式

- `server.mjs`：HTTP 路由、鉴权、NDJSON 流、静态资源。
- `agy-store.mjs`：只读解析 agy 的 SQLite 会话库（自带 protobuf 解码器），把 `steps` 还原成「轮次 + 工具卡片」。
- `machines.mjs`：机器清单、SSH 调用、远程会话库读取脚本、在线探测。
- `auth.mjs`：密码哈希、签名 cookie、限流、Cloudflare Access JWT 校验。
- `public/`：无构建步骤的前端（原生 ES module + 手写 Markdown 渲染）。

远程历史通过一次 `ssh` 把 Python 解析脚本喂给远端 `python3`，返回 base64 编码的原始步骤，由本地同一套解析器处理——本机与远程的显示逻辑完全一致。

## 安全说明

- 服务会以运行用户身份执行 `agy`，而 `agy` 能读写文件、执行命令。**把它当成 shell 暴露面**：只给自己用，务必开启密码或 Access，不要裸奔在公网。
- 密码用 scrypt 加盐哈希存储（`data/auth.json`，0600）；cookie 为 HMAC 签名、HttpOnly、SameSite=Lax，经 HTTPS 时自动加 `Secure`。
- 登录失败按来源 IP 限流（优先 `cf-connecting-ip` / `x-real-ip`）。
- 响应带 CSP（无内联脚本/样式）、`X-Frame-Options: DENY`、`nosniff`、`no-referrer`。
- 静态资源做了目录穿越校验；会话 ID 严格校验 UUID 格式。
- 远程模式不做额外沙箱，权限等同该 SSH 账号。

## 已知限制

- codex 的回复按消息项整段到达，不是 token 级增量。
- 一个域名只应由**一个**隧道连接器提供。若要把不同域名分到不同机器，请给每台机器建各自的隧道 —— 同一隧道的多个连接器如果 ingress 不同，请求落到缺少该规则的连接器上会间歇性 404。

- `agy` 的 stream-json 协议未公开，实现基于实测事件格式；agy 升级导致字段变化时需要同步调整。
- 会话库为只读解析，若 agy 改动 protobuf schema，历史展示可能降级为「无记录」，不影响新对话。
- 远程模式依赖 `python3` 与免密 SSH；不支持 Windows 远端。
- 无内置多用户/多租户：一个实例一个密码。

## License

[MIT](LICENSE)
