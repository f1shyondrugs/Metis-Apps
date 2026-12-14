const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const presence = require('../src/main/discord-presence.cjs');

const sandbox = () => fs.mkdtempSync(path.join(os.tmpdir(), 'metis-discord-'));
const pipe = (dir, name) => process.platform === 'win32' ? '\\\\?\\pipe\\metis-test-' + path.basename(dir) + name : path.join(dir, name);
const until = async check => {
  for (let i = 0; i < 300; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail('Timed out waiting for the fake Discord client.');
};

async function fakeDiscord(address) {
  const frames = [], sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.on('data', presence.createDecoder((opcode, payload) => {
      frames.push({ opcode, payload });
      if (opcode === 0) socket.write(presence.encode(1, { cmd: 'DISPATCH', evt: 'READY', data: {} }));
    }));
  });
  await new Promise(resolve => server.listen(address, resolve));
  return {
    frames,
    activities: () => frames.filter(frame => frame.payload.cmd === 'SET_ACTIVITY').map(frame => frame.payload.args.activity),
    hangUp: () => { for (const socket of sockets) socket.destroy(); },
    close: () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(resolve); }),
  };
}

function fakeTimers() {
  const timeouts = [], intervals = [];
  return {
    timeouts, intervals,
    setTimeout: (run, delay) => { const timer = { run, delay }; timeouts.push(timer); return timer; },
    clearTimeout: timer => { if (timeouts.includes(timer)) timeouts.splice(timeouts.indexOf(timer), 1); },
    setInterval: run => { const timer = { run }; intervals.push(timer); return timer; },
    clearInterval: timer => { if (intervals.includes(timer)) intervals.splice(intervals.indexOf(timer), 1); },
  };
}

const context = { view: 'chat', provider: 'claude-code', model: 'Claude Opus', thinking: 'High', fast: true };
const stats = { runningAgents: 3, tokensToday: 1200, tokensWeek: 0, tokensMonth: 2500000 };
const describe = (overrides = {}) => presence.describe({ settings: presence.DEFAULTS, context, stats, now: 1000, startedAt: 1000, ...overrides });

test('frames survive being split across reads', () => {
  const seen = [];
  const decode = presence.createDecoder((opcode, payload) => seen.push([opcode, payload]));
  const bytes = Buffer.concat([presence.encode(1, { a: 'ü' }), presence.encode(3, {})]);
  for (const byte of bytes) decode(Buffer.from([byte]));
  assert.deepEqual(seen, [[1, { a: 'ü' }], [3, {}]]);
});

test('card shows only active chat options', () => {
  assert.equal(describe().details, 'Using Claude Opus · High · Fast');
  const settings = { ...presence.DEFAULTS, showThinking: false, showFast: false };
  assert.equal(describe({ settings }).details, 'Using Claude Opus');
  assert.equal(describe({ settings: { ...settings, showModel: false } }).details, 'Chatting');
  assert.equal(describe({ context: { view: 'chat' } }).details, 'Chatting');
});

test('sections, assistant, background and sleep', () => {
  const view = name => describe({ context: { ...context, view: name } }).details;
  assert.equal(view('notes'), 'Writing notes');
  assert.equal(view('calendar'), 'Planning the calendar');
  assert.equal(view('automations'), 'Building automations');
  assert.equal(view('project'), 'Working on a project');
  assert.equal(describe({ environment: { assistant: true, background: true } }).details, 'Using Quick Assistant');
  const asleep = describe({ environment: { sleeping: true, assistant: true } });
  assert.equal(asleep.details, 'Sleep mode active');
  assert.equal(asleep.smallImage, 'section-sleep');
  const hidden = describe({ settings: { ...presence.DEFAULTS, showSectionNames: false }, context: { view: 'calendar' } });
  assert.equal(hidden.details, 'Using Metis');
  assert.equal(hidden.smallImage, '');
});

test('in the background the last activity and the stats stay until sleep mode', () => {
  const away = describe({ environment: { background: true } });
  assert.equal(away.details, 'Using Claude Opus · High · Fast');
  assert.equal(away.state, '3 agents running');
  assert.equal(away.smallImage, 'section-chat');
  assert.equal(describe({ environment: { background: true }, context: { ...context, view: 'calendar' } }).details, 'Planning the calendar');
  assert.equal(describe({ environment: { background: true }, now: 21_000 }).state, '1.2K tokens today');

  // Per-field toggles still apply while away.
  const fewer = { ...presence.DEFAULTS, showFast: false, showAgents: false };
  const trimmed = describe({ settings: fewer, environment: { background: true } });
  assert.equal(trimmed.details, 'Using Claude Opus · High');
  assert.equal(trimmed.state, '1.2K tokens today');

  const asleep = describe({ environment: { background: true, sleeping: true } });
  assert.equal(asleep.details, 'Sleep mode active');
  assert.equal(asleep.state, '', 'sleep mode replaces the stats line too');

  const noSleep = describe({ settings: { ...presence.DEFAULTS, sleepMode: false }, environment: { background: true, sleeping: true } });
  assert.equal(noSleep.details, 'Using Claude Opus · High · Fast');
  assert.equal(noSleep.state, '3 agents running');
});

test('"Idle in the background" is only for a card that never got an activity', () => {
  const away = describe({ context: null, stats: null, environment: { background: true } });
  assert.equal(away.details, 'Idle in the background');
  assert.equal(away.smallImage, 'section-background');
  assert.equal(describe({ context: null, environment: {} }).details, 'Using Metis');
});

test('background, sleep and wake reach Discord and restore the same activity', async t => {
  const dir = sandbox();
  const address = pipe(dir, 'discord-ipc-0');
  const discord = await fakeDiscord(address);
  const timers = fakeTimers();
  let clock = 1_000_000;
  let environment = {};
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ enabled: true }));
  const client = presence.createDiscordPresence({ file, paths: [address], timers, now: () => clock, environment: () => environment });
  t.after(async () => { client.destroy(); await discord.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  client.report('window', { context, stats: { runningAgents: 1, tokensToday: 0, tokensWeek: 0, tokensMonth: 0 } });
  await until(() => discord.activities().length === 1);
  const step = async (next, count) => {
    environment = next;
    clock += 5_000;
    timers.intervals[0].run();
    await until(() => discord.activities().length === count);
    const { details, state = '' } = discord.activities()[count - 1];
    return [details, state];
  };
  const active = ['Using Claude Opus · High · Fast', '1 agent running'];
  // Nothing changes on losing focus, so nothing new is sent.
  environment = { background: true };
  clock += 5_000; // past the rate limit, so a changed card would be sent
  timers.intervals[0].run();
  assert.deepEqual(await step({ background: true, sleeping: true }, 2), ['Sleep mode active', '']);
  assert.deepEqual(await step({ background: true }, 3), active);
});

test('every switch in the settings window changes what the card shows', () => {
  const rich = { ...stats, tokensWeek: 5000 };
  const look = settings => {
    const card = presence.describe({ settings, context, stats: rich, now: 1000, startedAt: 1000 });
    const states = [0, 1, 2, 3].map(step => presence.describe({ settings, context: { ...context, view: 'notes' }, stats: rich, now: 1000 + step * 20_000, startedAt: 1000 }));
    const asleep = presence.describe({ settings, context, stats: rich, environment: { sleeping: true }, now: 1000, startedAt: 1000 });
    return JSON.stringify([presence.toActivity(card), states.map(item => [item.details, item.state]), asleep.details]);
  };
  for (const [key, value] of Object.entries(presence.DEFAULTS)) {
    if (typeof value !== 'boolean' || key === 'enabled') continue;
    assert.notEqual(look({ ...presence.DEFAULTS, [key]: !value }), look(presence.DEFAULTS), key);
  }
  for (const smallIcon of ['provider', 'off']) assert.notEqual(look({ ...presence.DEFAULTS, smallIcon }), look(presence.DEFAULTS), smallIcon);
});

test('the settings preview uses reported values and marks examples', t => {
  const dir = sandbox();
  const client = presence.createDiscordPresence({ file: path.join(dir, 'settings.json'), paths: [], timers: fakeTimers() });
  t.after(() => { client.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
  const empty = client.preview('chat');
  assert.deepEqual(empty.example, { activity: true, stats: true });
  assert.equal(empty.card.details, 'Using Claude Opus · High · Fast');
  assert.equal(empty.lines.length, 4);
  assert.equal(client.preview('notes').card.details, 'Writing notes');
  assert.equal(client.preview('automations').card.details, 'Building automations');
  assert.deepEqual([client.preview('sleep').card.details, client.preview('sleep').lines], ['Sleep mode active', []]);

  client.report('window', { context: { ...context, model: 'Real Model' }, stats });
  const real = client.preview('chat');
  assert.deepEqual(real.example, { activity: false, stats: false });
  assert.equal(real.card.details, 'Using Real Model · High · Fast');
  assert.deepEqual(real.lines, ['3 agents running', '1.2K tokens today', '2.5M tokens in 30 days']);
  client.setSettings({ sleepMode: false, showAgents: false });
  assert.equal(client.preview('sleep').card.details, 'Using Real Model · High · Fast');
  assert.deepEqual(client.preview('chat').lines, ['1.2K tokens today', '2.5M tokens in 30 days']);
});

test('line two cycles every 20 seconds and skips empty or disabled entries', () => {
  const at = seconds => describe({ now: 1000 + seconds * 1000 }).state;
  assert.equal(at(0), '3 agents running');
  assert.equal(at(19), '3 agents running');
  assert.equal(at(20), '1.2K tokens today');
  assert.equal(at(40), '2.5M tokens in 30 days');
  assert.equal(at(60), '3 agents running');
  const settings = { ...presence.DEFAULTS, showAgents: false, showTokensToday: false };
  assert.equal(describe({ settings }).state, '2.5M tokens in 30 days');
  assert.equal(describe({ stats: null }).state, '');
  assert.equal(describe({ stats: { ...stats, tokensWeek: 5000 } }).largeText, 'Today 1.2K · 7 days 5K · 30 days 2.5M tokens');
});

test('small icon modes, button and timer', () => {
  const provider = { ...presence.DEFAULTS, smallIcon: 'provider' };
  assert.equal(describe({ settings: provider }).smallImage, 'provider-anthropic');
  assert.equal(describe({ settings: provider, context: { ...context, view: 'notes' } }).smallImage, 'section-notes');
  assert.equal(describe({ settings: { ...presence.DEFAULTS, smallIcon: 'off' } }).smallImage, '');
  const activity = presence.toActivity(describe());
  assert.deepEqual(activity.buttons, [{ label: 'Get Metis', url: 'https://metis.f1shy312.com' }]);
  assert.equal(activity.assets.large_image, 'https://metis.f1shy312.com/discord/v2/logo.png');
  assert.deepEqual(activity.timestamps, { start: 1000 });
  const bare = presence.toActivity(describe({ settings: { ...presence.DEFAULTS, showButton: false, showElapsed: false } }));
  assert.equal(bare.buttons, undefined);
  assert.equal(bare.timestamps, undefined);
});

test('renderer reports are reduced to known, non-identifying values', () => {
  const clean = presence.normalizeContext({
    view: 'secret project', provider: 'my-server.local', model: 'registry.internal:5000/team/llama', thinking: 'see https://private.example',
    fast: 'yes', title: 'Private chat', server: 'https://private.example', device: 'PC-01',
  });
  assert.deepEqual(clean, { view: 'chat', provider: '', model: 'llama', thinking: '', fast: false });
  assert.equal(presence.normalizeContext({ model: 'qwen@10.0.0.4' }).model, '');
  assert.deepEqual(presence.normalizeStats({ runningAgents: -1, tokensToday: '5', tokensWeek: 7.5, tokensMonth: 9 }),
    { runningAgents: 0, tokensToday: 0, tokensWeek: 0, tokensMonth: 9 });
});

test('settings default to off, ignore invalid values and persist', t => {
  const dir = sandbox();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'discord-presence.json');
  const options = { file, paths: [], timers: fakeTimers() };
  const first = presence.createDiscordPresence(options);
  assert.equal(first.getSettings().enabled, false);
  assert.equal(first.getSettings().applicationId, '1581282850584662029');
  first.setSettings({ showFast: false, smallIcon: 'nonsense', applicationId: 'abc', unknown: 1 });
  first.destroy();
  const second = presence.createDiscordPresence(options).getSettings();
  assert.equal(second.showFast, false);
  assert.equal(second.smallIcon, 'section');
  assert.equal(second.applicationId, '1581282850584662029');
  assert.equal(second.unknown, undefined);
  fs.writeFileSync(file, 'not json');
  assert.equal(presence.createDiscordPresence(options).getSettings().enabled, false);
});

test('connects over IPC, updates, reconnects after 30 seconds and clears when disabled', async t => {
  const dir = sandbox();
  const address = pipe(dir, 'discord-ipc-1');
  const discord = await fakeDiscord(address);
  const timers = fakeTimers();
  let clock = 1_000_000;
  const client = presence.createDiscordPresence({
    file: path.join(dir, 'settings.json'), paths: [pipe(dir, 'discord-ipc-0'), address], timers, now: () => clock, pid: 42,
  });
  t.after(async () => { client.destroy(); await discord.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  client.report('window', { context, stats });
  assert.equal(discord.frames.length, 0);
  client.setSettings({ enabled: true });
  await until(() => discord.activities().length === 1);
  assert.deepEqual(discord.frames[0], { opcode: 0, payload: { v: 1, client_id: '1581282850584662029' } });
  assert.equal(discord.frames[1].payload.args.pid, 42);
  assert.equal(discord.activities()[0].details, 'Using Claude Opus · High · Fast');
  assert.equal(discord.activities()[0].state, '3 agents running');
  await until(() => client.snapshot().status === 'connected');

  clock += 20_000;
  timers.intervals[0].run();
  await until(() => discord.activities().length === 2);
  assert.equal(discord.activities()[1].state, '1.2K tokens today');

  timers.intervals[0].run();
  client.report('window', { context: { ...context, view: 'notes' } });
  assert.equal(timers.timeouts.length, 1, 'rapid changes are rate limited');
  clock += 5_000;
  timers.timeouts.shift().run();
  await until(() => discord.activities().length === 3);
  assert.equal(discord.activities()[2].details, 'Writing notes');

  discord.hangUp();
  await until(() => timers.timeouts.some(timer => timer.delay === presence.RECONNECT_MS));
  assert.equal(client.snapshot().status, 'unavailable');
  clock += presence.RECONNECT_MS;
  timers.timeouts.shift().run();
  await until(() => discord.activities().length === 4);

  client.setSettings({ enabled: false });
  await until(() => discord.activities().length === 5);
  assert.equal(discord.activities()[4], undefined);
  assert.equal(client.snapshot().status, 'off');
  assert.equal(timers.intervals.length, 0);
});

test('the most recently used window drives the card', t => {
  const dir = sandbox();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const client = presence.createDiscordPresence({ file: path.join(dir, 'settings.json'), paths: [], timers: fakeTimers() });
  client.report('a', { context: { view: 'notes' } });
  client.report('b', { context: { view: 'calendar' } });
  assert.equal(client.snapshot().preview.details, 'Writing notes', 'a background window does not take over');
  client.focus('b');
  assert.equal(client.snapshot().preview.details, 'Planning the calendar');
  client.report('b', null);
  assert.equal(client.snapshot().preview.details, 'Writing notes');
  client.focus('c'); // focused while its page is still loading
  client.report('c', { context: { view: 'automations' } });
  assert.equal(client.snapshot().preview.details, 'Building automations');
});

test('an explicit null clears a stored chat or stats without touching the other', t => {
  const dir = sandbox();
  const client = presence.createDiscordPresence({ file: path.join(dir, 'settings.json'), paths: [], timers: fakeTimers() });
  t.after(() => { client.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
  client.report('a', { context, stats });
  assert.match(client.snapshot().preview.details, /Claude Opus/);
  client.report('a', { context: null });
  assert.equal(client.snapshot().preview.details, 'Using Metis');
  assert.equal(client.snapshot().preview.state, '3 agents running');
  client.report('a', { stats: null });
  assert.equal(client.snapshot().preview.state, '');
});
