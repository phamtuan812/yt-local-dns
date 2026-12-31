(() => {
  "use strict";

  const CFG_EVENT = "ytp-local-config";
  const READY_EVENT = "ytp-local-ready";
  const STAT_EVENT = "ytp-local-stat";
  const SB_REQ_EVENT = "ytp-local-sb-req";
  const SB_RES_EVENT = "ytp-local-sb-res";

  const DEFAULT_CFG = {
    adblock: true,
    backgroundPlay: true,
    pipButton: true,
    hideShorts: false,
    autoSkip: true,
    premiumBranding: true,
    autoMaxQuality: true,
    sponsorBlock: true,
  };

  let currentCfg = { ...DEFAULT_CFG };

  function applyConfig(cfg) {
    const merged = { ...DEFAULT_CFG, ...cfg };
    currentCfg = merged;
    if (document.documentElement) {
      document.documentElement.classList.toggle("ytp-ext-hide-shorts", !!merged.hideShorts);
      document.documentElement.classList.toggle("ytp-ext-premium", !!merged.premiumBranding);
    }
    window.dispatchEvent(new CustomEvent(CFG_EVENT, { detail: merged }));
  }

  if (document.documentElement) {
    document.documentElement.classList.add("ytp-ext-premium");
  }

  window.addEventListener(READY_EVENT, () => {
    window.dispatchEvent(new CustomEvent(CFG_EVENT, { detail: currentCfg }));
  });

  chrome.storage.local.get(DEFAULT_CFG, (res) => {
    applyConfig(res || DEFAULT_CFG);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    const next = {};
    let relevant = false;
    for (const k of Object.keys(DEFAULT_CFG)) {
      if (changes[k]) {
        next[k] = changes[k].newValue;
        relevant = true;
      }
    }
    if (relevant) {
      chrome.storage.local.get(DEFAULT_CFG, (res) => applyConfig(res || DEFAULT_CFG));
    }
  });

  let pendingCount = 0;
  let flushTimer = null;

  window.addEventListener(STAT_EVENT, (ev) => {
    const n = Number(ev.detail?.blocked || 0);
    if (n <= 0) return;
    pendingCount += n;
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      const add = pendingCount;
      pendingCount = 0;
      flushTimer = null;
      chrome.storage.local.get({ blockedCount: 0 }, (res) => {
        chrome.storage.local.set({ blockedCount: (res.blockedCount || 0) + add });
      });
    }, 600);
  });

  // Privacy-preserving SponsorBlock lookup in ISOLATED world (immune to youtube.com page CSP)
  const sbCache = new Map();
  const SB_CATEGORIES = JSON.stringify(["sponsor", "selfpromo", "interaction", "intro", "outro"]);

  async function sha256Prefix4(str) {
    const data = new TextEncoder().encode(str);
    const hash = await crypto.subtle.digest("SHA-256", data);
    const bytes = new Uint8Array(hash);
    return (
      bytes[0].toString(16).padStart(2, "0") +
      bytes[1].toString(16).padStart(2, "0")
    );
  }

  window.addEventListener(SB_REQ_EVENT, async (ev) => {
    const videoId = String(ev.detail?.videoId || "").trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return;
    if (!currentCfg.sponsorBlock) {
      window.dispatchEvent(new CustomEvent(SB_RES_EVENT, { detail: { videoId, segments: [] } }));
      return;
    }
    const cached = sbCache.get(videoId);
    if (cached && cached.expiresAt > Date.now()) {
      window.dispatchEvent(new CustomEvent(SB_RES_EVENT, { detail: { videoId, segments: cached.segments } }));
      return;
    }
    try {
      const prefix = await sha256Prefix4(videoId);
      const ctrl = typeof AbortController === "function" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 3500) : null;
      const resp = await fetch(
        `https://sponsor.ajay.app/api/skipSegments/${prefix}?categories=${encodeURIComponent(SB_CATEGORIES)}`,
        ctrl ? { signal: ctrl.signal } : undefined
      );
      if (timer) clearTimeout(timer);
      let segments = [];
      if (resp.ok) {
        const arr = await resp.json();
        const match = Array.isArray(arr) ? arr.find((x) => x && x.videoID === videoId) : null;
        if (match && Array.isArray(match.segments)) {
          segments = match.segments
            .filter((s) => Array.isArray(s.segment) && s.segment.length >= 2 && s.segment[1] > s.segment[0])
            .map((s) => [Number(s.segment[0]), Number(s.segment[1]), String(s.category || "sponsor")]);
        }
      }
      if (sbCache.size >= 200) {
        const first = sbCache.keys().next().value;
        if (first !== undefined) sbCache.delete(first);
      }
      sbCache.set(videoId, { segments, expiresAt: Date.now() + 600_000 });
      window.dispatchEvent(new CustomEvent(SB_RES_EVENT, { detail: { videoId, segments } }));
    } catch {
      window.dispatchEvent(new CustomEvent(SB_RES_EVENT, { detail: { videoId, segments: [] } }));
    }
  });
})();
