'use strict';

/* ------------------------------------------------------------------
 * MBS Reader — Phase 2 audio engine (offscreen document)
 *
 * The ringtone is ONE looping buffer: [ring ... silence ...] repeated.
 * That is what removes the need for repeated alarms, so there is no
 * chrome.alarms 30s minimum and no drift.
 *
 * Escalation just swaps the pattern:
 *   stage 0  user settings (aggressive by default: 1.5s ring / 8.5s pause)
 *   stage 1  pause halved
 *   stage 2  continuous klaxon (0.3s gap) until read or stopped
 *
 * The offscreen document stays alive because audio is playing, which is
 * also why the escalation timer keeps running while the tab is hidden.
 * ------------------------------------------------------------------ */

const DEFAULTS = {
  sound: 'dingdong',
  ringSec: 1.5,
  pauseSec: 8.5,
  escalateAfterMin: 2,
  maxRingMin: 30,
  volume: 0.8,
};

const SAMPLE_RATE = 44100;

let ctx = null;
let master = null;
let src = null;
let playing = false;
let startedAt = 0;
let ticker = null;
let stage = -1;
let cycleKey = '';
let settings = Object.assign({}, DEFAULTS);
let buildToken = 0;

/* ------------------------------------------------------------------ */
/* synthesis                                                           */
/* ------------------------------------------------------------------ */
function tone(oac, freq, start, dur, type, peak) {
  const t0 = Math.max(0, start);
  const len = Math.max(0.05, dur);
  const osc = oac.createOscillator();
  const g = oac.createGain();
  osc.type = type || 'sine';
  osc.frequency.setValueAtTime(freq, t0);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak || 0.8), t0 + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + len);
  osc.connect(g).connect(oac.destination);
  osc.start(t0);
  osc.stop(t0 + len + 0.02);
}

function buildCycle(sound, ringSec, pauseSec) {
  const ring = Math.max(0.2, Number(ringSec) || DEFAULTS.ringSec);
  const pause = Math.max(0, Number(pauseSec) || 0);
  const total = ring + pause;
  const oac = new OfflineAudioContext(1, Math.ceil(SAMPLE_RATE * total), SAMPLE_RATE);

  if (sound === 'beep') {
    const step = 0.26;
    for (let t = 0; t < ring - 0.05; t += step) {
      tone(oac, 1000, t, Math.min(0.14, ring - t), 'sine', 0.9);
    }
  } else if (sound === 'klaxon') {
    const step = 0.3;
    let i = 0;
    for (let t = 0; t < ring - 0.05; t += step) {
      tone(oac, i % 2 ? 820 : 640, t, Math.min(0.26, ring - t), 'square', 0.45);
      i++;
    }
  } else {
    // ding-dong
    tone(oac, 880, 0, 0.45, 'sine', 0.95);
    tone(oac, 1174.66, 0.32, 0.55, 'sine', 0.8);
    if (ring > 2.2) {
      tone(oac, 880, 1.4, 0.4, 'sine', 0.7);
      tone(oac, 1174.66, 1.72, 0.5, 'sine', 0.6);
    }
  }

  return oac.startRendering();
}

/* ------------------------------------------------------------------ */
/* playback                                                            */
/* ------------------------------------------------------------------ */
function ensureCtx() {
  if (!ctx) {
    ctx = new AudioContext();
    master = ctx.createGain();
    master.gain.value = settings.volume;
    master.connect(ctx.destination);
  }
  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
  return ctx;
}

function stopSource() {
  if (!src) return;
  try {
    src.stop();
  } catch {
    /* already stopped */
  }
  try {
    src.disconnect();
  } catch {
    /* ignore */
  }
  src = null;
}

function stopInternal() {
  playing = false;
  stage = -1;
  cycleKey = '';
  if (ticker) {
    clearInterval(ticker);
    ticker = null;
  }
  stopSource();
}

function stageFor(elapsedMs) {
  const esc = Number(settings.escalateAfterMin) * 60000;
  if (!esc || esc <= 0) return 0;
  if (elapsedMs >= esc * 2) return 2;
  if (elapsedMs >= esc) return 1;
  return 0;
}

async function applyStage(nextStage) {
  if (!playing) return;
  const key =
    nextStage + '|' + settings.sound + '|' + settings.ringSec + '|' + settings.pauseSec;
  if (key === cycleKey && src) return;

  const token = ++buildToken;
  let sound = settings.sound;
  let ring = settings.ringSec;
  let pause = settings.pauseSec;
  if (nextStage === 1) pause = Math.max(2, pause / 2);
  if (nextStage === 2) {
    sound = 'klaxon';
    ring = 2;
    pause = 0.3;
  }

  let buf;
  try {
    buf = await buildCycle(sound, ring, pause);
  } catch (err) {
    reportAudioError(err);
    return;
  }

  // settings or lifecycle changed while we were rendering
  if (token !== buildToken || !playing) return;

  cycleKey = key;
  stage = nextStage;
  stopSource();
  src = ctx.createBufferSource();
  src.buffer = buf;
  src.loop = true;
  src.connect(master);
  src.start();
}

function tick() {
  if (!playing) return;
  const elapsed = Date.now() - startedAt;

  const maxMin = Number(settings.maxRingMin) || 0;
  if (maxMin > 0 && elapsed >= maxMin * 60000) {
    stopInternal();
    try {
      chrome.runtime.sendMessage(
        { type: 'mbs:ringEnded', elapsedMs: elapsed },
        () => void chrome.runtime.lastError
      );
    } catch {
      /* ignore */
    }
    return;
  }

  applyStage(stageFor(elapsed)).catch(reportAudioError);
}

function reportAudioError(err) {
  try {
    chrome.runtime.sendMessage(
      { type: 'mbs:audioError', error: String(err) },
      () => void chrome.runtime.lastError
    );
  } catch {
    /* ignore */
  }
}

async function start(next) {
  stopInternal();
  settings = Object.assign({}, DEFAULTS, next || {});
  ensureCtx();
  master.gain.setTargetAtTime(settings.volume, ctx.currentTime, 0.02);

  playing = true;
  startedAt = Date.now();
  await applyStage(0);
  ticker = setInterval(tick, 1000);
}

async function testSound(next) {
  stopInternal();
  settings = Object.assign({}, DEFAULTS, next || {});
  ensureCtx();
  master.gain.setTargetAtTime(settings.volume, ctx.currentTime, 0.02);

  const buf = await buildCycle(settings.sound, settings.ringSec, 0.6);
  const t = ctx.createBufferSource();
  t.buffer = buf;
  t.loop = false;
  t.connect(master);
  t.start();
  src = t; // stopInternal() can cancel a test in progress
}

function update(next) {
  const prev = settings;
  settings = Object.assign({}, DEFAULTS, next || {});
  if (master && ctx) master.gain.setTargetAtTime(settings.volume, ctx.currentTime, 0.05);

  if (playing) {
    // a changed pattern must be rebuilt; keep the elapsed clock so the
    // escalation stage does not restart from zero
    const key =
      stage + '|' + settings.sound + '|' + settings.ringSec + '|' + settings.pauseSec;
    if (key !== cycleKey) {
      cycleKey = '';
      applyStage(stageFor(Date.now() - startedAt)).catch(reportAudioError);
    }
  } else if (prev.volume !== settings.volume) {
    /* nothing playing: volume is applied on next start */
  }
}

/* ------------------------------------------------------------------ */
/* messaging                                                           */
/* ------------------------------------------------------------------ */
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'offscreen') return false;
    switch (msg.type) {
      case 'mbs:start':
        start(msg.settings)
          .then(() => sendResponse({ ok: true }))
          .catch((err) => {
            reportAudioError(err);
            sendResponse({ ok: false, error: String(err) });
          });
        return true;

      case 'mbs:test':
        testSound(msg.settings)
          .then(() => sendResponse({ ok: true }))
          .catch((err) => {
            reportAudioError(err);
            sendResponse({ ok: false, error: String(err) });
          });
        return true;

      case 'mbs:update':
        update(msg.settings);
        sendResponse({ ok: true });
        return false;

      case 'mbs:stop':
        stopInternal();
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  });
}

// used by the standalone audio test page (not by the extension itself)
if (typeof window !== 'undefined') {
  window.__MBS_AUDIO__ = {
    buildCycle,
    start,
    stop: stopInternal,
    testSound,
    state: () => ({ playing, stage, settings }),
  };
}

// handshake: if the document was recreated while an alert was already
// running, the background tells us to resume (a message sent before this
// listener existed would otherwise be lost)
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
  try {
    chrome.runtime.sendMessage({ type: 'mbs:audioReady' }, (res) => {
      void chrome.runtime.lastError;
      if (res && res.play && res.settings) start(res.settings).catch(reportAudioError);
    });
  } catch {
    /* ignore */
  }
}
