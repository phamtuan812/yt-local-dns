"use strict";

const crypto = require("node:crypto");
const zlib = require("node:zlib");

const UMP_PART = {
  ONESIE_HEADER: 10,
  ONESIE_DATA: 11,
};

const ONESIE_HEADER_TYPE = {
  ONESIE_PLAYER_RESPONSE: 0,
  ENCRYPTED_INNERTUBE_RESPONSE_PART: 25,
};

const COMPRESSION = {
  NONE: 0,
  GZIP: 1,
  BROTLI: 2,
};

// ---------------- UMP VarInt (prefix-unary length encoded, 1..5 bytes) ----------------

function umpVarIntSize(firstByte) {
  for (let n = 1; n <= 5; n++) {
    if ((firstByte & (0x80 >> (n - 1))) === 0) return n;
  }
  throw new Error(`Invalid UMP varint lead byte: 0x${firstByte.toString(16)}`);
}

function tryReadUmpVarInt(buf, offset) {
  if (offset >= buf.length) return null;
  const b0 = buf[offset];
  const size = umpVarIntSize(b0);
  if (offset + size > buf.length) return null;

  let value = 0;
  let shift = 0;
  if (size !== 5) {
    shift = 8 - size;
    value = b0 & ((1 << shift) - 1);
  }
  for (let i = 1; i < size; i++) {
    value = (value | (buf[offset + i] << shift)) >>> 0;
    shift += 8;
  }
  return { value, nextOffset: offset + size };
}

function encodeUmpVarInt(value) {
  const v = value >>> 0;
  if (v < 128) {
    return Buffer.from([v]);
  }
  if (v < 16384) {
    return Buffer.from([(v & 0x3f) | 0x80, (v >>> 6) & 0xff]);
  }
  if (v < 2097152) {
    return Buffer.from([
      (v & 0x1f) | 0xc0,
      (v >>> 5) & 0xff,
      (v >>> 13) & 0xff,
    ]);
  }
  if (v < 268435456) {
    return Buffer.from([
      (v & 0x0f) | 0xe0,
      (v >>> 4) & 0xff,
      (v >>> 12) & 0xff,
      (v >>> 20) & 0xff,
    ]);
  }
  return Buffer.from([
    0xf0,
    v & 0xff,
    (v >>> 8) & 0xff,
    (v >>> 16) & 0xff,
    (v >>> 24) & 0xff,
  ]);
}

function encodeUmpPart(type, dataBuf) {
  return Buffer.concat([
    encodeUmpVarInt(type),
    encodeUmpVarInt(dataBuf.length),
    dataBuf,
  ]);
}

// ---------------- Minimal Wire-Preserving Protobuf Helpers ----------------

function readPbVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length && shift < 70n) {
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
  }
  throw new Error("Truncated or invalid protobuf varint");
}

function writePbVarint(value) {
  let v = typeof value === "bigint" ? value : BigInt(value);
  if (v < 0n) {
    v = BigInt.asUintN(64, v);
  }
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) b |= 0x80;
    bytes.push(b);
  } while (v !== 0n);
  return Buffer.from(bytes);
}

function encodePbTag(fieldNo, wireType) {
  return writePbVarint((BigInt(fieldNo) << 3n) | BigInt(wireType));
}

function encodePbBytesField(fieldNo, bytes) {
  return Buffer.concat([
    encodePbTag(fieldNo, 2),
    writePbVarint(bytes.length),
    bytes,
  ]);
}

function encodePbVarintField(fieldNo, value) {
  return Buffer.concat([encodePbTag(fieldNo, 0), writePbVarint(value)]);
}

function iterPbFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    const tagRes = readPbVarint(buf, pos);
    pos = tagRes.nextOffset;
    const fieldNo = Number(tagRes.value >> 3n);
    const wireType = Number(tagRes.value & 7n);
    if (fieldNo <= 0) throw new Error(`Invalid protobuf field number: ${fieldNo}`);

    if (wireType === 0) {
      const valRes = readPbVarint(buf, pos);
      pos = valRes.nextOffset;
      fields.push({
        fieldNo,
        wireType,
        varint: valRes.value,
        raw: buf.subarray(start, pos),
      });
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) throw new Error("Truncated protobuf fixed64");
      pos += 8;
      fields.push({ fieldNo, wireType, raw: buf.subarray(start, pos) });
    } else if (wireType === 2) {
      const lenRes = readPbVarint(buf, pos);
      const len = Number(lenRes.value);
      pos = lenRes.nextOffset;
      if (len < 0 || pos + len > buf.length) {
        throw new Error("Truncated protobuf length-delimited field");
      }
      const data = buf.subarray(pos, pos + len);
      pos += len;
      fields.push({ fieldNo, wireType, data, raw: buf.subarray(start, pos) });
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) throw new Error("Truncated protobuf fixed32");
      pos += 4;
      fields.push({ fieldNo, wireType, raw: buf.subarray(start, pos) });
    } else {
      throw new Error(`Unsupported protobuf wireType ${wireType} at field ${fieldNo}`);
    }
  }
  return fields;
}

// ---------------- Onesie Message Codecs ----------------

function extractOnesieEncryptedClientKey(onesieReqBuf) {
  if (!Buffer.isBuffer(onesieReqBuf) || onesieReqBuf.length === 0) return null;
  try {
    const outerFields = iterPbFields(onesieReqBuf);
    for (const f of outerFields) {
      if (f.fieldNo === 3 && f.wireType === 2) {
        const innerFields = iterPbFields(f.data);
        for (const inner of innerFields) {
          if (inner.fieldNo === 5 && inner.wireType === 2 && inner.data.length > 0) {
            return Buffer.from(inner.data);
          }
        }
      }
    }
  } catch {}
  return null;
}

function decodeCryptoParams(buf) {
  const fields = iterPbFields(buf);
  const out = {
    hmac: Buffer.alloc(0),
    iv: Buffer.alloc(0),
    compressionType: COMPRESSION.NONE,
    hasCompressionField: false,
    unknownRaw: [],
  };
  for (const f of fields) {
    if (f.fieldNo === 4 && f.wireType === 2) {
      out.hmac = f.data;
    } else if (f.fieldNo === 5 && f.wireType === 2) {
      out.iv = f.data;
    } else if (f.fieldNo === 6 && f.wireType === 0) {
      out.compressionType = Number(f.varint);
      out.hasCompressionField = true;
    } else {
      out.unknownRaw.push(f.raw);
    }
  }
  return out;
}

function encodeCryptoParams(cp) {
  const chunks = [];
  if (cp.hmac.length > 0) chunks.push(encodePbBytesField(4, cp.hmac));
  if (cp.iv.length > 0) chunks.push(encodePbBytesField(5, cp.iv));
  if (cp.hasCompressionField || cp.compressionType !== COMPRESSION.NONE) {
    chunks.push(encodePbVarintField(6, cp.compressionType));
  }
  for (const raw of cp.unknownRaw) chunks.push(raw);
  return Buffer.concat(chunks);
}

function parseOnesieHeaderInfo(headerBuf) {
  const info = {
    type: -1,
    cryptoParams: null,
  };
  try {
    const fields = iterPbFields(headerBuf);
    for (const f of fields) {
      if (f.fieldNo === 1 && f.wireType === 0) {
        info.type = Number(f.varint);
      } else if (f.fieldNo === 4 && f.wireType === 2) {
        info.cryptoParams = decodeCryptoParams(f.data);
      }
    }
  } catch {}
  return info;
}

function rebuildOnesieHeaderWithCryptoParams(headerBuf, newCryptoParams) {
  const fields = iterPbFields(headerBuf);
  const encodedCp = encodeCryptoParams(newCryptoParams);
  const outChunks = [];
  let replaced = false;
  for (const f of fields) {
    if (f.fieldNo === 4 && f.wireType === 2) {
      outChunks.push(encodePbBytesField(4, encodedCp));
      replaced = true;
    } else {
      outChunks.push(f.raw);
    }
  }
  if (!replaced) {
    outChunks.push(encodePbBytesField(4, encodedCp));
  }
  return Buffer.concat(outChunks);
}

function parseOnesieHeaderType(headerBuf) {
  return parseOnesieHeaderInfo(headerBuf).type;
}

function decodeEncryptedInnertubeResponsePart(buf) {
  const fields = iterPbFields(buf);
  const out = {
    encryptedContent: Buffer.alloc(0),
    hmac: Buffer.alloc(0),
    iv: Buffer.alloc(0),
    compressionAlgorithm: COMPRESSION.NONE,
    hasCompressionField: false,
    unknownRaw: [],
  };

  for (const f of fields) {
    if (f.fieldNo === 1 && f.wireType === 2) {
      out.encryptedContent = f.data;
    } else if (f.fieldNo === 2 && f.wireType === 2) {
      out.hmac = f.data;
    } else if (f.fieldNo === 3 && f.wireType === 2) {
      out.iv = f.data;
    } else if (f.fieldNo === 4 && f.wireType === 0) {
      out.compressionAlgorithm = Number(f.varint);
      out.hasCompressionField = true;
    } else {
      out.unknownRaw.push(f.raw);
    }
  }
  return out;
}

function encodeEncryptedInnertubeResponsePart(part) {
  const chunks = [];
  if (part.encryptedContent.length > 0) {
    chunks.push(encodePbBytesField(1, part.encryptedContent));
  }
  if (part.hmac.length > 0) {
    chunks.push(encodePbBytesField(2, part.hmac));
  }
  if (part.iv.length > 0) {
    chunks.push(encodePbBytesField(3, part.iv));
  }
  if (part.hasCompressionField || part.compressionAlgorithm !== COMPRESSION.NONE) {
    chunks.push(encodePbVarintField(4, part.compressionAlgorithm));
  }
  for (const raw of part.unknownRaw) {
    chunks.push(raw);
  }
  return Buffer.concat(chunks);
}

// ---------------- Onesie AES-128-CTR + HMAC-SHA256 ----------------

class OnesieCrypto {
  constructor(clientKeyBytes) {
    if (!Buffer.isBuffer(clientKeyBytes) || clientKeyBytes.length < 32) {
      throw new Error(`Invalid Onesie clientKey length: ${clientKeyBytes?.length ?? 0}`);
    }
    this.aesKey = clientKeyBytes.subarray(0, 16);
    this.hmacKey = clientKeyBytes.subarray(16, 32);
  }

  computeHmac(encryptedContent, iv, order = "ct+iv") {
    const h = crypto.createHmac("sha256", this.hmacKey);
    if (order === "iv+ct") {
      h.update(iv).update(encryptedContent);
    } else {
      h.update(encryptedContent).update(iv);
    }
    return h.digest();
  }

  decryptWithOrder(encryptedContent, iv, hmac) {
    if (iv.length !== 16) {
      throw new Error(`Invalid Onesie IV length: ${iv.length}`);
    }
    let matchedOrder = null;
    const hCtIv = this.computeHmac(encryptedContent, iv, "ct+iv");
    if (hmac.length === hCtIv.length && crypto.timingSafeEqual(hmac, hCtIv)) {
      matchedOrder = "ct+iv";
    } else {
      const hIvCt = this.computeHmac(encryptedContent, iv, "iv+ct");
      if (hmac.length === hIvCt.length && crypto.timingSafeEqual(hmac, hIvCt)) {
        matchedOrder = "iv+ct";
      }
    }
    if (!matchedOrder) {
      throw new Error("Onesie HMAC verification failed");
    }
    const decipher = crypto.createDecipheriv("aes-128-ctr", this.aesKey, iv);
    const plaintext = Buffer.concat([decipher.update(encryptedContent), decipher.final()]);
    return { plaintext, hmacOrder: matchedOrder };
  }

  decrypt(part) {
    return this.decryptWithOrder(part.encryptedContent, part.iv, part.hmac).plaintext;
  }

  encrypt(plaintext, iv, order = "ct+iv") {
    const cipher = crypto.createCipheriv("aes-128-ctr", this.aesKey, iv);
    const encryptedContent = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const hmac = this.computeHmac(encryptedContent, iv, order);
    return { encryptedContent, hmac };
  }
}

// ---------------- OnesieInnertubeResponse <-> Watch Patch Bridge ----------------

function isGzipMagic(buf) {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function isPlayabilityStatusBlob(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > 8192) return false;
  try {
    const fields = iterPbFields(buf);
    let hasStatusOrEmbed = false;
    let hasKnownPsField = false;
    for (const f of fields) {
      if ((f.fieldNo === 1 || f.fieldNo === 9) && f.wireType === 0) hasStatusOrEmbed = true;
      if ((f.fieldNo === 10 || f.fieldNo === 11 || f.fieldNo === 21 || f.fieldNo === 24 || f.fieldNo === 31) && f.wireType === 2) {
        hasKnownPsField = true;
      }
    }
    return hasStatusOrEmbed || hasKnownPsField;
  } catch {
    return false;
  }
}

function looksLikePlayerMessage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return false;
  try {
    const fields = iterPbFields(buf);
    let field2 = null;
    let hasPlayerExtras = false;
    for (const f of fields) {
      if (f.fieldNo === 2 && f.wireType === 2) field2 = f.data;
      if ((f.fieldNo === 4 || f.fieldNo === 7 || f.fieldNo === 9 || f.fieldNo === 10 || f.fieldNo === 11 || f.fieldNo === 68) && f.wireType === 2) {
        hasPlayerExtras = true;
      }
    }
    if (!field2 || !hasPlayerExtras) return false;
    return isPlayabilityStatusBlob(field2);
  } catch {
    return false;
  }
}

function classifyInnerProtoPayload(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return "unknown";
  let fields;
  try {
    fields = iterPbFields(buf);
  } catch {
    return "unknown";
  }

  let field1Items = [];
  let field2 = null;
  let field3 = null;
  let hasNextFields = false;
  let hasPlayerExtras = false;

  for (const f of fields) {
    if (f.fieldNo === 1 && f.wireType === 2) field1Items.push(f.data);
    else if (f.fieldNo === 2 && f.wireType === 2) field2 = f.data;
    else if (f.fieldNo === 3 && f.wireType === 2) field3 = f.data;
    else if ((f.fieldNo === 7 || f.fieldNo === 8) && f.wireType === 2) hasNextFields = true;
    if ((f.fieldNo === 4 || f.fieldNo === 7 || f.fieldNo === 9 || f.fieldNo === 10 || f.fieldNo === 11 || f.fieldNo === 68) && f.wireType === 2) {
      hasPlayerExtras = true;
    }
  }

  // 1. Raw Player: field 2 is PlayabilityStatus (small) + has StreamingData/VideoDetails/PlaybackTracking/Ads
  if (field2 && hasPlayerExtras && isPlayabilityStatusBlob(field2)) {
    return "player";
  }

  // 2. Watch.Content: field 2 is a full Player message OR field 3 is a Next message
  if ((field2 && looksLikePlayerMessage(field2)) || field3) {
    return "watch-content";
  }

  // 3. Full Watch (get_watch): repeated field 1 containing Watch.Content (field 2 Player or field 3 Next)
  if (!field2 && !field3 && field1Items.length > 0) {
    for (const item of field1Items) {
      try {
        const sub = iterPbFields(item);
        if (sub.some((s) => (s.fieldNo === 2 || s.fieldNo === 3) && s.wireType === 2)) {
          return "watch";
        }
      } catch {}
    }
  }

  // 4. Raw Next: field 7 / field 8 without field 2/3
  if (!field2 && !field3 && hasNextFields) {
    return "next";
  }

  return "unknown";
}

function patchSingleInnerPayload(rawBody, handlers) {
  let body = rawBody;
  const wasGzipped = isGzipMagic(body);
  if (wasGzipped) {
    try {
      body = zlib.gunzipSync(body);
    } catch {
      return { modified: false, body: rawBody, shape: "gzip-err" };
    }
  }

  const shape = classifyInnerProtoPayload(body);
  let res = null;

  if (shape === "player" && handlers.patchPlayerFn) {
    res = handlers.patchPlayerFn(body);
  } else if (shape === "watch" && handlers.patchWatchFn) {
    res = handlers.patchWatchFn(body);
  } else if (shape === "watch-content" && handlers.patchWatchFn) {
    const wrapped = encodePbBytesField(1, body);
    const wRes = handlers.patchWatchFn(wrapped);
    if (wRes && wRes.modified && Buffer.isBuffer(wRes.body)) {
      const f1 = iterPbFields(wRes.body).find((f) => f.fieldNo === 1 && f.wireType === 2);
      if (f1) {
        res = { modified: true, body: f1.data };
      }
    }
  } else if (shape === "next" && handlers.patchNextFn) {
    res = handlers.patchNextFn(body);
  }

  if (!res || !res.modified || !Buffer.isBuffer(res.body)) {
    return { modified: false, body: rawBody, shape };
  }

  const finalBody = wasGzipped ? zlib.gzipSync(res.body, { level: 1 }) : res.body;
  return { modified: true, body: finalBody, shape: wasGzipped ? `${shape}+gz` : shape };
}

function patchOnesieInnertubeResponse(onesieRespBuf, handlersOrWatchFn) {
  const handlers =
    typeof handlersOrWatchFn === "function"
      ? { patchWatchFn: handlersOrWatchFn }
      : handlersOrWatchFn || {};

  const fields = iterPbFields(onesieRespBuf);
  let hasField4 = false;
  let anyModified = false;
  const shapes = [];
  const outChunks = [];

  for (const f of fields) {
    if (f.fieldNo === 4 && f.wireType === 2) {
      hasField4 = true;
      const r = patchSingleInnerPayload(f.data, handlers);
      shapes.push(r.shape);
      if (r.modified) {
        anyModified = true;
        outChunks.push(encodePbBytesField(4, r.body));
      } else {
        outChunks.push(f.raw);
      }
    } else {
      outChunks.push(f.raw);
    }
  }

  if (hasField4) {
    if (!anyModified) {
      return { modified: false, body: onesieRespBuf, shapes };
    }
    return { modified: true, body: Buffer.concat(outChunks), shapes };
  }

  // Fallback: decrypted payload itself is directly a Player/Watch/Next message (no OnesieInnertubeResponse wrapper)
  const direct = patchSingleInnerPayload(onesieRespBuf, handlers);
  return { modified: direct.modified, body: direct.body, shapes: [`direct:${direct.shape}`] };
}

function decompressWithMode(buf, mode) {
  let effectiveMode = mode;
  if (effectiveMode === COMPRESSION.NONE && isGzipMagic(buf)) {
    effectiveMode = COMPRESSION.GZIP;
  }
  let plain = buf;
  if (effectiveMode === COMPRESSION.GZIP) {
    plain = zlib.gunzipSync(buf);
  } else if (effectiveMode === COMPRESSION.BROTLI) {
    plain = zlib.brotliDecompressSync(buf);
  }
  return { plain, effectiveMode };
}

function recompressWithMode(buf, mode) {
  if (mode === COMPRESSION.GZIP) return zlib.gzipSync(buf, { level: 1 });
  if (mode === COMPRESSION.BROTLI) return zlib.brotliCompressSync(buf);
  return buf;
}

function patchPlayerResponsePartData(headerBuf, headerInfo, rawDataBuf, cryptoEngine, handlersOrWatchFn) {
  const cp = headerInfo.cryptoParams;
  const hasCrypto = Boolean(cp && cp.iv.length === 16 && cp.hmac.length > 0);

  if (hasCrypto) {
    const { plaintext, hmacOrder } = cryptoEngine.decryptWithOrder(rawDataBuf, cp.iv, cp.hmac);
    const { plain, effectiveMode } = decompressWithMode(plaintext, cp.compressionType);
    const patched = patchOnesieInnertubeResponse(plain, handlersOrWatchFn);
    if (!patched.modified) {
      return {
        modified: false,
        headerBuf,
        dataBuf: rawDataBuf,
        rawLen: plain.length,
        patchedLen: plain.length,
        shapes: (patched.shapes || []).map((s) => `h0:${s}`),
      };
    }
    const recompressed = recompressWithMode(patched.body, effectiveMode);
    const { encryptedContent, hmac } = cryptoEngine.encrypt(recompressed, cp.iv, hmacOrder);
    const rebuiltHeader = rebuildOnesieHeaderWithCryptoParams(headerBuf, {
      ...cp,
      hmac,
    });
    return {
      modified: true,
      headerBuf: rebuiltHeader,
      dataBuf: encryptedContent,
      rawLen: plain.length,
      patchedLen: patched.body.length,
      shapes: (patched.shapes || []).map((s) => `h0:${s}`),
    };
  }

  // Unencrypted ONESIE_PLAYER_RESPONSE
  const { plain, effectiveMode } = decompressWithMode(rawDataBuf, COMPRESSION.NONE);
  const patched = patchOnesieInnertubeResponse(plain, handlersOrWatchFn);
  if (!patched.modified) {
    return {
      modified: false,
      headerBuf,
      dataBuf: rawDataBuf,
      rawLen: plain.length,
      patchedLen: plain.length,
      shapes: (patched.shapes || []).map((s) => `h0-plain:${s}`),
    };
  }
  return {
    modified: true,
    headerBuf,
    dataBuf: recompressWithMode(patched.body, effectiveMode),
    rawLen: plain.length,
    patchedLen: patched.body.length,
    shapes: (patched.shapes || []).map((s) => `h0-plain:${s}`),
  };
}

function patchEncryptedResponsePartData(partDataBuf, cryptoEngine, handlersOrWatchFn) {
  const part = decodeEncryptedInnertubeResponsePart(partDataBuf);
  if (part.encryptedContent.length === 0 || part.iv.length === 0) {
    return { modified: false, data: partDataBuf, rawLen: 0, patchedLen: 0, shapes: ["empty-enc"] };
  }

  const { plaintext, hmacOrder } = cryptoEngine.decryptWithOrder(
    part.encryptedContent,
    part.iv,
    part.hmac
  );
  const { plain: plainProto, effectiveMode } = decompressWithMode(
    plaintext,
    part.compressionAlgorithm
  );

  const patched = patchOnesieInnertubeResponse(plainProto, handlersOrWatchFn);
  if (!patched.modified) {
    return {
      modified: false,
      data: partDataBuf,
      rawLen: plainProto.length,
      patchedLen: plainProto.length,
      shapes: patched.shapes || [],
    };
  }

  const recompressed = recompressWithMode(patched.body, effectiveMode);
  const { encryptedContent, hmac } = cryptoEngine.encrypt(recompressed, part.iv, hmacOrder);
  const rebuilt = encodeEncryptedInnertubeResponsePart({
    ...part,
    encryptedContent,
    hmac,
  });

  return {
    modified: true,
    data: rebuilt,
    rawLen: plainProto.length,
    patchedLen: patched.body.length,
    shapes: patched.shapes || [],
  };
}

// ---------------- Streaming UMP Frame Patcher ----------------

function createUmpStreamPatcher({
  clientKey,
  patchWatchFn,
  patchPlayerFn,
  patchNextFn,
  maxPartBytes = 25 * 1024 * 1024,
}) {
  const cryptoEngine = new OnesieCrypto(clientKey);
  const handlers = { patchWatchFn, patchPlayerFn, patchNextFn };
  let acc = Buffer.alloc(0);
  // pendingMode: null | "enc25" | "h0"
  let pendingMode = null;
  let pendingHeaderBuf = null;
  let pendingHeaderInfo = null;
  let pendingDataChunks = [];
  let lastHeaderInfo = null;
  let patchedParts = 0;
  let encryptedSeen = 0;
  let totalRawBytes = 0;
  let totalPatchedBytes = 0;
  let seenNonOnesiePart = false;
  const partTypesSeen = new Set();
  const onesieHeaderTypesSeen = new Set();
  const headerDataDiag = [];
  const shapesSeen = [];

  function flushPending(outParts) {
    if (!pendingMode) return;
    const mode = pendingMode;
    const hdrBuf = pendingHeaderBuf;
    const hdrInfo = pendingHeaderInfo;
    const chunks = pendingDataChunks;
    pendingMode = null;
    pendingHeaderBuf = null;
    pendingHeaderInfo = null;
    pendingDataChunks = [];

    if (mode === "enc25") {
      if (chunks.length === 0) return;
      const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      encryptedSeen++;
      const res = patchEncryptedResponsePartData(combined, cryptoEngine, handlers);
      if (res.shapes?.length) shapesSeen.push(...res.shapes);
      if (res.modified) {
        patchedParts++;
        totalRawBytes += res.rawLen;
        totalPatchedBytes += res.patchedLen;
      }
      outParts.push(encodeUmpPart(UMP_PART.ONESIE_DATA, res.data));
      return;
    }

    if (mode === "h0") {
      if (chunks.length === 0) {
        if (hdrBuf) outParts.push(encodeUmpPart(UMP_PART.ONESIE_HEADER, hdrBuf));
        return;
      }
      const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      encryptedSeen++;
      try {
        const res = patchPlayerResponsePartData(hdrBuf, hdrInfo, combined, cryptoEngine, handlers);
        if (res.shapes?.length) shapesSeen.push(...res.shapes);
        if (res.modified) {
          patchedParts++;
          totalRawBytes += res.rawLen;
          totalPatchedBytes += res.patchedLen;
        }
        outParts.push(encodeUmpPart(UMP_PART.ONESIE_HEADER, res.headerBuf));
        outParts.push(encodeUmpPart(UMP_PART.ONESIE_DATA, res.dataBuf));
      } catch (err) {
        const cp = hdrInfo?.cryptoParams;
        console.error(
          `[UMP/H0-WARN] ${err.message} (data=${combined.length}B iv=${cp?.iv?.length ?? 0} hmac=${cp?.hmac?.length ?? 0} comp=${cp?.compressionType ?? -1})`
        );
        headerDataDiag.push(`h0-err:${err.message}`);
        // Preserve original frames so active HTTP/2 stream never breaks mid-flight
        outParts.push(encodeUmpPart(UMP_PART.ONESIE_HEADER, hdrBuf));
        outParts.push(encodeUmpPart(UMP_PART.ONESIE_DATA, combined));
      }
    }
  }

  function push(chunk) {
    if (chunk && chunk.length > 0) {
      acc = acc.length === 0 ? Buffer.from(chunk) : Buffer.concat([acc, chunk]);
    }
    const outParts = [];
    let offset = 0;

    while (offset < acc.length) {
      const typeRes = tryReadUmpVarInt(acc, offset);
      if (!typeRes) break;
      const sizeRes = tryReadUmpVarInt(acc, typeRes.nextOffset);
      if (!sizeRes) break;

      const partType = typeRes.value;
      const partSize = sizeRes.value;
      if (partSize > maxPartBytes) {
        throw new Error(`UMP part size exceeds limit: ${partSize}`);
      }
      const dataStart = sizeRes.nextOffset;
      const dataEnd = dataStart + partSize;
      if (dataEnd > acc.length) break;

      const partData = acc.subarray(dataStart, dataEnd);
      offset = dataEnd;
      partTypesSeen.add(partType);

      if (partType === UMP_PART.ONESIE_DATA && pendingMode) {
        pendingDataChunks.push(Buffer.from(partData));
        continue;
      }

      if (pendingMode) {
        flushPending(outParts);
      }

      if (partType === UMP_PART.ONESIE_HEADER) {
        const hdrInfo = parseOnesieHeaderInfo(partData);
        lastHeaderInfo = hdrInfo;
        onesieHeaderTypesSeen.add(hdrInfo.type);

        if (hdrInfo.type === ONESIE_HEADER_TYPE.ENCRYPTED_INNERTUBE_RESPONSE_PART) {
          pendingMode = "enc25";
          outParts.push(encodeUmpPart(partType, partData));
        } else if (hdrInfo.type === ONESIE_HEADER_TYPE.ONESIE_PLAYER_RESPONSE) {
          // Hold header until following ONESIE_DATA completes so CryptoParams.hmac can be updated
          pendingMode = "h0";
          pendingHeaderBuf = Buffer.from(partData);
          pendingHeaderInfo = hdrInfo;
        } else {
          outParts.push(encodeUmpPart(partType, partData));
        }
      } else {
        if (partType === UMP_PART.ONESIE_DATA && lastHeaderInfo && headerDataDiag.length < 12) {
          const cp = lastHeaderInfo.cryptoParams;
          headerDataDiag.push(
            `t${lastHeaderInfo.type}:d${partData.length}:cp${cp ? `${cp.iv.length}/${cp.hmac.length}` : "0"}`
          );
        }
        if (partType !== UMP_PART.ONESIE_DATA) {
          seenNonOnesiePart = true;
          lastHeaderInfo = null;
        }
        outParts.push(encodeUmpPart(partType, partData));
      }
    }

    if (offset > 0) {
      acc = offset === acc.length ? Buffer.alloc(0) : Buffer.from(acc.subarray(offset));
    }

    return outParts.length > 0 ? Buffer.concat(outParts) : Buffer.alloc(0);
  }

  function finish() {
    const outParts = [];
    if (pendingMode) {
      flushPending(outParts);
    }
    if (acc.length > 0) {
      outParts.push(acc);
      acc = Buffer.alloc(0);
    }
    return outParts.length > 0 ? Buffer.concat(outParts) : Buffer.alloc(0);
  }

  return {
    push,
    finish,
    isPendingEncrypted() {
      return pendingMode !== null;
    },
    shouldFlushHeaders() {
      if (pendingMode !== null) return false;
      return patchedParts > 0 || encryptedSeen > 0 || seenNonOnesiePart;
    },
    getStats() {
      return {
        patchedParts,
        encryptedSeen,
        totalRawBytes,
        totalPatchedBytes,
        partTypes: [...partTypesSeen],
        onesieHeaderTypes: [...onesieHeaderTypesSeen],
        headerDataDiag,
        shapes: shapesSeen,
      };
    },
  };
}

module.exports = {
  UMP_PART,
  ONESIE_HEADER_TYPE,
  COMPRESSION,
  encodeUmpVarInt,
  tryReadUmpVarInt,
  encodeUmpPart,
  encodePbBytesField,
  encodePbVarintField,
  iterPbFields,
  extractOnesieEncryptedClientKey,
  decodeCryptoParams,
  encodeCryptoParams,
  parseOnesieHeaderInfo,
  rebuildOnesieHeaderWithCryptoParams,
  parseOnesieHeaderType,
  decodeEncryptedInnertubeResponsePart,
  encodeEncryptedInnertubeResponsePart,
  OnesieCrypto,
  patchOnesieInnertubeResponse,
  patchPlayerResponsePartData,
  patchEncryptedResponsePartData,
  createUmpStreamPatcher,
};
