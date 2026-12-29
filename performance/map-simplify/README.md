# Smaller combat maps

Made against the map files from December 26, 2026.

The viewer already skips what is off screen: it draws about 0.5M triangles per frame, even on the swamp map. So this is about download size and memory, not FPS.

## Results

| Map | Original | Level 1 | Level 2 | Level 3 | Level 4 | Level 5 |
|---|---|---|---|---|---|---|
| Swamp | 7.8M | 2.7M | 1.7M | 1.2M | 0.9M | 0.6M |
| Clap | 4.0M | 1.8M | 1.2M | 0.8M | 0.5M | 0.4M |
| Brawl | 3.2M | 1.8M | 1.3M | 0.9M | 0.7M | 0.4M |

Level 3 looked close to the original on the swamp map, mostly with thinner grass far away. At level 5 thin branches start to disappear.

## How it works

Detail stays near the fight and drops with distance (`simplify.mjs`, using meshoptimizer). The map is split into 96 m tiles and the tile borders are locked so no gaps open.

## Run it

    npm install meshoptimizer
    node simplify.mjs path/to/carte.glb out/swamp 1,2,3

The output is a simple test format for a comparison viewer, not a GLB the game can load. It shows what can be saved, it is not ready to ship.
