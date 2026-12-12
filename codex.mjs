import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { runSsh, shellQuote, sshArgs } from './machines.mjs';

// Codex 把每个会话写成 ~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-<ts>-<uuid>.jsonl，
// 题目存在 ~/.codex/session_index.jsonl。两者都是纯文本，本地和远程走同一套解析。

export const CODEX_OUTPUT_LIMIT = 2500;
const MAX_TURNS_CACHE = 4;
const SESSIONS_REL = path.join('.codex', 'sessions');
const INDEX_REL = path.join('.codex', 'session_index.jsonl');
const LIST_CACHE_MS = 5000;

const listCache = new Map(); // machineId -> {at, rows}
const rolloutCache = new Map(); // `${machineId}:${id}:${mtime}` -> {turns, outputs}
const fileCache = new Map(); // machineId -> {at, map: id -> {file,size,mtime}}

function localHome() {
  return os.homedir();
}

function safeDirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function rolloutId(file) {
  const base = path.basename(file);
  const match = /^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(
    base,
  );
  return match ? match[1] : base.replace(/\.jsonl$/, '');
}

// ------------------------------------------------------------- 会话文件索引

function localSessionFiles() {
  const base = path.join(localHome(), SESSIONS_REL);
  const files = [];
  for (const year of safeDirs(base)) {
    for (const month of safeDirs(path.join(base, year))) {
      for (const day of safeDirs(path.join(base, year, month))) {
        const dir = path.join(base, year, month, day);
        let names = [];
        try {
          names = fs.readdirSync(dir);
        } catch {
          continue;
        }
        for (const name of names) {
          if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
          const file = path.join(dir, name);
          try {
            const info = fs.statSync(file);
            files.push({ file, id: rolloutId(name), size: info.size, mtime: info.mtimeMs });
          } catch {}
        }
      }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return files;
}

const REMOTE_LIST = String.raw`
import glob, json, os
base = os.path.expanduser("~/.codex/sessions")
files = []
for f in glob.glob(os.path.join(base, "*", "*", "*", "rollout-*.jsonl")):
    try:
        st = os.stat(f)
    except OSError:
        continue
    files.append({"file": f, "size": st.st_size, "mtime": int(st.st_mtime * 1000)})
files.sort(key=lambda item: -item["mtime"])
index = {}
try:
    with open(os.path.expanduser("~/.codex/session_index.jsonl"), "r", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if row.get("id"):
                index[row["id"]] = row.get("thread_name") or ""
except OSError:
    pass
print(json.dumps({"files": files[:400], "index": index}))
`;

function localIndexTitles() {
  const titles = new Map();
  let raw = '';
  try {
    raw = fs.readFileSync(path.join(localHome(), INDEX_REL), 'utf8');
  } catch {
    return titles;
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row.id) titles.set(row.id, row.thread_name || '');
    } catch {}
  }
  return titles;
}

async function remoteListing(machine) {
  const { out } = await runSsh(machine, `python3 -c ${shellQuote(REMOTE_LIST)}`, {
    timeout: 25000,
  });
  const data = JSON.parse(out.trim().split('\n').pop());
  return {
    files: (data.files || []).map((item) => ({
      file: item.file,
      id: rolloutId(item.file),
      size: item.size,
      mtime: item.mtime,
    })),
    titles: new Map(Object.entries(data.index || {})),
  };
}

async function sessionFiles(machine, force = false) {
  const cached = fileCache.get(machine.id);
  if (!force && cached && Date.now() - cached.at < LIST_CACHE_MS) return cached;

  let entry;
  if (machine.kind === 'local') {
    const files = localSessionFiles();
    entry = {
      at: Date.now(),
      files,
      titles: localIndexTitles(),
      map: new Map(files.map((item) => [item.id, item])),
    };
  } else {
    const data = await remoteListing(machine);
    entry = {
      at: Date.now(),
      files: data.files,
      titles: data.titles,
      map: new Map(data.files.map((item) => [item.id, item])),
    };
  }
  fileCache.set(machine.id, entry);
  return entry;
}

// ------------------------------------------------------------------ 解析历史

const SKIP_USER = /^(# AGENTS\.md instructions|<environment_context>|<user_instructions>)/;

function textOf(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && (part.type === 'input_text' || part.type === 'output_text'))
    .map((part) => part.text || '')
    .join('');
}

function toolParams(payload) {
  const raw = payload.arguments ?? payload.input ?? null;
  if (raw == null) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return { input: String(raw) };
  }
}

function toolOutputText(payload) {
  const out = payload.output ?? payload.result ?? '';
  if (typeof out === 'string') return out;
  if (out && typeof out === 'object') {
    if (typeof out.content === 'string') return out.content;
    if (typeof out.output === 'string') return out.output;
    if (typeof out.text === 'string') return out.text;
    try {
      return JSON.stringify(out);
    } catch {
      return '';
    }
  }
  return String(out ?? '');
}

function clip(text, max) {
  if (typeof text !== 'string') return text;
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}

function parseRollout(lines, outputLimit) {
  const turns = [];
  const outputs = new Map();
  const pending = new Map();
  let turn = null;
  let step = 0;

  const at = (line) => {
    const t = line.timestamp ? Date.parse(line.timestamp) : NaN;
    return Number.isFinite(t) ? t : Date.now();
  };

  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    const when = at(line);

    if (line.type === 'response_item' && line.payload) {
      const payload = line.payload;

      if (payload.type === 'message') {
        const text = textOf(payload.content);
        if (!text) continue;
        if (payload.role === 'user') {
          if (SKIP_USER.test(text.trim())) continue;
          turn = {
            at: when,
            user: text,
            blocks: [],
            status: 'SUCCESS',
            error: null,
            usage: null,
            duration: null,
          };
          turn.lastAt = when;
          turns.push(turn);
          continue;
        }
        if (payload.role === 'assistant') {
          if (!turn) continue;
          turn.blocks.push({ type: 'text', step: ++step, text });
          turn.lastAt = when;
          continue;
        }
        continue;
      }

      if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        if (!turn) continue;
        const block = {
          type: 'tool',
          step: ++step,
          name: payload.name || 'tool',
          params: toolParams(payload),
          output: null,
          state: 'DONE',
          duration: null,
        };
        turn.blocks.push(block);
        turn.lastAt = when;
        const callId = payload.call_id || payload.id;
        if (callId) pending.set(callId, block);
        continue;
      }

      if (
        payload.type === 'function_call_output' ||
        payload.type === 'custom_tool_call_output'
      ) {
        const block = pending.get(payload.call_id || payload.id);
        if (!block) continue;
        const full = toolOutputText(payload);
        outputs.set(block.step, full);
        const clipped = clip(full, outputLimit);
        block.output = clipped.text;
        block.truncated = clipped.truncated;
        continue;
      }
      continue;
    }

    if (line.type === 'event_msg' && line.payload?.type === 'task_complete' && turn) {
      turn.lastAt = when;
    }
  }

  for (const item of turns) {
    if (item.lastAt && item.lastAt > item.at) item.duration = (item.lastAt - item.at) / 1000;
    delete item.lastAt;
  }
  return { turns, outputs };
}

async function* localLines(file) {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) yield line;
  } finally {
    reader.close();
    stream.destroy();
  }
}

async function* remoteLines(machine, file) {
  const child = spawn('ssh', sshArgs(machine, `cat ${shellQuote(file)}`), {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const reader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  let error = '';
  child.stderr.on('data', (data) => {
    error = (error + data).slice(-500);
  });
  try {
    for await (const line of reader) yield line;
  } finally {
    reader.close();
    child.stdout.destroy();
    child.kill('SIGKILL');
  }
  if (error && !error.includes('Warning')) {
    throw new Error(error.trim());
  }
}

async function parsedRollout(machine, id, outputLimit) {
  const listing = await sessionFiles(machine);
  const meta = listing.map.get(id);
  if (!meta) return null;

  const key = `${machine.id}:${id}:${meta.mtime}:${outputLimit}`;
  const hit = rolloutCache.get(key);
  if (hit) return hit;

  const lines = [];
  const source =
    machine.kind === 'local' ? localLines(meta.file) : remoteLines(machine, meta.file);
  for await (const line of source) {
    if (!line.trim()) continue;
    try {
      lines.push(JSON.parse(line));
    } catch {}
  }

  const parsed = parseRollout(lines, outputLimit);
  if (rolloutCache.size >= MAX_TURNS_CACHE) {
    rolloutCache.delete(rolloutCache.keys().next().value);
  }
  rolloutCache.set(key, parsed);
  return parsed;
}

// ---------------------------------------------------------------- 对外接口

function firstUserMessage(file) {
  let raw = '';
  try {
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(64 * 1024);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);
    raw = buffer.subarray(0, read).toString('utf8');
  } catch {
    return '';
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      const payload = row.payload;
      if (row.type === 'response_item' && payload?.type === 'message' && payload.role === 'user') {
        const text = textOf(payload.content).trim();
        if (text && !SKIP_USER.test(text)) return text.split('\n')[0].slice(0, 80);
      }
    } catch {}
  }
  return '';
}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatTime(ms) {
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const date = new Date(ms);
  return `${date.getMonth() + 1}/${date.getDate()}/${String(date.getFullYear()).slice(2)}`;
}

export async function listCodexConversations(machine, force = false) {
  const cached = listCache.get(machine.id);
  if (!force && cached && Date.now() - cached.at < LIST_CACHE_MS) return cached.rows;

  const listing = await sessionFiles(machine, force);
  const rows = [];
  for (const item of listing.files) {
    if (!item.size) continue;
    let title = (listing.titles.get(item.id) || '').trim();
    if (!title && machine.kind === 'local') title = firstUserMessage(item.file);
    // 没有标题也别丢掉会话，用时间兜底
    if (!title) title = `未命名会话 · ${formatTime(item.mtime)}`;
    rows.push({
      id: item.id,
      title: title.slice(0, 120),
      size: formatSize(item.size),
      modified: formatTime(item.mtime),
      mtime: item.mtime,
      status: 'idle',
    });
  }
  rows.sort((a, b) => b.mtime - a.mtime);
  listCache.set(machine.id, { at: Date.now(), rows });
  return rows;
}

export async function codexHistory(machine, id, { before = null, limit = 10 } = {}) {
  const listing = await sessionFiles(machine);
  if (!listing.map.has(id)) return null;

  const parsed = await parsedRollout(machine, id, CODEX_OUTPUT_LIMIT);
  if (!parsed) return null;

  const turns = parsed.turns;
  const end = before == null ? turns.length : Math.min(Math.max(before, 0), turns.length);
  const start = Math.max(0, end - limit);
  return {
    createdAt: turns.length ? turns[0].at : null,
    turns: turns.slice(start, end),
    from: start,
    totalTurns: turns.length,
  };
}

export async function codexToolOutput(machine, id, stepIndex) {
  const parsed = await parsedRollout(machine, id, CODEX_OUTPUT_LIMIT);
  if (!parsed) return null;
  return parsed.outputs.get(stepIndex) ?? null;
}

export async function listCodexModels(machine) {
  const read = async () => {
    if (machine.kind === 'local') {
      try {
        return await fsp.readFile(
          path.join(localHome(), '.codex', 'models_cache.json'),
          'utf8',
        );
      } catch {
        return '';
      }
    }
    try {
      const { out } = await runSsh(
        machine,
        'cat ~/.codex/models_cache.json 2>/dev/null',
        { timeout: 12000 },
      );
      return out;
    } catch {
      return '';
    }
  };

  const raw = await read();
  if (!raw.trim()) return [];
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = Array.isArray(data) ? data : data.models || [];
  const seen = new Set();
  const models = [];
  for (const item of list) {
    if (typeof item === 'string') {
      if (!seen.has(item)) {
        seen.add(item);
        models.push({ id: item, label: item });
      }
      continue;
    }
    const value = item?.slug || item?.id || item?.model;
    if (!value || seen.has(value)) continue;
    seen.add(value);
    models.push({ id: value, label: item.display_name || item.name || value });
  }
  return models;
}

// ------------------------------------------------------------------ 运行回合

function sandboxFor(options) {
  if (options.mode === 'plan') return 'read-only';
  if (options.mode === 'accept-edits') return 'workspace-write';
  return 'workspace-write';
}

export function codexArgs({ conversationId, options }) {
  const args = conversationId ? ['exec', 'resume', conversationId] : ['exec'];
  args.push('--json', '--skip-git-repo-check');
  if (!conversationId) {
    args.push('-C', options.cwd, '-s', sandboxFor(options));
  }
  if (options.model && options.model !== 'default') args.push('-m', options.model);
  if (options.effort && options.effort !== 'default') {
    args.push('-c', `model_reasoning_effort=${JSON.stringify(options.effort)}`);
  }
  if (options.skipPermissions) args.push('--dangerously-bypass-approvals-and-sandbox');
  else if (conversationId) args.push('-c', 'approval_policy="never"');
  return args;
}

export function spawnCodexTurn(machine, { conversationId, options, prompt }) {
  const args = codexArgs({ conversationId, options });
  const bin = machine.codex || 'codex';

  const child =
    machine.kind === 'local'
      ? spawn(bin, args, { cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(
          'ssh',
          sshArgs(machine, `cd ${shellQuote(options.cwd)} && exec ${shellQuote(bin)} ${args
            .map(shellQuote)
            .join(' ')}`),
          { stdio: ['pipe', 'pipe', 'pipe'] },
        );

  child.stdin.end(prompt);
  return child;
}
