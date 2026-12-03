# MBS Reader — Meta Inbox Alert

Chrome extension that reads the unread-message count from the Meta Business Suite
inbox reliably, so we can alert you when a new chat arrives (Meta's own
notification does not fire for this account).

**Phase 4 (this build): reader + message alert + escalating blind alarm + quiet
while replying.** The reader, message ringtone and blind alarm are validated
against live traffic; this build stops the message ring while you are actually
typing a reply, then resumes it if unread messages are still waiting.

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
- **Blind alarm** — the panel warns the instant a signal is lost; if it survives
  `blindAfterSec` the background rings its own siren and keeps escalating. A
  silent failure is worse than a loud one.
- **Decrease confirmation** — increases commit immediately (they are what matter);
  decreases must hold for 1.5s, because the badge node briefly disappears during
  React re-renders and would otherwise look like "all read".
- **Persistent mismatch** — a momentary `A != B` is a normal render artifact; a
  disagreement that lasts `blindAfterSec` is treated as blind.
- **Top-layer panel** — the debug panel is a manual `popover`, so it is viewport
  anchored even on pages with transformed/zoomed ancestors (this was clipping it
  in a narrow window).
- **Timer-free scheduling** — `setTimeout` is throttled/frozen in hidden tabs, so
  mutation coalescing uses `MessageChannel` and rendering is synchronous.

## Alert engine

Both alert kinds share **one looping audio buffer**, `[sound ... silence ...]`
repeated. That is deliberate: it removes repeated alarms, so Chrome's 30s
`chrome.alarms` minimum and timer drift do not apply.

### New message

| Stage | When | Pattern |
|---|---|---|
| 0 | new message | user ringtone, `ringSec` + `pauseSec` (default 1.5s / 8.5s) |
| 1 | after `escalateAfterMin` | same tone, pause halved (min 2s) |
| 2 | after 2× `escalateAfterMin` | continuous klaxon, 0.3s gap |

Stops when the unread count reaches 0, when `maxRingMin` is reached, or when
**Stop alert** is pressed. Settings apply live, including while ringing.

### Quiet while replying

The message ring pauses while you are **actually typing** a reply, then resumes
if messages are still unread. The blind alarm is never quieted.

| Signal | Counts? |
|---|---|
| A real keystroke / paste / emoji / delete in the conversation composer | yes |
| Send (`Enter` without Shift, or a Send button) | yes, 45s grace |
| Clicking into the composer | no (focus alone is not typing) |
| Typing in the search box, comment box or a post composer | no (excluded) |
| Text inserted by Meta's own scripts | no (`isTrusted` filter) |
| Typing in another app | no |

- Defaults: quiet starts on the first real input, ends **20s after the last
  input**, and a send gives **45s** of grace. Both are configurable.
- While quiet: message sound and toast are off; the **badge and event log keep
  working**; the message is remembered and rings again when the window ends.
- A ring that already reached `maxRingMin` stays stopped; typing later does not
  resurrect it.
- **Blind priority is unchanged.** If the reader goes blind while you type, the
  siren still fires.
- Optional (off by default): **stop the current ring when I click the
  composer**. It does not open a quiet window; it only silences that ring.

### Blind alarm

| Stage | When | Pattern |
|---|---|---|
| Warning | signal lost | panel turns yellow immediately, **no sound** |
| 0 | after `blindAfterSec` (default 5s) | siren, every `repeatSec` (default 4s) |
| 1 | after `escalateAfterSec` (default 20s) | siren, every `escalateRepeatSec` (2s) |
| 2 | after `continuousAfterSec` (default 60s) | continuous siren, 0.3s gap |
| Recovery | reader works again | stops at once; a waiting message alert resumes |

- The blind **siren** is a rising/falling sweep, deliberately different from the
  message ding-dong / beep / klaxon, so you can tell them apart with your eyes
  closed.
- Volume is independent (default 100% blind vs 80% message).
- **Stop** does not silence forever: it snoozes for 5 minutes, then re-alarms if
  the tab is still blind. The red `!` badge stays.
- **Max alarm** defaults to 0 = keep ringing until the signal returns. A positive
  value stops the sound (badge stays red) and shows a toast.
- **Tab closed / discarded** also alarms, with the reason in the toast.

Why the 30s caveat only applies to a frozen tab:

| Failure | Detection |
|---|---|
| Inbox nav disappears / navigate away | ~1s, `MutationObserver` |
| Detectors persistently disagree | `blindAfterSec`, no timer |
| Tab closed / discarded | instant, `tabs` events |
| Tab frozen but still open | ~30s, `chrome.alarms` watchdog ping |

Everything except the frozen-tab watchdog is event-driven; the alarm audio
itself never uses `chrome.alarms`.

- **Audio document** — an offscreen document (`AUDIO_PLAYBACK`) owns the
  `AudioContext`, so audio keeps playing while the inbox tab is hidden.
- **No audio files** — all sounds are synthesized with `OfflineAudioContext`.
- **Toast** — `chrome.notifications`, silent, auto-dismissing by default. It can
  be turned off per alert (sound + badge still work). It opens the monitoring tab
  when clicked.
- **Badge** — red count on the toolbar icon; `!` when blind.
- **Blind watchdog** — the content script reports health; the service worker
  pings every 30s to catch a frozen tab, plus instant `tabs` events for close and
  discard.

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
  blind warning/alarm state, route, events.
- Click the extension icon for the popup. It is intentionally compact: a status
  line plus collapsed sections you open only when needed.
  - **Alert** — message ringtone, ring/pause, escalation, max ring, volume, toast,
    startup-tab toggle, quiet-while-replying (resume idle, send grace, optional
    stop-on-composer-click), **Test sound**.
  - **Blind alarm** — enable, `blindAfterSec`, repeat, escalation, continuous,
    max, sound, volume, toast, **Test siren**, **Sim 30s**, **Sim full**.
  - **Reader** — page panel toggle, force scan, reset panel.
  - **Simulator** — `Set` / `+1` / `Clear` to test the count pipeline without a
    real customer message. Simulated counts are never persisted and their toast
    is prefixed `TEST`.
  - **Events** — the same log as the page panel.
- **Stop alert** only appears while something is ringing. For the blind alarm it
  snoozes for 5 minutes instead of staying silent forever.
- **Sim 30s / Sim full** run the blind flow without touching the Meta page:
  warning → siren → faster siren → recovery. `Sim full` runs past the continuous
  stage (`continuousAfterSec` + 10s), so the whole escalation can be heard.

## Test matrix

| Scenario | Expected |
|---|---|
| Load with unread present | Baseline logged, no alert |
| New message arrives | Count up, event `up: n → n+1`, ringtone starts |
| Read on phone (count drops) | Event `down`, ringtone stops |
| Type in the composer while ringing | Sound stops, badge stays, panel shows `quiet · typing` |
| Stop typing for `quietAfterSec` with unread left | Ringtone resumes from stage 0 |
| Send a reply | 45s grace before the ring can resume |
| Click the composer without typing | No quiet window (unless stop-on-click is on) |
| Type in the search box | No quiet window |
| Go blind while quiet | Blind siren still fires |
| Tab hidden / backgrounded | Still updates via live region |
| Reload / restart Chrome | No double events (baseline re-read) |
| Nav not found (other route) | `missing` + yellow warning, siren after `blindAfterSec` |
| Persistent `A != B` | Warning, then blind alarm after `blindAfterSec` |
| Meta redesigns the DOM | Blind alarm rings + toast; reason in the toast |
| Blind signal returns | Siren stops; waiting message alert resumes |
| **Sim 30s** | Warning → siren at 5s → faster at 20s → recovers at 30s |
| **Sim full** | Also reaches the continuous siren stage, then recovers |
| `Test siren` | One blind cycle, no alert state change |
| Blind left running | Escalates at 20s/60s; max alarm stops sound but badge stays `!` |
| **Snooze blind** | Silent 5 min, red `!` stays, re-alarms if still blind |
| Close monitoring tab | Blind alarm with “Sarado ang monitoring tab” |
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

- **Phase 3** — done: escalating blind alarm with its own siren, watchdog,
  snooze, priority over message alerts, collapsible popup.
- **Phase 4** — done: quiet while actively replying (typing-detected, send
  grace, blind alarm unaffected).
- **Next** — quiet hours, per-channel switches, optional keep-awake helper,
  packaging for the Web Store.
