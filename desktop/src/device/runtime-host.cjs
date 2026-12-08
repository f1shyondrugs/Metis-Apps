// Runs only as an Electron utility process. Pairing data arrives over private IPC.
const { pathToFileURL } = require('node:url');
const path = require('node:path');
let runtime;
let capabilities = {};
let sequence = 0;
const pending = new Map();
function request(type, value) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(Error('Desktop app did not acknowledge ' + type)); }, value?.type === 'hyprland_request' ? 55000 : value?.type === 'mac_computer_use' ? 35000 : 10000);
    pending.set(id, { resolve, reject, timer });
    process.parentPort.postMessage({ type, id, value });
  });
}
process.parentPort.on('message', async ({ data }) => {
  try {
    if (data.type === 'reply') {
      const item = pending.get(data.id);
      if (item) { pending.delete(data.id); clearTimeout(item.timer); data.error ? item.reject(Error(data.error)) : item.resolve(data.value); }
    } else if (data.type === 'capabilities') capabilities = data.value;
    else if (data.type === 'cancel') runtime?.cancelComputerUse();
    else if (data.type === 'start' && !runtime) {
      if(!['admin','user'].includes(data.config?.permissionMode))throw Error('Invalid device access mode.');
      if(process.platform==='win32'){
        const actual=require('../main/windows-token-identity.cjs').currentTokenIdentity().elevated;
        process.parentPort.postMessage({type:'event',value:{type:'device_access',elevation:actual?'administrator':'user'}});
        if(actual!==(data.config?.permissionMode==='admin'))throw Error('Device process Windows rights do not match the pairing mode. Restart Metis with the matching Windows rights.');
      }
      capabilities = data.capabilities;
      const { startRemoteClient } = await import(pathToFileURL(path.join(__dirname, '../../client.mjs')).href);
      runtime = startRemoteClient({
        config: data.config, configPath: data.configPath,
        hyprlandCapabilities: () => capabilities.hyprlandCapabilities,
        hyprlandHost: () => capabilities.hyprlandHost === true,
        desktopGuiAvailable: () => capabilities.desktopAvailable === true,
        nativeNotificationsAvailable: () => capabilities.nativeNotifications === true,
        overlayAnnotationsAvailable: () => capabilities.overlayAnnotations === true,
        showNotification: value => request('notification', value),
        // High runtime never writes logs/dedupe files through a Medium-owned path.
        // Notification persistence remains in the normal desktop process.
        logEvent: data.presentationOwned ? () => {} : undefined,
        receiveNotification: data.presentationOwned ? value => request('notification-message', value) : undefined,
        onEvent: value => ['computer_use','desktop_overlay','mac_computer_use','hyprland_request'].includes(value.type)
          ? request('event', value)
          : process.parentPort.postMessage({ type: 'event', value })
      });
    }
  } catch (error) {
    process.parentPort.postMessage({ type: 'event', value: { type: 'connection', status: 'error', error: error.message } });
  }
});
