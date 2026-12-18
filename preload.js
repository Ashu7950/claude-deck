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
  notify: (key, title, body) => ipcRenderer.send('notify', { key, title, body }),
  attention: (count) => ipcRenderer.send('attention', { count }),
  quit: () => ipcRenderer.send('app:quit'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  onFocusSession: (fn) => ipcRenderer.on('focus-session', (_e, m) => fn(m)),
  gitStatus: (dirs) => ipcRenderer.invoke('git:status', { dirs }),
  usage: (keys) => ipcRenderer.invoke('session:usage', { keys }),
  getPrompts: () => ipcRenderer.invoke('prompts:get'),
  savePrompts: (prompts) => ipcRenderer.invoke('prompts:save', { prompts }),
  pin: (key) => ipcRenderer.invoke('session:pin', { key }),
  create: (title, dir, account) => ipcRenderer.invoke('session:create', { title, dir, account }),
  pickFolder: (start) => ipcRenderer.invoke('folder:pick', { start }),
  onData: (fn) => ipcRenderer.on('pty:data', (_e, m) => fn(m)),
  onExit: (fn) => ipcRenderer.on('pty:exit', (_e, m) => fn(m)),
  onStarted: (fn) => ipcRenderer.on('pty:started', (_e, m) => fn(m)),
});
