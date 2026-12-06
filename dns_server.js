"use strict";

const dgram = require("node:dgram");
const https = require("node:https");
const net = require("node:net");
const tls = require("node:tls");

const UPSTREAM_DOH_AGENT = new https.Agent({ keepAlive: true, maxSockets: 64 });
const UPSTREAM_DOH_ENDPOINTS = [
  { host: "1.1.1.1", servername: "cloudflare-dns.com", path: "/dns-query" },
  { host: "8.8.8.8", servername: "dns.google", path: "/dns-query" },
];

const QTYPE = {
  A: 1,
  CNAME: 5,
  AAAA: 28,
  SVCB: 64,
  HTTPS: 65,
};

function decodeName(buf, startOffset) {
  const labels = [];
  let offset = startOffset;
  let jumped = false;
  let nextOffset = startOffset;
  let steps = 0;

  while (offset < buf.length && steps < 128) {
    steps++;
    const len = buf[offset];
    if (len === 0) {
      if (!jumped) nextOffset = offset + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1];
      if (ptr >= buf.length) return null;
      if (!jumped) nextOffset = offset + 2;
      offset = ptr;
      jumped = true;
      continue;
    }
    if ((len & 0xc0) !== 0) return null;
    if (offset + 1 + len > buf.length) return null;
    labels.push(buf.subarray(offset + 1, offset + 1 + len).toString("ascii"));
    offset += 1 + len;
    if (!jumped) nextOffset = offset;
  }

  if (steps >= 128) return null;
  return { name: labels.join(".").toLowerCase(), nextOffset };
}

function encodeName(hostname) {
  const clean = hostname.replace(/\.$/, "").toLowerCase();
  if (!clean) return Buffer.from([0]);
  const parts = clean.split(".");
  const chunks = [];
  for (const p of parts) {
    const b = Buffer.from(p, "ascii");
    if (b.length === 0 || b.length > 63) {
      throw new Error(`Invalid DNS label: ${p}`);
    }
    chunks.push(Buffer.from([b.length]), b);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function parseDnsQuestion(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qdcount = buf.readUInt16BE(4);
  if (qdcount < 1) return null;

  const decoded = decodeName(buf, 12);
  if (!decoded || decoded.nextOffset + 4 > buf.length) return null;

  const qtype = buf.readUInt16BE(decoded.nextOffset);
  const qclass = buf.readUInt16BE(decoded.nextOffset + 2);
  const questionEnd = decoded.nextOffset + 4;

  return { id, flags, qdcount, name: decoded.name, qtype, qclass, questionEnd };
}

function ipv4ToBytes(ipStr) {
  const parts = ipStr.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`Invalid IPv4 address: ${ipStr}`);
  }
  return Buffer.from(parts);
}

function buildResponseHeader(reqBuf, q, ancount, rcode) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(q.id, 0);
  const rd = q.flags & 0x0100;
  // QR=1 (0x8000), AA=1 (0x0400), RA=1 (0x0080), preserve RD, set RCODE
  const respFlags = 0x8480 | rd | (rcode & 0x0f);
  header.writeUInt16BE(respFlags, 2);
  header.writeUInt16BE(1, 4); // QDCOUNT = 1
  header.writeUInt16BE(ancount, 6); // ANCOUNT
  header.writeUInt16BE(0, 8); // NSCOUNT
  header.writeUInt16BE(0, 10); // ARCOUNT
  return header;
}

function buildAnswerA(reqBuf, q, ipStr, ttl = 60) {
  const header = buildResponseHeader(reqBuf, q, 1, 0);
  const question = reqBuf.subarray(12, q.questionEnd);
  const answer = Buffer.alloc(16);
  answer.writeUInt16BE(0xc00c, 0); // Name pointer to offset 12
  answer.writeUInt16BE(QTYPE.A, 2);
  answer.writeUInt16BE(1, 4); // IN
  answer.writeUInt32BE(ttl, 6);
  answer.writeUInt16BE(4, 10);
  ipv4ToBytes(ipStr).copy(answer, 12);
  return Buffer.concat([header, question, answer]);
}

function buildEmptyNoError(reqBuf, q) {
  const header = buildResponseHeader(reqBuf, q, 0, 0);
  const question = reqBuf.subarray(12, q.questionEnd);
  return Buffer.concat([header, question]);
}

function buildServFail(reqBuf) {
  if (!Buffer.isBuffer(reqBuf) || reqBuf.length < 12) return Buffer.alloc(0);
  const resp = Buffer.alloc(12);
  reqBuf.copy(resp, 0, 0, 12);
  const rd = reqBuf.readUInt16BE(2) & 0x0100;
  resp.writeUInt16BE(0x8082 | rd, 2); // QR=1, RA=1, SERVFAIL=2
  resp.writeUInt16BE(0, 4);
  resp.writeUInt16BE(0, 6);
  resp.writeUInt16BE(0, 8);
  resp.writeUInt16BE(0, 10);
  return resp;
}

function buildRefused(reqBuf, q) {
  const header = buildResponseHeader(reqBuf, q, 0, 5); // RCODE=5 REFUSED
  const question = reqBuf.subarray(12, q.questionEnd);
  return Buffer.concat([header, question]);
}

function isPrivateOrLoopbackIp(ipStr) {
  if (!ipStr) return false;
  const clean = String(ipStr).replace(/^::ffff:/i, "");
  if (clean === "::1" || clean.startsWith("127.") || clean.startsWith("10.") || clean.startsWith("192.168.")) {
    return true;
  }
  const m172 = clean.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  // Tailscale CGNAT 100.64.0.0/10
  const m100 = clean.match(/^100\.(\d+)\./);
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true;
  return false;
}

function queryUpstreamTcp(queryBuf, serverIp, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: serverIp, port: 53 });
    let settled = false;
    let acc = Buffer.alloc(0);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`Upstream TCP DNS timeout (${serverIp})`));
    }, timeoutMs);

    sock.on("connect", () => {
      const framed = Buffer.alloc(2 + queryBuf.length);
      framed.writeUInt16BE(queryBuf.length, 0);
      queryBuf.copy(framed, 2);
      sock.write(framed);
    });

    sock.on("data", (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      if (acc.length >= 2) {
        const len = acc.readUInt16BE(0);
        if (acc.length >= 2 + len) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sock.end();
          resolve(acc.subarray(2, 2 + len));
        }
      }
    });

    sock.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function queryUpstreamDoh(queryBuf, endpoint, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: endpoint.host,
        port: 443,
        servername: endpoint.servername,
        path: endpoint.path,
        method: "POST",
        agent: UPSTREAM_DOH_AGENT,
        headers: {
          host: endpoint.servername,
          "content-type": "application/dns-message",
          accept: "application/dns-message",
          "content-length": String(queryBuf.length),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          if (res.statusCode !== 200 || body.length < 12) {
            reject(new Error(`Upstream DoH ${endpoint.host} HTTP ${res.statusCode}`));
            return;
          }
          resolve(body);
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Upstream DoH timeout (${endpoint.host})`)));
    req.on("error", reject);
    req.end(queryBuf);
  });
}

function queryUpstreamSingle(queryBuf, serverIp, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { sock.close(); } catch {}
      reject(new Error(`Upstream DNS timeout (${serverIp})`));
    }, timeoutMs);

    sock.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.close(); } catch {}
      reject(err);
    });

    sock.on("message", (msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.close(); } catch {}
      resolve(msg);
    });

    sock.send(queryBuf, 53, serverIp, (err) => {
      if (err && !settled) {
        settled = true;
        clearTimeout(timer);
        try { sock.close(); } catch {}
        reject(err);
      }
    });
  });
}

async function resolveUpstreamRaw(queryBuf, upstreamList) {
  let lastErr = null;
  // Prefer persistent HTTPS DoH upstream (no UDP 53 truncation/loss/throttling)
  for (const ep of UPSTREAM_DOH_ENDPOINTS) {
    try {
      const resp = await queryUpstreamDoh(queryBuf, ep, 2500);
      // Preserve caller's original transaction ID
      if (resp.length >= 2 && queryBuf.length >= 2) {
        const out = Buffer.from(resp);
        out[0] = queryBuf[0];
        out[1] = queryBuf[1];
        return out;
      }
      return resp;
    } catch (err) {
      lastErr = err;
    }
  }
  // Fallback to UDP/53 with automatic TCP retry if truncated (TC=1)
  for (const ip of upstreamList) {
    try {
      const resp = await queryUpstreamSingle(queryBuf, ip, 2500);
      const isTruncated = resp.length >= 4 && (resp.readUInt16BE(2) & 0x0200) !== 0;
      if (isTruncated) {
        return await queryUpstreamTcp(queryBuf, ip, 2500);
      }
      return resp;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("No upstream DNS servers reachable");
}

function extractIPv4Answers(respBuf) {
  if (!Buffer.isBuffer(respBuf) || respBuf.length < 12) return [];
  const qdcount = respBuf.readUInt16BE(4);
  const ancount = respBuf.readUInt16BE(6);
  let offset = 12;

  for (let i = 0; i < qdcount; i++) {
    const dec = decodeName(respBuf, offset);
    if (!dec || dec.nextOffset + 4 > respBuf.length) return [];
    offset = dec.nextOffset + 4;
  }

  const ips = [];
  for (let i = 0; i < ancount; i++) {
    const dec = decodeName(respBuf, offset);
    if (!dec || dec.nextOffset + 10 > respBuf.length) break;
    offset = dec.nextOffset;
    const type = respBuf.readUInt16BE(offset);
    const rdlen = respBuf.readUInt16BE(offset + 8);
    const rdataStart = offset + 10;
    const rdataEnd = rdataStart + rdlen;
    if (rdataEnd > respBuf.length) break;
    if (type === QTYPE.A && rdlen === 4) {
      ips.push(
        `${respBuf[rdataStart]}.${respBuf[rdataStart + 1]}.${respBuf[rdataStart + 2]}.${respBuf[rdataStart + 3]}`
      );
    }
    offset = rdataEnd;
  }
  return ips;
}

function createUpstreamResolver(upstreamList) {
  const cache = new Map();

  return async function resolveRealIPv4(hostname) {
    const key = hostname.toLowerCase();
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now) {
      return hit.ips[Math.floor(Math.random() * hit.ips.length)];
    }

    const id = Math.floor(Math.random() * 65535);
    const header = Buffer.alloc(12);
    header.writeUInt16BE(id, 0);
    header.writeUInt16BE(0x0100, 2); // Standard query, RD=1
    header.writeUInt16BE(1, 4); // QDCOUNT=1
    const qname = encodeName(key);
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(QTYPE.A, 0);
    tail.writeUInt16BE(1, 2); // IN

    const queryBuf = Buffer.concat([header, qname, tail]);
    const respBuf = await resolveUpstreamRaw(queryBuf, upstreamList);
    const ips = extractIPv4Answers(respBuf);
    if (ips.length === 0) {
      throw new Error(`Upstream DNS returned no A records for ${hostname}`);
    }

    cache.set(key, { ips, expiresAt: now + 300_000 });
    return ips[0];
  };
}

function createDnsServers(cfg, tlsOptions, stats) {
  const advertiseIp = (cfg.publicIp && cfg.publicIp.trim()) || cfg.bindIp;
  if (!advertiseIp || advertiseIp === "0.0.0.0") {
    throw new Error("Invalid advertiseIp: set publicIp in config.json when bindIp is 0.0.0.0");
  }

  const hijackSet = new Set([
    ...cfg.hijackDomains.map((d) => d.toLowerCase()),
    cfg.dnsHostname.toLowerCase(),
  ]);
  const hijackSuffixes = (cfg.hijackSuffixes || []).map((s) => "." + s.toLowerCase().replace(/^\./, ""));
  const excludePrefixes = (cfg.excludePrefixes || []).map((p) => p.toLowerCase());
  const allowPublicRecursive = Boolean(cfg.allowPublicRecursiveDns);

  function isHijackedName(name) {
    if (hijackSet.has(name)) return true;
    for (const suf of hijackSuffixes) {
      if (name.endsWith(suf)) {
        if (excludePrefixes.some((p) => name.startsWith(p))) return false;
        return true;
      }
    }
    return false;
  }

  // Scope allowed for public (non-LAN) clients so UDP/53 cannot be abused as an open DNS resolver
  function isPublicAllowedDomain(name) {
    if (hijackSet.has(name)) return true;
    for (const suf of hijackSuffixes) {
      if (name === suf.slice(1) || name.endsWith(suf)) return true;
    }
    if (name === "youtube.com" || name.endsWith(".youtube.com")) return true;
    return false;
  }

  const dnsCache = new Map();
  const DNS_CACHE_MAX = 2000;
  const DNS_CACHE_TTL_MS = 30_000;

  async function handleWireQuery(queryBuf, transport, remoteIp = "") {
    stats.dnsQueries++;
    const q = parseDnsQuestion(queryBuf);
    if (!q) return buildServFail(queryBuf);

    if (isHijackedName(q.name)) {
      if (q.qtype === QTYPE.A) {
        stats.dnsHijacked++;
        if (cfg.logAllDns || transport === "doh" || transport === "dot") {
          console.log(`[DNS/${transport}] HIJACK A ${q.name} -> ${advertiseIp}`);
        }
        return buildAnswerA(queryBuf, q, advertiseIp, 60);
      }
      if (q.qtype === QTYPE.AAAA || q.qtype === QTYPE.SVCB || q.qtype === QTYPE.HTTPS) {
        stats.dnsHijacked++;
        if (cfg.logAllDns) {
          console.log(`[DNS/${transport}] SUPPRESS type=${q.qtype} ${q.name} -> NOERROR(empty)`);
        }
        return buildEmptyNoError(queryBuf, q);
      }
    }

    // Prevent public open-resolver abuse while keeping Split-DNS (including redirector*.googlevideo.com) working
    if (
      !allowPublicRecursive &&
      remoteIp &&
      !isPrivateOrLoopbackIp(remoteIp) &&
      !isPublicAllowedDomain(q.name)
    ) {
      if (cfg.logAllDns) {
        console.log(`[DNS/${transport}] REFUSE public recursive ${q.name} from ${remoteIp}`);
      }
      return buildRefused(queryBuf, q);
    }

    const cacheKey = `${q.name}|${q.qtype}|${q.qclass}`;
    const now = Date.now();
    const cached = dnsCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      const out = Buffer.from(cached.resp);
      out[0] = queryBuf[0];
      out[1] = queryBuf[1];
      return out;
    }

    if (cfg.logAllDns) {
      console.log(`[DNS/${transport}] FWD type=${q.qtype} ${q.name}`);
    }

    try {
      const resp = await resolveUpstreamRaw(queryBuf, cfg.upstreamDns);
      if (resp.length >= 12 && (resp.readUInt16BE(2) & 0x0f) === 0) {
        if (dnsCache.size >= DNS_CACHE_MAX) {
          const oldestKey = dnsCache.keys().next().value;
          if (oldestKey !== undefined) dnsCache.delete(oldestKey);
        }
        dnsCache.set(cacheKey, { resp: Buffer.from(resp), expiresAt: now + DNS_CACHE_TTL_MS });
      }
      return resp;
    } catch (err) {
      stats.upstreamErrors++;
      console.error(`[DNS/${transport}] upstream err for ${q.name}: ${err.message}`);
      return buildServFail(queryBuf);
    }
  }

  function attachStreamFraming(socket, transport) {
    let acc = Buffer.alloc(0);
    socket.on("data", async (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      if (acc.length > 65536) {
        socket.destroy();
        return;
      }
      while (acc.length >= 2) {
        const msgLen = acc.readUInt16BE(0);
        if (msgLen === 0 || msgLen > 4096) {
          socket.destroy();
          return;
        }
        if (acc.length < 2 + msgLen) break;
        const wireMsg = acc.subarray(2, 2 + msgLen);
        acc = acc.subarray(2 + msgLen);
        try {
          const resp = await handleWireQuery(wireMsg, transport, socket.remoteAddress || "");
          if (resp.length > 0 && !socket.destroyed) {
            const framed = Buffer.alloc(2 + resp.length);
            framed.writeUInt16BE(resp.length, 0);
            resp.copy(framed, 2);
            socket.write(framed);
          }
        } catch {
          socket.destroy();
          return;
        }
      }
    });
    socket.on("error", () => {});
  }

  // 1. UDP/53
  const udpServer = dgram.createSocket("udp4");
  udpServer.on("message", async (msg, rinfo) => {
    try {
      const resp = await handleWireQuery(msg, "udp", rinfo.address || "");
      if (resp.length > 0) {
        udpServer.send(resp, rinfo.port, rinfo.address);
      }
    } catch {}
  });
  udpServer.on("error", (err) => {
    console.error(`[DNS/udp] error: ${err.message}`);
  });

  // 2. TCP/53
  const tcpServer = net.createServer((socket) => attachStreamFraming(socket, "tcp"));
  tcpServer.on("error", (err) => {
    console.error(`[DNS/tcp] error: ${err.message}`);
  });

  // 3. DoT/853
  const dotServer = tls.createServer(tlsOptions, (socket) => attachStreamFraming(socket, "dot"));
  dotServer.on("tlsClientError", () => {});
  dotServer.on("error", (err) => {
    console.error(`[DNS/dot] error: ${err.message}`);
  });

  return {
    handleWireQuery,
    async start() {
      await Promise.all([
        new Promise((res, rej) => {
          udpServer.once("error", rej);
          udpServer.bind(cfg.dnsPort, cfg.bindIp, () => {
            udpServer.off("error", rej);
            res();
          });
        }),
        new Promise((res, rej) => {
          tcpServer.once("error", rej);
          tcpServer.listen(cfg.dnsPort, cfg.bindIp, () => {
            tcpServer.off("error", rej);
            res();
          });
        }),
        new Promise((res, rej) => {
          dotServer.once("error", rej);
          dotServer.listen(cfg.dotPort, cfg.bindIp, () => {
            dotServer.off("error", rej);
            res();
          });
        }),
      ]);
    },
    close() {
      try { udpServer.close(); } catch {}
      try { tcpServer.close(); } catch {}
      try { dotServer.close(); } catch {}
    },
  };
}

module.exports = {
  QTYPE,
  parseDnsQuestion,
  buildAnswerA,
  buildEmptyNoError,
  createUpstreamResolver,
  createDnsServers,
};
