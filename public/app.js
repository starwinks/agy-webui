// 单页应用：/ 选机器，/login 登录，/<machine> 对话
const segments = location.pathname.split('/').filter(Boolean);
const route = segments[0] === 'login' ? 'login' : segments.length ? 'chat' : 'picker';
const machineId = route === 'chat' ? segments[0] : '';
const API = machineId ? `/api/m/${encodeURIComponent(machineId)}` : '';

const LS = {
  lastConv: `agyWebui.${machineId}.lastConversation`,
  options: `agyWebui.${machineId}.options`,
  theme: 'agyWebui.theme',
};

const $ = (id) => document.getElementById(id);
const coarsePointer = matchMedia('(pointer: coarse)');

let sessionExpired = false;

function showLogin() {
  if (sessionExpired) return;
  sessionExpired = true;
  els.loginError.hidden = true;
  els.passwordInput.value = '';
  setView('login');
  els.passwordInput.focus();
}

async function apiFetch(url, options) {
  const res = await fetch(url, options);
  if (res.status === 401) {
    showLogin();
    throw new Error('未登录');
  }
  return res;
}

const els = {
  viewLogin: $('viewLogin'),
  viewPicker: $('viewPicker'),
  viewChat: $('viewChat'),
  loginForm: $('loginForm'),
  passwordInput: $('password'),
  loginBtn: $('loginBtn'),
  loginError: $('loginError'),
  loginHint: $('loginHint'),
  machineGrid: $('machineGrid'),
  pickerError: $('pickerError'),
  pickerLogout: $('pickerLogout'),
  themeToggles: [$('themeToggle'), $('themeToggleChat')].filter(Boolean),
  newChat: $('newChat'),
  convFilter: $('convFilter'),
  convList: $('convList'),
  serverInfo: $('serverInfo'),
  machineTag: $('machineTag'),
  offlineBanner: $('offlineBanner'),
  convTitle: $('convTitle'),
  convIdChip: $('convIdChip'),
  statusPill: $('statusPill'),
  messages: $('messages'),
  input: $('input'),
  sendBtn: $('sendBtn'),
  stopBtn: $('stopBtn'),
  sidebar: $('sidebar'),
  sidebarToggle: $('sidebarToggle'),
  sidebarClose: $('sidebarClose'),
  sidebarBackdrop: $('sidebarBackdrop'),
  controlsToggle: $('controlsToggle'),
  controls: $('controls'),
  logoutBtn: $('logoutBtn'),
  model: $('model'),
  effort: $('effort'),
  mode: $('mode'),
  cwd: $('cwd'),
  skipPermissions: $('skipPermissions'),
};

const state = {
  conversationId: null,
  convTitle: '新对话',
  streaming: false,
  turnId: null,
  sessionKey: null,
  abort: null,
  stopped: false,
  sawResult: false,
  live: null,
  conversations: [],
  machine: null,
  defaultCwd: '',
};

// --------------------------------------------------------------- rendering

function esc(text) {
  return String(text).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

function renderMarkdown(source) {
  const fences = [];
  let text = String(source || '').replace(/```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g, (_, lang, code) => {
    fences.push({ lang: (lang || '').trim(), code });
    return `\u0001${fences.length - 1}\u0001`;
  });

  text = esc(text);

  const inline = [];
  text = text.replace(/`([^`\n]+)`/g, (_, code) => {
    inline.push(code);
    return `\u0002${inline.length - 1}\u0002`;
  });

  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[\s(*_])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  text = text.replace(
    /\[([^\]]+)\]\(((?:https?|file):\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>',
  );

  text = text.replace(/\u0002(\d+)\u0002/g, (_, i) => `<code>${inline[+i]}</code>`);

  const html = [];
  let paragraph = [];
  let list = null;

  const flushParagraph = () => {
    if (paragraph.length) {
      html.push(`<p>${paragraph.join('<br>')}</p>`);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list) {
      html.push(
        `<${list.tag}>${list.items.map((item) => `<li>${item}</li>`).join('')}</${list.tag}>`,
      );
      list = null;
    }
  };

  for (const line of text.split('\n')) {
    const fence = line.match(/^\u0001(\d+)\u0001$/);
    if (fence) {
      flushParagraph();
      flushList();
      const block = fences[+fence[1]];
      const cls = block.lang ? ` class="lang-${esc(block.lang)}"` : '';
      html.push(`<pre><code${cls}>${esc(block.code.replace(/\n$/, ''))}</code></pre>`);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      flushList();
      const level = Math.min(heading[1].length + 2, 6);
      html.push(`<h${level}>${heading[2]}</h${level}>`);
      continue;
    }
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet || ordered) {
      flushParagraph();
      const tag = bullet ? 'ul' : 'ol';
      if (!list || list.tag !== tag) {
        flushList();
        list = { tag, items: [] };
      }
      list.items.push((bullet || ordered)[1]);
      continue;
    }
    if (line.startsWith('&gt; ')) {
      flushParagraph();
      flushList();
      html.push(`<blockquote>${line.slice(5)}</blockquote>`);
      continue;
    }
    paragraph.push(line);
  }
  flushParagraph();
  flushList();

  return html.join('').replace(/\u0001(\d+)\u0001/g, (_, i) => {
    const block = fences[+i];
    return `<pre><code>${esc(block.code)}</code></pre>`;
  });
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function formatDuration(seconds) {
  if (typeof seconds !== 'number' || !isFinite(seconds)) return '';
  if (seconds < 1) return `${Math.round(seconds * 1000)}ms`;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const m = Math.floor(seconds / 60);
  return `${m}m ${Math.round(seconds % 60)}s`;
}

function formatTokens(usage) {
  const total = usage?.total_tokens;
  if (!total) return '';
  if (total < 1000) return `${total} tok`;
  return `${(total / 1000).toFixed(1)}k tok`;
}

function summarizeParams(params) {
  if (params == null) return '';
  let text;
  try {
    text = typeof params === 'string' ? params : JSON.stringify(params);
  } catch {
    text = '';
  }
  return text.length > 100 ? text.slice(0, 100) + '…' : text;
}

function toolNode(block, convId) {
  const card = el('details', 'tool');
  const summary = el('summary');
  summary.append(
    el('span', 'tool-name', block.name || 'tool'),
    el('span', 'tool-args', summarizeParams(block.params)),
    el('span', `tool-state ${stateClass(block)}`, stateText(block)),
  );

  const body = el('div', 'tool-body');
  if (block.params != null) {
    body.append(el('div', 'tool-label', '参数'));
    const pre = el('pre');
    pre.textContent = JSON.stringify(block.params, null, 2);
    body.append(pre);
  }
  if (block.output != null && block.output !== '') {
    body.append(el('div', 'tool-label', '输出'));
    const pre = el('pre', 'tool-output-pre');
    pre.textContent = block.output;
    body.append(pre);
    if (block.truncated && convId && Number.isInteger(block.step)) {
      pre.dataset.truncated = '1';
      card.addEventListener('toggle', async () => {
        if (!card.open || !pre.dataset.truncated) return;
        delete pre.dataset.truncated;
        try {
          const res = await apiFetch(
            `${API}/history/${encodeURIComponent(convId)}/step/${block.step}/output`,
          );
          const data = await res.json();
          if (typeof data.output === 'string') pre.textContent = data.output;
        } catch {}
      });
    }
  }
  card.append(summary, body);
  return card;
}

function stateText(block) {
  if (block.state === 'DONE') {
    return block.duration ? `✓ ${formatDuration(block.duration)}` : '✓';
  }
  if (block.state === 'ERROR') return '✗ 中断';
  return '运行中…';
}

function stateClass(block) {
  if (block.state === 'DONE') return 'done';
  if (block.state === 'ERROR') return 'error';
  return 'running';
}

function textNode(text) {
  const node = el('div', 'md');
  node._raw = text || '';
  node.innerHTML = renderMarkdown(node._raw);
  return node;
}

function turnMetaText(turn) {
  const bits = [turn.status || 'SUCCESS'];
  if (turn.duration) bits.push(formatDuration(turn.duration));
  if (turn.usage) bits.push(formatTokens(turn.usage));
  if (turn.error) bits.push(turn.error);
  return bits.join(' · ');
}

function renderTurn(turn, convId) {
  const root = el('div', 'turn');
  const user = el('div', 'msg-user');
  user.append(el('div', 'bubble', turn.user));
  root.append(user);

  const assistant = el('div', 'assistant');
  const blocks = [...(turn.blocks || [])].sort((a, b) => a.step - b.step);
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text) assistant.append(textNode(block.text));
    } else if (block.type === 'tool') {
      assistant.append(toolNode(block, convId));
    }
  }
  root.append(assistant);

  const meta = el('div', 'turn-meta', turnMetaText(turn));
  if (turn.status && turn.status !== 'SUCCESS') meta.classList.add('error');
  root.append(meta);
  return root;
}

function nearBottom() {
  const m = els.messages;
  return m.scrollHeight - m.scrollTop - m.clientHeight < 120;
}

function scrollToBottom(force = false) {
  if (!force && !nearBottom()) return;
  els.messages.scrollTop = els.messages.scrollHeight;
}

// ------------------------------------------------------------- conversations

function relTime(value) {
  const date = new Date(String(value).replace(' ', 'T'));
  if (isNaN(date.getTime())) return value || '';
  const diff = Date.now() - date.getTime();
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  if (diff < 7 * 86400_000) return `${Math.floor(diff / 86400_000)} 天前`;
  return date.toLocaleDateString();
}

function renderConversationList() {
  const filter = els.convFilter.value.trim().toLowerCase();
  els.convList.innerHTML = '';
  const rows = state.conversations
    .filter((c) => !filter || (c.title || '').toLowerCase().includes(filter) || c.id.includes(filter))
    .sort((a, b) => {
      const ta = new Date(String(a.modified).replace(' ', 'T')).getTime() || 0;
      const tb = new Date(String(b.modified).replace(' ', 'T')).getTime() || 0;
      return tb - ta;
    });

  if (!rows.length) {
    els.convList.append(el('div', 'conv-empty', filter ? '没有匹配的对话' : '还没有历史对话'));
    return;
  }

  for (const conv of rows) {
    const item = el('button', 'conv-item');
    item.type = 'button';
    item.title = `${conv.id}\n${conv.title || ''}`;
    item.append(el('span', 'conv-item-title', conv.title || '(untitled)'));
    const meta = [relTime(conv.modified)];
    if (conv.status && conv.status !== 'idle') meta.push(conv.status);
    item.append(el('span', 'conv-item-meta', meta.filter(Boolean).join(' · ')));
    if (conv.id === state.conversationId) item.classList.add('active');
    item.addEventListener('click', () => openConversation(conv.id, conv.title));
    els.convList.append(item);
  }
}

async function loadConversations(force = false) {
  try {
    const data = await apiFetch(`${API}/conversations${force ? '?force=1' : ''}`).then((r) => r.json());
    state.conversations = data.conversations || [];
    renderConversationList();
    const active = state.conversations.find((c) => c.id === state.conversationId);
    if (active && state.convTitle === '新对话') {
      state.convTitle = active.title || state.convTitle;
      els.convTitle.textContent = state.convTitle;
    }
  } catch {
    els.serverInfo.textContent = '无法读取对话列表';
  }
}

function setConversation(id, title) {
  state.conversationId = id;
  localStorage.setItem(LS.lastConv, id);
  els.convIdChip.hidden = !id;
  els.convIdChip.textContent = id ? id.slice(0, 8) : '';
  if (title) {
    state.convTitle = title;
    els.convTitle.textContent = title;
  }
}

function clearMessages() {
  els.messages.innerHTML = '';
}

function showEmpty() {
  clearMessages();
  const empty = el('div', 'empty');
  empty.append(el('div', 'empty-mark', 'agy'));
  empty.append(el('p', null, '输入消息，开始一次 CLI 对话。'));
  empty.append(el('p', 'empty-hint', '流式输出 · 工具调用可视化 · 对话可续接'));
  els.messages.append(empty);
}

const HISTORY_PAGE = 10;

function historyNotice(text) {
  const note = el('div', 'turn');
  const box = el('div', 'empty');
  box.append(el('div', 'empty-mark', '…'));
  box.append(el('p', null, text));
  box.append(el('p', 'empty-hint', '本地会话库中可能已被清理。直接发消息会继续该对话。'));
  note.append(box);
  return note;
}

function olderLoader(remaining, onClick) {
  const wrap = el('div', 'history-load');
  const button = el('button', 'history-load-btn', `加载更早的 ${remaining} 轮`);
  button.type = 'button';
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = '加载中…';
    await onClick();
  });
  wrap.append(button);
  return wrap;
}

async function loadOlderTurns() {
  const paging = state.paging;
  if (!paging || paging.from <= 0 || paging.loading) return;
  paging.loading = true;
  try {
    const limit = Math.min(HISTORY_PAGE, paging.from);
    const data = await apiFetch(
      `${API}/history/${encodeURIComponent(paging.id)}?before=${paging.from}&limit=${limit}`,
    ).then((r) => r.json());
    if (state.paging !== paging || !paging.loader) return;
    const turns = data.turns || [];
    if (!turns.length) {
      paging.loader.remove();
      paging.loader = null;
      paging.from = 0;
      return;
    }
    const anchor = paging.loader;
    const beforeHeight = els.messages.scrollHeight;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      els.messages.insertBefore(renderTurn(turns[i], paging.id), anchor);
    }
    paging.from = Math.max(0, paging.from - turns.length);
    if (paging.from > 0) {
      const button = anchor.querySelector('button');
      button.textContent = `加载更早的 ${paging.from} 轮`;
      button.disabled = false;
    } else {
      anchor.remove();
      paging.loader = null;
    }
    // 保持视口位置不跳动
    els.messages.scrollTop += els.messages.scrollHeight - beforeHeight;
  } catch {
    paging.loader?.querySelector('button')?.removeAttribute('disabled');
  } finally {
    paging.loading = false;
  }
}

let conversationToken = 0;

async function openConversation(id, title) {
  if (state.streaming) return;
  const token = ++conversationToken;
  state.sessionKey = null;
  state.paging = null;
  setConversation(id, title || '');
  els.convTitle.textContent = title || '对话';

  let history = null;
  try {
    history = await apiFetch(
      `${API}/history/${encodeURIComponent(id)}?limit=${HISTORY_PAGE}`,
    ).then((r) => r.json());
  } catch {}

  // 期间已切换到别的对话
  if (token !== conversationToken) return;

  clearMessages();
  const turns = history?.turns || [];
  if (history?.cwd && !els.cwd.dataset.touched) els.cwd.value = history.cwd;

  if (turns.length) {
    const from = Number.isInteger(history.from) ? history.from : 0;
    const loader = from > 0 ? olderLoader(from, loadOlderTurns) : null;
    if (loader) els.messages.append(loader);
    for (const turn of turns) els.messages.append(renderTurn(turn, id));
    state.paging = { id, from, loading: false, loader };
    if (!title && turns[0]?.user) {
      state.convTitle = turns[0].user.slice(0, 60);
      els.convTitle.textContent = state.convTitle;
    }
  } else {
    els.messages.append(historyNotice('没有找到这个对话的记录。'));
  }
  scrollToBottom(true);
  renderConversationList();
  els.input.focus();
  setDrawer(false);
}

function newChat() {
  if (state.streaming) return;
  conversationToken += 1;
  state.conversationId = null;
  state.sessionKey = null;
  state.paging = null;
  state.convTitle = '新对话';
  localStorage.removeItem(LS.lastConv);
  els.convTitle.textContent = '新对话';
  els.convIdChip.hidden = true;
  showEmpty();
  renderConversationList();
  els.input.focus();
  setDrawer(false);
}

// --------------------------------------------------------------- chat flow

function readOptions() {
  return {
    model: els.model.value || 'default',
    effort: els.effort.value || 'default',
    mode: els.mode.value || 'default',
    skipPermissions: els.skipPermissions.checked,
    cwd: els.cwd.value.trim(),
  };
}

function saveOptions() {
  localStorage.setItem(LS.options, JSON.stringify(readOptions()));
}

function restoreOptions() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(LS.options) || '{}');
  } catch {}
  if (saved.effort) els.effort.value = saved.effort;
  if (saved.mode) els.mode.value = saved.mode;
  if (typeof saved.skipPermissions === 'boolean') els.skipPermissions.checked = saved.skipPermissions;
  if (saved.cwd) els.cwd.value = saved.cwd;
  state.savedModel = saved.model || 'default';
}

function setStreaming(flag) {
  state.streaming = flag;
  els.sendBtn.hidden = flag;
  els.stopBtn.hidden = !flag;
  els.sendBtn.disabled = flag;
  els.statusPill.textContent = flag ? '生成中' : '就绪';
  els.statusPill.className = flag ? 'pill busy' : 'pill idle';
}

function ensureLiveTurn(userText) {
  els.messages.querySelector('.empty')?.remove();
  const root = el('div', 'turn');
  const user = el('div', 'msg-user');
  user.append(el('div', 'bubble', userText));
  root.append(user);

  const assistant = el('div', 'assistant');
  const thinking = el('div', 'thinking');
  thinking.append(el('i'), el('i'), el('i'));
  assistant.append(thinking);
  root.append(assistant);

  const meta = el('div', 'turn-meta');
  root.append(meta);

  els.messages.append(root);
  scrollToBottom(true);

  state.live = {
    root,
    assistant,
    thinking,
    meta,
    blocks: new Map(),
    lastText: null,
    textAll: '',
  };
  return state.live;
}

function liveTextBlock(step) {
  const live = state.live;
  if (!live) return null;
  const key = `t:${step}`;
  let node = live.blocks.get(key);
  if (!node) {
    node = textNode('');
    live.assistant.append(node);
    live.blocks.set(key, node);
    live.lastText = node;
    if (live.thinking) live.thinking.remove();
  }
  return node;
}

function appendText(step, delta) {
  const live = state.live;
  if (!live || !delta) return;
  const node = liveTextBlock(step);
  if (!node) return;
  node._raw += delta;
  live.textAll += delta;
  if (!node._scheduled) {
    node._scheduled = true;
    requestAnimationFrame(() => {
      node._scheduled = false;
      node.innerHTML = renderMarkdown(node._raw);
      scrollToBottom();
    });
  }
}

function liveTool(step, action, block) {
  const live = state.live;
  if (!live) return;
  const key = `x:${step}`;
  let card = live.blocks.get(key);

  if (!card) {
    card = toolNode({ ...block, state: 'ACTIVE' });
    card._block = { ...block, state: 'ACTIVE' };
    live.assistant.append(card);
    live.blocks.set(key, card);
    if (live.thinking) live.thinking.remove();
    scrollToBottom();
    return;
  }

  if (action === 'done') {
    card._block = { ...card._block, ...block, state: 'DONE' };
    const summary = card.querySelector('summary');
    const stateEl = summary.querySelector('.tool-state');
    stateEl.textContent = stateText(card._block);
    stateEl.className = 'tool-state done';
    const body = card.querySelector('.tool-body');
    if (card._block.output != null && !body.querySelector('.tool-output')) {
      const label = el('div', 'tool-label tool-output', '输出');
      const pre = el('pre');
      pre.textContent = card._block.output;
      body.append(label, pre);
    }
    scrollToBottom();
  }
}

function handleStreamEvent(event) {
  if (event.event === 'turn') {
    state.turnId = event.turnId;
    state.sessionKey = event.sessionKey || null;
    if (event.conversationId && !state.conversationId) setConversation(event.conversationId);
    return;
  }

  if (event.event === 'init') {
    if (event.conversation_id && event.conversation_id !== state.conversationId) {
      setConversation(event.conversation_id);
      els.convTitle.textContent = state.convTitle === '新对话' ? '对话' : state.convTitle;
    }
    return;
  }

  if (event.event === 'step_update') {
    const step = event.step_update || {};
    const index = step.step_index;
    if (!state.live) return;

    if (step.step_type === 'tool') {
      const block = {
        name: step.tool_name || 'tool',
        params: step.tool_info?.parameters ?? null,
        output: step.tool_info?.output ?? null,
        duration: step.duration_seconds ?? null,
      };
      liveTool(index, step.state === 'DONE' ? 'done' : 'active', block);
      return;
    }

    if (step.step_type === 'agent_response') {
      if (typeof step.text_delta === 'string' && step.text_delta) {
        appendText(index, step.text_delta);
      }
      return;
    }

    if (step.step_type && step.step_type !== 'user_input' && step.text_delta) {
      appendText(index, step.text_delta);
    }
    return;
  }

  if (event.event === 'result') {
    const result = event.result || {};
    state.sawResult = true;
    finishLive(result);
    return;
  }

  if (event.event === 'error') {
    state.sawResult = true;
    finishLive({ status: 'ERROR', error: event.error });
  }
}

function finishLive(result) {
  const live = state.live;
  if (!live) return;
  if (live.thinking) live.thinking.remove();
  live.meta.textContent = turnMetaText({
    status: result.status || 'SUCCESS',
    duration: result.duration_seconds,
    usage: result.usage,
    error: result.error,
  });
  if (result.status && result.status !== 'SUCCESS') live.meta.classList.add('error');
  state.live = null;
  scrollToBottom();
}

function cleanupStream() {
  setStreaming(false);
  state.turnId = null;
  state.abort = null;
  if (state.live) finishLive({ status: state.stopped ? 'CLOSED' : 'SUCCESS' });
  state.stopped = false;
  setTimeout(() => loadConversations(true), 400);
}

async function sendMessage() {
  const text = els.input.value.trim();
  if (!text || state.streaming) return;

  els.input.value = '';
  els.input.style.height = 'auto';
  saveOptions();

  const options = readOptions();
  if (!options.cwd) {
    options.cwd = state.defaultCwd || state.machine?.cwd || '';
    els.cwd.value = options.cwd;
  }

  state.stopped = false;
  state.sawResult = false;
  state.turnId = null;
  ensureLiveTurn(text);
  setStreaming(true);
  if (state.convTitle === '新对话') {
    state.convTitle = text.slice(0, 60);
    els.convTitle.textContent = state.convTitle;
  }

  const controller = new AbortController();
  state.abort = controller;

  let response;
  try {
    response = await apiFetch(`${API}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conversationId: state.conversationId,
        sessionKey: state.sessionKey,
        message: text,
        options,
      }),
      signal: controller.signal,
    });
  } catch (error) {
    finishLive({ status: 'ERROR', error: error.message });
    cleanupStream();
    return;
  }

  if (!response.ok) {
    let message = response.statusText;
    try {
      const data = await response.json();
      message = data.error || message;
    } catch {}
    finishLive({ status: 'ERROR', error: message });
    cleanupStream();
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        handleStreamEvent(event);
      }
    }
  } catch (error) {
    if (!state.stopped) {
      state.live && finishLive({ status: 'ERROR', error: error.message });
    }
  }

  if (!state.sawResult && state.live) {
    finishLive({ status: state.stopped ? 'CLOSED' : 'ERROR' });
  }
  cleanupStream();
}

async function stopTurn() {
  if (!state.streaming) return;
  state.stopped = true;
  const turnId = state.turnId;
  if (!turnId) {
    state.abort?.abort();
    return;
  }
  els.stopBtn.disabled = true;
  els.stopBtn.textContent = '停止中…';
  try {
    await fetch(`${API}/turns/${encodeURIComponent(turnId)}/stop`, { method: 'POST' });
  } catch {}
  els.stopBtn.disabled = false;
  els.stopBtn.textContent = '停止';
}

// ------------------------------------------------------------ mobile chrome

function setDrawer(open) {
  els.sidebar.classList.toggle('open', open);
  els.sidebarBackdrop.hidden = !open;
  document.body.classList.toggle('drawer-open', open);
  els.sidebarToggle.setAttribute('aria-expanded', String(open));
}

els.sidebarToggle.addEventListener('click', () => setDrawer(true));
els.sidebarClose.addEventListener('click', () => setDrawer(false));
els.sidebarBackdrop.addEventListener('click', () => setDrawer(false));

els.controlsToggle.addEventListener('click', () => {
  const open = !els.controls.classList.contains('open');
  els.controls.classList.toggle('open', open);
  els.controlsToggle.setAttribute('aria-expanded', String(open));
});

els.logoutBtn.addEventListener('click', logout);

addEventListener('keydown', (event) => {
  if (event.key === 'Escape') setDrawer(false);
});

// -------------------------------------------------------------------- theme

const prefersLight = matchMedia('(prefers-color-scheme: light)');

function currentTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const light = theme === 'light';
  for (const toggle of els.themeToggles) {
    toggle.textContent = light ? '夜晚模式' : '白天模式';
    toggle.title = light ? '切换到夜晚模式' : '切换到白天模式';
  }
}

for (const toggle of els.themeToggles) {
  toggle.addEventListener('click', () => {
    const next = currentTheme() === 'light' ? 'dark' : 'light';
    localStorage.setItem(LS.theme, next);
    applyTheme(next);
  });
}

prefersLight.addEventListener('change', (event) => {
  if (!localStorage.getItem(LS.theme)) applyTheme(event.matches ? 'light' : 'dark');
});

// -------------------------------------------------------------------- views

function setView(view) {
  document.body.dataset.view = view;
  els.viewLogin.hidden = view !== 'login';
  els.viewPicker.hidden = view !== 'picker';
  els.viewChat.hidden = view !== 'chat';
  window.scrollTo(0, 0);
}

async function logout() {
  try {
    await fetch('/api/logout', { method: 'POST' });
  } catch {}
  location.href = '/';
}

// -------------------------------------------------------------------- login

function loginError(message) {
  els.loginError.textContent = message;
  els.loginError.hidden = !message;
}

els.loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const value = els.passwordInput.value;
  if (!value) return loginError('请输入密码');

  els.loginBtn.disabled = true;
  els.loginBtn.textContent = '验证中…';
  loginError('');

  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: value }),
    });
    const data = await res.json().catch(() => ({}));

    if (res.ok) {
      location.href = route === 'chat' ? location.pathname : '/';
      return;
    }

    if (res.status === 429 && data.retryAfter) {
      let left = data.retryAfter;
      loginError(`尝试次数过多，请 ${left} 秒后再试`);
      els.loginBtn.textContent = `${left}s 后可重试`;
      const timer = setInterval(() => {
        left -= 1;
        if (left <= 0) {
          clearInterval(timer);
          els.loginBtn.disabled = false;
          els.loginBtn.textContent = '登录';
          return;
        }
        els.loginBtn.textContent = `${left}s 后可重试`;
      }, 1000);
      return;
    }

    loginError(data.error || '登录失败');
  } catch (error) {
    loginError(`网络错误: ${error.message}`);
  }

  els.loginBtn.disabled = false;
  els.loginBtn.textContent = '登录';
  els.passwordInput.select();
});

// ------------------------------------------------------------------- picker

async function loadMachines() {
  try {
    const res = await fetch('/api/machines');
    if (res.status === 401) return showLogin();
    const data = await res.json();
    els.pickerError.hidden = true;
    renderMachines(data.machines || []);
  } catch (error) {
    els.pickerError.hidden = false;
    els.pickerError.textContent = `无法读取机器列表: ${error.message}`;
  }
}

function machineCard(machine) {
  const link = el('a', `machine-card ${machine.online ? 'online' : 'offline'}`);
  link.href = `/${machine.id}`;

  const top = el('div', 'machine-card-top');
  top.append(
    el('span', `status-dot ${machine.online ? 'on' : 'off'}`),
    el('span', 'machine-name', machine.label),
    el('span', 'machine-state', machine.online ? '在线' : '离线'),
  );

  const bits = [machine.kind === 'ssh' ? `ssh · ${machine.host}` : '本机'];
  if (machine.online) {
    if (typeof machine.latencyMs === 'number') bits.push(`${machine.latencyMs}ms`);
    if (machine.version) bits.push(machine.version);
  } else {
    // 不在卡片上暴露连接细节（可能含内网地址），只在 tooltip 里给出
    bits.push('连接失败');
  }
  const meta = el('div', 'machine-meta', bits.filter(Boolean).join(' · '));
  meta.title = machine.error || '';

  link.append(top, meta);
  return link;
}

function renderMachines(machines) {
  els.machineGrid.replaceChildren(...machines.map(machineCard));
}

els.pickerLogout.addEventListener('click', logout);

// ------------------------------------------------------------------- routing

async function boot() {
  applyTheme(currentTheme());

  if (route === 'login') {
    setView('login');
    els.passwordInput.focus();
    return;
  }

  let session = null;
  try {
    session = await fetch('/api/session').then((r) => r.json());
  } catch {}

  if (!session?.authenticated) return showLogin();

  if (route === 'picker') {
    setView('picker');
    await loadMachines();
    setInterval(loadMachines, 15000);
    return;
  }

  setView('chat');
  await initChat();
}

boot();

// --------------------------------------------------------------- chat 初始化

async function loadModels() {
  els.model.innerHTML = '';
  const addOption = (value, label) => {
    const option = el('option', null, label);
    option.value = value;
    els.model.append(option);
  };
  addOption('default', '默认');
  try {
    const data = await apiFetch(`${API}/models`).then((r) => r.json());
    for (const model of data.models || []) addOption(model.id, model.label || model.id);
  } catch {}
  const saved = state.savedModel || 'default';
  if (![...els.model.options].some((o) => o.value === saved)) addOption(saved, saved);
  els.model.value = saved;
}

async function loadMachine() {
  try {
    const data = await apiFetch('/api/machines').then((r) => r.json());
    const machine = (data.machines || []).find((m) => m.id === machineId) || null;
    state.machine = machine;
    if (!machine) {
      els.machineTag.textContent = machineId || '未知';
      els.offlineBanner.hidden = false;
      els.offlineBanner.textContent = `未知机器: ${machineId}`;
      setSendDisabled(true);
      return;
    }
    els.machineTag.textContent = machine.label;
    els.machineTag.title = machine.kind === 'ssh' ? `ssh ${machine.host}` : '本机';
    els.serverInfo.textContent = `${machine.label} · ${machine.online ? '在线' : '离线'}`;
    if (!machine.online) {
      els.offlineBanner.hidden = false;
      els.offlineBanner.textContent = `${machine.label} 当前离线${
        machine.error ? `：${machine.error}` : ''
      }`;
      setSendDisabled(true);
    }
    if (!els.cwd.value && machine.cwd) els.cwd.value = machine.cwd;
    state.defaultCwd = machine.cwd || '';
  } catch {
    els.serverInfo.textContent = '服务不可用';
  }
}

function setSendDisabled(disabled) {
  els.sendBtn.disabled = disabled;
  els.input.disabled = disabled;
}

async function initChat() {
  if (coarsePointer.matches) {
    els.input.placeholder = '给 agy 发消息…';
  }
  restoreOptions();
  await loadMachine();

  await loadModels();
  await loadConversations();

  const last = localStorage.getItem(LS.lastConv);
  const lastConv = last && state.conversations.find((c) => c.id === last);
  if (lastConv) {
    await openConversation(lastConv.id, lastConv.title);
  } else {
    showEmpty();
  }

  els.input.focus();
}

// ------------------------------------------------------------------ events

els.sendBtn.addEventListener('click', sendMessage);
els.stopBtn.addEventListener('click', stopTurn);
els.newChat.addEventListener('click', newChat);
els.convFilter.addEventListener('input', renderConversationList);

els.convIdChip.addEventListener('click', async () => {
  if (!state.conversationId) return;
  try {
    await navigator.clipboard.writeText(state.conversationId);
    els.convIdChip.textContent = '已复制';
    setTimeout(() => {
      els.convIdChip.textContent = state.conversationId.slice(0, 8);
    }, 1200);
  } catch {}
});


els.input.addEventListener('keydown', (event) => {
  // 触摸键盘上 Enter 只换行，发送交给按钮，避免误触发送
  if (coarsePointer.matches) return;
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendMessage();
  }
});

els.input.addEventListener('input', () => {
  els.input.style.height = 'auto';
  els.input.style.height = Math.min(els.input.scrollHeight, 220) + 'px';
});

for (const control of [els.model, els.effort, els.mode, els.skipPermissions]) {
  control.addEventListener('change', saveOptions);
}
els.cwd.addEventListener('input', () => {
  els.cwd.dataset.touched = '1';
  saveOptions();
});
