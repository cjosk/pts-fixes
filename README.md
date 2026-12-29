# PTS fixes

Fan-made fixes for PACK TA SMALL. Not official. Each fix has its own folder with the patch, what it changes and how it was tested.

| Fix | What it does | Made against | Status |
|---|---|---|---|
| [Tab switch](fixes/tab-switch) | Live fights keep going while the tab is hidden, so nothing gets fast forwarded when you come back | Dec 26, 2026 build | Tested in a local viewer, desktop Chrome only |

## How to use a patch

Patches are made from the root of the web files. From there:

    patch -p1 < path/to/the.patch

The game may have changed since a patch was made, so check the "Made against" column first.

## Status words

- **Idea**: described, no working code yet
- **Tested in a local viewer**: runs on a local copy, not on the live game
- **Merged**: the PTS team added it to the game

The game and its original code belong to the PACK TA SMALL team. Patches only include the few lines needed to apply them.
