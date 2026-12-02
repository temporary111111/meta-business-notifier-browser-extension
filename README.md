# MBS Reader — Meta Inbox Alert

Chrome extension that reads the unread-message count from the Meta Business Suite
inbox reliably, so we can alert you when a new chat arrives (Meta's own
notification does not fire for this account).

**Phase 1 (this build): reader only.** No sound yet. The goal of this phase is to
prove the GUI reading is solid before we add notifications.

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

## Install (unpacked)

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked**
4. Select this folder: `C:\Users\dev\Workspace\dev\meta-business-notification-browser-wake`
5. Open the Business Suite inbox tab and **reload it** (content scripts do not
   attach to already-open tabs)
6. Pin the tab (right-click → Pin)

Chrome shows a "developer mode extensions" notice at startup; cosmetic only.

## Recommended Chrome settings

- Settings → Performance → **Memory Saver**: add `business.facebook.com` to
  "Always keep these sites active" so the tab is not discarded.
- Keep the tab pinned.

## Using it

- A debug panel appears bottom-left of the page: count, source, detectors,
  blind timer, route, events.
- Click the extension icon for the popup: simulator, blind-alarm threshold,
  panel toggle, Force scan.
- **Simulator** (`Set` / `+1` / `Clear`) lets you test the count logic without
  waiting for a real customer message. Simulated counts are never persisted.

## Test matrix

| Scenario | Expected |
|---|---|
| Load with unread present | Baseline logged, no alert |
| New message arrives | Count up, event `up: n → n+1` |
| Read on phone (count drops) | Event `down`, baseline resets |
| Tab hidden / backgrounded | Still updates via live region |
| Reload / restart Chrome | No double events (baseline re-read) |
| Nav not found (other route) | `missing` + blind timer runs |
| Meta redesigns the DOM | Blind alarm goes red |

## Power (applied)

The machine was going to S3 sleep after 30 minutes on AC, which stops everything.
`powercfg /change standby-timeout-ac 0` was applied. Display still turns off after
10 minutes. To revert:

```
powercfg /change standby-timeout-ac 30
```

## Next phases

- **Phase 2** — sound (offscreen document), Windows toast, toolbar badge, title
  flash, escalating repeat until read, aggressive blindness alarm.
- **Phase 3** — volume, sound picker, quiet hours, optional keep-awake helper.
