const $ = (id) => document.getElementById(id);

let currentDownloads = { windows: '', macos: '', linux: '' };

function showPanel(panelId) {
  const ids = ['panel-waiting', 'panel-exchanging', 'panel-update', 'panel-error', 'panel-consent'];
  ids.forEach((id) => {
    const el = $(id);
    if (el) el.hidden = id !== panelId;
  });
}

function renderBlocked(result) {
  const issues = [];
  if (result?.multipleDisplays) {
    issues.push(`Multiple displays detected (${result.displayCount}). Disconnect external monitors and keep only 1 screen.`);
  }
  (result?.blockedApps || []).forEach((appName) => {
    issues.push(`Close blocked / remote-access program: ${appName}`);
  });

  if (issues.length === 0) {
    $('blocked-box').hidden = true;
    return false;
  }

  $('blocked-box').hidden = false;
  const list = $('blocked-list');
  list.replaceChildren();
  issues.forEach((text) => {
    const li = document.createElement('li');
    li.textContent = text;
    list.append(li);
  });
  return true;
}

function applyState(state) {
  if (!state) return;
  $('app-version').textContent = `v${state.appVersion || '1.1.1'}`;
  currentDownloads = state.downloads || { windows: '', macos: '', linux: '' };

  if (state.queuedLogsCount > 0) {
    $('queued-banner').hidden = false;
    $('queued-text').textContent = `${state.queuedLogsCount} offline telemetry file(s) queued to upload.`;
  } else {
    $('queued-banner').hidden = true;
  }

  switch (state.phase) {
    case 'exchanging':
      showPanel('panel-exchanging');
      $('exchanging-message').textContent = state.message || 'Connecting securely to Coding Gita Exam Portal...';
      break;
    case 'update_required':
      showPanel('panel-update');
      $('update-message').textContent = state.message || 'Please update the app';
      $('update-actual').textContent = `v${state.appVersion || 'unknown'}`;
      $('update-min').textContent = state.minVersion ? `v${state.minVersion}` : 'Latest';
      $('btn-download-win').hidden = !currentDownloads.windows;
      $('btn-download-mac').hidden = !currentDownloads.macos;
      $('btn-download-linux').hidden = !currentDownloads.linux;
      break;
    case 'error':
      showPanel('panel-error');
      $('error-message').textContent = state.message || 'Launch failed.';
      break;
    case 'consent':
      showPanel('panel-consent');
      $('consent-exam-title').textContent = state.testTitle || 'Proctored Exam';
      $('agree').checked = false;
      $('btn-start').disabled = true;
      $('blocked-box').hidden = true;
      $('consent-error').textContent = '';
      break;
    default:
      showPanel('panel-waiting');
      break;
  }
}

$('agree').addEventListener('change', () => {
  $('btn-start').disabled = !$('agree').checked;
});

$('btn-start').addEventListener('click', async () => {
  $('consent-error').textContent = '';
  $('btn-start').disabled = true;
  try {
    const result = await window.consentAPI.checkAndStart($('agree').checked);
    if (result?.blocked) {
      renderBlocked(result);
      $('btn-start').disabled = !$('agree').checked;
    }
  } catch (err) {
    $('consent-error').textContent = String(err.message || err).replace(
      /^Error invoking remote method '.*?': Error: /,
      ''
    );
    $('btn-start').disabled = !$('agree').checked;
  }
});

$('btn-recheck').addEventListener('click', async () => {
  const result = await window.consentAPI.recheck();
  if (!renderBlocked(result)) {
    $('btn-start').disabled = !$('agree').checked;
  }
});

$('btn-retry-queue').addEventListener('click', async () => {
  $('btn-retry-queue').disabled = true;
  try {
    await window.consentAPI.retryQueuedLogs();
  } finally {
    $('btn-retry-queue').disabled = false;
  }
});

$('btn-download-win').addEventListener('click', () => {
  if (currentDownloads.windows) window.consentAPI.openExternalUrl(currentDownloads.windows);
});

$('btn-download-mac').addEventListener('click', () => {
  if (currentDownloads.macos) window.consentAPI.openExternalUrl(currentDownloads.macos);
});

$('btn-download-linux').addEventListener('click', () => {
  if (currentDownloads.linux) window.consentAPI.openExternalUrl(currentDownloads.linux);
});

window.consentAPI.onStateChange(applyState);
window.consentAPI.getState().then(applyState).catch(() => {});
