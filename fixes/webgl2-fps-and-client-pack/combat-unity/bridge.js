// Page de liaison du lecteur de combat Unity, servie par pts-site sous /combat-unity/ et ouverte par le client web dans
// une iframe de même origine (web/src/screens/combat-unity.ts). Contrat « pts-combat/1 » : web/README.md.
//
// - Charge la build Unity (noms des fichiers dans build.json, écrit par unity-bridge/install.py) et relaie sa
//   progression à la page du jeu : { type: "loading", progress }.
// - Reçoit les ordres de la page du jeu (postMessage : même origine, et seulement de la fenêtre parente) et les passe au
//   C# : unityInstance.SendMessage("PtsCombatBridge", "Receive", json). Ils attendent que le C# ait dit « ready ».
// - Relaie les messages du C# (PtsCombatBridge.jslib appelle window.ptsBridge.fromUnity) : ready, started, score, ended,
//   error.
// - Toute erreur de chargement part comme { type: "error", fatal: true } : la page du jeu propose de relancer le même combat.
(function () {
  "use strict";
  var BRIDGE = "pts-combat/1";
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

  function scheduleRaf(id, cb) {
    activeRaf[id] = {
      id: id,
      cb: cb,
      nativeId: nativeRaf(function (ts) {
        delete activeRaf[id];
        if (suspended) {
          pendingRaf.push({ id: id, cb: cb });
          return;
        }
        cb(ts);
      }),
    };
  }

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
        nativeCaf(activeRaf[id].nativeId);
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
      nativeCaf(entry.nativeId);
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
  var memoryRetry = new URLSearchParams(location.search).has("ptsmemretry");

  // Unity soumet tous les sons du combat dans la même image (644 clips sur Désert).
  // Sur Opera les décodages simultanés peuvent bloquer le compositeur de toute la page.
  // Uniquement dans cette iframe : laisser les décodeurs terminer avant de lancer les suivants.
  // Le lecteur reçoit les AudioBuffer originaux et garde ses volumes, sa spatialisation et ses effets.
  // (23/12) audioStats : combien de sons demandés, décodés, en échec, et où on en était au départ du combat (« started ») :
  // window.ptsBridge.audioStats dans la console.
  var audioStats = { asked: 0, done: 0, failed: 0, atStarted: null };
  var audioContexts = [];
  (function queueAudio() {
    var Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio || !Audio.prototype.decodeAudioData) return;
    var decode = Audio.prototype.decodeAudioData;
    var waiting = [], active = 0;
    // (23/12, retour de Norta : « c'est pas encore ça ») Chaque bruitage est décodé à SA fréquence, pas à celle de la carte son.
    // Unity multiplie la vitesse de lecture par (fréquence du son décodé / fréquence du fichier) alors que le navigateur a déjà
    // converti : à 48 kHz tout sortait 1,09 fois trop vite, à 96 kHz 2,18 fois (plus d'une octave trop haut, deux fois trop
    // court). Un décodeur hors ligne à la fréquence du fichier rend un tampon non converti : vitesse juste partout, et la
    // mémoire des sons ne dépend plus de la carte son. Fréquence illisible, refusée ou décodage en échec : décodage d'avant.
    var Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    var offlines = {};
    // Fast MP4 box-walker for 'mp4a' sample rate (skips 'mdat' audio payload in O(1))
    function rateOf(bytes) {
      var b = new Uint8Array(bytes), len = b.length;
      if (len < 32) return 0;
      function scanRange(start, end) {
        var lim = Math.min(end, len) - 30;
        for (var i = start; i < lim; i++) {
          if (b[i] === 109 && b[i + 1] === 112 && b[i + 2] === 52 && b[i + 3] === 97) {
            var rate = (b[i + 28] << 8) | b[i + 29];
            if (rate >= 8000 && rate <= 96000) return rate;
          }
        }
        return 0;
      }
      // Walk top-level MP4 boxes to locate 'moov' without scanning 'mdat'
      var off = 0;
      while (off + 8 <= len) {
        var sz = ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
        if (sz === 0) sz = len - off;
        else if (sz === 1 && off + 16 <= len) sz = ((b[off + 12] << 24) | (b[off + 13] << 16) | (b[off + 14] << 8) | b[off + 15]) >>> 0;
        if (sz < 8 || off + sz > len) break;
        // 'moov' = 109, 111, 111, 118
        if (b[off + 4] === 109 && b[off + 5] === 111 && b[off + 6] === 111 && b[off + 7] === 118) {
          return scanRange(off + 8, off + sz);
        }
        off += sz;
      }
      return scanRange(0, Math.min(len, 16384));
    }
    function decoder(context, bytes) {
      try {
        var rate = Offline ? rateOf(bytes) : 0;
        if (!rate || rate === context.sampleRate) return context;
        return offlines[rate] || (offlines[rate] = new Offline(1, 1, rate));
      } catch (error) { return context; }
    }
    function decodeAt(context, bytes) {
      var own = decoder(context, bytes);
      if (own === context) return decode.call(context, bytes);
      // une copie : le décodage vide le tampon qu'on lui donne, le secours a besoin des octets
      return decode.call(own, bytes.slice(0)).catch(function () { return decode.call(context, bytes); });
    }
    function run() {
      while (active < (memoryRetry ? 2 : 6) && waiting.length) {
        var job = waiting.shift();
        active++;
        try {
          decodeAt(job.context, job.bytes).then(job.resolve, job.reject).then(finish);
        } catch (error) {
          job.reject(error);
          finish();
        }
      }
    }
    function finish() {
      active--;
      run();
    }
    function done() { audioStats.done++; }
    function lost() { audioStats.failed++; }
    Audio.prototype.decodeAudioData = function (bytes, success, failure) {
      var context = this;
      // celui d'Unity (il ne le donne pas) : holdAudio et freeAudio le suspendent et le relancent
      if (audioContexts.indexOf(context) < 0 && typeof context.suspend === "function") {
        audioContexts.push(context);
        if (context.addEventListener) context.addEventListener("statechange", freeAudio);
      }
      audioStats.asked++;
      var result = new Promise(function (resolve, reject) {
        waiting.push({ context: context, bytes: bytes, resolve: resolve, reject: reject });
        run();
      });
      result.then(done, lost);
      if (success || failure) result.then(success || undefined, failure || undefined);
      return result;
    };
  })();

  // ---- Son et onglet caché (23/12/2026) ----
  // Onglet caché, le navigateur arrête les images d'Unity mais pas ses boucles de son (auras, zones), qui tournaient sans
  // fin ; pareil au repos. Le contexte audio est suspendu avec elles et relancé au retour. En pause, rien de plus : les sons
  // y sont déjà figés par le lecteur (AudioListener.pause), le contexte peut tourner. « audioHeld » : suspendu ici, exprès ;
  // un contexte coupé par le système (appel, casque débranché) repart au retour ou au premier geste du joueur.
  var audioHeld = false;
  function audioWanted() { return !document.hidden && !resting; }
  function holdAudio() {
    audioHeld = true;
    audioContexts.forEach(function (c) {
      if (c.state === "running") c.suspend().catch(function () {});
    });
  }
  function freeAudio() {
    if (!audioWanted()) { if (audioHeld) holdAudio(); return; }
    audioHeld = false;
    audioContexts.forEach(function (c) {
      if (c.state !== "running" && c.state !== "closed") c.resume().catch(function () {});
    });
  }
  function onVisibility() { if (document.hidden) holdAudio(); else freeAudio(); }
  document.addEventListener("visibilitychange", onVisibility);
  // le joueur clique dans la page du jeu autant que dans cette iframe (même origine) : ses gestes comptent aussi
  (function audioGestures() {
    var docs = [document];
    try { if (parentWin && parentWin.document) docs.push(parentWin.document); } catch (e) { /* autre origine */ }
    function each(verb) {
      docs.forEach(function (d) {
        ["pointerdown", "touchend", "keydown"].forEach(function (t) { d[verb](t, freeAudio, { capture: true, passive: true }); });
      });
    }
    each("addEventListener");
    window.addEventListener("pagehide", function () { each("removeEventListener"); });
    window.addEventListener("pageshow", function (e) { if (e.persisted) each("addEventListener"); });
  })();

  // ---- Décor des cartes de combat (19/12/2026, chargement des combats : build-logs/chargement_19dec/RAPPORT.md) ----
  // Avant : le lecteur ne demandait le décor de la carte (17 à 53 Mo en brotli) qu'au « play », donc après le
  // téléchargement et le démarrage de sa build, et rien ne le gardait sûrement d'une visite à l'autre (le cache HTTP de
  // Chromium ne garde un gros fichier que s'il a la place : mesuré, maison_marais retéléchargé à chaque visite sur un
  // disque presque plein).
  // Maintenant :
  // - la page du jeu annonce la carte dès qu'elle reçoit le combat ({ type: "decor", map }, web/src/screens/combat-unity.ts) ;
  //   cette page télécharge alors ses fichiers (liste « ?decor= »), un par un dans l'ordre où le lecteur les lit, dès
  //   que la build est téléchargée (pas avant : les deux se partageraient le débit et le lecteur démarrerait plus tard) ;
  // - le lecteur (PtsFetchToFile.jslib appelle fetch) reçoit la réponse en cours telle quelle, sans attendre qu'elle soit
  //   écrite sur le disque ; une copie va dans le Cache Storage « pts-decor », où il la relira au prochain combat sur
  //   cette carte, même après rechargement ;
  // - mêmes octets dans tous les cas (fichiers à empreinte, servis par le même service) : le décor monté est identique.
  // Sur téléphone, lire chaque fichier à la demande du moteur, sans copie en mémoire.
  var mobile = new URLSearchParams(location.search).has("ptsmobile") ||
    /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var navKeys = Object.create(null);
  var recover = new URLSearchParams(location.search).has("recover");
  var decorGate = null;
  var openDecorGate = function () {};
  var decorPrefetch = function () {};
  // avance à chaque morceau reçu du réseau (décor ou paquet d'armes), voir watchWeapon
  var netSeq = 0;
  (function decorCache() {
    var DECOR = "pts-decor";
    var net = window.fetch && window.fetch.bind(window);
    if (!net || !window.TransformStream || (!mobile && !window.caches)) return;
    var FILE = /^\/assets\/decor\/[^/]+\/[^/]+\.[0-9a-f]{8}\.(?:glb|bndl|json)$/;
    function decorItems(e) { return e && e.bundle && e.bundle.url ? [e.bundle] : (e && e.files) || []; }
    var listUrl = new URLSearchParams(location.search).get("decor");
    var listing = null;
    // build téléchargée (ou lecteur prêt, ou en échec) : le décor peut partir
    decorGate = new Promise(function (resolve) { openDecorGate = resolve; });
    // fichiers préchargés : adresse -> { start() : la réponse (lance le téléchargement s'il attendait son tour), done }
    var planned = {};
    function cacheOpen() { return mobile ? Promise.resolve(null) : caches.open(DECOR).catch(function () { return null; }); }

    // (19/12, « une barre de progression honnête ») avancement du décor de la carte annoncée, en octets décodés : ce qui
    // est arrivé du réseau, ou la taille entière d'un fichier déjà gardé ; envoyé à la page du jeu ({ type: "decorProgress" })
    var shown = { map: "", done: 0, total: 0, sizes: {}, seen: {}, at: 0 };
    function tell(force) {
      var now = Date.now();
      if (!force && now - shown.at < 250) return;
      shown.at = now;
      send({ type: "decorProgress", map: shown.map, done: Math.min(shown.done, shown.total), total: shown.total });
    }
    function gotAll(href) {
      if (!(href in shown.sizes) || shown.seen[href]) return;
      shown.seen[href] = true;
      shown.done += shown.sizes[href];
      tell(true);
    }
    /** Le corps d'une réponse, compté au passage (la première lecture d'un fichier de la carte seulement). */
    function counted(href, body) {
      if (!(href in shown.sizes) || shown.seen[href] || !body) return body;
      shown.seen[href] = true;
      return body.pipeThrough(new TransformStream({
        transform: function (chunk, ctrl) { shown.done += chunk.byteLength; netSeq++; tell(false); ctrl.enqueue(chunk); },
        flush: function () { tell(true); },
      }));
    }

    var canGzip = typeof CompressionStream === "function";
    var canGunzip = typeof DecompressionStream === "function";
    /** Stocke un décor compressé en gzip dans pts-decor (X-Pts-Gzip: 1), repli brut si indisponible. */
    function packDecor(body, srcHeaders) {
      var headers = { "Content-Type": (srcHeaders && srcHeaders.get("content-type")) || "application/octet-stream" };
      return new Response(body, { headers: headers });
    }
    /** Décompresse à la volée une entrée X-Pts-Gzip: 1, ou rend telle quelle une ancienne entrée brute. */
    function unpackDecor(hit) {
      if (!hit) return null;
      if (hit.headers.get("X-Pts-Gzip") !== "1") return hit;
      if (!canGunzip || !hit.body) return null;
      var headers = new Headers(hit.headers);
      headers.delete("X-Pts-Gzip");
      headers.delete("Content-Length");
      return new Response(hit.body.pipeThrough(new DecompressionStream("gzip")), { status: hit.status, statusText: hit.statusText, headers: headers });
    }

    /** Une seule lecture par fichier, depuis le cache ou le réseau. La réponse attend son premier consommateur ; la copie gardée est compressée (packDecor). */
    function plan(href, after) {
      var begun = null;
      var kick;
      var turn = new Promise(function (resolve) { kick = resolve; });
      function start() {
        kick();
        return begun;
      }
      begun = turn.then(function () {
        return cacheOpen().then(function (cache) {
          return (cache ? cache.match(href) : Promise.resolve(undefined)).then(function (hit) {
            if (hit && hit.ok && !recover && (hit.headers.get("X-Pts-Gzip") !== "1" || canGunzip)) {
              gotAll(href);
              return { res: unpackDecor(hit), cached: true, stored: Promise.resolve() };
            }
            return net(href, { credentials: "same-origin" }).then(function (res) {
              if (!res.ok) return null;
              // la copie gardée se lit au rythme du réseau : c'est elle qui compte l'avancement avant compression
              var copy = res.clone();
              var stored = cache
                ? cache.put(href, packDecor(counted(href, copy.body), copy.headers)).catch(function () {})
                : Promise.resolve();
              return { res: res, stored: stored };
            });
          });
        });
      }).catch(function () { return null; });
      // son tour : après le précédent, une fois la build téléchargée ; le lecteur peut le demander plus tôt (start)
      after.then(kick, kick);
      // le lecteur a fini de lire la réponse (voir window.fetch plus bas)
      var markRead;
      var read = new Promise(function (resolve) { markRead = resolve; });
      var item = { start: start, taken: false, markRead: markRead };
      // le suivant part quand celui-ci est arrivé : lu par le lecteur ou gardé dans le cache, le premier des deux (au plus
      // tard 60 s après son début, disque très lent et lecteur qui ne le demande pas)
      item.done = begun.then(function (got) {
        if (!got || got.cached) return;
        return Promise.race([got.stored, read, new Promise(function (r) { setTimeout(r, 60000); })]);
      });
      planned[href] = item;
      // pas demandé dans les 3 minutes (combat abandonné) : la réponse en mémoire est rendue
      setTimeout(function () {
        if (planned[href] !== item || item.taken) return;
        delete planned[href];
        begun.then(function (got) { if (got && got.res.body) got.res.body.cancel().catch(function () {}); });
      }, 180000);
      return item;
    }

    decorPrefetch = function (map) {
      if (!listUrl || typeof map !== "string" || !map) return;
      listing = listing || net(listUrl, { credentials: "same-origin" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .catch(function () { return null; });
      listing.then(function (list) {
        var entry = list && list.maps && list.maps[map];
        if (!entry) return;
        var abs = function (f) { return new URL("/" + f.url, location.href).href; };
        var items = decorItems(entry);
        shown = { map: map, done: 0, total: 0, sizes: {}, seen: {}, at: 0 };
        items.forEach(function (f) { shown.sizes[abs(f)] = Number(f.bytes) || 0; shown.total += Number(f.bytes) || 0; });
        tell(true);
        if (mobile) return;
        // ancienne publication (fichiers qu'aucune carte de la liste ne cite plus) : effacée du cache
        var cited = {};
        Object.keys(list.maps).forEach(function (k) {
          var m = list.maps[k];
          if (m && m.bundle && m.bundle.url) cited[abs(m.bundle)] = true;
          ((m && m.files) || []).concat((m && m.extra) || []).forEach(function (f) { cited[abs(f)] = true; });
        });
        cacheOpen().then(function (cache) {
          if (cache) cache.keys().then(function (keys) { keys.forEach(function (k) { if (!cited[k.url]) cache.delete(k); }); });
        });
        var after = decorGate;
        items.forEach(function (f) {
          var href = abs(f);
          if (planned[href]) return;
          after = plan(href, after).done;
        });
      });
    };

    window.fetch = function (input, init) {
      var url = typeof input === "string" ? input : input && (input.url || input.href);
      var at;
      try { at = new URL(url, location.href); } catch (e) { return net(input, init); }
      if (at.origin !== location.origin || ((init && init.method) || (input && input.method) || "GET") !== "GET") return net(input, init);
      var key = navKeys[at.pathname];
      if (key && window.caches) {
        // Unity demande le chemin fixe, le téléchargement initial et la lecture partagent la clé de cette version.
        var cached = !recover && window.ptsMajMatch ? window.ptsMajMatch(key) : Promise.resolve();
        return cached.then(function (hit) {
          if (hit && hit.ok) return hit;
          return net(key, Object.assign({}, init, { cache: recover ? "reload" : "default" })).then(function (res) {
            if (res.status === 200) {
              var copy = res.clone();
              caches.open("pts-maj").then(function (c) { return c.put(key, copy); }).catch(function () {});
            }
            return res;
          });
        });
      }
      if (!FILE.test(at.pathname)) return net(input, init);
      var href = at.href;
      var item = planned[href];
      var mine = item && !item.taken ? (item.taken = true, item.start()) : Promise.resolve(null);
      return mine.then(function (got) {
        if (got && got.cached) return got.res;
        if (got) {
          // la réponse du réseau, telle quelle ; sa fin de lecture libère le fichier suivant
          var body = got.res.body.pipeThrough(new TransformStream({ flush: function () { item.markRead(); } }));
          return new Response(body, { status: got.res.status, statusText: got.res.statusText, headers: got.res.headers });
        }
        // déjà gardé, ou pas préchargé : le cache, sinon le réseau (et une copie gardée)
        return cacheOpen().then(function (cache) {
          return (cache ? cache.match(href) : Promise.resolve(undefined)).then(function (hit) {
            var out = recover ? null : unpackDecor(hit);
            if (out) return void gotAll(href) || out;
            return net(input, init).then(function (res) {
              if (res.ok && cache) {
                var copy = res.clone();
                cache.put(href, packDecor(copy.body, copy.headers)).catch(function () {});
              }
              return res.ok && href in shown.sizes && !shown.seen[href]
                ? new Response(counted(href, res.body), { status: res.status, statusText: res.statusText, headers: res.headers })
                : res;
            });
          });
        });
      }).catch(function () { return net(input, init); });
    };
  })();

  var instance = null;
  var ready = false;
  var queue = [];
  var shown = -1;

  function send(message) {
    message.pts = BRIDGE;
    if (parentWin) parentWin.postMessage(message, location.origin);
    else console.log("[" + BRIDGE + "]", message);
  }

  // ---- Cadence et résolution (29/11/2026) ----
  // Même réglage que la page de la place (unity-bridge/hub-web/bridge.js, qui en donne les mesures ; web/README.md,
  // « Place Unity sur un Mac et sur un téléphone ») :
  // - cadence plafonnée vers 60 images/s sur un écran plus rapide : une image d'Unity sautée sur deux à 120 Hz
  //   (Module.preMainLoop : un « false » saute le tour de la boucle) ;
  // - résolution réglée en continu : Module.devicePixelRatio, qu'Unity relit à chaque image, baissée quand les images
  //   arrivent en retard, remontée quand elles ont de la marge, entre 0,75 et le plafond de l'écran.
  //   Mesure seulement pendant un combat, après sa mise en scène et hors repos.
  // Sur téléphone, viser deux pixels et demi par point (24/12/2026 ; 2 avant, sur un écran qui en a trois) pour des
  // personnages et des textes nets, dans la limite de 1,9 million de pixels (tampons HDR et MSAA).
  function pixelCap() {
    var max = 1.5;
    if (mobile && innerWidth && innerHeight)
      max = Math.max(max, Math.min(2.5, Math.sqrt(1900000 / (innerWidth * innerHeight))));
    return Math.min(window.devicePixelRatio || 1, max);
  }
  var CAP = pixelCap();
  // au téléphone, à un pixel par point les personnages sortaient en blocs : 1,5 au moins, 1 avec les réglages Bas et Moyen
  var gfxMin = Number(new URLSearchParams(location.search).get("gfxmin")) || 0;
  function pixelFloor() {
    return Math.min(CAP, mobile ? gfxMin || 1.0 : 0.75);
  }
  var FLOOR = pixelFloor();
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
  var scale = CAP;
  // intervalle entre deux images de l'écran, mesuré au démarrage puis reconfirmé après stabilisation (60 à 540+ Hz)
  var refresh = 1000 / 60;
  var refreshTries = 0;
  var refreshTimer = 0;
  var refreshRaf = 0;
  var refreshMeasuring = false;
  var refreshConfirmed = false;
  var refreshChecks = [3000, 7000, 15000];
  var refreshCheckIdx = 0;
  var refreshCooldownUntil = 0;
  var lastTick = 0;
  var prevSkipped = false;
  var fastTicks = 0;
  var slowTicks = 0;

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
          windowStart = 0;
        } else if (est > refresh * 1.04) {
          if ((!instance || est < 20) && valid.length >= 30 && count >= valid.length * 0.85 && valid[0] >= est * 0.75) {
            refresh = est;
            fastTicks = 0;
            slowTicks = 0;
            refreshCooldownUntil = 0;
            windowStart = 0;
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
  /** Tours de l'écran par image d'Unity : 1 à 60 Hz, 2 à 120/144 Hz, 3 à 165/180 Hz, 4 à 240 Hz, 6 à 360 Hz. */
  function divisor() {
    return gfxFps > 0 ? Math.max(1, Math.floor(1000 / (gfxFps * refresh) + 0.15)) : 1;
  }

  var lastRun = 0;
  // au repos jusqu'au premier combat (« play ») : la scène vide d'avant ne dit rien de la carte graphique
  var resting = true;
  // Uncapped on desktop by default unless explicitly requested via gfxfps>0 or ptscap=1; mobile remains capped
  var capped = /[?&]ptscap=1(&|$)/.test(location.search) || (mobile && !/[?&]ptscap=0(&|$)/.test(location.search));

  // ---- Réglages graphiques du joueur (29/11/2026 ; menu Graphismes, web/src/social/social-gfx.ts) ----
  // « gfxres » : « auto » (résolution réglée par observe) ou une part fixe du plafond, de 0,3 à 1 ; « gfxfps » : 30, 60,
  // ou 0 pour suivre l'écran ; « gfxstats=1 » : images par seconde envoyées à la page chaque seconde ({ type: "fps" }).
  // La page les change en direct : { pts: "pts-gfx/1", type: "gfx", res, fps, stats }.
  var GFX = "pts-gfx/1";
  var gfxRes = "auto";
  var gfxFps = capped ? 60 : 0;
  var gfxStats = false;
  // (25/12/2026) Ultra sur téléphone : « gfxcible=30 », la résolution ne baisse que si la scène passe sous 30 images par seconde
  // (la cadence, elle, reste libre jusqu'à son plafond), et « gfxmin » en est le plancher. La page les change aussi en direct.
  var gfxGoal = Math.max(0, Number(new URLSearchParams(location.search).get("gfxcible")) || 0);
  (function readGfx() {
    var query = new URLSearchParams(location.search);
    if (query.has("gfxres")) gfxRes = query.get("gfxres") === "auto" ? "auto" : String(Number(query.get("gfxres")) || 1);
    if (query.has("gfxfps")) gfxFps = Math.max(0, Number(query.get("gfxfps")) || 0);
    capped = gfxFps > 0;
    gfxStats = query.get("gfxstats") === "1";
    if (gfxRes === "auto") scale = detectGpuScale(CAP);
    else scale = Math.round(CAP * Math.min(1, Math.max(0.3, Number(gfxRes))) * 100) / 100;
  })();
  var countSince = 0;
  var countFrames = 0;
  var countWorst = 0;
  /** Images lancées par seconde (« gfxstats ») : comptées par beforeFrame, envoyées une fois par seconde hors repos. */
  function countFrame(now, gap) {
    if (!gfxStats || resting) {
      countSince = 0;
      return;
    }
    if (!countSince) {
      countSince = now;
      countFrames = 0;
      countWorst = 0;
      return;
    }
    countFrames++;
    if (gap > countWorst) countWorst = gap;
    if (now - countSince < 1000) return;
    send({ type: "fps", fps: Math.round((countFrames * 10000) / (now - countSince)) / 10, worstMs: Math.round(countWorst), scale: scale });
    countSince = now;
    countFrames = 0;
    countWorst = 0;
  }
  /** Réglages changés par le joueur pendant que la scène tourne. */
  function applyGfx(message) {
    if (typeof message.fps === "number") {
      gfxFps = Math.max(0, message.fps);
      capped = gfxFps > 0;
      lastRun = 0;
      prevSkipped = false;
      windowStart = 0;
    }
    if (typeof message.goal === "number" && typeof message.min === "number") {
      gfxGoal = Math.max(0, message.goal);
      gfxMin = Math.max(0, message.min);
      FLOOR = pixelFloor();
      windowStart = 0;
      if (gfxRes === "auto" && scale < FLOOR) setScale(FLOOR);
    }
    if (typeof message.stats === "boolean") {
      gfxStats = message.stats;
      countSince = 0;
    }
    if (message.res === "auto") {
      gfxRes = "auto";
      windowStart = 0;
    } else if (typeof message.res === "number" && message.res > 0) {
      gfxRes = String(message.res);
      setScale(CAP * Math.min(1, Math.max(0.3, message.res)));
    }
  }
  // fenêtre de mesure (1,5 s et 20 images au moins) : intervalles entre deux images d'Unity
  var windowStart = 0;
  var gaps = [];
  // fenêtres calmes d'affilée (pour remonter)
  var calm = 0;
  // pas de mesure avant cet instant : changement de résolution (Unity refait ses tampons), mise en scène d'un combat
  var settleUntil = 0;
  // résolution qui vient d'échouer : on ne la retente qu'après un délai, doublé à chaque nouvel échec
  var ceiling = CAP;
  var ceilingUntil = 0;
  var ceilingHold = 30000;
  // baisse à l'essai : la résolution d'avant et les intervalles de la fenêtre qui l'a décidée, jugée à la suivante
  var trialFrom = 0;
  var trialMedian = 0;
  var trialP90 = 0;
  // résolution sous laquelle une baisse n'a rien fait gagner (processeur à la limite) : pas de nouvel essai en
  // dessous avant un délai, doublé à chaque échec (1 min, puis 2, 4, 8 et 10 au plus)
  var useless = 0;
  var uselessUntil = 0;
  var uselessHold = 60000;

  /** Plus de mesure pendant `ms` (la fenêtre en cours est jetée) ; une baisse à l'essai ne sera pas jugée sur l'autre scène. */
  function settle(ms) {
    settleUntil = performance.now() + ms;
    windowStart = 0;
    trialFrom = 0;
  }

  // Sur téléphone le combat est masqué par l'écran d'arrivée jusqu'à « started ».
  // Différer les grandes surfaces HDR/MSAA pour ne pas les cumuler avec le décodage
  // de la carte. Garder la résolution choisie par le joueur prête pour la première vue.
  var preparingMap = false;
  function renderScale() {
    return preparingMap ? Math.min(scale, memoryRetry ? 0.5 : 0.75) : scale;
  }
  function setScale(value) {
    scale = Math.round(value * 100) / 100;
    var mod = instance && instance.Module;
    if (mod) mod.devicePixelRatio = renderScale();
    // une seconde sans mesure : Unity refait ses tampons
    settleUntil = performance.now() + 1000;
    windowStart = 0;
  }

  if (mobile) {
    // (23/12) Rotation. Unity relit la taille du canevas à chaque image et refait toutes ses surfaces dès qu'elle change.
    // Une rotation passe par une douzaine de tailles : 120 surfaces refaites et 378 Mo de mémoire vidéo au lieu de 118
    // (web/README.md), de quoi faire tuer la page par iOS. Le canevas garde donc une taille en pixels, posée ici une seule
    // fois, quand celle de la fenêtre n'a pas bougé depuis SETTLE ms. Onglet caché : au retour (iOS essaie les deux sens
    // d'écran pour ses vignettes pendant que la page est cachée).
    var SETTLE = 300;
    var fitTimer = 0;
    var fitted = "";
    var fit = function () {
      fitTimer = 0;
      if (document.hidden) return;
      var w = window.innerWidth, h = window.innerHeight;
      if (!w || !h || fitted === w + "x" + h) return;
      fitted = w + "x" + h;
      canvas.style.width = w + "px";
      canvas.style.height = h + "px";
      canvas.style.opacity = "";
      var next = pixelCap();
      if (Math.abs(next - CAP) < .02) return;
      CAP = next;
      FLOOR = pixelFloor();
      ceiling = CAP;
      if (gfxRes !== "auto") setScale(CAP * Math.min(1, Math.max(.3, Number(gfxRes))));
      else if (scale > CAP) setScale(CAP);
    };
    var refit = function () {
      clearTimeout(fitTimer);
      // l'image d'avant n'a plus la forme de l'écran : cachée le temps de la rotation, pas pour une barre d'adresse
      var turned = (canvas.clientWidth < canvas.clientHeight) !== (window.innerWidth < window.innerHeight);
      canvas.style.opacity = turned && !document.hidden ? "0" : "";
      fitTimer = setTimeout(fit, SETTLE);
    };
    canvas.style.transition = "opacity .15s";
    fit();
    window.addEventListener("resize", refit);
    window.addEventListener("orientationchange", refit);
    document.addEventListener("visibilitychange", refit);
  }

  // Le pincement déplace la caméra 3D. Ne jamais agrandir le bitmap de la page.
  // Seul le canevas de combat intercepte ce geste, et seulement à deux doigts.
  function enablePinch() {
    var previous = 0;
    function span(event) {
      var t = event.touches;
      return t.length === 2 ? Math.hypot(t[1].clientX - t[0].clientX, t[1].clientY - t[0].clientY) : 0;
    }
    function track(event) {
      var current = span(event);
      if (current && ready) {
        if (event.cancelable) event.preventDefault();
        if (event.type === "touchmove" && previous > 8 && current > 8)
          instance.SendMessage("PtsCombatBridge", "Pinch", current / previous);
      }
      previous = current;
    }
    canvas.style.touchAction = "none";
    ["touchstart", "touchmove", "touchend", "touchcancel"].forEach(function (name) {
      canvas.addEventListener(name, track, { passive: false, capture: true });
    });
  }

  function byValue(a, b) {
    return a - b;
  }

  /**
   * Une image d'Unity vient d'être lancée, `gap` ms après la précédente, pour une cible de `target` ms. Jugée sur la
   * médiane et le 9e décile des intervalles d'une fenêtre, comme pour la place. Une baisse de résolution reste à
   * l'essai : gardée seulement si la fenêtre suivante est nettement plus rapide (médiane 8 % plus courte, 9e décile 15 %,
   * ou plus de retard) ; sinon c'est le processeur qui limite et moins de pixels n'y changent rien, la résolution
   * d'avant revient (mesuré sur le Castle et le combat : web/README.md, « Lecteur de combat et Castle Unity sur un Mac »).
   */
  function observe(gap, target) {
    var now = performance.now();
    // résolution fixée par le joueur : rien à régler
    if (gfxRes !== "auto") return;
    if (!ready || resting || document.hidden || now < settleUntil || gap > 250) {
      windowStart = 0;
      return;
    }
    if (!windowStart) {
      windowStart = now;
      gaps.length = 0;
      return;
    }
    gaps.push(gap);
    if (now - windowStart < 1500 || gaps.length < 20) return;
    windowStart = 0;
    gaps.sort(byValue);
    var median = gaps[gaps.length >> 1];
    var p90 = gaps[Math.floor(gaps.length * 0.9)];
    var late = median > target * 1.12 || p90 > target * 1.4;
    if (trialFrom) {
      var from = trialFrom;
      trialFrom = 0;
      if (late && median > trialMedian * 0.92 && p90 > trialP90 * 0.85) {
        useless = from;
        uselessUntil = now + uselessHold;
        uselessHold = Math.min(uselessHold * 2, 600000);
        calm = 0;
        setScale(from);
        return;
      }
    }
    if (late) {
      calm = 0;
      if (scale > FLOOR + 0.001 && !(now < uselessUntil && scale <= useless + 0.001)) {
        if (now < ceilingUntil + 5000 && scale >= ceiling - 0.001) ceilingHold = Math.min(ceilingHold * 2, 600000);
        ceiling = scale;
        ceilingUntil = now + ceilingHold;
        trialFrom = scale;
        trialMedian = median;
        trialP90 = p90;
        setScale(Math.max(FLOOR, scale * 0.85));
      }
      return;
    }
    // de la marge sur toute la fenêtre, quatre fois de suite (6 s) : on remonte d'un cran
    if (median <= target * 1.04 && p90 <= target * 1.2) {
      if (++calm >= 4 && scale < CAP - 0.001) {
        calm = 0;
        var top = now < ceilingUntil ? ceiling * 0.95 : CAP;
        var next = Math.min(CAP, scale * 1.1, top);
        if (next > scale + 0.02) setScale(next);
      }
    } else calm = 0;
  }

  // ---- Côté de chaque camp en haut du combat (24/12/2026) ----
  // Le score est dessiné par Unity (CombatHud.Score.cs) et passe d'un bord à l'autre avec la caméra. La page pose les deux
  // pseudos sous les rubans (web/src/screens/fight-names.tsx). Une build récente dit où ils sont (score.ribbon) : on la croit
  // et l'image n'est plus jamais lue. Les autres ne le disent pas : la place se lit ici, dans l'image, bleu roi (mon camp, le
  // camp 0 pour un spectateur) et or (l'autre). Une lecture seule ne change rien (ribbonVote) : un effet peut passer devant.
  // { type: "ribbon", left, top, unit } : left = le bleu est à gauche ; top = haut des rubans et unit = une unité du score
  // (rubans hauts de 18), en pixels CSS de cette page. { type: "ribbon", lost: true } : score caché (touche K, journal du
  // téléphone couché). Lecture sans attente (tampon + fence), deux fois par seconde, jamais au repos : tout le haut de
  // l'image pour trouver les rubans, puis une seule ligne de pixels.
  var RIBBON_EVERY = 500, RIBBON_AGAIN = 200;
  var ribbon = { on: false, broken: false, told: false, vote: { known: null, last: null, count: 0 }, at: 0, spot: null, size: "", misses: 0, buffer: null, sync: null, job: null, sent: 0, last: "" };
  function band(data, i) {
    var r = data[i], g = data[i + 1], b = data[i + 2];
    if (r < 48 && g > 30 && g < 76 && b > 76 && b < 118) return 1;
    return r > 190 && g > 118 && g < 196 && b < 95 && r - g > 40 ? 2 : 0;
  }
  /** Les deux rubans dans une image RGBA (première ligne en bas, comme WebGL) ; null si on ne les voit pas tous les deux. */
  function findRibbon(data, w, h) {
    var half = w >> 1, best = [0, 0], rows = [[], []];
    for (var y = 0; y < h; y++) {
      var n = [0, 0, 0, 0];
      for (var x = 0; x < w; x++) {
        var c = band(data, ((h - 1 - y) * w + x) * 4);
        if (c) n[(x < half ? 0 : 2) + c - 1]++;
      }
      rows[0].push(Math.min(n[0], n[3]));
      rows[1].push(Math.min(n[1], n[2]));
      best = [Math.max(best[0], rows[0][y]), Math.max(best[1], rows[1][y])];
    }
    var side = best[0] >= best[1] ? 0 : 1, from = -1, to = -1, gap = 0;
    for (var i = 0; i < h && gap <= 2 + (to - from) * 0.4; i++) {
      if (rows[side][i] >= best[side] * 0.5) {
        if (from < 0) from = i;
        to = i;
        gap = 0;
      } else if (from >= 0) gap++;
    }
    var unit = (to - from + 1) / 18;
    // un ruban dépasse du blason d'environ 60 unités : une tache des mêmes couleurs dans le décor n'a pas ces proportions
    if (from < 0 || unit * 18 < 8 || best[side] < unit * 40 || best[side] > unit * 75) return null;
    return { left: side === 0, top: from, unit: unit };
  }
  /** Côté du bleu sur une ligne lue de part et d'autre du milieu, là où ni le blason ni les chiffres ne passent. */
  function ribbonSide(data, w) {
    var edge = Math.max(2, Math.round((w / 2) * 0.17)), start = [0, 0, 0], end = [0, 0, 0];
    for (var x = 0; x < edge; x++) {
      start[band(data, x * 4)]++;
      end[band(data, (w - 1 - x) * 4)]++;
    }
    if (Math.min(start[1], end[2]) > edge * 0.7) return 1;
    return Math.min(start[2], end[1]) > edge * 0.7 ? -1 : 0;
  }
  /**
   * Vrai si cette lecture peut être suivie : deux lectures de suite d'accord (côté et place) pour croire des rubans qu'on
   * vient de trouver, trois pour changer un camp de côté, aucune quand le côté connu est relu à sa place (sure).
   */
  function ribbonVote(vote, seen, sure) {
    var last = vote.last, same = last && seen && last.left === seen.left && Math.abs(last.top - seen.top) <= 3 && Math.abs(last.unit / seen.unit - 1) < 0.06;
    var known = seen && seen.left === vote.known;
    vote.count = same ? vote.count + 1 : 1;
    vote.last = seen;
    if (!seen || (!(sure && known) && vote.count < (known || vote.known === null ? 2 : 3))) return false;
    vote.known = seen.left;
    vote.last = null;
    return true;
  }
  /**
   * Côté et place dits par la visionneuse, en parts de la hauteur de l'image ; null : score caché. Elle arrondit au dix-millième
   * (unité 0,0018 ou 0,0019 pour 0,00185) : un écart de cet ordre garde la place d'avant, les plaques ne changent pas de taille.
   */
  function toldRibbon(said) {
    ribbon.told = true;
    ribbon.on = false;
    var was = ribbon.said;
    if (said && was && was.left === said.left && Math.abs(was.unit - said.unit) < 0.00015 && Math.abs(was.top - said.top) < 0.0015) said = was;
    ribbon.said = said;
    sendRibbon(performance.now(), said ? ribbonPlace(said, innerHeight) : { lost: true });
  }
  function ribbonPlace(at, k) {
    return { left: !!at.left, top: Math.round(at.top * k * 10) / 10, unit: Math.round(at.unit * k * 1000) / 1000 };
  }
  function sendRibbon(now, message) {
    // téléphone qui tourne : l'image garde l'ancienne forme jusqu'à « fit », sa place ne vaut rien pour la page déjà tournée
    if (Math.abs(canvas.clientHeight - innerHeight) > 1) return void (ribbon.last = "");
    var text = JSON.stringify(message);
    // répété toutes les deux secondes : la page peut n'écouter qu'après le début du combat
    if (text === ribbon.last && now - ribbon.sent < 2000) return;
    ribbon.last = text;
    ribbon.sent = now;
    send(Object.assign({ type: "ribbon" }, message));
  }
  function readRibbon(now) {
    var job = ribbon.job, need = job.w * job.h * 4;
    if (!ribbon.readBuf || ribbon.readBuf.length !== need) ribbon.readBuf = new Uint8Array(need);
    var data = ribbon.readBuf;
    job.gl.getBufferSubData(job.gl.PIXEL_PACK_BUFFER, 0, data);
    if (!ribbon.on || job.size !== canvas.width + "x" + canvas.height) return;
    if (job.full) {
      var seen = findRibbon(data, job.w, job.h);
      if (!seen && ++ribbon.misses > 3) sendRibbon(now, { lost: true });
      if (!ribbonVote(ribbon.vote, seen, false)) return;
      ribbon.spot = seen;
    } else {
      var side = ribbonSide(data, job.w);
      if (!side) {
        // une lecture sans réponse : les rubans changent de côté (fondu) ; plusieurs : ils ne sont plus là
        if (++ribbon.misses > 2) ribbon.spot = null;
        return void ribbonVote(ribbon.vote, null, true);
      }
      if (!ribbonVote(ribbon.vote, { left: side > 0, top: ribbon.spot.top, unit: ribbon.spot.unit }, true)) return;
      ribbon.spot.left = side > 0;
    }
    ribbon.misses = 0;
    // résolution dynamique (téléphone) : les rubans se recherchent à chaque nouvelle taille du canevas et leur unité varie de
    // 5 % d'une lecture à l'autre ; sur un écran qui n'a pas bougé, les plaques gardent leur place
    var place = ribbonPlace(ribbon.spot, innerHeight / canvas.height), was = ribbon.place;
    place.screen = innerWidth + "x" + innerHeight;
    if (was && was.screen === place.screen && Math.abs(was.unit - place.unit) < 0.08 * was.unit && Math.abs(was.top - place.top) < 2) {
      place.top = was.top;
      place.unit = was.unit;
    }
    ribbon.place = place;
    sendRibbon(now, { left: place.left, top: place.top, unit: place.unit });
  }
  /** Juste après une image d'Unity (son contenu est encore dans le canevas) : rend la lecture demandée, ou en demande une. */
  function watchRibbon() {
    var now = performance.now();
    if (!ribbon.on || resting || (!ribbon.job && now - ribbon.at < (ribbon.vote.last ? RIBBON_AGAIN : RIBBON_EVERY))) return;
    try {
      var gl = canvas.getContext("webgl2");
      if (!gl || gl.isContextLost()) return;
      var job = ribbon.job;
      if (job && gl.getSyncParameter(ribbon.sync, gl.SYNC_STATUS) !== gl.SIGNALED && now - ribbon.at < 5000) return;
      var pack = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING), frame = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
      if (!ribbon.buffer) ribbon.buffer = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, ribbon.buffer);
      if (job) {
        readRibbon(now);
        ribbon.job = null;
        gl.deleteSync(ribbon.sync);
      } else {
        ribbon.at = now;
        var w = canvas.width, h = canvas.height, size = w + "x" + h, spot = ribbon.spot, x, y, rw, rh;
        if (size !== ribbon.size) spot = ribbon.spot = null;
        ribbon.size = size;
        if (spot) {
          rw = 2 * Math.round(77 * spot.unit);
          rh = 1;
          y = h - 1 - Math.round(spot.top + 4.5 * spot.unit);
        } else {
          // les rubans sont au milieu du bord haut ; le score est agrandi sur téléphone (jusqu'à deux fois)
          var most = Math.sqrt((w / 1920) * (h / 1080)) * 4;
          rw = 2 * Math.min(w >> 1, Math.ceil(95 * most));
          rh = Math.min(h, Math.ceil(46 * most));
          y = h - rh;
        }
        x = (w - rw) >> 1;
        gl.bufferData(gl.PIXEL_PACK_BUFFER, rw * rh * 4, gl.STREAM_READ);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        gl.readPixels(x, y, rw, rh, gl.RGBA, gl.UNSIGNED_BYTE, 0);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, frame);
        ribbon.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        ribbon.job = { gl: gl, w: rw, h: rh, full: !spot, size: size };
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
    } catch (e) {
      // jamais au prix du combat : sans cette lecture la page garde les pseudos à leur place habituelle
      ribbon.on = false;
      ribbon.broken = true;
    }
  }

  /** Avant chaque tour de la boucle d'Unity : faux pour sauter ce tour (cadence plafonnée vers 60 images/s). */
  // (24/12/2026) Téléphone : la page demande la dernière image du combat ({ type: "still" }) avant de fermer ce lecteur, dont la
  // mémoire manque à l'écran de fin. Prise juste après un dessin (le tampon est vide ensuite), une fois éteint le HUD du
  // lecteur, qui s'efface en 0,3 s à la fin du combat (Labo3DRoot.cs, OverFade).
  var stillAt = 0;
  function afterFrame() {
    if (!stillAt || performance.now() < stillAt) return;
    stillAt = 0;
    // dernière image : le moteur s'arrête là, et rend ses données avant que l'image de fin ne prenne à son tour de la mémoire
    suspended = true;
    if (window.ptsDropData) window.ptsDropData();
    canvas.toBlob(function (image) { send({ type: "still", image: image }); }, "image/jpeg", 0.9);
  }

  function beforeFrame() {
    if (suspended) return false;
    var now = performance.now();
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
    // Exact target interval pacing (fixes 60 FPS cap allowing 100 FPS on 100 Hz displays)
    var minGap = (capped && gfxFps > 0) ? Math.max(0, (1000 / gfxFps) - refresh * 0.45) : 0;
    if (minGap > 0 && lastRun && now - lastRun < minGap) {
      prevSkipped = true;
      return false;
    }
    prevSkipped = false;
    if (lastRun) {
      observe(now - lastRun, gfxGoal ? Math.max(n * refresh, 1000 / gfxGoal) : n * refresh);
      countFrame(now, now - lastRun);
    }
    lastRun = now;
    if (ribbon.on) Promise.resolve().then(watchRibbon);
    return true;
  }

  // mise au point et outils de mesure : l'état de la cadence et de la résolution
  window.ptsCombatPerf = function () {
    return { res: gfxRes, fpsCap: gfxFps, scale: scale, cap: CAP, floor: FLOOR, refreshMs: Math.round(refresh * 100) / 100, divisor: capped ? divisor() : 1, resting: resting, trial: trialFrom || null, useless: performance.now() < uselessUntil ? useless : null };
  };
  window.ptsCombatLoad = function () {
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
      wasmHeap: heap,
      heapBytes: heap,
      heapMb: heap !== null ? Math.round(heap / 1048576) : null,
      canSuspend: !!(mod && typeof mod.pauseMainLoop === "function" && typeof mod.resumeMainLoop === "function"),
      suspended: suspended,
    };
  };

  // ---- Molette (22/12/2026, build n° 6) ----
  // Unity s'étalonne sur le plus petit des derniers mouvements de molette reçus : un cran vaut 1, quelle que soit sa taille. Le
  // journal du combat en attend 120 (CombatHud.Journal.cs, Wheel) : un cran le déplaçait de 0,7 unité au lieu de 3 lignes
  // (81). Juste avant chaque vrai mouvement, on envoie donc un étalon de 1 et son inverse (somme nulle : rien ne
  // bouge ; envoyé une seule fois, il est oublié au bout de quelques crans) ; ainsi un cran arrive à 120 dans tous les navigateurs. La caméra comprend les deux échelles à partir de 10
  // (Labo3DRoot.WheelNotches) : les petits pas d'un pavé tactile s'additionnent jusqu'à un dixième de cran.
  var wheelWaiting = 0;
  window.addEventListener("wheel", function (event) { // sur la fenêtre : avant l'écouteur d'Unity
    if (event.target !== canvas || !event.isTrusted) return;
    // un cran : 100 pixels, 3 lignes (Firefox) ou 1 page
    var step = event.deltaY * (event.deltaMode === 0 ? 1.2 : event.deltaMode === 1 ? 40 : 120);
    if (wheelWaiting * step < 0) wheelWaiting = 0; // changement de sens
    wheelWaiting += step;
    if (Math.abs(wheelWaiting) < 12) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    [1, -1].forEach(function (y) {
      canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: y, clientX: event.clientX, clientY: event.clientY, bubbles: true, cancelable: true }));
    });
    Object.defineProperty(event, "deltaY", { value: wheelWaiting });
    Object.defineProperty(event, "deltaMode", { value: 0 });
    wheelWaiting = 0;
  }, { capture: true, passive: false });

  canvas.addEventListener("webglcontextlost", function () { fail("WebGL context lost"); });
  function engineError(reason) {
    if (/out of memory|memory access out of bounds|WebAssembly.RuntimeError|Aborted\(|abort\(|\bOOM\b/i.test(String(reason))) fail(reason);
  }
  // (23/12) Le chargeur d'Unity annonce une panne par une alerte en anglais, et « abort("OOM") » (iOS refuse d'agrandir la
  // mémoire) n'était pas reconnu : le combat restait sur « Préparation du combat… ». La page du jeu propose de reprendre.
  window.alert = function (message) {
    console.error(message);
    engineError(message);
  };
  window.addEventListener("error", function (event) { engineError(event.error || event.message); });
  window.addEventListener("unhandledrejection", function (event) { engineError(event.reason); });

  var failed = false;
  function fail(message) {
    if (failed) return;
    failed = true;
    // Ne pas dessiner une nouvelle image sur un contexte perdu pendant que le parent remplace le lecteur.
    try {
      suspended = true;
      suspendRaf();
      if (instance && instance.Module && instance.Module.pauseMainLoop) instance.Module.pauseMainLoop();
    } catch (e) { /* moteur arrêté */ }
    openDecorGate();
    send({ type: "error", message: String(message), fatal: true });
  }

  function progress(value) {
    // le chargeur d'Unity compte le téléchargement jusqu'à 90 %, le reste est le démarrage : le décor peut partir
    if (value >= 0.9) openDecorGate();
    var pct = Math.round(value * 100);
    if (pct === shown) return;
    shown = pct;
    send({ type: "loading", progress: value });
  }

  // repos (« idle ») : après l'ordre passé au C# (son en pause, caméra éteinte), la boucle d'Unity est suspendue
  // (Module.pauseMainLoop d'Emscripten) : plus aucune image ni calcul tant que l'iframe est cachée. Le « play » suivant
  // la relance avant d'arriver au C#. Sans ces fonctions (autre version d'Unity), le repos du C# seul : 4 images/s.
  var sleeping = 0;
  // (22/12) « busy » du C# : il prépare les effets d'une compo pendant la draft (prewarmTeam). La boucle suspendue, cet ordre
  // restait sans effet jusqu'au combat : elle tourne le temps du travail (BUSY_MAX au plus), sans rien dessiner
  var busy = false;
  var busyTimer = 0;
  var BUSY_MAX = 60000;
  function setBusy(on) {
    clearTimeout(busyTimer);
    busyTimer = 0;
    busy = on;
    if (on) busyTimer = setTimeout(function () { setBusy(false); }, BUSY_MAX);
    else if (resting) loop(false);
  }
  function loop(run) {
    var mod = instance && instance.Module;
    clearTimeout(sleeping);
    sleeping = 0;
    // au repos (cadence réduite par le C#, boucle suspendue) les images lentes ne disent rien de la carte graphique
    if (resting !== !run) {
      resting = !run;
      lastRun = 0;
      lastTick = 0;
      prevSkipped = false;
      fastTicks = 0;
      slowTicks = 0;
      windowStart = 0;
      if (run && !suspended) scheduleRefresh(300);
    }
    var canPause = !!(mod && typeof mod.pauseMainLoop === "function" && typeof mod.resumeMainLoop === "function");
    if (run) {
      // relancée seulement si elle a été suspendue ici (une relance de trop doublerait la boucle)
      if (suspended) {
        suspended = false;
        flushPendingRaf();
        if (canPause) mod.resumeMainLoop();
      }
      freeAudio();
    } else if (!suspended && !busy) {
      // quelques images laissées au C# pour appliquer le repos
      sleeping = setTimeout(function () {
        sleeping = 0;
        suspended = true;
        if (canPause) mod.pauseMainLoop();
        suspendRaf();
        holdAudio();
      }, 250);
    }
  }

  var playBufSeq = 0;

  function inflatePtfrIfDeflated(bytes) {
    if (bytes.byteLength < 12 || bytes[0] !== 0x50 || bytes[1] !== 0x54 || bytes[2] !== 0x46 || bytes[3] !== 0x52) {
      return Promise.resolve(bytes);
    }
    if ((bytes[5] & 0x01) === 0) return Promise.resolve(bytes);
    if (typeof DecompressionStream === "undefined") {
      return Promise.reject(new Error("DecompressionStream indisponible pour PTFR"));
    }
    var expected = (bytes[8] | (bytes[9] << 8) | (bytes[10] << 16) | (bytes[11] << 24)) >>> 0;
    if (expected > 64 * 1024 * 1024) return Promise.reject(new Error("flux PTFR trop grand"));
    var stream = new DecompressionStream("deflate-raw");
    var writer = stream.writable.getWriter();
    var writeDone = writer.write(bytes.subarray(12)).then(function () { return writer.close(); });
    var reader = stream.readable.getReader();
    var chunks = [];
    var total = 0;
    function pump() {
      return reader.read().then(function (step) {
        if (step.done) return;
        total += step.value.byteLength;
        if (total > expected) return reader.cancel().then(function () { throw new Error("taille PTFR dépassée"); });
        chunks.push(step.value);
        return pump();
      });
    }
    return pump().then(function () { return writeDone; }).then(function () {
      if (total !== expected) throw new Error("taille décompressée PTFR incohérente");
      var out = new Uint8Array(12 + total);
      out.set(bytes.subarray(0, 12), 0);
      out[5] = bytes[5] & ~0x01;
      var off = 12;
      for (var i = 0; i < chunks.length; i++) {
        out.set(chunks[i], off);
        off += chunks[i].byteLength;
      }
      return out;
    });
  }

  function dispatchPlayBuffer(message, bytes) {
    var isPtfr = bytes.byteLength >= 12 && bytes[0] === 0x50 && bytes[1] === 0x54 && bytes[2] === 0x46 && bytes[3] === 0x52;
    var format = isPtfr ? "ptfr" : "json";
    var meta = { id: message.id, you: message.you, sound: message.sound, len: bytes.byteLength, format: format };
    var mod = instance && instance.Module;
    var setPtr = mod && (typeof mod._PtsCombatSetReplayPtr === "function" ? mod._PtsCombatSetReplayPtr : typeof mod.PtsCombatSetReplayPtr === "function" ? mod.PtsCombatSetReplayPtr : null);
    var recvBuf = mod && (typeof mod._ReceivePlayBuffer === "function" ? mod._ReceivePlayBuffer : typeof mod.ReceivePlayBuffer === "function" ? mod.ReceivePlayBuffer : null);
    if (mod && typeof mod._malloc === "function" && mod.HEAPU8) {
      var ptr = mod._malloc(bytes.byteLength);
      if (ptr) {
        mod.HEAPU8.set(bytes, ptr);
        try {
          if (setPtr) {
            setPtr(ptr, bytes.byteLength);
            mod.__ptsReplayOwned = true;
            instance.SendMessage("PtsCombatBridge", "ReceivePlayBuffer", JSON.stringify(meta));
          } else if (recvBuf) {
            recvBuf(ptr, bytes.byteLength);
          } else {
            mod.__ptsReplayPtr = ptr;
            mod.__ptsReplayLen = bytes.byteLength;
            mod.__ptsReplayOwned = true;
            meta.ptr = ptr;
            instance.SendMessage("PtsCombatBridge", "ReceivePlayBuffer", JSON.stringify(meta));
          }
          return;
        } catch (heapErr) {
          mod.__ptsReplayPtr = 0;
          mod.__ptsReplayLen = 0;
          mod.__ptsReplayOwned = false;
          if (typeof mod._free === "function") mod._free(ptr);
          throw heapErr;
        }
      }
    }
    window.ptsBridge.pendingReplay = bytes;
    instance.SendMessage("PtsCombatBridge", "ReceivePlayBuffer", JSON.stringify(meta));
  }

  function toUnity(message) {
    try {
      if (message.type === "play" || message.type === "playBuffer") {
        playBufSeq++;
        loop(true);
        // lecture du replay et mise en scène : pas de mesure avant « started » (2 min au plus)
        settle(120000);
      }
      // avance rapide : ses images lentes ne disent rien de la carte graphique, la résolution ne doit pas baisser pour elle
      if (message.type === "seek") settle(10000);
      if (message.type === "stop" || message.type === "idle") {
        playBufSeq++;
      }
      if (message.type === "playBuffer") {
        var bytes = message.buf instanceof Uint8Array ? message.buf : message.buf instanceof ArrayBuffer ? new Uint8Array(message.buf) : null;
        if (bytes) {
          var isDeflatedPtfr = bytes.byteLength >= 12 && bytes[0] === 0x50 && bytes[1] === 0x54 && bytes[2] === 0x46 && bytes[3] === 0x52 && (bytes[5] & 0x01) !== 0;
          if (isDeflatedPtfr) {
            var mySeq = playBufSeq;
            inflatePtfrIfDeflated(bytes).then(function (unpacked) {
              if (mySeq !== playBufSeq || !instance) return;
              try { dispatchPlayBuffer(message, unpacked); }
              catch (err) { send({ type: "error", id: message.id, message: "SendMessage : " + err, fatal: false }); }
            }, function (err) {
              if (mySeq !== playBufSeq) return;
              send({ type: "error", id: message.id, message: "PTFR inflate : " + err, fatal: false });
            });
            return;
          }
          dispatchPlayBuffer(message, bytes);
          return;
        }
      }
      if (message.type === "prewarmTeam" && suspended) {
        suspended = false;
        flushPendingRaf();
        instance.Module.resumeMainLoop();
      }
      instance.SendMessage("PtsCombatBridge", "Receive", JSON.stringify(message));
      if (message.type === "prewarmTeam" && resting) loop(false);
    } catch (err) {
      send({ type: "error", id: message.id, message: "SendMessage : " + err, fatal: false });
    } finally {
      if (message.type === "idle") loop(false);
    }
  }

  function flush() {
    while (ready && instance && queue.length) toUnity(queue.shift());
  }

  // ---- Paquets AssetBundles (Vague 4 : albion-common + weapon-<famille>) ----
  var COMMON_CACHE = "pts-common";
  var WEAPONS_CACHE = "pts-weapons";
  var WEAPONS_KEPT = 20;
  var bundleAll = {};
  var weaponBundles = {};
  var weaponFamilies = {};
  var commonUrl = null;

  function at(name) {
    if (name.charAt(0) === "/") return name;
    return name.indexOf("assets/") === 0 ? "/" + name : "Build/" + name;
  }

  function bundleUrl(name) {
    var path = name.charAt(0) === "/" ? name : name.indexOf("assets/") === 0 ? "/" + name : name;
    return new URL(path, location.href).href;
  }

  function isCommonBundle(url) {
    return !!(commonUrl && url === commonUrl);
  }

  function isWeaponBundle(url) {
    for (var fam in weaponBundles) if (weaponBundles[fam] === url) return true;
    return false;
  }

  function trimCommon(cache) {
    return cache.keys().then(function (reqs) {
      return Promise.all(reqs.map(function (r) { return r.url !== commonUrl ? cache.delete(r) : Promise.resolve(); }));
    });
  }

  function trimWeapons(cache) {
    return cache.keys().then(function (requests) {
      return Promise.all(requests.map(function (req) {
        return cache.match(req).then(function (res) {
          return { req: req, at: Number((res && res.headers.get("X-Pts-Stored")) || 0), current: isWeaponBundle(req.url) };
        });
      })).then(function (rows) {
        var stale = rows.filter(function (r) { return !r.current; });
        var kept = rows.filter(function (r) { return r.current; }).sort(function (a, b) { return b.at - a.at; });
        var gone = stale.concat(kept.slice(WEAPONS_KEPT));
        return Promise.all(gone.map(function (r) { return cache.delete(r.req); }));
      });
    });
  }

  // (22/12, ANIM-128) Un paquet d'armes ne doit pas laisser la page du jeu sans nouvelles : 30 s sans signe du lecteur et
  // elle le recrée, ou déclare l'échec sur iPhone (SCENE_IDLE_MS de web/src/screens/combat-unity.ts).
  // - signe de vie { type: "weaponsProgress", done } à chaque demande du lecteur, puis quand des octets arrivent ;
  // - plus aucun octet du réseau pendant 10 s : l'essai est coupé, et le lecteur redemande le paquet une seule fois, 1,5 s
  //   plus tard (CombatWeaponBundles.cs). Les octets du décor comptent : sur une connexion lente, les deux se la partagent.
  // Compté en tours de minuterie, pas en heure : un fil occupé 12 s par la mise en scène n'est pas un silence du réseau.
  var WEAPON_STALL_TICKS = 20;
  var weaponBytes = 0;
  var weaponToldAt = 0;
  function tellWeapons(force) {
    var now = Date.now();
    if (!force && now - weaponToldAt < 250) return;
    weaponToldAt = now;
    send({ type: "weaponsProgress", done: weaponBytes });
  }
  /** Lance run(onProgress, signal) et le rejette s'il ne reçoit plus rien ; après la coupure, plus rien ne va à Unity. */
  function watchWeapon(init, onProgress, run) {
    var ctl = new AbortController();
    var asked = init && init.signal;
    var over = false;
    var read = 0;
    var timer = 0;
    var ticks = 0;
    var heard = netSeq;
    tellWeapons(true);
    return new Promise(function (resolve, reject) {
      function cut(reason) {
        if (over) return;
        over = true;
        ctl.abort();
        reject(reason);
      }
      if (asked) {
        if (asked.aborted) return void cut(asked.reason);
        asked.addEventListener("abort", function () { cut(asked.reason); });
      }
      timer = setInterval(function () {
        if (netSeq !== heard) {
          heard = netSeq;
          ticks = 0;
        } else if (++ticks >= WEAPON_STALL_TICKS) cut(new Error("aucun octet depuis " + WEAPON_STALL_TICKS / 2 + " s"));
      }, 500);
      run(function (e) {
        if (over) return;
        weaponBytes += Math.max((e.loaded || 0) - read, 0);
        read = e.loaded || 0;
        netSeq++;
        tellWeapons(false);
        onProgress(e);
      }, ctl.signal).then(function (res) {
        over = true;
        resolve(res);
      }, cut);
    }).finally(function () { clearInterval(timer); });
  }

  function keepBundles(mod) {
    if (!mod || mod._ptsKeepBundles) return;
    var original = mod.cachedFetch;
    if (typeof original !== "function" || typeof mod.readBodyWithProgress !== "function" || !window.caches) return;
    mod._ptsKeepBundles = true;
    mod.cachedFetch = function (url, init) {
      var href = typeof url === "string" ? url : url && url.url;
      var common = isCommonBundle(href);
      var weapon = !common && isWeaponBundle(href);
      if ((!common && !weapon) || (init && init.method && init.method !== "GET")) return original.apply(this, arguments);
      var onProgress = (init && init.onProgress) || function () {};
      var streaming = !!(init && init.enableStreamingDownload);
      var cacheName = common ? COMMON_CACHE : WEAPONS_CACHE;
      var opened = caches.open(cacheName);
      if (weapon) tellWeapons(true);
      var maj = typeof window.ptsMajMatch === "function" ? window.ptsMajMatch(href) : Promise.resolve(undefined);
      return maj
        .then(function (pre) { return pre || opened.then(function (cache) { return cache.match(href); }); })
        .catch(function () { return undefined; })
        .then(function (hit) {
          if (hit) return mod.readBodyWithProgress(hit, onProgress, streaming);
          function get(progress, signal) {
            return fetch(href, { credentials: "same-origin", signal: signal }).then(function (res) {
              return mod.readBodyWithProgress(res, progress, streaming);
            });
          }
          return (weapon ? watchWeapon(init, onProgress, get) : get(onProgress, init && init.signal)).then(function (read) {
            if (read.status === 200 && read.parsedBody) {
              var body = read.parsedBody;
              var copy = new Response(body, {
                headers: { "Content-Type": "application/octet-stream", "Content-Length": String(body.length), "X-Pts-Stored": String(Date.now()) },
              });
              opened
                .then(function (cache) {
                  return cache.put(href, copy).then(function () { return common ? trimCommon(cache) : trimWeapons(cache); });
                })
                .catch(function (err) { console.warn("combat : paquet non gardé en cache (" + err + ")"); });
            }
            return read;
          });
        });
    };
  }

  // appelé par PtsCombatBridge.jslib / PtsBundles.jslib (C# -> page)
  window.ptsBridge = {
    bundles: bundleAll,
    weaponBundles: weaponBundles,
    weaponFamilies: weaponFamilies,
    keepBundles: keepBundles,
    audioStats: audioStats,
    findRibbon: findRibbon,
    ribbonSide: ribbonSide,
    ribbonVote: ribbonVote,
    fromUnity: function (type, json) {
      var payload;
      try {
        payload = json ? JSON.parse(json) : {};
      } catch (err) {
        payload = { message: String(json) };
      }
      if (type === "busy") return void setBusy(!!payload.on);
      payload.type = type;
      if (type === "started") {
        audioStats.atStarted = { asked: audioStats.asked, done: audioStats.done, failed: audioStats.failed };
        console.log("[sons] " + audioStats.done + " décodés sur " + audioStats.asked + " demandés au départ du combat" + (audioStats.failed ? ", " + audioStats.failed + " en échec" : ""));
      }
      if (type === "started" && preparingMap) {
        preparingMap = false;
        setScale(scale);
      }
      if (type === "ready") {
        openDecorGate();
        ready = true;
        progress(1);
        scheduleRefresh(1500);
      }
      // combat en scène (ou refusé) : la mesure reprend après les deux premières secondes (personnages, effets)
      if (type === "started" || type === "error") settle(2000);
      if (type === "started") Object.assign(ribbon, { on: !ribbon.broken && !ribbon.told, vote: { known: null, last: null, count: 0 }, at: 0, spot: null, misses: 0, last: "" });
      else if (type === "ended" || type === "error") ribbon.on = false;
      else if (type === "score" && payload.ribbon !== undefined) toldRibbon(payload.ribbon);
      else if (type === "score") ribbon.on = !ribbon.broken; // un moment revu après la fin : les rubans sont revenus
      send(payload);
      // appelé depuis le code d'Unity (pendant une image) : les ordres en attente partent après, jamais en rentrant dans
      // Unity par SendMessage au milieu de son propre appel
      if (queue.length) setTimeout(flush, 0);
    },
  };

  window.addEventListener("message", function (event) {
    if (event.origin !== location.origin || !parentWin || event.source !== parentWin) return;
    var message = event.data;
    if (message && typeof message === "object" && message.pts === GFX) return void applyGfx(message);
    if (!message || typeof message !== "object" || message.pts !== BRIDGE) return;
    // (19/12) la carte du combat qui arrive : son décor se prépare ici, le C# n'en sait rien
    if (message.type === "decor") return void decorPrefetch(message.map);
    if (message.type === "still") return void (stillAt = performance.now() + 340);
    // un seul combat ou préchauffage en attente : le dernier demandé
    if (message.type === "play" || message.type === "playBuffer") queue = queue.filter(function (m) { return m.type !== "play" && m.type !== "playBuffer"; });
    if (message.type === "prewarmTeam") queue = queue.filter(function (m) { return m.type !== "prewarmTeam"; });
    queue.push(message);
    flush();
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


  // (6/12) fichiers de la build déjà téléchargés par la mise à jour (../maj.js, Cache Storage « pts-maj ») : Unity les lit
  // là, sans réseau ; sans maj.js ou sans copie en cache, les adresses restent celles du réseau
  function majUrls(config, build) {
    if (window.ptsMobileData && window.ptsMobileData(config, build.fileBytes && build.fileBytes.code)) return Promise.resolve();
    if (recover || typeof window.ptsMajUrl !== "function") return Promise.resolve();
    return Promise.all([
      // (19/12) fichier de données que la mise à jour télécharge encore : son avancement, au lieu d'un « 0 % » qui ne
      // bouge pas (85 % au plus : le reste est la lecture par Unity et son démarrage)
      window.ptsMajUrl(config.dataUrl, undefined, function (f) { progress(Math.min(Math.max(f, 0), 1) * 0.85); }),
      window.ptsMajUrl(config.codeUrl, "application/wasm"),
      window.ptsMajUrl(config.frameworkUrl, "text/javascript"),
    ]).then(function (u) {
      config.dataUrl = u[0];
      config.codeUrl = u[1];
      config.frameworkUrl = u[2];
    });
  }

  var mobilePlayer = false;
  fetch("build.json", { credentials: "same-origin", cache: "no-cache" })
    .then(function (res) {
      if (!res.ok) throw new Error("build.json : HTTP " + res.status);
      return res.json();
    })
    .then(function (build) {
      // Cartes et replay communs. Le lecteur mobile gère aussi le cadrage tactile. Il embarque tout : les paquets
      // d'armes et communs du lecteur PC ne le concernent pas.
      return (mobile && build.ios && build.ios.loader
        ? fetch(at(build.ios.loader), { method: "HEAD", credentials: "same-origin" }).then(function (r) { return r.ok; }).catch(function () { return false; })
        : Promise.resolve(false)
      ).then(function (hasMobileBuild) {
      mobilePlayer = hasMobileBuild;
      preparingMap = mobilePlayer;
      if (mobilePlayer) build = Object.assign({}, build, { bundles: null, weaponBundles: null, weaponFamilies: null, symbols: null }, build.ios);
      Object.keys(build.nav || {}).forEach(function (map) {
        Object.keys(build.nav[map]).forEach(function (file) {
          var path = new URL("StreamingAssets/nav/" + map + "/" + file, location.href).pathname;
          navKeys[path] = path + "?v=" + build.nav[map][file].revision;
        });
      });
      if (build.bundles && typeof build.bundles === "object") {
        Object.keys(build.bundles).forEach(function (id) {
          if (typeof build.bundles[id] !== "string") return;
          var u = bundleUrl(build.bundles[id]);
          bundleAll[id] = u;
          if (id === "common") commonUrl = u;
          else if (id.indexOf("weapon-") === 0) weaponBundles[id.slice(7)] = u;
        });
      }
      if (build.weaponBundles && typeof build.weaponBundles === "object") {
        Object.keys(build.weaponBundles).forEach(function (fam) {
          if (typeof build.weaponBundles[fam] !== "string") return;
          var u = bundleUrl(build.weaponBundles[fam]);
          weaponBundles[fam] = u;
          bundleAll["weapon-" + fam] = u;
        });
      }
      if (build.weaponFamilies && typeof build.weaponFamilies === "object") {
        Object.keys(build.weaponFamilies).forEach(function (w) {
          if (typeof build.weaponFamilies[w] === "string") weaponFamilies[w] = build.weaponFamilies[w];
        });
      }
      window.ptsBridge.bundles = bundleAll;
      window.ptsBridge.weaponBundles = weaponBundles;
      window.ptsBridge.weaponFamilies = weaponFamilies;
      return loadScript(at(build.loader)).then(function () {
        if (typeof window.createUnityInstance !== "function") throw new Error("chargeur d'Unity illisible : " + build.loader);
        var config = {
          dataUrl: at(build.data),
          frameworkUrl: at(build.framework),
          codeUrl: at(build.code),
          streamingAssetsUrl: "StreamingAssets",
          companyName: build.companyName || "PACK TA SMALL",
          productName: build.productName || "Labo3D",
          productVersion: build.productVersion || "0",
          // Résolution de départ, ajustée par observe() en mode automatique.
          devicePixelRatio: renderScale(),
          // cadence plafonnée vers 60 images/s et mesure des images (voir « Cadence et résolution ») ; lu par Unity à
          // sa création seulement (le remplacer ensuite dans Module ne change rien)
          preMainLoop: beforeFrame,
          postMainLoop: afterFrame,
          // fichiers servis depuis pts-maj / pts-common / pts-weapons : sautent UnityCache (zéro copie/duplication disque)
          cacheControl: function (url) {
            if (typeof window.ptsMajHas === "function" && window.ptsMajHas(url)) return "no-store";
            if (isCommonBundle(url) || isWeaponBundle(url)) return "no-store";
            if (/\/assets\/unity\/[^/?#]+\.[0-9a-f]{8}\.[a-z0-9]{1,5}$/.test(url)) return "immutable";
            return url === config.dataUrl || /\.bundle/.test(url) ? "must-revalidate" : "no-store";
          },
          showBanner: function (msg, type) {
            if (type === "error") fail(msg);
            else console.warn("[Unity " + type + "] " + msg);
          },
        };
        if (build.symbols) config.symbolsUrl = at(build.symbols);
        progress(0);
        return majUrls(config, build).then(function () {
          return window.createUnityInstance(canvas, config, function (value) {
            progress(Math.min(value, 0.99));
          }).finally(function () {
            [config.dataUrl, config.codeUrl, config.frameworkUrl].forEach(function (url) {
              if (url.startsWith("blob:")) URL.revokeObjectURL(url);
            });
          });
        });
      });
      });
    })
    .then(function (created) {
      instance = created;
      if (mobile) enablePinch();
      keepBundles(created.Module);
      window.unityInstance = created;
      flush();
    })
    .catch(fail);
})();
