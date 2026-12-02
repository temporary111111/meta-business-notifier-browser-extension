/* ------------------------------------------------------------------
 * MBS Reader — Phase 1
 *
 * Goal: read the unread-message count from the Meta Business Suite inbox
 * nav reliably, and prove it is reliable. This phase does NOT make any
 * sound or notification.
 *
 * The primary signal is the accessibility live region that Meta itself
 * updates when a new message arrives:
 *
 *   <a role="link" aria-label="All messages" href="/latest/inbox/all?...">
 *     <div>1</div>                                        <- visible pill
 *     <div role="status" aria-live="polite">1 new</div>   <- live region
 *   </a>
 *
 * Notes from the live DOM:
 *  - document.title is always "Meta Business Suite" (no count) -> useless.
 *  - The WhatsApp tab can show a green "New" badge with no number. That is
 *    a promo badge, not unread mail -> must be ignored.
 *  - Conversation list rows have no aria labels/roles -> not usable.
 *  - On /latest/home the tablist does not exist -> anchor on the inbox route.
 * ------------------------------------------------------------------ */
(() => {
  'use strict';

  if (window.__MBIA_READER__) return;
  window.__MBIA_READER__ = true;

  const BUILD = '0.2.0';
  const HOST_ID = 'mbia-reader-host';

  const CFG = {
    safetyTickMs: 5000,
    maxEvents: 40,
    panelRescueMs: 4000,
    mismatchCooldownMs: 60 * 1000,
    confirmDecreaseMs: 1500,
  };

  /* ---------------------------------------------------------------- */
  /* persistence (degrades to memory outside the extension)            */
  /* ---------------------------------------------------------------- */
  const store = {
    async get(keys) {
      try {
        return (await chrome.storage.local.get(keys)) || {};
      } catch {
        return {};
      }
    },
    async set(obj) {
      try {
        await chrome.storage.local.set(obj);
      } catch {
        /* page-world test injection: nothing to persist to */
      }
    },
  };

  /* ---------------------------------------------------------------- */
  /* state                                                             */
  /* ---------------------------------------------------------------- */
  const state = {
    count: null,
    prev: null,
    source: null,
    fake: null,
    pending: null,
    pendingTimer: null,
    detectors: { A: 'unknown', B: 'unknown' },
    armed: false,
    navFound: false,
    navTablist: null,
    lastScanAt: 0,
    lastHealthyAt: 0,
    startedAt: Date.now(),
    lastChangeAt: 0,
    blindGapMs: 0,
    blind: false,
    blindLogged: false,
    blindMs: 5 * 60 * 1000,
    panelVisible: true,
    collapsed: false,
    panelPos: null,
    lastHref: location.href,
    lastMismatch: null,
    lastMismatchAt: 0,
    lastHealthAt: 0,
    events: [],
    restored: null,
  };

  /* ---------------------------------------------------------------- */
  /* small utils                                                       */
  /* ---------------------------------------------------------------- */
  function shortRoute() {
    const p = location.pathname.replace(/\/+$/, '');
    const m = p.match(/\/latest\/(.*)$/);
    return m ? m[1] || 'latest' : p || '/';
  }

  function clock(ts) {
    if (!ts) return '—';
    try {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch {
      return '—';
    }
  }

  function rel(ms) {
    if (!isFinite(ms) || ms < 0) return '—';
    if (ms < 1000) return '0s';
    const s = Math.round(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    return m + 'm ' + (s % 60) + 's';
  }

  function logEvent(kind, msg) {
    state.events.unshift({ t: Date.now(), kind, msg });
    if (state.events.length > CFG.maxEvents) state.events.length = CFG.maxEvents;
    dirty();
  }

  // bridge to the background service worker (alerts). Never throws: a
  // reloaded extension invalidates the context and that must not break
  // the reader.
  function postBg(msg) {
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) return;
      const p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      /* extension context invalidated */
    }
  }

  function postHealth(now) {
    state.lastHealthAt = now;
    postBg({
      type: 'mbs:health',
      blind: !!state.blind,
      count: state.count,
      gapMs: state.blindGapMs,
      armed: !!state.armed,
      at: now,
    });
  }

  /* ---------------------------------------------------------------- */
  /* detection                                                         */
  /* ---------------------------------------------------------------- */
  function findNav() {
    const tablists = document.querySelectorAll('[role="tablist"]');
    for (const tl of tablists) {
      const link = tl.querySelector('a[href*="/inbox/all"]');
      if (link) return { tablist: tl, link };
    }
    // fallback: any inbox anchor that carries the live region
    const link = Array.from(document.querySelectorAll('a[href*="/inbox/all"]')).find(
      (a) => a.querySelector('[role="status"]')
    );
    return link ? { tablist: link.closest('[role="tablist"]'), link } : { tablist: null, link: null };
  }

  function parseCount(text) {
    if (!text) return 0;
    const m = String(text).match(/(\d[\d,]*)\+?\s*new/i);
    if (!m) return 0;
    const n = parseInt(m[1].replace(/,/g, ''), 10);
    return Number.isFinite(n) ? n : 0;
  }

  // Detector A: the accessibility live region ("3 new").
  // The link existing with no status child means zero unread.
  function readA(link) {
    const status = link.querySelector('[role="status"]');
    if (!status) return { ok: true, value: 0, raw: '' };
    const raw = (status.textContent || '').trim();
    return { ok: true, value: parseCount(raw), raw };
  }

  // Detector B: the visible numeric pill inside the same link.
  function readB(link) {
    const nodes = link.querySelectorAll('div, span');
    for (const n of nodes) {
      if (n.children.length) continue;
      if (n.getAttribute('role') === 'status') continue;
      const t = (n.textContent || '').trim();
      if (/^\d{1,4}$/.test(t)) return { ok: true, value: parseInt(t, 10), raw: t };
    }
    return { ok: false, value: null, raw: '' };
  }

  function commitCount(value, source, now) {
    const prev = state.count;
    state.prev = prev;
    state.count = value;
    state.source = source;
    state.lastChangeAt = now;
    state.pending = null;

    if (prev === null) {
      logEvent('init', 'Baseline: ' + value + ' unread');
    } else if (value > prev) {
      logEvent('up', prev + ' → ' + value + ' unread (+' + (value - prev) + ')');
    } else {
      logEvent('down', prev + ' → ' + value + ' unread');
    }

    if (source !== 'fake') {
      store.set({ lastCount: value, lastCountAt: now });
    }

    postBg({ type: 'mbs:count', count: value, prev: prev, source: source, at: now });
  }

  function armPendingCheck() {
    if (state.pendingTimer) return;
    // only decreases wait for confirmation, and a decrease is never an alert,
    // so timer throttling in a hidden tab cannot delay anything important
    state.pendingTimer = setTimeout(() => {
      state.pendingTimer = null;
      if (state.pending) scan('pending');
    }, CFG.confirmDecreaseMs + 100);
  }

  function applyCount(value, source, now) {
    if (state.count === value) {
      state.source = source;
      state.pending = null;
      return;
    }

    // first reading after load is the baseline, never an event
    if (state.count === null) {
      commitCount(value, source, now);
      return;
    }

    // an increase is what matters: commit immediately
    if (value > state.count) {
      commitCount(value, source, now);
      return;
    }

    // a decrease can be a re-render artifact (the badge node briefly
    // disappears), so it must hold for a moment before we trust it
    if (!state.pending || state.pending.value !== value) {
      state.pending = { value: value, since: now };
      armPendingCheck();
      return;
    }
    if (now - state.pending.since < CFG.confirmDecreaseMs) {
      armPendingCheck();
      return;
    }
    commitCount(value, source, now);
  }

  function updateBlind(now) {
    const ref = state.lastHealthyAt || state.startedAt;
    const gap = now - ref;
    state.blindGapMs = gap;
    const blind = gap > state.blindMs;
    if (blind && !state.blind) {
      state.blind = true;
      state.blindLogged = true;
      logEvent('blind', 'BLIND — walang nabasa for ' + rel(gap));
      postHealth(now);
    } else if (!blind && state.blind) {
      state.blind = false;
      logEvent('ok', 'Bumalik ang signal');
      postHealth(now);
    }
  }

  function scan(trigger) {
    const now = Date.now();
    state.lastScanAt = now;
    state.route = shortRoute();
    state.lastHref = location.href;

    // A tab only becomes a monitor once it has reached an inbox route, so
    // other Business Suite tabs (Home, Ads Manager, ...) stay quiet.
    if (!state.armed && /^inbox(\/|$)/.test(state.route)) {
      state.armed = true;
      logEvent('init', 'Monitoring armed · ' + state.route);
    }
    if (!state.armed) {
      state.detectors.A = 'dormant';
      state.detectors.B = 'dormant';
      dirty();
      return;
    }

    const nav = findNav();
    state.navFound = !!nav.link;
    state.navTablist = nav.tablist || null;

    if (!nav.link) {
      if (state.detectors.A !== 'missing') {
        state.detectors.A = 'missing';
        state.detectors.B = 'missing';
        logEvent('warn', 'Walang inbox nav sa route na ito (' + state.route + ')');
      }
      updateBlind(now);
      dirty();
      return;
    }

    state.lastHealthyAt = now;

    const a = readA(nav.link);
    const b = readB(nav.link);

    state.detectors.A = a.ok ? 'ok' : 'fail';
    state.detectors.B = b.ok ? 'ok' : 'empty';

    // cross-check the two independent readings
    if (a.ok && b.ok && a.value !== b.value) {
      const sig = a.value + '/' + b.value;
      if (state.lastMismatch !== sig || now - state.lastMismatchAt > CFG.mismatchCooldownMs) {
        state.lastMismatch = sig;
        state.lastMismatchAt = now;
        logEvent('warn', 'Detector mismatch: A=' + a.value + ' B=' + b.value);
      }
    }

    let value;
    let source;
    if (state.fake !== null) {
      value = state.fake;
      source = 'fake';
    } else if (a.ok) {
      value = a.value;
      source = 'A';
    } else if (b.ok) {
      value = b.value;
      source = 'B';
    } else {
      value = state.count === null ? 0 : state.count;
      source = '?';
    }

    applyCount(value, source, now);
    updateBlind(now);
    if (now - state.lastHealthAt > 60000) postHealth(now);
    dirty();
  }

  // Chrome throttles/stops setTimeout in hidden tabs, which is exactly the
  // state this reader lives in. MessageChannel callbacks are not throttled,
  // so coalescing goes through that instead of a timer.
  const channel = new MessageChannel();
  let queued = null;
  channel.port1.onmessage = () => {
    const fn = queued;
    queued = null;
    if (fn) fn();
  };
  function soon(fn) {
    queued = fn;
    channel.port2.postMessage(0);
  }

  let scanQueued = false;
  function scheduleScan() {
    if (scanQueued) return;
    scanQueued = true;
    soon(() => {
      scanQueued = false;
      scan('mutation');
    });
  }

  /* ---------------------------------------------------------------- */
  /* observers                                                         */
  /* ---------------------------------------------------------------- */
  function attachObservers() {
    let lastBlindProbe = 0;
    const mo = new MutationObserver((mutations) => {
      const tl = state.navTablist;

      // while we know where the nav is, only react to changes inside it,
      // so the chat pane and typing indicators do not cause scans
      if (tl && tl.isConnected) {
        for (const m of mutations) {
          const t = m.target;
          if (t && tl.contains(t)) {
            scheduleScan();
            return;
          }
        }
        return;
      }

      // nav lost (route change or re-render): probe at most once a second.
      // the page keeps mutating while it loads, so no timer is needed.
      const now = Date.now();
      if (now - lastBlindProbe < 1000) return;
      lastBlindProbe = now;
      scheduleScan();
    });
    mo.observe(document.documentElement, { subtree: true, childList: true, characterData: true });

    setInterval(() => {
      if (location.href !== state.lastHref) {
        logEvent('route', 'Route: ' + shortRoute());
      }
      scan('tick');
    }, CFG.safetyTickMs);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) scan('visible');
    });
    window.addEventListener('popstate', scheduleScan);
    window.addEventListener('hashchange', scheduleScan);

    // rescue the panel if the page re-renders over it
    setInterval(() => {
      if (!state.armed || !state.panelVisible) return;
      if (!host || !host.isConnected) {
        render();
        return;
      }
      // if the page closed the popover or hid the host, bring it back
      ensurePopover();
      if (host.style.display === 'none') render();
    }, CFG.panelRescueMs);
  }

  /* ---------------------------------------------------------------- */
  /* debug panel (shadow DOM so Meta styles cannot touch it)           */
  /* ---------------------------------------------------------------- */
  let host = null;
  let root = null;
  let els = {};

  const PANEL_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    .wrap {
      font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: #e8eaed; background: #15181c;
      border: 1px solid #2b3138; border-radius: 10px;
      width: 292px; overflow: hidden; user-select: none;
      box-shadow: 0 10px 30px rgba(0,0,0,.45);
    }
    .hd { display:flex; align-items:center; gap:6px; padding:7px 9px; background:#1c2126; border-bottom:1px solid #2b3138; cursor:grab; }
    .hd:active { cursor:grabbing; }
    .hcount { display:none; font-weight:700; color:#ff8a3d; }
    .wrap.collapsed { width: auto; }
    .wrap.collapsed .body, .wrap.collapsed .foot { display:none; }
    .wrap.collapsed .hcount { display:inline; }
    .wrap.collapsed .hd { border-bottom:none; }
    .dot { width:8px; height:8px; border-radius:50%; background:#3fb950; flex:none; }
    .dot.warn { background:#d29922; }
    .dot.bad  { background:#f85149; }
    .title { font-weight:700; letter-spacing:.02em; }
    .ver { color:#6e7681; }
    .sp { flex:1; }
    button { font: inherit; color:#e8eaed; background:#262c33; border:1px solid #363d45; border-radius:5px; padding:2px 7px; cursor:pointer; }
    button:hover { background:#2f373f; }
    .body { padding:9px; display:grid; gap:7px; }
    .count { display:flex; align-items:baseline; gap:7px; }
    .num { font-size:26px; font-weight:700; line-height:1; }
    .num.hot { color:#ff8a3d; }
    .unit { color:#8b949e; }
    .delta { color:#ff8a3d; font-weight:700; }
    .grid { display:grid; grid-template-columns:66px 1fr; gap:2px 8px; }
    .k { color:#8b949e; }
    .v { color:#e8eaed; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .ok   { color:#3fb950; }
    .warnT{ color:#d29922; }
    .badT { color:#f85149; }
    .log { border-top:1px solid #2b3138; padding-top:6px; max-height:104px; overflow:auto; color:#9aa4b0; }
    .log div { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .log .t { color:#5b636d; }
    .log .up { color:#ff8a3d; }
    .log .warn, .log .blind { color:#d29922; }
    .log .init { color:#58a6ff; }
    .foot { display:flex; align-items:center; gap:6px; padding:0 9px 9px; }
    .hint { color:#5b636d; font-size:10px; }
  `;

  function ensurePanel() {
    if (host && host.isConnected && root) return;

    host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('data-mbia', 'panel');
    // the top layer escapes any transformed/zoomed ancestor on the page,
    // which is what was clipping the panel in a narrow window
    host.setAttribute('popover', 'manual');
    host.style.cssText =
      'all:initial;position:fixed;left:14px;bottom:14px;top:auto;right:auto;' +
      'margin:0;width:auto;height:auto;z-index:2147483647;';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML =
      '<style>' + PANEL_CSS + '</style>' +
      '<div class="wrap" data-ref="wrap">' +
        '<div class="hd" data-ref="hd" title="Drag to move">' +
          '<span class="dot" data-ref="dot"></span>' +
          '<span class="title">MBS Reader</span>' +
          '<span class="ver">' + BUILD + '</span>' +
          '<span class="hcount" data-ref="hcount"></span>' +
          '<span class="sp"></span>' +
          '<button data-ref="scan" title="Force scan">&#8635;</button>' +
          '<button data-ref="collapse" title="Collapse">&#8211;</button>' +
        '</div>' +
        '<div class="body" data-ref="body">' +
          '<div class="count">' +
            '<span class="num" data-ref="num">&#8211;</span>' +
            '<span class="unit">unread</span>' +
            '<span class="sp"></span>' +
            '<span class="delta" data-ref="delta"></span>' +
          '</div>' +
          '<div class="grid">' +
            '<div class="k">source</div><div class="v" data-ref="source">&#8212;</div>' +
            '<div class="k">detectors</div><div class="v" data-ref="detectors">&#8212;</div>' +
            '<div class="k">last change</div><div class="v" data-ref="change">&#8212;</div>' +
            '<div class="k">last scan</div><div class="v" data-ref="scanAt">&#8212;</div>' +
            '<div class="k">blind</div><div class="v" data-ref="blind">&#8212;</div>' +
            '<div class="k">route</div><div class="v" data-ref="route">&#8212;</div>' +
          '</div>' +
          '<div class="log" data-ref="log"></div>' +
        '</div>' +
        '<div class="foot" data-ref="foot">' +
          '<span class="hint">phase 2 &middot; reader + alert &middot; drag the header to move</span>' +
        '</div>' +
      '</div>';

    document.documentElement.appendChild(host);
    applySavedPos();
    ensurePopover();

    els = {};
    root.querySelectorAll('[data-ref]').forEach((el) => {
      els[el.getAttribute('data-ref')] = el;
    });

    els.scan.addEventListener('click', () => scan('manual'));
    els.collapse.addEventListener('click', () => {
      state.collapsed = !state.collapsed;
      store.set({ collapsed: state.collapsed });
      render();
    });

    makeDraggable();
  }

  function applySavedPos() {
    if (!host) return;
    if (state.panelPos) {
      host.style.left = state.panelPos.left + 'px';
      host.style.top = state.panelPos.top + 'px';
      host.style.bottom = 'auto';
      host.style.right = 'auto';
    } else {
      host.style.left = '14px';
      host.style.bottom = '14px';
      host.style.top = 'auto';
      host.style.right = 'auto';
    }
  }

  function makeDraggable() {
    const handle = els.hd;
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;

    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('button')) return;
      const r = host.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origLeft = r.left;
      origTop = r.top;
      dragging = true;
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      e.preventDefault();
    });

    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      host.style.left = Math.round(origLeft + (e.clientX - startX)) + 'px';
      host.style.top = Math.round(origTop + (e.clientY - startY)) + 'px';
      host.style.bottom = 'auto';
      host.style.right = 'auto';
      host.style.transform = '';
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      const r = host.getBoundingClientRect();
      state.panelPos = {
        left: Math.max(0, Math.min(r.left, innerWidth - r.width)),
        top: Math.max(0, Math.min(r.top, innerHeight - r.height)),
      };
      store.set({ panelPos: state.panelPos });
      applySavedPos();
      keepOnScreen();
    };
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);
  }

  function ensurePopover() {
    if (!host || typeof host.showPopover !== 'function') return;
    try {
      if (!host.matches(':popover-open')) host.showPopover();
    } catch {
      /* older Chrome: the fixed positioning fallback still applies */
    }
  }

  function detectorText(d) {
    if (d === 'ok') return '<span class="ok">ok</span>';
    if (d === 'missing') return '<span class="badT">missing</span>';
    if (d === 'empty') return '<span class="warnT">empty</span>';
    if (d === 'fail') return '<span class="badT">fail</span>';
    return '<span class="warnT">' + d + '</span>';
  }

  function render() {
    if (!state.panelVisible || !state.armed) {
      if (host) host.style.setProperty('display', 'none', 'important');
      return;
    }

    ensurePanel();
    host.style.setProperty('display', 'block', 'important');
    ensurePopover();

    els.wrap.classList.toggle('collapsed', state.collapsed);
    els.collapse.innerHTML = state.collapsed ? '&#43;' : '&#8211;';
    els.hcount.textContent = state.count === null ? '–' : String(state.count);

    const status = state.blind ? 'bad' : !state.navFound ? 'warn' : 'ok';
    els.dot.className = 'dot ' + status;

    els.num.textContent = state.count === null ? '–' : String(state.count);
    els.num.className = 'num' + (state.count > 0 ? ' hot' : '');

    if (state.prev !== null && state.count !== null && state.count !== state.prev) {
      const d = state.count - state.prev;
      els.delta.textContent = (d > 0 ? '+' : '') + d;
    } else {
      els.delta.textContent = '';
    }

    els.source.textContent =
      state.source === 'fake'
        ? 'fake (simulated)'
        : state.source === 'A'
        ? 'A · live region'
        : state.source === 'B'
        ? 'B · visible pill'
        : state.source || '—';

    els.detectors.innerHTML = 'A ' + detectorText(state.detectors.A) + ' &middot; B ' + detectorText(state.detectors.B);

    els.change.textContent = clock(state.lastChangeAt);
    els.scanAt.textContent = state.lastScanAt ? rel(Date.now() - state.lastScanAt) + ' ago' : '—';

    if (state.blind) {
      els.blind.innerHTML = '<span class="badT">BLIND ' + rel(state.blindGapMs) + '</span>';
    } else {
      els.blind.innerHTML = '<span class="ok">ok</span> ' + rel(state.blindGapMs) + ' / ' + rel(state.blindMs);
    }

    els.route.innerHTML =
      (state.navFound ? '<span class="ok">✓</span> ' : '<span class="badT">✗</span> ') + (state.route || shortRoute());

    const rows = state.events.slice(0, 7).map((e) => {
      return (
        '<div><span class="t">' + clock(e.t) + '</span> ' +
        '<span class="' + e.kind + '">' + escapeHtml(e.msg) + '</span></div>'
      );
    });
    els.log.innerHTML = rows.join('') || '<div class="t">no events yet</div>';

    keepOnScreen();
  }

  // rendering is cheap and must not depend on timers (hidden tabs throttle
  // them), so it happens synchronously at the end of each scan
  function keepOnScreen() {
    if (!host || !host.isConnected) return;
    const r = host.getBoundingClientRect();
    if (!r.width || !r.height) return;
    let dx = 0;
    let dy = 0;
    if (r.left < 6) dx = 6 - r.left;
    if (r.right > innerWidth - 6) dx = innerWidth - 6 - r.right;
    if (r.bottom > innerHeight - 6) dy = innerHeight - 6 - r.bottom;
    if (r.top < 6) dy = 6 - r.top;
    host.style.transform = dx || dy ? 'translate(' + Math.round(dx) + 'px,' + Math.round(dy) + 'px)' : '';
  }

  let rendering = false;
  function dirty() {
    if (rendering) return;
    rendering = true;
    try {
      render();
    } finally {
      rendering = false;
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* ---------------------------------------------------------------- */
  /* messaging (popup <-> content)                                     */
  /* ---------------------------------------------------------------- */
  function snapshot() {
    return {
      build: BUILD,
      count: state.count,
      prev: state.prev,
      source: state.source,
      fake: state.fake,
      armed: state.armed,
      detectors: Object.assign({}, state.detectors),
      navFound: state.navFound,
      lastChangeAt: state.lastChangeAt,
      lastScanAt: state.lastScanAt,
      blind: state.blind,
      blindGapMs: state.blindGapMs,
      blindMs: state.blindMs,
      route: state.route || shortRoute(),
      href: location.href,
      panelVisible: state.panelVisible,
      collapsed: state.collapsed,
      startedAt: state.startedAt,
      events: state.events.slice(0, 15),
    };
  }

  const api = {
    scan: (why) => scan(why || 'api'),
    snapshot,
    setFake(value) {
      state.fake = value === null || value === undefined ? null : Math.max(0, Number(value) || 0);
      logEvent('fake', state.fake === null ? 'Simulator cleared' : 'Simulator set to ' + state.fake);
      scan('fake');
      return snapshot();
    },
    setPanel(visible) {
      state.panelVisible = !!visible;
      store.set({ panelVisible: state.panelVisible });
      render();
      return snapshot();
    },
    resetPanel() {
      state.panelPos = null;
      state.collapsed = false;
      state.panelVisible = true;
      store.set({ panelPos: null, collapsed: false, panelVisible: true });
      if (host) {
        host.style.transform = '';
        applySavedPos();
      }
      render();
      return snapshot();
    },
    setBlindMs(ms) {
      const v = Math.max(15000, Number(ms) || 0);
      state.blindMs = v;
      store.set({ blindMs: v });
      updateBlind(Date.now());
      dirty();
      return snapshot();
    },
    // run the real detectors against synthetic markup (edge-case tests
    // without touching the live page)
    probe(html) {
      const doc = new DOMParser().parseFromString(
        '<a href="/latest/inbox/all" role="link">' + html + '</a>',
        'text/html'
      );
      const link = doc.body.firstElementChild;
      return { A: readA(link), B: readB(link) };
    },
    parse(text) {
      return parseCount(text);
    },
  };

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      try {
        switch (msg && msg.type) {
          case 'ping':
          case 'getState':
            sendResponse({ ok: true, state: snapshot() });
            break;
          case 'scan':
            api.scan('popup');
            sendResponse({ ok: true, state: snapshot() });
            break;
          case 'setFake':
            sendResponse({ ok: true, state: api.setFake(msg.value) });
            break;
          case 'setPanel':
            sendResponse({ ok: true, state: api.setPanel(msg.value) });
            break;
          case 'resetPanel':
            sendResponse({ ok: true, state: api.resetPanel() });
            break;
          case 'setBlindMs':
            sendResponse({ ok: true, state: api.setBlindMs(msg.value) });
            break;
          default:
            sendResponse({ ok: false, error: 'unknown message: ' + (msg && msg.type) });
        }
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
      return false;
    });
  }

  // handy for console / live-DOM tests
  window.__MBIA__ = api;

  /* ---------------------------------------------------------------- */
  /* boot                                                              */
  /* ---------------------------------------------------------------- */
  async function boot() {
    const saved = await store.get(['blindMs', 'panelVisible', 'collapsed', 'panelPos', 'lastCount', 'lastCountAt']);
    if (typeof saved.blindMs === 'number' && saved.blindMs > 0) state.blindMs = saved.blindMs;
    if (typeof saved.panelVisible === 'boolean') state.panelVisible = saved.panelVisible;
    if (typeof saved.collapsed === 'boolean') state.collapsed = saved.collapsed;
    if (saved.panelPos && typeof saved.panelPos.left === 'number' && typeof saved.panelPos.top === 'number') {
      state.panelPos = saved.panelPos;
    }
    if (typeof saved.lastCount === 'number') {
      state.restored = {
        count: saved.lastCount,
        at: saved.lastCountAt || 0,
      };
    }

    logEvent('init', 'Reader ' + BUILD + ' · ' + shortRoute());
    if (state.restored) {
      logEvent('init', 'Last saved: ' + state.restored.count + ' unread @ ' + clock(state.restored.at));
    }

    attachObservers();
    scan('start');
    render();
  }

  boot();
})();
