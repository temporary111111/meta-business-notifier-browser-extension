'use strict';

/* ------------------------------------------------------------------
 * MBS Reader — background service worker (Phase 3)
 *
 * Two alert kinds share one audio engine:
 *
 *   message : new unread message
 *   blind   : the reader stopped being able to read the inbox
 *
 * Both ring from one looping audio buffer, so escalation never uses
 * chrome.alarms. The only alarm is the liveness watchdog, which exists
 * because nothing is playing before an alarm starts.
 * ------------------------------------------------------------------ */

const OFFSCREEN_URL = 'offscreen.html';
const NOTIF_ID = 'mbs-new-message';
const BLIND_NOTIF_ID = 'mbs-blind';
const SETTINGS_KEY = 'alertSettings';
const BLIND_KEY = 'blindSettings';
const WATCHDOG = 'mbs-watchdog';
const INBOX_URL = 'https://business.facebook.com/latest/inbox/all/';
const INBOX_PATTERN = 'https://business.facebook.com/latest/inbox/*';

const DEFAULT_SETTINGS = {
  sound: 'dingdong',
  ringSec: 1.5,
  pauseSec: 8.5,
  escalateAfterMin: 2,
  maxRingMin: 30,
  volume: 0.8,
  toast: true,
  openOnStartup: true,
  quietWhileReplying: true,
  quietAfterSec: 20,
  quietGraceSec: 45,
  stopOnComposerClick: false,
};

// aggressive by default; the popup exposes every value
const DEFAULT_BLIND = {
  enabled: true,
  afterSec: 5,
  repeatSec: 4,
  escalateAfterSec: 20,
  escalateRepeatSec: 2,
  continuousAfterSec: 60,
  maxMin: 0,
  sound: 'siren',
  volume: 1,
  toast: true,
  snoozeMin: 5,
};

const rt = {
  count: 0,
  tabId: null,
  windowId: null,
  settings: Object.assign({}, DEFAULT_SETTINGS),
  blindSettings: Object.assign({}, DEFAULT_BLIND),

  alertKind: null, // 'message' | 'blind' | null
  blind: false,
  blindReason: null,
  blindSince: 0,
  blindSnoozeUntil: 0,
  blindMaxed: false,
  messageWasAlerting: false,
  pendingMessage: false,

  // quiet while replying: the content script sees the typing events, the
  // background only enforces the result. `quietUntil` is an absolute
  // deadline so a reloaded/crashed content script cannot mute the ring.
  quiet: false,
  quietReason: null,
  quietUntil: 0,
};

/* ------------------------------------------------------------------ */
/* settings                                                            */
/* ------------------------------------------------------------------ */
async function loadSettings() {
  try {
    const got = await chrome.storage.local.get([SETTINGS_KEY, BLIND_KEY]);
    const a = got && got[SETTINGS_KEY];
    const b = got && got[BLIND_KEY];
    if (a && typeof a === 'object') rt.settings = Object.assign({}, DEFAULT_SETTINGS, a);
    if (b && typeof b === 'object') rt.blindSettings = Object.assign({}, DEFAULT_BLIND, b);
  } catch {
    /* keep defaults */
  }
}

async function saveSettings(section, next) {
  if (section === 'blind') {
    rt.blindSettings = Object.assign({}, DEFAULT_BLIND, next || {});
    try {
      await chrome.storage.local.set({ [BLIND_KEY]: rt.blindSettings });
    } catch {
      /* ignore */
    }
  } else {
    rt.settings = Object.assign({}, DEFAULT_SETTINGS, next || {});
    try {
      await chrome.storage.local.set({ [SETTINGS_KEY]: rt.settings });
    } catch {
      /* ignore */
    }
  }
}

async function persistAll() {
  try {
    await chrome.storage.local.set({
      [SETTINGS_KEY]: rt.settings,
      [BLIND_KEY]: rt.blindSettings,
    });
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* badge                                                               */
/* ------------------------------------------------------------------ */
function updateBadge() {
  let text = '';
  if (rt.blind) text = '!';
  else if (rt.count > 0) text = rt.count > 99 ? '99+' : String(rt.count);

  const color = rt.blind ? '#7f1d1d' : '#e5484d';
  try {
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color });
    chrome.action.setTitle({
      title: rt.blind
        ? 'MBS Reader — HINDI NAKAKABASA (' + reasonText(rt.blindReason) + ')'
        : rt.count > 0
        ? 'MBS Reader — ' + rt.count + ' unread'
        : 'MBS Reader',
    });
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* offscreen audio document                                            */
/* ------------------------------------------------------------------ */
let offscreenPromise = null;

async function ensureOffscreen() {
  if (offscreenPromise) return offscreenPromise;
  offscreenPromise = (async () => {
    try {
      if (chrome.offscreen && chrome.offscreen.hasDocument) {
        const has = await chrome.offscreen.hasDocument();
        if (has) return;
      }
    } catch {
      /* fall through to create */
    }
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: ['AUDIO_PLAYBACK'],
        justification: 'Play the looping alert ringtone for inbox and blind alarms',
      });
    } catch (err) {
      const s = String(err);
      if (!/single offscreen/i.test(s)) throw err;
    }
  })();
  try {
    await offscreenPromise;
  } finally {
    offscreenPromise = null;
  }
}

function toOffscreen(msg) {
  try {
    const p = chrome.runtime.sendMessage(Object.assign({ target: 'offscreen' }, msg));
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    /* ignore */
  }
}

function activeSettings() {
  return rt.alertKind === 'blind' ? rt.blindSettings : rt.settings;
}

/* ------------------------------------------------------------------ */
/* notifications                                                       */
/* ------------------------------------------------------------------ */
function createMessageNotification(count, test) {
  if (!rt.settings.toast) return;
  try {
    chrome.notifications.create(
      NOTIF_ID,
      {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: test ? 'TEST — Bagong message' : 'Bagong message',
        message:
          count === 1
            ? 'May 1 bagong mensahe sa Business Suite.'
            : 'May ' + count + ' bagong mensahe sa Business Suite.',
        silent: true,
        requireInteraction: false,
        priority: 2,
      },
      () => void chrome.runtime.lastError
    );
  } catch {
    /* ignore */
  }
}

function clearMessageNotification() {
  try {
    chrome.notifications.clear(NOTIF_ID, () => void chrome.runtime.lastError);
  } catch {
    /* ignore */
  }
}

function reasonText(reason) {
  switch (reason) {
    case 'nav-missing':
      return 'Nawala ang inbox nav';
    case 'not-inbox':
      return 'Naka-navigate palayo ang tab';
    case 'mismatch':
      return 'Hindi magkasundo ang detectors';
    case 'frozen':
      return 'Hindi na nagre-report ang tab';
    case 'tab-closed':
      return 'Sarado ang monitoring tab';
    case 'tab-discarded':
      return 'Na-discard ang monitoring tab';
    case 'simulated':
      return 'Simulated blind (test)';
    case 'snoozed':
      return 'Naka-snooze';
    default:
      return 'Hindi makabasa';
  }
}

function rel(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  return m + 'm ' + (s % 60) + 's';
}

function createBlindNotification(reason, extraMs) {
  if (!rt.blindSettings.toast) return;
  const snoozed = reason === 'snoozed';
  try {
    chrome.notifications.create(
      BLIND_NOTIF_ID,
      {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: snoozed ? 'Blind alarm — naka-snooze' : 'MBS — HINDI NAKAKABASA',
        message: snoozed
          ? 'Tahimik nang ' + rel(extraMs) + '. Babalik kung blind pa rin.'
          : reasonText(reason) +
            '. ' +
            rel(extraMs) +
            ' nang walang nabasa. Buksan ang inbox tab.',
        silent: true,
        requireInteraction: false,
        priority: 2,
      },
      () => void chrome.runtime.lastError
    );
  } catch {
    /* ignore */
  }
}

function clearBlindNotification() {
  try {
    chrome.notifications.clear(BLIND_NOTIF_ID, () => void chrome.runtime.lastError);
  } catch {
    /* ignore */
  }
}

function timeoutToast(title, message) {
  try {
    chrome.notifications.create(
      'mbs-timeout',
      {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title,
        message,
        silent: true,
        priority: 1,
      },
      () => void chrome.runtime.lastError
    );
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* quiet while replying                                                */
/* ------------------------------------------------------------------ */
// Only the monitoring tab may quiet the alert. Other Business Suite tabs
// (Home, Ads Manager, ...) also run the content script.
function fromMonitorTab(sender) {
  if (!sender || !sender.tab) return false;
  return rt.tabId == null || sender.tab.id === rt.tabId;
}

function quietActive(now) {
  const t = now || Date.now();
  if (!rt.quiet) return false;
  if (t >= rt.quietUntil) {
    rt.quiet = false;
    rt.quietReason = null;
    rt.quietUntil = 0;
    return false;
  }
  return true;
}

// Stop the sound without forgetting the message. A ring that already hit
// its max time stays stopped, so typing later does not resurrect it.
function suspendMessageForQuiet() {
  if (rt.alertKind === 'message') {
    rt.alertKind = null;
    rt.messageWasAlerting = true;
    toOffscreen({ type: 'mbs:stop' });
    clearMessageNotification();
  }
  updateBadge();
}

async function resumeAfterQuiet() {
  if (rt.blind) return;
  if (rt.count > 0 && (rt.pendingMessage || rt.messageWasAlerting)) {
    rt.pendingMessage = false;
    rt.messageWasAlerting = false;
    await startMessageAlert(rt.count);
  }
}

/* ------------------------------------------------------------------ */
/* message alert                                                       */
/* ------------------------------------------------------------------ */
async function startMessageAlert(count, test) {
  rt.count = count;
  updateBadge();

  // blind always wins: remember that a message is waiting
  if (rt.alertKind === 'blind' || (rt.blind && rt.blindSnoozeUntil > Date.now())) {
    rt.pendingMessage = true;
    return;
  }

  // actively replying: keep the badge, remember the message, stay silent
  if (quietActive()) {
    rt.pendingMessage = true;
    suspendMessageForQuiet();
    return;
  }

  if (rt.alertKind === 'message') {
    createMessageNotification(count, test);
    return;
  }

  rt.alertKind = 'message';
  rt.messageWasAlerting = true;
  await ensureOffscreen();
  toOffscreen({ type: 'mbs:start', kind: 'message', settings: rt.settings });
  createMessageNotification(count, test);
}

async function stopMessageAlert() {
  rt.pendingMessage = false;
  if (rt.alertKind !== 'message') {
    updateBadge();
    return;
  }
  rt.alertKind = null;
  rt.messageWasAlerting = false;
  toOffscreen({ type: 'mbs:stop' });
  clearMessageNotification();
  updateBadge();
}

/* ------------------------------------------------------------------ */
/* blind alert                                                         */
/* ------------------------------------------------------------------ */
async function startBlind(reason) {
  if (!rt.blindSettings.enabled) return;

  const fresh = !rt.blind;
  if (fresh) {
    rt.blind = true;
    rt.blindSince = Date.now();
    rt.blindSnoozeUntil = 0;
    rt.blindMaxed = false;
  }
  rt.blindReason = reason || rt.blindReason || 'unknown';
  updateBadge();

  // snoozed: stay silent, but keep the red badge
  if (Date.now() < rt.blindSnoozeUntil) return;
  if (rt.alertKind === 'blind') return;

  // blind has priority over the message ring
  if (rt.alertKind === 'message') {
    rt.messageWasAlerting = true;
    rt.alertKind = null;
    toOffscreen({ type: 'mbs:stop' });
    clearMessageNotification();
  }

  rt.alertKind = 'blind';
  await ensureOffscreen();
  toOffscreen({ type: 'mbs:start', kind: 'blind', settings: rt.blindSettings });
  createBlindNotification(rt.blindReason, Date.now() - rt.blindSince);
  updateBadge();
}

async function stopBlind() {
  const wasBlind = rt.blind;
  rt.blind = false;
  rt.blindReason = null;
  rt.blindSince = 0;
  rt.blindSnoozeUntil = 0;
  rt.blindMaxed = false;

  if (rt.alertKind === 'blind') {
    rt.alertKind = null;
    toOffscreen({ type: 'mbs:stop' });
  }
  clearBlindNotification();
  updateBadge();

  if (wasBlind && rt.count > 0 && (rt.messageWasAlerting || rt.pendingMessage)) {
    rt.messageWasAlerting = false;
    rt.pendingMessage = false;
    await startMessageAlert(rt.count);
  }
}

async function snoozeBlind() {
  const mins = Math.max(1, Number(rt.blindSettings.snoozeMin) || 5);
  rt.blindSnoozeUntil = Date.now() + mins * 60000;
  rt.blindMaxed = false;
  if (rt.alertKind === 'blind') {
    rt.alertKind = null;
    toOffscreen({ type: 'mbs:stop' });
  }
  clearBlindNotification();
  createBlindNotification('snoozed', mins * 60000);
  updateBadge();
}

/* ------------------------------------------------------------------ */
/* watchdog (only for a frozen tab; events handle the other cases)      */
/* ------------------------------------------------------------------ */
function getTab(id) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.get(id, (tab) => {
        void chrome.runtime.lastError;
        resolve(tab || null);
      });
    } catch {
      resolve(null);
    }
  });
}

function pingTab(id) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(null);
    }, 5000);
    try {
      chrome.tabs.sendMessage(id, { type: 'ping' }, (res) => {
        void chrome.runtime.lastError;
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(res && res.ok ? res : null);
      });
    } catch {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(null);
      }
    }
  });
}

async function watchdogTick() {
  // quiet is independent of the blind alarm: release a suspended message
  // ring even when the blind alarm is turned off
  if (rt.quiet && Date.now() >= rt.quietUntil) {
    rt.quiet = false;
    rt.quietReason = null;
    rt.quietUntil = 0;
    await resumeAfterQuiet();
  }

  if (!rt.blindSettings.enabled) return;

  // re-alarm after a snooze or after the offscreen max time
  if (
    rt.blind &&
    !rt.blindMaxed &&
    rt.alertKind !== 'blind' &&
    Date.now() >= rt.blindSnoozeUntil
  ) {
    await startBlind(rt.blindReason || 'frozen');
  }

  if (rt.tabId == null) return;

  const tab = await getTab(rt.tabId);
  if (!tab) {
    rt.tabId = null;
    await startBlind('tab-closed');
    return;
  }
  if (tab.discarded) {
    await startBlind('tab-discarded');
    return;
  }

  const res = await pingTab(rt.tabId);
  if (!res) {
    await startBlind('frozen');
    return;
  }

  const st = res.state || {};
  if (st.blind) {
    await startBlind(st.blindReason || 'frozen');
    return;
  }
  if (rt.blind) {
    await stopBlind();
    return;
  }
  if (st.lastScanAt && Date.now() - st.lastScanAt > 120000) {
    await startBlind('frozen');
  }
}

function ensureWatchdog() {
  try {
    chrome.alarms.create(WATCHDOG, { periodInMinutes: 0.5 });
  } catch {
    try {
      chrome.alarms.create(WATCHDOG, { periodInMinutes: 1 });
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------------ */
/* message routing                                                     */
/* ------------------------------------------------------------------ */
async function handle(msg, sender) {
  if (msg.target === 'offscreen') return; // not ours

  switch (msg.type) {
    case 'mbs:count': {
      if (sender && sender.tab) {
        rt.tabId = sender.tab.id;
        rt.windowId = sender.tab.windowId;
      }
      const count = Math.max(0, Number(msg.count) || 0);
      const prev = msg.prev === null || msg.prev === undefined ? null : Number(msg.prev);
      const test = msg.source === 'fake';
      rt.count = count;
      updateBadge();

      if (count === 0) {
        rt.messageWasAlerting = false;
        rt.pendingMessage = false;
        await stopMessageAlert();
      } else if (prev !== null && count > prev) {
        await startMessageAlert(count, test);
      }
      return { ok: true, alerting: rt.alertKind !== null, alertKind: rt.alertKind };
    }

    case 'mbs:quiet': {
      if (!fromMonitorTab(sender)) return { ok: true, ignored: true };
      const now = Date.now();
      const until = Math.min(Number(msg.until) || 0, now + 10 * 60000);
      rt.quiet = !!msg.quiet && until > now;
      rt.quietReason = rt.quiet ? String(msg.reason || 'typing') : null;
      rt.quietUntil = rt.quiet ? until : 0;

      if (rt.quiet) {
        // only a ring that is actually sounding becomes pending; a ring
        // that already timed out must stay stopped
        if (rt.alertKind === 'message') {
          rt.pendingMessage = true;
          suspendMessageForQuiet();
        }
      } else {
        await resumeAfterQuiet();
      }
      return { ok: true, quiet: rt.quiet, quietUntil: rt.quietUntil };
    }

    case 'mbs:composerFocus': {
      if (!fromMonitorTab(sender)) return { ok: true, ignored: true };
      // optional: clicking into the composer stops the current ring, but
      // focus alone never opens a quiet window (focus is not typing)
      if (rt.settings.stopOnComposerClick && rt.alertKind === 'message') {
        await stopMessageAlert();
      }
      return { ok: true, alerting: rt.alertKind !== null };
    }

    case 'mbs:health': {
      if (sender && sender.tab) {
        rt.tabId = sender.tab.id;
        rt.windowId = sender.tab.windowId;
      }
      if (typeof msg.count === 'number') rt.count = msg.count;
      updateBadge();

      if (msg.blind) await startBlind(msg.reason || 'unknown');
      else if (rt.blind) await stopBlind();
      return { ok: true, blind: rt.blind, alertKind: rt.alertKind };
    }

    case 'mbs:getAlert': {
      return {
        ok: true,
        alerting: rt.alertKind !== null,
        alertKind: rt.alertKind,
        count: rt.count,
        blind: rt.blind,
        blindReason: rt.blindReason,
        blindSince: rt.blindSince,
        blindSnoozeUntil: rt.blindSnoozeUntil,
        blindMaxed: rt.blindMaxed,
        quiet: rt.quiet,
        quietReason: rt.quietReason,
        quietUntil: rt.quietUntil,
        settings: rt.settings,
        blindSettings: rt.blindSettings,
      };
    }

    case 'mbs:setSettings': {
      const section = msg.section === 'blind' ? 'blind' : 'alert';
      await saveSettings(section, msg.settings || {});
      if (section === 'blind' && !rt.blindSettings.enabled && rt.blind) {
        await stopBlind();
      }
      if (section === 'alert' && !rt.settings.quietWhileReplying) {
        // turning the feature off must release anything it was holding
        rt.quiet = false;
        rt.quietReason = null;
        rt.quietUntil = 0;
        await resumeAfterQuiet();
      }
      if (rt.alertKind === 'message' && section === 'alert') {
        toOffscreen({ type: 'mbs:update', kind: 'message', settings: rt.settings });
      }
      if (rt.alertKind === 'blind' && section === 'blind') {
        toOffscreen({ type: 'mbs:update', kind: 'blind', settings: rt.blindSettings });
      }
      return { ok: true, settings: rt.settings, blindSettings: rt.blindSettings };
    }

    case 'mbs:testSound': {
      if (rt.alertKind) return { ok: false, error: 'May tumutunog nang alert.' };
      const kind = msg.kind === 'blind' ? 'blind' : 'message';
      if (msg.settings) await saveSettings(kind === 'blind' ? 'blind' : 'alert', msg.settings);
      await ensureOffscreen();
      toOffscreen({
        type: 'mbs:test',
        kind,
        settings: kind === 'blind' ? rt.blindSettings : rt.settings,
      });
      return { ok: true };
    }

    case 'mbs:stop': {
      if (rt.blind) await snoozeBlind();
      else await stopMessageAlert();
      return {
        ok: true,
        alerting: rt.alertKind !== null,
        blind: rt.blind,
        snoozedUntil: rt.blindSnoozeUntil,
      };
    }

    case 'mbs:audioReady': {
      return {
        ok: true,
        play: rt.alertKind !== null,
        kind: rt.alertKind,
        settings: activeSettings(),
      };
    }

    case 'mbs:ringEnded': {
      const kind = msg.kind || rt.alertKind;
      if (kind === 'blind') {
        rt.alertKind = null;
        rt.blindMaxed = true;
        clearBlindNotification();
        updateBadge();
        timeoutToast(
          'Tumigil ang blind alarm',
          'Naabot ang max time pero blind pa rin. Buksan ang inbox tab.'
        );
      } else {
        rt.alertKind = null;
        rt.pendingMessage = false;
        rt.messageWasAlerting = false;
        clearMessageNotification();
        updateBadge();
        timeoutToast(
          'Tumigil ang tunog',
          'Naabot ang max ring time pero hindi pa nabasa ang messages.'
        );
      }
      return { ok: true };
    }

    case 'mbs:audioError': {
      console.warn('[MBS] audio error:', msg.error);
      return { ok: true };
    }

    default:
      return { ok: false, error: 'unknown message: ' + msg.type };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  if (!msg.type.startsWith('mbs:')) return false;
  if (msg.target === 'offscreen') return false;

  handle(msg, sender)
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: String(err) }));

  return true; // async response
});

/* ------------------------------------------------------------------ */
/* events                                                              */
/* ------------------------------------------------------------------ */
chrome.notifications.onClicked.addListener(async (id) => {
  if (id !== NOTIF_ID && id !== BLIND_NOTIF_ID) return;
  try {
    chrome.notifications.clear(id, () => void chrome.runtime.lastError);
  } catch {
    /* ignore */
  }
  if (rt.tabId != null) {
    try {
      await chrome.tabs.update(rt.tabId, { active: true });
      if (rt.windowId != null) await chrome.windows.update(rt.windowId, { focused: true });
      return;
    } catch {
      /* tab gone */
    }
  }
  // blind because the tab is closed: open a fresh monitoring tab
  if (rt.blind) {
    try {
      await chrome.tabs.create({ url: INBOX_URL, pinned: true });
    } catch {
      /* ignore */
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId !== rt.tabId) return;
  rt.tabId = null;
  if (rt.blindSettings.enabled) startBlind('tab-closed');
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (tabId !== rt.tabId) return;
  if (info && info.discarded) {
    startBlind('tab-discarded');
  } else if (
    info &&
    info.url &&
    !/^https:\/\/business\.facebook\.com\//.test(info.url)
  ) {
    startBlind('not-inbox');
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WATCHDOG) watchdogTick().catch(() => {});
});

chrome.runtime.onInstalled.addListener(async () => {
  await loadSettings();
  await persistAll();
  ensureWatchdog();
  updateBadge();
});

chrome.runtime.onStartup.addListener(async () => {
  await loadSettings();
  ensureWatchdog();
  updateBadge();
  if (rt.settings.openOnStartup) await ensureInboxTab();
});

// Make "open Chrome and it just works" true: if the pinned monitoring tab is
// not restored (e.g. startup set to the New Tab page), open it in the
// background. The content script arms itself once it reaches the inbox route.
async function ensureInboxTab() {
  try {
    const found = await chrome.tabs.query({ url: INBOX_PATTERN });
    if (found && found.length) return;
    await chrome.tabs.create({ url: INBOX_URL, pinned: true, active: false });
  } catch {
    /* no tabs permission for the pattern, or no window yet */
  }
}

loadSettings().then(() => {
  ensureWatchdog();
  updateBadge();
});
