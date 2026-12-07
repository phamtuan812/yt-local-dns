/* Surrogate stub so YouTube adblock bait probes receive 200 OK instead of ERR_BLOCKED_BY_CLIENT */
(function () {
  if (typeof window !== "undefined") {
    if (!window.adsbygoogle) {
      window.adsbygoogle = { loaded: true, push: function () {} };
    }
    window.google_ad_status = 1;
  }
})();
