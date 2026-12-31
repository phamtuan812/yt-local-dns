"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const http2 = require("node:http2");
const https = require("node:https");
const path = require("node:path");
const zlib = require("node:zlib");

const { createDnsServers, createUpstreamResolver } = require("./dns_server");
const { buildPortalHtml } = require("./portal");
const { createYouTubePatcher } = require("./yt_patcher");
const { createUmpStreamPatcher, extractOnesieEncryptedClientKey } = require("./yt_ump");

const BASE_DIR = __dirname;
const CONFIG_PATH = path.join(BASE_DIR, "config.json");
const CERTS_DIR = path.join(BASE_DIR, "certs");
const PROFILES_DIR = path.join(BASE_DIR, "profiles");

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "alt-svc",
  "http2-settings",
]);

function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  if (process.env.BIND_IP) cfg.bindIp = process.env.BIND_IP;
  if (process.env.PUBLIC_IP !== undefined) cfg.publicIp = process.env.PUBLIC_IP;
  if (process.env.DNS_PORT) cfg.dnsPort = Number(process.env.DNS_PORT);
  if (process.env.DOT_PORT) cfg.dotPort = Number(process.env.DOT_PORT);
  if (process.env.HTTPS_PORT) cfg.httpsPort = Number(process.env.HTTPS_PORT);
  if (process.env.PORTAL_PORT) cfg.portalPort = Number(process.env.PORTAL_PORT);
  if (process.env.ALLOW_PUBLIC_DNS === "1") cfg.allowPublicRecursiveDns = true;
  if (process.env.PORTAL_ADMIN_TOKEN !== undefined) {
    cfg.portalAdminToken = String(process.env.PORTAL_ADMIN_TOKEN);
  }
  if (process.env.SHOW_PREMIUM !== undefined) {
    cfg.scriptArgs = cfg.scriptArgs && typeof cfg.scriptArgs === "object" ? cfg.scriptArgs : {};
    cfg.scriptArgs.showPremium = !/^(0|false|off|no)$/i.test(String(process.env.SHOW_PREMIUM).trim());
  }
  cfg.advertiseIp = (cfg.publicIp && String(cfg.publicIp).trim()) || cfg.bindIp;
  if (!cfg.advertiseIp || cfg.advertiseIp === "0.0.0.0") {
    throw new Error("Set publicIp in config.json (or PUBLIC_IP env) when bindIp is 0.0.0.0");
  }
  return cfg;
}

function readStream(stream, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        stream.destroy();
        reject(new Error(`Payload exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(c);
    });
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

function decompressBody(buf, encoding) {
  if (!buf || buf.length === 0) return buf;
  const enc = String(encoding || "").toLowerCase().trim();
  if (!enc || enc === "identity") return buf;
  if (enc === "gzip" || enc === "x-gzip") return zlib.gunzipSync(buf);
  if (enc === "br") return zlib.brotliDecompressSync(buf);
  if (enc === "deflate") {
    try {
      return zlib.inflateSync(buf);
    } catch {
      return zlib.inflateRawSync(buf);
    }
  }
  return buf;
}

function acceptsEncoding(acceptHeader, token) {
  const raw = String(acceptHeader || "").toLowerCase();
  if (!raw) return false;
  for (const part of raw.split(",")) {
    const [enc, ...params] = part.trim().split(";").map((s) => s.trim());
    if (enc !== token) continue;
    const qParam = params.find((p) => p.startsWith("q="));
    if (qParam) {
      const q = Number.parseFloat(qParam.slice(2));
      if (Number.isFinite(q) && q <= 0) return false;
    }
    return true;
  }
  return false;
}

function compressBodyForClient(buf, acceptEncoding) {
  try {
    if (acceptsEncoding(acceptEncoding, "gzip") || acceptsEncoding(acceptEncoding, "x-gzip")) {
      return { body: zlib.gzipSync(buf), encoding: "gzip" };
    }
    if (acceptsEncoding(acceptEncoding, "br")) {
      return { body: zlib.brotliCompressSync(buf), encoding: "br" };
    }
    if (acceptsEncoding(acceptEncoding, "deflate")) {
      return { body: zlib.deflateSync(buf), encoding: "deflate" };
    }
  } catch {}
  return { body: buf, encoding: null };
}

function sanitizeResponseHeaders(rawHeaders, isHttp2) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (lower.startsWith(":")) continue;
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (isHttp2 && lower === "host") continue;
    out[lower] = v;
  }
  return out;
}

const SUPPORTED_ENCODINGS = new Set(["gzip", "x-gzip", "deflate", "br", "identity"]);

function clampAcceptEncoding(rawAccept) {
  const raw = Array.isArray(rawAccept) ? rawAccept.join(", ") : String(rawAccept || "");
  if (!raw.trim()) return "identity";

  const kept = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [encRaw, ...params] = trimmed.split(";").map((s) => s.trim());
    const enc = encRaw.toLowerCase();
    const qParam = params.find((p) => p.toLowerCase().startsWith("q="));
    if (qParam) {
      const q = Number.parseFloat(qParam.slice(2));
      if (Number.isFinite(q) && q <= 0) continue;
    }
    if (enc === "*") {
      return "gzip, deflate, br";
    }
    if (SUPPORTED_ENCODINGS.has(enc)) {
      kept.push(params.length ? `${enc};${params.join(";")}` : enc);
    }
  }
  return kept.length > 0 ? kept.join(", ") : "identity";
}

function sanitizeRequestHeaders(rawHeaders, host, clampEncoding) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (lower.startsWith(":")) continue;
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (lower === "content-length") continue;
    out[lower] = v;
  }
  out.host = host;
  if (clampEncoding) {
    out["accept-encoding"] = clampAcceptEncoding(out["accept-encoding"]);
  }
  return out;
}

function getRequestHost(req) {
  const raw = req.headers[":authority"] || req.headers.host || "";
  return String(raw).split(":")[0].toLowerCase();
}

async function main() {
  const cfg = loadConfig();

  const keyPath = path.join(CERTS_DIR, "server.key");
  const crtPath = path.join(CERTS_DIR, "server.crt");
  if (!fs.existsSync(keyPath) || !fs.existsSync(crtPath)) {
    console.error("[FATAL] Missing certs/server.key or certs/server.crt. Run: python gen_certs.py");
    process.exit(1);
  }

  const tlsOptions = {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(crtPath),
  };

  const stats = {
    startedAt: new Date().toISOString(),
    dnsQueries: 0,
    dnsHijacked: 0,
    dohQueries: 0,
    adUrlsBlocked: 0,
    onesieRejected: 0,
    umpPatched: 0,
    pbPatched: 0,
    jsonPatched: 0,
    htmlPatched: 0,
    premiumPatched: 0,
    sponsorBlockHits: 0,
    premiumBranding: true,
    proxiedRequests: 0,
    upstreamErrors: 0,
  };

  const patcher = createYouTubePatcher(cfg);
  stats.premiumBranding = patcher.getPremiumEnabled();
  const portalAdminToken = String(cfg.portalAdminToken || "").trim();

  // Privacy-preserving SponsorBlock SHA-256 4-char prefix cache (10-minute TTL, max 500 entries)
  const sbCache = new Map();
  const SB_CATEGORIES = JSON.stringify(["sponsor", "selfpromo", "interaction", "intro", "outro"]);

  function fetchSponsorBlockSegments(videoId) {
    const cleanId = String(videoId || "").trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(cleanId)) return Promise.resolve([]);
    const cached = sbCache.get(cleanId);
    if (cached && cached.expiresAt > Date.now()) {
      return Promise.resolve(cached.segments);
    }
    const prefix = crypto.createHash("sha256").update(cleanId).digest("hex").slice(0, 4);
    const apiPath = `/api/skipSegments/${prefix}?categories=${encodeURIComponent(SB_CATEGORIES)}`;
    return new Promise((resolve) => {
      const reqSb = https.request(
        {
          hostname: "sponsor.ajay.app",
          port: 443,
          path: apiPath,
          method: "GET",
          headers: { "user-agent": "yt-local-dns/1.3", accept: "application/json" },
          timeout: 3000,
        },
        (r) => {
          if (r.statusCode !== 200) {
            r.resume();
            sbCache.set(cleanId, { segments: [], expiresAt: Date.now() + 120_000 });
            resolve([]);
            return;
          }
          const chunks = [];
          r.on("data", (c) => chunks.push(c));
          r.on("end", () => {
            try {
              const arr = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              const match = Array.isArray(arr) ? arr.find((x) => x && x.videoID === cleanId) : null;
              const segs =
                match && Array.isArray(match.segments)
                  ? match.segments
                      .filter((s) => Array.isArray(s.segment) && s.segment.length >= 2 && s.segment[1] > s.segment[0])
                      .map((s) => [Number(s.segment[0]), Number(s.segment[1]), String(s.category || "sponsor")])
                  : [];
              if (sbCache.size >= 500) {
                const oldest = sbCache.keys().next().value;
                if (oldest !== undefined) sbCache.delete(oldest);
              }
              sbCache.set(cleanId, { segments: segs, expiresAt: Date.now() + 600_000 });
              resolve(segs);
            } catch {
              resolve([]);
            }
          });
        }
      );
      reqSb.on("timeout", () => {
        reqSb.destroy();
        resolve([]);
      });
      reqSb.on("error", () => resolve([]));
      reqSb.end();
    });
  }

  function getStatusSnapshot() {
    const showPremium = patcher.getPremiumEnabled();
    const premiumLogoIconType = patcher.getPremiumLogoIconType();
    const preferHighBitrate = patcher.getPreferHighBitrate();
    const sponsorBlock = patcher.getSponsorBlockEnabled();
    stats.premiumBranding = showPremium;
    return {
      ...stats,
      showPremium,
      premiumBranding: showPremium,
      premiumLogoIconType,
      preferHighBitrate,
      sponsorBlock,
      adminProtected: Boolean(portalAdminToken),
    };
  }
  const resolveRealIPv4 = createUpstreamResolver(cfg.upstreamDns);
  const dns = createDnsServers(cfg, tlsOptions, stats);
  const upstreamAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 10_000,
    maxSockets: 128,
    maxFreeSockets: 16,
  });

  const hijackSet = new Set(cfg.hijackDomains.map((d) => d.toLowerCase()));
  const hijackSuffixes = (cfg.hijackSuffixes || []).map((s) => "." + s.toLowerCase().replace(/^\./, ""));

  function isManagedHost(host) {
    if (hijackSet.has(host)) return true;
    return hijackSuffixes.some((suf) => host.endsWith(suf));
  }

  // MITM HTTPS + HTTP/2 + DoH server on port 443
  const mitmServer = http2.createSecureServer(
    {
      ...tlsOptions,
      allowHTTP1: true,
    },
    async (req, res) => {
      const isH2 = req.httpVersionMajor >= 2;
      const host = getRequestHost(req);
      const reqPath = req.url || "/";

      // 1. DoH endpoint (/dns-query)
      if (
        (host === cfg.dnsHostname.toLowerCase() ||
          host === cfg.bindIp ||
          host === cfg.advertiseIp ||
          host === "127.0.0.1") &&
        reqPath.startsWith("/dns-query")
      ) {
        try {
          stats.dohQueries++;
          let wireQuery = null;
          if (req.method === "POST") {
            wireQuery = await readStream(req, 4096);
          } else if (req.method === "GET") {
            const u = new URL(reqPath, `https://${host}`);
            const dnsParam = u.searchParams.get("dns");
            if (dnsParam) {
              wireQuery = Buffer.from(dnsParam, "base64url");
            }
          }
          if (!wireQuery || wireQuery.length < 12) {
            res.writeHead(400, { "content-type": "text/plain" });
            res.end("Bad DNS query");
            return;
          }
          const remoteIp = req.socket?.remoteAddress || "";
          const wireResp = await dns.handleWireQuery(wireQuery, "doh", remoteIp);
          res.writeHead(200, {
            "content-type": "application/dns-message",
            "content-length": String(wireResp.length),
            "cache-control": "no-store",
          });
          res.end(wireResp);
        } catch (err) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end(err.message);
        }
        return;
      }

      // Guard: only proxy hijacked YouTube / googlevideo hosts
      if (!isManagedHost(host)) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end(`YT-Local-DNS: host not managed (${host})`);
        return;
      }

      const fullUrl = `https://${host}${reqPath}`;

      // 1b. Same-origin SponsorBlock proxy for Web/Safari clients behind DNS (zero CORS/CSP issues)
      if (req.method === "GET" && patcher.isPatchableHtmlHost(host) && reqPath.startsWith("/__yt_local_sb")) {
        try {
          const u = new URL(reqPath, `https://${host}`);
          const vid = u.searchParams.get("v") || "";
          const segments = patcher.getSponsorBlockEnabled()
            ? await fetchSponsorBlockSegments(vid)
            : [];
          if (segments.length > 0) stats.sponsorBlockHits++;
          const payload = Buffer.from(JSON.stringify({ ok: true, segments }), "utf8");
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "content-length": String(payload.length),
            "cache-control": "private, max-age=300",
          });
          res.end(payload);
        } catch {
          const empty = Buffer.from('{"ok":false,"segments":[]}', "utf8");
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "content-length": String(empty.length),
          });
          res.end(empty);
        }
        return;
      }

      // 2a. Onesie / UMP POST /initplayback -> decrypt, patch & re-encrypt in-place when cached
      // clientKey/encryptKey matches (keeps gapless auto-next & background track switching alive).
      // Falls back to empty 200 (0B) only on cold start / key rotation so iOS falls back to v1/player.
      // Note: GET /initplayback?...&owc=yes warmup requests pass through untouched.
      if (patcher.isOnesieInitPlayback(req.method, host, reqPath)) {
        const sendEmptyFallback = (reason) => {
          stats.onesieRejected++;
          if (cfg.logRequests) {
            console.log(
              `[ONESIE->FALLBACK:${reason}] ${req.method} ${host}${reqPath.slice(0, 68)} -> 200 (0B)`
            );
          }
          if (!res.headersSent) {
            res.writeHead(200, { "content-type": "text/plain", "content-length": "0" });
          }
          if (!res.writableEnded) res.end();
        };

        try {
          const reqBody = await readStream(req);
          let inspectBody = reqBody;
          if (reqBody.length > 0 && req.headers["content-encoding"]) {
            try {
              inspectBody = decompressBody(reqBody, req.headers["content-encoding"]);
            } catch {}
          }

          const platformKey = patcher.getPlatformKey(req.headers);
          const onesieCfg = patcher.getOnesieConfig(platformKey);
          const reqClientKey = extractOnesieEncryptedClientKey(inspectBody);

          if (!reqClientKey) {
            sendEmptyFallback("no-key-in-req");
            return;
          }
          if (!onesieCfg) {
            sendEmptyFallback("await-hotconfig");
            return;
          }
          if (!reqClientKey.equals(onesieCfg.encryptKey)) {
            patcher.clearOnesieConfig(platformKey);
            sendEmptyFallback("key-rotated");
            return;
          }

          // Cached key matches: forward POST /initplayback and patch UMP in-place!
          stats.proxiedRequests++;
          const upstreamIp = await resolveRealIPv4(host);
          const outHeaders = sanitizeRequestHeaders(req.headers, host, false);
          outHeaders["accept-encoding"] = "identity";
          if (reqBody.length > 0) {
            outHeaders["content-length"] = String(reqBody.length);
          }

          const upReq = https.request(
            {
              host: upstreamIp,
              port: 443,
              servername: host,
              agent: upstreamAgent,
              method: req.method,
              path: reqPath,
              headers: outHeaders,
              rejectUnauthorized: true,
              timeout: 25_000,
            },
            (upRes) => {
              const statusCode = upRes.statusCode || 200;
              if (statusCode !== 200) {
                const cleanHdrs = sanitizeResponseHeaders(upRes.headers, isH2);
                if (!res.headersSent) res.writeHead(statusCode, cleanHdrs);
                upRes.pipe(res);
                return;
              }

              const cleanHdrs = sanitizeResponseHeaders(upRes.headers, isH2);
              delete cleanHdrs["content-length"];
              delete cleanHdrs["content-encoding"];

              const upEnc = String(upRes.headers["content-encoding"] || "").toLowerCase().trim();
              let srcStream = upRes;
              if (upEnc === "gzip" || upEnc === "x-gzip") {
                srcStream = upRes.pipe(zlib.createGunzip());
              } else if (upEnc === "br") {
                srcStream = upRes.pipe(zlib.createBrotliDecompress());
              } else if (upEnc === "deflate") {
                srcStream = upRes.pipe(zlib.createInflate());
              }

              let umpPremiumPatched = 0;
              const umpPatcher = createUmpStreamPatcher({
                clientKey: onesieCfg.clientKey,
                patchWatchFn: (watchBuf) => {
                  const r = patcher.patchWatchPayload(watchBuf, req.headers);
                  if (r?.premiumPatched) umpPremiumPatched++;
                  return r;
                },
                patchPlayerFn: (playerBuf) => {
                  const r = patcher.patchPlayerPayload(playerBuf, req.headers);
                  if (r?.premiumPatched) umpPremiumPatched++;
                  return r;
                },
                patchNextFn: (nextBuf) => {
                  const r = patcher.patchNextPayload(nextBuf, req.headers);
                  if (r?.premiumPatched) umpPremiumPatched++;
                  return r;
                },
              });

              let headersFlushed = false;
              let preFlushChunks = [];
              let preFlushBytes = 0;
              let failed = false;
              let clientAborted = false;

              const flushHeadersAndWrite = (buf) => {
                if (!headersFlushed) {
                  if (buf.length > 0) {
                    preFlushChunks.push(buf);
                    preFlushBytes += buf.length;
                  }
                  if (umpPatcher.shouldFlushHeaders() || preFlushBytes >= 2 * 1024 * 1024) {
                    headersFlushed = true;
                    if (!res.headersSent) res.writeHead(200, cleanHdrs);
                    let ok = true;
                    for (const c of preFlushChunks) {
                      if (!res.write(c)) ok = false;
                    }
                    preFlushChunks = [];
                    preFlushBytes = 0;
                    return ok;
                  }
                  return true;
                }
                return buf.length > 0 ? res.write(buf) : true;
              };

              const handleUmpError = (err) => {
                if (failed) return;
                failed = true;
                const isAbort =
                  clientAborted ||
                  res.destroyed ||
                  res.writableEnded ||
                  err?.message === "aborted" ||
                  err?.code === "ECONNRESET" ||
                  err?.code === "ERR_STREAM_PREMATURE_CLOSE";
                if (isAbort) {
                  upReq.destroy();
                  return;
                }
                console.error(`[UMP-ERR] ${host}${reqPath.slice(0, 60)}: ${err.message}`);
                if (/HMAC|decrypt|clientKey/i.test(String(err?.message || ""))) {
                  patcher.clearOnesieConfig(platformKey);
                }
                upReq.destroy();
                if (!headersFlushed && !res.headersSent) {
                  sendEmptyFallback("ump-err");
                } else if (!res.writableEnded) {
                  res.end();
                }
              };

              res.on("close", () => {
                if (!res.writableEnded) {
                  clientAborted = true;
                  upReq.destroy();
                }
              });

              srcStream.on("data", (chunk) => {
                if (failed) return;
                try {
                  const out = umpPatcher.push(chunk);
                  if (out.length > 0 && !flushHeadersAndWrite(out)) {
                    srcStream.pause();
                    res.once("drain", () => {
                      if (!failed) srcStream.resume();
                    });
                  }
                } catch (err) {
                  handleUmpError(err);
                }
              });

              srcStream.on("end", () => {
                if (failed) return;
                try {
                  const tail = umpPatcher.finish();
                  const st = umpPatcher.getStats();
                  if (!headersFlushed) {
                    headersFlushed = true;
                    const all = tail.length > 0 ? [...preFlushChunks, tail] : preFlushChunks;
                    const totalLen = all.reduce((sum, b) => sum + b.length, 0);
                    cleanHdrs["content-length"] = String(totalLen);
                    if (!res.headersSent) res.writeHead(200, cleanHdrs);
                    for (const c of all) res.write(c);
                    preFlushChunks = [];
                    preFlushBytes = 0;
                  } else if (tail.length > 0) {
                    res.write(tail);
                  }
                  if (!res.writableEnded) res.end();

                  if (st.patchedParts > 0) {
                    stats.umpPatched++;
                    stats.pbPatched++;
                  }
                  if (umpPremiumPatched > 0) {
                    stats.premiumPatched += umpPremiumPatched;
                  }
                  if (cfg.logRequests) {
                    const shapeInfo = st.shapes.length ? ` shapes=[${st.shapes.join(",")}]` : "";
                    const diagInfo =
                      st.patchedParts === 0
                        ? ` types=[${st.partTypes.join(",")}] hdrs=[${st.onesieHeaderTypes.join(",")}] enc=${st.encryptedSeen}${st.headerDataDiag?.length ? ` hdiag=[${st.headerDataDiag.join(",")}]` : ""}`
                        : "";
                    console.log(
                      `[UMP/PATCH] POST ${host}/initplayback parts=${st.patchedParts} ${st.totalRawBytes}B -> ${st.totalPatchedBytes}B${shapeInfo}${diagInfo}`
                    );
                  }
                } catch (err) {
                  handleUmpError(err);
                }
              });

              srcStream.on("error", handleUmpError);
            }
          );

          upReq.on("timeout", () => upReq.destroy(new Error("Upstream UMP timeout")));
          upReq.on("error", (err) => {
            if (res.destroyed || res.writableEnded) return;
            stats.upstreamErrors++;
            console.error(`[UMP-UPSTREAM-ERR] ${host}: ${err.message}`);
            if (!res.headersSent) {
              sendEmptyFallback("upstream-err");
            } else {
              res.end();
            }
          });
          res.on("close", () => {
            if (!res.writableEnded) upReq.destroy();
          });

          if (reqBody.length > 0) upReq.write(reqBody);
          upReq.end();
        } catch (err) {
          console.error(`[UMP-REQ-ERR] ${host}: ${err.message}`);
          sendEmptyFallback("req-err");
        }
        return;
      }

      // 2b. Strip &ctier=L ad flag via 302 redirect (YTNMS.module rule)
      const rewrittenCtier = patcher.rewriteCtierUrl(fullUrl);
      if (rewrittenCtier) {
        stats.adUrlsBlocked++;
        if (cfg.logRequests) {
          console.log(`[REWRITE/ctier] ${host} -> 302`);
        }
        res.writeHead(302, { location: rewrittenCtier, "content-length": "0" });
        res.end();
        return;
      }

      // 2c. Direct ad URL block rules (YTNMS.module)
      if (patcher.isBlockedAdUrl(fullUrl)) {
        stats.adUrlsBlocked++;
        if (cfg.logRequests) {
          console.log(`[BLOCK] ${req.method} ${host}${reqPath.slice(0, 80)}`);
        }
        res.writeHead(200, { "content-type": "text/plain", "content-length": "0" });
        res.end();
        return;
      }

      stats.proxiedRequests++;
      const isApiPatchTarget =
        host === "youtubei.googleapis.com" || host.endsWith(".youtube.com")
          ? patcher.isPatchableApiPath(reqPath)
          : false;
      const isHtmlCandidate =
        req.method === "GET" &&
        !isApiPatchTarget &&
        patcher.isPatchableHtmlHost(host) &&
        patcher.getPremiumEnabled();
      const clampEncoding = isApiPatchTarget || isHtmlCandidate;
      if (!isApiPatchTarget && host === "youtubei.googleapis.com" && cfg.logRequests) {
        console.log(`[API/unmatched] ${req.method} ${host}${reqPath.split("?")[0]}`);
      }

      try {
        const reqBody =
          req.method === "GET" || req.method === "HEAD"
            ? Buffer.alloc(0)
            : await readStream(req);

        const upstreamIp = await resolveRealIPv4(host);
        const outHeaders = sanitizeRequestHeaders(req.headers, host, clampEncoding);
        if (host === "youtubei.googleapis.com" && patcher.shouldStripHotHash(reqPath, req.headers)) {
          delete outHeaders["x-youtube-hot-hash-data"];
          if (cfg.logRequests) {
            console.log(`[HOTCONFIG/REFRESH] strip x-youtube-hot-hash-data on ${reqPath.split("?")[0]}`);
          }
        }
        if (reqBody.length > 0) {
          outHeaders["content-length"] = String(reqBody.length);
        }

        const upReq = https.request(
          {
            host: upstreamIp,
            port: 443,
            servername: host,
            agent: upstreamAgent,
            method: req.method,
            path: reqPath,
            headers: outHeaders,
            rejectUnauthorized: true,
            timeout: 25_000,
          },
          async (upRes) => {
            try {
              const statusCode = upRes.statusCode || 200;
              const respCt = String(upRes.headers["content-type"] || "").toLowerCase();
              const shouldBufferHtml =
                isHtmlCandidate &&
                patcher.getPremiumEnabled() &&
                statusCode === 200 &&
                respCt.includes("text/html");
              const shouldBuffer = isApiPatchTarget || shouldBufferHtml;

              if (!shouldBuffer) {
                const cleanHdrs = sanitizeResponseHeaders(upRes.headers, isH2);
                res.writeHead(statusCode, cleanHdrs);
                upRes.pipe(res);
                return;
              }

              const rawBody = await readStream(upRes);
              const contentEncoding = upRes.headers["content-encoding"] || "";
              let decodedBody = rawBody;
              let canRecompress = true;

              try {
                decodedBody = decompressBody(rawBody, contentEncoding);
              } catch (deErr) {
                canRecompress = false;
                console.error(`[DECOMPRESS] ${reqPath.slice(0, 60)}: ${deErr.message}`);
              }

              let patchRes = { modified: false, body: decodedBody, engine: "skip", premiumPatched: false };
              if (canRecompress && statusCode === 200) {
                try {
                  patchRes = patcher.patchResponse({
                    url: fullUrl,
                    reqHeaders: req.headers,
                    status: statusCode,
                    respHeaders: upRes.headers,
                    bodyBuffer: decodedBody,
                  });
                } catch (pErr) {
                  console.error(`[PATCH-ERR] ${reqPath.slice(0, 60)}: ${pErr.message}`);
                  patchRes = {
                    modified: false,
                    body: decodedBody,
                    engine: "err-fallback",
                    premiumPatched: false,
                  };
                }
              }

              const cleanHdrs = sanitizeResponseHeaders(upRes.headers, isH2);
              let finalBody = rawBody;

              if (patchRes.modified) {
                if (patchRes.engine === "maasea-pb" || patchRes.engine === "premium-pb") {
                  stats.pbPatched++;
                }
                if (patchRes.engine === "json-strip" || patchRes.engine === "json-premium") {
                  stats.jsonPatched++;
                }
                if (patchRes.engine === "html-premium") {
                  stats.htmlPatched++;
                }
                if (patchRes.premiumPatched) {
                  stats.premiumPatched++;
                }

                const compressed = compressBodyForClient(patchRes.body, req.headers["accept-encoding"]);
                finalBody = compressed.body;
                if (compressed.encoding) {
                  cleanHdrs["content-encoding"] = compressed.encoding;
                } else {
                  delete cleanHdrs["content-encoding"];
                }
                delete cleanHdrs["etag"];
                delete cleanHdrs["content-md5"];
                cleanHdrs["content-length"] = String(finalBody.length);
                if (cfg.logRequests) {
                  const premTag = patchRes.premiumPatched ? " +premium" : "";
                  console.log(
                    `[PATCH/${patchRes.engine}${premTag}] ${req.method} ${host}${reqPath.split("?")[0]} ${decodedBody.length}B -> ${patchRes.body.length}B`
                  );
                }
              } else {
                cleanHdrs["content-length"] = String(finalBody.length);
                if (cfg.logRequests) {
                  console.log(
                    `[PASS/${patchRes.engine}] ${req.method} ${host}${reqPath.split("?")[0]} (${rawBody.length}B)`
                  );
                }
              }

              if (!res.headersSent) {
                res.writeHead(statusCode, cleanHdrs);
              }
              res.end(finalBody);
            } catch (innerErr) {
              stats.upstreamErrors++;
              console.error(`[RESP-ERR] ${host}${reqPath.slice(0, 60)}: ${innerErr.message}`);
              if (!res.headersSent) {
                res.writeHead(502, { "content-type": "text/plain" });
              }
              if (!res.writableEnded) res.end("Bad Gateway");
            }
          }
        );

        upReq.on("timeout", () => {
          upReq.destroy(new Error("Upstream request timeout"));
        });

        upReq.on("error", (err) => {
          if (res.destroyed || req.destroyed) return;
          stats.upstreamErrors++;
          console.error(`[UPSTREAM-ERR] ${host}${reqPath.slice(0, 60)}: ${err.message}`);
          if (!res.headersSent) {
            res.writeHead(502, { "content-type": "text/plain" });
          }
          if (!res.writableEnded) res.end("Upstream error");
        });

        res.on("close", () => {
          if (!res.writableEnded) upReq.destroy();
        });

        if (reqBody.length > 0) upReq.write(reqBody);
        upReq.end();
      } catch (err) {
        stats.upstreamErrors++;
        console.error(`[PROXY-ERR] ${host}${reqPath.slice(0, 60)}: ${err.message}`);
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain" });
        }
        if (!res.writableEnded) res.end("Proxy error");
      }
    }
  );

  mitmServer.on("tlsClientError", (err) => {
    if (cfg.scriptArgs?.debug) console.error(`[TLS] ${err.message}`);
  });

  // Setup & Profile Download Portal on port 8088
  const portalServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://localhost");
    const reqPath = reqUrl.pathname;

    if (reqPath === "/" || reqPath === "/index.html") {
      const html = buildPortalHtml(cfg, getStatusSnapshot());
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
      return;
    }

    if (reqPath === "/status") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(getStatusSnapshot(), null, 2));
      return;
    }

    if (reqPath === "/api/premium") {
      if (req.method === "GET") {
        const snap = getStatusSnapshot();
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(
          JSON.stringify({
            ok: true,
            showPremium: snap.showPremium,
            premiumBranding: snap.premiumBranding,
            premiumLogoIconType: snap.premiumLogoIconType,
            preferHighBitrate: snap.preferHighBitrate,
            sponsorBlock: snap.sponsorBlock,
            sponsorBlockHits: snap.sponsorBlockHits,
            adminProtected: snap.adminProtected,
            premiumPatched: snap.premiumPatched,
            htmlPatched: snap.htmlPatched,
          })
        );
        return;
      }

      if (req.method === "POST") {
        try {
          const raw = await readStream(req, 16 * 1024);
          let parsed = null;
          if (raw.length > 0) {
            try {
              parsed = JSON.parse(raw.toString("utf8"));
            } catch {
              res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
              res.end(JSON.stringify({ ok: false, error: "Invalid JSON body" }));
              return;
            }
          }

          if (portalAdminToken) {
            const supplied = String(
              req.headers["x-admin-token"] ||
                reqUrl.searchParams.get("token") ||
                (parsed && typeof parsed === "object" ? parsed.token || parsed.adminToken || "" : "")
            ).trim();
            if (supplied !== portalAdminToken) {
              res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
              res.end(JSON.stringify({ ok: false, error: "Admin token required" }));
              return;
            }
          }

          let nextVal = patcher.getPremiumEnabled();
          let hasEnableUpdate = false;
          let nextIconType = null;
          let nextHighBitrate = null;
          let nextSponsorBlock = null;
          const qEnabled = reqUrl.searchParams.get("enabled");
          const qIconType = reqUrl.searchParams.get("iconType");

          if (parsed && typeof parsed === "object") {
            if (parsed.enabled !== undefined) {
              nextVal = Boolean(parsed.enabled);
              hasEnableUpdate = true;
            } else if (parsed.showPremium !== undefined) {
              nextVal = Boolean(parsed.showPremium);
              hasEnableUpdate = true;
            } else if (parsed.premiumBranding !== undefined) {
              nextVal = Boolean(parsed.premiumBranding);
              hasEnableUpdate = true;
            } else if (parsed.toggle === true) {
              nextVal = !patcher.getPremiumEnabled();
              hasEnableUpdate = true;
            }
            if (parsed.preferHighBitrate !== undefined) {
              nextHighBitrate = Boolean(parsed.preferHighBitrate);
            }
            if (parsed.sponsorBlock !== undefined) {
              nextSponsorBlock = Boolean(parsed.sponsorBlock);
            }
            if (parsed.premiumLogoIconType !== undefined || parsed.iconType !== undefined) {
              const rawIcon = Number(parsed.premiumLogoIconType ?? parsed.iconType);
              if (Number.isInteger(rawIcon) && rawIcon > 0 && rawIcon <= 0x7fffffff) {
                nextIconType = rawIcon;
              } else {
                res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
                res.end(JSON.stringify({ ok: false, error: "Invalid iconType integer" }));
                return;
              }
            }
          } else {
            if (qEnabled !== null) {
              nextVal = !/^(0|false|off|no)$/i.test(String(qEnabled).trim());
              hasEnableUpdate = true;
            }
            if (qIconType !== null) {
              const rawIcon = Number(qIconType);
              if (Number.isInteger(rawIcon) && rawIcon > 0 && rawIcon <= 0x7fffffff) {
                nextIconType = rawIcon;
              }
            }
            if (!hasEnableUpdate && nextIconType === null) {
              nextVal = !patcher.getPremiumEnabled();
              hasEnableUpdate = true;
            }
          }

          const updated = hasEnableUpdate ? patcher.setPremiumEnabled(nextVal) : patcher.getPremiumEnabled();
          const updatedIconType =
            nextIconType !== null ? patcher.setPremiumLogoIconType(nextIconType) : patcher.getPremiumLogoIconType();
          const updatedHighBitrate =
            nextHighBitrate !== null ? patcher.setPreferHighBitrate(nextHighBitrate) : patcher.getPreferHighBitrate();
          const updatedSponsorBlock =
            nextSponsorBlock !== null ? patcher.setSponsorBlockEnabled(nextSponsorBlock) : patcher.getSponsorBlockEnabled();
          stats.premiumBranding = updated;
          if (cfg.logRequests) {
            console.log(
              `[PORTAL/PREMIUM] Premium=${updated ? "ON" : "OFF"} iconType=${updatedIconType} highBitrate=${updatedHighBitrate} sponsorBlock=${updatedSponsorBlock}`
            );
          }
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(
            JSON.stringify({
              ok: true,
              showPremium: updated,
              premiumBranding: updated,
              premiumLogoIconType: updatedIconType,
              preferHighBitrate: updatedHighBitrate,
              sponsorBlock: updatedSponsorBlock,
              sponsorBlockHits: stats.sponsorBlockHits,
              adminProtected: Boolean(portalAdminToken),
              premiumPatched: stats.premiumPatched,
              htmlPatched: stats.htmlPatched,
            })
          );
        } catch (err) {
          res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
        return;
      }

      res.writeHead(405, { "content-type": "application/json", allow: "GET, POST" });
      res.end(JSON.stringify({ ok: false, error: "Method not allowed" }));
      return;
    }

    if (reqPath.startsWith("/profiles/")) {
      const file = path.basename(reqPath);
      const full = path.join(PROFILES_DIR, file);
      if (file.endsWith(".mobileconfig") && fs.existsSync(full)) {
        res.writeHead(200, {
          "content-type": "application/x-apple-aspen-config",
          "content-disposition": `attachment; filename="${file}"`,
        });
        fs.createReadStream(full).pipe(res);
        return;
      }
    }

    if (reqPath === "/certs/ca.crt" || reqPath === "/certs/ca.der") {
      const file = path.basename(reqPath);
      const full = path.join(CERTS_DIR, file);
      if (fs.existsSync(full)) {
        res.writeHead(200, {
          "content-type": "application/x-x509-ca-cert",
          "content-disposition": `attachment; filename="yt-local-dns-${file}"`,
        });
        fs.createReadStream(full).pipe(res);
        return;
      }
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  });

  await dns.start();
  await new Promise((res, rej) => {
    mitmServer.once("error", rej);
    mitmServer.listen(cfg.httpsPort, cfg.bindIp, () => {
      mitmServer.off("error", rej);
      res();
    });
  });
  await new Promise((res, rej) => {
    portalServer.once("error", rej);
    portalServer.listen(cfg.portalPort, cfg.bindIp, () => {
      portalServer.off("error", rej);
      res();
    });
  });

  console.log("=========================================================");
  console.log("  YT-Local-DNS (LAN + Public Split-DNS YouTube Server)");
  console.log("=========================================================");
  console.log(`  Bind IP      : ${cfg.bindIp}`);
  console.log(`  Advertise IP : ${cfg.advertiseIp}${cfg.publicIp ? " (Public)" : " (LAN)"}`);
  console.log(`  DNS UDP/TCP  : ${cfg.bindIp}:${cfg.dnsPort} (public recursive=${cfg.allowPublicRecursiveDns ? "ON" : "REFUSED"})`);
  console.log(`  DNS over TLS : ${cfg.bindIp}:${cfg.dotPort} (${cfg.dnsHostname})`);
  console.log(`  DoH / MITM   : https://${cfg.advertiseIp}:${cfg.httpsPort} (H2 + H1)`);
  console.log(`  Setup Portal : http://${cfg.advertiseIp}:${cfg.portalPort}`);
  console.log(`  Premium UI   : ${patcher.getPremiumEnabled() ? "ON" : "OFF"} (PB + JSON + HTML · iconType=${cfg.scriptArgs?.premiumLogoIconType ?? 741})`);
  console.log(`  Hijacked     : ${cfg.hijackDomains.join(", ")}, *.${(cfg.hijackSuffixes || []).join(", *.")}`);
  console.log(`  Upstream DNS : ${cfg.upstreamDns.join(", ")}`);
  console.log("=========================================================");

  function shutdown() {
    console.log("\n[SHUTDOWN] Closing servers...");
    dns.close();
    try { mitmServer.close(); } catch {}
    try { portalServer.close(); } catch {}
    process.exit(0);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[FATAL] ${err.stack || err.message}`);
    process.exit(1);
  });
}

module.exports = {
  loadConfig,
  decompressBody,
  acceptsEncoding,
  clampAcceptEncoding,
  compressBodyForClient,
  sanitizeRequestHeaders,
  sanitizeResponseHeaders,
  main,
};
