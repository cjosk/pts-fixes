// Page de liaison du Castle en Unity WebGL (15/11), ouverte par le client web dans une iframe de même origine.
// Contrat « pts-castle/1 » : AlbionSmallScale/Assets/Scripts/Game/Castle/WebCastleRoot.cs (messages des deux sens).
// Même principe que la page de la place (unity-bridge/hub-web/bridge.js, contrat « pts-hub/1 ») :
//
// - Charge la build Unity (noms des fichiers dans build.json, écrit par unity-bridge/install.py) et relaie sa
//   progression à la page du jeu : { type: "loading", progress }.
// - Reçoit les ordres de la page du jeu (postMessage : même origine, et seulement de la fenêtre parente) et les passe au
//   C# : unityInstance.SendMessage("PtsCastle", "Receive", json). Ils attendent que le C# ait dit « ready ». Le replay
//   d'un duel (2 à 3 Mo de JSON) voyage dans l'ordre « duel », tel que la page l'a reçu ou recalculé.
// - Relaie les messages du C# (PtsCastleBridge.jslib appelle window.ptsBridge.fromUnity) : ready, mapReady, chest,
//   duelStarted, clock, duelEnded, stats, error.
// - Toute erreur de chargement part comme { type: "error", fatal: true } : la page du jeu garde son afficheur de secours.
// - Ajoute à « ready » ce que seule cette page sait mesurer : les octets et la durée du chargement (load).
(function () {
  "use strict";
  var BRIDGE = "pts-castle/1";
  var TARGET = "PtsCastle";
  // marque lue par la page du jeu au chargement de l'iframe : c'est bien la page de liaison (pas une page d'erreur)
  window.ptsBridgeHost = BRIDGE;

  // (23/12) Chaque bruitage décodé à SA fréquence, pas à celle de la carte son : sinon Unity le joue 1,09 fois trop vite à 48 kHz et
  // 2,18 fois à 96 kHz. Explication et mesures : unity-bridge/web/bridge.js, « rateOf ».
  (function soundRates() {
    var Audio = window.AudioContext || window.webkitAudioContext;
    var Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Audio || !Offline || !Audio.prototype.decodeAudioData) return;
    var decode = Audio.prototype.decodeAudioData;
    var offlines = {};
    function rateOf(bytes) {
      var b = new Uint8Array(bytes);
      for (var i = 0, n = b.length - 30; i < n; i++)
        if (b[i] === 109 && b[i + 1] === 112 && b[i + 2] === 52 && b[i + 3] === 97) {
          var rate = b[i + 28] * 256 + b[i + 29];
          if (rate >= 8000 && rate <= 96000) return rate;
        }
      return 0;
    }
    Audio.prototype.decodeAudioData = function (bytes, success, failure) {
      var context = this, own = this;
      try {
        var rate = rateOf(bytes);
        if (rate && rate !== this.sampleRate) own = offlines[rate] || (offlines[rate] = new Offline(1, 1, rate));
      } catch (error) { own = this; }
      if (own === this) return decode.call(this, bytes, success, failure);
      // une copie : le décodage vide le tampon qu'on lui donne, le secours a besoin des octets
      var result = decode.call(own, bytes.slice(0)).catch(function () { return decode.call(context, bytes); });
      if (success || failure) result.then(success || undefined, failure || undefined);
      return result;
    };
  })();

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

  // Lecture pilotée par la page (« ?castlenoui ») : le duel suit l'horloge du serveur, la même pour les six joueurs.
  // La visionneuse du jeu met en pause sur Espace et saute de 10 s sur les flèches (SkirmishScreen.TickHotkeys) : ces
  // touches ne lui arrivent pas. La caméra libre garde les siennes (ZQSD ou WASD, molette, clic droit, F pour suivre).
  // Posé avant le chargement d'Unity : premier écouteur de la fenêtre, il arrête l'événement avant ceux du moteur.
  if (/[?&]castlenoui(&|=|$)/.test(location.search)) {
    var LOCKED = { Space: 1, ArrowLeft: 1, ArrowRight: 1 };
    ["keydown", "keyup", "keypress"].forEach(function (type) {
      window.addEventListener(type, function (event) {
        if (LOCKED[event.code]) event.stopImmediatePropagation();
      }, true);
    });
  }
  // (24/11) Après un clic dans la scène, c'est l'iframe qui a le clavier : les touches de la page (Y : équipement du
  // joueur sélectionné, Tab : tableau de bataille, Échap) lui sont relayées (« key »), elle en fait ce qu'elle veut.
  var RELAYED = { y: 1, tab: 1, escape: 1 };
  window.addEventListener("keydown", function (event) {
    var key = String(event.key || "").toLowerCase();
    if (!RELAYED[key] || event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
    if (key === "tab") event.preventDefault();
    send({ type: "key", key: key });
  }, true);
  var instance = null;
  var ready = false;
  var queue = [];
  var shown = -1;
  var began = performance.now();
  var created = 0;
  var atReady = null;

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
  //   arrivent en retard, remontée quand elles ont de la marge, entre 0,75 et le plafond de 1,5 (MAX_PIXEL_RATIO du
  //   client web). Pas de mesure avant le premier ordre, au repos, ni pendant le chargement d'une carte (« lobby » ou
  //   « duel » jusqu'à « mapReady » ou « duelStarted ») : ses images lentes ne disent rien de la carte graphique.
  var CAP = Math.min(window.devicePixelRatio || 1, 1.5);
  var FLOOR = Math.min(CAP, 0.75);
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
  // au repos jusqu'au premier ordre (accueil ou duel) : la scène vide d'avant ne dit rien de la carte graphique
  var resting = true;
  // « ptscap=0 » (mesure) : pas de plafond de cadence, Unity suit l'écran
  var capped = /[?&]ptscap=1(&|$)/.test(location.search) || (mobile && !/[?&]ptscap=0(&|$)/.test(location.search));

  // ---- Réglages graphiques du joueur (29/11/2026 ; menu Graphismes, web/src/social/social-gfx.ts) ----
  // « gfxres » : « auto » (résolution réglée par observe) ou une part fixe du plafond, de 0,3 à 1 ; « gfxfps » : 30, 60,
  // ou 0 pour suivre l'écran ; « gfxstats=1 » : images par seconde envoyées à la page chaque seconde ({ type: "fps" }).
  // La page les change en direct : { pts: "pts-gfx/1", type: "gfx", res, fps, stats }.
  var GFX = "pts-gfx/1";
  var gfxRes = "auto";
  var gfxFps = capped ? 60 : 0;
  var gfxStats = false;
  (function readGfx() {
    var query = new URLSearchParams(location.search);
    if (query.has("gfxres")) gfxRes = query.get("gfxres") === "auto" ? "auto" : String(Number(query.get("gfxres")) || 1);
    if (query.has("gfxfps")) gfxFps = Math.max(0, Number(query.get("gfxfps")) || 0);
    // Ultra sur téléphone (« gfxcible », 25/12/2026) : ici la résolution reste au plafond, 1,5, comme avant
    if (Number(query.get("gfxcible")) > 0) gfxRes = "1";
    capped = gfxFps > 0;
    gfxStats = query.get("gfxstats") === "1";
    if (gfxRes !== "auto") scale = Math.round(CAP * Math.min(1, Math.max(0.3, Number(gfxRes))) * 100) / 100;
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
    if (typeof message.stats === "boolean") {
      gfxStats = message.stats;
      countSince = 0;
    }
    if (message.goal > 0) message.res = 1;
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
  // pas de mesure avant cet instant : changement de résolution (Unity refait ses tampons), chargement d'une carte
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

  function setScale(value) {
    scale = Math.round(value * 100) / 100;
    var mod = instance && instance.Module;
    if (mod) mod.devicePixelRatio = scale;
    // une seconde sans mesure : Unity refait ses tampons
    settleUntil = performance.now() + 1000;
    windowStart = 0;
  }

  function byValue(a, b) {
    return a - b;
  }

  /**
   * Une image d'Unity vient d'être lancée, `gap` ms après la précédente, pour une cible de `target` ms. Jugée sur la
   * médiane et le 9e décile des intervalles d'une fenêtre, comme pour la place. Une baisse de résolution reste à
   * l'essai : gardée seulement si la fenêtre suivante est nettement plus rapide (médiane 8 % plus courte, 9e décile 15 %,
   * ou plus de retard) ; sinon c'est le processeur qui limite et moins de pixels n'y changent rien, la résolution
   * d'avant revient (mesuré sur un duel et un combat : web/README.md, « Lecteur de combat et Castle Unity sur un Mac »).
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

  /** Avant chaque tour de la boucle d'Unity : faux pour sauter ce tour (cadence plafonnée vers 60 images/s). */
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
    // marge d'un demi-tour (centrée entre vsync n-1 et n) + plancher de sécurité avant la première mesure
    var minGap = (capped && gfxFps > 0) ? Math.max(0, (1000 / gfxFps) - refresh * 0.45) : 0;
    if (minGap > 0 && lastRun && now - lastRun < minGap) {
      prevSkipped = true;
      return false;
    }
    prevSkipped = false;
    if (lastRun) {
      observe(now - lastRun, n * refresh);
      countFrame(now, now - lastRun);
    }
    lastRun = now;
    return true;
  }

  // mise au point et outils de mesure : l'état de la cadence et de la résolution
  window.ptsCastlePerf = function () {
    return { res: gfxRes, fpsCap: gfxFps, scale: scale, cap: CAP, floor: FLOOR, refreshMs: Math.round(refresh * 100) / 100, divisor: capped ? divisor() : 1, resting: resting, trial: trialFrom || null, useless: performance.now() < uselessUntil ? useless : null };
  };

  function fail(message) {
    send({ type: "error", message: String(message), fatal: true });
  }

  function progress(value) {
    var pct = Math.round(value * 100);
    if (pct === shown) return;
    shown = pct;
    send({ type: "loading", progress: value });
  }

  // repos (« idle ») : après l'ordre passé au C#, la boucle d'Unity est suspendue (Module.pauseMainLoop d'Emscripten) :
  // plus aucune image ni calcul tant que le Castle est caché. Tout autre ordre (accueil, duel, « wake ») la relance
  // avant d'arriver au C#.
  var sleeping = 0;
  function loop(run) {
    var mod = instance && instance.Module;
    clearTimeout(sleeping);
    sleeping = 0;
    // au repos (cadence réduite par le C#, boucle suspendue) les images lentes ne disent rien de la carte graphique ;
    // loop(true) arrive avec chaque ordre : la mesure ne repart qu'au changement d'état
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
    } else if (!suspended) {
      // quelques images laissées au C# pour appliquer le repos
      sleeping = setTimeout(function () {
        sleeping = 0;
        suspended = true;
        if (canPause) mod.pauseMainLoop();
        suspendRaf();
      }, 250);
    }
  }

  // ordres qu'un Castle au repos applique sans se réveiller
  var QUIET = { sound: 1, pointerout: 1 };

  function toUnity(message) {
    try {
      if (message.type !== "idle" && !QUIET[message.type]) loop(true);
      // chargement d'une carte ou d'un duel : pas de mesure avant « mapReady » ou « duelStarted » (3 min au plus) ;
      // recalage : le temps que la scène rattrape l'instant demandé
      if (message.type === "lobby" || message.type === "duel") settle(180000);
      else if (message.type === "seek") settle(2000);
      instance.SendMessage(TARGET, "Receive", JSON.stringify(message));
    } catch (err) {
      send({ type: "error", message: "SendMessage : " + err, fatal: false });
    } finally {
      if (message.type === "idle") loop(false);
    }
  }

  function flush() {
    while (ready && instance && queue.length) toUnity(queue.shift());
  }

  /** Octets reçus par cette page (fichiers de la build compris) et mémoire du moteur, pour les mesures. */
  function load() {
    var transferred = 0;
    var decoded = 0;
    var files = 0;
    var entries = performance.getEntriesByType ? performance.getEntriesByType("resource") : [];
    for (var i = 0; i < entries.length; i++) {
      transferred += entries[i].transferSize || 0;
      decoded += entries[i].decodedBodySize || 0;
      files++;
    }
    // tas WebAssembly d'Unity : selon la version, la mémoire est exposée sous un nom ou un autre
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
      engineMs: created ? Math.round(created - began) : null,
      files: files,
      transferred: transferred,
      decoded: decoded,
      wasmHeap: heap,
      // la page de liaison peut-elle suspendre la boucle d'Unity au repos (sinon : cadence réduite par le C#) ?
      canSuspend: !!(mod && typeof mod.pauseMainLoop === "function" && typeof mod.resumeMainLoop === "function"),
      suspended: suspended,
    };
  }
  // mise au point et outil de mesure (web/tools/castle-unity-check.mjs) : mesures de l'instant, et celles du « ready »
  window.ptsCastleLoad = load;
  window.ptsCastleReady = function () { return atReady; };

  // appelé par PtsCastleBridge.jslib / PtsBundles.jslib (C# -> page)
  var bundleAll = {};
  var bundleMaps = {};
  // (23/12) bruitages des armes, un paquet par famille (CastleWebBuilder, -castlesons), lus par CombatWeaponBundles
  var weaponBundles = {};
  var commonUrl = null;
  window.ptsBridge = {
    bundles: bundleAll,
    weaponBundles: weaponBundles,
    keepBundles: keepMaps,
    fromUnity: function (type, json) {
      var payload;
      try {
        payload = json ? JSON.parse(json) : {};
      } catch (err) {
        payload = { message: String(json) };
      }
      payload.type = type;
      // carte affichée (ou refusée) : la mesure reprend après ses deux premières secondes (matériaux compilés)
      if (type === "mapReady" || type === "duelStarted" || type === "error") settle(2000);
      // mesures (?castlestats) : la résolution du moment et la cadence plafonnée, avec celles d'Unity
      if (type === "stats") {
        payload.scale = scale;
        payload.divisor = capped ? divisor() : 1;
      }
      if (type === "ready") {
        ready = true;
        progress(1);
        atReady = load();
        payload.load = atReady;
        scheduleRefresh(1500);
        // (18 nov.) les cartes livrées en paquets s'ajoutent à celles de la build : la page du jeu sait qu'elles s'ouvrent
        var maps = Array.isArray(payload.maps) ? payload.maps.slice() : [];
        Object.keys(bundleMaps).forEach(function (id) {
          if (maps.indexOf(id) < 0) maps.push(id);
        });
        payload.maps = maps;
      }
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
    // une seule position de pointeur et un seul recalage en attente : les derniers demandés
    if (message.type === "pointer" || message.type === "seek") {
      queue = queue.filter(function (m) { return m.type !== message.type; });
    }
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

  // Où sont les fichiers de la build : à côté de la page (Build/<nom>, ce que pose unity-bridge/install.py), ou à une
  // adresse du service quand build.json la donne en entier (« /assets/unity/… » : build publiée sur le volume
  // par web/tools/unity-publish.mjs, fichiers à empreinte servis avec un cache définitif).
  function at(name) {
    if (name.charAt(0) === "/") return name;
    return name.indexOf("assets/") === 0 ? "/" + name : "Build/" + name;
  }

  // (18 nov.) Paquets des cartes (build.bundles : carte -> fichier) + paquet commun partagé (pts-common).
  function bundleUrl(name) {
    var path = name.charAt(0) === "/" ? name : name.indexOf("assets/") === 0 ? "/" + name : name;
    return new URL(path, location.href).href;
  }

  var COMMON_CACHE = "pts-common";
  var MAPS_CACHE = "pts-castle-cartes";
  var MAPS_KEPT = 2;
  var SOUNDS_CACHE = "pts-castle-sons";

  function isCommonBundle(url) {
    return !!(commonUrl && url === commonUrl);
  }

  function isMap(url) {
    for (var id in bundleMaps) if (bundleMaps[id] === url) return true;
    return false;
  }

  function isSound(url) {
    for (var fam in weaponBundles) if (weaponBundles[fam] === url) return true;
    return false;
  }

  // toutes les familles de cette build restent (20 Mo) ; celles d'une build précédente partent
  function trimSounds(cache) {
    return cache.keys().then(function (reqs) {
      return Promise.all(reqs.map(function (r) { return isSound(r.url) ? Promise.resolve() : cache.delete(r); }));
    });
  }

  function trimCommon(cache) {
    return cache.keys().then(function (reqs) {
      return Promise.all(reqs.map(function (r) { return r.url !== commonUrl ? cache.delete(r) : Promise.resolve(); }));
    });
  }

  function trimMaps(cache) {
    return cache.keys().then(function (requests) {
      return Promise.all(requests.map(function (req) {
        return cache.match(req).then(function (res) {
          return { req: req, at: Number((res && res.headers.get("X-Pts-Stored")) || 0), current: isMap(req.url) };
        });
      })).then(function (rows) {
        var stale = rows.filter(function (r) { return !r.current; });
        var kept = rows.filter(function (r) { return r.current; }).sort(function (a, b) { return b.at - a.at; });
        var gone = stale.concat(kept.slice(MAPS_KEPT));
        return Promise.all(gone.map(function (r) { return cache.delete(r.req); }));
      });
    });
  }

  function keepMaps(mod) {
    if (!mod || mod._ptsKeepMaps) return;
    var original = mod.cachedFetch;
    if (typeof original !== "function" || typeof mod.readBodyWithProgress !== "function" || !window.caches) return;
    mod._ptsKeepMaps = true;
    mod.cachedFetch = function (url, init) {
      var href = typeof url === "string" ? url : url && url.url;
      var common = isCommonBundle(href);
      var sound = !common && isSound(href);
      if ((!common && !sound && !isMap(href)) || (init && init.method && init.method !== "GET")) return original.apply(this, arguments);
      var onProgress = (init && init.onProgress) || function () {};
      var streaming = !!(init && init.enableStreamingDownload);
      var opened = caches.open(common ? COMMON_CACHE : sound ? SOUNDS_CACHE : MAPS_CACHE);
      // (6/12) fichier déjà téléchargé par la mise à jour (../maj.js) : pris là d'abord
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
                opened
                  .then(function (cache) {
                    return cache.put(href, copy).then(function () { return common ? trimCommon(cache) : sound ? trimSounds(cache) : trimMaps(cache); });
                  })
                  .catch(function (err) { console.warn("castle : paquet non gardé en cache (" + err + ")"); });
              }
              return read;
            });
          });
        });
    };
  }

  // « ?build=/assets/unity-castle-<empreinte>.json » : la liste de la build publiée, un fichier du client que la page du
  // jeu désigne quand pts-site annonce le Castle ; toute autre valeur est ignorée. Sans elle : build.json, à côté.
  var listed = /[?&]build=([^&]+)/.exec(location.search);
  var list = "build.json";
  if (listed) {
    try {
      var wanted = decodeURIComponent(listed[1]);
      if (/^\/assets\/unity-castle-[A-Za-z0-9_-]+\.json$/.test(wanted)) list = wanted;
    } catch (e) {
      // adresse illisible : build.json
    }
  }


  // (6/12) fichiers de la build déjà téléchargés par la mise à jour (../maj.js, Cache Storage « pts-maj ») : Unity les lit
  // là, sans réseau ; sans maj.js ou sans copie en cache, les adresses restent celles du réseau
  function majUrls(config) {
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
          else if (id.indexOf("weapon-") === 0) weaponBundles[id.slice(7)] = u;
          else bundleMaps[id] = u;
        });
        window.ptsBridge.bundles = bundleAll;
        // premier ordre reçu par Unity, avant tout accueil ou duel de la page (sans « common » qui n'est pas une carte)
        if (Object.keys(bundleMaps).length) queue.unshift({ type: "bundles", maps: bundleMaps });
      }
      return loadScript(at(build.loader)).then(function () {
        if (typeof window.createUnityInstance !== "function") throw new Error("chargeur d'Unity illisible : " + build.loader);
        var config = {
          dataUrl: at(build.data),
          frameworkUrl: at(build.framework),
          codeUrl: at(build.code),
          streamingAssetsUrl: "StreamingAssets",
          companyName: build.companyName || "PACK TA SMALL",
          productName: build.productName || "WebCastle",
          productVersion: build.productVersion || "0",
          // même plafond que le lecteur de combat et que le client web (MAX_PIXEL_RATIO de fight/renderer.ts) ; réglée
          // ensuite par observe() selon la marge de la carte graphique
          devicePixelRatio: scale,
          // cadence plafonnée vers 60 images/s et mesure des images (voir « Cadence et résolution ») ; lu par Unity à
          // sa création seulement (le remplacer ensuite dans Module ne change rien)
          preMainLoop: beforeFrame,
          // (28/11) Fichiers à empreinte de la build publiée (« /assets/unity/<nom>.<empreinte>.<ext> ») : relus du cache
          // d'Unity sans revalidation, leur nom changeant avec leur contenu (le .data était revalidé à chaque ouverture).
          // Les cartes, elles, sont gardées par cette page (`keepMaps`). Ailleurs (build posée à côté de la page, mise au
          // point), les règles d'Unity.
          // fichiers servis depuis pts-maj (maj.js) : sautent UnityCache (zéro duplication) ; sinon cache d'Unity
          cacheControl: function (url) {
            if (typeof window.ptsMajHas === "function" && window.ptsMajHas(url)) return "no-store";
            if (isCommonBundle(url) || isMap(url) || isSound(url)) return "no-store";
            if (/\/assets\/unity\/[^/?#]+\.[0-9a-f]{8}\.[a-z0-9]{1,5}$/.test(url)) return "immutable";
            return url === at(build.data) || /\.bundle/.test(url) ? "must-revalidate" : "no-store";
          },
          showBanner: function (msg, type) {
            if (type === "error") fail(msg);
            else console.warn("[Unity " + type + "] " + msg);
          },
        };
        if (build.symbols) config.symbolsUrl = at(build.symbols);
        progress(0);
        return majUrls(config).then(function () {
          return window.createUnityInstance(canvas, config, function (value) {
          // la fin du chargement n'est annoncée qu'avec « ready » (scène prête) : 99 % au plus d'ici là
          progress(Math.min(value, 0.99));
        });
        });
      });
    })
    .then(function (made) {
      instance = made;
      keepMaps(made.Module);
      created = performance.now();
      window.unityInstance = made;
      flush();
    })
    .catch(fail);
})();
