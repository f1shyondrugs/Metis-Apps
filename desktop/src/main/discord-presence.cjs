// Discord Rich Presence over Discord's local IPC pipe. No network calls, no dependency.
// Only whitelisted, non-identifying values ever reach Discord: a section name, model
// and option labels, counters and public product images. Never titles, prompts,
// project names, server addresses or device names.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const DEFAULT_APPLICATION_ID = '1581282850584662029';
const PRODUCT_URL = 'https://metis.f1shy312.com';
// Images live on the public product site so the user's own server is never named.
// Discord caches them by URL: change the folder whenever the artwork changes.
const IMAGE_BASE = PRODUCT_URL + '/discord/v2/';
const TICK_MS = 5000;
const CYCLE_MS = 20000;
const RECONNECT_MS = 30000;
const MIN_SEND_MS = 4000;
const MAX_FRAME = 1 << 20;

const SECTIONS = {
  chat: 'Chatting',
  notes: 'Writing notes',
  calendar: 'Planning the calendar',
  automations: 'Building automations',
  project: 'Working on a project',
  assistant: 'Using Quick Assistant',
  background: 'Idle in the background',
  sleep: 'Sleep mode active',
};
const REPORTED_VIEWS = new Set(['chat', 'notes', 'calendar', 'automations', 'project']);
const PROVIDERS = {
  anthropic: ['anthropic', 'Anthropic'], 'claude-code': ['anthropic', 'Claude Code'],
  google: ['gemini', 'Google'], antigravity: ['antigravity', 'Antigravity'],
  cursor: ['cursor', 'Cursor'], openrouter: ['openrouter', 'OpenRouter'],
  ollama: ['ollama', 'Ollama'], xai: ['xai', 'xAI'], openai: ['openai', 'OpenAI'],
  codex: ['codex', 'Codex'], 'google-cloud': ['google-cloud', 'Google Cloud'], grok: ['grok', 'Grok'],
};
const SMALL_ICONS = new Set(['section', 'provider', 'off']);
const DEFAULTS = Object.freeze({
  enabled: false,
  applicationId: DEFAULT_APPLICATION_ID,
  showModel: true,
  showThinking: true,
  showFast: true,
  showAgents: true,
  showTokensToday: true,
  showTokensWeek: true,
  showTokensMonth: true,
  showSectionNames: true,
  sleepMode: true,
  smallIcon: 'section',
  showElapsed: true,
  showButton: true,
});

function normalizeSettings(value, base = DEFAULTS) {
  const next = { ...base };
  if (!value || typeof value !== 'object') return next;
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    if (typeof fallback === 'boolean' && typeof value[key] === 'boolean') next[key] = value[key];
  }
  if (SMALL_ICONS.has(value.smallIcon)) next.smallIcon = value.smallIcon;
  if (typeof value.applicationId === 'string') {
    const id = value.applicationId.trim();
    if (!id) next.applicationId = DEFAULT_APPLICATION_ID;
    else if (/^\d{17,20}$/.test(id)) next.applicationId = id;
  }
  return next;
}

function label(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f​-‏\u2028- ]/g, ' ').replace(/\s+/g, ' ').trim();
  // A model or option label never needs a URL or an address.
  if (/:\/\/|@|\b\d{1,3}(\.\d{1,3}){3}\b/.test(text)) return '';
  return text.slice(0, max);
}

function count(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function normalizeContext(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    view: REPORTED_VIEWS.has(value.view) ? value.view : 'chat',
    provider: Object.hasOwn(PROVIDERS, value.provider) ? value.provider : '',
    // Keep only the name itself: a path prefix could name a private registry or host.
    model: label(value.model, 200).split('/').pop().trim().slice(0, 64),
    thinking: label(value.thinking, 24),
    fast: value.fast === true,
  };
}

function normalizeStats(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    runningAgents: count(value.runningAgents),
    tokensToday: count(value.tokensToday),
    tokensWeek: count(value.tokensWeek),
    tokensMonth: count(value.tokensMonth),
  };
}

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

function secondLines(settings, stats) {
  if (!stats) return [];
  const lines = [];
  if (settings.showAgents && stats.runningAgents) lines.push(stats.runningAgents === 1 ? '1 agent running' : stats.runningAgents + ' agents running');
  if (settings.showTokensToday && stats.tokensToday) lines.push(compact.format(stats.tokensToday) + ' tokens today');
  if (settings.showTokensWeek && stats.tokensWeek) lines.push(compact.format(stats.tokensWeek) + ' tokens in 7 days');
  if (settings.showTokensMonth && stats.tokensMonth) lines.push(compact.format(stats.tokensMonth) + ' tokens in 30 days');
  return lines;
}

function hoverText(settings, stats) {
  const parts = [];
  if (stats && settings.showTokensToday && stats.tokensToday) parts.push('Today ' + compact.format(stats.tokensToday));
  if (stats && settings.showTokensWeek && stats.tokensWeek) parts.push('7 days ' + compact.format(stats.tokensWeek));
  if (stats && settings.showTokensMonth && stats.tokensMonth) parts.push('30 days ' + compact.format(stats.tokensMonth));
  return parts.length ? parts.join(' · ') + ' tokens' : 'Metis';
}

// Stand-ins for the settings preview while Metis has not reported anything yet.
const EXAMPLE_CONTEXT = Object.freeze({ view: 'chat', provider: 'claude-code', model: 'Claude Opus', thinking: 'High', fast: true });
const EXAMPLE_STATS = Object.freeze({ runningAgents: 2, tokensToday: 1200000, tokensWeek: 8400000, tokensMonth: 31000000 });

// Pure description of the card, shared by Discord updates and the settings preview.
function describe({ settings, context, stats, environment = {}, now = 0, startedAt = 0 }) {
  let section = context?.view || 'chat';
  if (environment.assistant) section = 'assistant';
  // Losing focus or hiding to the tray keeps the last reported activity.
  // "Background" only stands in while no page has reported one.
  else if (environment.background && !context) section = 'background';
  if (settings.sleepMode && environment.sleeping) section = 'sleep';

  let details;
  if (section === 'sleep') details = SECTIONS.sleep;
  else if (section === 'chat') {
    if (!context) details = 'Using Metis';
    else {
      const model = settings.showModel ? context.model : '';
      const options = [settings.showThinking ? context.thinking : '', settings.showFast && context.fast ? 'Fast' : ''].filter(Boolean);
      details = [model ? 'Using ' + model : SECTIONS.chat, ...options].join(' · ');
    }
  } else details = settings.showSectionNames ? SECTIONS[section] : 'Using Metis';

  const lines = section === 'sleep' ? [] : secondLines(settings, stats);
  const state = lines.length ? lines[Math.floor(Math.max(0, now - startedAt) / CYCLE_MS) % lines.length] : '';

  let smallImage = '';
  let smallText = '';
  if (settings.smallIcon !== 'off') {
    const provider = settings.smallIcon === 'provider' && section === 'chat' && context?.provider ? PROVIDERS[context.provider] : null;
    if (section === 'sleep') { smallImage = 'section-sleep'; smallText = 'Sleep mode'; }
    else if (provider) { smallImage = 'provider-' + provider[0]; smallText = provider[1]; }
    else if (settings.showSectionNames || section === 'chat') { smallImage = 'section-' + section; smallText = SECTIONS[section]; }
  }

  return {
    section,
    details: details.slice(0, 128),
    state,
    largeImage: 'logo',
    largeText: hoverText(settings, stats),
    smallImage,
    smallText,
    startedAt: settings.showElapsed ? startedAt : 0,
    button: settings.showButton ? { label: 'Get Metis', url: PRODUCT_URL } : null,
  };
}

function toActivity(card, imageBase = IMAGE_BASE) {
  const assets = { large_image: imageBase + card.largeImage + '.png', large_text: card.largeText };
  if (card.smallImage) {
    assets.small_image = imageBase + card.smallImage + '.png';
    assets.small_text = card.smallText;
  }
  return {
    details: card.details,
    ...(card.state ? { state: card.state } : {}),
    assets,
    ...(card.startedAt ? { timestamps: { start: card.startedAt } } : {}),
    ...(card.button ? { buttons: [card.button] } : {}),
  };
}

function ipcPaths(platform = process.platform, env = process.env) {
  const indexes = Array.from({ length: 10 }, (_, index) => index);
  if (platform === 'win32') return indexes.map(index => '\\\\?\\pipe\\discord-ipc-' + index);
  const roots = [...new Set([env.XDG_RUNTIME_DIR, env.TMPDIR, env.TMP, env.TEMP, '/tmp'].filter(Boolean))];
  return roots.flatMap(root => ['', 'app/com.discordapp.Discord', 'snap.discord']
    .flatMap(folder => indexes.map(index => path.posix.join(root, folder, 'discord-ipc-' + index))));
}

function encode(opcode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(8);
  header.writeInt32LE(opcode, 0);
  header.writeInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function createDecoder(onFrame) {
  let buffer = Buffer.alloc(0);
  return chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 8) {
      const opcode = buffer.readInt32LE(0);
      const length = buffer.readInt32LE(4);
      if (length < 0 || length > MAX_FRAME) throw new Error('Invalid Discord frame.');
      if (buffer.length < 8 + length) return;
      const body = buffer.subarray(8, 8 + length).toString('utf8');
      buffer = buffer.subarray(8 + length);
      onFrame(opcode, JSON.parse(body));
    }
  };
}

function createDiscordPresence({
  file,
  paths = ipcPaths(),
  environment = () => ({}),
  onChange = () => {},
  now = Date.now,
  timers = { setInterval, clearInterval, setTimeout, clearTimeout },
  connect = target => net.createConnection(target),
  imageBase = IMAGE_BASE,
  pid = process.pid,
}) {
  let settings = { ...DEFAULTS };
  try {
    settings = normalizeSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }

  const reports = new Map(); // window -> { context, stats }, most recently used last
  let focused = null; // may be focused before its page has reported anything
  let socket = null;
  let ready = false;
  let connecting = false;
  let ticker = null;
  let retry = null;
  let trailing = null;
  let lastSent = '';
  let lastSentAt = 0;
  let status = 'off';
  let problem = '';
  let startedAt = now();
  let destroyed = false;

  function setStatus(next, message = '') {
    if (status === next && problem === message) return;
    status = next;
    problem = message;
    onChange();
  }

  function current() {
    return [...reports.values()].at(-1) || {};
  }

  function card() {
    const { context = null, stats = null } = current();
    let env = {};
    try { env = environment() || {}; } catch { /* Presence must never break the app. */ }
    return describe({ settings, context, stats, environment: env, now: now(), startedAt });
  }

  function send(activity) {
    if (!socket || !ready) return;
    socket.write(encode(1, { cmd: 'SET_ACTIVITY', args: { pid, ...(activity ? { activity } : {}) }, nonce: randomUUID() }));
  }

  function update() {
    if (!ready || !settings.enabled) return;
    const activity = toActivity(card(), imageBase);
    const serialized = JSON.stringify(activity);
    if (serialized === lastSent) return;
    const wait = lastSentAt + MIN_SEND_MS - now();
    if (wait > 0) {
      trailing ||= timers.setTimeout(() => { trailing = null; update(); }, wait);
      return;
    }
    lastSent = serialized;
    lastSentAt = now();
    send(activity);
  }

  function drop() {
    const previous = socket;
    socket = null;
    ready = false;
    connecting = false;
    lastSent = '';
    lastSentAt = 0;
    previous?.destroy();
  }

  function scheduleRetry() {
    if (destroyed || !settings.enabled || retry) return;
    retry = timers.setTimeout(() => { retry = null; open(); }, RECONNECT_MS);
  }

  function open(index = 0) {
    if (destroyed || !settings.enabled || (connecting && index === 0) || ready) return;
    if (index >= paths.length) {
      connecting = false;
      setStatus('unavailable');
      scheduleRetry();
      return;
    }
    connecting = true;
    if (status !== 'unavailable' && status !== 'error') setStatus('connecting');
    const candidate = connect(paths[index]);
    socket = candidate;
    let connected = false;
    let rejected = '';
    const decode = createDecoder((opcode, payload) => {
      if (opcode === 3) candidate.write(encode(4, payload));
      else if (opcode === 2) { rejected = label(payload?.message, 160) || 'Discord closed the connection.'; candidate.destroy(); }
      else if (opcode === 1 && payload?.evt === 'READY') { ready = true; connecting = false; setStatus('connected'); update(); }
      else if (opcode === 1 && payload?.evt === 'ERROR') setStatus('error', label(payload?.data?.message, 160) || 'Discord rejected the status.');
      else if (opcode === 1 && payload?.cmd === 'SET_ACTIVITY') setStatus('connected');
    });
    candidate.on('connect', () => {
      connected = true;
      candidate.write(encode(0, { v: 1, client_id: settings.applicationId }));
    });
    candidate.on('data', chunk => {
      if (socket !== candidate) return;
      try { decode(chunk); } catch { candidate.destroy(); }
    });
    candidate.on('error', () => {});
    candidate.on('close', () => {
      if (socket !== candidate) return;
      socket = null;
      ready = false;
      lastSent = '';
      lastSentAt = 0;
      if (!connected) { open(index + 1); return; }
      connecting = false;
      setStatus(rejected ? 'error' : 'unavailable', rejected);
      scheduleRetry();
    });
  }

  function stop() {
    if (ticker) timers.clearInterval(ticker);
    if (retry) timers.clearTimeout(retry);
    if (trailing) timers.clearTimeout(trailing);
    ticker = retry = trailing = null;
    if (socket && ready) {
      send(null); // Clear the card before closing so it disappears immediately.
      const closing = socket;
      socket = null;
      closing.end();
    }
    drop();
  }

  function start() {
    startedAt = now();
    ticker = timers.setInterval(update, TICK_MS);
    ticker?.unref?.();
    open();
  }

  function save(next) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = file + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
  }

  function snapshot() {
    return { settings: { ...settings }, status, problem, preview: card() };
  }

  if (settings.enabled) start();

  // The card as it would look in one state, built by the same code that talks to Discord.
  function preview(state = 'chat') {
    const { context = null, stats = null } = current();
    const counted = Boolean(stats && Object.values(stats).some(Boolean));
    const shown = { ...(context || EXAMPLE_CONTEXT) };
    if (state !== 'sleep') shown.view = state;
    const numbers = counted ? stats : EXAMPLE_STATS;
    const card = describe({ settings, context: shown, stats: numbers, environment: { sleeping: state === 'sleep' }, now: now(), startedAt });
    return {
      settings: { ...settings }, status, problem, imageBase, card,
      lines: card.section === 'sleep' ? [] : secondLines(settings, numbers),
      example: { activity: !context, stats: !counted },
    };
  }

  return {
    getSettings: () => ({ ...settings }),
    snapshot,
    preview,
    setSettings(patch) {
      if (!patch || typeof patch !== 'object') throw new TypeError('Invalid Discord settings.');
      const previous = settings;
      const next = normalizeSettings(patch, previous);
      save(next);
      settings = next;
      if (!next.enabled) { stop(); setStatus('off'); }
      else if (!previous.enabled) start();
      else if (next.applicationId !== previous.applicationId) { stop(); start(); }
      else update();
      onChange();
      return snapshot();
    },
    // A partial report keeps the fields it does not mention; an explicit null clears one.
    report(key, value) {
      if (value === null) reports.delete(key);
      else {
        const entry = reports.get(key) || {};
        const context = normalizeContext(value?.context);
        const stats = normalizeStats(value?.stats);
        const next = { ...entry, ...(context ? { context } : {}), ...(stats ? { stats } : {}) };
        if (value?.context === null) delete next.context;
        if (value?.stats === null) delete next.stats;
        if (reports.has(key)) reports.set(key, next); // Background windows keep their place.
        else if (key === focused) reports.set(key, next);
        else {
          const ordered = [...reports];
          reports.clear();
          reports.set(key, next);
          for (const [other, data] of ordered) reports.set(other, data);
        }
      }
      update();
    },
    focus(key) {
      focused = key;
      const entry = reports.get(key);
      if (!entry) return;
      reports.delete(key);
      reports.set(key, entry);
      update();
    },
    refresh: update,
    destroy() {
      destroyed = true;
      stop();
      reports.clear();
    },
  };
}

module.exports = {
  createDiscordPresence, describe, toActivity, normalizeSettings, normalizeContext, normalizeStats,
  ipcPaths, encode, createDecoder, DEFAULTS, DEFAULT_APPLICATION_ID, PRODUCT_URL, IMAGE_BASE,
  CYCLE_MS, RECONNECT_MS,
};
