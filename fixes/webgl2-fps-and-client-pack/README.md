# WebGL2 FPS, Mobile Black-Screen & Client Performance Pack

Lossless WebGL2/Emscripten glue optimizations, frame-pacing fixes across all 4 Unity bridges, mobile fallback fix, SFX anti-pop/compressor, low-preset fix, and layout-reflow reduction.

## Measured Results (RTX 3060 Laptop GPU, 1600x900, Uncapped FPS ptscap=0&gfxfps=0&gfxres=1)

| Metric | Original | Optimized | Gain |
|---|---:|---:|---:|
| Average FPS (4-pass alternating A/B) | 67.98 FPS | **85.81 FPS** | **+26.23%** |
| Heavy/thermal pass FPS | 51.57 FPS | **71.63 FPS** | **+38.9%** |
| P99 Frame Time (stutters) | 54.00 ms | **38.00 ms** | **-29.63%** |
| v2 Max Frame Spike | 159.1 ms | **78.7 ms** | **-50.5%** |
| GLctx.getParameter(36663) calls/frame | 24.3 | **0.0** | **-100%** |
| Overwritten unused indTexture calls/frame | 21.4 | **0.0** | **-100%** |
| ctiveTexture calls/frame | 71.5 | **44.6** | **-37.6%** |
| Mobile 844x390 (ptsmobile=1) | Black screen | **Live 20v20 render** | **Fixed** |
| WebGL / Runtime errors | 0 | **0** | Clean |

## Included Modified Files (12 files + launcher)
- combat-unity/Build/WebCombat_n20.framework.js.unityweb
- combat-unity/bridge.js
- combat-unity/castle/bridge.js
- combat-unity/hub/bridge.js
- combat-unity/portail/bridge.js
- assets/social-gfx-BxhTUCbR.js
- assets/audio-6T16DHL6.js
- assets/creator-stage-BzfYciaY.js
- assets/draft-stage-DHI9pmEZ.js
- assets/tr.admin-CCnr4wWW.json
- assets/killboard-BfB5OT6M.css
- assets/social-graphics-CZZu9jBW.css
- FPS-Demo.cmd

See [../../performance/full-audit-and-fixes.md](../../performance/full-audit-and-fixes.md) for the complete evidence-backed audit and remaining fix roadmap.
