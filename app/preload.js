'use strict';
// The only door between the page and the core: one call into the panel, two file pickers and
// the place a clicked notification points at,
// nothing else from Node.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('memokuly', {
  call: (route, body) => ipcRenderer.invoke('memokuly:call', route, body),
  pickFolder: () => ipcRenderer.invoke('memokuly:pick-folder'),
  pickMedia: () => ipcRenderer.invoke('memokuly:pick-media'),
  onGoto: (fn) => ipcRenderer.on('memokuly:goto', (event, where) => fn(where)),
});
