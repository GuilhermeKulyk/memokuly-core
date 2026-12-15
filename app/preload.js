'use strict';
// The only door between the page and the core: two functions, nothing else from Node.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('memokuly', {
  call: (route, body) => ipcRenderer.invoke('memokuly:call', route, body),
  pickFolder: () => ipcRenderer.invoke('memokuly:pick-folder'),
});
