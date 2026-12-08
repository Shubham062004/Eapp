const { contextBridge, ipcRenderer } = require('electron');

const VALID_STATES = new Set(['gate', 'active', 'paused', 'submitted', 'aborted']);

/**
 * Minimal, validated desktop bridge exposed to the whitelisted ExamPro web
 * frontend when running inside the ExamPro Electron shell.
 *
 * Security boundaries:
 *  - contextIsolation: true, nodeIntegration: false, sandbox: true
 *  - No raw ipcRenderer, fs, child_process, os, or remote access exposed
 *  - Every IPC invocation validates arguments here and again in main.js
 */
contextBridge.exposeInMainWorld('examDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  consumeLaunchAuth: () => ipcRenderer.invoke('desktop:consume-launch-auth'),
  getVersion: () => ipcRenderer.invoke('desktop:get-version'),
  getSystemInfo: () => ipcRenderer.invoke('desktop:get-system-info'),
  checkReadiness: () => ipcRenderer.invoke('desktop:check-readiness'),
  getDisplayState: () => ipcRenderer.invoke('desktop:get-display-state'),
  enterFullscreen: () => ipcRenderer.invoke('desktop:enter-fullscreen'),
  exitFullscreen: () => ipcRenderer.invoke('desktop:exit-fullscreen'),
  captureViolationScreenshot: () => ipcRenderer.invoke('desktop:capture-screenshot'),
  notifyExamState: (payload) => {
    const safeState =
      payload && typeof payload === 'object' && VALID_STATES.has(payload.state)
        ? payload.state
        : 'gate';
    const safe = {
      state: safeState,
      assignmentId: typeof payload?.assignmentId === 'string' ? payload.assignmentId.slice(0, 64) : '',
      captureOnViolation: payload?.captureOnViolation === true,
      sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId.slice(0, 64) : '',
    };
    return ipcRenderer.invoke('desktop:exam-state', safe);
  },
  flushTelemetry: (reason = 'manual') =>
    ipcRenderer.invoke('desktop:flush-telemetry', {
      reason: typeof reason === 'string' ? reason.slice(0, 60) : 'manual',
    }),
  onProctorEvent: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => {
      if (payload && typeof payload === 'object') callback(payload);
    };
    ipcRenderer.on('desktop:proctor-event', handler);
    return () => ipcRenderer.removeListener('desktop:proctor-event', handler);
  },
  onDisplayChange: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => {
      if (payload && typeof payload === 'object') callback(payload);
    };
    ipcRenderer.on('desktop:display-change', handler);
    return () => ipcRenderer.removeListener('desktop:display-change', handler);
  },
}));
