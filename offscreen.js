'use strict';

/* ------------------------------------------------------------------
 * MBS Reader — Phase 3 audio engine (offscreen document)
 *
 * One looping buffer for both alert kinds:
 *
 *   message : [ring ... silence ...] repeated
 *   blind   : [siren ... silence ...] repeated, then tighter
 *
 * Because the buffer loops, escalation never needs chrome.alarms: the
 * offscreen document stays alive while audio is playing and the 1s ticker
 * keeps running, even when every tab is hidden.
 *
 * message stages
 *   0  user pattern (1.5s ring / 8.5s pause)
 *   1  pause halved
 *   2  continuous klaxon (0.3s gap)
 *
 * blind stages
 *   0  afterSec..escalateAfterSec   every repeatSec     (default 4s)
 *   1  escalateAfterSec..continuous every escalateRepeat (default 2s)
 *   2  continuousAfterSec+          continuous siren, 0.3s gap
 * ------------------------------------------------------------------ */

const MESSAGE_DEFAULTS = {
  sound: 'dingdong',
  ringSec: 1.5,
  pauseSec: 8.5,
  escalateAfterMin: 2,
  maxRingMin: 30,
  volume: 0.8,
};

const BLIND_DEFAULTS = {
  sound: 'siren',
  ringSec: 1.2,
  repeatSec: 4,
  escalateAfterSec: 20,
  escalateRepeatSec: 2,
  continuousAfterSec: 60,
  maxMin: 0,
  volume: 1,
};

const SAMPLE_RATE = 44100;

let ctx = null;
let master = null;
let src = null;
let playing = false;
let kind = 'message';
let startedAt = 0;
let ticker = null;
let stage = -1;
let cycleKey = '';
let settings = Object.assign({}, MESSAGE_DEFAULTS);
let buildToken = 0;

function defaultsFor(k) {
  return Object.assign({}, k === 'blind' ? BLIND_DEFAULTS : MESSAGE_DEFAULTS);
}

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

// a frequency sweep: the core of the blind siren, so it is audibly
// different from the message ding-dong / beep / klaxon
function sweep(oac, from, to, start, dur, type, peak) {
  const t0 = Math.max(0, start);
  const len = Math.max(0.12, dur);
  const osc = oac.createOscillator();
  const g = oac.createGain();
  osc.type = type || 'sawtooth';
  osc.frequency.setValueAtTime(Math.max(20, from), t0);
  osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), t0 + len * 0.92);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak || 0.5), t0 + 0.04);
  g.gain.setValueAtTime(Math.max(0.0002, peak || 0.5), t0 + len * 0.8);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + len);
  osc.connect(g).connect(oac.destination);
  osc.start(t0);
  osc.stop(t0 + len + 0.02);
}

function buildCycle(sound, ringSec, pauseSec) {
  const ring = Math.max(0.2, Number(ringSec) || 1.2);
  const pause = Math.max(0, Number(pauseSec) || 0);
  const total = ring + pause;
  const oac = new OfflineAudioContext(1, Math.ceil(SAMPLE_RATE * total), SAMPLE_RATE);

  if (sound === 'siren') {
    // alternating rising / falling sweeps; instantly recognisable as a
    // "something is broken" alarm rather than a message
    const step = 0.62;
    let up = true;
    for (let t = 0; t < ring - 0.05; t += step) {
      const dur = Math.min(0.58, ring - t);
      sweep(oac, up ? 420 : 900, up ? 900 : 420, t, dur, 'sawtooth', 0.42);
      up = !up;
    }
  } else if (sound === 'beep') {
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
  if (kind === 'blind') {
    const cont = Number(settings.continuousAfterSec) * 1000;
    const esc = Number(settings.escalateAfterSec) * 1000;
    if (cont > 0 && elapsedMs >= cont) return 2;
    if (esc > 0 && elapsedMs >= esc) return 1;
    return 0;
  }
  const esc = Number(settings.escalateAfterMin) * 60000;
  if (!esc || esc <= 0) return 0;
  if (elapsedMs >= esc * 2) return 2;
  if (elapsedMs >= esc) return 1;
  return 0;
}

function cycleFor(nextStage) {
  if (kind === 'blind') {
    const ring = Math.max(0.3, Number(settings.ringSec) || BLIND_DEFAULTS.ringSec);
    if (nextStage === 2) {
      return { sound: settings.sound || 'siren', ring: ring, pause: 0.3 };
    }
    if (nextStage === 1) {
      const total = Math.max(ring + 0.3, Number(settings.escalateRepeatSec) || 2);
      return { sound: settings.sound || 'siren', ring: ring, pause: total - ring };
    }
    const total = Math.max(ring + 0.3, Number(settings.repeatSec) || 4);
    return { sound: settings.sound || 'siren', ring: ring, pause: total - ring };
  }

  if (nextStage === 2) {
    return { sound: 'klaxon', ring: 2, pause: 0.3 };
  }
  let pause = Number(settings.pauseSec) || MESSAGE_DEFAULTS.pauseSec;
  if (nextStage === 1) pause = Math.max(2, pause / 2);
  return { sound: settings.sound, ring: settings.ringSec, pause: pause };
}

async function applyStage(nextStage) {
  if (!playing) return;
  const cycle = cycleFor(nextStage);
  const key =
    kind + '|' + nextStage + '|' + cycle.sound + '|' + cycle.ring + '|' + cycle.pause;
  if (key === cycleKey && src) return;

  const token = ++buildToken;
  let buf;
  try {
    buf = await buildCycle(cycle.sound, cycle.ring, cycle.pause);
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

  const maxMin =
    kind === 'blind' ? Number(settings.maxMin) || 0 : Number(settings.maxRingMin) || 0;
  if (maxMin > 0 && elapsed >= maxMin * 60000) {
    stopInternal();
    try {
      chrome.runtime.sendMessage(
        { type: 'mbs:ringEnded', kind: kind, elapsedMs: elapsed },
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

async function start(next, nextKind) {
  stopInternal();
  kind = nextKind === 'blind' ? 'blind' : 'message';
  settings = Object.assign(defaultsFor(kind), next || {});
  ensureCtx();
  master.gain.setTargetAtTime(settings.volume, ctx.currentTime, 0.02);

  playing = true;
  startedAt = Date.now();
  await applyStage(0);
  ticker = setInterval(tick, 1000);
}

async function testSound(next, nextKind) {
  stopInternal();
  kind = nextKind === 'blind' ? 'blind' : 'message';
  settings = Object.assign(defaultsFor(kind), next || {});
  ensureCtx();
  master.gain.setTargetAtTime(settings.volume, ctx.currentTime, 0.02);

  const cycle = cycleFor(0);
  const buf = await buildCycle(cycle.sound, Math.min(cycle.ring, 3), 0.6);
  const t = ctx.createBufferSource();
  t.buffer = buf;
  t.loop = false;
  t.connect(master);
  t.start();
  src = t; // stopInternal() can cancel a test in progress
}

function update(next, nextKind) {
  if (nextKind === 'blind' || nextKind === 'message') kind = nextKind;
  settings = Object.assign(defaultsFor(kind), next || {});
  if (master && ctx) master.gain.setTargetAtTime(settings.volume, ctx.currentTime, 0.05);

  if (playing) {
    // a changed pattern must be rebuilt; keep the elapsed clock so the
    // escalation stage does not restart from zero
    const cycle = cycleFor(stageFor(Date.now() - startedAt));
    const key =
      kind + '|' + stage + '|' + cycle.sound + '|' + cycle.ring + '|' + cycle.pause;
    if (key !== cycleKey) {
      cycleKey = '';
      applyStage(stageFor(Date.now() - startedAt)).catch(reportAudioError);
    }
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
        start(msg.settings, msg.kind)
          .then(() => sendResponse({ ok: true }))
          .catch((err) => {
            reportAudioError(err);
            sendResponse({ ok: false, error: String(err) });
          });
        return true;

      case 'mbs:test':
        testSound(msg.settings, msg.kind)
          .then(() => sendResponse({ ok: true }))
          .catch((err) => {
            reportAudioError(err);
            sendResponse({ ok: false, error: String(err) });
          });
        return true;

      case 'mbs:update':
        update(msg.settings, msg.kind);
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
    cycleFor,
    stageFor,
    start,
    stop: stopInternal,
    testSound,
    state: () => ({ playing, kind, stage, settings, startedAt }),
  };
}

// handshake: if the document was recreated while an alert was already
// running, the background tells us to resume (a message sent before this
// listener existed would otherwise be lost)
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
  try {
    chrome.runtime.sendMessage({ type: 'mbs:audioReady' }, (res) => {
      void chrome.runtime.lastError;
      if (res && res.play && res.settings) {
        start(res.settings, res.kind).catch(reportAudioError);
      }
    });
  } catch {
    /* ignore */
  }
}
