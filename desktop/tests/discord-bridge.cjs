// Run inside Electron: web page -> preload -> window handler -> Discord module -> IPC frames.
// The page server and the Discord client are both local fakes.
const { app } = require('electron');
app.disableHardwareAcceleration();
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createDesktop } = require('../src/main/web-window.cjs');
const presence = require('../src/main/discord-presence.cjs');
const testData = fs.mkdtempSync(path.join(os.tmpdir(), 'metis-discord-bridge-'));
app.setPath('userData', testData);
app.setName('Metis AI Test');
const timeout = setTimeout(() => { console.error('BRIDGE_TIMEOUT'); app.exit(1); }, 60000);
async function waitFor(predicate) {
  const end = Date.now() + 15000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('Discord did not receive the expected activity');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
async function main() {
  await app.whenReady();
  const address = process.platform === 'win32' ? '\\\\?\\pipe\\metis-bridge-' + process.pid : path.join(testData, 'discord-ipc-0');
  const activities = [];
  const discord = net.createServer(socket => {
    socket.on('error', () => {});
    socket.on('data', presence.createDecoder((opcode, payload) => {
      if (opcode === 0) socket.write(presence.encode(1, { cmd: 'DISPATCH', evt: 'READY', data: {} }));
      else if (payload.cmd === 'SET_ACTIVITY') activities.push(payload.args.activity);
    }));
  });
  discord.listen(address); await once(discord, 'listening');
  const fixture = http.createServer((request, response) => {
    if (require('./metis-server-fixture.cjs').replyMetisVersion(request, response)) return;
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<!doctype html><title>Metis fixture</title>');
  });
  fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening');
  const url = 'http://127.0.0.1:' + fixture.address().port + '/';
  fs.writeFileSync(path.join(testData, 'server.json'), JSON.stringify({ url }));
  const file = path.join(testData, 'discord-presence.json');
  fs.writeFileSync(file, JSON.stringify({ enabled: true }));
  const client = presence.createDiscordPresence({ file, paths: [address] });
  const desktop = await createDesktop({
    onPresence: (workspace, value) => client.report(workspace, value),
    onPresenceFocus: workspace => client.focus(workspace),
  });
  await desktop.initialLoad;
  const page = desktop.getView().webContents;

  await waitFor(() => activities.length === 1);
  assert.equal(activities[0].details, 'Using Metis', 'a page that reports nothing (an older web app) gets the plain card');
  assert.equal(activities[0].state, undefined);

  // The same two calls useDiscordPresence and reportDiscordStats make.
  await page.executeJavaScript(`Promise.all([
    metisApp.setPresence({ context: { view: 'chat', provider: 'claude-code', model: 'Claude Opus', thinking: 'High', fast: true } }),
    metisApp.setPresence({ stats: { runningAgents: 2, tokensToday: 1500, tokensWeek: 0, tokensMonth: 0 } }),
  ])`);
  await waitFor(() => activities.at(-1)?.details === 'Using Claude Opus · High · Fast');
  assert.equal(activities.at(-1).state, '2 agents running');
  assert.equal(activities.at(-1).assets.large_image, presence.IMAGE_BASE + 'logo.png');
  console.log('DISCORD_ACTIVITY', JSON.stringify(activities.at(-1)));

  client.destroy();
  { const closed = once(desktop.win, 'closed'); desktop.win.close(); await closed; }
  fixture.close(); discord.close();
  console.log('DISCORD_BRIDGE_OK');
}
main().then(() => { clearTimeout(timeout); app.exit(0); }).catch(error => { console.error(error); clearTimeout(timeout); app.exit(1); });
