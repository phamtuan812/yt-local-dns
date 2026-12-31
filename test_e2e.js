"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const dgram = require("node:dgram");
const fs = require("node:fs");
const http = require("node:http");
const http2 = require("node:http2");
const https = require("node:https");
const path = require("node:path");
const tls = require("node:tls");
const zlib = require("node:zlib");

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
if (process.env.BIND_IP) cfg.bindIp = process.env.BIND_IP;
if (process.env.PUBLIC_IP !== undefined) cfg.publicIp = process.env.PUBLIC_IP;
if (process.env.DNS_PORT) cfg.dnsPort = Number(process.env.DNS_PORT);
if (process.env.DOT_PORT) cfg.dotPort = Number(process.env.DOT_PORT);
if (process.env.HTTPS_PORT) cfg.httpsPort = Number(process.env.HTTPS_PORT);
if (process.env.PORTAL_PORT) cfg.portalPort = Number(process.env.PORTAL_PORT);
const connectIp = cfg.bindIp === "0.0.0.0" ? "127.0.0.1" : cfg.bindIp;
const expectedAdvertiseIp = (cfg.publicIp && cfg.publicIp.trim()) || connectIp;
const caPem = fs.readFileSync(path.join(__dirname, "certs", "ca.crt"));

function buildDnsQuery(name, qtype) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x1234, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const labels = name.split(".").flatMap((p) => {
    const b = Buffer.from(p, "ascii");
    return [Buffer.from([b.length]), b];
  });
  const tail = Buffer.alloc(5);
  tail[0] = 0;
  tail.writeUInt16BE(qtype, 1);
  tail.writeUInt16BE(1, 3);
  return Buffer.concat([header, ...labels, tail]);
}

function parseDnsSummary(buf) {
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const ancount = buf.readUInt16BE(6);
  const rcode = flags & 0x0f;
  let lastIpv4 = null;
  if (ancount >= 1 && buf.length >= 16) {
    // Quick check of last 4 bytes for synthesized A answer
    const tail = buf.subarray(buf.length - 4);
    lastIpv4 = `${tail[0]}.${tail[1]}.${tail[2]}.${tail[3]}`;
  }
  return { id, rcode, ancount, lastIpv4 };
}

function udpDnsQuery(host, port, queryBuf) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    const timer = setTimeout(() => {
      sock.close();
      reject(new Error("UDP DNS timeout"));
    }, 4000);
    sock.on("message", (msg) => {
      clearTimeout(timer);
      sock.close();
      resolve(msg);
    });
    sock.send(queryBuf, port, host);
  });
}

function dotDnsQuery(ip, port, servername, queryBuf) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: ip, port, servername, ca: caPem }, () => {
      const framed = Buffer.alloc(2 + queryBuf.length);
      framed.writeUInt16BE(queryBuf.length, 0);
      queryBuf.copy(framed, 2);
      sock.write(framed);
    });
    let acc = Buffer.alloc(0);
    sock.on("data", (c) => {
      acc = Buffer.concat([acc, c]);
      if (acc.length >= 2) {
        const len = acc.readUInt16BE(0);
        if (acc.length >= 2 + len) {
          const resp = acc.subarray(2, 2 + len);
          sock.end();
          resolve(resp);
        }
      }
    });
    sock.on("error", reject);
  });
}

function dohDnsQuery(ip, port, servername, queryBuf) {
  return new Promise((resolve, reject) => {
    const client = http2.connect(`https://${servername}:${port}`, {
      ca: caPem,
      createConnection: () =>
        tls.connect({ host: ip, port, servername, ca: caPem, ALPNProtocols: ["h2"] }),
    });
    client.on("error", reject);
    const req = client.request({
      ":method": "POST",
      ":path": "/dns-query",
      ":authority": servername,
      "content-type": "application/dns-message",
      "content-length": queryBuf.length,
    });
    const chunks = [];
    let status = 0;
    req.on("response", (hdrs) => {
      status = hdrs[":status"];
    });
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      client.close();
      resolve({ status, body: Buffer.concat(chunks) });
    });
    req.on("error", (e) => {
      client.close();
      reject(e);
    });
    req.end(queryBuf);
  });
}

function httpsReq({ ip, port, servername, method, reqPath, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: ip,
        port,
        servername,
        ca: caPem,
        method,
        path: reqPath,
        headers: { host: servername, ...headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
        );
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      );
    }).on("error", reject);
  });
}

async function waitForPortal(url, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await httpGet(url);
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Server failed to start within timeout");
}

async function run() {
  const srv = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      BIND_IP: cfg.bindIp,
      PUBLIC_IP: cfg.publicIp || "",
      DNS_PORT: String(cfg.dnsPort),
      DOT_PORT: String(cfg.dotPort),
      HTTPS_PORT: String(cfg.httpsPort),
      PORTAL_PORT: String(cfg.portalPort),
    },
  });
  srv.stdout.on("data", (d) => process.stdout.write("[SRV] " + d.toString()));
  srv.stderr.on("data", (d) => process.stderr.write("[SRV-ERR] " + d.toString()));

  try {
    await waitForPortal(`http://${connectIp}:${cfg.portalPort}/status`);

    // 1. UDP/53 DNS Hijack + QUIC/AAAA Suppression + Upstream Forward
    const rA = parseDnsSummary(
      await udpDnsQuery(connectIp, cfg.dnsPort, buildDnsQuery("youtubei.googleapis.com", 1))
    );
    assert.equal(rA.rcode, 0);
    assert.equal(rA.ancount, 1);
    assert.equal(rA.lastIpv4, expectedAdvertiseIp);
    console.log("[PASS] UDP/53 A youtubei.googleapis.com ->", rA.lastIpv4);

    const rAAAA = parseDnsSummary(
      await udpDnsQuery(connectIp, cfg.dnsPort, buildDnsQuery("youtubei.googleapis.com", 28))
    );
    assert.equal(rAAAA.rcode, 0);
    assert.equal(rAAAA.ancount, 0);
    console.log("[PASS] UDP/53 AAAA youtubei.googleapis.com -> NOERROR(0)");

    const rHTTPS = parseDnsSummary(
      await udpDnsQuery(connectIp, cfg.dnsPort, buildDnsQuery("youtubei.googleapis.com", 65))
    );
    assert.equal(rHTTPS.rcode, 0);
    assert.equal(rHTTPS.ancount, 0);
    console.log("[PASS] UDP/53 HTTPS(65) youtubei.googleapis.com -> NOERROR(0) [QUIC killed]");

    const rFwd = parseDnsSummary(
      await udpDnsQuery(connectIp, cfg.dnsPort, buildDnsQuery("example.com", 1))
    );
    assert.equal(rFwd.rcode, 0);
    assert.ok(rFwd.ancount >= 1, "example.com should resolve upstream");
    console.log("[PASS] UDP/53 upstream forward example.com -> ancount=", rFwd.ancount);

    // 2. DoT (TLS 853)
    const rDot = parseDnsSummary(
      await dotDnsQuery(connectIp, cfg.dotPort, cfg.dnsHostname, buildDnsQuery("www.youtube.com", 1))
    );
    assert.equal(rDot.ancount, 1);
    assert.equal(rDot.lastIpv4, expectedAdvertiseIp);
    console.log("[PASS] DoT/853 A www.youtube.com ->", rDot.lastIpv4);

    // 3. DoH (HTTP/2 POST /dns-query on 443)
    const rDoh = await dohDnsQuery(
      connectIp,
      cfg.httpsPort,
      cfg.dnsHostname,
      buildDnsQuery("youtubei.googleapis.com", 1)
    );
    assert.equal(rDoh.status, 200);
    const dohSum = parseDnsSummary(rDoh.body);
    assert.equal(dohSum.lastIpv4, expectedAdvertiseIp);
    console.log("[PASS] DoH/443 (HTTP/2) A youtubei.googleapis.com ->", dohSum.lastIpv4);

    // 4. Direct Ad URL Block Rule + Onesie initplayback -> 200 (0B)
    const rGv = parseDnsSummary(
      await udpDnsQuery(connectIp, cfg.dnsPort, buildDnsQuery("rr1---sn-8pxuuxa.googlevideo.com", 1))
    );
    assert.equal(rGv.ancount, 1);
    assert.equal(rGv.lastIpv4, expectedAdvertiseIp);
    console.log("[PASS] UDP/53 A rr1---sn-8pxuuxa.googlevideo.com ->", rGv.lastIpv4);

    const rGvH3 = parseDnsSummary(
      await udpDnsQuery(connectIp, cfg.dnsPort, buildDnsQuery("rr1---sn-8pxuuxa.googlevideo.com", 65))
    );
    assert.equal(rGvH3.rcode, 0);
    assert.equal(rGvH3.ancount, 0);
    console.log("[PASS] UDP/53 HTTPS(65) rr1---sn-8pxuuxa.googlevideo.com -> NOERROR(0) [QUIC killed]");

    const rRedir = parseDnsSummary(
      await udpDnsQuery(connectIp, cfg.dnsPort, buildDnsQuery("redirector.googlevideo.com", 1))
    );
    assert.notEqual(rRedir.lastIpv4, expectedAdvertiseIp, "redirector.googlevideo.com must NOT be hijacked");
    console.log("[PASS] UDP/53 redirector.googlevideo.com bypassed ->", rRedir.lastIpv4);

    const onesieRes = await httpsReq({
      ip: connectIp,
      port: cfg.httpsPort,
      servername: "rr1---sn-8pxuuxa.googlevideo.com",
      method: "POST",
      reqPath: "/initplayback?source=youtube&ack=1&c=IOS",
      body: "test",
    });
    assert.equal(onesieRes.status, 200);
    assert.equal(onesieRes.body.length, 0);
    console.log("[PASS] MITM Onesie /initplayback?&ack=1 -> 200 (0B) [forces fallback to v1/player]");

    const adRes = await httpsReq({
      ip: connectIp,
      port: cfg.httpsPort,
      servername: "www.youtube.com",
      method: "GET",
      reqPath: "/pagead/adview?test=1",
    });
    assert.equal(adRes.status, 200);
    assert.equal(adRes.body.length, 0);
    console.log("[PASS] MITM Ad URL block /pagead/adview -> 200 (0B)");

    // 5. Real live youtubei/v1/player via MITM (JSON web + Protobuf mobile check)
    const playerPayload = JSON.stringify({
      context: {
        client: {
          clientName: "WEB",
          clientVersion: "2.20250101.00.00",
          hl: "vi",
          gl: "VN",
        },
      },
      videoId: "dQw4w9WgXcQ",
    });
    const ytJsonRes = await httpsReq({
      ip: connectIp,
      port: cfg.httpsPort,
      servername: "youtubei.googleapis.com",
      method: "POST",
      reqPath: "/youtubei/v1/player?prettyPrint=false",
      headers: {
        "content-type": "application/json",
        "accept-encoding": "gzip",
        "user-agent": "Mozilla/5.0",
      },
      body: playerPayload,
    });
    assert.equal(ytJsonRes.status, 200);
    assert.equal(ytJsonRes.headers["alt-svc"], undefined, "alt-svc must be stripped");
    const jsonBytes =
      ytJsonRes.headers["content-encoding"] === "gzip"
        ? zlib.gunzipSync(ytJsonRes.body)
        : ytJsonRes.body;
    const ytJson = JSON.parse(jsonBytes.toString("utf8"));
    assert.equal(ytJson.adPlacements, undefined, "adPlacements must be stripped");
    assert.equal(ytJson.adSlots, undefined, "adSlots must be stripped");
    assert.equal(ytJson.playerAds, undefined, "playerAds must be stripped");
    console.log(
      "[PASS] Live MITM youtubei/v1/player (JSON) -> 200, alt-svc stripped, ads removed, title=",
      ytJson.videoDetails?.title
    );

    // 6. Real live youtubei/v1/player in binary Protobuf (iOS app format: alt=proto)
    const iosPayload = JSON.stringify({
      context: {
        client: {
          clientName: "IOS",
          clientVersion: "20.10.4",
          deviceMake: "Apple",
          deviceModel: "iPhone16,2",
          hl: "vi",
          gl: "VN",
        },
      },
      videoId: "dQw4w9WgXcQ",
    });
    const ytPbRes = await httpsReq({
      ip: connectIp,
      port: cfg.httpsPort,
      servername: "youtubei.googleapis.com",
      method: "POST",
      reqPath: "/youtubei/v1/player?alt=proto",
      headers: {
        "content-type": "application/json",
        "accept-encoding": "gzip",
        "user-agent": "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3 like Mac OS X)",
      },
      body: iosPayload,
    });
    assert.equal(ytPbRes.status, 200);
    assert.ok(
      String(ytPbRes.headers["content-type"] || "").includes("application/x-protobuf"),
      `Expected protobuf content-type, got ${ytPbRes.headers["content-type"]}`
    );
    const pbBytes =
      ytPbRes.headers["content-encoding"] === "gzip"
        ? zlib.gunzipSync(ytPbRes.body)
        : ytPbRes.body;
    assert.ok(pbBytes.length > 500, "Expected valid patched protobuf payload");
    console.log(
      `[PASS] Live MITM youtubei/v1/player?alt=proto (iOS Protobuf) -> 200, content-type=${ytPbRes.headers["content-type"]}, bytes=${pbBytes.length}`
    );

    // 7. Live MITM HTML Premium branding + /api/premium live toggle check
    const htmlOnRes = await httpsReq({
      ip: connectIp,
      port: cfg.httpsPort,
      servername: "www.youtube.com",
      method: "GET",
      reqPath: "/",
      headers: {
        "accept-encoding": "gzip",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36",
      },
    });
    assert.equal(htmlOnRes.status, 200);
    assert.equal(htmlOnRes.headers["alt-svc"], undefined, "alt-svc must be stripped on HTML");
    assert.equal(Number(htmlOnRes.headers["content-length"]), htmlOnRes.body.length);
    const htmlOnBytes =
      htmlOnRes.headers["content-encoding"] === "gzip"
        ? zlib.gunzipSync(htmlOnRes.body)
        : htmlOnRes.body;
    assert.ok(
      htmlOnBytes.toString("utf8").includes('id="yt-local-dns-premium-script"'),
      "Expected Premium branding script in www.youtube.com HTML"
    );
    console.log("[PASS] Live MITM www.youtube.com HTML -> 200, Premium branding injected");

    const premApiRes = await httpGet(`http://${connectIp}:${cfg.portalPort}/api/premium`);
    assert.equal(premApiRes.status, 200);
    const premApi = JSON.parse(premApiRes.body.toString("utf8"));
    assert.equal(premApi.showPremium, true);
    console.log("[PASS] Portal /api/premium GET -> showPremium=true");

    // 8. Setup Portal + .mobileconfig download check (both all-networks and wifi-only)
    const profRes = await httpGet(
      `http://${connectIp}:${cfg.portalPort}/profiles/yt-local-dns-doh.mobileconfig`
    );
    assert.equal(profRes.status, 200);
    assert.equal(profRes.headers["content-type"], "application/x-apple-aspen-config");
    const profXml = profRes.body.toString("utf8");
    assert.ok(profXml.includes("com.apple.dnsSettings.managed"));
    assert.ok(profXml.includes("com.apple.security.root"));

    const wifiProfRes = await httpGet(
      `http://${connectIp}:${cfg.portalPort}/profiles/yt-local-dns-doh-wifi-only.mobileconfig`
    );
    assert.equal(wifiProfRes.status, 200);
    assert.ok(wifiProfRes.body.toString("utf8").includes("<string>WiFi</string>"));

    const statusRes = await httpGet(`http://${connectIp}:${cfg.portalPort}/status`);
    const st = JSON.parse(statusRes.body.toString("utf8"));
    console.log("[PASS] Setup Portal & live stats:", JSON.stringify(st));
    assert.ok(st.pbPatched >= 1, "Expected at least 1 Maasea protobuf patch");
    assert.ok(st.htmlPatched >= 1, "Expected at least 1 HTML Premium patch");
    assert.ok(st.premiumPatched >= 1, "Expected at least 1 Premium patch");
    assert.equal(st.showPremium, true);
    console.log("\nALL E2E CHECKS PASSED.");
  } finally {
    srv.kill();
  }
}

run().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
