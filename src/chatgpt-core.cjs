// ChatGPT Web over plain HTTP: no Chrome, no extension, no Desktop.
// Auth = your own ChatGPT access token: CHATGPT_ACCESS_TOKEN, or the one Codex CLI keeps fresh in ~/.codex/auth.json.
// Protocol: sentinel chat-requirements (sha3-512 proof of work) -> /backend-api/conversation (SSE).

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const BASE = 'https://chatgpt.com';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36';
const DEVICE = crypto.randomUUID();
const REQUEST_TIMEOUT_MS = 60_000;
const NAVIGATOR = [
  'registerProtocolHandler\u2212function registerProtocolHandler() { [native code] }',
  'storage\u2212[object StorageManager]',
  'locks\u2212[object LockManager]',
  'appCodeName\u2212Mozilla',
  'permissions\u2212[object Permissions]',
  'webdriver\u2212false',
  'vendor\u2212Google Inc.',
  'cookieEnabled\u2212true',
];
const WINDOW = ['0', 'window', 'self', 'document', 'name', 'location', 'customElements', 'history',
  'navigation', 'origin', 'external', 'screen', 'innerWidth', 'innerHeight'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = n => String(n).padStart(2, '0');

async function token() {
  if (process.env.CHATGPT_ACCESS_TOKEN) return process.env.CHATGPT_ACCESS_TOKEN.trim();
  const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
  const hint = 'run `codex login` and choose "Sign in with ChatGPT", or set CHATGPT_ACCESS_TOKEN';
  const auth = await fs.readFile(file, 'utf8').then(JSON.parse).catch(() => {
    throw Error(`No ChatGPT sign-in found at ${file}: ${hint}.`);
  });
  const t = auth?.tokens?.access_token;
  if (!t) throw Error(`${file} holds no ChatGPT access token (an API-key login has none): ${hint}.`);
  return t;
}

function headers(extra) {
  return {
    'User-Agent': UA,
    'oai-device-id': DEVICE,
    'oai-language': 'en-US',
    'Accept-Language': 'en-US,en;q=0.9',
    Origin: BASE,
    Referer: BASE + '/',
    'Content-Type': 'application/json',
    ...extra,
  };
}

async function api(pathname, init = {}) {
  const res = await fetch(BASE + pathname, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ...init,
    headers: headers({ Authorization: 'Bearer ' + await token(), ...(init.headers || {}) }),
  }).catch(error => {
    throw Error(`${init.method || 'GET'} ${pathname} failed: ${error.cause?.message || error.message}`);
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 400);
    const hint = res.status === 401
      ? ' — access token expired or revoked: run `codex login` again (or refresh CHATGPT_ACCESS_TOKEN)'
      : res.status === 403 ? ' — blocked: check the account, or the sentinel headers changed' : '';
    throw Error(`${init.method || 'GET'} ${pathname} -> ${res.status}${hint} ${body}`);
  }
  return res;
}

// --- Sentinel proof of work -------------------------------------------------
async function buildId() {
  try {
    const html = await (await fetch(BASE + '/', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) })).text();
    return /<html[^>]*data-build="([^"]*)"/.exec(html)?.[1] ?? null;
  } catch {
    return null;
  }
}

function powConfig(dpl) {
  const d = new Date(Date.now() - 5 * 3600e3);
  const stamp = `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCDate())} ${d.getUTCFullYear()} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} GMT-0500 (Eastern Standard Time)`;
  return [
    [3000, 4000, 3120, 4160][Math.floor(Math.random() * 4)],
    stamp,
    4294705152,
    0,
    UA,
    '',
    dpl,
    'en-US',
    'en-US,es-US,en,es',
    0,
    NAVIGATOR[Math.floor(Math.random() * NAVIGATOR.length)],
    'location',
    WINDOW[Math.floor(Math.random() * WINDOW.length)],
    performance.now(),
    crypto.randomUUID(),
    '',
    [8, 16, 24, 32][Math.floor(Math.random() * 4)],
    Date.now() - performance.now(),
  ];
}

function solve(seed, difficulty, config) {
  const head = Buffer.from(JSON.stringify(config.slice(0, 3)).slice(0, -1) + ',');
  const mid = Buffer.from(',' + JSON.stringify(config.slice(4, 9)).slice(1, -1) + ',');
  const tail = Buffer.from(',' + JSON.stringify(config.slice(10)).slice(1));
  const want = Buffer.from(difficulty, 'hex');
  const s = Buffer.from(String(seed));
  for (let i = 0; i < 2_000_000; i++) {
    const body = Buffer.concat([head, Buffer.from(String(i)), mid, Buffer.from(String(i >> 1)), tail]);
    const b64 = Buffer.from(body).toString('base64');
    const hash = crypto.createHash('sha3-512').update(Buffer.concat([s, Buffer.from(b64)])).digest();
    if (hash.subarray(0, want.length).compare(want) <= 0) return b64;
  }
  throw Error('proof-of-work did not converge');
}

async function sentinel() {
  const config = powConfig(await buildId());
  const first = solve(String(Math.random()), '0fffff', config);
  const res = await api('/backend-api/sentinel/chat-requirements', {
    method: 'POST',
    body: JSON.stringify({ p: 'gAAAAAC' + first }),
  });
  const requirements = await res.json();
  const out = { 'openai-sentinel-chat-requirements-token': requirements.token };
  const pow = requirements.proofofwork || {};
  if (pow.required) out['openai-sentinel-proof-token'] = 'gAAAAAB' + solve(pow.seed, pow.difficulty, config);
  return out;
}

// --- Conversation -----------------------------------------------------------
const idOf = input => {
  if (/^[a-f0-9-]{36}$/i.test(input || '')) return input;
  const m = /^https:\/\/(?:chatgpt\.com|chat\.openai\.com)\/(?:\S*\/)?c\/([a-f0-9-]{36})/i.exec(input || '');
  if (!m) throw Error('Provide a ChatGPT Web conversation URL (https://chatgpt.com/c/<id>) or its id.');
  return m[1];
};

async function conversation(id) {
  const res = await api(`/backend-api/conversation/${id}`, { headers: { Accept: '*/*' } });
  return res.json();
}

function chain(conv) {
  const out = [];
  let node = conv?.current_node;
  const mapping = conv?.mapping || {};
  const seen = new Set();
  while (node && mapping[node] && !seen.has(node)) {
    seen.add(node);
    const message = mapping[node].message;
    if (message) {
      const parts = message.content?.parts;
      const text = Array.isArray(parts) ? parts.filter(p => typeof p === 'string').join('') : '';
      out.push({ id: message.id, role: message.author?.role ?? null, text, model: message.metadata?.model_slug ?? null, time: message.create_time ?? null });
    }
    node = mapping[node].parent;
  }
  return out.reverse();
}

async function models() {
  const res = await api('/backend-api/models', { headers: { Accept: '*/*' } });
  const data = await res.json();
  return (data.models || []).map(m => ({ slug: m.slug, title: m.title, max_tokens: m.max_tokens }));
}

async function send({ text, conversationId = null, parent = null, model = 'auto', timeoutMs = 300000, onSnapshot = null }) {
  const body = {
    action: 'next',
    messages: [{ id: crypto.randomUUID(), author: { role: 'user' }, content: { content_type: 'text', parts: [text] } }],
    parent_message_id: parent || crypto.randomUUID(),
    model,
    timezone_offset_min: -new Date().getTimezoneOffset(),
    history_and_training_disabled: false,
    conversation_mode: { kind: 'primary_assistant' },
    enable_message_followups: true,
    system_hints: [],
    supports_modapi: true,
    force_paragen: false,
    force_paragen_model_slug: '',
    force_rate_limit: false,
    reset_rate_limits: false,
  };
  if (conversationId) body.conversation_id = conversationId;

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let text_ = '';
  let ttft = null;
  let modelSlug = null;
  let convId = conversationId;
  try {
    const res = await api('/backend-api/conversation', {
      method: 'POST',
      headers: { ...(await sentinel()), Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, cut).trim();
        buffer = buffer.slice(cut + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { buffer = ''; break; }
        let event;
        try { event = JSON.parse(data); } catch { continue; }
        convId = event.conversation_id || convId;
        const message = event.message;
        const parts = message?.content?.parts;
        const piece = Array.isArray(parts) ? parts.filter(p => typeof p === 'string').join('') : '';
        if (piece) {
          if (ttft === null) ttft = Date.now() - started;
          text_ = piece;
          modelSlug = message?.metadata?.model_slug || modelSlug;
          if (onSnapshot) { try { onSnapshot(piece); } catch { /* listener must not break the stream */ } }
        }
      }
    }
  } finally {
    clearTimeout(timer);
  }

  // The stream's last event is authoritative; a conversation read is cheap insurance.
  if (convId) {
    try {
      const conv = await conversation(convId);
      const last = chain(conv).at(-1);
      if (last?.role === 'assistant' && last.text.length >= text_.length) {
        text_ = last.text;
        modelSlug = last.model || modelSlug;
      }
    } catch { /* keep the streamed text */ }
  }
  return { text: text_, conversationId: convId, url: convId ? `https://chatgpt.com/c/${convId}` : null, model: modelSlug, ttftMs: ttft, totalMs: Date.now() - started };
}

module.exports = { token, api, sentinel, conversation, chain, models, send, idOf };
