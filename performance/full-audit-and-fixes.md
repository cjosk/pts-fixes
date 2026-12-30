# PackTaSmall — Full Technical Audit, Bug Inventory & Fix Roadmap

**Date:** 2026-12-30  
**Audited Source (Untouched):** `C:\Users\Monster\Desktop\Oria\PackTaSmall-Oyun-Dosyalari`  
**Optimized Working Copy:** `C:\Users\Monster\Desktop\Oria\PackTaSmall-FPS`  
**Test Hardware & Environment:** NVIDIA GeForce RTX 3060 Laptop GPU, Intel i7-11800H, Chrome (WebGL 2.0 / D3D11 ANGLE), `1600×900` / `1280×720` / `844×390` (mobile), Unity `6000.6.12f1` (`WebCombat_n20`, Single-Threaded WASM).

> **Evidence Policy:** Every finding in this document is backed by direct runtime profiling (Chrome CDP), `zlib` compression measurements, IL2CPP v108 metadata inspection (REA), static code verification, or live screenshots. Verified non-issues (e.g., false-positive XSS sinks) are explicitly marked as clean.

---

## Executive Summary

| Category | Key Measured Result / Finding | Status |
|---|---|---|
| **Uncapped 20v20 Combat FPS** | **67.98 FPS → 85.81 FPS (+26.23%)**; heavy thermal load **51.57 → 71.63 FPS (+38.9%)** | **Fixed & Verified** in `PackTaSmall-FPS` |
| **Frame Stutters (P99 & Max)** | P99 **54.0 ms → 38.0 ms (-29.6%)**; v2 worst spike **159.1 ms → 78.7 ms (-50.5%)** | **Fixed & Verified** in `PackTaSmall-FPS` |
| **Mobile Black Screen (`ptsmobile=1`)** | Missing `WebCombat_mobileN21.*` referenced by `build.json` caused permanent black canvas | **Fixed & Verified** (`844×390` live render) |
| **Server Bandwidth / Egress Cost** | **2.62 GB** static assets, **3× duplicate `albion-common` (200.9 MB)**, uncompressed `Build/` (**-37.3 MB** with Brotli), mobile decor cache disabled | **Open (P0 Infrastructure / Pipeline)** |
| **Apple Safari Audio Failure** | All **66** web client audio files (7.97 MB) are `.ogg` only (unsupported in iOS/macOS Safari) | **Open (P0 Asset Pipeline)** |
| **Memory Lifecycle / OOM Risk** | Zero `unityInstance.Quit()` calls; desktop teardown skips `loseContext()`; `navigator.deviceMemory ?? 8` misclassifies 4 GB Safari/Firefox devices | **Open (P1 Web Client)** |
| **API / Worker Reliability** | No `AbortController` timeout (in-flight GET deadlock), double full-cache wipe on every mutation, WASM Worker startup race condition | **Open (P1 Web Client)** |
| **UI / UX & Visual Polish** | Low-contrast white nameplates on bright snow ground, overlapping nameplates in clashes, desktop keyboard bar visible on mobile, `1280×720` side panels covering players | **Open (P1 Unity Source / UI)** |

---

## Part 1 — Fixes Already Applied & Verified in `PackTaSmall-FPS`

### 1.1 WebGL2 & Emscripten Glue Overhaul (`combat-unity/Build/WebCombat_n20.framework.js.unityweb`)
* **Eliminated synchronous `GLctx.getParameter(36663)` (`GL_COPY_WRITE_BUFFER_BINDING`) queries:** Dropped from **24.3 calls/frame (19,992 calls / 8s) → 0 calls/frame** by tracking all buffer targets (`ARRAY`, `ELEMENT_ARRAY` per-VAO, `COPY_WRITE`, `COPY_READ`, `UNIFORM`, `PIXEL_PACK`, `PIXEL_UNPACK`) in JS.
* **Eliminated synchronous `GLctx.getParameter(34965)` on `bindVertexArray`:** Restores per-VAO cached IBO binding in O(1).
* **Deferred/Lazy `TEXTURE_2D` + `activeTexture` coalescing:** Eliminated **100%** of overwritten-unused texture binds (**21.4/frame → 0/frame**), cut `bindTexture` by **-20.3%** and `activeTexture` by **-37.6%**.
* **Zero-copy WebGL2 data uploads & uniforms:** Replaced `HEAPU8.subarray(...)` in `bufferSubData` / `glUnmapBuffer` / `glFlushMappedBufferRange` with the WebGL2 5-argument `bufferSubData(target, off, HEAPU8, ptr, len)` overload; added a reusable scratch buffer for `glMapBufferRange` (avoiding per-call `_malloc`/`_free`); replaced JS float-copy loops in `uniform1fv/2fv/3fv/4fv/Matrix4fv` with direct `HEAPF32` offset+length calls.
* **Skipped 16-iteration per-draw client-side vertex attribute loop:** Fast path in `glDrawElements` / `glDrawArrays` when no client-side vertex arrays are active.
* **Exact GL state cache:** Cached `useProgram`, `enable`/`disable`, `bindFramebuffer` (draw/read), `bindBufferBase`/`bindBufferRange` (UBO slots), per-VAO `enableVertexAttribArray`/`disableVertexAttribArray`, `cullFace` (-97%), `blendEquationSeparate` (-100%), `blendFuncSeparate`, `depthFunc`, `depthMask`, `colorMask`, `viewport`, `scissor`.
* **Forced `powerPreference: "high-performance"`** on WebGL2 context creation for dual-GPU laptops.

### 1.2 Unity Bridge & Multi-Screen Fixes (`combat-unity/bridge.js`, `castle/`, `hub/`, `portail/`)
* **Fixed O(N) MP4 audio scanner (`rateOf()`):** Replaced full-buffer linear scan (which consumed **10.18% of active CPU** during audio decode) with an O(10) MP4 box-walker that jumps past `mdat`.
* **Removed 3-second `CompressionStream("gzip")` stall** on decor Cache Storage writes (`packDecor`).
* **Reused `ribbon` GPU readback `Uint8Array`** instead of allocating per read.
* **Fixed FPS limiter across all 4 Unity bridges:** Desktop defaults to uncapped; fixed `divisor()` bug where 60 FPS cap allowed 100 FPS on 100 Hz displays.
* **Fixed mobile black screen (`ptsmobile=1`):** Added `HEAD` probe for `build.ios.loader` with automatic fallback to `WebCombat_n20` when `WebCombat_mobileN21.*` is missing.
* **Enabled pinch-to-zoom on all mobile devices** (previously restricted to `mobilePlayer` / `build.ios` only) and lowered mobile DPR floor from `1.5` → `1.0`.

### 1.3 Client UI, SFX & Layout Fixes (`assets/`)
* **Fixed `low` graphics preset (`assets/social-gfx-BxhTUCbR.js`):** Disabled `life` and `fires` on `low` preset (previously both remained `true`).
* **Fixed SFX clipping & voice-steal clicks (`assets/audio-6T16DHL6.js`):** Added `DynamicsCompressorNode` (`-6 dB` threshold, `6:1` ratio) on master bus, added 8 ms gain ramp-down before `stop()` at the 28-voice limit, added `webkitAudioContext` fallback, and cleared `src = ""` on retired music elements.
* **Eliminated 144 Hz forced layout reflows:** Throttled per-frame `getBoundingClientRect()` in `assets/creator-stage-BzfYciaY.js` and `assets/draft-stage-DHI9pmEZ.js`.
* **Fixed iOS Safari `100vh` viewport clipping:** Replaced `100vh` with `100dvh` in `assets/killboard-BfB5OT6M.css` and `assets/social-graphics-CZZu9jBW.css`.
* **Fixed French percentage spacing in Turkish admin strings:** `assets/tr.admin-CCnr4wWW.json` (`+1 %` → `+%1`).

---

## Part 2 — Remaining Issues to Fix (Prioritized)

### P0 — Critical (High Player Impact or High Direct Server Cost)

#### 1. Server Egress / Bandwidth Bloat (2.62 GB Static Footprint)
* **Evidence:**
  * `assets/unity/`: **1,251.08 MB** (28 files) — includes **3 separate hashed copies of `albion-common`** (`67.21 MB + 67.21 MB + 66.48 MB = 200.90 MB`).
  * `assets/decor/`: **904.15 MB** (39 files) — 7 uncompressed GLB maps (`maison_marais/carte.beff2f8a.glb` alone is **222.60 MB**, 100% 32-bit indices `u32Indices: 17`, no Meshopt/Draco compression, embedded PNG/JPEG).
  * `combat-unity/Build/`: **136.60 MB** uncompressed (`WebCombat_n20.wasm.unityweb` 35.19 MB compresses to **10.89 MB** with Brotli-6, **-69.1%**; `framework.js` **-78.0%**; total **-37.3 MB** saved on cold load).
  * `combat-unity/bridge.js:243`: `mobile ? Promise.resolve(null) : caches.open(DECOR)` disables decor Cache Storage on mobile, forcing repeated 59–222 MB downloads.
* **Fix:**
  1. Host `assets/unity/`, `assets/decor/`, `combat-unity/Build/`, and `combat-unity/Bundles/` on **zero-egress Cloudflare R2 + Cloudflare CDN** (`x-pts-blocks` CDN separation is already supported in `preload-BlE3ACQg.js`).
  2. Serve pre-compressed Brotli (`.br`) with `Content-Encoding: br` and `Cache-Control: public, max-age=31536000, immutable`.
  3. Deduplicate `albion-common` across Hub, Castle, and Portail (**-134 MB/user**).
  4. Compress `.glb` maps with `gltfpack -cc` (Meshopt + 16-bit indices + WebP/KTX2 textures) — target **-65% to -75%**.
  5. Enable a bounded 1–2 map LRU Cache Storage on mobile devices.

#### 2. iOS / macOS Safari Audio Incompatibility (100% `.ogg` Web Audio)
* **Evidence:** All **66** files in `assets/audio/` (7.97 MB, including `music-Island.a3e42cb9.ogg` at 1.27 MB) are `.ogg` only. `assets/audio-6T16DHL6.js` loads them via `new Audio()` and `decodeAudioData()`. Safari on iOS and macOS does not support Ogg Vorbis; errors are silently swallowed (`catch(() => null)`).
* **Fix:** Generate `.m4a` (AAC) companions for all 66 audio files and select format via `Audio.prototype.canPlayType('audio/ogg; codecs="vorbis"')`.

#### 3. API Request Deadlock (No Timeout) & Nuclear Cache Wipe (`assets/api-DHAgaukm.js`)
* **Evidence:**
  * `d()` calls `fetch()` with **no `AbortController` timeout**. Combined with in-flight GET deduplication (`i = new Map`), a stalled mobile network request permanently deadlocks all subsequent callers to the same endpoint.
  * Every `POST`/`PUT`/`DELETE` (except `/presence|poll|peek|board`) invokes `l()` **twice** (before and after `fetch`), wiping all 40 cached GET endpoints (`a.clear()`) and `/api/v1/enchant` (`s = null`), multiplying API/DB read load.
* **Fix:**
  1. Add a default `15s` `AbortController` timeout to `fetch()` and ensure `i.delete(url)` runs on timeout/abort.
  2. Replace global `a.clear()` with prefix/tag-based selective invalidation (e.g., `/api/v1/guild/*` invalidates only `guild` entries).
  3. Add automatic bounded retry/backoff for `429` responses using the already-parsed `retryAfterMs`.
  4. Add Edge Cache headers (`Cache-Control: public, s-maxage=15, stale-while-revalidate=60`) on shared read endpoints (`/api/v1/guilds/ranking`, `/api/v1/ladder`, `/api/v1/tournament/list`, `/api/v1/castle/maps`).

#### 4. WASM Simulation Worker Startup Race Condition (`assets/client-BtV3oS5Q.js`)
* **Evidence:** `call()` posts messages and records entries in `this.pending` before `this.ready` resolves. If the Worker fails during initialization (`!n` branch in `e.onerror`), it falls back to `this.local` via `a()` without rejecting or replaying `this.pending`, leaving callers permanently hung.
* **Fix:** Either await `this.ready` before posting to the worker, or drain and replay/reject `this.pending` inside the `!n` fallback path.

---

### P1 — High (Major Visual, UX, Performance, or Stability Impact)

#### 5. Unity Engine CPU Bottleneck (~83.4% WASM), 7.82M-Triangle Maps, Texture & Animation Bloat *(Requires Unity Source)*
* **Evidence (Live 20v20 Combat Profile + Static/Isolated GPU Measurements):**
  * After WebGL2 glue optimizations, **83.4%** of active CPU is inside Unity WASM (`wasm-function[31860]` = **14.8%**, `wasm-function[39705]` = **3.9%**), uploading **3.62 MB/frame** via `bufferSubData` and issuing **357–1,600 draw calls/frame** (vertex attribute calls jump from **~880 → ~5,500/frame** in peak clashes).
  * IL2CPP v108 metadata revealed a **4-pass frosted glass HUD blur (`HudGlass A/B`, `flou 1/2/3`)** plus a **multi-pass Bloom pyramid (`BloomSetup/Prefilter/Downsample/Upsample`)** running every frame (driving **34.5 `bindFramebuffer` calls/frame**).
  * Remaining 78 ms max spikes are driven by mid-combat synchronous shader compilation (`getProgramParameter` = 2.6% CPU).
  * **Unchunked Map Geometry (8×8 Spatial Culling Simulation & Isolated RTX 3060 GPU Benchmark):**
    * Isolated close-camera GPU time dropped **0.640 ms → 0.136 ms (-78.8%)**, triangles **7,821,264 → 786,836 (-89.9%)**, 8×8 chunk draw calls **93 → 44 (-52.7%)** with 0 pixel difference across 98 visual checks:

    | Map | Current Triangles | Median After 8×8 Split | Triangle Reduction |
    |---|---:|---:|---:|
    | `Marais` | 7,821,264 | 1,407,001 | **-82%** |
    | `Forêt` | 4,311,222 | 850,424 | **-80%** |
    | `Clap` | 3,995,223 | 778,471 | **-81%** |
    | `Neutre` | 3,812,685 | 726,541 | **-81%** |
    | `Désert` | 2,686,844 | 416,405 | **-85%** |

  * **Asset & VRAM Bloat Inventory (Static Analysis):**
    * **Duplicate Unity Objects:** **184.34 MB** identical object data across Unity data packages.
    * **Animations:** **2,563 animation clips** totaling **221.93 MB** (plus temporary pose-matrix allocations during animation evaluation).
    * **Oversized Color Palette Texture:** Single uncompressed color palette texture is **22.37 MB** (2048×2048, largely empty grey area; **5.59 MB** in mip levels alone).
    * **16-bit Index Optimization Potential:** **46.68 MB** recoverable across 32-bit index buffers.
    * **Duplicate GLB Textures:** **24.81 MB** duplicated embedded textures across map GLBs.
    * **Mobile DXT→RGBA8 VRAM Explosion:** **113.98 MB** of DXT/S3TC combat textures decompress to **~495.59 MB RGBA8** in VRAM on mobile devices lacking S3TC support (requires platform-specific ASTC builds).
    * **Browser Cache Gzip Stall (233 MB `maison_marais` Chrome test):** Existing gzip write **3,049 ms → 789 ms** raw cache; re-read **501 ms → 133 ms (-73.5%)** *(already fixed in `PackTaSmall-FPS/combat-unity/bridge.js`)*.
    * **Character Preview Over-Rendering:** Preview loops render at **144 Hz** for **30 FPS** character animations (should throttle to animation cadence when camera is idle).
    * **WebGL 2 vs WebGPU (Isolated RTX 3060 Test):** Nearly identical on current geometry (Close: `0.154 ms` vs `0.153 ms`; Mid: `0.814 ms` vs `0.819 ms`; Far: `1.760 ms` vs `1.769 ms`) — recommend dual-backend architecture (WebGL 2 default + opt-in WebGPU on supported hardware).
* **Fix (Unity Source):**
  1. Enable **SRP Batcher** + **GPU Instancing** + `sharedMaterial` audit to cut draw calls and `vertexAttribPointer` volume.
  2. Implement **Animation Culling** (`Cull Completely`, `updateWhenOffscreen = false`), **Animation LOD** (30 Hz update for distant characters), zero-allocation pose matrix writing, and GPU skinning.
  3. Disable or halve `HudGlass` blur passes on medium/low/mobile tiers; separate Bloom from combat readability.
  4. Expand `ShaderVariantCollection` warmup to cover all 20v20 combat VFX shaders prior to match start.
  5. Split 7.82M-triangle maps into 8×8 spatial chunks with frustum culling, 16-bit indices, and LOD/HLOD.
  6. Consolidate shared animations/textures into a single common bundle, trim/compress the 22.37 MB palette texture, and ship ASTC texture builds for mobile.
  7. Throttle idle 3D character preview rendering to 30 FPS when the user is not orbiting the camera.

#### 6. Unity Iframe Memory Leak & OOM Risk (`assets/fresh-page-BxGS-oKm.js`, `assets/combat-unity-UvhiACX1.js`)
* **Evidence:**
  * Zero `unityInstance.Quit()` calls across the entire codebase.
  * `fresh-page-BxGS-oKm.js` (`s(e)`) only calls `WEBGL_lose_context` when `mobile === true` (`if (n)`). Desktop iframe teardowns remove the DOM node without freeing the **546 MB WASM heap** or WebGL2 context (risking Chromium's 16-context limit).
  * `combat-unity-UvhiACX1.js` uses `(navigator.deviceMemory ?? 8)`. Safari and Firefox do not implement `deviceMemory`, so 4 GB RAM iPads/Firefox machines are misclassified as 8 GB machines and trigger early combat preloading.
  * `assets/guild-kit-D5z9maW1.js` calls `URL.createObjectURL` without ever calling `URL.revokeObjectURL`.
* **Fix:** Call `loseContext()` and `unityInstance.Quit()` (with a short timeout guard) on **both** desktop and mobile before removing Unity iframes; default unknown `deviceMemory` conservatively (`?? 4`); revoke object URLs in `guild-kit`.

#### 7. Combat HUD Readability, Overlap & Mobile Controls *(Requires Unity Source + Web Client)*
* **Evidence (Live Screenshots `1600×900`, `1280×720`, `844×390`):**
  * **Nameplate & Event Banner Contrast:** White/light-grey player names and event announcements (`"8 % CANDA KURTARILDI"`, `"7 OYUNCU YAKALANDI"`) lack dark outlines/scrims and become unreadable on bright snow terrain and over white additive AoE explosions.
  * **Clash Overlap:** Nameplates, health bars, and crown icons stack directly on top of one another in dense 20v20 engagements.
  * **Side Roster Panels:** 20+20 roster panels occupy **~35% of screen width**, hiding flank characters (`SOFTFLY`, `FREEZUX`, `PWALANE`, `BEHEMOTH`) on `1280×720` and `844×390`.
  * **Leader Badge Mismatch:** Right panel displays a gold leader icon next to `AROBASS`, while the left panel omits it even though `JUMPLEBOW` wears a gold crown in the arena.
  * **Mobile HUD on `844×390`:** Desktop keyboard shortcut bar (`J Günlük | N İsimler | B Can barları...`, ~16 px tall) is still rendered on mobile; roster collapse tabs (`<` / `>`) are ~12 px wide (well below 44×44 px touch target minimum); long names truncate (`PASCALLADAL...`).
  * **Fragile Mobile Input Hack (`assets/phone-combat-Cq2bC68m.js`):** Dispatches synthetic untrusted `KeyboardEvent`s with a 100 ms `keyup` timer and provides no active/inactive toggle state on mobile HUD buttons.
* **Fix:** Add dark outline/shadow to nameplates and dark scrim plates to event banners; add compact/collapsible roster mode on `<= 1280px`; replace synthetic `KeyboardEvent` mobile controls with explicit `postMessage` commands + active toggle states; hide keyboard shortcut bar on touch devices; enlarge touch targets to `>= 44×44 px`.

#### 8. VFX Overdraw & Additive White-Out (`assets/vfx-qIbwofx7.json` + Unity VFX)
* **Evidence:** Heaviest spells stack **10–14 layers** each (`fallen`: 14, `sancti`/`exalted`/`damnation`: 13, `ga`/`infernal`/`brim`: 11, `golem`: 10). Overlapping AoEs in 20v20 reach 50–80 transparent layers and cause bright white overexposure that hides AoE boundaries on light maps.
* **Fix:** Separate high-contrast **gameplay telegraph rings** (always visible, dark rim on light maps) from **cosmetic particle/glow layers** (capped via a per-frame VFX budget and scaled down on low/mobile tiers).

---

### P2 — Medium (Polish, UX Consistency & Operational Hygiene)

#### 9. Loading Screen UX & 8.17s Silent Gap
* **Evidence:** Measured cold-start waterfall shows an **8.17-second gap** (`1.99s → 10.16s`) between shader warmup and combat start where the scene sits frozen at `0:00`. `weaponsProgress` sends `done` bytes without `total`, so no weapon-download progress is shown; the fallback retry UI (`We`, `k = 45e3`) only appears after **45 seconds**.
* **Fix:** Include `total` bytes in `weaponsProgress` (known from `build.json` / bundle manifest), surface explicit stage labels (*Downloading build → Loading map → Preparing weapons & shaders*), and lower the "Taking longer than expected / Retry" prompt threshold to ~20s. Also add `/favicon.ico` to eliminate 404 noise.

#### 10. CSS Touch Hover Stickiness, `z-index` Collisions & Reduced Motion
* **Evidence (101 CSS files):**
  * **69 of 101 CSS files** use `:hover` without `@media (hover: hover)` (sticky hover states on touchscreens).
  * Only **19 of 101 CSS files** support `prefers-reduced-motion` (continuous `drop-shadow`/`box-shadow` keyframes in `card`, `castle`, `draft-plateau`, `packs`, `reveal` run unchecked).
  * `draft-plateau-C5T-2oSF.css` and `heraldic-select-Cbdcnx7d.css` both hardcode `z-index: 9999`.
* **Fix:** Wrap hover-only styles in `@media (hover: hover)`, add `@media (prefers-reduced-motion: reduce)` guards on continuous glow animations, and centralize `z-index` layers into CSS custom properties.

#### 11. Localization, Unlabeled Score Counter & Asset Cleanup
* **Evidence:**
  * Hardcoded C# IL2CPP literal `"{0} %"` produces French spacing in Turkish (`"8 % CANDA KURTARILDI"` → should be `"%8 CANDA KURTARILDI"`).
  * Overlong Turkish strings: `v3.web.gpuOffShort` (91 chars), `RAPIERSTAB` (336 chars).
  * The small `0` counter beneath the top `20 | 0:13 | 20` scoreboard has no label or icon explaining what it counts.
  * `assets/ui/` contains **55 exact SHA-256 duplicate WebP files (3.35 MB)** (e.g., `fight/arena.7cc4ebf6.webp` and `fight/arenas/average.7cc4ebf6.webp`).
  * Background `60s` intervals (`fresh-page`, `guild-challenge`, `guild-season`, `shell`) should pause when `document.hidden === true`.

#### 12. Client Crash & Performance Telemetry (Observability)
* **Evidence:** No structured error/crash reporting (Sentry/custom endpoint) for `OOM`, `webglcontextlost`, `45s` loading timeouts, or `150ms+` frame spikes.
* **Fix:** Send lightweight sampled beacons (`navigator.sendBeacon`) for fatal Unity errors, OOM aborts, WebGL context loss, and loading timeouts.

---

## Part 3 — Verified Clean Areas (No Action Needed)

* **Client Security (`assets/*.js`, `combat-unity/*.js`):** Zero `postMessage("*")` wildcards (all origin-checked), zero `eval()`/`new Function()` calls, zero exposed source maps or credentials (`rea audit-release-exposure`: `exposed: 0`), and all 3 `innerHTML` occurrences (`killboard`, `shop-cover`, `store`) were verified safe (no untrusted user-input XSS sink).
* **Preload & Realtime Architecture:** `assets/preload-BlE3ACQg.js` (`priority: "low"`, 4-way concurrency, `503 Retry-After` + jitter, `x-pts-blocks` CDN fallback) and WebSocket/SSE usage (`castle`, `fight-chat`) are well-engineered.
* **Replay Architecture:** Using compressed `PTFR` combat replays + client-side WASM (`pts_web`) keeps real-time game server CPU costs low; cost optimization should focus on static egress and API caching.
