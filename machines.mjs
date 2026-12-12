import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = process.env.AGY_WEBUI_MACHINES || path.join(ROOT, 'machines.json');

const SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function isValidMachineId(id) {
  return typeof id === 'string' && SLUG.test(id);
}

function readConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (Array.isArray(raw.machines) && raw.machines.length) {
      return {
        machines: raw.machines,
        hosts: raw.hosts && typeof raw.hosts === 'object' ? raw.hosts : {},
        file: CONFIG_FILE,
      };
    }
  } catch {}
  // 默认只带本机；新增机器请参考 machines.example.json
  return {
    machines: [{ id: 'local', label: '本机', kind: 'local', cwd: '.' }],
    hosts: {},
    file: null,
  };
}

function normalize(entry, index) {
  const kind = entry.kind === 'ssh' ? 'ssh' : 'local';
  const id = isValidMachineId(entry.id) ? entry.id : `machine${index + 1}`;
  return {
    id,
    label: typeof entry.label === 'string' && entry.label ? entry.label : id,
    kind,
    // 本地: 解析成绝对路径; 远程: 原样保留（~ 由远端 shell 展开）
    cwd:
      kind === 'local'
        ? path.resolve(ROOT, typeof entry.cwd === 'string' && entry.cwd ? entry.cwd : '.')
        : typeof entry.cwd === 'string' && entry.cwd
          ? entry.cwd
          : '~',
    host: kind === 'ssh' && typeof entry.host === 'string' ? entry.host : null,
    agy: typeof entry.agy === 'string' && entry.agy ? entry.agy : 'agy',
    codex: typeof entry.codex === 'string' && entry.codex ? entry.codex : 'codex',
    // 未显式声明时两种 agent 都允许，实际可用性由探测决定
    agents: Array.isArray(entry.agents)
      ? entry.agents.filter((name) => name === 'agy' || name === 'codex')
      : ['agy', 'codex'],
  };
}

const config = readConfig();

export const machines = new Map(
  config.machines.map((entry, index) => {
    const machine = normalize(entry, index);
    return [machine.id, machine];
  }),
);

export const configFile = config.file;

// hostname -> agent，用来让 codex.example.com 走 codex、agy.example.com 走 agy
export const hostAgents = Object.fromEntries(
  Object.entries(config.hosts || {})
    .filter(([, agent]) => agent === 'agy' || agent === 'codex')
    .map(([host, agent]) => [host.toLowerCase(), agent]),
);

export function machineList() {
  return [...machines.values()].map((m) => ({
    id: m.id,
    label: m.label,
    kind: m.kind,
    host: m.host,
    cwd: m.kind === 'local' ? m.cwd : undefined,
    agents: m.agents,
  }));
}

export function getMachine(id) {
  return isValidMachineId(id) ? machines.get(id) || null : null;
}

// --------------------------------------------------------------- ssh helpers

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function sshArgs(machine, remoteCommand) {
  return [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=8',
    '-o',
    'ServerAliveInterval=30',
    '-o',
    'ServerAliveCountMax=3',
    machine.host,
    remoteCommand,
  ];
}

export function sshCommand(machine, args) {
  return args.map(shellQuote).join(' ');
}

export function runSsh(machine, command, { timeout = 20000, input = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', sshArgs(machine, command), { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      reject(new Error('ssh 超时'));
    }, timeout);
    child.stdout.on('data', (data) => (out += data));
    child.stderr.on('data', (data) => (err += data));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve({ out, err });
      reject(Object.assign(new Error(err.trim() || `ssh 退出码 ${code}`), { code, out }));
    });
    if (input != null) child.stdin.end(input);
  });
}

export function spawnRemoteAgy(machine, args, cwd) {
  const command = `cd ${shellQuote(cwd)} && exec ${shellQuote(machine.agy)} ${args
    .map(shellQuote)
    .join(' ')}`;
  return spawn('ssh', sshArgs(machine, command), { stdio: ['pipe', 'pipe', 'pipe'] });
}

// ----------------------------------------------------- conversation reader CLI

const REMOTE_SCRIPT = String.raw`
import sys, os, json, sqlite3, base64

HOMES = [os.path.expanduser("~/.gemini/antigravity-cli"),
         os.path.expanduser("~/.gemini/antigravity")]

def connect(path):
    return sqlite3.connect("file:%s?mode=ro" % path, uri=True)

def db_files():
    files = {}
    for home in HOMES:
        directory = os.path.join(home, "conversations")
        if not os.path.isdir(directory):
            continue
        for name in os.listdir(directory):
            if not name.endswith(".db"):
                continue
            cid = name[:-3]
            full = os.path.join(directory, name)
            try:
                st = os.stat(full)
            except OSError:
                continue
            prev = files.get(cid)
            if prev is None or st.st_mtime > prev["mtimeMs"]:
                files[cid] = {"mtimeMs": int(st.st_mtime * 1000),
                              "size": st.st_size, "path": full}
    return files

def summaries():
    out = {}
    for home in HOMES:
        f = os.path.join(home, "conversation_summaries.db")
        if not os.path.exists(f):
            continue
        try:
            con = connect(f)
            rows = con.execute(
                "select conversation_id,title,step_count,status from conversation_summaries"
            ).fetchall()
            con.close()
        except Exception:
            continue
        for cid, title, steps, status in rows:
            steps = steps or 0
            prev = out.get(cid)
            if prev is None or steps >= prev["stepCount"]:
                out[cid] = {"title": (title or "").strip(),
                            "stepCount": steps,
                            "status": status or ""}
    return out

def first_user_text(path):
    try:
        con = connect(path)
        row = con.execute(
            "select step_payload from steps where step_type = 14 order by idx limit 1"
        ).fetchone()
        con.close()
    except Exception:
        return None
    if not row or row[0] is None:
        return None
    data = bytes(row[0])

    def varint(buf, i):
        v = 0; s = 0
        while i < len(buf):
            b = buf[i]; i += 1
            v |= (b & 0x7f) << s; s += 7
            if not (b & 0x80):
                return v, i
        raise ValueError("eof")

    def fields(buf):
        i = 0; out = []
        while i < len(buf):
            key, i = varint(buf, i)
            f, w = key >> 3, key & 7
            if w == 0:
                v, i = varint(buf, i); out.append((f, w, v))
            elif w == 2:
                n, i = varint(buf, i)
                out.append((f, w, buf[i:i+n])); i += n
            elif w == 5:
                out.append((f, w, buf[i:i+4])); i += 4
            elif w == 1:
                out.append((f, w, buf[i:i+8])); i += 8
            else:
                raise ValueError("wire")
        return out

    try:
        top = fields(data)
        body = next(v for f, w, v in top if f == 19 and w == 2)
        inner = fields(body)
        text = None
        for f, w, v in inner:
            if w == 2 and f in (2, 3):
                try:
                    candidate = v.decode("utf-8")
                except UnicodeDecodeError:
                    continue
                if candidate.strip():
                    text = candidate
                    break
        if text is None:
            return None
        text = text.lstrip("\n")
        if text[:1] in ("c", "C"):
            text = text[1:]
        return text.strip()[:80] or None
    except Exception:
        return None

def cmd_list():
    files = db_files()
    meta = summaries()
    rows = []
    for cid, item in files.items():
        info = meta.get(cid)
        if info is not None and info["stepCount"] == 0:
            continue
        title = (info or {}).get("title") or ""
        if not title:
            title = first_user_text(item["path"])
        if not title:
            continue
        rows.append({
            "id": cid,
            "title": title,
            "mtimeMs": item["mtimeMs"],
            "size": item["size"],
            "status": (info or {}).get("status", ""),
        })
    Print = json.dumps(rows)
    sys.stdout.write(Print)

def locate(cid):
    files = db_files()
    return files.get(cid)

def user_step_indexes(con):
    return [r[0] for r in con.execute(
        "select idx from steps where step_type = 14 order by idx"
    ).fetchall()]

def cmd_history(cid, before, limit):
    item = locate(cid)
    if item is None:
        sys.stdout.write(json.dumps({"turns": [], "from": 0, "total": 0}))
        return
    con = connect(item["path"])
    users = user_step_indexes(con)
    total = len(users)
    end = total if before is None else max(0, min(before, total))
    start = max(0, end - limit)
    if not users:
        con.close()
        sys.stdout.write(json.dumps({"turns": [], "from": 0, "total": 0}))
        return
    low = users[start]
    high = users[end] if end < total else None
    sql = "select idx, step_type, status, step_payload from steps where idx >= ?"
    args = [low]
    if high is not None:
        sql += " and idx < ?"
        args.append(high)
    rows = con.execute(sql + " order by idx", args).fetchall()
    con.close()
    payload = []
    for idx, stype, status, blob in rows:
        if blob is None:
            continue
        payload.append({
            "idx": idx,
            "step_type": stype,
            "status": status,
            "payload": base64.b64encode(bytes(blob)).decode("ascii"),
        })
    sys.stdout.write(json.dumps({"turns": payload, "from": start, "total": total}))

def cmd_step(cid, step):
    item = locate(cid)
    if item is None:
        sys.stdout.write(json.dumps({"payload": None}))
        return
    con = connect(item["path"])
    row = con.execute(
        "select step_payload from steps where idx = ? and step_type = 132", (step,)
    ).fetchone()
    con.close()
    blob = bytes(row[0]) if row and row[0] is not None else None
    sys.stdout.write(json.dumps({
        "payload": base64.b64encode(blob).decode("ascii") if blob else None
    }))

def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode == "list":
        cmd_list()
    elif mode == "history":
        cid = sys.argv[2]
        before = None if sys.argv[3] == "-" else int(sys.argv[3])
        limit = int(sys.argv[4])
        cmd_history(cid, before, limit)
    elif mode == "step":
        cmd_step(sys.argv[2], int(sys.argv[3]))
    else:
        sys.stderr.write("unknown mode")
        sys.exit(2)

main()
`;

// ----------------------------------------------------------- remote adapters

const CACHE_TTL = 8000;
const cache = new Map();

function cached(key, ttl, loader) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = loader();
  cache.set(key, { at: Date.now(), value });
  value.catch(() => cache.delete(key));
  return value;
}

async function runScript(machine, args, timeout = 25000) {
  const { out } = await runSsh(
    machine,
    sshCommand(machine, ['python3', '-', ...args]),
    { timeout, input: REMOTE_SCRIPT },
  );
  return JSON.parse(out);
}

export async function remoteConversations(machine, force = false) {
  const key = `list:${machine.id}`;
  if (force) cache.delete(key);
  return cached(key, CACHE_TTL, () =>
    runScript(machine, ['list'], 40000).then((rows) => rows),
  );
}

export async function remoteHistory(machine, id, { before = null, limit = 10 } = {}) {
  const args = ['history', id, before == null ? '-' : String(before), String(limit)];
  return runScript(machine, args, 60000);
}

export async function remoteToolOutput(machine, id, step) {
  const data = await runScript(machine, ['step', id, String(step)]);
  if (!data.payload) return null;
  return Buffer.from(data.payload, 'base64');
}

export async function remoteModels(machine) {
  return cached(`models:${machine.id}`, 3600_000, async () => {
    const { out } = await runSsh(
      machine,
      sshCommand(machine, [machine.agy, 'models']),
      { timeout: 40000 },
    );
    return parseModels(out);
  });
}

export function parseModels(out) {
  const list = [];
  for (const raw of out.split('\n')) {
    const line = raw.trim();
    if (!line || /^Fetching/i.test(line)) continue;
    const [id, label] = line.split('\t');
    if (id && /^[a-z0-9][a-z0-9._-]*$/i.test(id)) list.push({ id, label: (label || id).trim() });
  }
  return list;
}

// --------------------------------------------------------------- probe status

const probes = new Map();

export async function probeMachine(machine, agent = 'agy', ttl = 15000) {
  const cacheKey = `${machine.id}:${agent}`;
  const hit = probes.get(cacheKey);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const bin = agent === 'codex' ? machine.codex : machine.agy;
  const started = Date.now();
  const value = (async () => {
    if (machine.kind === 'local') {
      return new Promise((resolve) => {
        const child = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {}
        }, 8000);
        child.stdout.on('data', (data) => (out += data));
        child.stderr.on('data', (data) => (err += data));
        child.on('error', (error) => {
          clearTimeout(timer);
          resolve({ online: false, error: error.message, latencyMs: Date.now() - started });
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          resolve(
            code === 0
              ? { online: true, version: out.trim() || null, latencyMs: Date.now() - started }
              : {
                  online: false,
                  error: err.trim() || `${agent} 退出码 ${code}`,
                  latencyMs: Date.now() - started,
                },
          );
        });
      });
    }
    try {
      const { out } = await runSsh(
        machine,
        sshCommand(machine, [bin, '--version']),
        { timeout: 12000 },
      );
      return { online: true, version: out.trim() || null, latencyMs: Date.now() - started };
    } catch (error) {
      return { online: false, error: error.message, latencyMs: Date.now() - started };
    }
  })();
  probes.set(cacheKey, { at: Date.now(), value });
  return value;
}

// 远程工作目录校验（带缓存）
const dirCache = new Map();

const homeCache = new Map();

// ssh 里的引号会阻止 ~ 展开，所以先问远端拿 $HOME 再拼绝对路径
export async function remoteHome(machine) {
  const hit = homeCache.get(machine.id);
  if (hit && Date.now() - hit.at < 600_000) return hit.value;
  const { out } = await runSsh(machine, 'printf %s "$HOME"', { timeout: 10000 });
  const value = out.trim();
  if (!value) throw new Error('无法确定远端家目录');
  homeCache.set(machine.id, { at: Date.now(), value });
  return value;
}

export function expandRemotePath(home, input) {
  if (!input) return home;
  if (input === '~') return home;
  if (input.startsWith('~/')) return `${home}${input.slice(1)}`;
  return input;
}

export async function ensureRemoteCwd(machine, cwd) {
  const resolved = expandRemotePath(await remoteHome(machine), cwd);
  const key = `${machine.id}:${resolved}`;
  const hit = dirCache.get(key);
  if (hit && Date.now() - hit.at < 60000) {
    if (!hit.ok) throw new Error(`工作目录不存在: ${resolved}`);
    return resolved;
  }
  try {
    await runSsh(machine, sshCommand(machine, ['test', '-d', resolved]), {
      timeout: 12000,
    });
    dirCache.set(key, { at: Date.now(), ok: true });
    return resolved;
  } catch {
    dirCache.set(key, { at: Date.now(), ok: false });
    throw new Error(`工作目录不存在: ${resolved}`);
  }
}

// ------------------------------------------------------------- dir browsing

const DIR_SCRIPT = String.raw`
import sys, os, json

raw = sys.argv[1] if len(sys.argv) > 1 else ""
limit = int(sys.argv[2]) if len(sys.argv) > 2 else 60

home = os.path.expanduser("~")
target = os.path.expanduser(raw) if raw else home
if not os.path.isabs(target):
    target = os.path.join(home, target)

trailing = target.endswith(os.sep) or target == os.sep
base = target.rstrip(os.sep) or os.sep
if trailing:
    directory, prefix = base, ""
else:
    directory, prefix = os.path.dirname(base) or os.sep, os.path.basename(base)

if not os.path.isdir(directory):
    directory, prefix = os.path.dirname(directory) or os.sep, ""

entries = []
try:
    names = os.listdir(directory)
except OSError:
    names = []

low = prefix.lower()
for name in sorted(names):
    if name.startswith("."):
        continue
    if low and not name.lower().startswith(low):
        continue
    full = os.path.join(directory, name)
    if not os.path.isdir(full):
        continue
    entries.append({"name": name, "path": full})
    if len(entries) >= limit:
        break

hidden = 0
try:
    hidden = sum(1 for n in os.listdir(directory) if n.startswith(".") and os.path.isdir(os.path.join(directory, n)))
except OSError:
    hidden = 0

sys.stdout.write(json.dumps({
    "base": directory,
    "prefix": prefix,
    "parent": os.path.dirname(directory.rstrip(os.sep)) or os.sep,
    "home": home,
    "dirs": entries,
    "hiddenCount": hidden,
}))
`;

export async function remoteDirs(machine, raw, limit = 60) {
  const { out } = await runSsh(
    machine,
    sshCommand(machine, ['python3', '-', raw || '', String(limit)]),
    { timeout: 15000, input: DIR_SCRIPT },
  );
  return JSON.parse(out);
}
