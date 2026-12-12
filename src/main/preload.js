'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (fn) => {
  const h = (e, payload) => fn(payload);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  pickDir: () => ipcRenderer.invoke('dialog:pickDir'),
  sniff: (url, visible) => ipcRenderer.invoke('sniff:start', url, visible),
  stopSniff: () => ipcRenderer.invoke('sniff:stop'),
  download: (items, folder) => ipcRenderer.invoke('dl:start', items, folder),
  findExisting: (folder, items) => ipcRenderer.invoke('fs:existing', folder, items),
  cancel: (id) => ipcRenderer.invoke('dl:cancel', id),
  cancelAll: () => ipcRenderer.invoke('dl:cancelAll'),
  openDir: (folder) => ipcRenderer.invoke('shell:openDir', folder),
  showItem: (p) => ipcRenderer.invoke('shell:showItem', p),
  onItem: on('sniff:item'),
  onRemove: on('sniff:remove'),
  onState: on('sniff:state'),
  onDownloads: on('dl:update'),
  onTheme: on('theme'),
  onSettings: on('settings'),
  newWindow: () => ipcRenderer.invoke('window:new'),
});
