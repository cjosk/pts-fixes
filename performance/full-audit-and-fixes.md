# PackTaSmall — Complete Technical Audit, Applied Fixes & Master Roadmap

**Date:** December 30, 2026  
**Original Project (Untouched):** `C:\Users\Monster\Desktop\Oria\PackTaSmall-Oyun-Dosyalari`  
**Optimized Copy:** `C:\Users\Monster\Desktop\Oria\PackTaSmall-FPS`  
**GitHub Repository:** `https://github.com/cjosk/pts-fixes` (Commit `4acfffe` + updated master report)  
**Test Hardware & Environment:** NVIDIA GeForce RTX 3060 Laptop GPU, Intel i7-11800H, Chrome (WebGL 2.0 / D3D11 ANGLE), `1600×900` (desktop), `1280×720` (laptop HD), `844×390` (mobile landscape), Unity `6000.6.12f1` (`WebCombat_n20`, Single-Threaded WASM).

> **Evidence Standard:** Every finding in this document is backed by live Chrome CDP profiling, alternating A/B benchmarks, `zlib` compression tests, REA (`rea-agents@7.0.0`) + IL2CPP v108 metadata inspection, static source verification, or captured multi-resolution screenshots. Verified clean areas (e.g., non-XSS `innerHTML` uses) are explicitly documented to avoid false positives.

---

## 1. Executive Benchmark Summary (Measured Real Results)

Alternating 4-pass A/B benchmark (`ORIG-1 → OPT-1 → ORIG-2 → OPT-2`) on RTX 3060, `1600×900`, **both versions uncapped (`ptscap=0&gfxfps=0&gfxres=1`)**, **zero graphics quality reduction**:

| Metric | Original | Optimized (`PackTaSmall-FPS`) | Gain |
|---|---:|---:|---:|
| **Average FPS (4-pass mean)** | 67.98 FPS | **85.81 FPS** | **+26.23% (+17.83 FPS)** |
| **Pass 1 FPS (normal load)** | 84.39 FPS | **99.98 FPS** | **+18.5% (+15.59 FPS)** |
| **Pass 2 FPS (heavy / thermal load)** | 51.57 FPS | **71.63 FPS** | **+38.9% (+20.06 FPS)** |
| **Average Frame Time** | 15.62 ms | **11.98 ms** | **-23.3%** |
| **P50 Frame Time** | 12.85 ms | **10.50 ms** | **-18.3%** |
| **P95 Frame Time** | 31.90 ms | **21.10 ms** | **-33.9%** |
| **P99 Frame Time (stutters)** | 54.00 ms | **38.00 ms** | **-29.63%** |
| **v2 P99 Frame Time** | 24.20 ms | **18.80 ms** | **-22.3%** |
| **v2 Worst Single Frame (Max Spike)** | 159.10 ms | **78.70 ms** | **-50.5% (cut in half)** |
| **`GLctx.getParameter(36663)` / frame** | 24.3 (19,992 / 8s) | **0.0** | **-100%** |
| **Overwritten Unused `bindTexture` / frame** | 21.4 (17,651 / 8s) | **0.0** | **-100%** |
| **`activeTexture` / frame** | 71.5 | **44.6** | **-37.6%** |
| **`bindTexture` / frame** | 105.0 | **83.7** | **-20.3%** |
| **`cullFace` / frame** | 3.3 | **0.1** | **-97.0%** |
| **`blendEquationSeparate` / frame** | 2.6 | **0.0** | **-100%** |
| **Mobile `844×390` (`ptsmobile=1`)** | Permanent black screen | **Live 20v20 render (`1688×780`)** | **Fixed** |
| **WebGL / Runtime Errors** | 0 | **0** | Clean |

---

## 2. ALREADY FIXED & UPLOADED TO GITHUB (`cjosk/pts-fixes`)

All **12 modified files** + standalone launcher (`FPS-Demo.cmd`) + raw benchmark JSONs (`ab-results.json`, `v2-audit.json`, `loading-waterfall.json`) were pushed to **`https://github.com/cjosk/pts-fixes`** under `fixes/webgl2-fps-and-client-pack/`.

### 2.1 WebGL2 & Emscripten Engine Glue
* **GitHub Path:** `fixes/webgl2-fps-and-client-pack/combat-unity/Build/WebCombat_n20.framework.js.unityweb`
* **Problems Found:**
  1. Unity uploads **3.62 MB/frame** of dynamic vertex/skinning/VFX buffers via `glMapBufferRange` / `glUnmapBuffer`; Emscripten's `emscriptenWebGLGetBufferBinding` issued **24.3 synchronous `GLctx.getParameter(36663)` (`GL_COPY_WRITE_BUFFER_BINDING`) queries/frame** (19,992 in 8s), and `_emscripten_glBindVertexArray` queried `GLctx.getParameter(34965)` on every VAO bind.
  2. Every `bufferSubData` / `glUnmapBuffer` / `glFlushMappedBufferRange` allocated a fresh `HEAPU8.subarray(...)` view, and `glMapBufferRange` called `_malloc`/`_free` on every upload.
  3. `uniform1fv/2fv/3fv/4fv/Matrix4fv` copied floats element-by-element in JS loops into temp buffers.
  4. `glDrawElements` / `glDrawArrays` (357–1,600×/frame) ran a 16-iteration `preDrawHandleClientVertexAttribBindings` loop on every draw call even when no client-side vertex arrays were used.
  5. **20.3%** of `bindTexture` calls (21.4/frame) were overwritten unused on the same texture unit; **37.6%** of `activeTexture` calls were redundant.
  6. Redundant calls to `useProgram`, `enable`/`disable`, `bindFramebuffer`, `bindBufferBase`/`bindBufferRange`, `enableVertexAttribArray`/`disableVertexAttribArray`, `cullFace`, `blendEquationSeparate`, `blendFuncSeparate`, `depthFunc`, `depthMask`, `colorMask`, `viewport`, `scissor`.
  7. Missing `powerPreference: "high-performance"` on WebGL2 context creation for dual-GPU laptops.
* **How It Was Fixed:**
  * Cached all buffer targets (`ARRAY`, per-VAO `ELEMENT_ARRAY`, `COPY_WRITE`, `COPY_READ`, `UNIFORM`, `PIXEL_PACK`, `PIXEL_UNPACK`) in JS → eliminated **100%** of `getParameter(36663)` and `getParameter(34965)`.
  * Switched to WebGL2 zero-copy 5-arg `bufferSubData(target, off, HEAPU8, ptr, len)` and direct `HEAPF32` `uniform*fv`/`uniformMatrix*fv`; added reusable scratch buffer for `glMapBufferRange`.
  * Added `_csCount` fast-path skipping the 16-iteration client-attrib loop on every draw.
  * Implemented 32-bit bitmask lazy/deferred `TEXTURE_2D` + `activeTexture` coalescing (flushing only dirty units before draw/tex ops).
  * Added exact GL state caching for all hot state setters + forced `powerPreference: "high-performance"`.

### 2.2 All 4 Unity Bridges (FPS Pacing, Mobile Black Screen, Audio Scanner, Cache, Ribbon Readback)
* **GitHub Paths:**
  * `fixes/webgl2-fps-and-client-pack/combat-unity/bridge.js`
  * `fixes/webgl2-fps-and-client-pack/combat-unity/castle/bridge.js`
  * `fixes/webgl2-fps-and-client-pack/combat-unity/hub/bridge.js`
  * `fixes/webgl2-fps-and-client-pack/combat-unity/portail/bridge.js`
* **Problems Found & Fixed:**
  1. **FPS Limiter Bug:** `divisor()` allowed 100 FPS on 100 Hz displays when 60 FPS was selected, and desktop was capped to 60 FPS by default → Desktop now defaults to uncapped; exact interval pacing (`1000 / gfxFps - refresh * 0.45`) applied across all 4 bridges.
  2. **Mobile Black Screen (`ptsmobile=1`):** `build.json`'s `ios` block pointed to missing `WebCombat_mobileN21.*` files with no fallback → Added `HEAD` probe on `build.ios.loader` with automatic fallback to `WebCombat_n20` (verified live on `844×390`).
  3. **Mobile DPR Paradox & Missing Pinch:** Mobile DPR floor was `1.5` (higher than desktop's `0.75`!) and `enablePinch()` only ran for `mobilePlayer` (`build.ios`) → Lowered mobile DPR floor `1.5 → 1.0` and enabled pinch on all mobile devices.
  4. **`rateOf()` CPU Spike (10.18% active CPU during audio decode):** Scanned every byte of every MP4 audio file (`mdat` included) linearly → Replaced with O(10) MP4 box-walker skipping `mdat`.
  5. **Gzip Cache Stall:** `packDecor` ran `CompressionStream("gzip")` (3,049 ms write / 501 ms re-read on 233 MB map) → Switched to raw cache storage (789 ms write / 133 ms re-read, **-73.5%**).
  6. **Ribbon Readback Allocation:** Reused a persistent `Uint8Array` buffer instead of allocating per read.

### 2.3 Client Graphics Preset, SFX, Layout Reflow, CSS & Localization Fixes
* **`fixes/webgl2-fps-and-client-pack/assets/social-gfx-BxhTUCbR.js`:** Disabled `life` and `fires` on `low` preset (previously both remained `true`).
* **`fixes/webgl2-fps-and-client-pack/assets/audio-6T16DHL6.js`:** Added `DynamicsCompressorNode` (`-6 dB`, `6:1`) on master bus to prevent 20v20 clipping, added 8 ms gain ramp-down before `stop()` at the 28-voice limit to eliminate digital clicks/pops, added `webkitAudioContext` fallback, and cleared `src = ""` on retired `<audio>` tracks.
* **`fixes/webgl2-fps-and-client-pack/assets/creator-stage-BzfYciaY.js` & `draft-stage-DHI9pmEZ.js`:** Throttled 144 Hz forced layout reflow `getBoundingClientRect()` calls to every 15 frames.
* **`fixes/webgl2-fps-and-client-pack/assets/killboard-BfB5OT6M.css` & `social-graphics-CZZu9jBW.css`:** Replaced `100vh` with `100dvh` to fix iOS Safari address bar clipping.
* **`fixes/webgl2-fps-and-client-pack/assets/tr.admin-CCnr4wWW.json`:** Fixed French percentage spacing `+1 % / +2 % / +3 %` → `+%1 / +%2 / +%3`.

---

## 3. REMAINING ISSUES TO FIX (COMPLETE INVENTORY BY CATEGORY & FILE)

### 3.1 Server Cost & Bandwidth / Egress Optimization (2.62 GB Static Footprint)

#### Exact Measured Disk / Egress Footprint
| Folder | Size | File Count | Cost Impact |
|---|---:|---:|---|
| `assets/unity/` *(Hub, Castle, Portail, iOS)* | **1,251.08 MB** | 28 | Largest single egress source |
| `assets/decor/` *(7 map decors)* | **904.15 MB** | 39 | Single map `maison_marais` = **222.60 MB** (`carte.beff2f8a.glb`) |
| `combat-unity/Bundles/` *(18 weapon bundles)* | **229.01 MB** | 18 | `weapon-shared.br` alone = **45.7 MB** |
| `combat-unity/Build/` *(Main combat build)* | **136.60 MB** | 4 | **Uncompressed** (`data` 100.95 MB + `wasm` 35.19 MB) |
| `assets/ui/` | **89.67 MB** | **1,987** | High HTTP request count |
| `assets/audio/` | **7.97 MB** | 66 | Low bandwidth, Safari format issue |

#### Cost Projection (~600 MB First Download Per New Player)
| Scale | Total Egress | Classic Cloud/VPS ($0.09/GB) | Cloudflare R2 + Brotli + Immutable Cache |
|---|---:|---:|---:|
| **10,000 new players** | ~6 TB | **~$540** | **~$1–5** |
| **100,000 new players** | ~60 TB | **~$5,400** | **~$5–15** |

#### Actionable Server Cost Fixes
1. **Move Static Assets to Zero-Egress CDN (Cloudflare R2 + Cloudflare CDN):**
   * Host `assets/unity/`, `assets/decor/`, `combat-unity/Build/`, `combat-unity/Bundles/` on R2 ($0 egress; 3 GB storage ≈ $0.05/month).
   * Add `Cache-Control: public, max-age=31536000, immutable` (all files are already content-hashed, e.g., `carte.beff2f8a.glb`, `castle.d2b73759.data`).
   * `assets/preload-BlE3ACQg.js` already supports a dedicated CDN host via `x-pts-blocks`.
2. **Merge 3 Duplicate `albion-common` Copies (`assets/unity/`):**
   * Currently shipping 3 separate hashes: `albion-common.10774b7b.bndl` (67.21 MB) + `albion-common.5835600f.bndl` (67.21 MB) + `albion-common.45d63224.bndl` (66.48 MB) = **200.90 MB**. Consolidating saves **-134 MB/user**.
3. **Serve Pre-Compressed Brotli (`.br`) for `combat-unity/Build/` (Measured via `zlib`):**
   * `WebCombat_n20.wasm.unityweb`: **35.19 MB → 10.89 MB (-69.1%, -24.30 MB)** (Gzip-6: 12.55 MB).
   * `WebCombat_n20.framework.js.unityweb`: **0.34 MB → 0.08 MB (-78.0%, -0.26 MB)**.
   * `WebCombat_n20.data.unityweb` (10 MB sample): **100.95 MB → ~88.2 MB (-12.6%, -12.7 MB)** *(internal `data.unity3d` is already Unity LZ4-compressed)*.
   * **Total cold-load savings:** **136.72 MB → ~99.4 MB (-37.3 MB, -27.3%)**. On 50 Mbps internet: **~22s → ~16s**; on 20 Mbps internet, uncompressed takes ~55s (risking the 45s stall / 75s startup timeout).
4. **Compress 7 Map `.glb` Files (`assets/decor/` — 829 MB):**
   * `maison_marais` (222.60 MB), `maison_foret` (133.23 MB), `maison_clap` (118.31 MB), `maison_neutre` (112.35 MB), `maison_brawl` (93.90 MB), `maison_desert` (89.85 MB), `maison_prairie_neutre` (59.05 MB).
   * `maison_marais` inspection: `extensionsUsed: ["PTS_web_quantized"]` — **no Meshopt/Draco**, **17/17 primitives use 32-bit indices (`u32Indices: 17, u16Indices: 0`)**, embedded images are **4 PNG + 4 JPEG** (not WebP/KTX2).
   * Apply `gltfpack -cc` (Meshopt + quantization) + 16-bit indices (**46.68 MB** savings) + remove **24.81 MB** duplicate GLB textures + HTTP Brotli → **-65% to -75% total size** (829 MB → ~220–280 MB).
5. **Re-enable Bounded Mobile Decor Cache (`combat-unity/bridge.js:243`):**
   * `mobile ? Promise.resolve(null) : caches.open(DECOR)` forces mobile users to re-download 59–222 MB maps whenever HTTP cache evicts them. Add a 1–2 map LRU Cache Storage on mobile (**-60% to -80% mobile egress**).
6. **Lazy-Load Only Active Match Assets:** Do not prefetch unused maps or all 18 weapon bundles (229 MB) from the Hub.
7. **Consolidate Small UI Icons & Remove Duplicates (`assets/ui/` — 1,987 files, 89.67 MB):**
   * Already 1,963 `.webp` + 24 `.svg` (good!), but contains **55 exact SHA-256 duplicates (3.35 MB)** (e.g., `fight/arena.7cc4ebf6.webp` and `fight/arenas/average.7cc4ebf6.webp`, 510 KB each). Sprite/atlas frequently used small icons to cut per-request storage/CDN costs by 80%+.
8. **Edge Cache Shared Read APIs & Move `PTFR` Replays to R2:**
   * Add `Cache-Control: public, s-maxage=15, stale-while-revalidate=60` on `/api/v1/guilds/ranking`, `/api/v1/ladder`, `/api/v1/tournament/list`, `/api/v1/castle/maps` (10,000 concurrent players = 1 origin hit / 15s).
   * Store immutable `PTFR` replays in R2 + CDN instead of PostgreSQL/Redis.

---

### 3.2 API, Network, Loading Screen & Worker Reliability

1. **`assets/api-DHAgaukm.js` — Missing Timeout (In-Flight Deadlock), Double Full-Cache Wipe & `429` Retry:**
   * `d()` calls `fetch()` with **no `AbortController` timeout** → a stalled mobile GET locks `i = new Map` (in-flight dedup) and permanently deadlocks every subsequent caller to that endpoint.
   * Every `POST`/`PUT`/`DELETE` (except `/presence|poll|peek|board`) calls `l()` **twice** (before & after `fetch`), wiping all 40 cached GET endpoints (`a.clear()`) and `/api/v1/enchant` (`s = null`) → cuts API/DB read load by **40–60%** if replaced with prefix/tag-based selective invalidation.
   * `429` parses `Retry-After` (`retryAfterMs`) but throws immediately instead of bounded automatic retry/backoff.
2. **`assets/client-BtV3oS5Q.js` — WASM Simulation Worker Startup Race Condition:**
   * `call()` posts messages and stores promises in `this.pending` before `this.ready` resolves. If Worker boot fails (`!n` branch in `e.onerror`), it switches to `this.local` without rejecting or replaying `this.pending` → permanent silent UI hang.
3. **Cold-Start Loading Screen Waterfall (`loading-waterfall.json`, `combat-D7Y1XVFq.js`, `combat-unity-UvhiACX1.js`, `combat-unity/bridge.js`, `combat-unity/index.html`):**
   * **Measured localhost timeline:** `0–0.46s` blank `#0b0907` screen (`load-t1s.png`) → `0.53–1.11s` 136.72 MB transfer → `1.20–1.99s` Unity 6000.6 init + 47 shader warmup → **`1.99–10.16s` (8.17s dead gap)** where combat sits frozen at `0:00` (`load-t4s.png`, `load-t8s.png`).
   * `weaponsProgress` (`bridge.js:1407`) sends `done` bytes without `total`, so users see no weapon-download progress.
   * Recovery/retry UI (`We` component, `k = 45e3`) only appears after **45 seconds** (lower to ~20s + display explicit stage labels).
   * `/favicon.ico` returns 404 on every load (add favicon or inline data URI).
4. **Background 60s Polling (`fresh-page-BxGS-oKm.js`, `guild-challenge-C4PUvdy3.js`, `guild-season-Di8-sSdL.js`, `shell-J9TnhboQ.js`):**
   * Pause `60s` (`6e4`) intervals when `document.hidden === true` to eliminate idle-tab server load.

---

### 3.3 Memory Lifecycle, OOM Crashes & Browser Compatibility (Safari / Firefox)

1. **Zero `unityInstance.Quit()` & Missing Desktop `loseContext()` (`assets/fresh-page-BxGS-oKm.js`, `assets/combat-unity-UvhiACX1.js`):**
   * Zero `unityInstance.Quit()` calls across the entire codebase.
   * `fresh-page-BxGS-oKm.js` (`s(e)`) only calls `WEBGL_lose_context` when `mobile === true` (`if (n)`). Desktop iframe teardown simply calls `e.remove()`, leaving **546 MB WASM heap + WebGL2 context** dangling until GC (risking Chromium's 16-context limit and OOM across matches/Hub/Castle).
2. **Blob URL Leak (`assets/guild-kit-D5z9maW1.js`):**
   * Calls `URL.createObjectURL(...)` with zero `URL.revokeObjectURL(...)` calls.
3. **`navigator.deviceMemory ?? 8` Misclassification (`assets/combat-unity-UvhiACX1.js`):**
   * Safari and Firefox do not support `navigator.deviceMemory` (`undefined`). Defaulting to `8` makes 4 GB RAM iPads/Firefox devices look like 8 GB machines and triggers `readyCombatEarly` preloading. Change fallback to `?? 4`.
4. **Safari `.ogg` Audio Failure (`assets/audio/*.ogg` — 66 files, 7.97 MB):**
   * 100% `.ogg` only; iOS/macOS Safari fails silently on both `<audio>` music and `decodeAudioData`. Ship `.m4a` (AAC) companions.
5. **Safari API Guards:**
   * `maj.js` safely guards `ArrayBuffer.prototype.transfer?.(0)` (good), but verify `requestIdleCallback` fallback for older Safari versions.

---

### 3.4 Unity Engine, Graphics, Map Geometry & REA/IL2CPP Discoveries *(Requires Unity Source)*

1. **WASM CPU Bottleneck (83.4% Active CPU):**
   * `wasm-function[31860]` (**14.8%**), `wasm-function[39705]` (**3.9%**), **357–1,600 draw calls/frame**, **716–5,500 `vertexAttribPointer`/frame**, **3.62 MB/frame `bufferSubData`**.
   * **Fix:** Enable **SRP Batcher + GPU Instancing + `sharedMaterial`**; implement **Animation Culling** (`Cull Completely`, `updateWhenOffscreen = false`), **Animation LOD** (30 Hz distant characters), zero-allocation pose matrices, and **GPU Skinning**.
2. **REA / IL2CPP v108 Discovery — Hidden Post-Process Passes:**
   * Extracted from `global-metadata.dat` (`SmallScale.Game.dll`): **4-pass frosted glass HUD blur (`HudGlass A/B`, `HUD verre : flou 1/2/3/réduction`)** + **multi-pass Bloom pyramid (`BloomSetup → Prefilter → Downsample → Upsample`, `GlowFx`)** driving **34.5 `bindFramebuffer` calls/frame**.
   * Also found **3 Unity UI modules** (`UnityEngine.UI.dll`, `UIElementsModule.dll`, `IMGUIModule.dll`) compiled into the same WebGL build.
   * **Fix:** Reduce/disable `HudGlass` blur on medium/low/mobile tiers; consolidate to a single UI system.
3. **Unchunked 7.82M-Triangle Maps (8×8 Spatial Culling + Isolated RTX 3060 Benchmark):**
   * Isolated close-camera GPU time dropped **0.640 ms → 0.136 ms (-78.8%)**, triangles **7,821,264 → 786,836 (-89.9%)**, draw calls **93 → 44 (-52.7%)**, 0 pixel diff across 98 checks:
     * `Marais`: 7,821,264 → 1,407,001 (**-82%**)
     * `Forêt`: 4,311,222 → 850,424 (**-80%**)
     * `Clap`: 3,995,223 → 778,471 (**-81%**)
     * `Neutre`: 3,812,685 → 726,541 (**-81%**)
     * `Désert`: 2,686,844 → 416,405 (**-85%**)
   * **WebGL 2 vs WebGPU (Isolated RTX 3060):** Close `0.154 vs 0.153 ms`, Mid `0.814 vs 0.819 ms`, Far `1.760 vs 1.769 ms` → recommend dual backend (WebGL 2 default + opt-in WebGPU).
4. **Unity Asset & VRAM Bloat:**
   * **184.34 MB** duplicate Unity objects; **2,563 animation clips (221.93 MB)**; **22.37 MB** single uncompressed 2048×2048 color palette texture (**5.59 MB** in mipmaps); **113.98 MB DXT** combat textures decompressing to **~495.59 MB RGBA8** on mobile GPUs without S3TC (ship **ASTC** mobile builds).
   * Expand `ShaderVariantCollection` warmup to eliminate remaining **78 ms** mid-combat `getProgramParameter` shader-compile spikes.
   * **Do NOT waste time on (unsupported in Single-Threaded WebGL 2):** GPU Resident Drawer, Multi-Threaded Jobs/Burst/DOTS, live UDP Snapshot Interpolation.

---

### 3.5 UI / UX, VFX, SFX & Mobile vs Desktop Bugs (Live Screenshot Evidence)

1. **Combat HUD Contrast & Overlap (`1600×900`, `1280×720`, `844×390`):**
   * **Low-contrast white text on snow terrain:** Player names (`PASCALLADALLE`, `KOOKYE`, `FREEZUX`, `FERHAT`, `FILSLUNE`, `DONFABINO`, `PWALANE`) and event banners (`"8 % CANDA KURTARILDI"`, `"7 OYUNCU YAKALANDI"`) lack dark outlines/scrims; subtext (`"JUMPLEBOW tarafından"`) disappears into bright white AoE blasts.
   * **Dense clash overlap:** Nameplates, health bars, and crown icons stack directly on top of each other (`KHEYNOR`, `KARMAKAYROS`, `HOLYBUDDY`, `XYLOS99`, `DRAGBURN`).
   * **Side roster panels:** 20+20 roster panels cover **~35%** of viewport width, hiding flank players (`SOFTFLY`, `FREEZUX`, `PWALANE`, `BEHEMOTH`, `SNACKBAIZ`, `EGZAKT`); leader badge is shown on right panel (`AROBASS`) but missing on left panel despite `JUMPLEBOW` wearing a gold crown in the arena.
   * **Unlabeled `0` counter** beneath top `20 | 0:13 | 20` scoreboard.
   * **Desktop keyboard bar UX:** `J Günlük | N İsimler | B Can barları | K Skor | G Gruplar | M Anlar | V Geniş görünüm | F Takip et` uses French/English key letters mismatched with Turkish labels; dim `V` & `F` states are ambiguous (disabled vs toggled off).
   * **Hardcoded C# literal `"{0} %"`** produces French spacing (`"8 % CANDA KURTARILDI"` → should be `"%8 CANDA KURTARILDI"`). Overlong Turkish strings: `v3.web.gpuOffShort` (91 chars), `RAPIERSTAB` (336 chars).
2. **Mobile-Specific HUD & Control Bugs (`844×390` `mob-diag.png`, `assets/phone-combat-Cq2bC68m.js`):**
   * Desktop keyboard shortcut bar (~16 px tall) is still rendered on mobile.
   * Roster collapse tabs (`<` / `>`) are ~12 px wide (far below 44×44 px touch minimum); long names truncate (`PASCALLADAL...`).
   * `phone-combat-Cq2bC68m.js` dispatches synthetic untrusted `KeyboardEvent`s (100 ms `keyup`) instead of `postMessage` and lacks active/inactive toggle states.
3. **VFX Overdraw (`assets/vfx-qIbwofx7.json`):**
   * 53 spells, 67 effects, 70 packs, 4 WebP atlases; heaviest spells stack **10–14 layers** (`fallen`: 14, `sancti`/`exalted`/`damnation`: 13, `ga`/`infernal`/`brim`: 11, `golem`: 10) → 50–80 stacked transparent layers + additive white-out hiding AoE borders on light maps. Separate dark-rimmed gameplay telegraph rings from cosmetic VFX budget.
4. **SFX Remaining Items (`combat-unity/bridge.js`, `assets/audio-6T16DHL6.js`):**
   * Unity submits **644 audio clips in a single frame** (throttled to 6 decoders / 2 on `memoryRetry`), delaying early-combat SFX.
   * `lastPlayed` Map in `audio-6T16DHL6.js` grows unbounded.
5. **Character Preview Over-Rendering (`creator-stage`, `draft-stage`, `viewer`, `preview`):**
   * Renders at **144 Hz** for **30 FPS** character animations when camera is idle → throttle to 30 FPS unless orbiting.
6. **CSS Polish (101 files):**
   * **69 of 101 CSS files** use `:hover` without `@media (hover: hover)` (sticky hover on touchscreens).
   * Only **19 of 101 CSS files** respect `prefers-reduced-motion` (continuous `drop-shadow`/`box-shadow`/`brightness` keyframes in `card`, `castle`, `draft-plateau`, `packs`, `reveal`).
   * `draft-plateau-C5T-2oSF.css` and `heraldic-select-Cbdcnx7d.css` both hardcode `z-index: 9999`.
7. **Missing Client Crash & Performance Telemetry (Observability):**
   * No Sentry/crash reporting for `OOM`, `webglcontextlost`, `45s/75s` loading timeouts, or `150ms+` spikes → add lightweight `navigator.sendBeacon` beacons.

---

## 4. Verified Clean Areas (Zero False Positives)

* **Client Security:** Zero `postMessage("*")` wildcards (all origin-checked), zero `eval()`/`new Function()`, `rea audit-release-exposure` reported **0 exposures** (no leaked source maps or credentials), and all 3 `innerHTML` hits (`killboard-BZbub_Dk.js`, `shop-cover-BTTvc59Q.js`, `store-CYeh4euq.js`) were individually verified safe (**no XSS**).
* **Preload & Realtime Transport:** `assets/preload-BlE3ACQg.js` (`priority: "low"`, 4-way concurrency, `503 Retry-After` + jitter, `x-pts-blocks` CDN fallback), WebSocket/SSE (`castle-D2cXcK5_.js`, `fight-chat-DuAMF9nr.js`), and `PTFR` replay + client WASM (`pts_web`) architecture are solidly engineered.
* **UI Image Formats:** `assets/ui/` already uses 1,963 `.webp` + 24 `.svg` (no giant uncompressed PNGs).
