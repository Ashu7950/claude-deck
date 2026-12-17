// Exposes a small, fixed API to the window (no Node access in the page).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('deck', {
  list: () => ipcRenderer.invoke('sessions:list'),
  start: (key, cols, rows) => ipcRenderer.invoke('pty:start', { key, cols, rows }),
  stop: (key) => ipcRenderer.invoke('pty:stop', { key }),
  write: (key, data) => ipcRenderer.send('pty:write', { key, data }),
  resize: (key, cols, rows) => ipcRenderer.send('pty:resize', { key, cols, rows }),
  saveList: (entries) => ipcRenderer.invoke('list:save', { entries }),
  info: () => ipcRenderer.invoke('app:info'),
  pin: (key) => ipcRenderer.invoke('session:pin', { key }),
  create: (title, dir) => ipcRenderer.invoke('session:create', { title, dir }),
  pickFolder: (start) => ipcRenderer.invoke('folder:pick', { start }),
  onData: (fn) => ipcRenderer.on('pty:data', (_e, m) => fn(m)),
  onExit: (fn) => ipcRenderer.on('pty:exit', (_e, m) => fn(m)),
  onStarted: (fn) => ipcRenderer.on('pty:started', (_e, m) => fn(m)),
});
