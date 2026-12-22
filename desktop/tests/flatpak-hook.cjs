// Runs inside the installed Flatpak under zypak-wrapper (see flatpak-start.sh) and
// waits for a real key press sent from the host.
const { createFlatpakHook } = require('/app/lib/ai.metis.remoteclient/resources/app.asar/src/main/flatpak-hook.cjs');
const { uIOhook, UiohookKey } = createFlatpakHook();
const finish = (code, text) => { console.log(text); uIOhook.stop(); process.exit(code); };
uIOhook.on('failed', cause => finish(1, cause.message));
uIOhook.on('keydown', event => { if (event.keycode === UiohookKey.M) finish(0, 'FLATPAK_HOOK_OK'); });
uIOhook.start();
setTimeout(() => finish(1, 'The Flatpak keyboard hook received no key.'), 20_000);
