// Flatpak's zypak preloads access(), which calls dlsym() every time. uiohook's
// library constructor opens an X11 connection on a second thread while dlopen()
// holds the loader lock, so loading it in the main process deadlocks the app.
// Run the hook in a plain Node child without that preload instead. zypak adds the
// preload again when it sees its own executable started, hence the detour via env.
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const FORWARDED = ['keydown', 'keyup', 'mousedown'];

function createFlatpakHook({ start = spawn, env = process.env } = {}) {
  const uIOhook = new EventEmitter(), UiohookKey = {};
  let child = null;
  uIOhook.start = () => {
    if (child) return;
    const { LD_PRELOAD, ...clean } = env;
    const current = child = start('/usr/bin/env', [process.execPath, __filename], { env: { ...clean, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const failed = cause => { if (child !== current) return; child = null; uIOhook.emit('failed', cause); };
    current.on('message', message => {
      if (child !== current) return;
      if (message.keys) Object.assign(UiohookKey, message.keys);
      else if (FORWARDED.includes(message.name)) uIOhook.emit(message.name, message.event);
    });
    current.once('error', failed);
    current.once('exit', code => failed(new Error(`Keyboard hook process ended with code ${code}.`)));
  };
  uIOhook.stop = () => { const current = child; child = null; current?.kill(); };
  return { uIOhook, UiohookKey };
}

if (require.main === module) {
  const { uIOhook, UiohookKey } = require('uiohook-napi');
  process.once('disconnect', () => process.exit(0));
  process.send({ keys: UiohookKey });
  for (const name of FORWARDED) uIOhook.on(name, event => process.send({ name, event }));
  uIOhook.start();
}

module.exports = { createFlatpakHook };
