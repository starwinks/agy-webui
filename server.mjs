import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import crypto from 'node:crypto';
import {
  authMode,
  checkPassword,
  clearCookie,
  createSession,
  isAuthenticated,
  sessionCookie,
} from './auth.mjs';
import {
  conversationTitle,
  isConversationId,
  parseStepRows,
  parseToolPayload,
  readConversationStore,
  readToolOutput,
  storeConversations,
  summaryIndex,
} from './agy-store.mjs';
import {
  codexHistory,
  codexToolOutput,
  listCodexConversations,
  listCodexModels,
  spawnCodexTurn,
} from './codex.mjs';
import {
  configFile,
  hostAgents,
  ensureRemoteCwd,
  remoteDirs,
  getMachine,
  machineList,
  parseModels,
  probeMachine,
  remoteConversations,
  remoteHistory,
  remoteModels,
  remoteToolOutput,
  spawnRemoteAgy,
} from './machines.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const HISTORY_DIR = path.join(DATA_DIR, 'history');

const PORT = Number(process.env.PORT || 7788);
const HOST = process.env.HOST || '127.0.0.1';
const AGY_BIN = process.env.AGY_BIN || 'agy';
const IDLE_MS = Number(process.env.AGY_IDLE_MS || 20 * 60 * 1000);
const MAX_BODY = 1 << 20;

await mkdir(HISTORY_DIR, { recursive: true });

// ---------------------------------------------------------------- utilities

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'geolocation=(), camera=(), microphone=()',
};

function json(res, code, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function runAgy(args, { cwd = process.cwd(), timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(AGY_BIN, args, { cwd, env: process.env });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      reject(new Error(`agy ${args.join(' ')} 超时`));
    }, timeout);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve({ out, err });
      reject(Object.assign(new Error(err.trim() || `agy 退出码 ${code}`), { code, out }));
    });
  });
}

function relWithin(base, target) {
  return target === base || target.startsWith(base + path.sep);
}

// ------------------------------------------------------------- conversation

function historyPath(id) {
  const safe = String(id).replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(HISTORY_DIR, `${safe}.json`);
}

async function readHistory(id) {
  try {
    return JSON.parse(await readFile(historyPath(id), 'utf8'));
  } catch {
    return null;
  }
}

const saveQueues = new Map();

function saveTurn(conversationId, entry, cwd) {
  const prev = saveQueues.get(conversationId) || Promise.resolve();
  const next = prev
    .then(async () => {
      const history = (await readHistory(conversationId)) || {
        conversationId,
        createdAt: Date.now(),
        cwd: cwd || process.cwd(),
        turns: [],
      };
      if (cwd && !history.cwd) history.cwd = cwd;
      history.turns.push(entry);
      await writeFile(historyPath(conversationId), JSON.stringify(history));
    })
    .catch((e) => console.error('[history] 保存失败:', e));
  saveQueues.set(conversationId, next);
  return next;
}

function clip(text, max) {
  if (typeof text !== 'string' || text.length <= max) return text;
  return text.slice(0, max) + `\n… (已截断, 共 ${text.length} 字符)`;
}

function sanitizeEntry(entry) {
  const copy = structuredClone(entry);
  copy.user = clip(copy.user, 100000);
  for (const block of copy.blocks || []) {
    if (block.type === 'text') block.text = clip(block.text, 200000);
    if (block.type === 'tool') {
      if (block.output) block.output = clip(block.output, 20000);
      if (block.params) block.params = JSON.parse(clip(JSON.stringify(block.params), 4000));
    }
  }
  return copy;
}

// --------------------------------------------------------------- agy lookup

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatTime(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

const conversationsCache = new Map();
const outputCache = new Map();

function localConversations(force = false) {
  const key = 'local';
  const hit = conversationsCache.get(key);
  if (!force && hit && Date.now() - hit.at < 3000) return hit.value;

  const index = summaryIndex();
  const rows = [];
  for (const item of storeConversations()) {
    const meta = index.get(item.id);
    // 跳过没有步骤的会话（子代理运行记录等）
    if (meta && meta.stepCount === 0) continue;
    const title = meta?.title || conversationTitle(item.id);
    if (!title) continue;
    rows.push({
      id: item.id,
      size: formatSize(item.size),
      modified: formatTime(item.mtimeMs),
      status: meta && !meta.status.includes('IDLE') ? 'active' : 'idle',
      title,
    });
  }

  const value = { rows, error: null };
  conversationsCache.set(key, { at: Date.now(), value });
  return value;
}

async function listConversations(machine, force = false) {
  if (machine.kind === 'local') return localConversations(force);
  try {
    const raw = await remoteConversations(machine, force);
    const rows = raw.map((row) => ({
      id: row.id,
      size: formatSize(row.size),
      modified: formatTime(row.mtimeMs),
      status: row.status && !row.status.includes('IDLE') ? 'active' : 'idle',
      title: row.title || '(untitled)',
    }));
    return { rows, error: null };
  } catch (error) {
    return { rows: [], error: error.message };
  }
}

const modelsCache = new Map();

async function listModels(machine) {
  const hit = modelsCache.get(machine.id);
  if (hit && Date.now() - hit.at < 3600_000) return hit.value;

  let value;
  if (machine.kind === 'local') {
    try {
      const { out } = await runAgy(['models'], { timeout: 30000 });
      value = { list: parseModels(out), error: null };
    } catch (error) {
      value = { list: [], error: error.message };
    }
  } else {
    try {
      value = { list: await remoteModels(machine), error: null };
    } catch (error) {
      value = { list: [], error: error.message };
    }
  }
  modelsCache.set(machine.id, { at: Date.now(), value });
  return value;
}


// ------------------------------------------------------------ dir browsing

const MAX_DIRS = 60;

function localDirs(raw, limit = MAX_DIRS) {
  const home = os.homedir();
  const input = raw ? raw.trim() : '';
  // 尾随斜杠表示「列出这个目录的内容」，否则把最后一段当作前缀过滤
  const trailing = !input || input.endsWith('/') || input === '~';

  let target = input;
  if (!target || target === '~') target = home;
  else if (target.startsWith('~/')) target = path.join(home, target.slice(2));
  if (!path.isAbsolute(target)) target = path.join(home, target);

  const trimmed = target.replace(/\/+$/, '') || '/';
  const directory = trailing ? trimmed : path.dirname(trimmed);
  const prefix = trailing || trimmed === '/' ? '' : path.basename(trimmed);

  let names = [];
  try {
    names = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    names = [];
  }

  const low = prefix.toLowerCase();
  const dirs = [];
  for (const entry of names.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    if (low && !entry.name.toLowerCase().startsWith(low)) continue;
    if (!entry.isDirectory()) continue;
    dirs.push({ name: entry.name, path: path.join(directory, entry.name) });
    if (dirs.length >= limit) break;
  }

  const normalizedBase = directory.replace(/\/+$/, '') || '/';

  return {
    base: directory,
    prefix,
    parent: normalizedBase === '/' ? '/' : path.dirname(normalizedBase),
    home,
    dirs,
    hiddenCount: 0,
  };
}

// ------------------------------------------------------------------ session

const sessions = new Map();

function sessionClientKey(machine, agent, key) {
  return `${machine.id}:${agent}:client:${key}`;
}

function sessionConvKey(machine, agent, conversationId) {
  return `${machine.id}:${agent}:conv:${conversationId}`;
}

const AGENT_NAMES = new Set(['agy', 'codex']);

// 各 agent 支持的选项，前端据此渲染分段控件
const AGENT_CAPABILITIES = {
  agy: {
    label: 'agy',
    efforts: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
    modes: ['default', 'accept-edits', 'auto', 'plan'],
    historySource: '会话库',
  },
  codex: {
    label: 'codex',
    efforts: ['default', 'low', 'medium', 'high'],
    modes: ['default', 'accept-edits', 'plan'],
    historySource: 'rollout',
  },
};

// 域名决定用哪个 agent；也允许 x-agent 头 / ?agent= 覆盖（本地调试用）
function resolveAgent(req, url = null) {
  const header = String(req.headers['x-agent'] || '').toLowerCase();
  if (AGENT_NAMES.has(header)) return header;
  const query = url?.searchParams.get('agent')?.toLowerCase();
  if (AGENT_NAMES.has(query)) return query;
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  if (hostAgents[host]) return hostAgents[host];
  if (host.startsWith('codex.')) return 'codex';
  return 'agy';
}

class Session {
  constructor({ machine, conversationId = null, options }) {
    this.agent = 'agy';
    this.machine = machine;
    this.key = conversationId
      ? sessionConvKey(machine, 'agy', conversationId)
      : `new:${crypto.randomUUID()}`;
    this.clientKey = crypto.randomUUID();
    this.conversationId = conversationId;
    this.options = options;
    this.turn = null;
    this.child = null;
    this.exited = false;
    this.lastActivity = Date.now();
    this.stderrTail = '';
    this.chain = Promise.resolve();
    sessions.set(sessionClientKey(machine, 'agy', this.clientKey), this);
    this.spawnProcess();
  }

  spawnProcess() {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
    const o = this.options;
    // 有些模型名本身带强度后缀（如 gemini-4-neon-xhigh），再传 --effort 会被拒绝
    const modelEffort = /-(low|medium|high|xhigh|max)$/.test(o.model || '');
    if (o.model && o.model !== 'default') args.push('--model', o.model);
    if (o.effort && o.effort !== 'default' && !modelEffort) args.push('--effort', o.effort);
    if (o.mode && o.mode !== 'default') args.push('--mode', o.mode);
    if (o.skipPermissions) args.push('--dangerously-skip-permissions');
    if (this.conversationId) args.push('--conversation', this.conversationId);

    const child =
      this.machine.kind === 'local'
        ? spawn(this.machine.agy, args, {
            cwd: o.cwd,
            env: process.env,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
        : spawnRemoteAgy(this.machine, args, o.cwd);
    this.child = child;

    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      if (!line.trim()) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      this.lastActivity = Date.now();
      this.chain = this.chain
        .then(() => this.handleEvent(event))
        .catch((e) => console.error('[agy] 事件处理失败:', e));
    });

    child.stderr.on('data', (data) => {
      const text = data.toString();
      this.stderrTail = (this.stderrTail + text).slice(-4000);
      process.stderr.write(`[agy ${this.key.slice(0, 8)}] ${text}`);
    });

    child.on('error', (error) => {
      this.exited = true;
      this.failTurn('ERROR', `无法启动 agy: ${error.message}`);
    });

    child.on('exit', (code, signal) => {
      this.exited = true;
      this.unregister();
      if (this.turn) {
        this.failTurn(
          'CLOSED',
          this.stderrTail.trim() || `agy 进程退出 (${signal || code})`,
        );
      }
    });
  }

  unregister() {
    const clientKey = sessionClientKey(this.machine, this.agent, this.clientKey);
    if (sessions.get(clientKey) === this) sessions.delete(clientKey);
    if (sessions.get(this.key) === this) sessions.delete(this.key);
  }

  writeUser(text) {
    if (!this.child || this.exited || !this.child.stdin.writable) return false;
    this.child.stdin.write(
      JSON.stringify({ event: 'user', message: { content: [{ type: 'text', text }] } }) + '\n',
    );
    return true;
  }

  beginTurn(user) {
    this.lastActivity = Date.now();
    this.turn = {
      id: crypto.randomUUID(),
      user,
      blocks: [],
      text: '',
      startedAt: Date.now(),
      listeners: new Set(),
    };
    return this.turn;
  }

  broadcast(payload) {
    if (!this.turn) return;
    const line = JSON.stringify(payload) + '\n';
    for (const res of this.turn.listeners) {
      if (!res.destroyed && !res.writableEnded) res.write(line);
    }
  }

  async handleEvent(event) {
    if (event.event === 'init') {
      const id = event.conversation_id;
      if (id && id !== this.conversationId) {
        if (sessions.get(this.key) === this) sessions.delete(this.key);
        this.conversationId = id;
        this.key = sessionConvKey(this.machine, this.agent, id);
        sessions.set(this.key, this);
      }
      this.broadcast({ event: 'init', conversation_id: id, cwd: this.options.cwd });
      return;
    }

    if (event.event === 'step_update') {
      const step = event.step_update || {};
      this.trackStep(step);
      this.broadcast(event);
      return;
    }

    if (event.event === 'result') {
      const result = event.result || {};
      const turn = this.turn;
      if (turn) {
        const response = result.response || '';
        if (!turn.text && response) {
          turn.text = response;
          turn.blocks.push({ type: 'text', step: 1e9, text: response });
          this.broadcast({
            event: 'step_update',
            step_update: {
              step_type: 'agent_response',
              state: 'DONE',
              step_index: 1e9,
              text_delta: response,
            },
          });
        } else if (response.startsWith(turn.text) && response.length > turn.text.length) {
          const extra = response.slice(turn.text.length);
          turn.text = response;
          const last = [...turn.blocks].reverse().find((b) => b.type === 'text');
          if (last) {
            last.text += extra;
            this.broadcast({
              event: 'step_update',
              step_update: {
                step_type: 'agent_response',
                state: 'DONE',
                step_index: last.step,
                text_delta: extra,
              },
            });
          }
        }
        this.broadcast(event);
        await this.finishTurn({
          status: result.status || 'SUCCESS',
          error: result.error || null,
          usage: result.usage || null,
          duration:
            typeof result.duration_seconds === 'number'
              ? result.duration_seconds
              : (Date.now() - turn.startedAt) / 1000,
        });
      }
      return;
    }

    this.broadcast(event);
  }

  trackStep(step) {
    const turn = this.turn;
    if (!turn) return;
    const index = step.step_index;

    if (step.step_type === 'tool') {
      let block = turn.blocks.find((b) => b.type === 'tool' && b.step === index);
      if (!block) {
        block = {
          type: 'tool',
          step: index,
          name: step.tool_name || 'tool',
          params: step.tool_info?.parameters ?? null,
          output: null,
          state: 'ACTIVE',
        };
        turn.blocks.push(block);
      }
      if (step.state === 'DONE') {
        block.state = 'DONE';
        block.output = step.tool_info?.output ?? null;
        block.duration = step.duration_seconds ?? null;
      }
      return;
    }

    if (step.step_type === 'agent_response') {
      const delta = typeof step.text_delta === 'string' ? step.text_delta : '';
      if (!delta && step.state !== 'DONE') return;
      let block = turn.blocks.find((b) => b.type === 'text' && b.step === index);
      if (!block) {
        block = { type: 'text', step: index, text: '' };
        turn.blocks.push(block);
      }
      if (delta) {
        block.text += delta;
        turn.text += delta;
      }
    }
  }

  failTurn(status, message) {
    const turn = this.turn;
    if (!turn) return;
    this.broadcast({ event: 'error', error: message });
    this.finishTurn({
      status,
      error: message,
      usage: null,
      duration: (Date.now() - turn.startedAt) / 1000,
    });
  }

  async finishTurn(result) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    this.lastActivity = Date.now();

    const entry = sanitizeEntry({
      at: turn.startedAt,
      user: turn.user,
      blocks: turn.blocks.slice().sort((a, b) => a.step - b.step),
      status: result.status,
      error: result.error,
      usage: result.usage,
      duration: result.duration,
    });
    // 远程机器的历史由远端会话库承担，本地只给本机写兜底记录
    if (this.conversationId && this.machine.kind === 'local') {
      await saveTurn(this.conversationId, entry, this.options.cwd);
    }

    for (const res of turn.listeners) {
      if (!res.destroyed && !res.writableEnded) {
        try {
          res.end();
        } catch {}
      }
    }
    turn.listeners.clear();
  }

  stop() {
    if (!this.child || this.exited) return Promise.resolve();
    const child = this.child;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}


class CodexSession {
  constructor({ machine, conversationId = null, options }) {
    this.agent = 'codex';
    this.machine = machine;
    this.key = conversationId
      ? sessionConvKey(machine, 'codex', conversationId)
      : `new:${crypto.randomUUID()}`;
    this.clientKey = crypto.randomUUID();
    this.conversationId = conversationId;
    this.options = options;
    this.turn = null;
    this.child = null;
    this.exited = false;
    this.lastActivity = Date.now();
    this.stderrTail = '';
    this.chain = Promise.resolve();
    this.steps = new Map();
    sessions.set(sessionClientKey(machine, 'codex', this.clientKey), this);
  }

  unregister() {
    const clientKey = sessionClientKey(this.machine, this.agent, this.clientKey);
    if (sessions.get(clientKey) === this) sessions.delete(clientKey);
    if (sessions.get(this.key) === this) sessions.delete(this.key);
  }

  beginTurn(user) {
    this.lastActivity = Date.now();
    this.steps = new Map();
    this.turn = {
      id: crypto.randomUUID(),
      user,
      blocks: [],
      text: '',
      startedAt: Date.now(),
      listeners: new Set(),
    };
    return this.turn;
  }

  broadcast(payload) {
    if (!this.turn) return;
    const line = JSON.stringify(payload) + '\n';
    for (const res of this.turn.listeners) {
      if (!res.destroyed && !res.writableEnded) res.write(line);
    }
  }

  writeUser(text) {
    if (this.child) return false;
    let child;
    try {
      child = spawnCodexTurn(this.machine, {
        conversationId: this.conversationId,
        options: this.options,
        prompt: text,
      });
    } catch (error) {
      this.failTurn('ERROR', `无法启动 codex: ${error.message}`);
      return true;
    }
    this.child = child;

    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let event;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return;
      }
      this.lastActivity = Date.now();
      this.chain = this.chain
        .then(() => this.handleEvent(event))
        .catch((error) => console.error('[codex] 事件处理失败:', error));
    });

    child.stderr.on('data', (data) => {
      this.stderrTail = (this.stderrTail + data.toString()).slice(-4000);
    });

    child.on('error', (error) => {
      this.child = null;
      this.failTurn('ERROR', `无法启动 codex: ${error.message}`);
    });

    child.on('exit', (code, signal) => {
      this.child = null;
      this.exited = true;
      this.chain.then(() => {
        this.unregister();
        if (this.turn) {
          const message =
            this.stderrTail.trim() || `codex 进程退出 (${signal || code})`;
          this.failTurn('CLOSED', message);
        }
      });
    });

    return true;
  }

  stepIndex(itemId) {
    if (!itemId) return ++this._seq || (this._seq = 1);
    let index = this.steps.get(itemId);
    if (!index) {
      this._seq = (this._seq || 0) + 1;
      index = this._seq;
      this.steps.set(itemId, index);
    }
    return index;
  }

  async handleEvent(event) {
    if (event.type === 'thread.started') {
      const id = event.thread_id;
      if (id && id !== this.conversationId) {
        if (sessions.get(this.key) === this) sessions.delete(this.key);
        this.conversationId = id;
        this.key = sessionConvKey(this.machine, this.agent, id);
        sessions.set(this.key, this);
      }
      this.broadcast({
        event: 'init',
        conversation_id: this.conversationId,
        cwd: this.options.cwd,
      });
      return;
    }

    if (event.type === 'item.started' || event.type === 'item.completed') {
      const item = event.item || {};
      const done = event.type === 'item.completed';
      const step = this.stepIndex(item.id);
      const turn = this.turn;
      if (!turn) return;

      if (item.type === 'agent_message') {
        if (!done || !item.text) return;
        turn.text += item.text;
        turn.blocks.push({ type: 'text', step, text: item.text });
        this.broadcast({
          event: 'step_update',
          step_update: {
            step_type: 'agent_response',
            state: 'DONE',
            step_index: step,
            text_delta: item.text,
          },
        });
        return;
      }

      if (item.type === 'reasoning') return;

      const name =
        item.type === 'command_execution'
          ? 'run_command'
          : item.type === 'file_change'
            ? 'apply_patch'
            : item.type === 'mcp_tool_call'
              ? item.name || 'mcp_tool'
              : item.type || 'tool';
      const params =
        item.type === 'command_execution'
          ? { command: item.command }
          : item.type === 'file_change'
            ? { changes: item.changes }
            : (item.arguments ?? item.input ?? null);
      const output =
        item.type === 'command_execution'
          ? (item.aggregated_output ?? '')
          : (item.output ?? null);

      let block = turn.blocks.find((b) => b.type === 'tool' && b.step === step);
      if (!block) {
        block = { type: 'tool', step, name, params, output: null, state: 'ACTIVE' };
        turn.blocks.push(block);
      }
      if (done) {
        block.state = 'DONE';
        block.output = output;
        block.exitCode = item.exit_code ?? null;
      }
      this.broadcast({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          state: done ? 'DONE' : 'ACTIVE',
          step_index: step,
          tool_name: name,
          tool_info: { parameters: params, output: done ? output : null },
          duration_seconds: item.duration_ms ? item.duration_ms / 1000 : null,
        },
      });
      return;
    }

    if (event.type === 'turn.completed') {
      const turn = this.turn;
      if (!turn) return;
      const usage = event.usage
        ? {
            input_tokens: event.usage.input_tokens || 0,
            output_tokens: event.usage.output_tokens || 0,
            total_tokens:
              (event.usage.input_tokens || 0) + (event.usage.output_tokens || 0),
          }
        : null;
      const duration = (Date.now() - turn.startedAt) / 1000;
      this.broadcast({
        event: 'result',
        result: { status: 'SUCCESS', error: null, usage, duration_seconds: duration },
      });
      await this.finishTurn({ status: 'SUCCESS', error: null, usage, duration });
      return;
    }

    if (event.type === 'turn.failed' || event.type === 'error') {
      const message =
        event.error?.message || event.message || this.stderrTail.trim() || 'codex 运行失败';
      this.failTurn('ERROR', message);
    }
  }

  failTurn(status, message) {
    const turn = this.turn;
    if (!turn) return;
    this.broadcast({ event: 'error', error: message });
    this.finishTurn({
      status,
      error: message,
      usage: null,
      duration: (Date.now() - turn.startedAt) / 1000,
    });
  }

  async finishTurn(result) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    this.lastActivity = Date.now();
    for (const res of turn.listeners) {
      if (!res.destroyed && !res.writableEnded) {
        try {
          res.end();
        } catch {}
      }
    }
    turn.listeners.clear();
  }

  stop() {
    const child = this.child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

function optionsChanged(a, b) {
  return (
    a.cwd !== b.cwd ||
    a.model !== b.model ||
    a.effort !== b.effort ||
    a.mode !== b.mode ||
    a.skipPermissions !== b.skipPermissions
  );
}

function normalizeOptions(raw, machine) {
  const rawCwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : '';
  return {
    cwd:
      machine.kind === 'local'
        ? rawCwd
          ? path.resolve(rawCwd)
          : machine.cwd
        : rawCwd || machine.cwd,
    model: typeof raw.model === 'string' && raw.model ? raw.model : 'default',
    effort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(raw.effort)
      ? raw.effort
      : 'default',
    mode: ['accept-edits', 'auto', 'plan'].includes(raw.mode) ? raw.mode : 'default',
    skipPermissions: !!raw.skipPermissions,
  };
}

async function validateCwd(machine, cwd) {
  if (machine.kind === 'local') {
    const info = await stat(cwd);
    if (!info.isDirectory()) throw new Error('不是目录');
    return cwd;
  }
  return ensureRemoteCwd(machine, cwd);
}

// --------------------------------------------------------------- API routes

async function handleChat(req, res, machine, agent) {
  const body = await readJson(req);
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) return json(res, 400, { error: '缺少 message' });

  const conversationId =
    typeof body.conversationId === 'string' && body.conversationId
      ? body.conversationId
      : null;
  const options = normalizeOptions(body.options || {}, machine);

  try {
    options.cwd = await validateCwd(machine, options.cwd);
  } catch {
    return json(res, 400, { error: `工作目录不存在: ${options.cwd}` });
  }

  const clientKey =
    typeof body.sessionKey === 'string' && body.sessionKey ? body.sessionKey : null;

  let session = conversationId
    ? sessions.get(sessionConvKey(machine, agent, conversationId)) || null
    : clientKey
      ? sessions.get(sessionClientKey(machine, agent, clientKey)) || null
      : null;

  if (session && session.turn) {
    return json(res, 409, { error: '该对话正在生成，请等待或先停止' });
  }

  if (session && optionsChanged(session.options, options)) {
    await session.stop();
    session = null;
  }

  if (!session) {
    session =
      agent === 'codex'
        ? new CodexSession({ machine, conversationId, options })
        : new Session({ machine, conversationId, options });
    sessions.set(session.key, session);
  }

  const turn = session.beginTurn(message);

  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
    ...SECURITY_HEADERS,
  });
  if (res.socket) res.socket.setNoDelay(true);
  res.write(
    JSON.stringify({
      event: 'turn',
      turnId: turn.id,
      conversationId: session.conversationId,
      sessionKey: session.clientKey,
    }) + '\n',
  );

  turn.listeners.add(res);
  res.on('close', () => turn.listeners.delete(res));

  if (!session.writeUser(message)) {
    session.failTurn('ERROR', 'agy 进程不可用');
  }
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  if (req.method === 'GET' && url.pathname === '/api/session') {
    const authed = await isAuthenticated(req);
    return json(res, 200, { authenticated: Boolean(authed), mode: authMode() });
  }

  if (req.method === 'POST' && url.pathname === '/api/login') {
    const body = await readJson(req);
    const result = checkPassword(req, body.password);
    if (!result.ok) {
      if (result.retryAfter > 0) {
        return json(res, 429, {
          error: `尝试次数过多，请 ${result.retryAfter} 秒后再试`,
          retryAfter: result.retryAfter,
        });
      }
      return json(res, 401, { error: '密码错误' });
    }
    return json(
      res,
      200,
      { ok: true, mode: authMode() },
      { 'set-cookie': sessionCookie(req, createSession()) },
    );
  }

  if (req.method === 'POST' && url.pathname === '/api/logout') {
    return json(res, 200, { ok: true }, { 'set-cookie': clearCookie(req) });
  }

  const agent = resolveAgent(req, url);

  if (req.method === 'GET' && url.pathname === '/api/config') {
    return json(res, 200, {
      port: PORT,
      node: process.version,
      agent: resolveAgent(req, url),
      hosts: hostAgents,
      capabilities: AGENT_CAPABILITIES,
      machines: machineList(),
      configFile,
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/machines') {
    const items = await Promise.all(
      machineList().map(async (info) => {
        const machine = getMachine(info.id);
        const status = await probeMachine(machine, agent);
        return { ...info, cwd: machine.cwd, ...status };
      }),
    );
    return json(res, 200, { machines: items });
  }

  // 以下所有接口都以 /api/m/<machineId>/ 开头
  const machine = parts[1] === 'm' && parts[2] ? getMachine(parts[2]) : null;
  if (parts[1] === 'm' && !machine) return json(res, 404, { error: '未知机器' });
  if (!machine) return json(res, 404, { error: '未知接口' });

  const rest = parts.slice(3);

  if (req.method === 'GET' && rest.length === 1 && rest[0] === 'dirs') {
    const raw = url.searchParams.get('path') || '';
    try {
      const data =
        machine.kind === 'local' ? localDirs(raw) : await remoteDirs(machine, raw);
      return json(res, 200, data);
    } catch (error) {
      return json(res, 502, { error: `读取目录失败: ${error.message}` });
    }
  }

  if (req.method === 'GET' && rest.length === 1 && rest[0] === 'models') {
    if (agent === 'codex') {
      try {
        return json(res, 200, { models: await listCodexModels(machine) });
      } catch (error) {
        return json(res, 200, { models: [], error: error.message });
      }
    }
    const { list, error } = await listModels(machine);
    return json(res, 200, { models: list || [], error });
  }

  if (req.method === 'GET' && rest.length === 1 && rest[0] === 'conversations') {
    const force = url.searchParams.get('force') === '1';
    if (agent === 'codex') {
      try {
        return json(res, 200, { conversations: await listCodexConversations(machine, force) });
      } catch (error) {
        return json(res, 200, { conversations: [], error: `读取 codex 会话失败: ${error.message}` });
      }
    }
    const { rows, error } = await listConversations(machine, force);
    return json(res, 200, { conversations: rows || [], error });
  }

  if (req.method === 'GET' && rest[0] === 'history' && rest[1]) {
    const id = rest[1];

    if (rest[2] === 'step' && rest[3] && rest[4] === 'output') {
      const stepIndex = Number(rest[3]);
      const cacheKey = `${machine.id}:${agent}:${id}:${stepIndex}`;
      let output = outputCache.get(cacheKey);
      if (output === undefined) {
        output =
          agent === 'codex'
            ? await codexToolOutput(machine, id, stepIndex).catch(() => null)
            : machine.kind === 'local'
              ? readToolOutput(id, stepIndex)
              : await remoteToolOutput(machine, id, stepIndex)
                  .then((payload) => parseToolPayload(payload))
                  .catch(() => null);
        if (outputCache.size > 64) outputCache.delete(outputCache.keys().next().value);
        outputCache.set(cacheKey, output);
      }
      if (output == null) return json(res, 404, { error: '没有这段工具输出' });
      return json(res, 200, { output });
    }

    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 15, 1), 100);
    const beforeParam = url.searchParams.get('before');
    const before = beforeParam == null ? null : Number(beforeParam);

    if (agent === 'codex') {
      try {
        const data = await codexHistory(machine, id, { before, limit });
        if (!data) {
          return json(res, 200, {
            conversationId: id,
            turns: [],
            totalTurns: 0,
            source: 'none',
          });
        }
        return json(res, 200, {
          conversationId: id,
          createdAt: data.createdAt,
          cwd: null,
          turns: data.turns,
          from: data.from,
          totalTurns: data.totalTurns,
          source: 'codex',
        });
      } catch (error) {
        return json(res, 502, { error: `读取 codex 历史失败: ${error.message}` });
      }
    }

    if (!isConversationId(id)) {
      return json(res, 200, { conversationId: id, turns: [], totalTurns: 0, source: 'none' });
    }

    if (machine.kind === 'local') {
      const local = await readHistory(id);
      const stored = readConversationStore(id, { outputLimit: 2500 });
      const turns = stored?.turns?.length ? stored.turns : local?.turns?.length ? local.turns : null;
      if (!turns) {
        return json(res, 200, { conversationId: id, turns: [], totalTurns: 0, source: 'none' });
      }
      const end = before == null ? turns.length : Math.min(Math.max(before, 0), turns.length);
      const start = Math.max(0, end - limit);
      return json(res, 200, {
        conversationId: id,
        createdAt: stored?.createdAt ?? local?.createdAt ?? null,
        cwd: local?.cwd || null,
        turns: turns.slice(start, end),
        from: start,
        totalTurns: turns.length,
        source: stored ? 'agy' : 'local',
      });
    }

    try {
      const data = await remoteHistory(machine, id, { before, limit });
      const rows = (data.turns || []).map((row) => ({
        idx: row.idx,
        step_type: row.step_type,
        status: row.status,
        step_payload: Buffer.from(row.payload, 'base64'),
      }));
      const turns = parseStepRows(rows, 2500);
      return json(res, 200, {
        conversationId: id,
        createdAt: turns.length ? turns[0].at : null,
        cwd: null,
        turns,
        from: data.from || 0,
        totalTurns: data.total || 0,
        source: 'agy',
      });
    } catch (error) {
      return json(res, 502, { error: `读取远程历史失败: ${error.message}` });
    }
  }

  if (req.method === 'POST' && rest.length === 1 && rest[0] === 'chat') {
    return handleChat(req, res, machine, agent);
  }

  if (req.method === 'POST' && rest[0] === 'turns' && rest[1] && rest[2] === 'stop') {
    const turnId = rest[1];
    for (const session of sessions.values()) {
      if (session.machine.id === machine.id && session.turn?.id === turnId) {
        await session.stop();
        return json(res, 200, { ok: true });
      }
    }
    return json(res, 200, { ok: false, error: '未找到进行中的回合' });
  }

  return json(res, 404, { error: '未知接口' });
}

// -------------------------------------------------------------- static files

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return json(res, 405, { error: 'method not allowed' });
  }
  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }
  let rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  try {
    rel = decodeURIComponent(rel);
  } catch {}
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!relWithin(PUBLIC_DIR, file)) return json(res, 403, { error: 'forbidden' });
  let data;
  try {
    data = await readFile(file);
  } catch {
    return json(res, 404, { error: 'not found' });
  }
  const type = MIME[path.extname(file)] || 'application/octet-stream';
  res.writeHead(200, {
    'content-type': type,
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

// ------------------------------------------------------------------- server

// 未登录也能拿到的静态资源（登录页需要同一套样式）
const PUBLIC_FILES = new Set([
  '/theme.js',
  '/style.css',
  '/app.js',
  '/favicon.svg',
  '/favicon.ico',
]);

function wantsHtml(req) {
  const accept = req.headers.accept;
  return typeof accept === 'string' && accept.includes('text/html');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    const session = await isAuthenticated(req);

    if (url.pathname.startsWith('/api/')) {
      const isPublicApi = url.pathname === '/api/login' || url.pathname === '/api/session';
      if (!session && !isPublicApi) return json(res, 401, { error: '未登录', login: true });
      await handleApi(req, res, url);
      return;
    }

    const isSpaRoute =
      url.pathname === '/' ||
      url.pathname === '/login' ||
      getMachine(url.pathname.slice(1));

    // 单页应用由前端自己决定登录页 / 选机 / 对话
    if (isSpaRoute) {
      await serveStatic(req, res, '/index.html');
      return;
    }

    if (!session && !PUBLIC_FILES.has(url.pathname)) {
      if (wantsHtml(req)) {
        res.writeHead(302, { location: '/login', ...SECURITY_HEADERS, 'cache-control': 'no-store' });
        return res.end();
      }
      return json(res, 401, { error: '未登录', login: true });
    }

    await serveStatic(req, res, url.pathname);
  } catch (error) {
    console.error('[server]', error);
    if (!res.headersSent) {
      json(res, error.status || 500, { error: error.message || '内部错误' });
    } else if (!res.writableEnded) {
      try {
        res.end();
      } catch {}
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`agy webui → http://${HOST}:${PORT}`);
  const list = machineList();
  console.log(
    `机器: ${list
      .map((m) => `${m.id}${m.kind === 'ssh' ? `(ssh:${m.host})` : '(local)'}`)
      .join(', ')}`,
  );
  if (!configFile) console.log('提示: 未找到 machines.json，使用默认本机配置');
});

const sweeper = setInterval(() => {
  const now = Date.now();
  for (const session of sessions.values()) {
    if (!session.turn && now - session.lastActivity > IDLE_MS) {
      console.log(`[agy] 回收空闲会话 ${session.key}`);
      session.stop();
    }
  }
}, 60_000);
sweeper.unref();

async function shutdown() {
  clearInterval(sweeper);
  server.close();
  await Promise.all([...sessions.values()].map((s) => s.stop()));
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (e) => console.error('[unhandled]', e));
