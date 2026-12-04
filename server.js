"use strict";

const fs = require("node:fs");
const http = require("node:http");
const http2 = require("node:http2");
const https = require("node:https");
const path = require("node:path");
const zlib = require("node:zlib");

const { createDnsServers, createUpstreamResolver } = require("./dns_server");
const { buildPortalHtml } = require("./portal");
const { createYouTubePatcher } = require("./yt_patcher");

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
  if (process.env.DNS_PORT) cfg.dnsPort = Number(process.env.DNS_PORT);
  if (process.env.DOT_PORT) cfg.dotPort = Number(process.env.DOT_PORT);
  if (process.env.HTTPS_PORT) cfg.httpsPort = Number(process.env.HTTPS_PORT);
  if (process.env.PORTAL_PORT) cfg.portalPort = Number(process.env.PORTAL_PORT);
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
    out["accept-encoding"] = "gzip, deflate, br";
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
    pbPatched: 0,
    jsonPatched: 0,
    proxiedRequests: 0,
    upstreamErrors: 0,
  };

  const patcher = createYouTubePatcher(cfg);
  const resolveRealIPv4 = createUpstreamResolver(cfg.upstreamDns);
  const dns = createDnsServers(cfg, tlsOptions, stats);
  const upstreamAgent = new https.Agent({ keepAlive: true, maxSockets: 128 });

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
        (host === cfg.dnsHostname.toLowerCase() || host === cfg.bindIp || host === "127.0.0.1") &&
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
          const wireResp = await dns.handleWireQuery(wireQuery, "doh");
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

      // 2a. Onesie / UMP initplayback -> return empty 200 so iOS YouTube falls back to /youtubei/v1/player
      // Also blocks initplayback?&oad ad streams directly.
      if (patcher.isOnesieInitPlayback(host, reqPath)) {
        stats.onesieRejected++;
        if (cfg.logRequests) {
          console.log(`[ONESIE->PLAYER] ${req.method} ${host}${reqPath.slice(0, 75)} -> 200 (0B)`);
        }
        res.writeHead(200, { "content-type": "text/plain", "content-length": "0" });
        res.end();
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
      const shouldPatch = host === "youtubei.googleapis.com" || host.endsWith(".youtube.com")
        ? patcher.isPatchableApiPath(reqPath)
        : false;
      if (!shouldPatch && host === "youtubei.googleapis.com" && cfg.logRequests) {
        console.log(`[API/unmatched] ${req.method} ${host}${reqPath.split("?")[0]}`);
      }

      try {
        const reqBody =
          req.method === "GET" || req.method === "HEAD"
            ? Buffer.alloc(0)
            : await readStream(req);

        const upstreamIp = await resolveRealIPv4(host);
        const outHeaders = sanitizeRequestHeaders(req.headers, host, shouldPatch);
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
              if (!shouldPatch) {
                const cleanHdrs = sanitizeResponseHeaders(upRes.headers, isH2);
                res.writeHead(upRes.statusCode || 200, cleanHdrs);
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

              let patchRes = { modified: false, body: decodedBody, engine: "skip" };
              if (canRecompress && (upRes.statusCode || 200) === 200) {
                try {
                  patchRes = patcher.patchResponse({
                    url: fullUrl,
                    reqHeaders: req.headers,
                    status: upRes.statusCode || 200,
                    respHeaders: upRes.headers,
                    bodyBuffer: decodedBody,
                  });
                } catch (pErr) {
                  console.error(`[PATCH-ERR] ${reqPath.slice(0, 60)}: ${pErr.message}`);
                  patchRes = { modified: false, body: decodedBody, engine: "err-fallback" };
                }
              }

              const cleanHdrs = sanitizeResponseHeaders(upRes.headers, isH2);
              let finalBody = rawBody;

              if (patchRes.modified) {
                if (patchRes.engine === "maasea-pb") stats.pbPatched++;
                if (patchRes.engine === "json-strip") stats.jsonPatched++;

                const clientAcceptEnc = String(req.headers["accept-encoding"] || "").toLowerCase();
                if (clientAcceptEnc.includes("gzip")) {
                  finalBody = zlib.gzipSync(patchRes.body);
                  cleanHdrs["content-encoding"] = "gzip";
                } else {
                  finalBody = patchRes.body;
                  delete cleanHdrs["content-encoding"];
                }
                cleanHdrs["content-length"] = String(finalBody.length);
                if (cfg.logRequests) {
                  console.log(
                    `[PATCH/${patchRes.engine}] ${req.method} ${host}${reqPath.split("?")[0]} ${decodedBody.length}B -> ${patchRes.body.length}B`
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
                res.writeHead(upRes.statusCode || 200, cleanHdrs);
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

        req.on("close", () => {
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
  const portalServer = http.createServer((req, res) => {
    const reqPath = (req.url || "/").split("?")[0];

    if (reqPath === "/" || reqPath === "/index.html") {
      const html = buildPortalHtml(cfg, stats);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (reqPath === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(stats, null, 2));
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
  console.log("  YT-Local-DNS (Isolated Local YouTube Premium Server)");
  console.log("=========================================================");
  console.log(`  Bind IP      : ${cfg.bindIp}`);
  console.log(`  DNS UDP/TCP  : ${cfg.bindIp}:${cfg.dnsPort}`);
  console.log(`  DNS over TLS : ${cfg.bindIp}:${cfg.dotPort} (${cfg.dnsHostname})`);
  console.log(`  DoH / MITM   : https://${cfg.bindIp}:${cfg.httpsPort} (H2 + H1)`);
  console.log(`  Setup Portal : http://${cfg.bindIp}:${cfg.portalPort}`);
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

main().catch((err) => {
  console.error(`[FATAL] ${err.stack || err.message}`);
  process.exit(1);
});
