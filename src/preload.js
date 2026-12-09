'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mmax', {
  state: () => ipcRenderer.invoke('state'),
  assistantOptions: () => ipcRenderer.invoke('assistant:options'),
  saveAssistant: options => ipcRenderer.invoke('assistant:save', options),
  checkAssistant: () => ipcRenderer.invoke('assistant:check'),
  chat: input => ipcRenderer.invoke('assistant:chat', input),
  clearChat: () => ipcRenderer.invoke('assistant:clear'),
  onAssistantEvent: callback => ipcRenderer.on('assistant:event', (_event, data) => callback(data)),
  modelStatus: () => ipcRenderer.invoke('model:status'),
  chooseModel: () => ipcRenderer.invoke('model:choose'),
  saveModel: options => ipcRenderer.invoke('model:save', options),
  deploymentOperation: (action, options) => ipcRenderer.invoke('model:operation', action, options),
  deploymentStatus: () => ipcRenderer.invoke('model:operation-status'),
  showDeploymentFile: target => ipcRenderer.invoke('model:show', target),
  onDeploymentEvent: callback => ipcRenderer.on('deployment:event', (_event, data) => callback(data)),
  openSettings: () => ipcRenderer.invoke('page:settings'),
  openHome: () => ipcRenderer.invoke('page:home'),
  directoryRoot: choose => ipcRenderer.invoke('directories:root', choose),
  listDirectories: directory => ipcRenderer.invoke('directories:list', directory),
  createDirectory: (parent, name) => ipcRenderer.invoke('directories:create', parent, name),
  openDirectory: directory => ipcRenderer.invoke('directories:open', directory),
  deleteDirectory: directory => ipcRenderer.invoke('directories:delete', directory),
  saveSettings: settings => ipcRenderer.invoke('workspace:settings', settings),
  saveCanvas: (root, canvas) => ipcRenderer.invoke('canvas:save', root, canvas),
  exportVideos: () => ipcRenderer.invoke('canvas:export'),
  resetScene: id => ipcRenderer.invoke('scene:reset', id),
  start: (prompt, settings, sourceId) => ipcRenderer.invoke('generation:start', prompt, settings, sourceId),
  cancelGeneration: id => ipcRenderer.invoke('generation:cancel', id),
  recordMenu: id => ipcRenderer.invoke('generation:menu', id),
  video: id => ipcRenderer.invoke('generation:video', id),
  show: (id, type) => ipcRenderer.invoke('generation:show', id, type),
  onEvent: callback => ipcRenderer.on('generation:event', (_event, data) => callback(data))
});
