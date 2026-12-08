const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('consentAPI', {
  getState: () => ipcRenderer.invoke('consent:get-state'),
  checkAndStart: (agreed) => ipcRenderer.invoke('consent:check-and-start', { agreed: Boolean(agreed) }),
  recheck: () => ipcRenderer.invoke('consent:recheck'),
  retryQueuedLogs: () => ipcRenderer.invoke('consent:retry-queued-logs'),
  openExternalUrl: (url) => ipcRenderer.invoke('consent:open-external', { url }),
  onStateChange: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('consent:state', handler);
    return () => ipcRenderer.removeListener('consent:state', handler);
  },
});
