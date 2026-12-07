(() => {
  "use strict";

  const CFG_EVENT = "ytp-local-config";
  const STAT_EVENT = "ytp-local-stat";

  const state = {
    adblock: true,
    backgroundPlay: true,
    pipButton: true,
    hideShorts: false,
    autoSkip: true,
  };

  window.addEventListener(CFG_EVENT, (ev) => {
    if (ev.detail && typeof ev.detail === "object") {
      Object.assign(state, ev.detail);
      syncPipButton();
    }
  });

  function reportBlocked(count = 1) {
    if (count <= 0) return;
    try {
      window.dispatchEvent(new CustomEvent(STAT_EVENT, { detail: { blocked: count } }));
    } catch {}
  }

  // ---------------------------------------------------------------------------
  // 0. Neutralize YouTube Anti-Adblock Experiment Flags & Bait Globals
  // ---------------------------------------------------------------------------
  try {
    if (!window.adsbygoogle) {
      window.adsbygoogle = { loaded: true, push() {} };
    }
    window.google_ad_status = 1;
  } catch {}

  function patchExperimentFlags(flags) {
    if (!flags || typeof flags !== "object") return;
    for (const k of Object.keys(flags)) {
      if (
        /adblock|ad_blocker|enforcement_message|ab_det|ab_sig|allow_ab/i.test(k) &&
        typeof flags[k] === "boolean"
      ) {
        flags[k] = false;
      }
    }
  }

  function hookYtcfg() {
    const ytcfg = window.ytcfg;
    if (!ytcfg || ytcfg.__ytpHooked) return;
    ytcfg.__ytpHooked = true;
    try {
      if (ytcfg.data_?.EXPERIMENT_FLAGS) {
        patchExperimentFlags(ytcfg.data_.EXPERIMENT_FLAGS);
      }
      if (typeof ytcfg.set === "function") {
        const origSet = ytcfg.set.bind(ytcfg);
        ytcfg.set = function patchedYtcfgSet() {
          const res = origSet.apply(this, arguments);
          try {
            if (state.adblock && ytcfg.data_?.EXPERIMENT_FLAGS) {
              patchExperimentFlags(ytcfg.data_.EXPERIMENT_FLAGS);
            }
          } catch {}
          return res;
        };
      }
    } catch {}
  }

  // ---------------------------------------------------------------------------
  // 1. Recursive JSON Ad & Anti-Adblock Stripper
  // ---------------------------------------------------------------------------
  const AD_KEYS = new Set([
    "adPlacements",
    "adSlots",
    "playerAds",
    "adBreakHeartbeatParams",
    "adBreakParams",
    "adSafetyReason",
  ]);

  const AD_RENDERERS = new Set([
    "adSlotRenderer",
    "promotedSparklesWebRenderer",
    "promotedSparklesTextSearchRenderer",
    "bannerPromoRenderer",
    "displayAdRenderer",
    "inFeedAdLayoutRenderer",
    "statementBannerRenderer",
    "mealbarPromoRenderer",
    "brandVideoSingletonRenderer",
    "brandVideoShelfRenderer",
    "carouselAdRenderer",
    "enforcementMessageViewModel",
    "actionCompanionAdRenderer",
    "companionSlotRenderer",
  ]);

  function isEnforcementAction(item) {
    if (!item || typeof item !== "object") return false;
    const popup = item.openPopupAction?.popup || item.showDialogCommand?.panelLoadingStrategy;
    if (popup && typeof popup === "object") {
      if (popup.enforcementMessageViewModel) return true;
      if (popup.inlineContent?.dialogViewModel?.customContent?.enforcementMessageViewModel) return true;
    }
    if (item.enforcementMessageViewModel) return true;
    return false;
  }

  function cleanYouTubeObject(root) {
    let removed = 0;
    const seen = new WeakSet();

    function walk(node, depth) {
      if (depth > 40 || !node || typeof node !== "object") return;
      if (seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          const item = node[i];
          if (item && typeof item === "object" && !Array.isArray(item)) {
            if (isEnforcementAction(item)) {
              node.splice(i, 1);
              removed++;
              continue;
            }
            const keys = Object.keys(item);
            if (keys.some((k) => AD_RENDERERS.has(k))) {
              node.splice(i, 1);
              removed++;
              continue;
            }
            const richContent = item.richItemRenderer?.content;
            if (richContent && typeof richContent === "object") {
              if (Object.keys(richContent).some((k) => AD_RENDERERS.has(k))) {
                node.splice(i, 1);
                removed++;
                continue;
              }
            }
          }
          walk(item, depth + 1);
        }
        return;
      }

      // Remove anti-adblock modal inside auxiliaryUi.messageRenderers or errorScreen
      if (node.enforcementMessageViewModel) {
        delete node.enforcementMessageViewModel;
        removed++;
      }

      for (const key of Object.keys(node)) {
        if (AD_KEYS.has(key)) {
          delete node[key];
          removed++;
          continue;
        }
        if (AD_RENDERERS.has(key)) {
          delete node[key];
          removed++;
          continue;
        }
        walk(node[key], depth + 1);
      }
    }

    walk(root, 0);
    if (removed > 0) reportBlocked(removed);
    return removed;
  }

  // Trap initial bootstrap globals before YouTube's player boots
  function trapGlobal(propName) {
    let current = window[propName];
    if (current && typeof current === "object" && state.adblock) {
      cleanYouTubeObject(current);
    }
    try {
      Object.defineProperty(window, propName, {
        configurable: true,
        get() {
          return current;
        },
        set(val) {
          if (state.adblock && val && typeof val === "object") {
            try {
              cleanYouTubeObject(val);
            } catch {}
          }
          current = val;
        },
      });
    } catch {}
  }

  trapGlobal("ytInitialPlayerResponse");
  trapGlobal("ytInitialData");

  // ---------------------------------------------------------------------------
  // 2. Patch fetch() & XMLHttpRequest on /youtubei/v1/*
  // ---------------------------------------------------------------------------
  const TARGET_API_RE =
    /\/youtubei\/v1\/(player|next|browse|search|get_watch|reel\/reel_watch_sequence)/i;

  const origFetch = window.fetch;
  window.fetch = async function patchedFetch(input, init) {
    const url = typeof input === "string" ? input : input?.url || "";
    const resp = await origFetch.apply(this, arguments);

    if (!state.adblock || !TARGET_API_RE.test(url)) return resp;

    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("application/json")) return resp;

    try {
      const cloned = resp.clone();
      const data = await cloned.json();
      const removed = cleanYouTubeObject(data);
      if (removed === 0) return resp;

      const body = JSON.stringify(data);
      const headers = new Headers(resp.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      return new Response(body, {
        status: resp.status,
        statusText: resp.statusText,
        headers,
      });
    } catch {
      return resp;
    }
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function patchedOpen(method, url) {
    this.__ytpUrl = typeof url === "string" ? url : String(url || "");
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function patchedSend() {
    if (state.adblock && this.__ytpUrl && TARGET_API_RE.test(this.__ytpUrl)) {
      this.addEventListener("readystatechange", function onReady() {
        if (this.readyState !== 4 || this.status !== 200) return;
        const rt = this.responseType;
        if (rt && rt !== "text" && rt !== "json") return;
        try {
          const text = rt === "json" ? JSON.stringify(this.response) : this.responseText;
          if (!text || text[0] !== "{") return;
          const parsed = JSON.parse(text);
          const removed = cleanYouTubeObject(parsed);
          if (removed === 0) return;

          const patchedText = JSON.stringify(parsed);
          Object.defineProperty(this, "responseText", { configurable: true, value: patchedText });
          Object.defineProperty(this, "response", {
            configurable: true,
            value: rt === "json" ? parsed : patchedText,
          });
        } catch {}
      });
    }
    return origSend.apply(this, arguments);
  };

  // ---------------------------------------------------------------------------
  // 3. Anti-Adblock Modal & Stuck Gray Backdrop Recovery
  // ---------------------------------------------------------------------------
  function hasVisibleLegitOverlay() {
    const dialogs = document.querySelectorAll(
      "tp-yt-paper-dialog, tp-yt-app-drawer[opened], yt-dialog-view-model"
    );
    for (const d of dialogs) {
      if (d.querySelector("ytd-enforcement-message-view-model")) continue;
      if (d.tagName === "TP-YT-APP-DRAWER") return true;
      const cs = window.getComputedStyle(d);
      if (
        cs.display !== "none" &&
        cs.visibility !== "hidden" &&
        d.getAttribute("aria-hidden") !== "true" &&
        (d.hasAttribute("opened") || d.offsetHeight > 20)
      ) {
        return true;
      }
    }
    return false;
  }

  function clearStuckBackdrops() {
    const backdrops = document.querySelectorAll("tp-yt-iron-overlay-backdrop");
    for (const bd of backdrops) {
      try {
        bd.classList.remove("opened");
        bd.classList.add("ytp-ext-killed");
        bd.removeAttribute("opened");
        bd.style.display = "none";
        bd.style.pointerEvents = "none";
        if (typeof bd.close === "function") bd.close();
      } catch {}
    }
    if (document.body) {
      document.body.style.overflow = "";
      document.body.style.pointerEvents = "";
    }
    if (document.documentElement) {
      document.documentElement.style.overflow = "";
    }
  }

  function dismissEnforcementOverlay() {
    if (!state.adblock) return;
    let dismissed = false;

    const enfNodes = document.querySelectorAll("ytd-enforcement-message-view-model");
    for (const enf of enfNodes) {
      dismissed = true;
      const dialog = enf.closest("tp-yt-paper-dialog");
      if (dialog) {
        try {
          if (typeof dialog.close === "function") dialog.close();
          dialog.removeAttribute("opened");
          dialog.style.display = "none";
          dialog.style.pointerEvents = "none";
        } catch {}
      }
      try {
        enf.remove();
      } catch {}
    }

    if (dismissed) {
      clearStuckBackdrops();
      reportBlocked(1);
      // Resume video if enforcement dialog paused playback
      const video = document.querySelector("video.html5-main-video");
      if (video && video.paused && video.readyState >= 2) {
        video.play().catch(() => {});
      }
      return;
    }

    // Safety net: if a gray overlay backdrop is stuck open with NO visible dialog, clear it
    const activeBackdrops = document.querySelectorAll(
      "tp-yt-iron-overlay-backdrop.opened, tp-yt-iron-overlay-backdrop[opened]"
    );
    if (activeBackdrops.length > 0 && !hasVisibleLegitOverlay()) {
      clearStuckBackdrops();
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Background Play & Anti-Idle Pause ("Continue watching?")
  // ---------------------------------------------------------------------------
  try {
    const origHiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
    const origVisDesc = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");

    Object.defineProperty(document, "hidden", {
      configurable: true,
      get() {
        if (state.backgroundPlay) return false;
        return origHiddenDesc ? origHiddenDesc.get.call(document) : false;
      },
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get() {
        if (state.backgroundPlay) return "visible";
        return origVisDesc ? origVisDesc.get.call(document) : "visible";
      },
    });
  } catch {}

  for (const evtName of ["visibilitychange", "webkitvisibilitychange"]) {
    window.addEventListener(
      evtName,
      (ev) => {
        if (state.backgroundPlay) {
          ev.stopImmediatePropagation();
        }
      },
      true
    );
  }

  // ---------------------------------------------------------------------------
  // 5. SSAI Ad Fast-Skip Fallback + Anti-Idle Dialog Auto-Dismiss
  // ---------------------------------------------------------------------------
  let wasMutedBeforeAd = null;

  function tickPlayerGuard() {
    hookYtcfg();
    dismissEnforcementOverlay();

    if (state.adblock && state.autoSkip) {
      const player = document.querySelector("#movie_player");
      const video = document.querySelector("video.html5-main-video");
      if (player && video) {
        const isAd =
          player.classList.contains("ad-showing") ||
          player.classList.contains("ad-interrupting");

        if (isAd) {
          if (wasMutedBeforeAd === null) {
            wasMutedBeforeAd = video.muted;
          }
          video.muted = true;
          try {
            if (Number.isFinite(video.duration) && video.duration > 0 && video.duration < 3600) {
              video.currentTime = video.duration;
            }
          } catch {}
          const skipBtn = document.querySelector(
            ".ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern, button.ytp-ad-skip-button-slot"
          );
          if (skipBtn) {
            skipBtn.click();
            reportBlocked(1);
          }
        } else if (wasMutedBeforeAd !== null) {
          video.muted = wasMutedBeforeAd;
          wasMutedBeforeAd = null;
        }
      }
    }

    // Dismiss "Video paused. Continue watching?" idle dialog
    if (state.backgroundPlay) {
      const confirmBtn = document.querySelector(
        "yt-confirm-dialog-renderer #confirm-button button, ytmusic-you-there-renderer button"
      );
      if (confirmBtn && confirmBtn.offsetParent !== null) {
        confirmBtn.click();
      }
    }
  }

  setInterval(tickPlayerGuard, 350);

  // ---------------------------------------------------------------------------
  // 6. Picture-in-Picture Button + Alt+P Hotkey
  // ---------------------------------------------------------------------------
  async function togglePiP() {
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        return;
      }
      const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
      if (video && document.pictureInPictureEnabled) {
        video.disablePictureInPicture = false;
        await video.requestPictureInPicture();
      }
    } catch {}
  }

  function syncPipButton() {
    const existing = document.querySelector(".ytp-ext-pip-btn");
    if (!state.pipButton) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;

    const controls = document.querySelector(".ytp-right-controls");
    if (!controls) return;

    const btn = document.createElement("button");
    btn.className = "ytp-button ytp-ext-pip-btn";
    btn.title = "Picture-in-Picture (Alt+P)";
    btn.setAttribute("aria-label", "Picture-in-Picture");
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 7h-8v6h8V7zm2-4H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H3V5h18v14z"/></svg>';
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      togglePiP();
    });
    controls.prepend(btn);
  }

  window.addEventListener("keydown", (e) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "p") {
      e.preventDefault();
      togglePiP();
    }
  });

  const uiObserver = new MutationObserver(() => {
    hookYtcfg();
    dismissEnforcementOverlay();
    if (state.pipButton) syncPipButton();
  });

  function startObserver() {
    if (!document.documentElement) return;
    hookYtcfg();
    dismissEnforcementOverlay();
    uiObserver.observe(document.documentElement, { childList: true, subtree: true });
    syncPipButton();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startObserver, { once: true });
  } else {
    startObserver();
  }
})();
