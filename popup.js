'use strict';

const $ = (id) => document.getElementById(id);

const BLIND_OPTIONS = [60000, 180000, 300000, 900000];

let monitorTab = null;
let state = null;
let refreshTimer = null;
let alertInfo = null;
let formLoaded = false;
let saveTimer = null;

/* ------------------------------------------------------------------ */
/* tab discovery + messaging                                           */
/* ------------------------------------------------------------------ */
async function queryCandidates() {
  const tabs = await chrome.tabs.query({});
  return tabs.filter(
    (t) => t.url && /^https:\/\/business\.facebook\.com\//.test(t.url) && t.id != null
  );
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

function render() {
  if (!state) {
    showEmpty(true);
    return;
  }
  showEmpty(false);

  const status = state.blind ? 'bad' : !state.navFound ? 'warn' : 'ok';
  $('dot').className = 'dot ' + status;
  $('ver').textContent = state.build || '0.1.0';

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

  $('source').textContent =
    state.source === 'fake'
      ? 'fake (simulated)'
      : state.source === 'A'
      ? 'A · live region'
      : state.source === 'B'
      ? 'B · visible pill'
      : state.source || '—';

  $('detectors').innerHTML =
    'A ' + detectorHtml(state.detectors.A) + ' · B ' + detectorHtml(state.detectors.B);

  $('change').textContent = clock(state.lastChangeAt);
  $('scanAt').textContent = state.lastScanAt ? rel(Date.now() - state.lastScanAt) + ' ago' : '—';

  if (state.blind) {
    $('blind').innerHTML = '<span class="badT">BLIND ' + rel(state.blindGapMs) + '</span>';
  } else {
    $('blind').innerHTML = '<span class="ok">ok</span> ' + rel(state.blindGapMs) + ' / ' + rel(state.blindMs);
  }

  // simulator state
  const f = state.fake;
  $('fakeState').innerHTML =
    f === null
      ? 'Walang simulation. Live ang binabasa.'
      : '<span class="warnT">Simulated: ' + f + ' unread</span> — hindi ito totoong count.';

  // blind select
  const sel = $('blindSelect');
  const match = BLIND_OPTIONS.find((v) => v === state.blindMs);
  sel.value = String(match || 300000);

  // panel toggle
  $('panelToggle').checked = !!state.panelVisible;

  // events
  const rows = (state.events || []).slice(0, 10).map((e) => {
    return (
      '<div><span class="t">' + clock(e.t) + '</span> ' +
      '<span class="' + escapeHtml(e.kind) + '">' + escapeHtml(e.msg) + '</span></div>'
    );
  });
  $('events').innerHTML = rows.join('') || '<div class="t">wala pa</div>';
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
    openOnStartup: $('openOnStartup').checked,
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
  $('openOnStartup').checked = s.openOnStartup !== false;
  formLoaded = true;
}

function renderAlert(info) {
  if (!info) {
    $('alertState').innerHTML = '<span class="warnT">background off</span>';
    $('testSound').disabled = true;
    $('stopAlert').disabled = true;
    return;
  }
  if (!formLoaded && info.settings) fillAlertForm(info.settings);

  $('alertState').innerHTML = info.alerting
    ? '<span class="ringing">● tumutunog</span>'
    : info.blind
    ? '<span class="badT">blind</span>'
    : 'idle';

  $('testSound').disabled = !!info.alerting;
  $('stopAlert').disabled = !info.alerting;
}

async function saveAlert() {
  const res = await sendBg({ type: 'mbs:setSettings', settings: readAlertForm() });
  if (res && res.ok) alertInfo = Object.assign({}, alertInfo, { settings: res.settings });
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveAlert, 250);
}

/* ------------------------------------------------------------------ */
/* refresh loop                                                        */
/* ------------------------------------------------------------------ */
async function refresh() {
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

$('blindSelect').addEventListener('change', () =>
  withErrors(async () => {
    await call({ type: 'setBlindMs', value: parseInt($('blindSelect').value, 10) });
  })
);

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

/* alert settings */
['soundSel', 'ringSec', 'pauseSec', 'escalateMin', 'maxRingMin', 'openOnStartup'].forEach((id) => {
  $(id).addEventListener('change', scheduleSave);
});

$('volume').addEventListener('input', () => {
  $('volLabel').textContent = $('volume').value + '%';
  scheduleSave();
});

$('testSound').addEventListener('click', () =>
  withErrors(async () => {
    await saveAlert();
    const res = await sendBg({ type: 'mbs:testSound', settings: readAlertForm() });
    if (res && !res.ok) throw new Error(res.error || 'test failed');
  })
);

$('stopAlert').addEventListener('click', () =>
  withErrors(async () => {
    await sendBg({ type: 'mbs:stop' });
  })
);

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
    const tab = await chrome.tabs.create({ url: 'https://business.facebook.com/latest/inbox/all/' });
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
