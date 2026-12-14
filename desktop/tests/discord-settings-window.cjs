// Run inside Electron: the app's own Discord settings window, with a local fake Discord.
const { app, BrowserWindow, ipcMain } = require('electron');
app.disableHardwareAcceleration();
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const presence = require('../src/main/discord-presence.cjs');
const { createDiscordWindow } = require('../src/main/discord-window.cjs');
const testData = fs.mkdtempSync(path.join(os.tmpdir(), 'metis-discord-window-'));
app.setPath('userData', testData);
const timeout = setTimeout(() => { console.error('WINDOW_TIMEOUT'); app.exit(1); }, 90000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) {
  const end = Date.now() + 15000;
  while (!(await check())) { if (Date.now() > end) throw new Error('Timed out: ' + label); await pause(100); }
}
async function main() {
  await app.whenReady();
  app.on('window-all-closed', () => {});
  const address = process.platform === 'win32' ? '\\\\?\\pipe\\metis-window-' + process.pid : path.join(testData, 'discord-ipc-0');
  const activities = [];
  const discord = net.createServer(socket => {
    socket.on('error', () => {});
    socket.on('data', presence.createDecoder((opcode, payload) => {
      if (opcode === 0) socket.write(presence.encode(1, { cmd: 'DISPATCH', evt: 'READY', data: {} }));
      else if (payload.cmd === 'SET_ACTIVITY') activities.push(payload.args.activity);
    }));
  });
  discord.listen(address); await once(discord, 'listening');
  const file = path.join(testData, 'discord-presence.json');
  // Short rate limit so the test can watch each change arrive.
  let clock = Date.now();
  const client = presence.createDiscordPresence({ file, paths: [address], now: () => (clock += 10_000) });
  client.report('page', { context: { view: 'chat', provider: 'claude-code', model: 'Claude Opus', thinking: 'High', fast: true },
    stats: { runningAgents: 2, tokensToday: 1500, tokensWeek: 9000, tokensMonth: 40000 } });
  const settingsWindow = createDiscordWindow({ BrowserWindow, ipcMain, presence: () => client, root: path.join(__dirname, '..') });
  const window = settingsWindow.open();
  assert.equal(settingsWindow.open(), window, 'a second request focuses the same window');
  await once(window, 'ready-to-show');
  const page = window.webContents;
  const run = source => page.executeJavaScript(source);
  const text = id => run(`document.getElementById(${JSON.stringify(id)}).textContent`);
  const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  await until(async () => (await text('details')) === 'Using Claude Opus · High · Fast', 'first render');
  assert.equal(await run("document.getElementById('enabled').checked"), false);
  assert.equal(activities.length, 0, 'nothing is sent while off');

  await click('#enabled');
  await until(() => activities.at(-1)?.details === 'Using Claude Opus · High · Fast', 'enabled');
  const expect = async (selector, check, label) => {
    await click(selector);
    await until(() => activities.at(-1) && check(activities.at(-1)), label);
  };
  await expect('[data-key="showFast"]', a => a.details === 'Using Claude Opus · High', 'fast off');
  await expect('[data-key="showThinking"]', a => a.details === 'Using Claude Opus', 'thinking off');
  await expect('[data-key="showModel"]', a => a.details === 'Chatting', 'model off');
  await expect('[data-key="showElapsed"]', a => !a.timestamps, 'timer off');
  await expect('[data-key="showButton"]', a => !a.buttons, 'button off');
  await expect('[data-icon="provider"]', a => a.assets.small_image.endsWith('provider-anthropic.png'), 'provider icon');
  await expect('[data-icon="off"]', a => !a.assets.small_image, 'icon off');
  for (const key of ['showAgents', 'showTokensToday', 'showTokensWeek', 'showTokensMonth']) await click(`[data-key="${key}"]`);
  await until(() => activities.at(-1) && !activities.at(-1).state, 'second line off');
  await click('[data-key="showAgents"]');
  await until(() => activities.at(-1).state === '2 agents running', 'agents on');

  // The preview-state switch changes only the preview, never the real status.
  const sent = activities.length;
  for (const [state, details] of [['notes', 'Writing notes'], ['calendar', 'Planning the calendar'], ['automations', 'Building automations'], ['sleep', 'Sleep mode active']]) {
    await click(`[data-state="${state}"]`);
    await until(async () => (await text('details')) === details, state);
  }
  assert.equal(await text('state'), '');
  await click('[data-key="sleepMode"]');
  await until(async () => (await text('details')) === 'Chatting', 'sleep mode off keeps the activity');
  assert.match(await text('note'), /Sleep mode is off/);
  await click('[data-state="notes"]');
  await click('[data-key="showSectionNames"]');
  await until(async () => (await text('details')) === 'Using Metis', 'section names off');
  assert.ok(activities.length >= sent);

  await run("const i=document.getElementById('application-id'); i.value='abc'; i.dispatchEvent(new Event('input')); i.dispatchEvent(new Event('change'))");
  assert.match(await text('application-id-hint'), /17 to 20 digits/);
  assert.equal(client.getSettings().applicationId, presence.DEFAULT_APPLICATION_ID);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), client.getSettings(), 'one stored source of truth');

  // Another window loading a different page may not read or change the settings.
  const other = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, '..', 'src', 'main', 'discord-window-preload.cjs'), sandbox: true } });
  await other.loadURL('data:text/html,<p>other</p>');
  await assert.rejects(other.webContents.executeJavaScript('metisDiscord.set({ enabled: false })'), /Access denied/);
  assert.equal(client.getSettings().enabled, true);
  other.destroy();

  window.close();
  await until(() => settingsWindow.getWindow() === null, 'closed');
  client.destroy(); discord.close();
  console.log('DISCORD_SETTINGS_WINDOW_OK');
}
main().then(() => { clearTimeout(timeout); app.exit(0); }).catch(error => { console.error(error); clearTimeout(timeout); app.exit(1); });
