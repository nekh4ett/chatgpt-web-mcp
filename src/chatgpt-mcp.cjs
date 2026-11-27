#!/usr/bin/env node
// MCP server (stdio) for ChatGPT Web: send into a conversation, read it back, list models.
// No browser: talks to chatgpt.com/backend-api with your own ChatGPT access token
// (CHATGPT_ACCESS_TOKEN, or the one Codex CLI keeps in ~/.codex/auth.json).
//
// Register in any MCP client as a stdio server: command `node`, args [this file].
// `node chatgpt-mcp.cjs --check` prints whether the sign-in works, without a client.

const readline = require('node:readline');
const core = require('./chatgpt-core.cjs');

const VERSION = '1.0.0';
const PROTOCOL = '2025-06-18';

const TOOLS = [
  {
    name: 'chatgpt_send',
    description: 'Send a message (a brief, a question, a critique request) into a ChatGPT Web conversation and return the full answer. Without "conversation" it starts a new chat and returns its URL. The message really lands in the account history.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Message to send. Markdown is fine; length is not limited by the tool.' },
        conversation: { type: 'string', description: 'Conversation URL (https://chatgpt.com/c/<id>) or bare id. Omit to start a new chat.' },
        model: { type: 'string', description: 'Model slug from chatgpt_models, or "auto" (default).' },
        timeout_seconds: { type: 'number', description: 'Answer timeout in seconds, default 300, at most 1800.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'chatgpt_read',
    description: 'Read the tail of a ChatGPT Web conversation: roles, message ids and text. Use it to pull a design or an answer that was produced in the web UI.',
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

async function call(name, args = {}) {
  switch (name) {
    case 'chatgpt_send': {
      if (typeof args.text !== 'string' || !args.text.trim()) throw Error('text is required.');
      const conversationId = args.conversation ? core.idOf(args.conversation) : null;
      let parent = null;
      if (conversationId) {
        const conv = await core.conversation(conversationId);
        parent = conv.current_node;
        if (!parent) throw Error('Conversation has no current node.');
      }
      const result = await core.send({
        text: args.text,
        conversationId,
        parent,
        model: args.model || 'auto',
        timeoutMs: Math.min(1800, Math.max(30, Number(args.timeout_seconds) || 300)) * 1000,
      });
      return {
        text: result.text,
        structuredContent: {
          url: result.url,
          conversation_id: result.conversationId,
          model: result.model,
          ttft_ms: result.ttftMs,
          total_ms: result.totalMs,
          chars: result.text.length,
        },
      };
    }
    case 'chatgpt_read': {
      const id = core.idOf(args.conversation);
      const conv = await core.conversation(id);
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 6));
      const tail = core.chain(conv).slice(-limit);
      const rendered = tail.map(m => `[${m.role}${m.model ? ' · ' + m.model : ''}] ${m.text.trim()}`).join('\n\n');
      return {
        text: `https://chatgpt.com/c/${id} — "${conv.title || 'untitled'}"\n\n${rendered}`,
        structuredContent: { conversation_id: id, title: conv.title, messages: tail },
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
      instructions: 'ChatGPT Web without a browser: send a brief into a chatgpt.com conversation and read the answer back. Auth is your own ChatGPT access token.',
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
