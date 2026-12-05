"use strict";

const fs = require("node:fs");
const path = require("node:path");

const VENDOR_SCRIPT_PATH = path.join(__dirname, "vendor", "youtube.response.js");
const STATE_FILE_PATH = path.join(__dirname, "state.json");

const AD_BLOCK_PATTERNS = [
  /^https?:\/\/(www|s|m)\.youtube\.com\/api\/stats\/ads/i,
  /^https?:\/\/(www|s|m)\.youtube\.com\/(pagead|ptracking)/i,
  /^https?:\/\/s\.youtube\.com\/api\/stats\/qoe\?.*adcontext/i,
];

const PATCH_API_PATH_RE =
  /^\/youtubei\/v1\/(browse|next|player|search|reel\/reel_watch_sequence|guide|account\/get_setting|get_watch|config|log_event)(\?|$)/i;

const HOT_CONFIG_PATH_RE = /^\/youtubei\/v1\/(log_event|config)(\?|$)/i;

const CONFIG_STORE_KEY = "YouTubeConfig";

const CTIER_RE = /^(https?:\/\/[\w-]+\.googlevideo\.com\/(?!dclk_video_ads).+?)&ctier=L(&.+?),ctier,(.+)$/i;

const JSON_AD_KEYS = new Set([
  "adPlacements",
  "adSlots",
  "playerAds",
  "adBreakHeartbeatParams",
]);

const JSON_AD_RENDERER_KEYS = new Set([
  "adSlotRenderer",
  "promotedSparklesWebRenderer",
  "promotedSparklesTextSearchRenderer",
  "bannerPromoRenderer",
  "displayAdRenderer",
  "inFeedAdLayoutRenderer",
  "statementBannerRenderer",
  "mealbarPromoRenderer",
  "brandVideoSingletonRenderer",
  "carouselAdRenderer",
]);

function loadPersistentStore() {
  const store = new Map();
  try {
    if (fs.existsSync(STATE_FILE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE_PATH, "utf8"));
      for (const [k, v] of Object.entries(raw)) {
        store.set(k, String(v));
      }
    }
  } catch {}

  let flushTimer = null;
  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      try {
        const obj = Object.fromEntries(store.entries());
        fs.writeFileSync(STATE_FILE_PATH, JSON.stringify(obj, null, 2), "utf8");
      } catch {}
    }, 1000);
    if (flushTimer.unref) flushTimer.unref();
  }

  return {
    read(key) {
      return store.has(key) ? store.get(key) : null;
    },
    write(value, key) {
      store.set(key, String(value));
      scheduleFlush();
      return true;
    },
  };
}

function stripJsonAds(node, depth = 0) {
  if (depth > 40 || node == null || typeof node !== "object") return false;
  let changed = false;

  if (Array.isArray(node)) {
    for (let i = node.length - 1; i >= 0; i--) {
      const item = node[i];
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const keys = Object.keys(item);
        if (keys.some((k) => JSON_AD_RENDERER_KEYS.has(k))) {
          node.splice(i, 1);
          changed = true;
          continue;
        }
        if (item.richItemRenderer?.content) {
          const contentKeys = Object.keys(item.richItemRenderer.content);
          if (contentKeys.some((k) => JSON_AD_RENDERER_KEYS.has(k))) {
            node.splice(i, 1);
            changed = true;
            continue;
          }
        }
      }
      if (stripJsonAds(item, depth + 1)) changed = true;
    }
    return changed;
  }

  for (const key of Object.keys(node)) {
    if (JSON_AD_KEYS.has(key)) {
      delete node[key];
      changed = true;
      continue;
    }
    if (stripJsonAds(node[key], depth + 1)) {
      changed = true;
    }
  }
  return changed;
}

function createYouTubePatcher(cfg) {
  if (!fs.existsSync(VENDOR_SCRIPT_PATH)) {
    throw new Error(`Missing vendored script: ${VENDOR_SCRIPT_PATH}`);
  }
  const scriptSource = fs.readFileSync(VENDOR_SCRIPT_PATH, "utf8");
  const compiledRunner = new Function(
    "$request",
    "$response",
    "$done",
    "$argument",
    "$persistentStore",
    "$notification",
    "$httpClient",
    "console",
    scriptSource
  );

  const persistentStore = loadPersistentStore();
  const argumentStr = JSON.stringify(cfg.scriptArgs || {});
  const scriptConsole = {
    log: (...args) => {
      const msg = args.map(String).join(" ");
      if (cfg.scriptArgs?.debug) {
        console.log("[Maasea]", msg);
      } else if (/Error|TypeError|RangeError|SyntaxError/i.test(msg)) {
        console.error("[Maasea/ERR]", msg);
      }
    },
    warn: (...args) => {
      if (cfg.scriptArgs?.debug) console.warn("[Maasea]", ...args);
    },
    error: (...args) => console.error("[Maasea]", ...args),
  };

  const notification = {
    post(title, subtitle, body) {
      console.log(`[Maasea/Notify] ${title} | ${subtitle} | ${body}`);
    },
  };

  const httpClient = {
    get(_opts, cb) {
      if (typeof cb === "function") cb("offline-shim", { status: 503, headers: {} }, "");
    },
    post(_opts, cb) {
      if (typeof cb === "function") cb("offline-shim", { status: 503, headers: {} }, "");
    },
  };

  function isBlockedAdUrl(fullUrl) {
    return AD_BLOCK_PATTERNS.some((re) => re.test(fullUrl));
  }

  function isOnesieInitPlayback(method, host, pathAndQuery) {
    // Support legacy 2-arg call (host, pathAndQuery) as well as (method, host, pathAndQuery)
    let m = method;
    let h = host;
    let p = pathAndQuery;
    if (p === undefined) {
      m = "POST";
      h = method;
      p = host;
    }
    if (String(m || "").toUpperCase() !== "POST") return false;
    if (!h.endsWith(".googlevideo.com")) return false;
    return /^\/initplayback(\?|$)/i.test(p);
  }

  function getPlatformKey(reqHeaders) {
    const ua = String(reqHeaders?.["user-agent"] || reqHeaders?.["User-Agent"] || "");
    return ua.includes("music") ? "youtubeMusic" : "youtube";
  }

  function getOnesieConfig(platformKey) {
    const raw = persistentStore.read(CONFIG_STORE_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      const entry = parsed?.[platformKey];
      if (!entry || typeof entry.clientKey !== "string" || typeof entry.encryptKey !== "string") {
        return null;
      }
      const clientKey = Buffer.from(entry.clientKey, "base64");
      const encryptKey = Buffer.from(entry.encryptKey, "base64");
      if (clientKey.length < 32 || encryptKey.length === 0) return null;
      return { clientKey, encryptKey };
    } catch {
      return null;
    }
  }

  function clearOnesieConfig(platformKey) {
    const raw = persistentStore.read(CONFIG_STORE_KEY);
    if (!raw) return false;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed[platformKey]) {
        delete parsed[platformKey];
        persistentStore.write(JSON.stringify(parsed), CONFIG_STORE_KEY);
        return true;
      }
    } catch {}
    return false;
  }

  function shouldStripHotHash(pathAndQuery, reqHeaders) {
    if (!HOT_CONFIG_PATH_RE.test(pathAndQuery)) return false;
    const platformKey = getPlatformKey(reqHeaders);
    return !getOnesieConfig(platformKey);
  }

  function patchWatchPayload(watchBuf, reqHeaders) {
    return patchProtobuf({
      url: "https://youtubei.googleapis.com/youtubei/v1/get_watch",
      reqHeaders: reqHeaders || {},
      status: 200,
      respHeaders: { "content-type": "application/x-protobuf" },
      bodyBuffer: watchBuf,
    });
  }

  function patchPlayerPayload(playerBuf, reqHeaders) {
    return patchProtobuf({
      url: "https://youtubei.googleapis.com/youtubei/v1/player",
      reqHeaders: reqHeaders || {},
      status: 200,
      respHeaders: { "content-type": "application/x-protobuf" },
      bodyBuffer: playerBuf,
    });
  }

  function patchNextPayload(nextBuf, reqHeaders) {
    return patchProtobuf({
      url: "https://youtubei.googleapis.com/youtubei/v1/next",
      reqHeaders: reqHeaders || {},
      status: 200,
      respHeaders: { "content-type": "application/x-protobuf" },
      bodyBuffer: nextBuf,
    });
  }

  function rewriteCtierUrl(fullUrl) {
    const m = fullUrl.match(CTIER_RE);
    if (!m) return null;
    return `${m[1]}${m[2]}${m[3]}`;
  }

  function isPatchableApiPath(pathAndQuery) {
    return PATCH_API_PATH_RE.test(pathAndQuery);
  }

  function patchProtobuf({ url, reqHeaders, status, respHeaders, bodyBuffer }) {
    let result = null;
    const safeReqHeaders = {
      "user-agent": "",
      ...reqHeaders,
    };

    const $request = {
      url,
      method: "POST",
      headers: safeReqHeaders,
    };
    const $response = {
      status,
      headers: respHeaders,
      body: new Uint8Array(bodyBuffer.buffer, bodyBuffer.byteOffset, bodyBuffer.byteLength),
    };
    const $done = (out) => {
      result = out || {};
    };

    compiledRunner(
      $request,
      $response,
      $done,
      argumentStr,
      persistentStore,
      notification,
      httpClient,
      scriptConsole
    );

    const outBody = result?.response?.body ?? result?.body;
    if (outBody instanceof Uint8Array && outBody.byteLength > 0) {
      return {
        modified: true,
        body: Buffer.from(outBody.buffer, outBody.byteOffset, outBody.byteLength),
        engine: "maasea-pb",
      };
    }

    return { modified: false, body: bodyBuffer, engine: "maasea-pb-noop" };
  }

  function patchJson(bodyBuffer) {
    const text = bodyBuffer.toString("utf8");
    const parsed = JSON.parse(text);
    const changed = stripJsonAds(parsed);
    if (!changed) {
      return { modified: false, body: bodyBuffer, engine: "json-noop" };
    }
    return {
      modified: true,
      body: Buffer.from(JSON.stringify(parsed), "utf8"),
      engine: "json-strip",
    };
  }

  function patchResponse({ url, reqHeaders, status, respHeaders, bodyBuffer }) {
    if (!bodyBuffer || bodyBuffer.length === 0) {
      return { modified: false, body: bodyBuffer, engine: "empty" };
    }
    const ct = String(respHeaders["content-type"] || "").toLowerCase();

    if (ct.includes("application/x-protobuf") || ct.includes("application/octet-stream")) {
      return patchProtobuf({ url, reqHeaders, status, respHeaders, bodyBuffer });
    }
    if (ct.includes("application/json")) {
      return patchJson(bodyBuffer);
    }

    return { modified: false, body: bodyBuffer, engine: "pass" };
  }

  return {
    isBlockedAdUrl,
    isOnesieInitPlayback,
    getPlatformKey,
    getOnesieConfig,
    clearOnesieConfig,
    shouldStripHotHash,
    patchWatchPayload,
    patchPlayerPayload,
    patchNextPayload,
    rewriteCtierUrl,
    isPatchableApiPath,
    patchResponse,
  };
}

module.exports = { createYouTubePatcher };
