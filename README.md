# Tab switch patch for the PACK TA SMALL combat viewer

Fan-made, not official. Made against the build from December 26, 2026.

## The problem

When you leave the tab during a live fight and come back, everything you missed is fast forwarded on screen and the camera flies around.

## What the patch does

The fight keeps moving in small steps while the tab is hidden, so there is nothing left to replay.

- The combat page sends a `seek` about once a second while the tab is hidden.
- `bridge.js` runs a few Unity frames by hand on each one, because the browser stops `requestAnimationFrame` in hidden tabs.
- If the fight still falls behind, the last frame stays on screen, dimmed, until it catches up.

## Results

Desktop Chrome, RTX 3060 laptop, one replay.

| After 22 s in another tab | Current | Patched |
|---|---|---|
| Behind on return | 21.5 s | 1.5 s |
| Fast forward on screen | yes | no |

Cost while hidden: about 10-14% of one CPU core.

## Files

- `tab-hidden-keep-up.patch`: for `combat-unity/bridge.js`. Apply with `patch -p1 < tab-hidden-keep-up.patch`.
- `combat-page-change.txt`: example of the small change needed in the combat page. This part is a sketch and was not run in the real page.

## Good to know

- A fight can now end while the tab is hidden. The viewer handles it, the result screen was not tested.
- Only tested on desktop Chrome. The background part is off on mobile.

The game and the original code belong to the PACK TA SMALL team.
