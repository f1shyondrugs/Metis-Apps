// The Discord status settings window. It is part of the app, so it works with any Metis server.
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const STATES = new Set(['chat', 'notes', 'calendar', 'automations', 'sleep']);

function createDiscordWindow({ BrowserWindow, ipcMain, presence, root, icon }) {
  let window = null;
  const page = path.join(root, 'ui', 'discord.html');
  const url = pathToFileURL(page).href;

  function handle(channel, handler) {
    ipcMain.handle(channel, (event, ...args) => {
      const contents = window && !window.isDestroyed() ? window.webContents : null;
      if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
          event.senderFrame.url !== url) throw new Error('Access denied.');
      const client = presence();
      if (!client) throw new Error('Discord status is unavailable.');
      return handler(client, ...args);
    });
  }
  const preview = (client, state) => client.preview(STATES.has(state) ? state : 'chat');
  handle('discord-window:preview', preview);
  handle('discord-window:set', (client, patch, state) => {
    client.setSettings(patch);
    return preview(client, state);
  });

  function open() {
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      return window;
    }
    window = new BrowserWindow({
      width: 600, height: 920, minWidth: 390, minHeight: 540, show: false,
      title: 'Metis — Discord status', backgroundColor: '#000000', autoHideMenuBar: true,
      ...(icon ? { icon } : {}),
      webPreferences: {
        preload: path.join(__dirname, 'discord-window-preload.cjs'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    if (process.platform !== 'darwin') window.setMenu(null);
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.once('ready-to-show', () => { window?.show(); window?.focus(); });
    window.on('closed', () => { window = null; });
    void window.loadFile(page);
    return window;
  }

  return { open, getWindow: () => window };
}

module.exports = { createDiscordWindow };
