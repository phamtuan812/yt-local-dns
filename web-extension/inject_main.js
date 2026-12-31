(() => {
  "use strict";

  const CFG_EVENT = "ytp-local-config";
  const READY_EVENT = "ytp-local-ready";
  const STAT_EVENT = "ytp-local-stat";
  const SB_REQ_EVENT = "ytp-local-sb-req";
  const SB_RES_EVENT = "ytp-local-sb-res";

  const state = {
    adblock: true,
    backgroundPlay: true,
    pipButton: true,
    hideShorts: false,
    autoSkip: true,
    premiumBranding: true,
    autoMaxQuality: true,
    sponsorBlock: true,
  };

  function isMusicHost() {
    try {
      return /(^|\.)music\.youtube\.com$/i.test(window.location?.hostname || "");
    } catch {
      return false;
    }
  }

  function isMobileHost() {
    try {
      return /(^|\.)m\.youtube\.com$/i.test(window.location?.hostname || "");
    } catch {
      return false;
    }
  }

  function isMusicContext(url) {
    if (isMusicHost()) return true;
    return typeof url === "string" && /music\.youtube\.com/i.test(url);
  }

  window.addEventListener(CFG_EVENT, (ev) => {
    if (ev.detail && typeof ev.detail === "object") {
      Object.assign(state, ev.detail);
      hookYtcfg();
      syncPipButton();
      syncPremiumBranding();
    }
  });

  function reportBlocked(count = 1) {
    if (count <= 0) return;
    try {
      window.dispatchEvent(new CustomEvent(STAT_EVENT, { detail: { blocked: count } }));
    } catch {}
  }

  // ---------------------------------------------------------------------------
  // 0. Neutralize YouTube Anti-Adblock Experiment Flags & Patch Premium ytcfg
  // ---------------------------------------------------------------------------
  try {
    if (!window.adsbygoogle) {
      window.adsbygoogle = { loaded: true, push() {} };
    }
    window.google_ad_status = 1;
  } catch {}

  const PREMIUM_TRUE_FLAG_RE =
    /^(isPremium|isPremiumMember|hasPremium|hasYoutubePremium|hasYouTubePremium|isMusicPremium|hasMusicPremium|isUnlimitedUser|hasActiveSubscription|isSubscriber|is_subscriber|is_premium|is_premium_user|has_premium|web_premium_branding|music_web_enable_premium_branding|enable_premium_logo)$/i;

  const PREMIUM_FALSE_FLAG_RE =
    /^(showPremiumUpsell|isUpsellEligible|shouldShowUpsell|showGetPremium|show_premium_upsell|enable_premium_upsell|get_premium_promo|enable_upsell)$/i;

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

  function patchYtcfgPremium(cfgData) {
    if (!cfgData || typeof cfgData !== "object") return 0;
    let changes = 0;

    if (cfgData.IS_PREMIUM !== true) {
      cfgData.IS_PREMIUM = true;
      changes++;
    }
    if (cfgData.IS_SUBSCRIBER !== true) {
      cfgData.IS_SUBSCRIBER = true;
      changes++;
    }
    if (cfgData.HAS_PREMIUM !== true && "HAS_PREMIUM" in cfgData) {
      cfgData.HAS_PREMIUM = true;
      changes++;
    }

    const flags = cfgData.EXPERIMENT_FLAGS;
    if (flags && typeof flags === "object") {
      if (flags.is_premium_user !== true) {
        flags.is_premium_user = true;
        changes++;
      }
      if (flags.web_premium_branding !== true) {
        flags.web_premium_branding = true;
        changes++;
      }
      if (isMusicHost() && flags.music_web_enable_premium_branding !== true) {
        flags.music_web_enable_premium_branding = true;
        changes++;
      }
      for (const k of Object.keys(flags)) {
        if (typeof flags[k] !== "boolean") continue;
        if (PREMIUM_TRUE_FLAG_RE.test(k) && flags[k] !== true) {
          flags[k] = true;
          changes++;
        } else if (
          (PREMIUM_FALSE_FLAG_RE.test(k) ||
            /show_premium_upsell|premium_promo|get_premium_promo/i.test(k)) &&
          flags[k] !== false
        ) {
          flags[k] = false;
          changes++;
        }
      }
    }
    return changes;
  }

  function applyYtcfgPatches(ytcfg) {
    if (!ytcfg || typeof ytcfg !== "object") return;
    const data = ytcfg.data_;
    if (!data || typeof data !== "object") return;
    if (state.adblock && data.EXPERIMENT_FLAGS) {
      patchExperimentFlags(data.EXPERIMENT_FLAGS);
    }
    if (state.premiumBranding) {
      patchYtcfgPremium(data);
    }
  }

  function hookYtcfg() {
    const ytcfg = window.ytcfg;
    if (!ytcfg || typeof ytcfg !== "object") return;
    try {
      applyYtcfgPatches(ytcfg);
      if (typeof ytcfg.set === "function" && !ytcfg.__ytpSetHooked) {
        ytcfg.__ytpSetHooked = true;
        const origSet = ytcfg.set.bind(ytcfg);
        ytcfg.set = function patchedYtcfgSet() {
          const res = origSet.apply(this, arguments);
          try {
            applyYtcfgPatches(ytcfg);
          } catch {}
          return res;
        };
      }
    } catch {}
  }

  try {
    let currentYtcfg = window.ytcfg;
    if (currentYtcfg && typeof currentYtcfg === "object") {
      hookYtcfg();
    }
    Object.defineProperty(window, "ytcfg", {
      configurable: true,
      get() {
        return currentYtcfg;
      },
      set(val) {
        currentYtcfg = val;
        if (val && typeof val === "object") {
          hookYtcfg();
        }
      },
    });
  } catch {}

  // ---------------------------------------------------------------------------
  // 1. Recursive JSON Ad & Anti-Adblock Stripper (v1.1.0 preserved)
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
      if (Object.keys(popup).some((k) => AD_RENDERERS.has(k))) return true;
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

  // ---------------------------------------------------------------------------
  // 1b. Recursive JSON Premium Branding, Flags & Upsell Cleaner
  // ---------------------------------------------------------------------------
  const PREMIUM_UPSELL_RENDERERS = new Set([
    "mealbarPromoRenderer",
    "ypcPromotionRenderer",
    "ypcOffers",
    "offerModuleRenderer",
    "unlimitedOfferModuleRenderer",
    "upsellDialogRenderer",
    "unlimitedUserNotificationRenderer",
    "interstitialPromoRenderer",
    "fullWidthPortraitPromoRenderer",
    "commandWrapperPromoRenderer",
    "bannerPromoRenderer",
    "statementBannerRenderer",
    "primetimePromoRenderer",
  ]);

  const UPSELL_BROWSE_IDS = new Set([
    "SPunlimited",
    "FEunlimited",
    "FEmusic_premium",
    "FEpremium_landing",
  ]);

  const UPSELL_URL_RE = /(?:^|youtube\.com)\/(?:premium|music_premium)(?:[/?#]|$)/i;

  const UPSELL_TEXT_RE =
    /(?<!\p{L})(get youtube premium|try youtube premium|get music premium|try music premium|try premium|upgrade to premium|join youtube premium|join premium|buy youtube premium|get premium|mua youtube premium|dùng thử.*premium|dùng thử miễn phí|nâng cấp.*premium|nhận youtube premium|đăng ký.*premium)(?!\p{L})/iu;

  const UPSELL_WRAPPER_KEYS = [
    "guideEntryRenderer",
    "compactLinkRenderer",
    "toggleMenuServiceItemRenderer",
    "musicNavigationButtonRenderer",
    "pivotBarItemRenderer",
    "tabRenderer",
    "dismissableDialogRenderer",
    "backgroundPromoRenderer",
    "promoRenderer",
    "listItemViewModel",
  ];

  function extractText(val) {
    if (!val) return "";
    if (typeof val === "string") return val;
    if (typeof val !== "object") return "";
    if (typeof val.simpleText === "string") return val.simpleText;
    if (typeof val.content === "string") return val.content;
    if (Array.isArray(val.runs)) {
      return val.runs.map((r) => (r && typeof r.text === "string" ? r.text : "")).join("");
    }
    return "";
  }

  function hasUpsellEndpoint(obj) {
    if (!obj || typeof obj !== "object") return false;
    const candidates = [
      obj.navigationEndpoint,
      obj.serviceEndpoint,
      obj.endpoint,
      obj.onTap?.innertubeCommand,
      obj.rendererContext?.commandContext?.onTap?.innertubeCommand,
    ];
    for (const ep of candidates) {
      if (!ep || typeof ep !== "object") continue;
      if (ep.ypcGetOffersEndpoint || ep.ypcOffersEndpoint || ep.unlimitedCreateFamilyEndpoint) {
        return true;
      }
      const browseId = ep.browseEndpoint?.browseId;
      if (typeof browseId === "string" && (UPSELL_BROWSE_IDS.has(browseId) || browseId.startsWith("SPunlimited"))) {
        return true;
      }
      const webUrl =
        ep.commandMetadata?.webCommandMetadata?.url || ep.urlEndpoint?.url || "";
      if (typeof webUrl === "string" && UPSELL_URL_RE.test(webUrl)) {
        return true;
      }
    }
    const tabId = obj.tabIdentifier || obj.pivotIdentifier || obj.entryKey || "";
    if (typeof tabId === "string" && UPSELL_BROWSE_IDS.has(tabId)) {
      return true;
    }
    return false;
  }

  function hasUpsellText(obj) {
    if (!obj || typeof obj !== "object") return false;
    const fields = [
      obj.formattedTitle,
      obj.title,
      obj.label,
      obj.text,
      obj.headerText,
      obj.messageTitle,
      obj.promoText,
      obj.headline,
    ];
    for (const f of fields) {
      const txt = extractText(f).trim();
      if (txt && UPSELL_TEXT_RE.test(txt)) return true;
    }
    return false;
  }

  function isPremiumUpsellAction(item) {
    if (!item || typeof item !== "object") return false;
    const popup = item.openPopupAction?.popup || item.showDialogCommand?.panelLoadingStrategy;
    if (popup && typeof popup === "object") {
      if (Object.keys(popup).some((k) => PREMIUM_UPSELL_RENDERERS.has(k))) return true;
      if (popup.dismissableDialogRenderer && (hasUpsellEndpoint(popup.dismissableDialogRenderer) || hasUpsellText(popup.dismissableDialogRenderer))) {
        return true;
      }
    }
    return false;
  }

  function isPremiumUpsellItem(item) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    if (isPremiumUpsellAction(item)) return true;

    const keys = Object.keys(item);
    if (keys.some((k) => PREMIUM_UPSELL_RENDERERS.has(k))) return true;

    const richContent = item.richItemRenderer?.content;
    if (richContent && typeof richContent === "object") {
      if (Object.keys(richContent).some((k) => PREMIUM_UPSELL_RENDERERS.has(k))) return true;
    }

    for (const wk of UPSELL_WRAPPER_KEYS) {
      const inner = item[wk];
      if (!inner || typeof inner !== "object") continue;
      if (hasUpsellEndpoint(inner) || hasUpsellText(inner)) {
        return true;
      }
      // YouTube Music "Upgrade" nav tab
      if (
        (wk === "pivotBarItemRenderer" || wk === "tabRenderer") &&
        /^(upgrade|nâng cấp)$/i.test(extractText(inner.title).trim())
      ) {
        return true;
      }
    }

    // Direct unkeyed menu/guide item object
    if (
      (item.navigationEndpoint || item.serviceEndpoint) &&
      (item.formattedTitle || item.title) &&
      (hasUpsellEndpoint(item) || hasUpsellText(item))
    ) {
      return true;
    }

    return false;
  }

  function patchLogoRenderer(logoNode, targetIconType) {
    if (!logoNode || typeof logoNode !== "object") return 0;
    let changes = 0;

    if (logoNode.iconImage && typeof logoNode.iconImage === "object") {
      if (logoNode.iconImage.iconType !== targetIconType) {
        logoNode.iconImage.iconType = targetIconType;
        changes++;
      }
    } else {
      logoNode.iconImage = { iconType: targetIconType };
      changes++;
    }

    if (logoNode.lightThemeLogo && typeof logoNode.lightThemeLogo === "object") {
      if (logoNode.lightThemeLogo.iconType !== targetIconType) {
        logoNode.lightThemeLogo.iconType = targetIconType;
        changes++;
      }
    }
    if (logoNode.darkThemeLogo && typeof logoNode.darkThemeLogo === "object") {
      if (logoNode.darkThemeLogo.iconType !== targetIconType) {
        logoNode.darkThemeLogo.iconType = targetIconType;
        changes++;
      }
    }

    const currentTooltip = extractText(logoNode.tooltipText);
    if (currentTooltip !== "YouTube Premium") {
      if (logoNode.tooltipText && typeof logoNode.tooltipText === "object") {
        if (Array.isArray(logoNode.tooltipText.runs)) {
          logoNode.tooltipText.runs = [{ text: "YouTube Premium" }];
        } else {
          logoNode.tooltipText.simpleText = "YouTube Premium";
        }
      } else {
        logoNode.tooltipText = { runs: [{ text: "YouTube Premium" }] };
      }
      changes++;
    }

    return changes;
  }

  function patchPremiumObject(root, url = "") {
    if (!root || typeof root !== "object") return 0;
    let changes = 0;
    const seen = new WeakSet();
    const isMusic = isMusicContext(url);
    const targetLogo = isMusic ? "MUSIC_PREMIUM_LOGO" : "YOUTUBE_PREMIUM_LOGO";

    function walk(node, depth) {
      if (depth > 45 || !node || typeof node !== "object") return;
      if (seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          const item = node[i];
          if (isPremiumUpsellItem(item)) {
            node.splice(i, 1);
            changes++;
            continue;
          }
          walk(item, depth + 1);
          // Prune sections emptied by upsell removal
          if (item && typeof item === "object") {
            const sec = item.multiPageMenuSectionRenderer || item.guideSectionRenderer;
            if (sec && sec.__ytpEmptied) {
              node.splice(i, 1);
              changes++;
            }
          }
        }
        return;
      }

      // Logo renderers
      if (node.topbarLogoRenderer && typeof node.topbarLogoRenderer === "object") {
        changes += patchLogoRenderer(node.topbarLogoRenderer, targetLogo);
      }
      if (node.fusionTopbarLogoRenderer && typeof node.fusionTopbarLogoRenderer === "object") {
        changes += patchLogoRenderer(node.fusionTopbarLogoRenderer, targetLogo);
      }

      // Standalone logo iconType fields
      if (typeof node.iconType === "string") {
        if (
          node.iconType === "YOUTUBE_LOGO" ||
          node.iconType === "YOUTUBE_LOGO_2" ||
          node.iconType === "YOUTUBE_WORDMARK"
        ) {
          node.iconType = targetLogo;
          changes++;
        } else if (
          node.iconType === "MUSIC_LOGO" ||
          node.iconType === "YOUTUBE_MUSIC_LOGO"
        ) {
          node.iconType = "MUSIC_PREMIUM_LOGO";
          changes++;
        }
      }

      // Topbar / account menu Premium status flags
      if (
        node.desktopTopbarRenderer &&
        typeof node.desktopTopbarRenderer === "object" &&
        node.desktopTopbarRenderer.isPremium !== true
      ) {
        node.desktopTopbarRenderer.isPremium = true;
        changes++;
      }
      if (
        node.mobileTopbarRenderer &&
        typeof node.mobileTopbarRenderer === "object" &&
        node.mobileTopbarRenderer.isPremium !== true
      ) {
        node.mobileTopbarRenderer.isPremium = true;
        changes++;
      }
      if (
        node.activeAccountHeaderRenderer &&
        typeof node.activeAccountHeaderRenderer === "object" &&
        node.activeAccountHeaderRenderer.isPremium !== true
      ) {
        node.activeAccountHeaderRenderer.isPremium = true;
        changes++;
      }
      if (
        node.multiPageMenuRenderer &&
        typeof node.multiPageMenuRenderer === "object" &&
        node.multiPageMenuRenderer.isPremium !== true
      ) {
        node.multiPageMenuRenderer.isPremium = true;
        changes++;
      }

      // Player capability flags (backgroundable + miniplayer)
      if (node.playabilityStatus && typeof node.playabilityStatus === "object") {
        const bg = node.playabilityStatus.background?.backgroundPlayerRenderer;
        if (bg && typeof bg === "object" && bg.backgroundable !== true) {
          bg.backgroundable = true;
          changes++;
        }
        const mini = node.playabilityStatus.miniplayer?.miniplayerRenderer;
        if (mini && typeof mini === "object" && mini.playbackMode !== "PLAYBACK_MODE_ALLOW") {
          mini.playbackMode = "PLAYBACK_MODE_ALLOW";
          changes++;
        }
      }

      // Track whether section items become empty after upsell filtering
      const hadItems =
        Array.isArray(node.items) && node.items.length > 0;

      for (const key of Object.keys(node)) {
        if (PREMIUM_UPSELL_RENDERERS.has(key)) {
          delete node[key];
          changes++;
          continue;
        }
        const val = node[key];
        if (typeof val === "boolean") {
          if (PREMIUM_TRUE_FLAG_RE.test(key) && val !== true) {
            node[key] = true;
            changes++;
            continue;
          }
          if (PREMIUM_FALSE_FLAG_RE.test(key) && val !== false) {
            node[key] = false;
            changes++;
            continue;
          }
        }
        walk(val, depth + 1);
      }

      if (hadItems && Array.isArray(node.items) && node.items.length === 0) {
        Object.defineProperty(node, "__ytpEmptied", {
          value: true,
          enumerable: false,
          configurable: true,
        });
      }
    }

    walk(root, 0);

    // Ensure /youtubei/v1/config responses carry explicit Premium flag
    if (/\/youtubei\/v1\/config/i.test(url) && root.isPremium !== true) {
      root.isPremium = true;
      changes++;
    }

    return changes;
  }

  function processYouTubeJson(root, url = "") {
    if (!root || typeof root !== "object") return false;
    let modified = false;
    if (state.adblock) {
      if (cleanYouTubeObject(root) > 0) modified = true;
    }
    if (state.premiumBranding) {
      if (patchPremiumObject(root, url) > 0) modified = true;
    }
    return modified;
  }

  // Trap initial bootstrap globals before YouTube's player boots
  function trapGlobal(propName, hintUrl) {
    let current = window[propName];
    if (current && typeof current === "object") {
      try {
        processYouTubeJson(current, hintUrl);
      } catch {}
    }
    try {
      Object.defineProperty(window, propName, {
        configurable: true,
        get() {
          return current;
        },
        set(val) {
          if (val && typeof val === "object") {
            try {
              processYouTubeJson(val, hintUrl);
            } catch {}
          }
          current = val;
        },
      });
    } catch {}
  }

  trapGlobal("ytInitialPlayerResponse", "/youtubei/v1/player");
  trapGlobal("ytInitialData", "/youtubei/v1/browse");

  // ---------------------------------------------------------------------------
  // 2. Patch fetch() & XMLHttpRequest on /youtubei/v1/*
  // ---------------------------------------------------------------------------
  const TARGET_API_RE =
    /\/youtubei\/v1\/(player|next|browse|guide|config|search|get_watch|account\/account_menu|account\/get_setting|reel\/reel_watch_sequence)/i;

  if (typeof window.fetch === "function") {
    const origFetch = window.fetch;
    window.fetch = async function patchedFetch(input, init) {
      const url = typeof input === "string" ? input : input?.url || "";
      const resp = await origFetch.apply(this, arguments);

      if ((!state.adblock && !state.premiumBranding) || !TARGET_API_RE.test(url)) return resp;

      const ct = (resp.headers?.get("content-type") || "").toLowerCase();
      if (!ct.includes("application/json")) return resp;

      try {
        const cloned = resp.clone();
        const data = await cloned.json();
        const modified = processYouTubeJson(data, url);
        if (!modified) return resp;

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
  }

  if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype) {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function patchedOpen(method, url) {
      this.__ytpUrl = typeof url === "string" ? url : String(url || "");
      return origOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function patchedSend() {
      if (
        (state.adblock || state.premiumBranding) &&
        this.__ytpUrl &&
        TARGET_API_RE.test(this.__ytpUrl)
      ) {
        this.addEventListener("readystatechange", function onReady() {
          if (this.readyState !== 4 || this.status !== 200) return;
          const rt = this.responseType;
          if (rt && rt !== "text" && rt !== "json") return;
          try {
            const text = rt === "json" ? JSON.stringify(this.response) : this.responseText;
            if (!text || text[0] !== "{") return;
            const parsed = JSON.parse(text);
            const modified = processYouTubeJson(parsed, this.__ytpUrl);
            if (!modified) return;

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
  }

  // ---------------------------------------------------------------------------
  // 2b. Live DOM Masthead Logo Branding (Desktop, Mobile Web & YouTube Music)
  //     Pure createElement / createElementNS (100% Trusted Types safe — zero innerHTML)
  // ---------------------------------------------------------------------------
  const SVG_NS = "http://www.w3.org/2000/svg";

  function svgEl(tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        el.setAttribute(k, attrs[k]);
      }
    }
    return el;
  }

  function buildPremiumLogoEl(variant) {
    const wrap = document.createElement("span");
    wrap.className = `ytp-ext-premium-logo ytp-ext-premium-logo--${variant}`;
    wrap.setAttribute("data-ytp-ext-logo", variant);
    wrap.setAttribute("aria-hidden", "true");

    if (variant === "music") {
      const icon = svgEl("svg", {
        class: "ytp-ext-premium-icon ytp-ext-premium-icon--music",
        viewBox: "0 0 24 24",
        width: "24",
        height: "24",
        role: "img",
        "aria-hidden": "true",
      });
      icon.appendChild(svgEl("circle", { cx: "12", cy: "12", r: "12", fill: "#FF0000" }));
      icon.appendChild(
        svgEl("circle", {
          cx: "12",
          cy: "12",
          r: "7.2",
          fill: "none",
          stroke: "#FFFFFF",
          "stroke-width": "1.35",
        })
      );
      icon.appendChild(svgEl("polygon", { points: "10.1,8.5 16.0,12 10.1,15.5", fill: "#FFFFFF" }));
      wrap.appendChild(icon);

      const word = document.createElement("span");
      word.className = "ytp-ext-premium-wordmark ytp-ext-premium-wordmark--music";
      word.textContent = "Music";
      wrap.appendChild(word);

      const pill = document.createElement("span");
      pill.className = "ytp-ext-premium-pill";
      pill.textContent = "PREMIUM";
      wrap.appendChild(pill);
      return wrap;
    }

    const isMobile = variant === "mobile";
    const icon = svgEl("svg", {
      class: "ytp-ext-premium-icon",
      viewBox: "0 0 29 20",
      width: isMobile ? "26" : "29",
      height: isMobile ? "18" : "20",
      role: "img",
      "aria-hidden": "true",
    });
    icon.appendChild(
      svgEl("path", {
        d: "M27.9727 3.12324C27.6435 1.89323 26.6768 0.926623 25.4468 0.597366C23.2197 2.24288e-07 14.285 0 14.285 0C14.285 0 5.35042 2.24288e-07 3.12323 0.597366C1.89323 0.926623 0.926623 1.89323 0.597366 3.12324C2.24288e-07 5.35042 0 10 0 10C0 10 2.24288e-07 14.6496 0.597366 16.8768C0.926623 18.1068 1.89323 19.0734 3.12323 19.4026C5.35042 20 14.285 20 14.285 20C14.285 20 23.2197 20 25.4468 19.4026C26.6768 19.0734 27.6435 18.1068 27.9727 16.8768C28.5701 14.6496 28.5701 10 28.5701 10C28.5701 10 28.5677 5.35042 27.9727 3.12324Z",
        fill: "#FF0000",
      })
    );
    icon.appendChild(
      svgEl("path", {
        d: "M11.4253 14.2854L18.8477 10.0004L11.4253 5.71533V14.2854Z",
        fill: "#FFFFFF",
      })
    );
    wrap.appendChild(icon);

    const word = document.createElement("span");
    word.className = "ytp-ext-premium-wordmark";
    word.textContent = "Premium";
    wrap.appendChild(word);
    return wrap;
  }

  function mountPremiumLogo(renderer, host, variant, labelText) {
    if (!renderer || !host) return;
    let mounted = host.querySelector(".ytp-ext-premium-logo");
    if (
      mounted &&
      renderer.getAttribute("data-ytp-premium-branded") === "1" &&
      host.getAttribute("data-ytp-premium-logo-host") === "1"
    ) {
      if (host.getAttribute("title") !== labelText) {
        host.setAttribute("title", labelText);
      }
      return;
    }

    // Build and insert the replacement node BEFORE setting branded attributes
    // so the native logo is never hidden if DOM creation fails.
    if (!mounted) {
      const wrap = buildPremiumLogoEl(variant);
      const countryBadge = host.querySelector("#country-code, .country-code");
      if (countryBadge && countryBadge.parentNode === host) {
        host.insertBefore(wrap, countryBadge);
      } else {
        host.appendChild(wrap);
      }
      mounted = host.querySelector(".ytp-ext-premium-logo");
      if (!mounted) return;
    }

    if (!host.hasAttribute("data-ytp-orig-title")) {
      host.setAttribute("data-ytp-orig-title", host.getAttribute("title") ?? "");
    }
    if (!host.hasAttribute("data-ytp-orig-aria")) {
      host.setAttribute("data-ytp-orig-aria", host.getAttribute("aria-label") ?? "");
    }

    host.setAttribute("title", labelText);
    host.setAttribute("aria-label", labelText);
    host.setAttribute("data-ytp-premium-logo-host", "1");
    renderer.setAttribute("data-ytp-premium-branded", "1");
  }

  function revertPremiumBranding() {
    if (document.documentElement) {
      document.documentElement.classList.remove("ytp-ext-premium");
    }
    const logos = document.querySelectorAll(".ytp-ext-premium-logo");
    for (const el of logos) {
      try {
        el.remove();
      } catch {}
    }
    const hosts = document.querySelectorAll('[data-ytp-premium-logo-host="1"]');
    for (const host of hosts) {
      try {
        const origTitle = host.getAttribute("data-ytp-orig-title");
        if (origTitle) {
          host.setAttribute("title", origTitle);
        } else {
          host.removeAttribute("title");
        }
        const origAria = host.getAttribute("data-ytp-orig-aria");
        if (origAria) {
          host.setAttribute("aria-label", origAria);
        } else {
          host.removeAttribute("aria-label");
        }
        host.removeAttribute("data-ytp-orig-title");
        host.removeAttribute("data-ytp-orig-aria");
        host.removeAttribute("data-ytp-premium-logo-host");
      } catch {}
    }
    const renderers = document.querySelectorAll('[data-ytp-premium-branded="1"]');
    for (const r of renderers) {
      try {
        r.removeAttribute("data-ytp-premium-branded");
      } catch {}
    }
  }

  function syncPremiumBranding() {
    if (typeof document === "undefined" || !document.documentElement) return;
    if (!state.premiumBranding) {
      revertPremiumBranding();
      return;
    }

    if (!document.documentElement.classList.contains("ytp-ext-premium")) {
      document.documentElement.classList.add("ytp-ext-premium");
    }

    // 1. Desktop YouTube (www.youtube.com — masthead + slide-out guide drawer)
    const desktopRenderers = document.querySelectorAll("ytd-topbar-logo-renderer");
    for (const renderer of desktopRenderers) {
      const anchor =
        renderer.querySelector("a#logo") ||
        renderer.querySelector("a.yt-simple-endpoint") ||
        renderer.querySelector("a");
      if (anchor) {
        mountPremiumLogo(renderer, anchor, "desktop", "YouTube Premium");
      }
    }

    // 2. Mobile YouTube (m.youtube.com)
    const mobileRenderers = document.querySelectorAll("ytm-mobile-topbar-renderer");
    for (const renderer of mobileRenderers) {
      const host =
        renderer.querySelector("ytm-home-logo a") ||
        renderer.querySelector("ytm-home-logo button") ||
        renderer.querySelector("a.mobile-topbar-header-endpoint") ||
        renderer.querySelector("button.mobile-topbar-header-endpoint") ||
        renderer.querySelector("ytm-home-logo");
      if (host) {
        mountPremiumLogo(renderer, host, "mobile", "YouTube Premium");
      }
    }

    // 3. YouTube Music (music.youtube.com)
    const musicLogos = document.querySelectorAll("ytmusic-logo");
    if (musicLogos.length > 0) {
      for (const logoEl of musicLogos) {
        mountPremiumLogo(logoEl, logoEl, "music", "YouTube Music Premium");
      }
    } else if (isMusicHost()) {
      const navLinks = document.querySelectorAll(
        'ytmusic-nav-bar .left-content a[href="/"], ytmusic-nav-bar .left-content a.yt-simple-endpoint, ytmusic-nav-bar a.ytmusic-nav-bar'
      );
      for (const link of navLinks) {
        const navBar = link.closest("ytmusic-nav-bar") || link;
        mountPremiumLogo(navBar, link, "music", "YouTube Music Premium");
      }
    }
  }

  let premiumSyncScheduled = false;
  function schedulePremiumSync() {
    if (premiumSyncScheduled) return;
    premiumSyncScheduled = true;
    const run = () => {
      premiumSyncScheduled = false;
      try {
        syncPremiumBranding();
      } catch {}
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(run);
    } else {
      setTimeout(run, 16);
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Anti-Adblock Modal & Stuck Gray Backdrop Recovery (v1.1.0 preserved)
  // ---------------------------------------------------------------------------
  const UPSELL_DIALOG_SELECTOR =
    "yt-upsell-dialog-renderer, ytd-upsell-dialog-renderer, yt-mealbar-promo-renderer, ytd-mealbar-promo-renderer, ytmusic-mealbar-promo-renderer, ytd-interstitial-promo-renderer";

  function isHiddenByExtensionDialog(d) {
    if (d.querySelector("ytd-enforcement-message-view-model")) return true;
    if (state.premiumBranding && d.querySelector(UPSELL_DIALOG_SELECTOR)) return true;
    return false;
  }

  function hasVisibleLegitOverlay() {
    const dialogs = document.querySelectorAll(
      "tp-yt-paper-dialog, tp-yt-app-drawer[opened], yt-dialog-view-model"
    );
    for (const d of dialogs) {
      if (isHiddenByExtensionDialog(d)) continue;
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
    if (state.adblock) {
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
    }

    // Dismiss Premium upsell dialogs cleanly so they never leave a stuck gray backdrop
    if (state.premiumBranding) {
      let upsellDismissed = false;
      const upsellNodes = document.querySelectorAll(UPSELL_DIALOG_SELECTOR);
      for (const node of upsellNodes) {
        const dialog = node.closest("tp-yt-paper-dialog");
        if (dialog) {
          upsellDismissed = true;
          try {
            if (typeof dialog.close === "function") dialog.close();
            dialog.removeAttribute("opened");
            dialog.style.display = "none";
            dialog.style.pointerEvents = "none";
          } catch {}
        }
      }
      if (upsellDismissed && !hasVisibleLegitOverlay()) {
        clearStuckBackdrops();
        return;
      }
    }

    // Safety net: if a gray overlay backdrop is stuck open with NO visible dialog, clear it
    if (state.adblock || state.premiumBranding) {
      const activeBackdrops = document.querySelectorAll(
        "tp-yt-iron-overlay-backdrop.opened, tp-yt-iron-overlay-backdrop[opened]"
      );
      if (activeBackdrops.length > 0 && !hasVisibleLegitOverlay()) {
        clearStuckBackdrops();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Background Play & Anti-Idle Pause ("Continue watching?")
  // ---------------------------------------------------------------------------
  try {
    const origHiddenDesc =
      typeof Document !== "undefined"
        ? Object.getOwnPropertyDescriptor(Document.prototype, "hidden")
        : null;
    const origVisDesc =
      typeof Document !== "undefined"
        ? Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState")
        : null;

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

  // ---------------------------------------------------------------------------
  // 5b. Auto Max Quality (4K / 1440p / 1080p60) + SponsorBlock Auto-Skip
  // ---------------------------------------------------------------------------
  const QUALITY_PRIORITY = ["highres", "hd2160", "hd1440", "hd1080", "hd720"];
  let appliedQualityVideoId = "";
  let sbCurrentVideoId = "";
  let sbSegments = [];
  const sbSkippedKeys = new Set();
  const sbRequestedVideos = new Set();

  function getCurrentVideoId() {
    try {
      const player = document.querySelector("#movie_player");
      if (player && typeof player.getVideoData === "function") {
        const vd = player.getVideoData();
        if (vd && typeof vd.video_id === "string" && vd.video_id.length === 11) {
          return vd.video_id;
        }
      }
      const u = new URL(window.location?.href || "https://www.youtube.com/");
      const v = u.searchParams.get("v");
      if (v && v.length === 11) return v;
      const shortsMatch = u.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{11})/);
      if (shortsMatch) return shortsMatch[1];
    } catch {}
    return "";
  }

  function applyAutoMaxQuality() {
    if (!state.autoMaxQuality || isMusicHost()) return false;
    const vid = getCurrentVideoId();
    if (!vid || vid === appliedQualityVideoId) return false;
    const player = document.querySelector("#movie_player");
    if (!player || typeof player.getAvailableQualityLevels !== "function") return false;
    try {
      const levels = player.getAvailableQualityLevels();
      if (!Array.isArray(levels) || levels.length === 0) return false;
      const best = QUALITY_PRIORITY.find((q) => levels.includes(q)) || levels[0];
      if (!best || best === "auto") return false;
      if (typeof player.setPlaybackQualityRange === "function") {
        player.setPlaybackQualityRange(best, best);
      }
      if (typeof player.setPlaybackQuality === "function") {
        player.setPlaybackQuality(best);
      }
      appliedQualityVideoId = vid;
      return true;
    } catch {
      return false;
    }
  }

  function showSponsorBlockToast(category, undoTime) {
    try {
      const prev = document.querySelector(".ytp-ext-sb-toast");
      if (prev) prev.remove();
      const wrap = document.createElement("div");
      wrap.className = "ytp-ext-sb-toast";
      const label = document.createElement("span");
      const catNames = {
        sponsor: "đoạn tài trợ",
        selfpromo: "tự quảng bá",
        interaction: "nhắc like/subscribe",
        intro: "phần mở đầu",
        outro: "phần kết thúc",
      };
      label.textContent = `SponsorBlock: đã tua ${catNames[category] || category}`;
      wrap.appendChild(label);

      const undoBtn = document.createElement("button");
      undoBtn.type = "button";
      undoBtn.className = "ytp-ext-sb-undo";
      undoBtn.textContent = "Hoàn tác";
      undoBtn.addEventListener("click", () => {
        const video =
          document.querySelector("video.html5-main-video") || document.querySelector("video");
        if (video && Number.isFinite(undoTime)) {
          video.currentTime = Math.max(0, undoTime);
        }
        wrap.remove();
      });
      wrap.appendChild(undoBtn);

      (document.body || document.documentElement).appendChild(wrap);
      const t = setTimeout(() => {
        try {
          wrap.remove();
        } catch {}
      }, 4200);
      if (t && typeof t.unref === "function") t.unref();
    } catch {}
  }

  window.addEventListener(SB_RES_EVENT, (ev) => {
    const vid = String(ev.detail?.videoId || "");
    if (!vid || vid !== sbCurrentVideoId) return;
    sbSegments = Array.isArray(ev.detail?.segments) ? ev.detail.segments : [];
  });

  function tickSponsorBlock() {
    if (!state.sponsorBlock) return;
    const vid = getCurrentVideoId();
    if (!vid) return;

    if (vid !== sbCurrentVideoId) {
      sbCurrentVideoId = vid;
      sbSegments = [];
      sbSkippedKeys.clear();
      if (!sbRequestedVideos.has(vid)) {
        sbRequestedVideos.add(vid);
        if (sbRequestedVideos.size > 100) sbRequestedVideos.clear();
        try {
          window.dispatchEvent(new CustomEvent(SB_REQ_EVENT, { detail: { videoId: vid } }));
        } catch {}
      }
      return;
    }

    if (sbSegments.length === 0) return;
    const video =
      document.querySelector("video.html5-main-video") || document.querySelector("video");
    if (!video || video.paused || !Number.isFinite(video.currentTime)) return;

    const now = video.currentTime;
    for (let i = 0; i < sbSegments.length; i++) {
      const seg = sbSegments[i];
      if (!Array.isArray(seg) || seg.length < 2) continue;
      const [start, end, category] = seg;
      const key = `${vid}:${i}`;
      if (!sbSkippedKeys.has(key) && now >= start && now < end - 0.5) {
        sbSkippedKeys.add(key);
        try {
          video.currentTime = end;
          reportBlocked(1);
          showSponsorBlockToast(category || "sponsor", start);
        } catch {}
        break;
      }
    }
  }

  function tickPlayerGuard() {
    hookYtcfg();
    dismissEnforcementOverlay();
    applyAutoMaxQuality();
    tickSponsorBlock();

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

  const guardTimer = setInterval(tickPlayerGuard, 350);
  if (guardTimer && typeof guardTimer.unref === "function") {
    guardTimer.unref();
  }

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
    if (typeof document === "undefined") return;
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
    const pipSvg = svgEl("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
    pipSvg.appendChild(
      svgEl("path", {
        d: "M19 7h-8v6h8V7zm2-4H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H3V5h18v14z",
      })
    );
    btn.appendChild(pipSvg);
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

  for (const navEvt of ["yt-navigate-finish", "yt-page-data-updated", "popstate"]) {
    window.addEventListener(navEvt, () => {
      hookYtcfg();
      if (state.premiumBranding) schedulePremiumSync();
      if (state.pipButton) syncPipButton();
    });
  }

  function isOwnMutation(mutations) {
    if (!Array.isArray(mutations) || mutations.length === 0) return false;
    for (const m of mutations) {
      const target = m.target;
      if (
        target &&
        target.nodeType === 1 &&
        (target.classList?.contains("ytp-ext-premium-logo") ||
          target.classList?.contains("ytp-ext-pip-btn"))
      ) {
        continue;
      }
      if (m.addedNodes && m.addedNodes.length > 0) {
        let allOwn = true;
        for (const n of m.addedNodes) {
          if (
            !(
              n &&
              n.nodeType === 1 &&
              (n.classList?.contains("ytp-ext-premium-logo") ||
                n.classList?.contains("ytp-ext-pip-btn"))
            )
          ) {
            allOwn = false;
            break;
          }
        }
        if (allOwn && (!m.removedNodes || m.removedNodes.length === 0)) continue;
      }
      return false;
    }
    return true;
  }

  const uiObserver =
    typeof MutationObserver === "function"
      ? new MutationObserver((mutations) => {
          if (isOwnMutation(mutations)) return;
          hookYtcfg();
          dismissEnforcementOverlay();
          if (state.pipButton) syncPipButton();
          if (state.premiumBranding) schedulePremiumSync();
        })
      : null;

  function startObserver() {
    if (typeof document === "undefined" || !document.documentElement) return;
    hookYtcfg();
    dismissEnforcementOverlay();
    if (uiObserver) {
      uiObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
    syncPipButton();
    syncPremiumBranding();
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", startObserver, { once: true });
    } else {
      startObserver();
    }
  }

  try {
    window.dispatchEvent(new CustomEvent(READY_EVENT));
  } catch {}

  try {
    Object.defineProperty(window, "__ytpLocalExt", {
      configurable: true,
      enumerable: false,
      value: {
        state,
        cleanYouTubeObject,
        patchPremiumObject,
        processYouTubeJson,
        patchYtcfgPremium,
        syncPremiumBranding,
        revertPremiumBranding,
        applyAutoMaxQuality,
        tickSponsorBlock,
        TARGET_API_RE,
      },
    });
  } catch {}
})();
