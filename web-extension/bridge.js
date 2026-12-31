(() => {
  "use strict";

  const CFG_EVENT = "ytp-local-config";
  const READY_EVENT = "ytp-local-ready";
  const STAT_EVENT = "ytp-local-stat";

  const DEFAULT_CFG = {
    adblock: true,
    backgroundPlay: true,
    pipButton: true,
    hideShorts: false,
    autoSkip: true,
    premiumBranding: true,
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
})();
