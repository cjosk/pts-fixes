# PTS fixes

Fan-made fixes for PACK TA SMALL. Not official. Each fix has its own folder with the patch, what it changes and how it was tested.

| Fix | What it does | Made against | Status |
|---|---|---|---|
| [Tab switch](fixes/tab-switch) | Live fights keep going while the tab is hidden, so nothing gets fast forwarded when you come back | Dec 26, 2026 build | Tested in a local viewer, desktop Chrome only |

## Performance notes

Things I found while looking into performance. These are reports, not ready fixes.

| Note | Short version |
|---|---|
| [Combat FPS](performance/combat-fps.md) | Fights are limited by the CPU, and the same vertex data is uploaded again every frame |
| [Downloads and memory](performance/downloads-and-memory.md) | A shared bundle is downloaded three times, plus texture formats and duplicates |
| [Smaller combat maps](performance/map-simplify) | Maps can go from 7.8M to 1.2M triangles, for download size and memory |
