import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// agy 的会话库可能位于多个数据目录（CLI 与其它客户端各用一个）
const AGY_HOMES = process.env.AGY_HOME
  ? [process.env.AGY_HOME]
  : [
      path.join(os.homedir(), '.gemini', 'antigravity-cli'),
      path.join(os.homedir(), '.gemini', 'antigravity'),
    ];

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STEP_USER = 14;
const STEP_AGENT = 15;
const STEP_TOOL = 132;
const STEP_ERROR = 17;
const STATUS_DONE = 3;

const OUTPUT_LIMIT = 20000;

export function isConversationId(id) {
  return typeof id === 'string' && CONVERSATION_ID.test(id);
}

// ------------------------------------------------------------ protobuf read

function readVarint(buf, state) {
  let value = 0n;
  let shift = 0n;
  while (state.i < buf.length) {
    const byte = buf[state.i++];
    value |= BigInt(byte & 0x7f) << shift;
    shift += 7n;
    if (!(byte & 0x80)) return value;
    if (shift > 70n) throw new Error('varint too long');
  }
  throw new Error('truncated varint');
}

function parseFields(buf) {
  const fields = [];
  const state = { i: 0 };
  while (state.i < buf.length) {
    const key = Number(readVarint(buf, state));
    const field = key >>> 3;
    const wire = key & 7;
    if (wire === 0) {
      fields.push({ field, wire, value: readVarint(buf, state) });
    } else if (wire === 2) {
      const length = Number(readVarint(buf, state));
      const end = state.i + length;
      if (end > buf.length) throw new Error('truncated field');
      fields.push({ field, wire, value: buf.subarray(state.i, end) });
      state.i = end;
    } else if (wire === 1) {
      fields.push({ field, wire, value: buf.readBigUInt64LE(state.i) });
      state.i += 8;
    } else if (wire === 5) {
      fields.push({ field, wire, value: BigInt(buf.readUInt32LE(state.i)) });
      state.i += 4;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return fields;
}

function safeFields(buf) {
  try {
    return parseFields(buf);
  } catch {
    return [];
  }
}

function pick(fields, num) {
  return fields.find((f) => f.field === num && f.wire === 2) || null;
}

function pickAll(fields, num) {
  return fields.filter((f) => f.field === num && f.wire === 2);
}

function pickNum(fields, num) {
  const hit = fields.find((f) => f.field === num && f.wire === 0);
  return hit ? Number(hit.value) : null;
}

function bytesText(fields, num) {
  const hit = pick(fields, num);
  return hit ? hit.value.toString('utf8') : null;
}

// ------------------------------------------------------------------ parsing

function stepTime(top) {
  const meta = pick(top, 5);
  if (!meta) return null;
  const stamp = pick(safeFields(meta.value), 1);
  if (!stamp) return null;
  const seconds = pickNum(safeFields(stamp.value), 1);
  const nanos = pickNum(safeFields(stamp.value), 2) || 0;
  if (!seconds) return null;
  return seconds * 1000 + Math.floor(nanos / 1e6);
}

function userText(top) {
  const body = pick(top, 19);
  if (!body) return null;
  const fields = safeFields(body.value);
  const text = bytesText(fields, 2) ?? bytesText(fields, 3) ?? '';
  return text.replace(/^\n[cC]?/, '').trim() || null;
}

function agentText(top) {
  const body = pick(top, 20);
  if (!body) return null;
  return bytesText(safeFields(body.value), 1)?.trim() || null;
}

function errorText(top) {
  const body = pick(top, 24);
  if (!body) return null;
  return bytesText(safeFields(body.value), 1)?.trim() || null;
}

function parseArgs(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function toolOutput(top) {
  const render = pick(top, 140);
  if (!render) return { params: null, output: null };
  const fields = safeFields(render.value);

  let params = null;
  const kv = pickAll(fields, 1);
  if (kv.length) {
    const obj = {};
    for (const entry of kv) {
      const pair = safeFields(entry.value);
      const key = bytesText(pair, 1);
      const value = bytesText(pair, 2);
      if (key) obj[key] = value;
    }
    if (Object.keys(obj).length) params = obj;
  }

  let output = null;
  const body = pick(fields, 2);
  if (body) {
    const parts = pickAll(safeFields(body.value), 1)
      .map((part) => part.value.toString('utf8'))
      .filter(Boolean);
    if (parts.length) output = parts.join('\n');
  }
  if (!output) {
    const summary = pick(fields, 3);
    if (summary) output = bytesText(safeFields(summary.value), 1);
  }

  return { params, output };
}

function clip(text, limit) {
  if (typeof text !== 'string' || text.length <= limit) return text;
  return text.slice(0, limit) + `\n… (已截断, 共 ${text.length} 字符)`;
}

function stepTool(top, stepStatus, outputLimit) {
  const envelope = pick(top, 5);
  if (!envelope) return null;
  const call = pick(safeFields(envelope.value), 4);
  let name = null;
  let params = null;
  if (call) {
    const fields = safeFields(call.value);
    name = bytesText(fields, 2);
    params = parseArgs(bytesText(fields, 3));
  }
  const rendered = toolOutput(top);
  if (!name) {
    const firstKey = rendered.params && Object.keys(rendered.params)[0];
    if (!firstKey) return null;
    name = 'tool';
  }
  if (params == null) params = rendered.params;

  let safeParams = null;
  if (params != null) {
    const serialized = JSON.stringify(params);
    safeParams = serialized.length > 4000 ? clip(serialized, 4000) : params;
  }

  const full = rendered.output || null;
  const truncated = Boolean(full && full.length > outputLimit);

  return {
    type: 'tool',
    name,
    params: safeParams,
    output: full ? clip(full, outputLimit) : null,
    truncated,
    state: stepStatus === STATUS_DONE ? 'DONE' : 'ERROR',
    duration: null,
  };
}

function parseSteps(rows, outputLimit = OUTPUT_LIMIT) {
  const turns = [];
  let turn = null;

  for (const row of rows) {
    const payload = Buffer.isBuffer(row.step_payload)
      ? row.step_payload
      : Buffer.from(row.step_payload || []);
    if (!payload.length) continue;
    const top = safeFields(payload);
    if (!top.length) continue;

    const type = pickNum(top, 1) ?? row.step_type;
    const status = pickNum(top, 4) ?? row.status;
    const at = stepTime(top);

    if (type === STEP_USER) {
      const user = userText(top);
      if (!user) continue;
      turn = {
        at: at || Date.now(),
        user,
        blocks: [],
        status: 'SUCCESS',
        error: null,
        usage: null,
        duration: null,
        errorAt: 0,
        lastAt: at || 0,
      };
      turn._step = row.idx;
      turns.push(turn);
      continue;
    }

    if (!turn) continue;
    if (at) turn.lastAt = at;

    if (type === STEP_AGENT) {
      const text = agentText(top);
      if (text) turn.blocks.push({ type: 'text', step: row.idx, text });
      continue;
    }

    if (type === STEP_TOOL) {
      const block = stepTool(top, status, outputLimit);
      if (block) turn.blocks.push({ ...block, step: row.idx });
      continue;
    }

    if (type === STEP_ERROR) {
      const error = errorText(top);
      if (error) {
        turn.error = error;
        turn.errorAt = row.idx;
      }
    }
  }

  for (const item of turns) {
    const lastContent = item.blocks.length ? item.blocks[item.blocks.length - 1].step : item._step;
    if (item.error && item.errorAt >= lastContent) {
      item.status = 'ERROR';
    } else {
      item.error = null;
    }
    if (item.lastAt && item.lastAt > item.at) {
      item.duration = (item.lastAt - item.at) / 1000;
    }
    delete item.errorAt;
    delete item.lastAt;
    delete item._step;
  }

  return turns;
}

// -------------------------------------------------------------------- cache

const CACHE_LIMIT = 6;
const cache = new Map();

function remember(key, value) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
}

function locate(id) {
  let best = null;
  for (const home of AGY_HOMES) {
    const file = path.join(home, 'conversations', `${id}.db`);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      if (!best || stat.mtimeMs > best.mtimeMs) {
        best = { file, mtimeMs: stat.mtimeMs, size: stat.size };
      }
    } catch {}
  }
  return best;
}

function openDb(file) {
  return new DatabaseSync(file, { readOnly: true });
}

// 会话摘要库：一次查询即可得到标题与步数，无需逐个打开会话库
const summaryCache = new Map();

function readSummaries(home) {
  const file = path.join(home, 'conversation_summaries.db');
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return [];
  }
  const cacheKey = `${file}:${stat.mtimeMs}:${stat.size}`;
  const cached = summaryCache.get(cacheKey);
  if (cached) return cached;

  let db;
  let rows = [];
  try {
    db = openDb(file);
    rows = db
      .prepare(
        'select conversation_id, title, step_count, last_modified_time, status from conversation_summaries',
      )
      .all();
  } catch {
    rows = [];
  } finally {
    try {
      db?.close();
    } catch {}
  }
  summaryCache.set(cacheKey, rows);
  return rows;
}

export function summaryIndex() {
  const index = new Map();
  for (const home of AGY_HOMES) {
    for (const row of readSummaries(home)) {
      const id = row.conversation_id;
      if (!isConversationId(id)) continue;
      const previous = index.get(id);
      const current = {
        title: (row.title || '').trim(),
        stepCount: Number(row.step_count) || 0,
        status: String(row.status || ''),
      };
      if (!previous || current.stepCount >= previous.stepCount) index.set(id, current);
    }
  }
  return index;
}

export function readConversationStore(id, { outputLimit = OUTPUT_LIMIT } = {}) {
  if (!isConversationId(id)) return null;
  const found = locate(id);
  if (!found) return null;

  const cacheKey = `${id}:${found.mtimeMs}:${found.size}:${outputLimit}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached.data;

  let db;
  try {
    db = openDb(found.file);
    const rows = db
      .prepare('select idx, step_type, status, step_payload from steps order by idx')
      .all();
    const turns = parseSteps(rows, outputLimit);
    const data = {
      conversationId: id,
      createdAt: turns.length ? turns[0].at : null,
      turns,
      source: 'agy',
    };
    remember(cacheKey, { data });
    return data;
  } catch (error) {
    console.error(`[agy-store] 读取 ${id} 失败:`, error.message);
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

// 展开工具卡片时按需读取完整输出
export function readToolOutput(id, stepIndex) {
  if (!isConversationId(id) || !Number.isInteger(stepIndex)) return null;
  const found = locate(id);
  if (!found) return null;

  let db;
  try {
    db = openDb(found.file);
    const row = db
      .prepare('select step_payload from steps where idx = ? and step_type = ?')
      .get(stepIndex, STEP_TOOL);
    if (!row?.step_payload) return null;
    const payload = Buffer.isBuffer(row.step_payload)
      ? row.step_payload
      : Buffer.from(row.step_payload);
    return toolOutput(safeFields(payload)).output;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function conversationTitle(id) {
  if (!isConversationId(id)) return null;
  const found = locate(id);
  if (!found) return null;

  const cacheKey = `title:${id}:${found.mtimeMs}:${found.size}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached.data;

  let db;
  try {
    db = openDb(found.file);
    const row = db
      .prepare('select step_payload from steps where step_type = ? order by idx limit 1')
      .get(STEP_USER);
    let title = null;
    if (row?.step_payload) {
      const payload = Buffer.isBuffer(row.step_payload)
        ? row.step_payload
        : Buffer.from(row.step_payload);
      title = userText(safeFields(payload));
    }
    if (title) {
      title = title.replace(/\s+/g, ' ').trim();
      if (title.length > 80) title = title.slice(0, 80) + '…';
    }
    remember(cacheKey, { data: title });
    return title;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

// 供远程机器复用：把远端取回的原始步骤解析成轮次
export function parseStepRows(rows, outputLimit = OUTPUT_LIMIT) {
  return parseSteps(rows, outputLimit);
}

export function parseToolPayload(payload) {
  if (!payload) return null;
  return toolOutput(safeFields(payload)).output;
}

// 扫描两个数据目录，补上 `agy conversations list` 未列出的会话
export function storeConversations() {
  const found = new Map();
  for (const home of AGY_HOMES) {
    const dir = path.join(home, 'conversations');
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.db')) continue;
      const id = name.slice(0, -3);
      if (!isConversationId(id)) continue;
      let stat;
      try {
        stat = fs.statSync(path.join(dir, name));
      } catch {
        continue;
      }
      const prev = found.get(id);
      if (!prev || stat.mtimeMs > prev.mtimeMs) {
        found.set(id, { id, mtimeMs: stat.mtimeMs, size: stat.size });
      }
    }
  }
  return [...found.values()];
}
