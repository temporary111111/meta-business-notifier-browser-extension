# MBS Reader — Meta Inbox Alert

Chrome extension that reads the unread-message count from the Meta Business Suite
inbox reliably, so we can alert you when a new chat arrives (Meta's own
notification does not fire for this account).

**Phase 2 (this build): reader + audible alert.** The reader is validated against
live traffic; this build adds the ringtone, toast, badge and blindness alarm.

---

## What it reads

The primary signal is the accessibility live region Meta itself updates:

```html
<a role="link" aria-label="All messages" href="/latest/inbox/all?...">
  <div>1</div>                                        <!-- visible pill    -->
  <div role="status" aria-live="polite">1 new</div>   <!-- live region    -->
</a>
```

Why not other things:

| Candidate | Verdict |
|---|---|
| `document.title` | Always `"Meta Business Suite"`. No count. Unusable. |
| Conversation list rows | No `aria-label` / `role`. Obfuscated divs. Unusable. |
| WhatsApp `New` badge | Green promo badge, not unread. Must be ignored. |
| `/latest/home` nav | Only a red dot, no count, no live region. Not used. |

So the reader is anchored on the **inbox route** (`/latest/inbox/all`), which is
why the monitoring tab must stay there.

## Layers

- **Detector A** — the live region (`role="status"`, `aria-live="polite"`).
  Link present + no status node = 0 unread.
- **Detector B** — the visible numeric pill. Cross-check only.
- **Baseline rule** — the first read after load never alerts; only increases do.
- **Blind alarm** — if no detector can read for N minutes, the icon goes red. A
  silent failure is worse than a loud one.
- **Decrease confirmation** — increases commit immediately (they are what matter);
  decreases must hold for 1.5s, because the badge node briefly disappears during
  React re-renders and would otherwise look like "all read".
- **Top-layer panel** — the debug panel is a manual `popover`, so it is viewport
  anchored even on pages with transformed/zoomed ancestors (this was clipping it
  in a narrow window).
- **Timer-free scheduling** — `setTimeout` is throttled/frozen in hidden tabs, so
  mutation coalescing uses `MessageChannel` and rendering is synchronous.

## Alert engine (Phase 2)

The ringtone is **one looping audio buffer**, `[ring ... silence ...]` repeated.
That is deliberate: it removes repeated alarms, so Chrome's 30s `chrome.alarms`
minimum and timer drift do not apply.

| Stage | When | Pattern |
|---|---|---|
| 0 | new message | user ringtone, `ringSec` + `pauseSec` (default 1.5s / 8.5s) |
| 1 | after `escalateAfterMin` | same tone, pause halved (min 2s) |
| 2 | after 2× `escalateAfterMin` | continuous klaxon, 0.3s gap |

It stops when the unread count reaches 0, when `maxRingMin` is reached, or when
you press **Stop alert** in the popup. Settings are editable in the popup and
apply live, including while it is ringing.

- **Audio document** — an offscreen document (`AUDIO_PLAYBACK`) owns the
  `AudioContext`, so audio keeps playing while the inbox tab is hidden.
- **No audio files** — the ringtones are synthesized with `OfflineAudioContext`
  at runtime (ding-dong / beep / klaxon).
- **Toast** — `chrome.notifications`, silent, because the ringtone is the sound.
  It opens the monitoring tab when clicked.
- **Badge** — red count on the toolbar icon; `!` when blind.
- **Blindness alarm** — the content script reports health; a 5-minute gap with no
  readable nav raises a persistent toast and turns the badge red.

## Install (unpacked)

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked**
4. Select this folder: `C:\Users\dev\Workspace\dev\meta-business-notification-browser-wake`
5. Open the Business Suite inbox tab and **reload it** (content scripts do not
   attach to already-open tabs)
6. Pin the tab (right-click → Pin)

Chrome shows a "developer mode extensions" notice at startup; cosmetic only.
**Do not click "Disable"** — that turns the extension off until you re-enable it.

## Hands-off startup

Once installed, nothing else is needed: no terminal, no server, no scripts.

- **Open Chrome and it runs.** On browser start the extension checks for an
  inbox tab and opens the pinned monitoring tab in the background if it is
  missing (`Alert → Buksan ang inbox tab pag-start ng Chrome`, on by default).
- **No local server.** The `127.0.0.1` server used during development was only
  for live-DOM testing and is not part of the extension.
- **No Node/npm.** Plain MV3 extension; settings live in `chrome.storage`.
- The machine must stay awake (already applied) and Chrome must be running.
- The folder must stay where it is; moving or deleting it breaks the unpacked
  install.

If Chrome's dev-mode bubble ever bothers you, the warning-free options are the
Chrome Web Store or an enterprise-policy force-install; both are packaging
steps, not code changes.

## Recommended Chrome settings

- Settings → Performance → **Memory Saver**: add `business.facebook.com` to
  "Always keep these sites active" so the tab is not discarded.
- Keep the tab pinned.

## Using it

- A debug panel appears bottom-left of the page: count, source, detectors,
  blind timer, route, events.
- Click the extension icon for the popup: count, simulator, reader settings,
  **Alert** settings (ringtone, ring/pause, escalation, max ring, volume),
  **Test sound** and **Stop alert**, plus the startup-tab toggle.
- **Simulator** (`Set` / `+1` / `Clear`) lets you test the count logic and the
  alert pipeline without waiting for a real customer message. Simulated counts
  are never persisted and their toast is prefixed `TEST`.

## Test matrix

| Scenario | Expected |
|---|---|
| Load with unread present | Baseline logged, no alert |
| New message arrives | Count up, event `up: n → n+1`, ringtone starts |
| Read on phone (count drops) | Event `down`, ringtone stops |
| Tab hidden / backgrounded | Still updates via live region |
| Reload / restart Chrome | No double events (baseline re-read) |
| Nav not found (other route) | `missing` + blind timer runs |
| Meta redesigns the DOM | Blind alarm goes red + toast |
| Unread left for `maxRingMin` | Ringtone stops, "Tumigil ang tunog" toast |
| Windows muted | No sound, but toast and badge still fire |
| `Test sound` | One ring cycle, no alert state change |

## Power (applied)

The machine was going to S3 sleep after 30 minutes on AC, which stops everything.
`powercfg /change standby-timeout-ac 0` was applied. Display still turns off after
10 minutes. To revert:

```
powercfg /change standby-timeout-ac 30
```

## Next phases

- **Phase 2** — done: looping ringtone (no alarm minimum), escalation, toast,
  badge, blindness alarm, popup settings.
- **Phase 3** — quiet hours, per-channel switches, optional keep-awake helper,
  and a "quiet while I'm actively replying" option.
