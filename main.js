const {
  app,
  BrowserWindow,
  ipcMain,
  powerMonitor,
  screen,
  dialog,
  shell,
  desktopCapturer,
  session,
  safeStorage,
} = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const si = require('systeminformation');
const activeWin = require('active-win');

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const APP_VERSION = app.getVersion() || '1.1.1';
const APP_DISPLAY_NAME = 'Coding Gita Exam Portal';
const APP_ICON_PATH = path.join(__dirname, 'assets', 'icon.png');
const PROTOCOL_SCHEME = 'exampro';
const KIOSK_ON_START = true; // set to true for real exam lockdown; false for local debugging
const AUTO_KILL_DURING_EXAM = true; // set to true to force-close blacklisted apps during active exam
const TELEMETRY_FLUSH_MS = 12000;
const PROCESS_POLL_MS = 12000;
const FOCUS_CONFIRM_MS = 1500;
const IDLE_SCREEN_OFF_SECONDS = 60;
const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

const PRODUCTION_PORTAL_URL = 'https://exam.codinggita.in';
const PRODUCTION_API_BASE = 'https://examcgbackend.codinggita.in/api';

const DEFAULT_ALLOWED_ORIGINS = [
  'https://exam.codinggita.in',
  'https://examcgbackend.codinggita.in',
  'https://cg-test-app.vercel.app',
  'https://cg-test-app-dev.vercel.app',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

const PKG_METADATA = (() => {
  try {
    return require('./package.json');
  } catch {
    return {};
  }
})();

function readConfigValue(key) {
  const envVal = process.env[key];
  if (typeof envVal === 'string' && envVal.trim()) return envVal.trim();
  const buildVal = PKG_METADATA?.[key];
  if (typeof buildVal === 'string' && buildVal.trim()) return buildVal.trim();
  return '';
}

const DEFAULT_PORTAL_URL = readConfigValue('EXAMPRO_PORTAL_URL') || PRODUCTION_PORTAL_URL;
const DEFAULT_API_BASE = readConfigValue('EXAMPRO_API') || PRODUCTION_API_BASE;

const REMOTE_OR_BLOCKED_APPS = [
  'teamviewer', 'anydesk', 'zoom', 'obs', 'discord', 'skype', 'parsec',
  'chrome remote', 'rustdesk', 'vnc', 'logmein', 'splashtop', 'remotely',
  'remote desktop', 'vmware', 'virtualbox', 'parallels', 'qemu', 'hyper-v',
  'wireshark', 'fiddler', 'cheatengine',
];

const SUSPICIOUS_SERVICES = ['TeamViewer', 'AnyDesk', 'ZoomCptService'];

function getDataPaths() {
  const userData = app.getPath('userData');
  const queueDir = path.join(userData, 'telemetry-queue');
  fs.mkdirSync(queueDir, { recursive: true });
  return { queueDir };
}

function isLocalHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function normalizeOrigins(values) {
  return values
    .map((u) => {
      try {
        const parsed = new URL(String(u).trim());
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
        return parsed.origin;
      } catch {
        return '';
      }
    })
    .filter(Boolean);
}

function getRawAllowedOriginsConfig() {
  return readConfigValue('EAPP_ALLOWED_ORIGINS') || readConfigValue('EXAMPRO_ALLOWED_ORIGINS');
}

function getWhitelistedOrigins() {
  const rawAllowed = getRawAllowedOriginsConfig();
  const baseList = rawAllowed ? rawAllowed.split(',') : DEFAULT_ALLOWED_ORIGINS;
  const configured = [
    ...baseList,
    readConfigValue('EXAMPRO_PORTAL_URL'),
    readConfigValue('EXAMPRO_API'),
  ];
  return new Set(normalizeOrigins(configured));
}

function isAllowedOrigin(origin) {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (!getRawAllowedOriginsConfig() && isLocalHostname(u.hostname)) {
      return true;
    }
    return getWhitelistedOrigins().has(u.origin);
  } catch {
    return false;
  }
}

function resolvePortalOriginForApi(apiBaseUrl) {
  const envPortal = typeof process.env.EXAMPRO_PORTAL_URL === 'string'
    ? process.env.EXAMPRO_PORTAL_URL.trim()
    : '';
  if (envPortal && isAllowedOrigin(envPortal)) {
    return new URL(envPortal).origin;
  }
  try {
    const apiUrl = new URL(apiBaseUrl);
    if (isLocalHostname(apiUrl.hostname)) {
      return `${apiUrl.protocol}//${apiUrl.hostname}:5173`;
    }
  } catch { /* fall back */ }
  return new URL(DEFAULT_PORTAL_URL).origin;
}

function isAllowedNavigationUrl(targetUrl, portalOrigin) {
  try {
    const parsed = new URL(targetUrl);
    return parsed.origin === portalOrigin;
  } catch {
    return false;
  }
}

// ---------- State ----------
let consentWin = null;
let examWin = null;

let activeLaunch = null; // { code, assignmentId, apiBase, portalOrigin }
let pendingAuthPayload = null; // one-time payload consumed by renderer after load
let exchangeResult = null; // { token, user, assignmentId, testTitle, testType, startTime, examPath, expiresAt }
let currentSessionId = '';

let examState = 'idle'; // idle | gate | active | paused | submitted | aborted
let captureOnViolation = false;
let allowWindowClose = false;
let seqCounter = 0;

let systemInfoCache = null;
let networkInfoCache = null;
let initialProgramsSnapshot = [];
let latestProgramsSnapshot = [];
let latestSnapshotCache = null;
let telemetryQueue = [];
let telemetryTimer = null;
let processPollTimer = null;
let blurConfirmTimer = null;
let blurStartedAt = 0;
let lastFocusKey = '';
let lastFlaggedKey = '';
let lastDisplayCount = null;
let lastReportedDisplayMulti = false;
let windowOpenedAt = '';
let examStartedAt = '';
let allTelemetryLog = [];
let offlineRetryTimer = null;

let consentViewState = {
  phase: 'waiting', // waiting | exchanging | consent | update_required | error
  testTitle: '',
  assignmentId: '',
  appVersion: APP_VERSION,
  minVersion: '',
  downloads: { windows: '', macos: '', linux: '' },
  message: '',
  queuedLogsCount: 0,
  captureOnViolationNote: true,
};

function broadcastConsentState(patch = {}) {
  consentViewState = {
    ...consentViewState,
    ...patch,
    appVersion: APP_VERSION,
    queuedLogsCount: countQueuedFiles(),
  };
  if (consentWin && !consentWin.isDestroyed()) {
    consentWin.webContents.send('consent:state', consentViewState);
  }
}

// ---------- Protocol Registration & Single Instance ----------
if (process.defaultApp && process.argv.length >= 2) {
  app.setAsDefaultProtocolClient(PROTOCOL_SCHEME, process.execPath, [path.resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient(PROTOCOL_SCHEME);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const link = (argv || []).find((a) => String(a).toLowerCase().startsWith(`${PROTOCOL_SCHEME}://`));
    if (link) {
      handleDeepLink(link);
    } else if (examWin && !examWin.isDestroyed()) {
      if (examWin.isMinimized()) examWin.restore();
      examWin.focus();
    } else if (consentWin && !consentWin.isDestroyed()) {
      if (consentWin.isMinimized()) consentWin.restore();
      consentWin.focus();
    }
  });
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  handleDeepLink(url);
});

// ---------- System / Process / Network Inspection ----------
function normalizeProcessNames(procsList) {
  const seen = new Set();
  const out = [];
  for (const p of procsList || []) {
    const name = String(p?.name || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

function findFlaggedAppsFromList(names) {
  return names.filter((n) => {
    const lower = n.toLowerCase();
    return REMOTE_OR_BLOCKED_APPS.some((token) => lower.includes(token));
  });
}

async function getRunningProgramNames() {
  const procs = await si.processes();
  const list = procs?.list || [];
  const names = normalizeProcessNames(list);
  const runningApps = [
    ...new Map(
      list
        .filter((p) => p.name)
        .map((p) => [p.name, { name: p.name, pid: p.pid, cpu: Math.round(p.cpu || 0) }])
    ).values(),
  ].sort((a, b) => a.name.localeCompare(b.name));
  return {
    all: names,
    flagged: findFlaggedAppsFromList(names),
    runningApps,
  };
}

async function killPid(pid, force) {
  if (process.platform === 'win32') {
    const args = ['/PID', String(pid), '/T'];
    if (force) args.push('/F');
    await execFileAsync('taskkill', args);
  } else {
    process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
  }
}

async function isAdmin() {
  if (process.platform !== 'win32') return process.getuid?.() === 0;
  try {
    await execFileAsync('fltmc');
    return true;
  } catch {
    return false;
  }
}

async function killBlacklistedApps() {
  const procs = await si.processes();
  const found = (procs?.list || [])
    .filter((p) => p.name && p.pid !== process.pid)
    .filter((p) => REMOTE_OR_BLOCKED_APPS.some((token) => p.name.toLowerCase().includes(token)))
    .map((p) => ({ name: p.name, pid: p.pid }));

  const result = {
    isAdmin: await isAdmin(),
    found: [...new Set(found.map((p) => p.name))],
    killed: [],
    failed: [],
  };
  if (!found.length) return result;

  if (result.isAdmin && process.platform === 'win32') {
    await Promise.allSettled(SUSPICIOUS_SERVICES.map((svc) => execFileAsync('sc', ['stop', svc])));
    await sleep(1500);
  }

  await Promise.allSettled(found.map((p) => killPid(p.pid, false)));
  await sleep(1500);

  const remainingProcs = await si.processes();
  const remaining = (remainingProcs?.list || [])
    .filter((p) => p.name && p.pid !== process.pid)
    .filter((p) => REMOTE_OR_BLOCKED_APPS.some((token) => p.name.toLowerCase().includes(token)));
  await Promise.allSettled(remaining.map((p) => killPid(p.pid, true)));
  await sleep(500);

  const verifyProcs = await si.processes();
  const still = (verifyProcs?.list || [])
    .filter((p) => p.name && p.pid !== process.pid)
    .filter((p) => REMOTE_OR_BLOCKED_APPS.some((token) => p.name.toLowerCase().includes(token)));
  const stillNames = new Set(still.map((p) => p.name.toLowerCase()));
  result.killed = result.found.filter((n) => !stillNames.has(n.toLowerCase()));
  result.failed = [...new Set(still.map((p) => p.name))];
  return result;
}

async function collectDeviceAndNetworkInfo() {
  const [cpu, mem, osInfo, graphics, system, disks, battery, wifi, netIfaces] = await Promise.all([
    si.cpu(),
    si.mem(),
    si.osInfo(),
    si.graphics(),
    si.system(),
    si.diskLayout().catch(() => []),
    si.battery().catch(() => null),
    si.wifiConnections().catch(() => []),
    Promise.resolve(os.networkInterfaces()),
  ]);

  let publicIp = '';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch('https://api.ipify.org?format=json', { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      const json = await res.json();
      if (json?.ip) publicIp = String(json.ip);
    }
  } catch { /* optional if offline */ }

  const interfaces = [];
  for (const [name, addrs] of Object.entries(netIfaces || {})) {
    for (const entry of addrs || []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        interfaces.push({
          name,
          ip4: entry.address,
          mac: entry.mac || '',
        });
      }
    }
  }

  systemInfoCache = {
    collectedAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    os: {
      platform: osInfo.platform,
      distro: osInfo.distro,
      release: osInfo.release,
      arch: osInfo.arch,
      hostname: os.hostname(),
      username: os.userInfo().username,
    },
    device: {
      manufacturer: system.manufacturer,
      model: system.model,
      isVirtualMachine: Boolean(system.virtual),
    },
    cpu: {
      brand: `${cpu.manufacturer} ${cpu.brand}`.trim(),
      cores: cpu.cores,
    },
    memory: {
      totalGB: Number((mem.total / 1024 ** 3).toFixed(1)),
    },
    disks: (disks || []).slice(0, 6).map((d) => ({
      name: d.name || d.device || 'Disk',
      type: d.type || '',
      sizeGB: Number(((d.size || 0) / 1024 ** 3).toFixed(0)),
    })),
    graphics: (graphics?.controllers || []).map((g) => g.model).filter(Boolean),
    displays: (graphics?.displays || []).map((d) => ({
      model: d.model || 'Display',
      resolution: d.resolutionX && d.resolutionY ? `${d.resolutionX}x${d.resolutionY}` : '',
      main: Boolean(d.main),
    })),
    battery: battery && battery.hasBattery
      ? { percent: battery.percent, charging: Boolean(battery.isCharging) }
      : null,
    locale: {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      language: app.getLocale(),
    },
    app: {
      version: APP_VERSION,
      electron: process.versions.electron,
      node: process.versions.node,
    },
  };

  networkInfoCache = {
    publicIp,
    interfaces,
    wifi: (wifi || []).map((w) => ({ ssid: w.ssid, signal: w.signalLevel })),
  };

  return { deviceInfo: systemInfoCache, networkInfo: networkInfoCache };
}

function getNativeDisplayState() {
  const displays = screen.getAllDisplays() || [];
  return {
    displayCount: displays.length,
    isExtended: displays.length > 1,
    policyAllowed: true,
  };
}

// ---------- Encrypted Offline Queue & Local JSON Backup ----------
function protectToken(token) {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return { encrypted: true, value: safeStorage.encryptString(token).toString('base64') };
    }
  } catch { /* fall back */ }
  return { encrypted: false, value: token };
}

function unprotectToken(stored) {
  if (!stored || typeof stored.value !== 'string') return '';
  if (!stored.encrypted) return stored.value;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(stored.value, 'base64'));
    }
  } catch {
    return '';
  }
  return '';
}

function countQueuedFiles() {
  try {
    const { queueDir } = getDataPaths();
    return fs.readdirSync(queueDir).filter((f) => f.endsWith('.json')).length;
  } catch {
    return 0;
  }
}

function getQueueFilePath(assignmentId) {
  const { queueDir } = getDataPaths();
  return path.join(queueDir, `${assignmentId}.json`);
}

function readQueueRecord(queuePath) {
  try {
    if (fs.existsSync(queuePath)) {
      return JSON.parse(fs.readFileSync(queuePath, 'utf8')) || null;
    }
  } catch { /* ignore corrupt queue */ }
  return null;
}

function createQueueRecord(assignmentId) {
  return {
    assignmentId,
    apiBase: activeLaunch.apiBase,
    token: protectToken(exchangeResult.token),
    appVersion: APP_VERSION,
    os: systemInfoCache?.os?.distro || systemInfoCache?.os?.platform || process.platform,
    deviceInfo: systemInfoCache,
    networkInfo: networkInfoCache,
    initialPrograms: initialProgramsSnapshot,
    latestPrograms: latestProgramsSnapshot,
    pendingBatches: [],
    pendingReport: null,
  };
}

function writeQueueRecord(queuePath, record) {
  const hasBatches = Array.isArray(record?.pendingBatches) && record.pendingBatches.length > 0;
  const hasReport = Boolean(record?.pendingReport && typeof record.pendingReport === 'object');
  if (!hasBatches && !hasReport) {
    try {
      if (fs.existsSync(queuePath)) fs.unlinkSync(queuePath);
    } catch { /* ignore */ }
    return;
  }
  try {
    fs.writeFileSync(
      queuePath,
      JSON.stringify({ ...record, savedAt: new Date().toISOString() }),
      'utf8'
    );
  } catch { /* best effort */ }
}

function writeOfflineQueueSnapshot() {
  if (!exchangeResult?.assignmentId || !activeLaunch?.apiBase) return;
  const queuePath = getQueueFilePath(exchangeResult.assignmentId);
  const existing = readQueueRecord(queuePath);
  const record = existing || createQueueRecord(exchangeResult.assignmentId);
  record.token = protectToken(exchangeResult.token);
  record.deviceInfo = systemInfoCache;
  record.networkInfo = networkInfoCache;
  record.initialPrograms = initialProgramsSnapshot;
  record.latestPrograms = latestProgramsSnapshot;
  record.pendingBatches = telemetryQueue.length > 0 ? telemetryQueue : [];
  writeQueueRecord(queuePath, record);
}

function buildSessionReport(assignmentId, endReason = '') {
  const endedAt = new Date().toISOString();
  const startedAt = examStartedAt || windowOpenedAt || endedAt;
  const eventCounts = {};
  const timeline = allTelemetryLog.map((e) => ({
    ...e,
    time: e.time || e.clientTimestamp,
  }));
  for (const e of timeline) {
    eventCounts[e.type] = (eventCounts[e.type] || 0) + 1;
  }

  const systemInfo = systemInfoCache
    ? { ...systemInfoCache, network: networkInfoCache || null }
    : null;
  const latestSnapshot = latestSnapshotCache
    ? { ...latestSnapshotCache, programs: latestProgramsSnapshot }
    : (latestProgramsSnapshot.length ? { programs: latestProgramsSnapshot } : null);

  return {
    sessionId: currentSessionId || null,
    assignmentId: assignmentId || exchangeResult?.assignmentId || null,
    testTitle: exchangeResult?.testTitle || null,
    student: exchangeResult?.user || null,
    startedAt,
    endedAt,
    durationSeconds: Math.max(0, Math.round((new Date(endedAt) - new Date(startedAt)) / 1000)),
    endReason: endReason || null,
    appVersion: APP_VERSION,
    kioskOnStart: KIOSK_ON_START,
    savedAt: endedAt,
    systemInfo,
    deviceInfo: systemInfoCache,
    networkInfo: networkInfoCache,
    initialPrograms: initialProgramsSnapshot,
    latestPrograms: latestProgramsSnapshot,
    latestSnapshot,
    eventCounts,
    flaggedEvents: timeline.filter((e) => e.flagged),
    timeline,
  };
}

function shouldRetryUploadStatus(status) {
  return status >= 500 || status === 401;
}

async function sendProctoringReport({ apiBase, token, assignmentId, report }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(`${apiBase}/electron/proctoring/${encodeURIComponent(assignmentId)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'X-Electron-App-Version': APP_VERSION,
      },
      body: JSON.stringify({ electronProctoringReport: report }),
      signal: controller.signal,
    });
    return { ok: res.ok, status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

function savePendingReportToQueue(assignmentId, report) {
  if (!assignmentId || !activeLaunch?.apiBase || !exchangeResult?.token || !report) return;
  const queuePath = getQueueFilePath(assignmentId);
  const record = readQueueRecord(queuePath) || createQueueRecord(assignmentId);
  record.token = protectToken(exchangeResult.token);
  record.pendingReport = report;
  writeQueueRecord(queuePath, record);
}

function clearPendingReportFromQueue(assignmentId) {
  if (!assignmentId) return;
  const queuePath = getQueueFilePath(assignmentId);
  const record = readQueueRecord(queuePath);
  if (!record || !record.pendingReport) return;
  record.pendingReport = null;
  writeQueueRecord(queuePath, record);
}

async function uploadProctoringReport(assignmentId, endReason = '') {
  const targetAssignmentId = assignmentId || exchangeResult?.assignmentId;
  if (!targetAssignmentId || !exchangeResult?.token || !activeLaunch?.apiBase) return false;
  const report = buildSessionReport(targetAssignmentId, endReason);
  try {
    const result = await sendProctoringReport({
      apiBase: activeLaunch.apiBase,
      token: exchangeResult.token,
      assignmentId: targetAssignmentId,
      report,
    });
    if (result.ok) {
      clearPendingReportFromQueue(targetAssignmentId);
      return true;
    }
    if (!shouldRetryUploadStatus(result.status)) {
      clearPendingReportFromQueue(targetAssignmentId);
      return false;
    }
  } catch { /* fall through to queue */ }

  savePendingReportToQueue(targetAssignmentId, report);
  broadcastConsentState();
  return false;
}

async function retryQueuedOfflineUploads() {
  const { queueDir } = getDataPaths();
  let files = [];
  try {
    files = fs.readdirSync(queueDir).filter((f) => f.endsWith('.json'));
  } catch {
    return { attempted: 0, uploaded: 0 };
  }

  let attempted = 0;
  let uploaded = 0;

  for (const file of files) {
    const fullPath = path.join(queueDir, file);
    const record = readQueueRecord(fullPath);
    if (!record) continue;

    const token = unprotectToken(record.token);
    let origin = '';
    try {
      origin = new URL(record.apiBase).origin;
    } catch {
      origin = '';
    }
    if (!token || !origin || !isAllowedOrigin(origin)) continue;

    attempted += 1;
    const remaining = [];
    for (const batch of record.pendingBatches || []) {
      try {
        const res = await fetch(`${record.apiBase}/proctor/electron/telemetry`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'X-Electron-App-Version': APP_VERSION,
          },
          body: JSON.stringify({
            assignmentId: record.assignmentId,
            batchId: batch.batchId,
            appVersion: record.appVersion || APP_VERSION,
            os: record.os || process.platform,
            deviceInfo: record.deviceInfo || null,
            networkInfo: record.networkInfo || null,
            initialPrograms: record.initialPrograms || [],
            runningPrograms: batch.runningPrograms || record.latestPrograms || [],
            events: batch.events || [],
            isFinalFlush: Boolean(batch.isFinalFlush),
          }),
        });
        if (!res.ok && shouldRetryUploadStatus(res.status)) {
          remaining.push(batch);
        }
      } catch {
        remaining.push(batch);
      }
    }

    let remainingReport = record.pendingReport || null;
    if (remainingReport) {
      try {
        const reportRes = await sendProctoringReport({
          apiBase: record.apiBase,
          token,
          assignmentId: record.assignmentId,
          report: remainingReport,
        });
        if (reportRes.ok || !shouldRetryUploadStatus(reportRes.status)) {
          remainingReport = null;
        }
      } catch { /* keep pendingReport for retry */ }
    }

    record.pendingBatches = remaining;
    record.pendingReport = remainingReport;
    writeQueueRecord(fullPath, record);
    if (remaining.length === 0 && !remainingReport) {
      uploaded += 1;
    }
  }

  broadcastConsentState();
  return { attempted, uploaded };
}

// ---------- Telemetry & Proctor Event Emission ----------
function enqueueTelemetryEvent({ category = 'system', type, detail = '', flagged = false, windowTitle = '', appName = '', metadata = null }) {
  seqCounter += 1;
  const entry = {
    seq: seqCounter,
    clientTimestamp: new Date().toISOString(),
    category,
    type,
    detail: String(detail || '').slice(0, 400),
    flagged: Boolean(flagged),
    windowTitle: String(windowTitle || '').slice(0, 200),
    appName: String(appName || '').slice(0, 120),
    metadata,
  };
  if (allTelemetryLog.length < 10000) {
    allTelemetryLog.push(entry);
  }
  telemetryQueue.push(entry);
  if (telemetryQueue.length > 500) {
    // Coalesce into batch payload directly if needed
    writeOfflineQueueSnapshot();
  }
}

function emitProctorEventToRenderer(violationType, details = '') {
  if (!examWin || examWin.isDestroyed() || examState !== 'active') return;
  examWin.webContents.send('desktop:proctor-event', {
    id: crypto.randomUUID(),
    violationType,
    details,
  });
}

let inFlightFlush = null;

async function sendTelemetryBatch(batchPayload) {
  const res = await fetch(`${activeLaunch.apiBase}/proctor/electron/telemetry`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${exchangeResult.token}`,
      'X-Electron-App-Version': APP_VERSION,
    },
    body: JSON.stringify(batchPayload),
  });
  if (!res.ok) {
    throw new Error(`Telemetry HTTP ${res.status}`);
  }
}

async function flushTelemetry(reason = 'periodic', isFinalFlush = false) {
  if (!exchangeResult?.token || !exchangeResult?.assignmentId || !activeLaunch?.apiBase) return;
  if (inFlightFlush) {
    try {
      await inFlightFlush;
    } catch { /* ignore */ }
  }

  inFlightFlush = (async () => {
    let sentFinalMarker = false;
    do {
      const eventsBatch = telemetryQueue.splice(0, 200);
      const isLastChunk = telemetryQueue.length === 0;
      const chunkIsFinal = Boolean(isFinalFlush && isLastChunk);
      if (!eventsBatch.length && !chunkIsFinal && !latestProgramsSnapshot.length) break;
      if (sentFinalMarker && !eventsBatch.length) break;

      const batchPayload = {
        batchId: crypto.randomUUID(),
        assignmentId: exchangeResult.assignmentId,
        appVersion: APP_VERSION,
        os: systemInfoCache?.os?.distro || systemInfoCache?.os?.platform || process.platform,
        deviceInfo: systemInfoCache,
        networkInfo: networkInfoCache,
        initialPrograms: initialProgramsSnapshot,
        runningPrograms: latestProgramsSnapshot,
        latestSnapshot: latestSnapshotCache,
        events: eventsBatch,
        isFinalFlush: chunkIsFinal,
      };

      try {
        await sendTelemetryBatch(batchPayload);
        writeOfflineQueueSnapshot();
        if (chunkIsFinal) sentFinalMarker = true;
      } catch {
        // Re-queue remaining events + persist offline queue for next reconnect/startup
        telemetryQueue = [...eventsBatch, ...telemetryQueue];
        saveQueueBatch(batchPayload);
        break;
      }
    } while (isFinalFlush && telemetryQueue.length > 0);
  })().finally(() => {
    inFlightFlush = null;
  });

  await inFlightFlush;
}

function saveQueueBatch(batchPayload) {
  if (!exchangeResult?.assignmentId || !activeLaunch?.apiBase) return;
  try {
    const queuePath = getQueueFilePath(exchangeResult.assignmentId);
    const existing = readQueueRecord(queuePath) || createQueueRecord(exchangeResult.assignmentId);
    existing.token = protectToken(exchangeResult.token);
    existing.pendingBatches = [...(existing.pendingBatches || []), {
      batchId: batchPayload.batchId,
      runningPrograms: batchPayload.runningPrograms,
      events: batchPayload.events,
      isFinalFlush: batchPayload.isFinalFlush,
    }].slice(-100);
    writeQueueRecord(queuePath, existing);
  } catch { /* ignore */ }
}

async function pollProcessesAndWindow() {
  if (examState !== 'active' && examState !== 'gate' && examState !== 'paused') return;
  try {
    const [progResult, winInfo, dispState, memInfo, loadInfo] = await Promise.all([
      getRunningProgramNames(),
      activeWin().catch(() => null),
      Promise.resolve(getNativeDisplayState()),
      si.mem().catch(() => null),
      si.currentLoad().catch(() => null),
    ]);

    if (initialProgramsSnapshot.length === 0) {
      initialProgramsSnapshot = progResult.all;
    }
    latestProgramsSnapshot = progResult.all;

    const idleSecs = powerMonitor.getSystemIdleTime();
    const focusedWindow = winInfo
      ? { appName: winInfo.owner?.name || 'Unknown', title: winInfo.title || '' }
      : null;

    latestSnapshotCache = {
      capturedAt: new Date().toISOString(),
      windowFocused: examWin && !examWin.isDestroyed() ? examWin.isFocused() : false,
      fullscreen: examWin && !examWin.isDestroyed() ? examWin.isFullScreen() : false,
      kiosk: examWin && !examWin.isDestroyed() ? examWin.isKiosk() : false,
      idleSeconds: idleSecs,
      displayCount: dispState.displayCount,
      flaggedApps: progResult.flagged,
      runningApps: progResult.runningApps,
      focusedWindow,
      cpuLoadPercent: Math.round(loadInfo?.currentLoad || 0),
      memoryUsedPercent: memInfo?.total ? Math.round((memInfo.active / memInfo.total) * 100) : 0,
    };

    enqueueTelemetryEvent({
      category: 'heartbeat',
      type: 'heartbeat',
      detail: `CPU ${latestSnapshotCache.cpuLoadPercent}% · Mem ${latestSnapshotCache.memoryUsedPercent}% · Displays ${latestSnapshotCache.displayCount} · Apps ${progResult.runningApps.length}`,
      flagged: false,
      windowTitle: focusedWindow?.title || '',
      appName: focusedWindow?.appName || '',
      metadata: {
        windowFocused: latestSnapshotCache.windowFocused,
        fullscreen: latestSnapshotCache.fullscreen,
        kiosk: latestSnapshotCache.kiosk,
        idleSeconds: latestSnapshotCache.idleSeconds,
        displayCount: latestSnapshotCache.displayCount,
        flaggedApps: latestSnapshotCache.flaggedApps,
        runningAppsCount: progResult.runningApps.length,
        focusedWindow,
        cpuLoadPercent: latestSnapshotCache.cpuLoadPercent,
        memoryUsedPercent: latestSnapshotCache.memoryUsedPercent,
      },
    });

    const flagKey = progResult.flagged.join(',');
    if (flagKey && flagKey !== lastFlaggedKey) {
      enqueueTelemetryEvent({
        category: 'process',
        type: 'suspicious-program-running',
        detail: `Flagged tools detected: ${progResult.flagged.join(', ')}`,
        flagged: true,
        appName: progResult.flagged[0],
        metadata: { flaggedApps: progResult.flagged },
      });
    }
    lastFlaggedKey = flagKey;

    if (AUTO_KILL_DURING_EXAM && examState === 'active' && progResult.flagged.length > 0) {
      const killResult = await killBlacklistedApps();
      enqueueTelemetryEvent({
        category: 'process',
        type: 'suspicious-apps-killed',
        detail: `Killed: ${killResult.killed.join(', ') || 'none'}; Failed: ${killResult.failed.join(', ') || 'none'}`,
        flagged: true,
        metadata: killResult,
      });
    }

    if (lastDisplayCount !== null && dispState.displayCount !== lastDisplayCount) {
      enqueueTelemetryEvent({
        category: 'display',
        type: 'display-count-changed',
        detail: `Display count changed from ${lastDisplayCount} to ${dispState.displayCount}`,
        flagged: dispState.displayCount > 1,
        metadata: { from: lastDisplayCount, to: dispState.displayCount },
      });
    }
    lastDisplayCount = dispState.displayCount;

    if (focusedWindow) {
      const key = `${focusedWindow.appName}::${focusedWindow.title}`;
      if (key !== lastFocusKey) {
        lastFocusKey = key;
        enqueueTelemetryEvent({
          category: 'focus',
          type: 'focused-window-changed',
          detail: `${focusedWindow.appName}${focusedWindow.title ? ` — ${focusedWindow.title}` : ''}`,
          flagged: false,
          windowTitle: focusedWindow.title,
          appName: focusedWindow.appName,
        });
      }
    }

    if (idleSecs >= IDLE_SCREEN_OFF_SECONDS) {
      enqueueTelemetryEvent({
        category: 'idle',
        type: 'system-idle',
        detail: `System idle for ${idleSecs}s`,
        flagged: false,
      });
    }
  } catch (err) {
    enqueueTelemetryEvent({
      category: 'system',
      type: 'monitor-error',
      detail: String(err?.message || err),
      flagged: false,
    });
  }
}

function startTelemetryLoops() {
  stopTelemetryLoops();
  pollProcessesAndWindow();
  processPollTimer = setInterval(pollProcessesAndWindow, PROCESS_POLL_MS);
  telemetryTimer = setInterval(() => flushTelemetry('periodic', false), TELEMETRY_FLUSH_MS);
}

function stopTelemetryLoops() {
  if (processPollTimer) {
    clearInterval(processPollTimer);
    processPollTimer = null;
  }
  if (telemetryTimer) {
    clearInterval(telemetryTimer);
    telemetryTimer = null;
  }
}

async function reportMidExamCloseViolation() {
  if (!exchangeResult?.token || !currentSessionId || !activeLaunch?.apiBase) return;
  try {
    await fetch(`${activeLaunch.apiBase}/proctor/session/event`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${exchangeResult.token}`,
        'X-Electron-App-Version': APP_VERSION,
      },
      body: JSON.stringify({
        sessionId: currentSessionId,
        events: [
          {
            id: crypto.randomUUID(),
            violationType: 'heartbeat_lost',
            details: `Student closed the ${APP_DISPLAY_NAME} application mid-exam`,
          },
        ],
      }),
    });
  } catch { /* recordAbsence on reopen will also catch the gap */ }
}

// ---------- Deep Link + Exchange ----------
async function handleDeepLink(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  if (parsed.protocol !== `${PROTOCOL_SCHEME}:`) return;

  const code = parsed.searchParams.get('code') || '';
  const assignmentId = parsed.searchParams.get('assignmentId') || '';
  const rawApi = parsed.searchParams.get('api') || DEFAULT_API_BASE;
  const rawPortal = parsed.searchParams.get('portal') || '';

  if (!code || !OBJECT_ID_RE.test(assignmentId)) {
    showConsentWindow({
      phase: 'error',
      message: 'The exam launch link was missing required parameters. Please start the exam again from your browser.',
    });
    return;
  }

  let apiOrigin = '';
  try {
    apiOrigin = new URL(rawApi).origin;
  } catch {
    apiOrigin = '';
  }

  if (!isAllowedOrigin(apiOrigin)) {
    showConsentWindow({
      phase: 'error',
      message: 'Launch link pointed to an unapproved server origin and was blocked for security.',
    });
    return;
  }

  const normalizedApiBase = rawApi.replace(/\/+$/, '');
  let portalOrigin = resolvePortalOriginForApi(normalizedApiBase);
  if (rawPortal) {
    try {
      const candidatePortal = new URL(rawPortal).origin;
      if (!isAllowedOrigin(candidatePortal)) {
        showConsentWindow({
          phase: 'error',
          message: 'Launch link pointed to an unapproved portal origin and was blocked for security.',
        });
        return;
      }
      portalOrigin = candidatePortal;
    } catch { /* fallback to resolved */ }
  }

  activeLaunch = {
    code,
    assignmentId,
    apiBase: normalizedApiBase,
    portalOrigin,
  };

  showConsentWindow({
    phase: 'exchanging',
    assignmentId,
    message: `Verifying your exam launch with ${APP_DISPLAY_NAME}...`,
  });

  try {
    const info = await collectDeviceAndNetworkInfo();
    const res = await fetch(`${normalizedApiBase}/proctor/electron/exchange`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Electron-App-Version': APP_VERSION,
      },
      body: JSON.stringify({
        code,
        assignmentId,
        appVersion: APP_VERSION,
        os: info.deviceInfo?.os?.distro || info.deviceInfo?.os?.platform || process.platform,
        deviceInfo: info.deviceInfo,
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data?.code === 'app_update_required' || res.status === 426) {
        broadcastConsentState({
          phase: 'update_required',
          message: data?.message || 'Please update the app',
          minVersion: data?.minVersion || '',
          downloads: data?.downloads || { windows: '', macos: '', linux: '' },
        });
        return;
      }
      const detailMessage =
        !app.isPackaged && data?.error && data.error !== 'Internal server error'
          ? `${data?.message || 'Error'}: ${data.error}`
          : data?.message;
      broadcastConsentState({
        phase: 'error',
        message: detailMessage || 'Could not verify the launch code. Please go back to your browser and try again.',
      });
      return;
    }

    exchangeResult = data;
    pendingAuthPayload = {
      token: data.token,
      user: data.user,
      assignmentId: data.assignmentId,
    };

    broadcastConsentState({
      phase: 'consent',
      assignmentId: data.assignmentId,
      testTitle: data.testTitle || 'Proctored Exam',
      minVersion: data.minVersion || '',
      message: '',
    });
  } catch (err) {
    broadcastConsentState({
      phase: 'error',
      message: err?.message || 'Network error while verifying exam launch. Check your connection and retry from the browser.',
    });
  }
}

// ---------- Native Consent Window ----------
function showConsentWindow(initialPatch = null) {
  if (examWin && !examWin.isDestroyed()) {
    if (examState === 'active' || examState === 'gate') {
      if (examWin.isMinimized()) examWin.restore();
      examWin.focus();
      return;
    }
    allowWindowClose = true;
    examWin.close();
  }

  if (!consentWin || consentWin.isDestroyed()) {
    consentWin = new BrowserWindow({
      width: 620,
      height: 700,
      show: false,
      resizable: false,
      backgroundColor: '#0A0D14',
      icon: APP_ICON_PATH,
      title: `${APP_DISPLAY_NAME} — Exam Verification`,
      webPreferences: {
        preload: path.join(__dirname, 'consent-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        enableRemoteModule: false,
        devTools: !app.isPackaged,
      },
    });
    consentWin.setMenuBarVisibility(false);
    consentWin.once('ready-to-show', () => {
      consentWin.show();
      broadcastConsentState(initialPatch || {});
    });
    consentWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    consentWin.on('closed', () => {
      consentWin = null;
    });
    consentWin.loadFile(path.join(__dirname, 'index.html'));
  } else {
    if (consentWin.isMinimized()) consentWin.restore();
    consentWin.focus();
    if (initialPatch) broadcastConsentState(initialPatch);
  }
}

// ---------- Exam BrowserWindow ----------
function enableExamLockdown(targetWin) {
  if (!targetWin || targetWin.isDestroyed()) return;
  if (KIOSK_ON_START) {
    targetWin.setMinimizable(false);
    targetWin.setKiosk(true);
    targetWin.setFullScreen(true);
    targetWin.setAlwaysOnTop(true, 'screen-saver');
  } else {
    targetWin.setFullScreen(true);
  }
  targetWin.focus();
}

function disableExamLockdown(targetWin) {
  if (!targetWin || targetWin.isDestroyed()) return;
  targetWin.setAlwaysOnTop(false);
  targetWin.setKiosk(false);
  if (targetWin.isFullScreen()) targetWin.setFullScreen(false);
  targetWin.setMinimizable(true);
}

function openExamWindow() {
  if (!exchangeResult || !activeLaunch) return;

  const portalOrigin = activeLaunch.portalOrigin;
  const targetUrl = `${portalOrigin}${exchangeResult.examPath}`;
  const examPartition = session.fromPartition('persist:exampro-desktop-session');

  const ALLOWED_PERMISSIONS = new Set(['media', 'geolocation', 'fullscreen', 'clipboard-sanitized-write']);
  examPartition.setPermissionRequestHandler((webContents, permission, callback) => {
    try {
      const urlOrigin = new URL(webContents.getURL()).origin;
      callback(urlOrigin === portalOrigin && ALLOWED_PERMISSIONS.has(permission));
    } catch {
      callback(false);
    }
  });

  allowWindowClose = false;
  examState = 'gate';
  seqCounter = 0;
  allTelemetryLog = [];
  telemetryQueue = [];
  latestSnapshotCache = null;
  lastFocusKey = '';
  lastFlaggedKey = '';
  lastDisplayCount = null;
  windowOpenedAt = new Date().toISOString();
  examStartedAt = '';

  examWin = new BrowserWindow({
    width: 1366,
    height: 900,
    show: false,
    backgroundColor: '#0F1219',
    icon: APP_ICON_PATH,
    title: `${APP_DISPLAY_NAME} — ${exchangeResult.testTitle || 'Exam'}`,
    webPreferences: {
      session: examPartition,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      enableRemoteModule: false,
      devTools: !app.isPackaged,
    },
  });

  examWin.setMenuBarVisibility(false);
  examWin.once('ready-to-show', () => {
    examWin.show();
    examWin.focus();
  });

  // Security: disable DevTools in packaged builds and detect DevTools anywhere
  examWin.webContents.on('devtools-opened', () => {
    if (app.isPackaged && examWin && !examWin.isDestroyed()) {
      examWin.webContents.closeDevTools();
    }
    enqueueTelemetryEvent({
      category: 'security',
      type: 'devtools_opened',
      detail: 'Developer Tools opened inside desktop shell',
      flagged: true,
    });
    emitProctorEventToRenderer('devtools_opened', `Developer Tools opened inside ${APP_DISPLAY_NAME}`);
  });

  // Security: strictly whitelist loaded portal origin and block popups
  examWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  examWin.webContents.on('will-navigate', (event, navUrl) => {
    if (!isAllowedNavigationUrl(navUrl, portalOrigin)) {
      event.preventDefault();
      enqueueTelemetryEvent({
        category: 'security',
        type: 'blocked-external-navigation',
        detail: `Blocked navigation attempt to ${String(navUrl).slice(0, 120)}`,
        flagged: true,
      });
    }
  });

  // Keyboard & shortcut blocking in active exam mode
  examWin.webContents.on('before-input-event', (event, input) => {
    if (examState !== 'active') return;
    const key = String(input.key || '').toLowerCase();
    const ctrlOrMeta = input.control || input.meta;
    const devToolsCombo =
      key === 'f12' ||
      (ctrlOrMeta && input.shift && (key === 'i' || key === 'j' || key === 'c'));
    const blockedCombo =
      devToolsCombo ||
      (ctrlOrMeta && (key === 'u' || key === 'r' || key === 'p' || key === 'w' || key === 't' || key === 'n')) ||
      key === 'f5' ||
      key === 'f11' ||
      (KIOSK_ON_START && (key === 'escape' || (input.alt && key === 'tab') || key === 'meta' || key === 'super' || (process.platform === 'win32' && input.meta))) ||
      (input.alt && key === 'f4');

    if (blockedCombo && input.type === 'keyDown') {
      event.preventDefault();
      enqueueTelemetryEvent({
        category: 'security',
        type: devToolsCombo ? 'devtools_opened' : 'blocked_key',
        detail: `Blocked shortcut: ${input.control ? 'Ctrl+' : ''}${input.meta ? 'Cmd+' : ''}${input.alt ? 'Alt+' : ''}${input.shift ? 'Shift+' : ''}${input.key}`,
        flagged: devToolsCombo,
      });
      emitProctorEventToRenderer(
        devToolsCombo ? 'devtools_opened' : 'blocked_key',
        `Blocked shortcut ${input.key}`
      );
    }
  });

  // Native focus & fullscreen tracking
  examWin.on('blur', () => {
    if (examState !== 'active') return;
    blurStartedAt = Date.now();
    enqueueTelemetryEvent({
      category: 'focus',
      type: 'window-focus-lost',
      detail: 'Exam window lost OS focus',
      flagged: true,
    });
    if (blurConfirmTimer) clearTimeout(blurConfirmTimer);
    blurConfirmTimer = setTimeout(() => {
      blurConfirmTimer = null;
      if (examState !== 'active' || !examWin || examWin.isDestroyed()) return;
      if (examWin.isFocused()) return;
      const idleSecs = powerMonitor.getSystemIdleTime();
      if (idleSecs >= IDLE_SCREEN_OFF_SECONDS) {
        emitProctorEventToRenderer('screen_idle_off', 'Screen turned off or locked due to inactivity');
      } else {
        emitProctorEventToRenderer(
          'tab_switch',
          `Switched away from ${APP_DISPLAY_NAME} for ${Math.round((Date.now() - blurStartedAt) / 1000)}s`
        );
      }
    }, FOCUS_CONFIRM_MS);
  });

  examWin.on('focus', () => {
    if (blurConfirmTimer) {
      clearTimeout(blurConfirmTimer);
      blurConfirmTimer = null;
      if (examState === 'active' && blurStartedAt && Date.now() - blurStartedAt < FOCUS_CONFIRM_MS) {
        emitProctorEventToRenderer('tab_switch_brief', 'Brief focus switch under 1.5s');
      }
    }
    if (examState === 'active') {
      enqueueTelemetryEvent({
        category: 'focus',
        type: 'window-focus-regained',
        detail: 'Exam window regained OS focus',
        flagged: false,
      });
    }
  });

  examWin.on('minimize', () => {
    if (examState !== 'active') return;
    enqueueTelemetryEvent({
      category: 'window',
      type: 'window-minimized',
      detail: 'Exam window minimized during active test',
      flagged: true,
    });
    emitProctorEventToRenderer('fullscreen_exit', 'Exam window was minimized');
    if (KIOSK_ON_START) {
      setTimeout(() => {
        if (examState === 'active' && examWin && !examWin.isDestroyed()) {
          if (examWin.isMinimized()) examWin.restore();
          enableExamLockdown(examWin);
        }
      }, 100);
    }
  });

  examWin.on('restore', () => {
    if (examState !== 'active') return;
    enqueueTelemetryEvent({
      category: 'window',
      type: 'window-restored',
      detail: 'Exam window restored during active test',
      flagged: false,
    });
  });

  examWin.on('leave-full-screen', () => {
    if (examState !== 'active') return;
    enqueueTelemetryEvent({
      category: 'fullscreen',
      type: 'fullscreen_exit',
      detail: 'Exited fullscreen mode inside desktop shell',
      flagged: true,
    });
    emitProctorEventToRenderer('fullscreen_exit', `Exited fullscreen inside ${APP_DISPLAY_NAME}`);
    if (KIOSK_ON_START) {
      setTimeout(() => {
        if (examState === 'active' && examWin && !examWin.isDestroyed()) {
          enableExamLockdown(examWin);
        }
      }, 100);
    }
  });

  examWin.on('close', async (event) => {
    if (allowWindowClose || examState !== 'active') return;
    event.preventDefault();
    const choice = dialog.showMessageBoxSync(examWin, {
      type: 'warning',
      buttons: ['Return to Exam', 'Leave Exam & Close App'],
      defaultId: 0,
      cancelId: 0,
      title: 'Exam Still In Progress',
      message: 'Your exam is still active and has NOT been submitted.',
      detail: 'Closing the app mid-exam is recorded as a proctoring violation. Your saved answers and timer remain untouched if you return via Continue Test.',
    });
    if (choice === 1) {
      allowWindowClose = true;
      disableExamLockdown(examWin);
      enqueueTelemetryEvent({
        category: 'lifecycle',
        type: 'app-closed-during-exam',
        detail: 'Student closed desktop application before submitting',
        flagged: true,
      });
      await reportMidExamCloseViolation();
      await flushTelemetry('mid-exam-close', false);
      await uploadProctoringReport(exchangeResult?.assignmentId, 'app-closed-during-exam');
      stopTelemetryLoops();
      examWin.close();
    }
  });

  examWin.on('closed', async () => {
    const wasActive = !allowWindowClose && (examState === 'active' || examState === 'paused');
    const targetAssignmentId = exchangeResult?.assignmentId;

    stopTelemetryLoops();
    if (blurConfirmTimer) {
      clearTimeout(blurConfirmTimer);
      blurConfirmTimer = null;
    }
    examWin = null;
    examState = 'idle';

    if (wasActive) {
      enqueueTelemetryEvent({
        category: 'lifecycle',
        type: 'app-closed-during-exam',
        detail: 'Exam window closed unexpectedly before completion',
        flagged: true,
      });
      writeOfflineQueueSnapshot();
      savePendingReportToQueue(
        targetAssignmentId,
        buildSessionReport(targetAssignmentId, 'window-closed-unexpectedly')
      );
      await flushTelemetry('window-closed-unexpectedly', false);
      await uploadProctoringReport(targetAssignmentId, 'window-closed-unexpectedly');
    }
  });

  enqueueTelemetryEvent({
    category: 'lifecycle',
    type: 'exam-window-opened',
    detail: `Loaded ${exchangeResult.examPath}`,
    flagged: false,
  });

  startTelemetryLoops();
  examWin.loadURL(targetUrl);
}

// ---------- Screen & Power Listeners ----------
function registerGlobalSystemListeners() {
  const pushDisplay = () => {
    const state = getNativeDisplayState();
    if (examWin && !examWin.isDestroyed()) {
      examWin.webContents.send('desktop:display-change', state);
      if (examState === 'active' && state.isExtended && !lastReportedDisplayMulti) {
        enqueueTelemetryEvent({
          category: 'display',
          type: 'second_monitor_detected',
          detail: `Detected ${state.displayCount} connected displays mid-exam`,
          flagged: true,
        });
        emitProctorEventToRenderer(
          'second_monitor_detected',
          `Detected ${state.displayCount} displays`
        );
      }
    }
    lastReportedDisplayMulti = state.isExtended;
  };

  screen.on('display-added', pushDisplay);
  screen.on('display-removed', pushDisplay);
  screen.on('display-metrics-changed', pushDisplay);

  powerMonitor.on('lock-screen', () => {
    enqueueTelemetryEvent({
      category: 'lock',
      type: 'screen-locked',
      detail: 'Operating system screen locked',
      flagged: true,
    });
    if (examState === 'active') {
      emitProctorEventToRenderer('screen_idle_off', 'Screen was locked');
    }
  });

  powerMonitor.on('unlock-screen', () => {
    enqueueTelemetryEvent({
      category: 'lock',
      type: 'screen-unlocked',
      detail: 'Operating system screen unlocked',
      flagged: false,
    });
  });

  powerMonitor.on('suspend', () => {
    enqueueTelemetryEvent({
      category: 'lock',
      type: 'system-suspended',
      detail: 'Computer entered sleep / suspend state',
      flagged: true,
    });
    if (examState === 'active') {
      emitProctorEventToRenderer('screen_idle_off', 'System entered sleep mode');
    }
  });
}

// ---------- Origin / Sender Verification for IPC ----------
function assertConsentSender(event) {
  if (!consentWin || consentWin.isDestroyed() || event.sender !== consentWin.webContents) {
    throw new Error('Unauthorized IPC caller');
  }
}

function assertExamSender(event) {
  if (!examWin || examWin.isDestroyed() || event.sender !== examWin.webContents) {
    throw new Error('Unauthorized desktop IPC caller');
  }
  const senderUrl = event.senderFrame?.url || event.sender.getURL();
  if (!activeLaunch?.portalOrigin || !isAllowedNavigationUrl(senderUrl, activeLaunch.portalOrigin)) {
    throw new Error('Blocked IPC request from untrusted origin');
  }
}

// ---------- Consent IPC Handlers ----------
ipcMain.handle('consent:get-state', (event) => {
  assertConsentSender(event);
  return { ...consentViewState, appVersion: APP_VERSION, queuedLogsCount: countQueuedFiles() };
});

ipcMain.handle('consent:recheck', async (event) => {
  assertConsentSender(event);
  const [progs, disp] = await Promise.all([
    getRunningProgramNames(),
    Promise.resolve(getNativeDisplayState()),
  ]);
  return {
    blocked: progs.flagged.length > 0 || disp.isExtended,
    blockedApps: progs.flagged,
    multipleDisplays: disp.isExtended,
    displayCount: disp.displayCount,
  };
});

ipcMain.handle('consent:check-and-start', async (event, payload) => {
  assertConsentSender(event);
  if (!payload || payload.agreed !== true) {
    throw new Error('You must agree to the monitoring notice before continuing.');
  }
  if (!exchangeResult) {
    throw new Error(`No active exam launch found. Please start the exam from ${APP_DISPLAY_NAME} in your browser.`);
  }

  const [progs, disp] = await Promise.all([
    getRunningProgramNames(),
    Promise.resolve(getNativeDisplayState()),
  ]);

  if (progs.flagged.length > 0 || disp.isExtended) {
    return {
      blocked: true,
      blockedApps: progs.flagged,
      multipleDisplays: disp.isExtended,
      displayCount: disp.displayCount,
    };
  }

  initialProgramsSnapshot = progs.all;
  latestProgramsSnapshot = progs.all;
  openExamWindow();

  if (consentWin && !consentWin.isDestroyed()) {
    consentWin.close();
  }
  return { blocked: false };
});

ipcMain.handle('consent:retry-queued-logs', async (event) => {
  assertConsentSender(event);
  return retryQueuedOfflineUploads();
});

ipcMain.handle('consent:open-external', async (event, payload) => {
  assertConsentSender(event);
  const url = String(payload?.url || '').trim();
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    await shell.openExternal(url);
    return true;
  } catch {
    return false;
  }
});

// ---------- Exam Desktop IPC Handlers ----------
ipcMain.handle('desktop:consume-launch-auth', (event) => {
  assertExamSender(event);
  const payload = pendingAuthPayload;
  pendingAuthPayload = null; // strict one-time consume
  return payload;
});

ipcMain.handle('desktop:get-version', (event) => {
  assertExamSender(event);
  return APP_VERSION;
});

ipcMain.handle('desktop:get-system-info', async (event) => {
  assertExamSender(event);
  if (systemInfoCache) return { ...systemInfoCache, version: APP_VERSION };
  const collected = await collectDeviceAndNetworkInfo();
  return { ...collected.deviceInfo, version: APP_VERSION };
});

ipcMain.handle('desktop:get-display-state', (event) => {
  assertExamSender(event);
  return getNativeDisplayState();
});

ipcMain.handle('desktop:check-readiness', async (event) => {
  assertExamSender(event);
  const [progs, disp] = await Promise.all([
    getRunningProgramNames(),
    Promise.resolve(getNativeDisplayState()),
  ]);
  return {
    version: APP_VERSION,
    os: systemInfoCache?.os?.distro || process.platform,
    blockedApps: progs.flagged,
    displayCount: disp.displayCount,
    isExtended: disp.isExtended,
    policyAllowed: true,
  };
});

ipcMain.handle('desktop:enter-fullscreen', (event) => {
  assertExamSender(event);
  if (!examWin || examWin.isDestroyed()) return false;
  if (examState === 'active') {
    enableExamLockdown(examWin);
  } else {
    examWin.setFullScreen(true);
  }
  return true;
});

ipcMain.handle('desktop:exit-fullscreen', (event) => {
  assertExamSender(event);
  if (!examWin || examWin.isDestroyed()) return false;
  disableExamLockdown(examWin);
  return true;
});

ipcMain.handle('desktop:capture-screenshot', async (event) => {
  assertExamSender(event);
  if (examState !== 'active' || !captureOnViolation) return null;
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1280, height: 720 },
    });
    if (!sources.length) return null;
    const primary = sources[0];
    const jpegBuffer = primary.thumbnail.toJPEG(68);
    return {
      dataUrl: `data:image/jpeg;base64,${jpegBuffer.toString('base64')}`,
      width: 1280,
      height: 720,
    };
  } catch {
    return null;
  }
});

ipcMain.handle('desktop:exam-state', async (event, payload) => {
  assertExamSender(event);
  if (!payload || typeof payload !== 'object') return false;

  const nextState = payload.state;
  if (typeof payload.sessionId === 'string' && payload.sessionId) {
    currentSessionId = payload.sessionId;
  }
  if (typeof payload.captureOnViolation === 'boolean') {
    captureOnViolation = payload.captureOnViolation;
  }

  const prevState = examState;
  examState = nextState;

  if (nextState === 'active' && prevState !== 'active') {
    if (!examStartedAt) examStartedAt = new Date().toISOString();
    enqueueTelemetryEvent({
      category: 'lifecycle',
      type: 'exam-started',
      detail: 'Exam session became active inside desktop shell',
      flagged: false,
    });
    enableExamLockdown(examWin);
    flushTelemetry('exam-started', false);
  } else if (nextState === 'submitted' || nextState === 'aborted') {
    allowWindowClose = true;
    enqueueTelemetryEvent({
      category: 'lifecycle',
      type: 'exam-ended',
      detail: `Exam finished with state: ${nextState}`,
      flagged: false,
    });
    disableExamLockdown(examWin);
    await flushTelemetry(nextState, true);
    await uploadProctoringReport(exchangeResult?.assignmentId || payload.assignmentId, nextState);
    stopTelemetryLoops();
  }
  return true;
});

ipcMain.handle('desktop:flush-telemetry', async (event, payload) => {
  assertExamSender(event);
  await flushTelemetry(payload?.reason || 'renderer-flush', false);
  return { ok: true };
});

// ---------- App Lifecycle ----------
if (gotLock) {
  app.whenReady().then(async () => {
    if (process.platform === 'darwin' && app.dock && fs.existsSync(APP_ICON_PATH)) {
      app.dock.setIcon(APP_ICON_PATH);
    }
    registerGlobalSystemListeners();
    await retryQueuedOfflineUploads().catch(() => {});
    offlineRetryTimer = setInterval(() => {
      retryQueuedOfflineUploads().catch(() => {});
    }, 30000);

    const launchArg = process.argv.find((a) =>
      String(a).toLowerCase().startsWith(`${PROTOCOL_SCHEME}://`)
    );

    if (launchArg) {
      await handleDeepLink(launchArg);
    } else {
      showConsentWindow({
        phase: 'waiting',
        message: `Please click Start Test or Continue Test on ${APP_DISPLAY_NAME} in your web browser to launch your exam securely.`,
      });
    }
  });
}

app.on('before-quit', () => {
  if (!allowWindowClose && (examState === 'active' || examState === 'paused')) {
    enqueueTelemetryEvent({
      category: 'lifecycle',
      type: 'app-closed-during-exam',
      detail: 'Application quit before exam completion',
      flagged: true,
    });
    writeOfflineQueueSnapshot();
    savePendingReportToQueue(
      exchangeResult?.assignmentId,
      buildSessionReport(exchangeResult?.assignmentId, 'app-before-quit')
    );
    stopTelemetryLoops();
  }
});

app.on('window-all-closed', async () => {
  if (offlineRetryTimer) {
    clearInterval(offlineRetryTimer);
    offlineRetryTimer = null;
  }
  stopTelemetryLoops();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
