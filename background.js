'use strict';

/* ------------------------------------------------------------------
 * MBS Reader — Phase 2 background service worker
 *
 * Responsibilities:
 *  - receive count updates from the content script
 *  - start / stop the looping ringtone (offscreen document)
 *  - Windows toast + toolbar badge
 *  - aggressive blindness alarm
 *
 * The ringtone is one continuous looping audio, so there are no repeated
 * alarms and no 30s chrome.alarms minimum to fight.
 * ------------------------------------------------------------------ */

const OFFSCREEN_URL = 'offscreen.html';
const NOTIF_ID = 'mbs-new-message';
const BLIND_NOTIF_ID = 'mbs-blind';
const SETTINGS_KEY = 'alertSettings';
const INBOX_URL = 'https://business.facebook.com/latest/inbox/all/';
const INBOX_PATTERN = 'https://business.facebook.com/latest/inbox/*';

// aggressive defaults; everything is editable in the popup
const DEFAULT_SETTINGS = {
  sound: 'dingdong',
  ringSec: 1.5,
  pauseSec: 8.5,
  escalateAfterMin: 2,
  maxRingMin: 30,
  volume: 0.8,
  openOnStartup: true,
};

const rt = {
  alerting: false,
  count: 0,
  blind: false,
  tabId: null,
  windowId: null,
  settings: Object.assign({}, DEFAULT_SETTINGS),
  blindNotified: false,
};

/* ------------------------------------------------------------------ */
/* settings                                                            */
/* ------------------------------------------------------------------ */
async function loadSettings() {
  try {
    const got = await chrome.storage.local.get(SETTINGS_KEY);
    const saved = got && got[SETTINGS_KEY];
    if (saved && typeof saved === 'object') {
      rt.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    }
  } catch {
    /* keep defaults */
  }
}

async function saveSettings(next) {
  rt.settings = Object.assign({}, DEFAULT_SETTINGS, next);
  try {
    await chrome.storage.local.set({ [SETTINGS_KEY]: rt.settings });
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
        ? 'MBS Reader — HINDI NAKAKABASA (blind)'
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
        justification: 'Play the looping alert ringtone for new inbox messages',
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
  // the offscreen document is the only listener that answers target=offscreen
  try {
    const p = chrome.runtime.sendMessage(Object.assign({ target: 'offscreen' }, msg));
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* notifications                                                       */
/* ------------------------------------------------------------------ */
function createNotification(count, test) {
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
        silent: true, // our own ringtone is the sound
        requireInteraction: true,
        priority: 2,
      },
      () => void chrome.runtime.lastError
    );
  } catch {
    /* ignore */
  }
}

function clearNotification() {
  try {
    chrome.notifications.clear(NOTIF_ID, () => void chrome.runtime.lastError);
  } catch {
    /* ignore */
  }
}

function blindNotification(gapMs) {
  try {
    chrome.notifications.create(
      BLIND_NOTIF_ID,
      {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: 'MBS Reader — HINDI NAKAKABASA',
        message:
          'Walang mabasa sa inbox for ' +
          Math.round((gapMs || 0) / 1000) +
          's. Baka nagbago ang UI ni Meta. Buksan ang inbox tab.',
        silent: false,
        requireInteraction: true,
        priority: 2,
      },
      () => void chrome.runtime.lastError
    );
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* alert lifecycle                                                     */
/* ------------------------------------------------------------------ */
async function startAlert(count, test) {
  rt.count = count;
  updateBadge();

  if (rt.alerting) {
    // already ringing: just refresh the toast text with the new count
    createNotification(count, test);
    return;
  }
  rt.alerting = true;

  await ensureOffscreen();
  toOffscreen({ type: 'mbs:start', settings: rt.settings });
  createNotification(count, test);
}

async function stopAlert() {
  // always tell the offscreen document to stop: the service worker may have
  // restarted, in which case rt.alerting is false while audio is still playing
  rt.alerting = false;
  toOffscreen({ type: 'mbs:stop' });
  clearNotification();
  updateBadge();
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
        await stopAlert();
      } else if (prev !== null && count > prev) {
        await startAlert(count, test);
      }
      return { ok: true, alerting: rt.alerting };
    }

    case 'mbs:health': {
      if (sender && sender.tab) {
        rt.tabId = sender.tab.id;
        rt.windowId = sender.tab.windowId;
      }
      const wasBlind = rt.blind;
      rt.blind = !!msg.blind;
      if (typeof msg.count === 'number') rt.count = msg.count;
      updateBadge();

      if (rt.blind && !wasBlind) {
        rt.blindNotified = true;
        blindNotification(msg.gapMs);
      } else if (!rt.blind && wasBlind) {
        rt.blindNotified = false;
        try {
          chrome.notifications.clear(BLIND_NOTIF_ID, () => void chrome.runtime.lastError);
        } catch {
          /* ignore */
        }
      }
      return { ok: true };
    }

    case 'mbs:getAlert': {
      return {
        ok: true,
        alerting: rt.alerting,
        count: rt.count,
        blind: rt.blind,
        settings: rt.settings,
      };
    }

    case 'mbs:setSettings': {
      await saveSettings(msg.settings || {});
      if (rt.alerting) toOffscreen({ type: 'mbs:update', settings: rt.settings });
      return { ok: true, settings: rt.settings };
    }

    case 'mbs:testSound': {
      if (rt.alerting) return { ok: false, error: 'May tumutunog nang alert.' };
      if (msg.settings) await saveSettings(msg.settings);
      await ensureOffscreen();
      toOffscreen({ type: 'mbs:test', settings: rt.settings });
      return { ok: true };
    }

    case 'mbs:stop': {
      await stopAlert();
      return { ok: true, alerting: false };
    }

    case 'mbs:audioReady': {
      return { ok: true, play: rt.alerting, settings: rt.settings };
    }

    case 'mbs:ringEnded': {
      rt.alerting = false;
      clearNotification();
      updateBadge();
      try {
        chrome.notifications.create(
          'mbs-timeout',
          {
            type: 'basic',
            iconUrl: 'icons/icon128.png',
            title: 'Tumigil ang tunog',
            message: 'Naabot ang max ring time pero hindi pa nabasa ang messages.',
            silent: true,
            priority: 1,
          },
          () => void chrome.runtime.lastError
        );
      } catch {
        /* ignore */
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
    } catch {
      /* tab gone */
    }
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  await loadSettings();
  await saveSettings(rt.settings);
  updateBadge();
});

chrome.runtime.onStartup.addListener(async () => {
  await loadSettings();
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

loadSettings().then(updateBadge);
