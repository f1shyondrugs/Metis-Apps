const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('metisDiscord', Object.freeze({
  preview: state => ipcRenderer.invoke('discord-window:preview', state),
  set: (patch, state) => ipcRenderer.invoke('discord-window:set', patch, state),
}));
