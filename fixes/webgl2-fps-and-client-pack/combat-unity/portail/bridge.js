// Page de liaison du Portail d'Avalon en Unity WebGL (6/12, ouverture des coffres), ouverte par la page Packs du client
// web dans une iframe de même origine. Contrat « pts-portal/1 » : AlbionSmallScale/Assets/Scripts/Game/UI/WebPortalRoot.cs.
// Même principe que la page du Castle (unity-bridge/castle-web/bridge.js), en plus court : une séquence à la fois, pas
// de carte ni de mesure de cadence.
//
// - Charge la build Unity (noms des fichiers dans build.json, ou la liste publiée donnée par « ?build= ») et relaie sa
//   progression à la page du jeu : { type: "loading", progress }.
// - Reçoit les ordres de la page du jeu (postMessage : même origine, et seulement de la fenêtre parente) et les passe au
//   C# : unityInstance.SendMessage("PtsPortal", "Receive", json). Ils attendent que le C# ait dit « ready ».
// - Relaie les messages du C# (PtsPortalBridge.jslib appelle window.ptsBridge.fromUnity) : ready, started, done, error.
// - Tient la règle de saut d'un coffre (passer.js, 24/12) : elle garde les clics et les touches de la séquence, n'envoie que
//   les « step » et « skip » permis, et dit à la page quand « Tout passer » sert : { type: "gate", state: on | off | end }.
// - Toute erreur de chargement part comme { type: "error", fatal: true } : la page du jeu garde son ouverture en 2D.
(function () {
  "use strict";
  var BRIDGE = "pts-portal/1";
  var TARGET = "PtsPortal";
  // marque lue par la page du jeu au chargement de l'iframe : c'est bien la page de liaison (pas une page d'erreur)
  window.ptsBridgeHost = BRIDGE;

  // Suspension réelle de requestAnimationFrame (Unity 6000.6 lance un rafUpdateLoop indépendant de Module.pauseMainLoop
  // qui tourne sinon à 144 Hz en iframe cachée) : posé avant le chargement de framework.js.
  var suspended = false;
  var nativeRaf = window.requestAnimationFrame && window.requestAnimationFrame.bind(window);
  var nativeCaf = window.cancelAnimationFrame && window.cancelAnimationFrame.bind(window);
  var rafSeq = 0;
  var pendingRaf = [];
  var activeRaf = Object.create(null);

  // (26/12) Photos des joueurs (« 4 joueurs sur 5 sortent en silhouette ») : Unity ne lit pas le WebP dans un navigateur. Ses
  // demandes de photo passent ici et reçoivent un PNG, décodé par le navigateur. Celles d'un coffre partent dès l'ordre
  // « open », pour être prêtes quand la carte se montre. Une photo refusée rend l'erreur : la carte garde son portrait.
  var nativeFetch = window.fetch.bind(window);
  var PHOTO = /^\/(api\/v1\/portraits\/|assets\/ui\/.*portrait)/;
  var PHOTO_SIDE = 512; // plus grand côté rendu à Unity
  var PHOTO_KEPT = 80;
  var photos = new Map();
  function photoPath(url) {
    try {
      var u = new URL(typeof url === "string" ? url : url.url, location.href);
      return u.origin === location.origin && PHOTO.test(u.pathname) ? u.pathname + u.search : null;
    } catch (err) {
      return null;
    }
  }
  function toPng(blob) {
    return createImageBitmap(blob).then(function (image) {
      var k = Math.min(1, PHOTO_SIDE / Math.max(image.width, image.height));
      var c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(image.width * k));
      c.height = Math.max(1, Math.round(image.height * k));
      c.getContext("2d").drawImage(image, 0, 0, c.width, c.height);
      image.close();
      return new Promise(function (ok, no) {
        c.toBlob(function (png) { png ? ok(png) : no(new Error("photo illisible")); }, "image/png");
      });
    });
  }
  function photo(path) {
    var kept = photos.get(path);
    if (kept) return kept;
    var got = nativeFetch(path, { credentials: "same-origin" }).then(function (res) {
      if (!res.ok) return { status: res.status, body: null };
      return res.blob().then(toPng).then(function (png) { return { status: 200, body: png }; });
    });
    photos.set(path, got);
    // un échec ne reste pas : la prochaine demande réessaie
    got.then(function (r) { if (!r.body) photos.delete(path); }, function () { photos.delete(path); });
    if (photos.size > PHOTO_KEPT) photos.delete(photos.keys().next().value);
    return got;
  }
  window.fetch = function (url, init) {
    var path = !init || !init.method || init.method === "GET" ? photoPath(url) : null;
    if (!path) return nativeFetch(url, init);
    return photo(path).then(function (r) {
      return new Response(r.body, { status: r.status, headers: r.body ? { "Content-Type": "image/png", "Content-Length": String(r.body.size) } : {} });
    });
  };
  function photosAhead(pulls) {
    (pulls || []).forEach(function (pull) {
      var path = pull && pull.portrait ? photoPath(pull.portrait) : null;
      if (path) photo(path).catch(function () {});
    });
  }

  // « Tout passer » : les cartes sautées défilent sans attendre l'écran (blend, plus bas, en montre une image fondue)
  var rushing = false;
  var drawn = false; // Unity a dessiné pendant ce rappel (d'autres n'en font rien : leur tampon est vide, donc noir)
  function scheduleRaf(id, cb) {
    var timer = rushing;
    function tick(ts) {
      delete activeRaf[id];
      if (suspended) {
        pendingRaf.push({ id: id, cb: cb });
        return;
      }
      cb(timer ? realNow() : ts);
      if (rushing && drawn) blend();
      drawn = false;
    }
    activeRaf[id] = { id: id, cb: cb, timer: timer, nativeId: timer ? setTimeout(tick, 0) : nativeRaf(tick) };
  }
  function cancelTick(entry) {
    if (entry.timer) clearTimeout(entry.nativeId);
    else nativeCaf(entry.nativeId);
  }

  // les horloges que lit Unity : les vraies, avancées pendant un saut ou une montée accélérée (passer.js). La durée d'une
  // image (Time.deltaTime) vient de Date.now, mesuré le 24/12 : avancer performance.now seul ne change rien à la séquence
  var realNow = performance.now.bind(performance);
  var realDate = Date.now.bind(Date);
  var ahead = 0;
  var lastFrame = 0;
  performance.now = function () { return realNow() + ahead; };
  Date.now = function () { return realDate() + ahead; };

  if (nativeRaf && nativeCaf) {
    window.requestAnimationFrame = function (cb) {
      if (typeof cb !== "function") return 0;
      var id = ++rafSeq;
      if (suspended) {
        pendingRaf.push({ id: id, cb: cb });
        return id;
      }
      scheduleRaf(id, cb);
      return id;
    };
    window.cancelAnimationFrame = function (id) {
      if (!id) return;
      if (activeRaf[id]) {
        cancelTick(activeRaf[id]);
        delete activeRaf[id];
        return;
      }
      for (var i = pendingRaf.length - 1; i >= 0; i--) {
        if (pendingRaf[i].id === id) pendingRaf.splice(i, 1);
      }
    };
  }

  function suspendRaf() {
    stopRefreshMeasure();
    if (!nativeCaf) return;
    for (var key in activeRaf) {
      var entry = activeRaf[key];
      delete activeRaf[key];
      cancelTick(entry);
      pendingRaf.push({ id: entry.id, cb: entry.cb });
    }
  }

  function flushPendingRaf() {
    lastTick = 0;
    prevSkipped = false;
    fastTicks = 0;
    slowTicks = 0;
    if (nativeRaf && pendingRaf.length) {
      var items = pendingRaf.splice(0, pendingRaf.length);
      for (var i = 0; i < items.length; i++) scheduleRaf(items[i].id, items[i].cb);
    }
    scheduleRefresh(300);
  }

  var parentWin = window.parent !== window ? window.parent : null;
  var canvas = document.getElementById("unity-canvas");
  if (canvas) canvas.addEventListener("webglcontextlost", function () { fail("WebGL context lost"); });
  var instance = null;
  var ready = false;
  var queue = [];
  var shown = -1;
  var began = performance.now();
  // même plafond de résolution que le client web (MAX_PIXEL_RATIO de fight/renderer.ts) + détection GPU initiale
  var CAP = Math.min(window.devicePixelRatio || 1, 1.5);
  function detectGpuScale(cap) {
    try {
      var c = document.createElement("canvas");
      var gl = c.getContext("webgl2") || c.getContext("webgl");
      if (!gl) return cap;
      var ext = gl.getExtension("WEBGL_debug_renderer_info");
      var name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "") : "";
      var lose = gl.getExtension("WEBGL_lose_context");
      if (lose) lose.loseContext();
      if (/\b(rtx|gtx|radeon\s+rx|rx\s*\d{3,4}|arc\s+a\d|apple\s+m[3-9]\s*(max|pro|ultra))\b/i.test(name)) return cap;
      if (/intel.*(uhd|hd graphics|iris)/i.test(name) || (/apple\s+m[12]\b/i.test(name) && (window.devicePixelRatio || 1) >= 1.5)) return Math.min(cap, 0.85);
    } catch (e) {}
    return cap;
  }
  var scale = detectGpuScale(CAP);

  function send(message) {
    message.pts = BRIDGE;
    if (parentWin) parentWin.postMessage(message, location.origin);
    else console.log("[" + BRIDGE + "]", message);
  }

  function fail(message) {
    send({ type: "error", message: String(message), fatal: true });
  }

  function progress(value) {
    var pct = Math.round(value * 100);
    if (pct === shown) return;
    shown = pct;
    send({ type: "loading", progress: value });
  }

  // Cadence plafonnée vers 60/30 images/s sur écrans >60 Hz (60 à 540+ Hz) + garde-fou preMainLoop au repos
  var GFX = "pts-gfx/1";
  var refresh = 1000 / 60;
  var refreshTries = 0;
  var refreshTimer = 0;
  var refreshRaf = 0;
  var refreshMeasuring = false;
  var refreshConfirmed = false;
  var refreshChecks = [3000, 7000, 15000];
  var refreshCheckIdx = 0;
  var refreshCooldownUntil = 0;
  var lastRun = 0;
  var lastTick = 0;
  var prevSkipped = false;
  var fastTicks = 0;
  var slowTicks = 0;
  var capped = /[?&]ptscap=1(&|$)/.test(location.search) || (mobile && !/[?&]ptscap=0(&|$)/.test(location.search));
  var gfxFps = capped ? 60 : 0;
  (function readGfx() {
    var query = new URLSearchParams(location.search);
    if (query.has("gfxfps")) gfxFps = Math.max(0, Number(query.get("gfxfps")) || 0);
    capped = gfxFps > 0;
  })();

  function stopRefreshMeasure() {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = 0;
    }
    if (refreshRaf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(refreshRaf);
      refreshRaf = 0;
    }
    refreshMeasuring = false;
  }

  function scheduleRefresh(delay) {
    if (suspended || document.hidden || refreshMeasuring) return;
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () {
      refreshTimer = 0;
      measureRefresh();
    }, delay);
  }

  function measureRefresh() {
    if (suspended || document.hidden || refreshMeasuring || typeof requestAnimationFrame !== "function") return;
    refreshMeasuring = true;
    var times = [];
    function tick(t) {
      refreshRaf = 0;
      if (suspended || document.hidden) {
        refreshMeasuring = false;
        return;
      }
      times.push(typeof t === "number" ? t : performance.now());
      if (times.length < 41) {
        refreshRaf = requestAnimationFrame(tick);
        return;
      }
      refreshMeasuring = false;
      var valid = [];
      for (var i = 1; i < times.length; i++) {
        var g = times[i] - times[i - 1];
        if (g >= 1.5 && g < 40) valid.push(g);
      }
      if (valid.length < 8) {
        if (++refreshTries <= 6) scheduleRefresh(5000);
        return;
      }
      valid.sort(function (a, b) { return a - b; });
      // 30e centile + moyenne du groupe principal : résiste aux chutes WASM/shaders au démarrage et à la quantification 1 ms
      var p30 = valid[Math.floor(valid.length * 0.3)];
      var sum = 0;
      var count = 0;
      for (var j = 0; j < valid.length; j++) {
        if (valid[j] >= p30 * 0.65 && valid[j] <= p30 * 1.55) {
          sum += valid[j];
          count++;
        }
      }
      var est = count ? sum / count : p30;
      var faster = false;
      if (est >= 1.5 && est < 40) {
        if (est < refresh * 0.96 && count >= 8) {
          refresh = est;
          faster = true;
          fastTicks = 0;
          slowTicks = 0;
          refreshCooldownUntil = 0;
        } else if (est > refresh * 1.04) {
          if ((!instance || est < 20) && valid.length >= 30 && count >= valid.length * 0.85 && valid[0] >= est * 0.75) {
            refresh = est;
            fastTicks = 0;
            slowTicks = 0;
            refreshCooldownUntil = 0;
          }
        } else if (count >= 16) {
          refresh = est;
        }
      }
      refreshConfirmed = refreshConfirmed || (valid.length >= 24 && count >= valid.length * 0.6);
      if (faster) {
        scheduleRefresh(2000);
      } else if ((!refreshConfirmed || refresh >= 12 || refreshCheckIdx < 1) && refreshCheckIdx < refreshChecks.length) {
        scheduleRefresh(refreshChecks[refreshCheckIdx++]);
      }
    }
    refreshRaf = requestAnimationFrame(tick);
  }
  measureRefresh();
  if (document.addEventListener) {
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) stopRefreshMeasure();
      else if (!suspended) scheduleRefresh(300);
    });
  }
  window.addEventListener("resize", function () {
    if (!suspended && !document.hidden) scheduleRefresh(400);
  });

  function divisor() {
    return gfxFps > 0 ? Math.max(1, Math.floor(1000 / (gfxFps * refresh) + 0.15)) : 1;
  }

  function beforeFrame() {
    if (suspended) return false;
    var now = realNow();
    if (rushing) {
      lastTick = 0;
      lastRun = now;
      return frame();
    }
    if (lastTick) {
      var dt = now - lastTick;
      if (dt >= 1.5 && dt < 40) {
        if (dt < refresh * 0.72) {
          slowTicks = 0;
          if (++fastTicks >= 8 && now >= refreshCooldownUntil) {
            fastTicks = 0;
            refreshCooldownUntil = now + 3000;
            scheduleRefresh(0);
          }
        } else if (prevSkipped) {
          if (fastTicks > 0) fastTicks--;
          if (dt > refresh * 1.35) {
            if (++slowTicks >= 12 && now >= refreshCooldownUntil) {
              slowTicks = 0;
              refreshCooldownUntil = now + 3000;
              scheduleRefresh(0);
            }
          } else {
            slowTicks = 0;
          }
        } else if (fastTicks > 0) {
          fastTicks--;
        }
      }
    }
    lastTick = now;
    var n = capped ? divisor() : 1;
    var minGap = (capped && gfxFps > 0) ? Math.max(0, (1000 / gfxFps) - refresh * 0.45) : 0;
    if (minGap > 0 && lastRun && now - lastRun < minGap) {
      prevSkipped = true;
      return false;
    }
    prevSkipped = false;
    lastRun = now;
    return frame();
  }

  /** Une image d'Unity va être calculée : son horloge avance (plus vite pendant un saut), et la règle de saut la compte. */
  function frame() {
    var date = realDate();
    var ms = date - lastFrame;
    lastFrame = date;
    var asked = Math.round(skipper.warp(ms));
    ahead += asked - ms;
    skipper.frame(asked);
    drawn = true;
    return true;
  }

  // Règle de saut d'un coffre (passer.js)
  // (25/12/2026, demande du porteur du projet : « un espèce d'écran bleu, c'est pas du tout naturel ») pendant un saut, plus
  // de voile opaque : la page montre la scène elle-même, chaque image d'Unity fondue dans les précédentes. Lue juste après
  // l'image, dans la même tâche : au-delà, WebGL a vidé son tampon
  var BLEND_MS = 160;
  var veil = document.getElementById("blend");
  var ink = veil && veil.getContext ? veil.getContext("2d", { alpha: false }) : null;
  var blended = 0; // la dernière image fondue (ms) ; 0 : aucune encore pour ce saut
  function blend() {
    if (!ink || !canvas) return;
    var now = realNow();
    if (!blended || veil.width !== canvas.width || veil.height !== canvas.height) {
      veil.width = canvas.width;
      veil.height = canvas.height;
      ink.globalAlpha = 1;
    } else ink.globalAlpha = 1 - Math.exp((blended - now) / BLEND_MS);
    ink.drawImage(canvas, 0, 0);
    if (!blended) veil.className = "is-on";
    blended = now;
  }
  var skipper = window.ptsPortalSkip.create({
    now: realNow,
    order: sendToUnity,
    state: function (state) { send({ type: "gate", state: state }); },
    veil: function (on) {
      rushing = on;
      blended = 0;
      if (!on && veil) veil.className = "";
    },
  });

  // Unity écrit ses lignes avec console.log (_JS_Log_Dump) : celle des instants de la séquence y passe
  var write = console.log;
  console.log = function (text) {
    write.apply(console, arguments);
    if (typeof text === "string") skipper.line(text);
  };

  // les gestes de la séquence ne vont pas à la scène : c'est la règle qui décide de ce qu'ils passent
  var KEYS = { Space: 1, Enter: 1, NumpadEnter: 1, Escape: 1 };
  function gesture(event) {
    var key = event.type.indexOf("key") === 0;
    if (key && !KEYS[event.code]) return;
    var kept = skipper.active();
    if (event.type === "keydown" && !event.repeat) kept = event.code === "Escape" ? skipper.skip() : skipper.press();
    else if (event.type === "mousedown" && event.button === 0) kept = skipper.press();
    if (!kept) return;
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
  }
  ["mousedown", "mouseup", "click", "keydown", "keypress", "keyup"].forEach(function (type) {
    window.addEventListener(type, gesture, true);
  });

  window.ptsPortalPerf = function () {
    return { fpsCap: gfxFps, scale: scale, cap: CAP, refreshMs: Math.round(refresh * 100) / 100, divisor: capped ? divisor() : 1, suspended: suspended };
  };

  // repos (« idle ») : la boucle d'Unity et les rAF sont suspendus (0 Hz) tant que le portail est caché ;
  // tout autre ordre les relance avant d'arriver au C#
  function loop(run) {
    var mod = instance && instance.Module;
    var canPause = !!(mod && typeof mod.pauseMainLoop === "function" && typeof mod.resumeMainLoop === "function");
    if (run && suspended) {
      suspended = false;
      lastRun = 0;
      flushPendingRaf();
      if (canPause) mod.resumeMainLoop();
    } else if (!run && !suspended) {
      suspended = true;
      lastRun = 0;
      if (canPause) mod.pauseMainLoop();
      suspendRaf();
    }
  }

  // (7/12) une mise au repos différée est annulée par tout ordre qui la suit (« idle » puis « wake » + « warm » à la suite :
  // sans cela, la boucle s'arrêtait 250 ms plus tard, en plein coffre à blanc)
  var pauseTimer = 0;
  function toUnity(message) {
    if (message.pulls) photosAhead(message.pulls);
    if (message.type === "skip" && skipper.skip()) return;
    if (message.type === "step" && skipper.press()) return;
    if (message.type === "open") skipper.open(message.pulls);
    else if (message.type === "close" || message.type === "warm" || message.type === "starter") skipper.close();
    sendToUnity(message);
  }

  function sendToUnity(message) {
    try {
      clearTimeout(pauseTimer);
      pauseTimer = 0;
      if (message.type !== "idle") loop(true);
      if (message.type === "open" || message.type === "starter") scheduleRefresh(300);
      instance.SendMessage(TARGET, "Receive", JSON.stringify(message));
    } catch (err) {
      send({ type: "error", message: "SendMessage : " + err, fatal: false });
    } finally {
      if (message.type === "idle") pauseTimer = setTimeout(function () { pauseTimer = 0; loop(false); }, 250);
    }
  }

  function flush() {
    while (ready && instance && queue.length) toUnity(queue.shift());
  }

  /** Octets reçus par cette page (fichiers de la build compris) et durée du chargement, pour les mesures. */
  function load() {
    var transferred = 0;
    var entries = performance.getEntriesByType ? performance.getEntriesByType("resource") : [];
    for (var i = 0; i < entries.length; i++) transferred += entries[i].transferSize || 0;
    var mod = instance && instance.Module;
    var heap = null;
    if (mod) {
      var pools = [mod.wasmMemory, mod.HEAPU8 && mod.HEAPU8.buffer, mod.HEAPU32 && mod.HEAPU32.buffer];
      var groups = [mod.asm, mod.wasmExports];
      for (var g = 0; g < groups.length; g++) if (groups[g]) for (var key in groups[g]) pools.push(groups[g][key]);
      for (var p = 0; p < pools.length && heap === null; p++) {
        if (typeof WebAssembly !== "undefined" && pools[p] instanceof WebAssembly.Memory) heap = pools[p].buffer.byteLength;
        else if (pools[p] instanceof ArrayBuffer) heap = pools[p].byteLength;
      }
    }
    return {
      ms: Math.round(performance.now() - began),
      transferred: transferred,
      wasmHeap: heap,
      heapBytes: heap,
      canSuspend: !!(mod && typeof mod.pauseMainLoop === "function"),
      suspended: suspended,
    };
  }
  window.ptsPortalLoad = load;

  // Paquet commun partagé inter-builds (Vague 4A : pts-common) et décors pré-cuits (Vague 8 : pts-portail pour decor-*)
  var COMMON_CACHE = "pts-common";
  var DECOR_CACHE = "pts-portail";
  var bundleAll = {};
  var commonUrl = null;
  var decorUrls = {};

  function bundleUrl(name) {
    var path = name.charAt(0) === "/" ? name : name.indexOf("assets/") === 0 ? "/" + name : name;
    return new URL(path, location.href).href;
  }

  function cacheNameFor(url) {
    if (commonUrl && url === commonUrl) return COMMON_CACHE;
    if (url && decorUrls[url]) return DECOR_CACHE;
    return null;
  }

  function isCachedBundle(url) {
    return cacheNameFor(url) !== null;
  }

  function trimCache(cache, keepUrls) {
    return cache.keys().then(function (reqs) {
      return Promise.all(reqs.map(function (r) { return keepUrls[r.url] ? Promise.resolve() : cache.delete(r); }));
    });
  }

  function keepBundles(mod) {
    if (!mod || mod._ptsKeepBundles) return;
    var original = mod.cachedFetch;
    if (typeof original !== "function" || typeof mod.readBodyWithProgress !== "function" || !window.caches) return;
    mod._ptsKeepBundles = true;
    mod.cachedFetch = function (url, init) {
      var href = typeof url === "string" ? url : url && url.url;
      var targetCache = cacheNameFor(href);
      if (!targetCache || (init && init.method && init.method !== "GET")) return original.apply(this, arguments);
      var onProgress = (init && init.onProgress) || function () {};
      var streaming = !!(init && init.enableStreamingDownload);
      var opened = caches.open(targetCache);
      var maj = typeof window.ptsMajMatch === "function" ? window.ptsMajMatch(href) : Promise.resolve(undefined);
      return maj
        .then(function (pre) { return pre || opened.then(function (cache) { return cache.match(href); }); })
        .catch(function () { return undefined; })
        .then(function (hit) {
          if (hit) return mod.readBodyWithProgress(hit, onProgress, streaming);
          return fetch(href, { credentials: "same-origin", signal: init && init.signal }).then(function (res) {
            return mod.readBodyWithProgress(res, onProgress, streaming).then(function (read) {
              if (read.status === 200 && read.parsedBody) {
                var body = read.parsedBody;
                var copy = new Response(body, {
                  headers: { "Content-Type": "application/octet-stream", "Content-Length": String(body.length), "X-Pts-Stored": String(Date.now()) },
                });
                var keep = targetCache === COMMON_CACHE ? {} : decorUrls;
                if (targetCache === COMMON_CACHE && commonUrl) keep[commonUrl] = true;
                opened
                  .then(function (cache) { return cache.put(href, copy).then(function () { return trimCache(cache, keep); }); })
                  .catch(function (err) { console.warn("portail : paquet non gardé en cache (" + targetCache + ", " + err + ")"); });
              }
              return read;
            });
          });
        });
    };
  }

  // appelé par PtsPortalBridge.jslib / PtsBundles.jslib (C# -> page)
  window.ptsBridge = {
    bundles: bundleAll,
    keepBundles: keepBundles,
    fromUnity: function (type, json) {
      var payload;
      try {
        payload = json ? JSON.parse(json) : {};
      } catch (err) {
        payload = { message: String(json) };
      }
      payload.type = type;
      if (type === "ready") {
        ready = true;
        progress(1);
        payload.load = load();
        scheduleRefresh(1500);
      } else if (type === "started") {
        if (canvas) canvas.style.opacity = "";
        skipper.started();
      } else if (type === "done") {
        skipper.close();
        // Unity vide sa scène aussitôt : cet aplat vert, puis blanc à la perte du contexte, se voyait avant l'échoppe
        if (canvas) canvas.style.opacity = "0";
      } else if (type === "cue") {
        // appelé pendant une image d'Unity : la règle répond après elle ; un son de carte sautée ne se joue pas
        var quiet = skipper.running();
        setTimeout(skipper.cue, 0, String(payload.name));
        if (quiet) return;
      }
      send(payload);
      // appelé depuis le code d'Unity (pendant une image) : les ordres en attente partent après
      if (queue.length) setTimeout(flush, 0);
    },
  };

  // (18/12, essai dans Chrome) après un clic sur un bouton de la page (« Tout passer », ouverture du coffre), le focus est
  // dans la page et non dans cette iframe : Unity, hors focus, perdait le clic suivant dans la scène (une recrue à
  // inspecter, « Continuer » : il fallait cliquer deux fois). Les ordres qui mènent à la scène lui rendent le focus.
  var FOCUS_ON = { open: 1, skip: 1, step: 1, starter: 1, starterPack: 1 };
  function focusGame() {
    try {
      window.focus();
      var canvas = document.querySelector("canvas");
      if (canvas) {
        if (!canvas.hasAttribute("tabindex")) canvas.tabIndex = -1;
        canvas.focus({ preventScroll: true });
      }
    } catch (err) {
      // le focus n'est qu'un confort : jamais une erreur
    }
  }

  window.addEventListener("message", function (event) {
    if (event.origin !== location.origin || !parentWin || event.source !== parentWin) return;
    var message = event.data;
    if (message && typeof message === "object" && message.pts === GFX) {
      if (typeof message.fps === "number") {
        gfxFps = Math.max(0, message.fps);
        capped = gfxFps > 0;
        lastRun = 0;
        prevSkipped = false;
      }
      return;
    }
    if (!message || typeof message !== "object" || message.pts !== BRIDGE) return;
    if (FOCUS_ON[message.type]) focusGame();
    // un seul « open » en attente : le dernier demandé
    if (message.type === "open") queue = queue.filter(function (m) { return m.type !== "open"; });
    queue.push(message);
    flush();
  });

  // (22/12, premier lancement sur téléphone) La scène ne lit que la souris (choix CLAP / BRAWL, un clic = un joueur, sa carte
  // en grand : PortalSummon.Brumes*.cs) : un appui du doigt n'y faisait rien et le joueur restait bloqué au choix. Le doigt
  // devient ici la souris : elle vient sous lui, puis appuie un court instant après (la scène doit d'abord savoir qu'elle
  // est au-dessus d'un bouton, sinon le même appui comptait aussi pour le décor derrière), suit et relâche. Un seul doigt
  // à la fois ; la souris d'un ordinateur ne passe pas par là.
  var PRESS_MS = 70;
  var finger = null;
  var pressAt = 0;
  function mouse(type, touch, buttons) {
    canvas.dispatchEvent(new MouseEvent(type, {
      bubbles: true, cancelable: true, view: window, button: 0, buttons: buttons,
      clientX: touch.clientX, clientY: touch.clientY, screenX: touch.screenX, screenY: touch.screenY,
    }));
  }
  function asMouse(event) {
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === "touchstart" && finger !== null) return;
    for (var i = 0; i < event.changedTouches.length; i++) {
      var touch = event.changedTouches[i];
      if (event.type === "touchstart") {
        finger = touch.identifier;
        pressAt = performance.now() + PRESS_MS;
        mouse("mousemove", touch, 0);
        setTimeout(mouse, PRESS_MS, "mousedown", touch, 1);
        return;
      }
      if (touch.identifier !== finger) continue;
      if (event.type === "touchmove") {
        if (performance.now() > pressAt) mouse("mousemove", touch, 1);
        return;
      }
      finger = null;
      // un appui bref : relâché une image au moins après l'appui
      setTimeout(mouse, Math.max(0, pressAt + 40 - performance.now()), "mouseup", touch, 0);
      return;
    }
  }
  ["touchstart", "touchmove", "touchend", "touchcancel"].forEach(function (type) {
    window.addEventListener(type, asMouse, { capture: true, passive: false });
  });

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      script.src = src;
      script.onload = resolve;
      script.onerror = function () { reject(new Error("script introuvable : " + src)); };
      document.body.appendChild(script);
    });
  }

  // fichiers de la build : à côté de la page (Build/<nom>, posé par unity-bridge/install.py), ou publiés sur le volume
  // (« assets/unity/… », web/tools/unity-publish.mjs --scene portail)
  function at(name) {
    if (name.charAt(0) === "/") return name;
    return name.indexOf("assets/") === 0 ? "/" + name : "Build/" + name;
  }

  // « ?build=/assets/unity-portail-<empreinte>.json » : la liste de la build publiée, que la page du jeu désigne quand
  // pts-site annonce le portail ; toute autre valeur est ignorée. Sans elle : build.json, à côté.
  var listed = /[?&]build=([^&]+)/.exec(location.search);
  var list = "build.json";
  if (listed) {
    try {
      var wanted = decodeURIComponent(listed[1]);
      if (/^\/assets\/unity-portail-[A-Za-z0-9_-]+\.json$/.test(wanted)) list = wanted;
    } catch (e) {
      // adresse illisible : build.json
    }
  }


  // (6/12) fichiers de la build déjà téléchargés par la mise à jour (../maj.js, Cache Storage « pts-maj ») : Unity les lit
  // là, sans réseau ; sans maj.js ou sans copie en cache, les adresses restent celles du réseau
  // (26/12/2026) iPhone : le tas réservé en une fois (../maj.js, reserveHeap) ; il finissait à 765 Mo en 14 pas, et la page gardait
  // les copies précédentes (2,3 Go au lieu de 1)
  var PORTAL_HEAP = 1024;
  function majUrls(config, codeBytes) {
    if (window.ptsMobileData && window.ptsMobileData(config, codeBytes, PORTAL_HEAP)) return Promise.resolve();
    if (typeof window.ptsMajUrl !== "function") return Promise.resolve();
    return Promise.all([
      window.ptsMajUrl(config.dataUrl),
      window.ptsMajUrl(config.codeUrl, "application/wasm"),
      window.ptsMajUrl(config.frameworkUrl, "text/javascript"),
    ]).then(function (u) {
      config.dataUrl = u[0];
      config.codeUrl = u[1];
      config.frameworkUrl = u[2];
    });
  }

  fetch(list, { credentials: "same-origin", cache: "no-cache" })
    .then(function (res) {
      if (!res.ok) throw new Error(list + " : HTTP " + res.status);
      return res.json();
    })
    .then(function (build) {
      if (build.bundles && typeof build.bundles === "object") {
        Object.keys(build.bundles).forEach(function (id) {
          if (typeof build.bundles[id] !== "string") return;
          var u = bundleUrl(build.bundles[id]);
          bundleAll[id] = u;
          if (id === "common") commonUrl = u;
          else if (id.indexOf("decor-") === 0) decorUrls[u] = true;
        });
        window.ptsBridge.bundles = bundleAll;
      }
      return loadScript(at(build.loader)).then(function () {
        if (typeof window.createUnityInstance !== "function") throw new Error("chargeur d'Unity illisible : " + build.loader);
        var config = {
          dataUrl: at(build.data),
          frameworkUrl: at(build.framework),
          codeUrl: at(build.code),
          streamingAssetsUrl: "StreamingAssets",
          companyName: build.companyName || "PACK TA SMALL",
          productName: build.productName || "WebPortal",
          productVersion: build.productVersion || "0",
          devicePixelRatio: scale,
          preMainLoop: beforeFrame,
          // fichiers servis depuis pts-maj / pts-common / pts-portail : sautent UnityCache (zéro duplication) ; sinon cache d'Unity
          cacheControl: function (url) {
            if (typeof window.ptsMajHas === "function" && window.ptsMajHas(url)) return "no-store";
            if (isCachedBundle(url)) return "no-store";
            if (/\/assets\/unity\/[^/?#]+\.[0-9a-f]{8}\.[a-z0-9]{1,5}$/.test(url)) return "immutable";
            return url === at(build.data) ? "must-revalidate" : "no-store";
          },
          showBanner: function (msg, type) {
            if (type === "error") fail(msg);
            else console.warn("[Unity " + type + "] " + msg);
          },
        };
        progress(0);
        return majUrls(config, build.fileBytes && build.fileBytes.code).then(function () {
          return window.createUnityInstance(canvas, config, function (value) {
          // la fin du chargement n'est annoncée qu'avec « ready » (scène prête) : 99 % au plus d'ici là
          progress(Math.min(value, 0.99));
        });
        });
      });
    })
    .then(function (made) {
      instance = made;
      keepBundles(made.Module);
      window.unityInstance = made;
      flush();
    })
    .catch(fail);
})();
