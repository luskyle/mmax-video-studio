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
  createWorkspace: name => ipcRenderer.invoke('workspace:create', name),
  openWorkspace: () => ipcRenderer.invoke('workspace:open'),
  saveSettings: settings => ipcRenderer.invoke('workspace:settings', settings),
  newScene: () => ipcRenderer.invoke('scene:new'),
  resetScene: id => ipcRenderer.invoke('scene:reset', id),
  start: (prompt, settings) => ipcRenderer.invoke('generation:start', prompt, settings),
  cancelGeneration: id => ipcRenderer.invoke('generation:cancel', id),
  recordMenu: id => ipcRenderer.invoke('generation:menu', id),
  video: id => ipcRenderer.invoke('generation:video', id),
  show: (id, type) => ipcRenderer.invoke('generation:show', id, type),
  onEvent: callback => ipcRenderer.on('generation:event', (_event, data) => callback(data))
});
