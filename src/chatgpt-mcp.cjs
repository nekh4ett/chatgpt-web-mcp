#!/usr/bin/env node
// MCP server (stdio) for ChatGPT Web: send text, images and files into a conversation, read it back,
// download the images and files ChatGPT produced, list conversations and models.
// No browser: talks to chatgpt.com/backend-api with your own ChatGPT access token
// (CHATGPT_ACCESS_TOKEN, or the one Codex CLI keeps in ~/.codex/auth.json).
//
// Register in any MCP client as a stdio server: command `node`, args [this file].
// `node chatgpt-mcp.cjs --check` prints whether the sign-in works, without a client.
//
// Protocol: answers both the 2026-07-28 revision (server/discover, per-request _meta) and the earlier
// initialize handshake. With a client that declares the Tasks extension, a chatgpt_send that runs longer
// than TASK_AFTER_MS returns a task handle; the client polls tasks/get and picks the answer up later.
// With the Skills extension the server also serves the SKILL.md that ships next to it.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const core = require('./chatgpt-core.cjs');

const VERSION = '1.2.1';
const LEGACY_PROTOCOL = '2025-06-18';
const LEGACY_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const MODERN_PROTOCOLS = ['2026-07-28'];
const SERVER_INFO = { name: 'chatgpt-web', version: VERSION };
const INSTRUCTIONS = 'ChatGPT Web without a browser: send a brief with optional images and files into a chatgpt.com conversation, read the answer back and download the images and files it produced. Auth is the user\'s own ChatGPT account, so be sparing: put everything into one message, never send test or repeat messages, never poll a conversation in a loop. The server paces requests and stops all of them for a while after ChatGPT answers 429; when it says so, do not retry or work around it.';
const META = { protocol: 'io.modelcontextprotocol/protocolVersion', capabilities: 'io.modelcontextprotocol/clientCapabilities', server: 'io.modelcontextprotocol/serverInfo' };
const TASKS = 'io.modelcontextprotocol/tasks';
const SKILLS = 'io.modelcontextprotocol/skills';
const TASK_AFTER_MS = Math.max(0, Number(process.env.CHATGPT_MCP_TASK_AFTER_SECONDS ?? 20)) * 1000;
const TASK_TTL_MS = 24 * 3600 * 1000;
const TASK_DIR = path.join(core.STATE_DIR, 'tasks');
const RECOVER_EVERY_MS = 20_000;

const TOOLS = [
  {
    name: 'chatgpt_send',
    description: 'Send a message (a brief, a question, a critique request) into a ChatGPT Web conversation and return the full answer. Attach local images or documents with "files". Images and files ChatGPT produces in the answer (generated images, files written in its code sandbox) are listed in the result and saved to "download_dir" when it is given. Without "conversation" it starts a new chat and returns its URL. The message really lands in the account history unless "temporary" is set.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Message to send. Markdown is fine; length is not limited by the tool.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of local files to attach: images (png, jpg, gif, webp) are shown to the model, other files (pdf, md, txt, csv, docx, ...) go as documents.' },
        download_dir: { type: 'string', description: 'Absolute directory. When set, images and files produced in the answer are saved there and their paths returned.' },
        conversation: { type: 'string', description: 'Conversation URL (https://chatgpt.com/c/<id>) or bare id. Omit to start a new chat.' },
        model: { type: 'string', description: 'Model slug from chatgpt_models, or "auto" (default).' },
        search: { type: 'boolean', description: 'Make ChatGPT search the web for this message. Sources come back as links in the answer.' },
        temporary: { type: 'boolean', description: 'Start a temporary chat: not saved to the history, cannot be continued or read later, text only.' },
        timeout_seconds: { type: 'number', description: 'Answer timeout in seconds, default 300, at most 1800.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'chatgpt_read',
    description: 'Read the tail of a ChatGPT Web conversation: roles, message ids, text and the ids of attached or generated images and files (fetch them with chatgpt_download). Use it to pull a design or an answer that was produced in the web UI.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation: { type: 'string', description: 'Conversation URL or bare id.' },
        limit: { type: 'number', description: 'How many trailing messages to return (default 6).' },
      },
      required: ['conversation'],
    },
  },
  {
    name: 'chatgpt_download',
    description: 'Save images and files of a ChatGPT Web conversation to local disk and return their paths: generated images, attachments and files ChatGPT wrote in its code sandbox (sandbox:/mnt/data/...). Without "file_id" it saves everything ChatGPT produced in the latest turn.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation: { type: 'string', description: 'Conversation URL or bare id.' },
        file_id: { type: 'string', description: 'One file id from chatgpt_send or chatgpt_read (file_... or sandbox:/mnt/data/...). Omit for all files of the latest turn.' },
        dir: { type: 'string', description: 'Absolute directory to save into. Default: a chatgpt-web-mcp folder in the system temp directory.' },
      },
      required: ['conversation'],
    },
  },
  {
    name: 'chatgpt_list',
    description: 'List the recent conversations of this ChatGPT account, or search them by text with "query". Returns ids, titles and update times.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to search for in conversation titles and messages. Omit for the most recent conversations.' },
        limit: { type: 'number', description: 'How many to return (default 20, at most 100).' },
      },
    },
  },
  {
    name: 'chatgpt_models',
    description: 'List the model slugs available to this ChatGPT account.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'chatgpt_check',
    description: 'Read-only readiness check: token, conversation, current node. Nothing is sent.',
    inputSchema: {
      type: 'object',
      properties: { conversation: { type: 'string', description: 'Conversation URL or bare id.' } },
      required: ['conversation'],
    },
  },
];

const describe = f => [f.kind, f.name || f.id, f.width ? `${f.width}x${f.height}` : null, f.path ? `saved to ${f.path}` : `id ${f.id}`, f.error ? `not saved: ${f.error}` : null].filter(Boolean).join(' · ');
const listing = files => files.map(f => `- ${describe(f)}`).join('\n');

async function save(conversationId, files, dir) {
  const saved = [];
  for (const file of files) {
    const got = await core.download({ conversationId, fileId: file.id, dir, name: file.name, messageId: file.message_id })
      .catch(error => ({ error: error.message.slice(0, 300) }));
    saved.push({ ...file, ...got });
  }
  return saved;
}

function sendArguments(args) {
  if (process.env.CHATGPT_MCP_NO_SERVER_PATHS === '1' && (args.files?.length || args.download_dir)) throw Error('Server file access is disabled.');
  const files = args.files ?? [];
  if (!Array.isArray(files) || files.some(f => typeof f !== 'string' || !f.trim())) throw Error('files must be a list of absolute paths.');
  files.forEach(f => core.absolute(f, 'the file to attach'));
  if (args.download_dir !== undefined) core.absolute(args.download_dir, 'download_dir');
  const text = typeof args.text === 'string' ? args.text : '';
  if (!text.trim() && !files.length) throw Error('text is required.');
  if (args.temporary && (args.conversation || files.length || args.download_dir)) throw Error('A temporary chat starts new and takes text only: drop conversation, files and download_dir, or drop temporary.');
  return { text, files, conversationId: args.conversation ? core.idOf(args.conversation) : null };
}

async function sendMessage(args, hooks = {}) {
  const { text, files, conversationId } = sendArguments(args);
  let parent = null;
  if (conversationId) {
    const conv = await core.conversation(conversationId);
    parent = conv.current_node;
    if (!parent) throw Error('Conversation has no current node.');
  }
  const result = await core.send({
    text,
    files,
    conversationId,
    parent,
    model: args.model || 'auto',
    search: args.search === true,
    temporary: args.temporary === true,
    timeoutMs: Math.min(1800, Math.max(30, Number(args.timeout_seconds) || 300)) * 1000,
    ...hooks,
  });
  return sendResult(result, args.download_dir);
}

async function sendResult(result, downloadDir) {
  const saved = downloadDir && result.conversationId ? await save(result.conversationId, result.files, downloadDir) : result.files;
  return {
    text: [result.text, listing(saved), result.note].filter(Boolean).join('\n\n') || '(no text in the answer)',
    structuredContent: {
      url: result.url,
      conversation_id: result.conversationId,
      model: result.model,
      ttft_ms: result.ttftMs,
      total_ms: result.totalMs,
      chars: result.text.length,
      attached: (result.attached || []).map(f => ({ id: f.id, name: f.name, kind: f.width ? 'image' : 'file' })),
      files: saved,
      ...(result.sources?.length ? { sources: result.sources } : {}),
      ...(result.note ? { note: result.note } : {}),
    },
  };
}

async function call(name, args = {}) {
  switch (name) {
    case 'chatgpt_send':
      return sendMessage(args);
    case 'chatgpt_read': {
      const id = core.idOf(args.conversation);
      const conv = await core.conversation(id);
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 6));
      const tail = core.chain(conv).slice(-limit);
      const rendered = tail.map(m => [`[${m.role}${m.model ? ' · ' + m.model : ''}] ${m.text.trim()}`, listing(m.files)].filter(Boolean).join('\n')).join('\n\n');
      return {
        text: `https://chatgpt.com/c/${id} — "${conv.title || 'untitled'}"\n\n${rendered}`,
        structuredContent: { conversation_id: id, title: conv.title, messages: tail },
      };
    }
    case 'chatgpt_download': {
      if (process.env.CHATGPT_MCP_NO_SERVER_PATHS === '1') throw Error('Server file access is disabled.');
      const id = core.idOf(args.conversation);
      const all = core.chain(await core.conversation(id));
      const fileId = args.file_id ? String(args.file_id).replace(/^(?!sandbox:)[a-z-]+:\/\//, '') : null;
      const known = all.flatMap(m => m.files).filter(f => f.id === fileId).at(-1);
      if (fileId?.startsWith('sandbox:') && !known) throw Error(`${fileId} is not linked from any message of this conversation (chatgpt_read lists the files).`);
      const wanted = fileId ? [known || { id: fileId, kind: 'file', name: null }] : core.turnOf(all).flatMap(m => m.files);
      if (!wanted.length) throw Error('The latest turn of this conversation has no images or files. Pass file_id for an older one (chatgpt_read lists them).');
      const saved = await save(id, wanted, args.dir || path.join(os.tmpdir(), 'chatgpt-web-mcp', id));
      if (saved.every(f => f.error)) throw Error(listing(saved));
      return { text: listing(saved), structuredContent: { conversation_id: id, files: saved } };
    }
    case 'chatgpt_list': {
      const list = await core.conversations({ query: typeof args.query === 'string' ? args.query.trim() : '', limit: Math.max(1, Math.min(100, Number(args.limit) || 20)) });
      return {
        text: list.map(c => `${c.id} · ${c.title || 'untitled'}${c.updated ? ' · ' + (typeof c.updated === 'number' ? new Date(c.updated * 1000).toISOString().slice(0, 16) + 'Z' : c.updated) : ''}${c.snippet ? '\n  ' + c.snippet.replace(/\s+/g, ' ').slice(0, 160) : ''}`).join('\n') || 'No conversations found.',
        structuredContent: { conversations: list },
      };
    }
    case 'chatgpt_models': {
      const list = await core.models();
      return {
        text: list.map(m => `${m.slug}${m.title ? ' — ' + m.title : ''}`).join('\n'),
        structuredContent: { models: list },
      };
    }
    case 'chatgpt_check': {
      const id = core.idOf(args.conversation);
      const conv = await core.conversation(id);
      const last = core.chain(conv).at(-1);
      return {
        text: `Ready · https://chatgpt.com/c/${id} · "${conv.title || 'untitled'}" · last=${last?.role} ${last?.id}`,
        structuredContent: { conversation_id: id, title: conv.title, last_role: last?.role, last_id: last?.id },
      };
    }
    default:
      throw new RpcError(-32602, `Unknown tool: ${name}`);
  }
}

const toolResult = out => ({ content: [{ type: 'text', text: out.text }], ...(out.structuredContent ? { structuredContent: out.structuredContent } : {}) });
const toolError = error => ({ content: [{ type: 'text', text: error.message }], isError: true });

// --- Tasks (io.modelcontextprotocol/tasks) -------------------------------------
// A task outlives the connection: its state is a file, so a new server process can answer tasks/get
// for a send that an earlier process started, by reading the conversation ChatGPT kept.
const running = new Map();

const taskFile = id => path.join(TASK_DIR, `${id}.json`);
const now = () => new Date().toISOString();

function store(task) {
  task.lastUpdatedAt = now();
  try {
    fs.mkdirSync(TASK_DIR, { recursive: true, mode: 0o700 });
    const owner = fs.lstatSync(TASK_DIR);
    if (!owner.isDirectory() || (process.getuid && (owner.uid !== process.getuid() || (owner.mode & 0o077)))) return false;
    const temporary = `${taskFile(task.taskId)}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(task), { mode: 0o600 });
    fs.renameSync(temporary, taskFile(task.taskId));
    return true;
  } catch {
    return false;
  }
}

function load(id) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(id))) return null;
  try {
    const owner = fs.lstatSync(TASK_DIR);
    if (process.getuid && (owner.uid !== process.getuid() || (owner.mode & 0o077))) return null;
    const task = JSON.parse(fs.readFileSync(taskFile(id), 'utf8'));
    if (Date.now() - Date.parse(task.createdAt) > TASK_TTL_MS) { fs.rmSync(taskFile(id), { force: true }); return null; }
    const sound = task.taskId === id && (task.conversationId === null || /^[a-f0-9-]{36}$/i.test(task.conversationId))
      && (task.downloadDir === null || (typeof task.downloadDir === 'string' && path.isAbsolute(task.downloadDir)));
    return sound ? task : null;
  } catch {
    return null;
  }
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const digest = text => crypto.createHash('sha256').update(text).digest('hex');

function startTask(args, job, state) {
  const task = {
    taskId: crypto.randomUUID(), status: 'working', statusMessage: 'Waiting for ChatGPT.', createdAt: now(), lastUpdatedAt: now(),
    ttlMs: TASK_TTL_MS, pollIntervalMs: 5000, pid: process.pid, conversationId: state.conversationId,
    downloadDir: args.download_dir ? core.absolute(args.download_dir, 'download_dir') : null,
    messageId: state.messageId, sent: digest(typeof args.text === 'string' ? args.text : ''), recoverable: args.temporary !== true,
  };
  if (!store(task)) return null;
  running.set(task.taskId, { task, abort: state.abort });
  let written = Date.now();
  state.onProgress = message => {
    if (task.status !== 'working') return;
    const conversationId = task.recoverable ? state.conversationId : null;
    const moved = conversationId !== task.conversationId || state.messageId !== task.messageId;
    Object.assign(task, { statusMessage: message, conversationId, messageId: state.messageId });
    if (moved || Date.now() - written >= 2000) { written = Date.now(); store(task); }
  };
  const settle = result => {
    if (load(task.taskId)?.status === 'cancelled') task.status = 'cancelled';
    if (task.status === 'working') Object.assign(task, { status: 'completed', statusMessage: result.isError ? 'The send failed.' : 'ChatGPT answered.', result: { resultType: 'complete', ...result } });
    store(task);

  };
  job.then(out => settle(toolResult(out)), error => settle(toolError(error)));
  return task;
}

// The process that started this send is gone: the conversation tells whether ChatGPT finished the turn.
async function recover(task) {
  const lost = message => Object.assign(task, { status: 'failed', statusMessage: message, error: { code: -32603, message } });
  if (!task.recoverable) return lost('The server stopped during a temporary chat: its answer cannot be read back. Send it again.');
  if (!task.conversationId) return lost('The server stopped before ChatGPT accepted the message. Nothing was sent: send it again.');
  let conv;
  try {
    conv = await core.conversation(task.conversationId);
  } catch (error) {
    if (/-> 40[34] /.test(error.message)) return lost(`The conversation of this task cannot be read: ${error.message.slice(0, 120)}`);
    throw error;
  }
  const all = core.chain(conv);
  const born = Date.parse(task.createdAt);
  const byId = task.messageId ? all.findIndex(m => m.id === task.messageId) : -1;
  const from = byId >= 0 ? byId : all.findLastIndex(m => m.role === 'user' && digest(m.text) === task.sent && m.time * 1000 >= born - 120_000);
  const age = Date.now() - born;
  const young = age < 30 * 60 * 1000;
  if (from < 0) return young ? Object.assign(task, { statusMessage: 'Waiting for ChatGPT to accept the message.' }) : lost(`The message never appeared in https://chatgpt.com/c/${task.conversationId}. Send it again.`);
  const next = all.findIndex((m, at) => at > from && m.role === 'user');
  const turn = all.slice(from + 1, next < 0 ? undefined : next);
  const answer = turn.filter(m => m.role === 'assistant' && m.text).at(-1);
  const files = turn.flatMap(m => m.files);
  if (!answer && !files.length) return next < 0 && (young || core.pending(conv)) ? Object.assign(task, { statusMessage: 'ChatGPT is still working on this turn.' }) : lost(`No answer arrived in https://chatgpt.com/c/${task.conversationId}. Read the conversation before sending again.`);
  if (next < 0 && core.pending(conv) && age < 2 * 3_600_000) return Object.assign(task, { statusMessage: 'ChatGPT is still working on this turn.' });
  const out = await sendResult({
    text: answer?.text || '', files, attached: [], sources: answer?.sources || [], note: 'Recovered from the conversation after the server restarted.',
    conversationId: task.conversationId, url: `https://chatgpt.com/c/${task.conversationId}`, model: answer?.model ?? null, ttftMs: null, totalMs: null,
  }, task.downloadDir);
  return Object.assign(task, { status: 'completed', statusMessage: 'ChatGPT answered.', result: { resultType: 'complete', ...toolResult(out) } });
}

async function getTask(id) {
  const live = running.get(id)?.task;
  if (live) return live;
  const task = load(id);
  if (!task) throw new RpcError(-32602, `Unknown task: ${id}`);
  if (task.status === 'working' && !alive(task.pid) && Date.now() - (task.checkedAt || 0) >= RECOVER_EVERY_MS) {
    task.checkedAt = Date.now();
    await recover(task).catch(error => { task.statusMessage = `Could not read the conversation yet: ${error.message.slice(0, 160)}`; });
    store(task);
  }
  return task;
}

const taskView = ({ pid, conversationId, downloadDir, checkedAt, sent, messageId, recoverable, ...task }) => task;

// --- JSON-RPC ---------------------------------------------------------------------
class RpcError extends Error {
  constructor(code, message, data) { super(message); this.code = code; this.data = data; }
}

const write = message => process.stdout.write(JSON.stringify(message) + '\n');
const metaOf = params => (params && typeof params._meta === 'object' && params._meta) || {};
const extensionsOf = params => metaOf(params)[META.capabilities]?.extensions || {};
const cached = { ttlMs: 3600_000, cacheScope: 'public' };

// --- Skills (io.modelcontextprotocol/skills): the SKILL.md files shipped next to the server ----------------
function skills() {
  const roots = [path.join(__dirname, '..'), ...(() => { try { return fs.readdirSync(path.join(__dirname, '..', 'skills')).map(d => path.join(__dirname, '..', 'skills', d)); } catch { return []; } })()];
  const found = [];
  for (const root of roots) {
    let bytes;
    try { bytes = fs.readFileSync(path.join(root, 'SKILL.md')); } catch { continue; }
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(bytes.toString('utf8'))?.[1];
    if (!front) continue;
    const frontmatter = Object.fromEntries(front.split(/\r?\n/).map(line => /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)).filter(Boolean).map(([, key, value]) => [key, value.replace(/^(["'])(.*)\1$/, '$2')]));
    if (!frontmatter.name || !frontmatter.description || path.basename(root) !== frontmatter.name) continue;
    const uri = `skill://${frontmatter.name}/SKILL.md`;
    found.push({ uri, frontmatter, bytes, resources: [{ uri, digest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`, size: bytes.length }] });
  }
  return found;
}
const skillEntry = ({ bytes, ...entry }) => entry;

async function dispatch(method, params, modern) {
  switch (method) {
    case 'initialize':
      return { protocolVersion: LEGACY_PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : LEGACY_PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS };
    case 'server/discover':
      return {
        supportedVersions: MODERN_PROTOCOLS,
        capabilities: { tools: {}, ...(skills().length ? { resources: {} } : {}), extensions: { [TASKS]: {}, ...(skills().length ? { [SKILLS]: {} } : {}) } },
        instructions: INSTRUCTIONS,
        ...cached,
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS, ...(modern ? cached : {}) };
    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments || {};
      if (!TOOLS.some(tool => tool.name === name)) throw new RpcError(-32602, `Unknown tool: ${name}`);
      if (name !== 'chatgpt_send' || !modern || !(TASKS in extensionsOf(params))) return call(name, args).then(toolResult, toolError);
      // A send that outlasts TASK_AFTER_MS is handed back as a task; a quick one answers inline.
      const controller = new AbortController();
      const state = { conversationId: null, messageId: null, abort: () => controller.abort(), onProgress: null };
      try { state.conversationId = sendArguments(args).conversationId; } catch (error) { return toolError(error); }
      const job = sendMessage(args, {
        signal: controller.signal,
        onMessage: id => { state.messageId = id; state.onProgress?.('Sending the message to ChatGPT.'); },
        onConversation: id => { state.conversationId = id; state.onProgress?.('ChatGPT accepted the message.'); },
        onSnapshot: text => state.onProgress?.(`ChatGPT is answering: ${text.length} characters so far.`),
      });
      const settled = job.then(toolResult, toolError);
      const quick = await Promise.race([settled, new Promise(resolve => setTimeout(resolve, TASK_AFTER_MS, null))]);
      if (quick) return quick;
      const task = startTask(args, job, state);
      return task ? { resultType: 'task', ...taskView(task) } : settled;
    }
    case 'tasks/get':
      return taskView(await getTask(params?.taskId));
    case 'tasks/cancel': {
      const task = await getTask(params?.taskId);
      if (task.status === 'working') {
        running.get(task.taskId)?.abort();
        Object.assign(task, { status: 'cancelled', statusMessage: 'Cancelled. If ChatGPT had already accepted the message, its answer still lands in the conversation.' });
        store(task);
      }
      return {};
    }
    case 'tasks/update':
      await getTask(params?.taskId);
      return {};
    case 'skills/list':
      return { skills: skills().map(skillEntry), ...cached };
    case 'skills/get': {
      const skill = skills().find(s => s.uri === params?.uri);
      if (!skill) throw new RpcError(-32602, `Unknown skill: ${params?.uri}`);
      return { skill: skillEntry(skill), ...cached };
    }
    case 'resources/list':
      return { resources: skills().map(s => ({ uri: s.uri, name: s.frontmatter.name, description: s.frontmatter.description, mimeType: 'text/markdown' })), ...(modern ? cached : {}) };
    case 'resources/read': {
      const skill = skills().find(s => s.uri === params?.uri);
      if (!skill) throw new RpcError(-32602, `Unknown resource: ${params?.uri}`);
      return { contents: [{ uri: skill.uri, mimeType: 'text/markdown', text: skill.bytes.toString('utf8') }], ...(modern ? cached : {}) };
    }
    case 'prompts/list':
      return { prompts: [] };
    default:
      throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

async function handle(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
  const { id, method, params } = message;
  if (id === undefined) return;
  if (typeof method !== 'string') return write({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid request' } });
  const requested = metaOf(params)[META.protocol];
  const modern = requested !== undefined || method === 'server/discover';
  try {
    if (requested !== undefined && !MODERN_PROTOCOLS.includes(requested)) throw new RpcError(-32022, 'Unsupported protocol version', { supported: MODERN_PROTOCOLS, requested });
    if (method.startsWith('tasks/') && !(TASKS in extensionsOf(params))) throw new RpcError(-32021, 'Missing required client capability', { requiredCapabilities: { extensions: { [TASKS]: {} } } });
    const result = await dispatch(method, params, modern);
    write({ jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...result, _meta: { [META.server]: SERVER_INFO } } : result });
  } catch (error) {
    write({ jsonrpc: '2.0', id, error: { code: error instanceof RpcError ? error.code : -32603, message: error.message, ...(error.data ? { data: error.data } : {}) } });
  }
}

function serve() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }

    handle(message).catch(error => write({ jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32603, message: String(error?.message || error) } }));
  });
}

if (process.argv.includes('--check')) {
  core.models().then(
    list => console.log(`Ready · ${list.length} models · ${list.slice(0, 3).map(m => m.slug).join(', ')}`),
    error => { console.error(`Not ready · ${error.message}`); process.exitCode = 1; },
  );
} else {
  serve();
}
