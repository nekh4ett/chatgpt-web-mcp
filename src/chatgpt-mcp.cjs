#!/usr/bin/env node
// MCP server (stdio) for ChatGPT Web: send text, images and files into a conversation, read it back,
// download the images and files ChatGPT produced, list models.
// No browser: talks to chatgpt.com/backend-api with your own ChatGPT access token
// (CHATGPT_ACCESS_TOKEN, or the one Codex CLI keeps in ~/.codex/auth.json).
//
// Register in any MCP client as a stdio server: command `node`, args [this file].
// `node chatgpt-mcp.cjs --check` prints whether the sign-in works, without a client.

const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const core = require('./chatgpt-core.cjs');

const VERSION = '1.1.0';
const PROTOCOL = '2025-06-18';

const TOOLS = [
  {
    name: 'chatgpt_send',
    description: 'Send a message (a brief, a question, a critique request) into a ChatGPT Web conversation and return the full answer. Attach local images or documents with "files". Images and files ChatGPT produces in the answer are listed in the result and saved to "download_dir" when it is given. Without "conversation" it starts a new chat and returns its URL. The message really lands in the account history.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Message to send. Markdown is fine; length is not limited by the tool.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of local files to attach: images (png, jpg, gif, webp) are shown to the model, other files (pdf, md, txt, csv, docx, ...) go as documents.' },
        download_dir: { type: 'string', description: 'Absolute directory. When set, images and files produced in the answer are saved there and their paths returned.' },
        conversation: { type: 'string', description: 'Conversation URL (https://chatgpt.com/c/<id>) or bare id. Omit to start a new chat.' },
        model: { type: 'string', description: 'Model slug from chatgpt_models, or "auto" (default).' },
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
    description: 'Save images and files of a ChatGPT Web conversation to local disk and return their paths. Without "file_id" it saves everything ChatGPT produced in the latest turn.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation: { type: 'string', description: 'Conversation URL or bare id.' },
        file_id: { type: 'string', description: 'One file id from chatgpt_send or chatgpt_read. Omit for all files of the latest turn.' },
        dir: { type: 'string', description: 'Absolute directory to save into. Default: a chatgpt-web-mcp folder in the system temp directory.' },
      },
      required: ['conversation'],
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
    saved.push({ ...file, ...(await core.download({ conversationId, fileId: file.id, dir, name: file.name }).catch(error => ({ error: error.message.slice(0, 300) }))) });
  }
  return saved;
}

async function call(name, args = {}) {
  switch (name) {
    case 'chatgpt_send': {
      const files = args.files ?? [];
      if (!Array.isArray(files) || files.some(f => typeof f !== 'string' || !f.trim())) throw Error('files must be a list of absolute paths.');
      files.forEach(f => core.absolute(f, 'the file to attach'));
      if (args.download_dir !== undefined) core.absolute(args.download_dir, 'download_dir');
      const text = typeof args.text === 'string' ? args.text : '';
      if (!text.trim() && !files.length) throw Error('text is required.');
      const conversationId = args.conversation ? core.idOf(args.conversation) : null;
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
        timeoutMs: Math.min(1800, Math.max(30, Number(args.timeout_seconds) || 300)) * 1000,
      });
      const saved = args.download_dir ? await save(result.conversationId, result.files, args.download_dir) : result.files;
      return {
        text: [result.text, listing(saved), result.note].filter(Boolean).join('\n\n') || '(no text in the answer)',
        structuredContent: {
          url: result.url,
          conversation_id: result.conversationId,
          model: result.model,
          ttft_ms: result.ttftMs,
          total_ms: result.totalMs,
          chars: result.text.length,
          attached: result.attached.map(f => ({ id: f.id, name: f.name, kind: f.width ? 'image' : 'file' })),
          files: saved,
          ...(result.note ? { note: result.note } : {}),
        },
      };
    }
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
      const id = core.idOf(args.conversation);
      const all = core.chain(await core.conversation(id));
      const fileId = args.file_id ? String(args.file_id).replace(/^[a-z-]+:\/\//, '') : null;
      const wanted = fileId
        ? [all.flatMap(m => m.files).find(f => f.id === fileId) || { id: fileId, kind: 'file', name: null }]
        : core.turnOf(all).flatMap(m => m.files);
      if (!wanted.length) throw Error('The latest turn of this conversation has no images or files. Pass file_id for an older one (chatgpt_read lists them).');
      const saved = await save(id, wanted, args.dir || path.join(os.tmpdir(), 'chatgpt-web-mcp', id));
      if (saved.every(f => f.error)) throw Error(listing(saved));
      return { text: listing(saved), structuredContent: { conversation_id: id, files: saved } };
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
      throw Error(`Unknown tool: ${name}`);
  }
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
function fail(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params?.protocolVersion || PROTOCOL,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'chatgpt-web', version: VERSION },
      instructions: 'ChatGPT Web without a browser: send a brief with optional images and files into a chatgpt.com conversation, read the answer back and download the images and files it produced. Auth is your own ChatGPT access token.',
    });
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const name = params?.name;
    try {
      const out = await call(name, params?.arguments || {});
      const content = [{ type: 'text', text: out.text }];
      const result = { content };
      if (out.structuredContent) result.structuredContent = out.structuredContent;
      return reply(id, result);
    } catch (error) {
      return reply(id, { content: [{ type: 'text', text: error.message }], isError: true });
    }
  }
  if (method === 'resources/list') return reply(id, { resources: [] });
  if (method === 'prompts/list') return reply(id, { prompts: [] });
  if (id !== undefined) fail(id, -32601, `Method not found: ${method}`);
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
      return fail(null, -32700, 'Parse error');
    }
    Promise.resolve(handle(message)).catch(error => {
      if (message?.id !== undefined) fail(message.id, -32603, error.message);
    });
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
