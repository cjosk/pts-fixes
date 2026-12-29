# Combat FPS

Measured on a local copy of the combat viewer, build from December 26, 2026. RTX 3060 laptop, headless Chrome, 1600x900, 20v20, one replay. Real numbers in the game may differ.

## What limits it

The CPU, not the graphics card.

| Test (brawl map, same moment of the fight, 4 runs each) | Average frame |
|---|---|
| Full resolution | 25.9 ms |
| 30% resolution | 26.6 ms |

Lowering the resolution does not help here, so the automatic resolution can't fix it either.

- Mid fight: roughly 30-45 FPS on the brawl map, 20-33 on the swamp map.
- 1100-1800 draw calls per frame.

## The same data is uploaded every frame

Each frame uploads about 105 vertex buffers over 15 KB, around 7 MB in total. While the fight is paused this keeps going, and 98-99% of those uploads are identical to the previous frame (compared with sampled hashes).

Worth trying: skip the upload when nothing changed. The FPS gain was not measured.
