// ChatGPT Web over plain HTTP: no Chrome, no extension, no Desktop.
// Auth = your own ChatGPT access token: CHATGPT_ACCESS_TOKEN, or the one Codex CLI keeps fresh in ~/.codex/auth.json.
// Protocol: sentinel chat-requirements (sha3-512 proof of work) -> /backend-api/conversation (SSE).
// Files: /backend-api/files (create, PUT to the returned URL, mark uploaded) and /backend-api/files/download/<id>.

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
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

const home = () => { try { return os.homedir() || os.tmpdir(); } catch { return os.tmpdir(); } };
const STATE_DIR = process.env.CHATGPT_MCP_STATE_DIR
  || path.join(process.env.XDG_STATE_HOME || path.join(home(), '.local', 'state'), 'chatgpt-web-mcp');
const setting = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 && process.env[name] !== undefined && process.env[name] !== '' ? value : fallback;
};
const LIMITS = {
  readGapMs: setting('CHATGPT_MCP_READ_GAP_SECONDS', 1) * 1000,
  readsPerMinute: setting('CHATGPT_MCP_READS_PER_MINUTE', 20),
  sendGapMs: setting('CHATGPT_MCP_SEND_GAP_SECONDS', 5) * 1000,
  sendsPerHour: setting('CHATGPT_MCP_SENDS_PER_HOUR', 40),
  sendsPerDay: setting('CHATGPT_MCP_SENDS_PER_DAY', 300),
  maxWaitMs: 20_000,
  cooldownMs: 120_000,
  cooldownMaxMs: 30 * 60_000,
  blockedMs: 30 * 60_000,
  blockedMaxMs: 4 * 3_600_000,
};
const paceFile = () => path.join(STATE_DIR, 'pace.json');
const clock = ms => new Date(ms).toISOString().slice(11, 19) + ' UTC';

let paceMemory = null;
function paceState() {
  let state = paceMemory;
  if (!state) { try { state = JSON.parse(fsSync.readFileSync(paceFile(), 'utf8')); } catch { /* none yet */ } }
  if (!state || typeof state !== 'object' || Array.isArray(state)) state = {};
  const times = list => (Array.isArray(list) ? list.filter(Number.isFinite) : []);
  const number = value => (Number.isFinite(value) ? value : 0);
  return { reads: times(state.reads), sends: times(state.sends), cooldownUntil: number(state.cooldownUntil), strikes: number(state.strikes), lastStrike: number(state.lastStrike), blocked: state.blocked === true };
}

function savePace(state) {
  paceMemory = null;
  try {
    fsSync.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const temporary = `${paceFile()}.${process.pid}.tmp`;
    fsSync.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
    fsSync.renameSync(temporary, paceFile());
  } catch {
    paceMemory = state; // a read-only folder: the limits then hold inside this process
  }
}

class LimitError extends Error {}

// The switch for the whole machine: while STATE_DIR/hold exists, no request leaves. Its text is the reason.
const holdFile = () => process.env.CHATGPT_MCP_HOLD_FILE || path.join(STATE_DIR, 'hold');
function held() {
  try {
    return fsSync.readFileSync(holdFile(), 'utf8').trim().replace(/\s+/g, ' ').slice(0, 300);
  } catch (error) {
    // Only a missing file means "not on hold": one that exists but cannot be read still holds.
    return error.code === 'ENOENT' ? null : `the hold file cannot be read (${error.code || error.message})`;
  }
}

// Throws when a request of this kind is not allowed now: a pause after 429, or a used-up budget of sends.
// It spends nothing, so a send is checked before its files are uploaded.
function guard(kind, state = paceState(), now = Date.now()) {
  const reason = held();
  if (reason !== null) throw new LimitError(`ChatGPT Web MCP is on hold on this machine${reason ? `: ${reason}` : ''}. Nothing is sent to ChatGPT until the file ${holdFile()} is removed. Continue without ChatGPT and do not work around it.`);
  if (state.cooldownUntil > now) {
    const left = `Every request from this machine is paused until ${clock(state.cooldownUntil)} (${Math.ceil((state.cooldownUntil - now) / 60_000)} min)`;
    throw new LimitError(state.blocked
      ? `ChatGPT refused a message as unusual activity (403). ${left} so the account is not restricted. Do not retry or work around it. Ask the user to open chatgpt.com in their browser and check that the account works.`
      : `ChatGPT answered "too many requests". ${left} so the account is not flagged. Do not retry or work around it; continue without ChatGPT or wait.`);
  }
  if (kind !== 'send') return;
  const sends = state.sends.filter(at => now - at < 86_400_000);
  const hour = sends.filter(at => now - at < 3_600_000);
  if (sends.length >= LIMITS.sendsPerDay) throw new LimitError(`The daily budget of ${LIMITS.sendsPerDay} ChatGPT messages from this machine is used up; the next one is free at ${clock(sends[0] + 86_400_000)}.`);
  if (hour.length >= LIMITS.sendsPerHour) throw new LimitError(`The hourly budget of ${LIMITS.sendsPerHour} ChatGPT messages from this machine is used up; the next one is free at ${clock(hour[0] + 3_600_000)}. Put several questions into one message instead of sending more.`);
}

async function pace(kind) {
  for (;;) {
    const now = Date.now();
    const state = paceState();
    guard(kind, state, now);
    const reads = state.reads.filter(at => now - at < 60_000);
    const sends = state.sends.filter(at => now - at < 86_400_000);
    let wait = 0;
    if (kind === 'send') {
      wait = (sends.at(-1) || 0) + LIMITS.sendGapMs - now;
    } else {
      wait = (reads.at(-1) || 0) + LIMITS.readGapMs - now;
      if (reads.length >= LIMITS.readsPerMinute) wait = Math.max(wait, reads[reads.length - LIMITS.readsPerMinute] + 60_000 - now);
    }
    if (wait > LIMITS.maxWaitMs) throw new LimitError(`Too many ChatGPT requests from this machine in the last minute; the next one is allowed in ${Math.ceil(wait / 1000)} s. Stop polling: read a conversation once, when you need it.`);
    if (wait > 0) {
      await new Promise(resolve => setTimeout(resolve, wait));
      continue;
    }
    (kind === 'send' ? sends : reads).push(now);
    savePace({ ...state, reads, sends });
    return;
  }
}

// A refusal from ChatGPT pauses everybody: 429 for minutes, "unusual activity" (403 on a send) for much longer.
// The pause doubles while refusals keep coming.
function strike(retryAfterSeconds, blocked = false) {
  const now = Date.now();
  const state = paceState();
  const [base, max, window] = blocked ? [LIMITS.blockedMs, LIMITS.blockedMaxMs, 86_400_000] : [LIMITS.cooldownMs, LIMITS.cooldownMaxMs, 3_600_000];
  const strikes = (now - state.lastStrike < window ? state.strikes : 0) + 1;
  const until = Math.max(state.cooldownUntil, now + Math.max((retryAfterSeconds || 0) * 1000, Math.min(max, base * 2 ** (strikes - 1))));
  savePace({ ...state, strikes, lastStrike: now, cooldownUntil: until, blocked: blocked || (state.blocked && state.cooldownUntil > now) });
  return until;
}

async function api(pathname, init = {}) {
  const sending = pathname === '/backend-api/conversation' && init.method === 'POST';
  await pace(sending ? 'send' : 'read');
  const res = await fetch(BASE + pathname, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ...init,
    headers: headers({ Authorization: 'Bearer ' + await token(), ...(init.headers || {}) }),
  }).catch(error => {
    throw Error(`${init.method || 'GET'} ${pathname.split('?')[0]} failed: ${error.cause?.message || error.message}`);
  });
  if (res.status === 429 || res.status === 403) {
    strike(Number(res.headers.get('retry-after')), res.status === 403);
    guard('read');
  }
  if (!res.ok) {
    const body = (await res.text()).slice(0, 400);
    const hint = res.status === 401
      ? ' — access token expired or revoked: run `codex login` again (or refresh CHATGPT_ACCESS_TOKEN)'
      : res.status === 403 ? ' — blocked: check the account, or the sentinel headers changed' : '';
    throw Error(`${init.method || 'GET'} ${pathname.split('?')[0]} -> ${res.status}${hint} ${body}`);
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

const textOf = message => {
  const parts = message.content?.parts;
  return Array.isArray(parts) ? parts.filter(p => typeof p === 'string').join('') : '';
};

// Web answers refer to their sources as <Link ref="turn0news0" title="..."/>; the URLs sit in the message metadata.
function sourcesOf(message) {
  const found = new Map();
  const walk = value => {
    if (!value || typeof value !== 'object') return;
    if (typeof value.refid === 'string' && typeof value.url === 'string') found.set(value.refid, { url: value.url.replace(/[?&]utm_source=chatgpt\.com$/, ''), title: value.title ?? null });
    for (const child of Array.isArray(value) ? value : Object.values(value)) walk(child);
  };
  walk(message.metadata);
  return found;
}

function readable(message) {
  const sources = sourcesOf(message);
  const used = [];
  const text = textOf(message).replace(/<Link ref="([^"]+)"(?: title="([^"]*)")?\s*\/>/g, (_, ref, title) => {
    const source = sources.get(ref);
    title = (title || '').replace(/[\[\]()]/g, ' ').trim();
    if (!source || !/^https?:\/\/[^\s()]+$/.test(source.url)) return title;
    if (!used.some(s => s.url === source.url)) used.push({ url: source.url, title: title || source.title });
    return `[${title || source.title || source.url}](${source.url})`;
  });
  // Other widgets of the web UI: a badge is plain text, an AsyncImage is a picture ChatGPT found on the web.
  const found = Object.values(message.metadata?.model_dil_v2?.appData?.opGenui?.componentResults || {}).filter(r => r?.state?.images?.length);
  let nth = 0;
  const plain = text
    .replace(/<AsyncImage\b[^<>]*\/>/g, tag => {
      const image = found[nth++]?.state.images[0];
      const query = /query="([^"]*)"/.exec(tag)?.[1] || 'image';
      return image ? `![${image.title || query}](${image.original_content_url || image.content_url})` : `(image search: ${query})`;
    })
    .replace(/<badge\b[^<>]*>([^<]*)<\/badge>/g, '$1');
  return { text: plain, sources: used };
}

function filesOf(message) {
  const out = [];
  const title = message.metadata?.image_gen_title;
  for (const part of message.content?.parts || []) {
    if (!part || typeof part !== 'object' || typeof part.asset_pointer !== 'string') continue;
    out.push({
      id: part.asset_pointer.replace(/^[a-z-]+:\/\//, ''),
      kind: part.content_type === 'image_asset_pointer' ? 'image' : 'file',
      name: title ? `${title}${EXTENSION[part.mime_type] || ''}` : null,
      mime_type: part.mime_type ?? null,
      size: part.size_bytes ?? null,
      width: part.width ?? null,
      height: part.height ?? null,
    });
  }
  if (message.author?.role === 'assistant') {
    for (const [, linked] of textOf(message).matchAll(/sandbox:(\/[^\s)\]"'<>`*]+)/g)) {
      const trimmed = linked.replace(/[.,;:!?]+$/, '');
      let sandboxPath = trimmed;
      try { sandboxPath = decodeURIComponent(trimmed); } catch { /* keep the literal path */ }
      const id = `sandbox:${sandboxPath}`;
      if (out.some(f => f.id === id)) continue;
      const name = path.basename(sandboxPath);
      out.push({ id, kind: /\.(png|jpe?g|gif|webp)$/i.test(name) ? 'image' : 'file', name, mime_type: MIME[path.extname(name).slice(1).toLowerCase()] ?? null, size: null, width: null, height: null, message_id: message.id });
    }
  }
  for (const a of message.metadata?.attachments || []) {
    const known = out.find(f => f.id === a.id);
    if (known) known.name = a.name ?? null;
    else out.push({ id: a.id, kind: a.width ? 'image' : 'file', name: a.name ?? null, mime_type: a.mime_type ?? a.mimeType ?? null, size: a.size ?? null, width: a.width ?? null, height: a.height ?? null });
  }
  return out;
}

function branch(conv) {
  const out = [];
  let node = conv?.current_node;
  const mapping = conv?.mapping || {};
  const seen = new Set();
  while (node && mapping[node] && !seen.has(node)) {
    seen.add(node);
    if (mapping[node].message) out.push(mapping[node].message);
    node = mapping[node].parent;
  }
  return out.reverse();
}

function chain(conv) {
  const out = [];
  for (const message of branch(conv)) {
    if (message.metadata?.is_visually_hidden_from_conversation) continue;
    const { text, sources } = message.author?.role === 'tool' ? { text: '', sources: [] } : readable(message);
    const files = filesOf(message);
    if (text || files.length) out.push({ id: message.id, role: message.author?.role ?? null, text, files, ...(sources.length ? { sources } : {}), model: message.metadata?.model_slug ?? null, time: message.create_time ?? null });
  }
  return out;
}

// Is ChatGPT still producing the latest turn? A message in progress says yes. async_status alone does not:
// it stays set after a turn whose stream was cut, so a finished answer or a produced file outranks it.
function pending(conv) {
  const all = branch(conv);
  const turn = all.slice(all.findLastIndex(m => m.author?.role === 'user') + 1);
  if (turn.some(m => m.status === 'in_progress')) return true;
  if (!conv.async_status) return false;
  return !turn.some(m => (m.author?.role === 'assistant' && m.end_turn === true) || filesOf(m).length);
}

const turnOf = messages => messages.slice(messages.findLastIndex(m => m.role === 'user') + 1);

// --- Files --------------------------------------------------------------------
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', html: 'text/html', css: 'text/css', csv: 'text/csv',
  json: 'application/json', js: 'text/javascript', ts: 'text/plain', tsx: 'text/plain', jsx: 'text/plain', py: 'text/x-python',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const EXTENSION = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'application/pdf': '.pdf', 'text/plain': '.txt', 'text/csv': '.csv', 'text/html': '.html' };

function imageSize(data, mime) {
  const tag = (from, to) => data.toString('latin1', from, to);
  let size = null;
  if (mime === 'image/png' && data.length > 24 && tag(1, 4) === 'PNG') size = { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  if (mime === 'image/gif' && data.length > 10 && tag(0, 3) === 'GIF') size = { width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  if (mime === 'image/webp' && data.length > 30 && tag(0, 4) === 'RIFF' && tag(8, 12) === 'WEBP') {
    const kind = tag(12, 16);
    if (kind === 'VP8 ') size = { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') { const bits = data.readUInt32LE(21); size = { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }; }
    if (kind === 'VP8X') size = { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 };
  }
  if (mime === 'image/jpeg' && data[0] === 0xff && data[1] === 0xd8) {
    let at = 2;
    while (at + 9 < data.length && data[at] === 0xff) {
      const marker = data[at + 1];
      if (marker === 0xff) { at += 1; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) { size = { width: data.readUInt16BE(at + 7), height: data.readUInt16BE(at + 5) }; break; }
      at += 2 + data.readUInt16BE(at + 2);
    }
  }
  return size && size.width > 0 && size.height > 0 ? size : null;
}

const absolute = (given, what) => {
  if (typeof given !== 'string' || !given.trim()) throw Error(`Give ${what} as an absolute path.`);
  const full = given.startsWith('~/') ? path.join(os.homedir(), given.slice(2)) : given;
  if (!path.isAbsolute(full)) throw Error(`Give ${what} as an absolute path, got "${given}".`);
  return full;
};

async function upload(filePath) {
  const file = absolute(filePath, 'the file to attach');
  const data = await fs.readFile(file).catch(error => { throw Error(`Cannot read ${file}: ${error.code || error.message}`); });
  const name = path.basename(file);
  const mime = MIME[path.extname(name).slice(1).toLowerCase()] || 'application/octet-stream';
  const size = imageSize(data, mime);
  const created = await (await api('/backend-api/files', {
    method: 'POST',
    body: JSON.stringify({ file_name: name, file_size: data.length, use_case: size ? 'multimodal' : 'my_files', timezone_offset_min: -new Date().getTimezoneOffset(), reset_rate_limits: false }),
  })).json();
  if (created.status !== 'success' || !created.upload_url) throw Error(`ChatGPT refused the upload of ${name} (${created.status || 'no status'}).`);
  const put = () => fetch(created.upload_url, {
    method: 'PUT',
    headers: { 'x-ms-blob-type': 'BlockBlob', 'x-ms-version': '2020-04-08', 'Content-Type': mime },
    body: data,
    signal: AbortSignal.timeout(300_000),
  }).then(res => res.ok || Promise.reject(Error(`storage answered ${res.status}`)));
  await put().catch(put).catch(error => { throw Error(`Upload of ${name} failed: ${error.cause?.message || error.message}`); });
  const done = await (await api(`/backend-api/files/${created.file_id}/uploaded`, { method: 'POST', body: '{}' })).json();
  if (done.status !== 'success') throw Error(`ChatGPT did not accept the uploaded ${name} (${done.status || 'no status'}).`);
  return { id: created.file_id, name, size: data.length, mime_type: mime, ...size };
}

function userMessage(text, files) {
  const images = files.filter(f => f.width);
  const pointer = f => `${f.id.startsWith('file_') ? 'sediment' : 'file-service'}://${f.id}`;
  const message = { id: crypto.randomUUID(), author: { role: 'user' }, content: { content_type: 'text', parts: [text] } };
  if (images.length) {
    message.content = {
      content_type: 'multimodal_text',
      parts: [...images.map(f => ({ content_type: 'image_asset_pointer', asset_pointer: pointer(f), size_bytes: f.size, width: f.width, height: f.height })), text],
    };
  }
  if (files.length) {
    message.metadata = { attachments: files.map(f => ({ id: f.id, size: f.size, name: f.name, mime_type: f.mime_type, ...(f.width ? { width: f.width, height: f.height } : {}), source: 'local' })) };
  }
  return message;
}

async function download({ conversationId, fileId, dir, name = null, messageId = null }) {
  const folder = absolute(dir, 'the directory to save into');
  const sandbox = fileId.startsWith('sandbox:') ? fileId.slice('sandbox:'.length) : null;
  if (sandbox && !messageId) throw Error(`${fileId} needs the id of the message that links to it.`);
  const link = sandbox
    ? `/backend-api/conversation/${conversationId}/interpreter/download?message_id=${encodeURIComponent(messageId)}&sandbox_path=${encodeURIComponent(sandbox)}`
    : `/backend-api/files/download/${encodeURIComponent(fileId)}?conversation_id=${conversationId}&inline=false`;
  const info = await (await api(link, { headers: { Accept: '*/*' } })).json();
  if (!info.download_url) throw Error(`ChatGPT gave no download link for ${fileId} (${info.status || info.error_code || 'no status'}).`);
  const url = new URL(info.download_url, BASE);
  const res = url.origin === BASE
    ? await api(url.pathname + url.search, { headers: { Accept: '*/*' }, signal: AbortSignal.timeout(300_000) })
    : await fetch(url, { signal: AbortSignal.timeout(300_000) }).catch(error => { throw Error(`Download of ${fileId} failed: ${error.cause?.message || error.message}`); });
  if (!res.ok) throw Error(`Download of ${fileId} failed: ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  const mime = (res.headers.get('content-type') || '').split(';')[0] || null;
  const given = path.basename(String(name || info.file_name || (sandbox ? path.basename(sandbox) : ''))).replace(/[\x00-\x1f\x7f\\/:]/g, '_').replace(/^\.+/, '');
  const own = path.extname(given);
  const ext = own && own.length <= 12 ? own : EXTENSION[mime] || '';
  const stem = given.slice(0, given.length - own.length).slice(0, 80) || 'chatgpt';
  await fs.mkdir(folder, { recursive: true });
  const tag = sandbox ? crypto.createHash('sha256').update(`${messageId}:${sandbox}`).digest('hex').slice(0, 6) : fileId.replace(/[^A-Za-z0-9_-]/g, '').slice(-6);
  const target = path.join(folder, `${stem}-${tag}${ext}`);
  await fs.writeFile(target, data);
  return { id: fileId, path: target, name: given || null, mime_type: mime, size: data.length };
}

async function conversations({ query = '', limit = 20 } = {}) {
  const res = await api(query
    ? `/backend-api/conversations/search?query=${encodeURIComponent(query)}`
    : `/backend-api/conversations?offset=0&limit=${limit}&order=updated`, { headers: { Accept: '*/*' } });
  const data = await res.json();
  return (data.items || []).slice(0, limit).map(item => ({
    id: item.id ?? item.conversation_id,
    title: item.title ?? null,
    updated: item.update_time ?? null,
    ...(item.payload?.snippet ? { snippet: item.payload.snippet } : {}),
  }));
}

async function models() {
  const res = await api('/backend-api/models', { headers: { Accept: '*/*' } });
  const data = await res.json();
  return (data.models || []).map(m => ({ slug: m.slug, title: m.title, max_tokens: m.max_tokens }));
}

async function send({ text, files = [], conversationId = null, parent = null, model = 'auto', timeoutMs = 300000, search = false, temporary = false, signal = null, onSnapshot = null, onConversation = null, onMessage = null }) {
  guard('send');
  signal?.throwIfAborted();
  const attached = [];
  for (const file of files) attached.push(await upload(file));
  const body = {
    action: 'next',
    messages: [userMessage(text, attached)],
    parent_message_id: parent || crypto.randomUUID(),
    model,
    timezone_offset_min: -new Date().getTimezoneOffset(),
    history_and_training_disabled: temporary,
    conversation_mode: { kind: 'primary_assistant' },
    enable_message_followups: true,
    system_hints: search ? ['search'] : [],
    supports_modapi: true,
    force_paragen: false,
    force_paragen_model_slug: '',
    force_rate_limit: false,
    reset_rate_limits: false,
  };
  onMessage?.(body.messages[0].id);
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
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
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
        if (convId && !temporary) onConversation?.(convId);
        const message = event.message;
        const parts = message?.author?.role === 'assistant' && message.content?.content_type === 'text' ? message.content.parts : null;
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

  // The conversation is authoritative: it holds the final answer and the files of this turn.
  // A turn that still runs in the background (a slow image) keeps async_status set; wait for it.
  let produced = [];
  let note = null;
  if (temporary) convId = null;
  if (convId) {
    try {
      let conv = await conversation(convId);
      while (!signal?.aborted && pending(conv) && Date.now() - started < timeoutMs) {
        await new Promise(resolve => setTimeout(resolve, 3000));
        conv = await conversation(convId);
      }
      if (conv.async_status) note = 'ChatGPT is still working on this turn (an image or a long task): read the conversation again later.';
      const turn = turnOf(chain(conv));
      const answer = turn.filter(m => m.role === 'assistant' && m.text).at(-1);
      if (answer && answer.text.length >= text_.length) {
        text_ = answer.text;
        modelSlug = answer.model || modelSlug;
      }
      const own = new Set(attached.map(f => f.id));
      produced = turn.flatMap(m => m.files).filter(f => !own.has(f.id));
    } catch (error) {
      note = `The answer was streamed, but the conversation could not be re-read for its final text and files: ${error.message.slice(0, 200)}`;
    }
  }
  return {
    text: text_, files: produced, attached, note, conversationId: convId, url: convId ? `https://chatgpt.com/c/${convId}` : null,
    model: modelSlug, ttftMs: ttft, totalMs: Date.now() - started,
  };
}

module.exports = { STATE_DIR, conversations, pending, token, api, sentinel, conversation, chain, turnOf, models, send, upload, download, idOf, absolute };
