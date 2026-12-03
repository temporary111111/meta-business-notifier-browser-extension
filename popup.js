'use strict';

const $ = (id) => document.getElementById(id);

let monitorTab = null;
let state = null;
let refreshTimer = null;
let alertInfo = null;
let alertFormLoaded = false;
let blindFormLoaded = false;
let alertSaveTimer = null;
let blindSaveTimer = null;

/* ------------------------------------------------------------------ */
/* tab discovery + messaging                                           */
/* ------------------------------------------------------------------ */
async function queryCandidates() {
  try {
    const tabs = await chrome.tabs.query({});
    return tabs.filter(
      (t) => t.url && /^https:\/\/business\.facebook\.com\//.test(t.url) && t.id != null
    );
  } catch {
    return [];
  }
}

function send(tabId, msg) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, msg, (res) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(res);
    });
  });
}

// background messaging never rejects: the popup must still work when the
// service worker is waking up
function sendBg(msg) {
  return new Promise((resolve) => {
    try {
      if (!chrome.runtime || !chrome.runtime.id) {
        resolve(null);
        return;
      }
      chrome.runtime.sendMessage(msg, (res) => {
        void chrome.runtime.lastError;
        resolve(res || null);
      });
    } catch {
      resolve(null);
    }
  });
}

async function findMonitorTab() {
  const candidates = await queryCandidates();
  let fallback = null;
  for (const t of candidates) {
    try {
      const res = await send(t.id, { type: 'ping' });
      if (res && res.ok) {
        if (res.state && res.state.armed) return t; // a real monitor tab
        if (!fallback) fallback = t;
      }
    } catch {
      /* content script not there yet */
    }
  }
  return fallback;
}

async function call(msg) {
  if (!monitorTab) monitorTab = await findMonitorTab();
  if (!monitorTab) throw new Error('no monitor tab');
  const res = await send(monitorTab.id, msg);
  if (!res || !res.ok) throw new Error((res && res.error) || 'no response');
  return res;
}

/* ------------------------------------------------------------------ */
/* formatting                                                          */
/* ------------------------------------------------------------------ */
function rel(ms) {
  if (!isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return '0s';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  return m + 'm ' + (s % 60) + 's';
}

function clock(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function reasonLabel(reason) {
  switch (reason) {
    case 'nav-missing':
      return 'Nawala ang inbox nav';
    case 'not-inbox':
      return 'Naka-navigate palayo ang tab';
    case 'mismatch':
      return 'Hindi magkasundo ang detectors';
    case 'frozen':
      return 'Hindi nagre-report ang tab';
    case 'tab-closed':
      return 'Sarado ang monitoring tab';
    case 'tab-discarded':
      return 'Na-discard ang monitoring tab';
    case 'simulated':
      return 'Simulated blind (test)';
    default:
      return 'Hindi makabasa';
  }
}

function detectorHtml(d) {
  if (d === 'ok') return '<span class="ok">ok</span>';
  if (d === 'missing') return '<span class="badT">missing</span>';
  if (d === 'empty') return '<span class="warnT">empty</span>';
  if (d === 'fail') return '<span class="badT">fail</span>';
  return '<span class="warnT">' + d + '</span>';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ------------------------------------------------------------------ */
/* rendering                                                           */
/* ------------------------------------------------------------------ */
function showEmpty(show) {
  $('empty').classList.toggle('hidden', !show);
  $('main').classList.toggle('hidden', show);
  $('focusTab').disabled = show;
}

function renderStatusLine() {
  const now = Date.now();
  const parts = [];

  if (!state) {
    parts.push('<span class="warnT">walang monitor tab</span>');
    if (alertInfo && alertInfo.alertKind) {
      parts.push(
        '<span class="badT">' +
          (alertInfo.alertKind === 'blind' ? 'blind alarm' : 'tumutunog') +
          '</span>'
      );
    }
  } else {
    if (!state.armed) parts.push('<span class="warnT">dormant</span>');
    else if (state.navFound) parts.push('<span class="ok">✓ inbox</span>');
    else parts.push('<span class="badT">✗ walang inbox nav</span>');

    if (alertInfo && alertInfo.alertKind === 'blind') {
      parts.push('<span class="badT">blind alarm</span>');
    } else if (alertInfo && alertInfo.alertKind === 'message') {
      parts.push('<span class="badT">tumutunog</span>');
    } else if (alertInfo && alertInfo.blind && alertInfo.blindSnoozeUntil > now) {
      parts.push('<span class="warnT">blind · snoozed</span>');
    } else if (state.quiet) {
      parts.push(
        '<span class="warnT">quiet · ' + escapeHtml(state.quietReason || 'typing') + '</span>'
      );
    } else {
      parts.push('alert idle');
    }

    if (alertInfo && alertInfo.blind) {
      const gap = alertInfo.blindSince ? now - alertInfo.blindSince : 0;
      parts.push(
        '<span class="badT">blind ' +
          rel(gap) +
          (alertInfo.blindReason ? ' · ' + escapeHtml(alertInfo.blindReason) : '') +
          '</span>'
      );
    } else if (state.lossSince) {
      parts.push(
        '<span class="warnT">warning ' +
          rel(now - state.lossSince) +
          ' / ' +
          (state.blindAfterSec || 5) +
          's</span>'
      );
    } else {
      parts.push('<span class="ok">blind ok</span>');
    }
  }

  $('statusLine').innerHTML = parts.join('<span class="sep"> · </span>');
}

function render() {
  if (!state && !(alertInfo && alertInfo.alerting)) {
    showEmpty(true);
    renderStatusLine();
    return;
  }

  if (!state) {
    // no monitoring tab, but an alarm is still ringing (e.g. tab was closed)
    showEmpty(false);
    $('dot').className = 'dot bad';
    $('num').textContent = '–';
    $('num').className = 'num';
    $('delta').textContent = '';
    $('routeLine').innerHTML = '<span class="badT">walang monitoring tab</span>';
    $('events').innerHTML = '<div class="t">wala pa</div>';
    renderStatusLine();
    updateSummaries();
    return;
  }
  showEmpty(false);

  const status = alertInfo && alertInfo.blind ? 'bad' : state.blind ? 'bad' : state.lossSince || !state.navFound ? 'warn' : 'ok';
  $('dot').className = 'dot ' + status;
  $('ver').textContent = state.build || '0.3.0';

  $('num').textContent = state.count === null ? '–' : String(state.count);
  $('num').className = 'num' + (state.count > 0 ? ' hot' : '');

  if (state.prev !== null && state.count !== null && state.count !== state.prev) {
    const d = state.count - state.prev;
    $('delta').textContent = (d > 0 ? '+' : '') + d;
  } else {
    $('delta').textContent = '';
  }

  $('routeLine').innerHTML = state.armed
    ? (state.navFound ? '<span class="ok">✓ inbox nav</span>' : '<span class="badT">✗ walang inbox nav</span>') +
      ' · ' + escapeHtml(state.route || '—')
    : '<span class="warnT">dormant</span> · hindi pa naabot ang inbox route';

  // simulator state
  const f = state.fake;
  $('fakeState').innerHTML =
    f === null
      ? 'Walang simulation. Live ang binabasa.'
      : '<span class="warnT">Simulated: ' + f + ' unread</span> — hindi ito totoong count.';

  $('panelToggle').checked = !!state.panelVisible;

  // events
  const rows = (state.events || []).slice(0, 10).map((e) => {
    return (
      '<div><span class="t">' + clock(e.t) + '</span> ' +
      '<span class="' + escapeHtml(e.kind) + '">' + escapeHtml(e.msg) + '</span></div>'
    );
  });
  $('events').innerHTML = rows.join('') || '<div class="t">wala pa</div>';

  renderStatusLine();
  updateSummaries();
}

/* ------------------------------------------------------------------ */
/* alert settings                                                      */
/* ------------------------------------------------------------------ */
function readAlertForm() {
  return {
    sound: $('soundSel').value,
    ringSec: parseFloat($('ringSec').value) || 1.5,
    pauseSec: parseFloat($('pauseSec').value) || 8.5,
    escalateAfterMin: Math.max(0, parseInt($('escalateMin').value, 10) || 0),
    maxRingMin: Math.max(0, parseInt($('maxRingMin').value, 10) || 0),
    volume: Math.max(0, Math.min(100, parseInt($('volume').value, 10) || 0)) / 100,
    toast: $('toastToggle').checked,
    openOnStartup: $('openOnStartup').checked,
    quietWhileReplying: $('quietWhileReplying').checked,
    quietAfterSec: Math.max(5, parseInt($('quietAfterSec').value, 10) || 20),
    quietGraceSec: Math.max(0, parseInt($('quietGraceSec').value, 10) || 0),
    stopOnComposerClick: $('stopOnComposerClick').checked,
  };
}

function fillAlertForm(s) {
  if (!s) return;
  $('soundSel').value = s.sound || 'dingdong';
  $('ringSec').value = s.ringSec != null ? s.ringSec : 1.5;
  $('pauseSec').value = s.pauseSec != null ? s.pauseSec : 8.5;
  $('escalateMin').value = s.escalateAfterMin != null ? s.escalateAfterMin : 2;
  $('maxRingMin').value = s.maxRingMin != null ? s.maxRingMin : 30;
  const vol = Math.round((s.volume != null ? s.volume : 0.8) * 100);
  $('volume').value = String(vol);
  $('volLabel').textContent = vol + '%';
  $('toastToggle').checked = s.toast !== false;
  $('openOnStartup').checked = s.openOnStartup !== false;
  $('quietWhileReplying').checked = s.quietWhileReplying !== false;
  $('quietAfterSec').value = s.quietAfterSec != null ? s.quietAfterSec : 20;
  $('quietGraceSec').value = s.quietGraceSec != null ? s.quietGraceSec : 45;
  $('stopOnComposerClick').checked = !!s.stopOnComposerClick;
  alertFormLoaded = true;
  updateSummaries();
}

function renderAlert(info) {
  if (!info || !info.settings) {
    $('alertState').innerHTML = '<span class="warnT">background off</span>';
    $('testSound').disabled = true;
    $('stopAlert').disabled = true;
    $('alertRow').hidden = true;
    return;
  }
  if (!alertFormLoaded && info.settings) fillAlertForm(info.settings);

  $('alertState').innerHTML =
    info.alertKind === 'message'
      ? '<span class="ringing">● tumutunog</span>'
      : info.alertKind === 'blind'
      ? '<span class="warnT">blind ang priority</span>'
      : state && state.quiet
      ? '<span class="warnT">quiet · ' + escapeHtml(state.quietReason || 'typing') + '</span>'
      : 'idle';

  $('testSound').disabled = !!info.alerting;

  const row = $('alertRow');
  row.hidden = !info.alerting;
  if (info.alerting) {
    const blind = info.alertKind === 'blind';
    const snooze = (info.blindSettings && info.blindSettings.snoozeMin) || 5;
    $('stopAlert').textContent = blind ? 'Snooze ' + snooze + 'm' : 'Stop alert';
    $('stopHint').textContent = blind
      ? 'Babalik ang alarm pagkatapos ng snooze kung blind pa rin.'
      : 'Hihinto ang tunog kapag nabasa na.';
    $('stopAlert').disabled = false;
  }
}

function updateSummaries() {
  if (alertFormLoaded) {
    $('alertMeta').textContent =
      ($('ringSec').value || '1.5') +
      's / ' +
      ($('pauseSec').value || '8.5') +
      's · ' +
      ($('volume').value || '80') +
      '%';
  }
  if (blindFormLoaded) {
    $('blindMeta').textContent =
      ($('blindAfterSec').value || '5') +
      's → ' +
      ($('blindEscRepeatSec').value || '2') +
      's · ' +
      ($('blindVolume').value || '100') +
      '%';
  }
  $('readerMeta').textContent = $('panelToggle').checked ? 'panel on' : 'panel off';
  $('simMeta').textContent = state && state.fake !== null && state.fake !== undefined ? 'sim ' + state.fake : 'live';
  $('eventsMeta').textContent = state && state.events ? String(state.events.length) : '0';
}

/* ------------------------------------------------------------------ */
/* blind settings                                                      */
/* ------------------------------------------------------------------ */
function readBlindForm() {
  return {
    enabled: $('blindEnabled').checked,
    afterSec: Math.max(1, parseInt($('blindAfterSec').value, 10) || 5),
    repeatSec: Math.max(1, parseInt($('blindRepeatSec').value, 10) || 4),
    escalateAfterSec: Math.max(1, parseInt($('blindEscAfterSec').value, 10) || 20),
    escalateRepeatSec: Math.max(1, parseInt($('blindEscRepeatSec').value, 10) || 2),
    continuousAfterSec: Math.max(0, parseInt($('blindContinuousSec').value, 10) || 0),
    maxMin: Math.max(0, parseInt($('blindMaxMin').value, 10) || 0),
    sound: $('blindSoundSel').value,
    volume: Math.max(0, Math.min(100, parseInt($('blindVolume').value, 10) || 0)) / 100,
    toast: $('blindToast').checked,
  };
}

function fillBlindForm(s) {
  if (!s) return;
  $('blindEnabled').checked = s.enabled !== false;
  $('blindAfterSec').value = s.afterSec != null ? s.afterSec : 5;
  $('blindRepeatSec').value = s.repeatSec != null ? s.repeatSec : 4;
  $('blindEscAfterSec').value = s.escalateAfterSec != null ? s.escalateAfterSec : 20;
  $('blindEscRepeatSec').value = s.escalateRepeatSec != null ? s.escalateRepeatSec : 2;
  $('blindContinuousSec').value = s.continuousAfterSec != null ? s.continuousAfterSec : 60;
  $('blindMaxMin').value = s.maxMin != null ? s.maxMin : 0;
  $('blindSoundSel').value = s.sound || 'siren';
  const vol = Math.round((s.volume != null ? s.volume : 1) * 100);
  $('blindVolume').value = String(vol);
  $('blindVolLabel').textContent = vol + '%';
  $('blindToast').checked = s.toast !== false;
  blindFormLoaded = true;
  updateSummaries();
}

function renderBlind(info) {
  if (!info || !info.blindSettings) {
    $('blindState').innerHTML = '<span class="warnT">background off</span>';
    $('testBlind').disabled = true;
    $('simBlind').disabled = !state;
    $('simBlindFull').disabled = !state;
    return;
  }
  if (!blindFormLoaded && info.blindSettings) fillBlindForm(info.blindSettings);

  const now = Date.now();
  if (info.blind) {
    const gap = info.blindSince ? now - info.blindSince : 0;
    $('blindState').innerHTML =
      '<span class="badT">BLIND ' +
      rel(gap) +
      '</span>' +
      (info.blindReason ? ' · ' + escapeHtml(reasonLabel(info.blindReason)) : '');
  } else if (info.blindSnoozeUntil > now) {
    $('blindState').innerHTML =
      '<span class="warnT">snoozed ' + rel(info.blindSnoozeUntil - now) + '</span>';
  } else {
    $('blindState').innerHTML =
      '<span class="ok">ok</span> · alarm after ' + (info.blindSettings.afterSec || 5) + 's';
  }

  $('testBlind').disabled = !!info.alerting;
  $('simBlind').disabled = !state || !!info.alerting;
  $('simBlindFull').disabled = !state || !!info.alerting;
}

/* ------------------------------------------------------------------ */
/* save (debounced per section)                                        */
/* ------------------------------------------------------------------ */
async function saveAlert() {
  const settings = readAlertForm();
  const res = await sendBg({ type: 'mbs:setSettings', section: 'alert', settings });
  if (res && res.ok) alertInfo = Object.assign({}, alertInfo, { settings: res.settings });
  // mirror the quiet window in the content script immediately, even if the
  // storage event is delayed while the tab is busy
  if (monitorTab) call({ type: 'setAlertSettings', settings }).catch(() => {});
}

async function saveBlind() {
  const res = await sendBg({ type: 'mbs:setSettings', section: 'blind', settings: readBlindForm() });
  if (res && res.ok) alertInfo = Object.assign({}, alertInfo, { blindSettings: res.blindSettings });
  // mirror the threshold in the content script immediately, even if the
  // storage event is delayed while the tab is busy
  if (monitorTab) call({ type: 'setBlindSettings', settings: readBlindForm() }).catch(() => {});
}

function scheduleAlertSave() {
  clearTimeout(alertSaveTimer);
  alertSaveTimer = setTimeout(saveAlert, 250);
}

function scheduleBlindSave() {
  clearTimeout(blindSaveTimer);
  blindSaveTimer = setTimeout(saveBlind, 250);
}

/* ------------------------------------------------------------------ */
/* refresh loop                                                        */
/* ------------------------------------------------------------------ */
async function refresh() {
  // the popup can outlive an extension reload for a moment; stop quietly
  // instead of logging "Extension context invalidated" as an extension error
  if (!chrome.runtime || !chrome.runtime.id) {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = null;
    return;
  }

  alertInfo = await sendBg({ type: 'mbs:getAlert' });

  try {
    if (!monitorTab || monitorTab.id == null) monitorTab = await findMonitorTab();
    if (!monitorTab) {
      state = null;
    } else {
      const res = await send(monitorTab.id, { type: 'getState' });
      state = res && res.ok ? res.state : null;
    }
  } catch {
    monitorTab = null;
    state = null;
  }

  render();
  renderAlert(alertInfo);
  renderBlind(alertInfo);
  renderStatusLine();
}

/* ------------------------------------------------------------------ */
/* wiring                                                              */
/* ------------------------------------------------------------------ */
async function withErrors(fn) {
  try {
    await fn();
  } catch (e) {
    $('events').innerHTML =
      '<div class="badT">' + escapeHtml(String(e && e.message ? e.message : e)) + '</div>';
  }
  await refresh();
}

/* simulator */
$('fakeSet').addEventListener('click', () =>
  withErrors(async () => {
    const v = Math.max(0, parseInt($('fakeValue').value, 10) || 0);
    await call({ type: 'setFake', value: v });
  })
);

$('fakeBump').addEventListener('click', () =>
  withErrors(async () => {
    const base = state && state.count != null ? state.count : 0;
    const v = base + 1;
    $('fakeValue').value = String(v);
    await call({ type: 'setFake', value: v });
  })
);

$('fakeClear').addEventListener('click', () =>
  withErrors(async () => {
    await call({ type: 'setFake', value: null });
  })
);

/* reader */
$('panelToggle').addEventListener('change', () =>
  withErrors(async () => {
    await call({ type: 'setPanel', value: $('panelToggle').checked });
  })
);

$('forceScan').addEventListener('click', () =>
  withErrors(async () => {
    await call({ type: 'scan' });
  })
);

$('resetPanel').addEventListener('click', () =>
  withErrors(async () => {
    await call({ type: 'resetPanel' });
  })
);

/* message alert */
[
  'soundSel',
  'ringSec',
  'pauseSec',
  'escalateMin',
  'maxRingMin',
  'toastToggle',
  'openOnStartup',
  'quietWhileReplying',
  'quietAfterSec',
  'quietGraceSec',
  'stopOnComposerClick',
].forEach((id) => {
  $(id).addEventListener('change', () => {
    updateSummaries();
    scheduleAlertSave();
  });
});

$('volume').addEventListener('input', () => {
  $('volLabel').textContent = $('volume').value + '%';
  updateSummaries();
  scheduleAlertSave();
});

$('testSound').addEventListener('click', () =>
  withErrors(async () => {
    await saveAlert();
    const res = await sendBg({ type: 'mbs:testSound', kind: 'message', settings: readAlertForm() });
    if (res && !res.ok) throw new Error(res.error || 'test failed');
  })
);

/* blind alarm */
[
  'blindEnabled',
  'blindAfterSec',
  'blindRepeatSec',
  'blindEscAfterSec',
  'blindEscRepeatSec',
  'blindContinuousSec',
  'blindMaxMin',
  'blindSoundSel',
  'blindToast',
].forEach((id) => {
  $(id).addEventListener('change', () => {
    updateSummaries();
    scheduleBlindSave();
  });
});

$('blindVolume').addEventListener('input', () => {
  $('blindVolLabel').textContent = $('blindVolume').value + '%';
  updateSummaries();
  scheduleBlindSave();
});

$('testBlind').addEventListener('click', () =>
  withErrors(async () => {
    await saveBlind();
    const res = await sendBg({ type: 'mbs:testSound', kind: 'blind', settings: readBlindForm() });
    if (res && !res.ok) throw new Error(res.error || 'test failed');
  })
);

$('simBlind').addEventListener('click', () =>
  withErrors(async () => {
    await saveBlind();
    await call({ type: 'simulateBlind', durationMs: 30000 });
  })
);

$('simBlindFull').addEventListener('click', () =>
  withErrors(async () => {
    await saveBlind();
    // enough to pass the continuous stage (60s by default), then recover
    const cont = Math.max(30, parseInt($('blindContinuousSec').value, 10) || 60);
    await call({ type: 'simulateBlind', durationMs: (cont + 10) * 1000 });
  })
);

$('stopAlert').addEventListener('click', () =>
  withErrors(async () => {
    await sendBg({ type: 'mbs:stop' });
  })
);

/* header actions */
$('focusTab').addEventListener('click', () =>
  withErrors(async () => {
    if (!monitorTab) monitorTab = await findMonitorTab();
    if (!monitorTab) return;
    await chrome.tabs.update(monitorTab.id, { active: true });
    if (monitorTab.windowId != null) {
      await chrome.windows.update(monitorTab.windowId, { focused: true });
    }
  })
);

$('openInbox').addEventListener('click', () =>
  withErrors(async () => {
    const tab = await chrome.tabs.create({
      url: 'https://business.facebook.com/latest/inbox/all/',
      pinned: true,
    });
    monitorTab = tab;
    setTimeout(refresh, 2500);
  })
);

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */
refresh();
refreshTimer = setInterval(refresh, 1200);
window.addEventListener('unload', () => clearInterval(refreshTimer));
