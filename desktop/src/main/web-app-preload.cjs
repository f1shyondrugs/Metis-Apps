const { contextBridge, ipcRenderer } = require('electron');

// Narrow local presentation/startup/update controls; device commands and credentials stay private.
// The tray can ask for Discord settings before the web app has mounted its listener.
const discordSettingsListeners = new Set();
let discordSettingsRequested = false;
if (process.isMainFrame) ipcRenderer.on?.('desktop:open-discord-settings', () => {
  if (!discordSettingsListeners.size) discordSettingsRequested = true;
  for (const listener of discordSettingsListeners) listener();
});
if (process.isMainFrame) contextBridge.exposeInMainWorld('metisApp', Object.freeze({
  openDeviceSettings: () => ipcRenderer.invoke('desktop:open-device-settings'),
  setOverlayCaptureHidden: value => ipcRenderer.invoke('desktop:set-capture-hidden', value),
  setAutostart: value => ipcRenderer.invoke('desktop:set-autostart', value),
  onFilesDropped: callback => {
    if (typeof callback !== 'function') throw new TypeError('Expected callback');
    const listener=(_event,payload)=>callback(payload);
    ipcRenderer.on('desktop:files-dropped',listener);
    return ()=>ipcRenderer.removeListener('desktop:files-dropped',listener);
  },
  checkUpdates: () => ipcRenderer.invoke('desktop:check-updates'),
  deviceState: () => ipcRenderer.invoke('desktop:device-state'),
  onboardingContext: () => ipcRenderer.invoke('desktop:onboarding-context'),
  openServerSettings: () => ipcRenderer.invoke('desktop:open-server-settings'),
  requestDesktopPermissions: () => ipcRenderer.invoke('desktop:request-desktop-permissions'),
  setShortcuts: value => ipcRenderer.invoke('desktop:shortcuts', value),
  setShortcutCapture: value => ipcRenderer.invoke('desktop:shortcut-capture', value),
  openAssistant: () => ipcRenderer.invoke('desktop:assistant'),
  setPresence: value => ipcRenderer.invoke('desktop:presence', value),
  discordSettings: () => ipcRenderer.invoke('desktop:discord-settings'),
  setDiscordSettings: value => ipcRenderer.invoke('desktop:set-discord-settings', value),
  onOpenDiscordSettings: callback => {
    if (typeof callback !== 'function') throw new TypeError('Expected callback');
    const listener = () => callback();
    discordSettingsListeners.add(listener);
    if (discordSettingsRequested) { discordSettingsRequested = false; listener(); }
    return () => discordSettingsListeners.delete(listener);
  },
}));
