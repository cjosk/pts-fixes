// Page de liaison de l'accueil en Unity WebGL (prototype du 14/11), ouverte par le client web dans une iframe de même
// origine (web/src/hub/unity-hub.ts). Contrat « pts-hub/1 » : web/README.md, « Accueil en Unity WebGL (prototype) ».
// Même principe que la page du lecteur de combat (unity-bridge/web/bridge.js, contrat « pts-combat/1 ») :
//
// - Charge la build Unity (noms des fichiers dans build.json, écrit par unity-bridge/install.py) et relaie sa
//   progression à la page du jeu : { type: "loading", progress }.
// - Reçoit les ordres de la page du jeu (postMessage : même origine, et seulement de la fenêtre parente) et les passe au
//   C# : unityInstance.SendMessage("PtsHub", "Receive", json). Ils attendent que le C# ait dit « ready ».
// - Relaie les messages du C# (PtsHubBridge.jslib appelle window.ptsBridge.fromUnity) : ready, arrived, hover, stats, error.
// - Toute erreur de chargement part comme { type: "error", fatal: true } : la page du jeu garde ses pages, sans la place.
// - Ajoute à « ready » ce que seule cette page sait mesurer : les octets et la durée du chargement (load).
(function () {
  "use strict";
  var BRIDGE = "pts-hub/1";
  var TARGET = "PtsHub";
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
  // Mesuré sur un MacBook à puce M6 (fenêtre de 1512 x 900, place publiée sur la bêta) : 42 images/s dans Chromium,
  // dont l'écran tourne à 120 Hz ; Safari, plafonné à 60 Hz, tombe à 30 dès qu'une image dépasse 16,7 ms. Deux réglages
  // tenus ici, sans rebâtir Unity (web/README.md, « Place Unity sur un Mac et sur un téléphone ») :
  // - cadence plafonnée vers 60 images/s sur un écran plus rapide : une image d'Unity sautée sur deux à 120 Hz
  //   (Module.preMainLoop : un « false » saute le tour de la boucle). Cadence régulière, carte graphique moins chargée ;
  // - résolution réglée en continu : Module.devicePixelRatio, qu'Unity relit à chaque image
  //   (_JS_SystemInfo_GetPreferredDevicePixelRatio), baissée quand les images arrivent en retard, remontée quand elles
  //   ont de la marge, entre un plancher et le plafond de 1,5 (MAX_PIXEL_RATIO du client web).
  // « ptsq=light » (qualité légère, choisie par la page du jeu : web/src/hub/unity-hub.ts) part de 1 au lieu du plafond.
  var light = /[?&]ptsq=light(&|$)/.test(location.search);
  // (24/12/2026) Téléphone : l'écran a trois pixels par point, et la place y descendait à 0,75. Jusqu'à 3 (la netteté de
  // l'écran), dans la limite de 2,9 millions de pixels, et jamais sous 1,5 ; 1 avec les réglages Bas et Moyen (« gfxmin »).
  var onPhone = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  function pixelCap() {
    var max = 1.5;
    if (onPhone && window.innerWidth && window.innerHeight)
      max = Math.max(max, Math.min(3, Math.sqrt(2900000 / (window.innerWidth * window.innerHeight))));
    return Math.min(window.devicePixelRatio || 1, max);
  }
  var gfxMin = Number(new URLSearchParams(location.search).get("gfxmin")) || 0;
  function pixelFloor() {
    return Math.min(CAP, onPhone ? gfxMin || 1.5 : light ? 0.6 : 0.75);
  }
  var CAP = pixelCap();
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
  var scale = light ? Math.min(detectGpuScale(CAP), Math.max(1, FLOOR)) : detectGpuScale(CAP);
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
  var resting = false;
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
  // (25/12/2026) Ultra sur téléphone : « gfxcible=30 », la résolution ne baisse que si la scène passe sous 30 images par seconde
  // (la cadence, elle, reste libre jusqu'à son plafond), et « gfxmin » en est le plancher. La page les change aussi en direct.
  var gfxGoal = Math.max(0, Number(new URLSearchParams(location.search).get("gfxcible")) || 0);
  (function readGfx() {
    var query = new URLSearchParams(location.search);
    if (query.has("gfxres")) gfxRes = query.get("gfxres") === "auto" ? "auto" : String(Number(query.get("gfxres")) || 1);
    if (query.has("gfxfps")) gfxFps = Math.max(0, Number(query.get("gfxfps")) || 0);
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
  // fenêtres calmes d'affilée (pour remonter), fenêtres lentes au plancher (pour le dire à la page)
  var calm = 0;
  var slowWindows = 0;
  var reportedSlow = false;
  // pas de mesure pendant la seconde qui suit un changement de résolution (Unity refait ses tampons)
  var settleUntil = 0;
  // résolution qui vient d'échouer : on ne la retente qu'après un délai, doublé à chaque nouvel échec
  var ceiling = CAP;
  var ceilingUntil = 0;
  var ceilingHold = 30000;
  // (24/12/2026) comme le lecteur de combat : une baisse reste à l'essai ; si elle n'accélère rien, c'est le processeur qui
  // limite, et la résolution d'avant revient (sinon la place finissait floue sans être plus fluide)
  var trialFrom = 0;
  var trialMedian = 0;
  var trialP90 = 0;
  var useless = 0;
  var uselessUntil = 0;
  var uselessHold = 60000;

  function setScale(value) {
    scale = Math.round(value * 100) / 100;
    var mod = instance && instance.Module;
    if (mod) mod.devicePixelRatio = scale;
    settleUntil = performance.now() + 1000;
  }

  // (26/12/2026) Rotation, comme le lecteur de combat (unity-bridge/web/bridge.js, « fit ») : Unity refait ses surfaces à chaque
  // taille du canevas, et une rotation en traverse plusieurs (mémoire graphique 690 -> 1 250 Mo). Le canevas garde une taille en
  // pixels, reposée une seule fois, quand la fenêtre n'a pas bougé depuis SETTLE ms ; la même résolution n'a alors plus le même
  // nombre de pixels. Page cachée : au retour (iOS essaie les deux sens d'écran pour ses vignettes).
  if (onPhone) {
    var SETTLE = 300;
    var fitTimer = 0;
    var fitted = "";
    var fit = function () {
      fitTimer = 0;
      if (document.hidden) return;
      var w = window.innerWidth, h = window.innerHeight;
      if (!w || !h) return;
      canvas.style.opacity = "";
      if (fitted === w + "x" + h) return;
      fitted = w + "x" + h;
      canvas.style.width = w + "px";
      canvas.style.height = h + "px";
      var next = pixelCap();
      if (Math.abs(next - CAP) < 0.02) return;
      CAP = next;
      FLOOR = pixelFloor();
      ceiling = CAP;
      if (gfxRes !== "auto") setScale(CAP * Math.min(1, Math.max(0.3, Number(gfxRes))));
      else if (scale > CAP) setScale(CAP);
    };
    var refit = function () {
      clearTimeout(fitTimer);
      // l'image d'avant n'a plus la forme de l'écran : cachée le temps de la rotation, pas pour une barre d'adresse
      var turned = window.innerWidth && (canvas.clientWidth < canvas.clientHeight) !== (window.innerWidth < window.innerHeight);
      canvas.style.opacity = turned && !document.hidden ? "0" : "";
      fitTimer = setTimeout(fit, SETTLE);
    };
    canvas.style.transition = "opacity .15s";
    fit();
    window.addEventListener("resize", refit);
    window.addEventListener("orientationchange", refit);
    document.addEventListener("visibilitychange", refit);
  }

  function byValue(a, b) {
    return a - b;
  }

  /**
   * Une image d'Unity vient d'être lancée, `gap` ms après la précédente, pour une cible de `target` ms. Jugée sur la
   * médiane et le 9e décile des intervalles d'une fenêtre : un écran à fréquence fixe (Safari, 60 Hz) montre une image
   * en retard comme un tour manqué (33 ms), un écran à fréquence variable (ProMotion sous Chromium) comme un intervalle
   * un peu plus long (19 à 20 ms) ; les deux comptent.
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
      if (now < uselessUntil && scale <= useless + 0.001) {
        // rien à gagner sur les pixels : seulement le dire à la page si cela dure
        if (++slowWindows >= 3 && !reportedSlow) {
          reportedSlow = true;
          send({ type: "perf", slow: true, scale: scale, light: light });
        }
      } else if (scale > FLOOR + 0.001) {
        if (now < ceilingUntil + 5000 && scale >= ceiling - 0.001) ceilingHold = Math.min(ceilingHold * 2, 600000);
        ceiling = scale;
        ceilingUntil = now + ceilingHold;
        trialFrom = scale;
        trialMedian = median;
        trialP90 = p90;
        setScale(Math.max(FLOOR, scale * 0.85));
      } else if (++slowWindows >= 3 && !reportedSlow) {
        // même au plancher la place ne tient pas : la page retiendra la qualité légère pour la prochaine fois
        reportedSlow = true;
        send({ type: "perf", slow: true, scale: scale, light: light });
      }
      return;
    }
    slowWindows = 0;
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

  // (24/12/2026) Téléphone debout : la fenêtre du port que l'écran montre (part de sa largeur). La page la pose au défilement
  // (même origine, appel direct) ; Unity la reçoit juste avant de dessiner, la page est prévenue juste après. x = null : rien
  // de nouveau à montrer.
  var view = { x: null, w: 1, sent: 1, shown: null, drawn: null };
  window.ptsHubView = function (x, w, drawn) {
    view.x = x;
    view.w = w;
    view.drawn = drawn;
  };
  function aimView() {
    if (view.x === null || !ready || features.indexOf("view") < 0) return;
    if (view.w !== view.sent) instance.SendMessage(TARGET, "ViewWidth", (view.sent = view.w));
    instance.SendMessage(TARGET, "ViewLeft", (view.shown = view.x));
    view.x = null;
  }
  // (25/12/2026) { type: "still" } : la page demande une photo de la salle des portails, à montrer au retour d'un combat. Prise
  // juste après un dessin, le tampon est vide ensuite.
  var stillAsked = false;
  function afterFrame() {
    if (stillAsked) {
      stillAsked = false;
      canvas.toBlob(function (image) { send({ type: "still", image: image }); }, "image/jpeg", 0.85);
    }
    if (view.shown === null) return;
    var shown = view.shown;
    view.shown = null;
    if (view.drawn) view.drawn(shown);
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
      observe(now - lastRun, gfxGoal ? Math.max(n * refresh, 1000 / gfxGoal) : n * refresh);
      countFrame(now, now - lastRun);
    }
    lastRun = now;
    aimView();
    return true;
  }

  // mise au point et outils de mesure : l'état de la cadence et de la résolution
  window.ptsHubPerf = function () {
    return { res: gfxRes, fpsCap: gfxFps, scale: scale, cap: CAP, floor: FLOOR, refreshMs: Math.round(refresh * 100) / 100, divisor: capped ? divisor() : 1, light: light, slow: reportedSlow };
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
  // plus aucune image ni calcul tant que la place est cachée (combat, éditeur de personnage). « wake » la relance avant
  // d'arriver au C#.
  var sleeping = 0;
  function loop(run) {
    var mod = instance && instance.Module;
    clearTimeout(sleeping);
    sleeping = 0;
    // au repos (cadence réduite par le C#, boucle suspendue) les images lentes ne disent rien de la carte graphique ;
    // loop(true) arrive avec chaque ordre (souris comprise) : la mesure ne repart qu'au changement d'état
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

  // ordres qui ne changent que l'état de la scène (image d'un tableau, plaquettes, portails, souris partie) : une place au repos les
  // applique sans se réveiller, elle se redessinera à son « wake »
  var QUIET = {
    board: 1, missionState: 1, missionSwing: 1, portalHover: 1, portalState: 1, portalFire: 1, pointerout: 1, stallParts: 1, stallBanner: 1,
    look: 1, playerGear: 1, ladder: 1,
    // (16 nov.) ville de la faction : le portail et le Conquerors' Hall changent de ville, sans réveil
    city: 1,
    // la page de la draft se referme parfois après la mise au repos (sceau Fight : le combat prend l'écran)
    draftOpen: 1, draftControls: 1, draftHover: 1, draftPress: 1, draftSeats: 1, draftMark: 1, draftThreads: 1,
  };
  // images des tableaux peints par la page du jeu (ImageBitmap cédées par postMessage), par identifiant : le C# les
  // fait écrire dans ses textures (PtsHubBoardUpload de PtsHubBridge.jslib)
  var boards = {};

  function toUnity(message) {
    try {
      if (message.type !== "idle" && !QUIET[message.type]) loop(true);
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
      heapBytes: heap,
      // la page de liaison peut-elle suspendre la boucle d'Unity au repos (sinon : cadence réduite par le C#) ?
      canSuspend: !!(mod && typeof mod.pauseMainLoop === "function" && typeof mod.resumeMainLoop === "function"),
      suspended: suspended,
    };
  }
  // mise au point et outil de mesure (web/tools/hub-unity-check.mjs) : mesures de l'instant, et celles du « ready »
  window.ptsHubLoad = load;
  window.ptsHubReady = function () { return atReady; };
  // ce que la build dit savoir faire dans la scène pour les pages (« features » du « ready »)
  var features = [];
  window.ptsHubFeatures = function () { return features; };

  // appelé par PtsHubBridge.jslib / PtsBundles.jslib (C# -> page)
  var bundleScenes = {};
  var commonUrl = null;
  window.ptsBridge = {
    boards: boards,
    bundles: bundleScenes,
    keepScenes: keepScenes,
    keepBundles: keepScenes,
    fromUnity: function (type, json) {
      var payload;
      try {
        payload = json ? JSON.parse(json) : {};
      } catch (err) {
        payload = { message: String(json) };
      }
      payload.type = type;
      // mesures (?hubstats) : la résolution du moment et la cadence plafonnée, avec celles d'Unity
      if (type === "stats") {
        payload.scale = scale;
        payload.divisor = capped ? divisor() : 1;
      }
      if (type === "ready") {
        ready = true;
        progress(1);
        atReady = load();
        payload.load = atReady;
        features = Array.isArray(payload.features) ? payload.features : [];
        scheduleRefresh(1500);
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
    if (message.type === "still") return void (stillAsked = true);
    // un seul vol et une seule position de pointeur en attente : les derniers demandés
    if (message.type === "show" || message.type === "pointer") {
      queue = queue.filter(function (m) { return m.type !== message.type; });
    }
    if (message.type === "board") {
      // l'image reste ici ; seul l'ordre (identifiant et taille) part au C#, le dernier de chaque tableau
      var bitmap = message.bitmap;
      if (!bitmap || typeof message.id !== "string") return;
      var id = message.id;
      if (boards[id] && boards[id] !== bitmap && typeof boards[id].close === "function") boards[id].close();
      boards[id] = bitmap;
      message = { pts: BRIDGE, type: "board", id: id, width: bitmap.width, height: bitmap.height };
      queue = queue.filter(function (m) { return !(m.type === "board" && m.id === id); });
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
  // adresse du service quand build.json la donne en entier (« /assets/castle/unity/… » : build publiée sur le volume
  // par web/tools/unity-publish.mjs, fichiers à empreinte servis avec un cache définitif).
  function at(name) {
    if (name.charAt(0) === "/") return name;
    return name.indexOf("assets/") === 0 ? "/" + name : "Build/" + name;
  }

  // « ?build=/assets/unity-hub-<empreinte>.json » : la liste de la build publiée, un fichier du client que la page du
  // jeu désigne quand pts-site annonce la place ; toute autre valeur est ignorée. Sans elle : build.json, à côté.
  var listed = /[?&]build=([^&]+)/.exec(location.search);
  var list = "build.json";
  if (listed) {
    try {
      var wanted = decodeURIComponent(listed[1]);
      if (/^\/assets\/unity-hub-[A-Za-z0-9_-]+\.json$/.test(wanted)) list = wanted;
    } catch (e) {
      // adresse illisible : build.json
    }
  }


  // (6/12) fichiers de la build déjà téléchargés par la mise à jour (../maj.js, Cache Storage « pts-maj ») : Unity les lit
  // là, sans réseau ; sans maj.js ou sans copie en cache, les adresses restent celles du réseau
  // (26/12/2026) iPhone : le tas de la place réservé en une fois (maj.js, reserveHeap). 701 Mo relevés, sans changer d'une page à
  // l'autre ; avec marge, un seul pas de plus referait toute la mémoire.
  var HUB_HEAP = 896;
  var waited = false;
  var mobile = false;
  function majUrls(config, codeBytes) {
    if (window.ptsMobileData && window.ptsMobileData(config, codeBytes, HUB_HEAP)) {
      mobile = true;
      canvas.addEventListener("webglcontextlost", function () {
        fail("WebGL context lost");
      }, { once: true });
      return Promise.resolve();
    }
    if (typeof window.ptsMajUrl !== "function") return Promise.resolve();
    return Promise.all([
      // (11/12) données encore en cours dans la mise à jour : la barre avance avec elle, jusqu'à 80 %
      window.ptsMajUrl(config.dataUrl, undefined, function (f) {
        waited = true;
        progress(f * 0.8);
      }),
      window.ptsMajUrl(config.codeUrl, "application/wasm"),
      window.ptsMajUrl(config.frameworkUrl, "text/javascript"),
    ]).then(function (u) {
      config.dataUrl = u[0];
      config.codeUrl = u[1];
      config.frameworkUrl = u[2];
    });
  }

  // Paquets de scènes (build.bundles : scene -> fichier) + paquet commun partagé inter-builds (pts-common).
  var COMMON_CACHE = "pts-common";
  var SCENES_CACHE = "pts-hub-scenes";
  var SCENES_KEPT = 8;

  function bundleUrl(name) {
    var path = name.charAt(0) === "/" ? name : name.indexOf("assets/") === 0 ? "/" + name : name;
    return new URL(path, location.href).href;
  }

  function isCommonBundle(url) {
    return !!(commonUrl && url === commonUrl);
  }

  function isSceneBundle(url) {
    for (var id in bundleScenes) if (id !== "common" && bundleScenes[id] === url) return true;
    return false;
  }

  function trimCommon(cache) {
    return cache.keys().then(function (reqs) {
      return Promise.all(reqs.map(function (r) { return r.url !== commonUrl ? cache.delete(r) : Promise.resolve(); }));
    });
  }

  function trimScenes(cache) {
    return cache.keys().then(function (requests) {
      return Promise.all(requests.map(function (req) {
        return cache.match(req).then(function (res) {
          return { req: req, at: Number((res && res.headers.get("X-Pts-Stored")) || 0), current: isSceneBundle(req.url) };
        });
      })).then(function (rows) {
        var stale = rows.filter(function (r) { return !r.current; });
        var kept = rows.filter(function (r) { return r.current; }).sort(function (a, b) { return b.at - a.at; });
        var gone = stale.concat(kept.slice(SCENES_KEPT));
        return Promise.all(gone.map(function (r) { return cache.delete(r.req); }));
      });
    });
  }

  function keepScenes(mod) {
    // Le module Unity appelle aussi cette fonction directement pendant son démarrage.
    if (mobile) return;
    if (!mod || mod._ptsKeepScenes) return;
    var original = mod.cachedFetch;
    if (typeof original !== "function" || typeof mod.readBodyWithProgress !== "function" || !window.caches) return;
    mod._ptsKeepScenes = true;
    mod.cachedFetch = function (url, init) {
      var href = typeof url === "string" ? url : url && url.url;
      var common = isCommonBundle(href);
      if ((!common && !isSceneBundle(href)) || (init && init.method && init.method !== "GET")) return original.apply(this, arguments);
      var onProgress = (init && init.onProgress) || function () {};
      var streaming = !!(init && init.enableStreamingDownload);
      var opened = caches.open(common ? COMMON_CACHE : SCENES_CACHE);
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
                    return cache.put(href, copy).then(function () { return common ? trimCommon(cache) : trimScenes(cache); });
                  })
                  .catch(function (err) { console.warn("hub : paquet non gardé en cache (" + err + ")"); });
              }
              return read;
            });
          });
        });
    };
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
          bundleScenes[id] = u;
          if (id === "common") commonUrl = u;
        });
        window.ptsBridge.bundles = bundleScenes;
      }
      return loadScript(at(build.loader)).then(function () {
        if (typeof window.createUnityInstance !== "function") throw new Error("chargeur d'Unity illisible : " + build.loader);
        var config = {
          dataUrl: at(build.data),
          frameworkUrl: at(build.framework),
          codeUrl: at(build.code),
          streamingAssetsUrl: "StreamingAssets",
          companyName: build.companyName || "PACK TA SMALL",
          productName: build.productName || "WebHub",
          productVersion: build.productVersion || "0",
          // même plafond que le lecteur de combat et que le client web (MAX_PIXEL_RATIO de fight/renderer.ts) ; réglée
          // ensuite par observe() selon la marge de la carte graphique
          devicePixelRatio: scale,
          // cadence plafonnée vers 60 images/s et mesure des images (voir « Cadence et résolution »)
          preMainLoop: beforeFrame,
          postMainLoop: afterFrame,
          // fichiers servis depuis pts-maj (maj.js) : sautent UnityCache (zéro duplication) ; sinon cache d'Unity
          cacheControl: function (url) {
            if (typeof window.ptsMajHas === "function" && window.ptsMajHas(url)) return "no-store";
            if (isCommonBundle(url) || isSceneBundle(url)) return "no-store";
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
        return majUrls(config, build.fileBytes && build.fileBytes.code).then(function () {
          return window.createUnityInstance(canvas, config, function (value) {
          // la fin du chargement n'est annoncée qu'avec « ready » (place affichée) : 99 % au plus d'ici là ; après
          // l'attente de la mise à jour, la lecture du cache fait les 20 % restants
          progress(Math.min(waited ? 0.8 + value * 0.2 : value, 0.99));
        });
        });
      });
    })
    .then(function (made) {
      instance = made;
      // Sur téléphone, maj.js garde le port par blocs. Ne pas dupliquer la scène entière.
      if (!mobile) keepScenes(made.Module);
      created = performance.now();
      window.unityInstance = made;
      flush();
    })
    .catch(fail);
})();
