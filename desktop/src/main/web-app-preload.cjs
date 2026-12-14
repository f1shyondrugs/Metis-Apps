const { contextBridge, ipcRenderer } = require('electron');

// Narrow local presentation/startup/update controls; device commands and credentials stay private.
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
  deviceLogs: () => ipcRenderer.invoke('desktop:device-logs'),
  onboardingContext: () => ipcRenderer.invoke('desktop:onboarding-context'),
  openServerSettings: () => ipcRenderer.invoke('desktop:open-server-settings'),
  requestDesktopPermissions: () => ipcRenderer.invoke('desktop:request-desktop-permissions'),
  setShortcuts: value => ipcRenderer.invoke('desktop:shortcuts', value),
  setShortcutCapture: value => ipcRenderer.invoke('desktop:shortcut-capture', value),
  openAssistant: () => ipcRenderer.invoke('desktop:assistant'),
  setPresence: value => ipcRenderer.invoke('desktop:presence', value),
  discordSettings: () => ipcRenderer.invoke('desktop:discord-settings'),
  setDiscordSettings: value => ipcRenderer.invoke('desktop:set-discord-settings', value),
  openDiscordSettings: () => ipcRenderer.invoke('desktop:open-discord-settings'),
}));
