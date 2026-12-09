'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function on(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('xunji', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  getPaths: () => ipcRenderer.invoke('paths:get'),
  saveConfig: (patch) => ipcRenderer.invoke('config:save', patch),

  detectAgents: () => ipcRenderer.invoke('agents:detect'),
  pickAgentInstallDir: (type) => ipcRenderer.invoke('agents:pick-install-dir', type),
  installAgent: (payload) => ipcRenderer.invoke('agents:install', payload),
  saveAgent: (agent) => ipcRenderer.invoke('agents:save', agent),
  deleteAgent: (id) => ipcRenderer.invoke('agents:delete', id),
  activateAgent: (id) => ipcRenderer.invoke('agents:activate', id),
  testAgent: (id) => ipcRenderer.invoke('agents:test', id),

  pickProject: () => ipcRenderer.invoke('project:pick'),
  openProject: (root) => ipcRenderer.invoke('project:open', root),
  recentProjects: () => ipcRenderer.invoke('project:recent'),
  cloneProject: (payload) => ipcRenderer.invoke('project:clone', payload),
  detectProject: (root) => ipcRenderer.invoke('project:detect', root),

  getTree: (root) => ipcRenderer.invoke('fs:tree', root),
  readFile: (root, file) => ipcRenderer.invoke('fs:read', { root, file }),

  daemonStatus: (port) => ipcRenderer.invoke('daemon:status', port),
  daemonStart: (payload) => ipcRenderer.invoke('daemon:start', payload),
  daemonStop: () => ipcRenderer.invoke('daemon:stop'),
  daemonLogs: () => ipcRenderer.invoke('daemon:logs'),
  setWorkspace: (payload) => ipcRenderer.invoke('daemon:workspace', payload),
  exportTrace: (payload) => ipcRenderer.invoke('daemon:export', payload),

  integrationStart: (payload) => ipcRenderer.invoke('integration:start', payload),
  integrationStop: () => ipcRenderer.invoke('integration:stop'),
  integrationStatus: () => ipcRenderer.invoke('integration:status'),
  integrationLangStart: (id) => ipcRenderer.invoke('integration:lang-start', id),
  integrationLangStop: (id) => ipcRenderer.invoke('integration:lang-stop', id),
  integrationScanBackend: () => ipcRenderer.invoke('integration:scan-backend'),
  integrationInstallFrontend: () => ipcRenderer.invoke('integration:install-frontend'),
  onIntegrationEvent: (callback) => on('integration:event', callback),

  aiChat: (payload) => ipcRenderer.invoke('ai:chat', payload),
  aiAbort: (requestId) => ipcRenderer.send('ai:abort', requestId),
  aiTest: (payload) => ipcRenderer.invoke('ai:test', payload),

  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  showItem: (file) => ipcRenderer.invoke('shell:showItem', file),
  openPath: (target) => ipcRenderer.invoke('shell:openPath', target),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),

  onAiEvent: (callback) => on('ai:event', callback),
  onDaemonLog: (callback) => on('daemon:log', callback),
  onCloneProgress: (callback) => on('clone:progress', callback)
});
