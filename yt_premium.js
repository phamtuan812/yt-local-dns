"use strict";

const YOUTUBE_LOGO_ICON_TYPE = 158;
const DEFAULT_PREMIUM_LOGO_ICON_TYPE = 537; // Verified live from iOS YouTube Premium /youtubei/v1/guide (YOUTUBE_PREMIUM_LOGO = 537)

const HTML_HOSTS = new Set([
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
]);

const HTML_STYLE_ID = "yt-local-dns-premium-style";
const HTML_SCRIPT_ID = "yt-local-dns-premium-script";

// Verified InnerTube Protobuf field numbers
const PB_FIELD = {
  // Guide
  GUIDE_ITEMS: 4,
  GUIDE_OFFLINE_ITEMS: 6,
  GUIDE_SECTION_RENDERER: 117866661,
  MOBILE_TOPBAR_RENDERER: 123267149,
  TOPBAR_LOGO_WRAPPER: 9,
  TOPBAR_LOGO_RENDERER: 95143705,

  // Browse / Next / Search
  BROWSE_CONTENTS: 9,
  BROWSE_ACTIONS: 10,
  BROWSE_HEADER: 13,
  BROWSE_INTERSTITIALS: 30,
  FEED_TABBED_HEADER_RENDERER: 50236216,
  SINGLE_COLUMN_RESULTS: 58173949,
  TAB_RENDERER: 58174010,
  SECTION_LIST_RENDERER: 49399797,
  ITEM_SECTION_RENDERER: 50195462,
  SHELF_RENDERER: 51845067,
  REEL_SHELF_RENDERER: 51431404,
  ELEMENT_RENDERER: 153515154,
  VIDEO_RENDERER_CONTENT: 172660663,
  LAYOUT_RENDER: 183314536,
  NEXT_CONTENT: 7,
  NEXT_ACTIONS: 8,
  NEXT_RESULT: 51779735,
  SEARCH_CONTENT: 4,
  SEARCH_COMMANDS: 7,

  // Account Menu
  MULTI_PAGE_MENU_RENDERER: 120770929,
  MULTI_PAGE_MENU_SECTION_RENDERER: 120770929, // container variant
  COMPACT_LINK_RENDERER: 79129962,

  // Settings
  SETTING_ITEMS: 6,
  SETTING_COLLECTION_ITEMS: 7,
  SETTING_CATEGORY_COLLECTION_RENDERER: 66930374,
  BG_PLAYBACK_SETTING_RENDERER: 88478200,

  // Player / Watch
  PLAYER_PLAYABILITY_STATUS: 2,
  PLAYER_STREAMING_DATA: 4,
  STREAMING_ADAPTIVE_FORMATS: 3,
  PLAYER_AD_PLACEMENTS: 7,
  PLAYER_AD_SLOTS: 68,
  PLAYABILITY_BG_RENDER: 11,
  PLAYABILITY_PIP_RENDER: 21,
  BG_ABILITY: 64657230,
  PIP_ABILITY: 151635310,
  WATCH_CONTENTS: 1,
  WATCH_PLAYER: 2,
  WATCH_NEXT: 3,
};

// Known InnerTube upsell / promo renderer protobuf extension field numbers
const PB_UPSELL_RENDERER_FIELDS = new Set([
  96907215,  // mealbarPromoRenderer
  155778313, // statementBannerRenderer
  140810778, // bannerPromoRenderer
  152873793, // upsellDialogRenderer
  133765738, // unlimitedOfferModuleRenderer / offerModuleRenderer
]);

const UPSELL_TEXT_RE =
  /\b(get youtube premium|try youtube premium|get music premium|try music premium|youtube premium free|upgrade to youtube premium|upgrade to premium|try it free|try premium|get premium)\b|mua youtube premium|dùng thử youtube premium|dùng thử miễn phí|nâng cấp lên premium/i;

const UPSELL_MARKER_STRINGS = [
  "SPunlimited",
  "image_centric_interstitial.eml",
  "mealbar_promo",
  "premium_upsell",
  "ypc_get_offers",
  "Get YouTube Premium",
  "Try YouTube Premium",
  "Get Music Premium",
  "Try Music Premium",
  "Mua YouTube Premium",
  "Dùng thử YouTube Premium",
  "Upgrade to YouTube Premium",
];

const JSON_UPSELL_RENDERER_KEYS = new Set([
  "mealbarPromoRenderer",
  "bannerPromoRenderer",
  "statementBannerRenderer",
  "upsellDialogRenderer",
  "offerModuleRenderer",
  "unlimitedOfferModuleRenderer",
  "musicPremiumUpsellRenderer",
  "interstitialPromoRenderer",
  "enforcementMessageViewModel",
]);

const JSON_UPSELL_STRIP_KEYS = new Set([
  "ypcOffers",
  "mealbarPromoRenderer",
  "bannerPromoRenderer",
  "statementBannerRenderer",
  "upsellDialogRenderer",
  "offerModuleRenderer",
  "unlimitedOfferModuleRenderer",
  "musicPremiumUpsellRenderer",
  "interstitialPromoRenderer",
  "enforcementMessageViewModel",
]);

const PREMIUM_BOOL_TRUE_KEYS = new Set([
  "IS_SUBSCRIBER",
  "isSubscriber",
  "isPremium",
  "isYouTubePremiumMember",
  "isPaidMember",
  "hasPremiumSubscription",
]);

// =============================================================================
// 1. Helpers
// =============================================================================

function isPatchableHtmlHost(host) {
  return HTML_HOSTS.has(String(host || "").toLowerCase().split(":")[0]);
}

function isMusicContext({ url = "", host = "", reqHeaders = {} } = {}) {
  const h = String(host || "").toLowerCase();
  const u = String(url || "").toLowerCase();
  const ua = String(reqHeaders["user-agent"] || reqHeaders["User-Agent"] || "").toLowerCase();
  const origin = String(reqHeaders.origin || reqHeaders.Origin || "").toLowerCase();
  const referer = String(reqHeaders.referer || reqHeaders.Referer || "").toLowerCase();
  return (
    h.includes("music.youtube.com") ||
    u.includes("music.youtube.com") ||
    origin.includes("music.youtube.com") ||
    referer.includes("music.youtube.com") ||
    ua.includes("music")
  );
}

function normalizePremiumLogoIconType(val) {
  const n = Number(val);
  if (Number.isInteger(n) && n > 0 && n <= 0x7fffffff) return n;
  return DEFAULT_PREMIUM_LOGO_ICON_TYPE;
}

// =============================================================================
// 2. Wire-Exact Protobuf Codec (BigInt tag safe for high InnerTube field IDs)
// =============================================================================

function encodeVarintBigInt(val) {
  let v = typeof val === "bigint" ? val : BigInt(val);
  if (v < 0n) {
    v = BigInt.asUintN(64, v);
  }
  const out = [];
  while (v > 0x7fn) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function readVarintAt(buf, pos, end) {
  let val = 0n;
  let shift = 0n;
  let p = pos;
  for (let i = 0; i < 10; i++) {
    if (p >= end) throw new RangeError("Protobuf varint premature EOF");
    const b = buf[p++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value: val, nextPos: p };
    }
    shift += 7n;
  }
  throw new Error("Protobuf varint exceeds 10 bytes");
}

function decodeProtobufFields(buf, start = 0, end = buf.length) {
  const fields = [];
  let pos = start;
  while (pos < end) {
    const tagStart = pos;
    const tagRead = readVarintAt(buf, pos, end);
    pos = tagRead.nextPos;
    const tag = tagRead.value;
    const wireType = Number(tag & 7n);
    const fieldNoBig = tag >> 3n;
    if (fieldNoBig <= 0n || fieldNoBig > 536870911n || wireType > 5 || wireType === 4) {
      throw new Error(`Invalid protobuf tag: field=${fieldNoBig} wireType=${wireType}`);
    }
    const no = Number(fieldNoBig);

    if (wireType === 0) {
      const valStart = pos;
      const v = readVarintAt(buf, pos, end);
      pos = v.nextPos;
      fields.push({
        no,
        wireType: 0,
        valueBigInt: v.value,
        value: v.value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v.value) : null,
        raw: buf.subarray(valStart, pos),
      });
    } else if (wireType === 1) {
      if (pos + 8 > end) throw new RangeError("Protobuf bit64 premature EOF");
      fields.push({ no, wireType: 1, data: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 2) {
      const lenRead = readVarintAt(buf, pos, end);
      pos = lenRead.nextPos;
      const len = Number(lenRead.value);
      if (!Number.isSafeInteger(len) || len < 0 || pos + len > end) {
        throw new RangeError(`Protobuf length-delimited out of bounds (len=${len})`);
      }
      fields.push({ no, wireType: 2, data: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wireType === 3) {
      // Group: read until matching EndGroup (wireType 4, same fieldNo)
      const groupBodyStart = pos;
      const stack = [no];
      while (stack.length > 0) {
        const gTag = readVarintAt(buf, pos, end);
        pos = gTag.nextPos;
        const gWt = Number(gTag.value & 7n);
        const gNo = Number(gTag.value >> 3n);
        if (gNo <= 0 || gWt > 5) throw new Error("Invalid protobuf group inner tag");
        if (gWt === 0) {
          pos = readVarintAt(buf, pos, end).nextPos;
        } else if (gWt === 1) {
          pos += 8;
          if (pos > end) throw new RangeError("Protobuf group bit64 EOF");
        } else if (gWt === 2) {
          const l = readVarintAt(buf, pos, end);
          pos = l.nextPos + Number(l.value);
          if (pos > end) throw new RangeError("Protobuf group len EOF");
        } else if (gWt === 3) {
          stack.push(gNo);
        } else if (gWt === 4) {
          const expected = stack.pop();
          if (expected !== gNo) throw new Error("Mismatched protobuf EndGroup tag");
        } else if (gWt === 5) {
          pos += 4;
          if (pos > end) throw new RangeError("Protobuf group bit32 EOF");
        }
      }
      fields.push({ no, wireType: 3, raw: buf.subarray(groupBodyStart, pos), fullStart: tagStart });
    } else if (wireType === 5) {
      if (pos + 4 > end) throw new RangeError("Protobuf bit32 premature EOF");
      fields.push({ no, wireType: 5, data: buf.subarray(pos, pos + 4) });
      pos += 4;
    }
  }
  return fields;
}

function encodeProtobufFields(fields) {
  const parts = [];
  for (const f of fields) {
    const tag = (BigInt(f.no) << 3n) | BigInt(f.wireType);
    parts.push(encodeVarintBigInt(tag));
    if (f.wireType === 0) {
      if (f.modifiedVarint !== undefined) {
        parts.push(encodeVarintBigInt(f.modifiedVarint));
      } else if (f.raw) {
        parts.push(f.raw);
      } else {
        parts.push(encodeVarintBigInt(f.valueBigInt ?? f.value ?? 0));
      }
    } else if (f.wireType === 1 || f.wireType === 5) {
      parts.push(f.data);
    } else if (f.wireType === 2) {
      parts.push(encodeVarintBigInt(f.data.length));
      parts.push(f.data);
    } else if (f.wireType === 3) {
      parts.push(f.raw);
    }
  }
  return Buffer.concat(parts);
}

function pbVarint(no, val) {
  const big = typeof val === "bigint" ? val : BigInt(val);
  return { no, wireType: 0, valueBigInt: big, value: Number(big), modifiedVarint: big };
}

function pbBytes(no, buf) {
  return { no, wireType: 2, data: Buffer.isBuffer(buf) ? buf : Buffer.from(buf) };
}

function pbString(no, str) {
  return { no, wireType: 2, data: Buffer.from(String(str), "utf8") };
}

function pbMessage(no, childFields) {
  return { no, wireType: 2, data: encodeProtobufFields(childFields) };
}

function tryDecodeFields(buf) {
  if (!buf || buf.length === 0) return null;
  try {
    return decodeProtobufFields(buf);
  } catch {
    return null;
  }
}

const UPSELL_EML_RE =
  /(image_centric_interstitial|mealbar_promo|premium_upsell|ypc_get_offers|inline_injection_entrypoint_layout|unlimited_offer)/i;

const STRICT_FEED_UPSELL_MARKERS = [
  "SPunlimited",
  "image_centric_interstitial.eml",
  "mealbar_promo",
  "premium_upsell",
  "ypc_get_offers",
];

function isUpsellPayloadBytes(buf) {
  if (!buf || buf.length < 4 || buf.length > 8192) return false;
  const text = buf.toString("utf8");
  if (text.includes("paid_memberships")) return false;
  for (const marker of UPSELL_MARKER_STRINGS) {
    if (text.includes(marker)) return true;
  }
  return UPSELL_TEXT_RE.test(text);
}

function isStrictFeedLeafUpsellBytes(buf) {
  if (!buf || buf.length < 4 || buf.length > 4096) return false;
  const text = buf.toString("utf8");
  if (text.includes("paid_memberships")) return false;
  for (const marker of STRICT_FEED_UPSELL_MARKERS) {
    if (text.includes(marker)) return true;
  }
  return false;
}

function extractElementRendererEml(entryFields) {
  if (!entryFields) return null;
  for (const f of entryFields) {
    if (f.no === PB_FIELD.ELEMENT_RENDERER && f.wireType === 2) {
      const elemFields = tryDecodeFields(f.data);
      if (!elemFields) return "";
      for (const ef of elemFields) {
        if (ef.no === PB_FIELD.VIDEO_RENDERER_CONTENT && ef.wireType === 2) {
          const vrcFields = tryDecodeFields(ef.data);
          if (!vrcFields) continue;
          for (const vf of vrcFields) {
            if (vf.no === 2 && vf.wireType === 2) {
              const riFields = tryDecodeFields(vf.data);
              if (!riFields) continue;
              for (const rf of riFields) {
                if (rf.no === PB_FIELD.LAYOUT_RENDER && rf.wireType === 2) {
                  const lrFields = tryDecodeFields(rf.data);
                  if (!lrFields) continue;
                  for (const lf of lrFields) {
                    if (lf.no === 1 && lf.wireType === 2) {
                      return lf.data.toString("utf8");
                    }
                  }
                }
              }
            }
          }
        }
      }
      return "";
    }
  }
  return null;
}

function isExplicitInterstitialUpsell(buf) {
  if (!buf || buf.length < 4 || buf.length > 16384) return false;
  const sub = tryDecodeFields(buf);
  if (
    sub &&
    sub.some(
      (sf) =>
        sf.wireType === 2 &&
        (sf.no === PB_FIELD.SECTION_LIST_RENDERER ||
          sf.no === PB_FIELD.ITEM_SECTION_RENDERER ||
          sf.no === PB_FIELD.SINGLE_COLUMN_RESULTS ||
          sf.no === PB_FIELD.SHELF_RENDERER)
    )
  ) {
    return false;
  }
  const eml = sub ? extractElementRendererEml(sub) : null;
  if (eml !== null) {
    return Boolean(eml && UPSELL_EML_RE.test(eml));
  }
  const text = buf.toString("utf8");
  if (text.includes("paid_memberships") || text.includes("video_with_context")) return false;
  return (
    text.includes("image_centric_interstitial.eml") ||
    text.includes("mealbar_promo") ||
    text.includes("premium_upsell") ||
    text.includes("ypc_get_offers")
  );
}

function hasUpsellRendererField(buf) {
  const sub = tryDecodeFields(buf);
  if (!sub) return false;
  for (const f of sub) {
    if (PB_UPSELL_RENDERER_FIELDS.has(f.no)) return true;
  }
  return false;
}

// =============================================================================
// 3. Protobuf Premium Patchers (Per-Structure Wire Mutations)
// =============================================================================

function patchLabelExactText(labelBuf, matchSet, replacement) {
  const fields = tryDecodeFields(labelBuf);
  if (!fields) return { changed: false, data: labelBuf };
  let changed = false;

  for (const f of fields) {
    // Label.runs (field 1) -> Run.text (field 1)
    if (f.no === 1 && f.wireType === 2) {
      const runFields = tryDecodeFields(f.data);
      if (!runFields) continue;
      let runChanged = false;
      for (const rf of runFields) {
        if (rf.no === 1 && rf.wireType === 2) {
          const text = rf.data.toString("utf8");
          if (matchSet.has(text)) {
            rf.data = Buffer.from(replacement, "utf8");
            runChanged = true;
          }
        }
      }
      if (runChanged) {
        f.data = encodeProtobufFields(runFields);
        changed = true;
      }
    }
  }
  return changed ? { changed: true, data: encodeProtobufFields(fields) } : { changed: false, data: labelBuf };
}

function patchTopbarLogoRendererBytes(buf, premiumLogoIconType, brandTitle) {
  const fields = tryDecodeFields(buf);
  if (!fields) return { changed: false, data: buf };
  let changed = false;
  let iconRewritten = false;

  for (const f of fields) {
    // Field 1: iconImage (Icon) -> Field 1: iconType (varint)
    if (f.no === 1 && f.wireType === 2) {
      const iconFields = tryDecodeFields(f.data);
      if (!iconFields) continue;
      let iconChanged = false;
      for (const ic of iconFields) {
        if (ic.no === 1 && ic.wireType === 0 && ic.value === YOUTUBE_LOGO_ICON_TYPE) {
          ic.modifiedVarint = BigInt(premiumLogoIconType);
          ic.value = premiumLogoIconType;
          ic.valueBigInt = BigInt(premiumLogoIconType);
          iconChanged = true;
          iconRewritten = true;
        }
      }
      if (iconChanged) {
        f.data = encodeProtobufFields(iconFields);
        changed = true;
      }
    }
    // Field 2: tooltipText (Label)
    if (f.no === 2 && f.wireType === 2) {
      const lbl = patchLabelExactText(f.data, new Set(["YouTube", "YouTube Home", "YouTube Music"]), brandTitle);
      if (lbl.changed) {
        f.data = lbl.data;
        changed = true;
      }
    }
  }

  // Strip field 8 (overrideEntityKey) when icon was rewritten so entity-store Yoodle doesn't revert it
  let outFields = fields;
  if (iconRewritten) {
    const filtered = fields.filter((f) => !(f.no === 8 && f.wireType === 2));
    if (filtered.length !== fields.length) {
      outFields = filtered;
      changed = true;
    }
  }

  return changed ? { changed: true, data: encodeProtobufFields(outFields) } : { changed: false, data: buf };
}

function walkPatchTopbarLogos(fields, premiumLogoIconType, brandTitle, depth, details) {
  if (depth > 8 || !fields) return false;
  let changed = false;

  for (const f of fields) {
    if (f.wireType !== 2 || f.data.length < 2) continue;

    if (f.no === PB_FIELD.TOPBAR_LOGO_RENDERER) {
      const res = patchTopbarLogoRendererBytes(f.data, premiumLogoIconType, brandTitle);
      if (res.changed) {
        f.data = res.data;
        changed = true;
        if (!details.includes("pb-topbar-logo")) details.push("pb-topbar-logo");
      }
      continue;
    }

    if (f.no === PB_FIELD.MOBILE_TOPBAR_RENDERER) {
      const sub = tryDecodeFields(f.data);
      if (sub && walkPatchTopbarLogos(sub, premiumLogoIconType, brandTitle, depth + 1, details)) {
        f.data = encodeProtobufFields(sub);
        changed = true;
      }
      continue;
    }

    // Descend only into known topbar/guide/header container fields to avoid unnecessary deep scans
    if (
      f.no === PB_FIELD.GUIDE_ITEMS ||
      f.no === PB_FIELD.GUIDE_OFFLINE_ITEMS ||
      f.no === PB_FIELD.TOPBAR_LOGO_WRAPPER ||
      f.no === PB_FIELD.BROWSE_HEADER ||
      f.no === 1 ||
      f.no === 2 ||
      f.no === 4 ||
      f.no === 6 ||
      f.no === 9
    ) {
      const sub = tryDecodeFields(f.data);
      if (sub && walkPatchTopbarLogos(sub, premiumLogoIconType, brandTitle, depth + 1, details)) {
        f.data = encodeProtobufFields(sub);
        changed = true;
      }
    }
  }

  return changed;
}

function patchGuideUpsells(fields, details) {
  let changed = false;
  for (const f of fields) {
    if ((f.no === PB_FIELD.GUIDE_ITEMS || f.no === PB_FIELD.GUIDE_OFFLINE_ITEMS) && f.wireType === 2) {
      const itemFields = tryDecodeFields(f.data);
      if (!itemFields) continue;
      let itemChanged = false;
      for (const sf of itemFields) {
        if (sf.no === PB_FIELD.GUIDE_SECTION_RENDERER && sf.wireType === 2) {
          const secFields = tryDecodeFields(sf.data);
          if (!secFields) continue;
          const kept = [];
          let secChanged = false;
          for (const rf of secFields) {
            if (rf.no === 1 && rf.wireType === 2 && isUpsellPayloadBytes(rf.data)) {
              secChanged = true;
              continue;
            }
            kept.push(rf);
          }
          if (secChanged) {
            sf.data = encodeProtobufFields(kept);
            itemChanged = true;
            if (!details.includes("pb-guide-upsell-stripped")) details.push("pb-guide-upsell-stripped");
          }
        }
      }
      if (itemChanged) {
        f.data = encodeProtobufFields(itemFields);
        changed = true;
      }
    }
  }
  return changed;
}

function stripSectionListUpsells(fields, depth, details) {
  if (depth > 9 || !fields) return false;
  let changed = false;

  for (let i = fields.length - 1; i >= 0; i--) {
    const f = fields[i];
    if (f.wireType !== 2) continue;

    if (PB_UPSELL_RENDERER_FIELDS.has(f.no)) {
      fields.splice(i, 1);
      changed = true;
      if (!details.includes("pb-upsell-renderer-stripped")) details.push("pb-upsell-renderer-stripped");
      continue;
    }

    if (
      f.no === PB_FIELD.SECTION_LIST_RENDERER ||
      f.no === PB_FIELD.ITEM_SECTION_RENDERER ||
      f.no === PB_FIELD.REEL_SHELF_RENDERER
    ) {
      const sub = tryDecodeFields(f.data);
      if (!sub) continue;
      let subChanged = false;
      for (let j = sub.length - 1; j >= 0; j--) {
        const entry = sub[j];
        if (entry.no === 1 && entry.wireType === 2) {
          if (hasUpsellRendererField(entry.data)) {
            sub.splice(j, 1);
            subChanged = true;
            if (!details.includes("pb-feed-upsell-stripped")) details.push("pb-feed-upsell-stripped");
            continue;
          }
          const inner = tryDecodeFields(entry.data);
          const wrapsContainer =
            inner !== null &&
            inner.some(
              (sf) =>
                sf.wireType === 2 &&
                (sf.no === PB_FIELD.ITEM_SECTION_RENDERER ||
                  sf.no === PB_FIELD.SECTION_LIST_RENDERER ||
                  sf.no === PB_FIELD.SHELF_RENDERER ||
                  sf.no === PB_FIELD.REEL_SHELF_RENDERER ||
                  sf.no === PB_FIELD.SINGLE_COLUMN_RESULTS ||
                  sf.no === PB_FIELD.TAB_RENDERER ||
                  sf.no === PB_FIELD.NEXT_RESULT)
            );
          if (wrapsContainer) {
            if (stripSectionListUpsells(inner, depth + 1, details)) {
              entry.data = encodeProtobufFields(inner);
              subChanged = true;
            }
            continue;
          }
          // ElementRenderer (153515154) holds regular video/home cards: NEVER drop by raw text scan;
          // only drop when its explicit EML template name is a known upsell/interstitial layout.
          const eml = extractElementRendererEml(inner);
          if (eml !== null) {
            if (eml && UPSELL_EML_RE.test(eml)) {
              sub.splice(j, 1);
              subChanged = true;
              if (!details.includes("pb-feed-upsell-stripped")) details.push("pb-feed-upsell-stripped");
            }
            continue;
          }
          if (isStrictFeedLeafUpsellBytes(entry.data)) {
            sub.splice(j, 1);
            subChanged = true;
            if (!details.includes("pb-feed-upsell-stripped")) details.push("pb-feed-upsell-stripped");
            continue;
          }
          if (inner && stripSectionListUpsells(inner, depth + 1, details)) {
            entry.data = encodeProtobufFields(inner);
            subChanged = true;
          }
        }
      }
      if (subChanged) {
        f.data = encodeProtobufFields(sub);
        changed = true;
      }
      continue;
    }

    if (
      f.no === PB_FIELD.SINGLE_COLUMN_RESULTS ||
      f.no === PB_FIELD.TAB_RENDERER ||
      f.no === PB_FIELD.NEXT_RESULT ||
      f.no === PB_FIELD.SHELF_RENDERER ||
      f.no === 1 ||
      f.no === 4 ||
      f.no === 5
    ) {
      const sub = tryDecodeFields(f.data);
      if (sub && stripSectionListUpsells(sub, depth + 1, details)) {
        f.data = encodeProtobufFields(sub);
        changed = true;
      }
    }
  }
  return changed;
}

function patchBrowseFields(fields, brandTitle, details) {
  let changed = false;

  for (let i = fields.length - 1; i >= 0; i--) {
    const f = fields[i];
    if (f.wireType !== 2) continue;

    // Field 13: header -> 50236216 (feedTabbedHeaderRenderer) -> title "YouTube" -> "YouTube Premium"
    if (f.no === PB_FIELD.BROWSE_HEADER) {
      const hdrFields = tryDecodeFields(f.data);
      if (hdrFields) {
        let hdrChanged = false;
        for (const hf of hdrFields) {
          if (hf.no === PB_FIELD.FEED_TABBED_HEADER_RENDERER && hf.wireType === 2) {
            const tabHdr = tryDecodeFields(hf.data);
            if (!tabHdr) continue;
            let thChanged = false;
            for (const tf of tabHdr) {
              if (tf.no === 1 && tf.wireType === 2) {
                const lbl = patchLabelExactText(tf.data, new Set(["YouTube"]), brandTitle);
                if (lbl.changed) {
                  tf.data = lbl.data;
                  thChanged = true;
                }
              }
            }
            if (thChanged) {
              hf.data = encodeProtobufFields(tabHdr);
              hdrChanged = true;
              if (!details.includes("pb-browse-header")) details.push("pb-browse-header");
            }
          }
        }
        if (hdrChanged) {
          f.data = encodeProtobufFields(hdrFields);
          changed = true;
        }
      }
    }

    // Field 10: onResponseReceivedAction (carries Home feed Content/SectionListRenderer on iOS!)
    // NEVER splice field 10 by text scan; only splice explicit upsell extension tags or recurse cleanly.
    if (f.no === PB_FIELD.BROWSE_ACTIONS) {
      if (hasUpsellRendererField(f.data)) {
        fields.splice(i, 1);
        changed = true;
        if (!details.includes("pb-browse-interstitial-stripped")) details.push("pb-browse-interstitial-stripped");
        continue;
      }
      const actSub = tryDecodeFields(f.data);
      if (actSub && stripSectionListUpsells(actSub, 0, details)) {
        f.data = encodeProtobufFields(actSub);
        changed = true;
      }
    }

    // Field 30: interstitials (only splice explicit upsell extension tags or small interstitial EMLs)
    if (f.no === PB_FIELD.BROWSE_INTERSTITIALS) {
      if (hasUpsellRendererField(f.data) || isExplicitInterstitialUpsell(f.data)) {
        fields.splice(i, 1);
        changed = true;
        if (!details.includes("pb-browse-interstitial-stripped")) details.push("pb-browse-interstitial-stripped");
        continue;
      }
    }

    // Field 9: contents
    if (f.no === PB_FIELD.BROWSE_CONTENTS) {
      const contentSub = tryDecodeFields(f.data);
      if (contentSub && stripSectionListUpsells(contentSub, 0, details)) {
        f.data = encodeProtobufFields(contentSub);
        changed = true;
      }
    }
  }

  return changed;
}

function patchAccountMenuFields(fields, depth, details) {
  if (depth > 10 || !fields) return false;
  let changed = false;

  for (let i = fields.length - 1; i >= 0; i--) {
    const f = fields[i];
    if (f.wireType !== 2) continue;

    if (PB_UPSELL_RENDERER_FIELDS.has(f.no)) {
      fields.splice(i, 1);
      changed = true;
      if (!details.includes("pb-account-upsell-stripped")) details.push("pb-account-upsell-stripped");
      continue;
    }

    const sub = tryDecodeFields(f.data);
    if (!sub) continue;

    // If this field wraps a compactLinkRenderer (79129962) or menu item targeting SPunlimited / Get Premium
    const isMenuItemWrapper = sub.some((sf) => sf.no === PB_FIELD.COMPACT_LINK_RENDERER);
    if (isMenuItemWrapper && isUpsellPayloadBytes(f.data)) {
      fields.splice(i, 1);
      changed = true;
      if (!details.includes("pb-account-upsell-stripped")) details.push("pb-account-upsell-stripped");
      continue;
    }

    if (patchAccountMenuFields(sub, depth + 1, details)) {
      f.data = encodeProtobufFields(sub);
      changed = true;
    }
  }

  return changed;
}

function ensureBgPlaybackSettingFields(bgFields) {
  let changed = false;
  const requiredTrue = [2, 3, 9, 10]; // backgroundPlayback, download, downloadQualitySelection, smartDownload
  const seen = new Set();

  for (const f of bgFields) {
    if (f.wireType === 0 && requiredTrue.includes(f.no)) {
      seen.add(f.no);
      if (f.value !== 1) {
        f.modifiedVarint = 1n;
        f.value = 1;
        f.valueBigInt = 1n;
        changed = true;
      }
    }
  }

  for (const no of requiredTrue) {
    if (!seen.has(no)) {
      bgFields.push(pbVarint(no, 1));
      changed = true;
    }
  }
  return changed;
}

function patchGetSettingFields(fields, details) {
  let changed = false;
  let foundBgRenderer = false;

  for (let i = fields.length - 1; i >= 0; i--) {
    const f = fields[i];
    if (
      (f.no === PB_FIELD.SETTING_ITEMS || f.no === PB_FIELD.SETTING_COLLECTION_ITEMS) &&
      f.wireType === 2
    ) {
      const itemSub = tryDecodeFields(f.data);
      const isCategoryCollection =
        itemSub !== null &&
        itemSub.some((sf) => sf.no === PB_FIELD.SETTING_CATEGORY_COLLECTION_RENDERER);
      if (!isCategoryCollection && (hasUpsellRendererField(f.data) || isUpsellPayloadBytes(f.data))) {
        fields.splice(i, 1);
        changed = true;
        if (!details.includes("pb-setting-upsell-stripped")) details.push("pb-setting-upsell-stripped");
        continue;
      }
      if (!itemSub) continue;
      let itemChanged = false;
      for (const sf of itemSub) {
        if (sf.no === PB_FIELD.BG_PLAYBACK_SETTING_RENDERER && sf.wireType === 2) {
          foundBgRenderer = true;
          const bgSub = tryDecodeFields(sf.data);
          if (bgSub && ensureBgPlaybackSettingFields(bgSub)) {
            sf.data = encodeProtobufFields(bgSub);
            itemChanged = true;
          }
        }
      }
      if (itemChanged) {
        f.data = encodeProtobufFields(itemSub);
        changed = true;
      }
    }
  }

  if (!foundBgRenderer) {
    const bgRenderer = pbMessage(PB_FIELD.BG_PLAYBACK_SETTING_RENDERER, [
      pbVarint(2, 1), // backgroundPlayback
      pbVarint(3, 1), // download
      pbVarint(9, 1), // downloadQualitySelection
      pbVarint(10, 1), // smartDownload
      pbMessage(14, [pbVarint(1, 1093)]), // icon: YT_PLAY_ARROW_OUTLINED
    ]);
    fields.push(pbMessage(PB_FIELD.SETTING_ITEMS, [bgRenderer]));
    changed = true;
  }

  if (!details.includes("pb-setting-premium")) details.push("pb-setting-premium");
  return changed;
}

function ensurePlayabilityPremiumFields(playabilityFields) {
  let changed = false;
  let hasBg = false;
  let hasPip = false;

  for (const f of playabilityFields) {
    if (f.no === PB_FIELD.PLAYABILITY_BG_RENDER && f.wireType === 2) {
      hasBg = true;
      const sub = tryDecodeFields(f.data);
      if (sub) {
        let subChanged = false;
        let hasAbility = false;
        for (const sf of sub) {
          if (sf.no === PB_FIELD.BG_ABILITY && sf.wireType === 2) {
            hasAbility = true;
            const ab = tryDecodeFields(sf.data) || [];
            let activeFound = false;
            for (const af of ab) {
              if (af.no === 1 && af.wireType === 0) {
                activeFound = true;
                if (af.value !== 1) {
                  af.modifiedVarint = 1n;
                  af.value = 1;
                  af.valueBigInt = 1n;
                  subChanged = true;
                }
              }
            }
            if (!activeFound) {
              ab.push(pbVarint(1, 1));
              subChanged = true;
            }
            if (subChanged) sf.data = encodeProtobufFields(ab);
          }
        }
        if (!hasAbility) {
          sub.push(pbMessage(PB_FIELD.BG_ABILITY, [pbVarint(1, 1)]));
          subChanged = true;
        }
        if (subChanged) {
          f.data = encodeProtobufFields(sub);
          changed = true;
        }
      }
    }

    if (f.no === PB_FIELD.PLAYABILITY_PIP_RENDER && f.wireType === 2) {
      hasPip = true;
      const sub = tryDecodeFields(f.data);
      if (sub) {
        let subChanged = false;
        let hasAbility = false;
        for (const sf of sub) {
          if (sf.no === PB_FIELD.PIP_ABILITY && sf.wireType === 2) {
            hasAbility = true;
            const ab = tryDecodeFields(sf.data) || [];
            let activeFound = false;
            let f8Found = false;
            for (const af of ab) {
              if (af.no === 1 && af.wireType === 0) {
                activeFound = true;
                if (af.value !== 1) {
                  af.modifiedVarint = 1n;
                  af.value = 1;
                  af.valueBigInt = 1n;
                  subChanged = true;
                }
              }
              if (af.no === 8 && af.wireType === 0) {
                f8Found = true;
                if (af.value !== 1) {
                  af.modifiedVarint = 1n;
                  af.value = 1;
                  af.valueBigInt = 1n;
                  subChanged = true;
                }
              }
            }
            if (!activeFound) {
              ab.push(pbVarint(1, 1));
              subChanged = true;
            }
            if (!f8Found) {
              ab.push(pbVarint(8, 1));
              subChanged = true;
            }
            if (subChanged) sf.data = encodeProtobufFields(ab);
          }
        }
        if (!hasAbility) {
          sub.push(pbMessage(PB_FIELD.PIP_ABILITY, [pbVarint(1, 1), pbVarint(8, 1)]));
          subChanged = true;
        }
        if (subChanged) {
          f.data = encodeProtobufFields(sub);
          changed = true;
        }
      }
    }
  }

  if (!hasBg) {
    playabilityFields.push(
      pbMessage(PB_FIELD.PLAYABILITY_BG_RENDER, [pbMessage(PB_FIELD.BG_ABILITY, [pbVarint(1, 1)])])
    );
    changed = true;
  }
  if (!hasPip) {
    playabilityFields.push(
      pbMessage(PB_FIELD.PLAYABILITY_PIP_RENDER, [
        pbMessage(PB_FIELD.PIP_ABILITY, [pbVarint(1, 1), pbVarint(8, 1)]),
      ])
    );
    changed = true;
  }

  return changed;
}

function codecPreferenceScore(mimeType) {
  const m = String(mimeType || "").toLowerCase();
  if (m.includes("av01")) return 3;
  if (m.includes("vp9") || m.includes("vp09")) return 2;
  if (m.includes("avc1")) return 1;
  if (m.includes("opus")) return 2;
  if (m.includes("mp4a")) return 1;
  return 0;
}

function parseAdaptiveFormatMetaPb(buf) {
  const sub = tryDecodeFields(buf);
  if (!sub) return { isVideo: false, isAudio: false, height: 0, codec: 0, bitrate: 0 };
  let mime = "";
  let bitrate = 0;
  let avgBitrate = 0;
  let height = 0;
  for (const f of sub) {
    if (f.no === 5 && f.wireType === 2) mime = f.data.toString("utf8");
    else if (f.no === 6 && f.wireType === 0) bitrate = f.value || 0;
    else if (f.no === 8 && f.wireType === 0) height = f.value || 0;
    else if (f.no === 31 && f.wireType === 0) avgBitrate = f.value || 0;
  }
  const lower = mime.toLowerCase();
  const isVideo = lower.startsWith("video/") || height > 0;
  const isAudio = !isVideo && lower.startsWith("audio/");
  return {
    isVideo,
    isAudio,
    height,
    codec: codecPreferenceScore(lower),
    bitrate: avgBitrate || bitrate,
  };
}

function prioritizeHighBitrateAdaptiveFormatsPb(streamingDataBuf) {
  const sdFields = tryDecodeFields(streamingDataBuf);
  if (!sdFields) return { changed: false, data: streamingDataBuf };

  const adaptiveIndices = [];
  const adaptiveEntries = [];
  for (let i = 0; i < sdFields.length; i++) {
    const f = sdFields[i];
    if (f.no === PB_FIELD.STREAMING_ADAPTIVE_FORMATS && f.wireType === 2) {
      adaptiveIndices.push(i);
      adaptiveEntries.push({ field: f, meta: parseAdaptiveFormatMetaPb(f.data), origIdx: adaptiveEntries.length });
    }
  }
  if (adaptiveEntries.length < 2) return { changed: false, data: streamingDataBuf };

  const sorted = [...adaptiveEntries].sort((a, b) => {
    const groupA = a.meta.isVideo ? 0 : a.meta.isAudio ? 1 : 2;
    const groupB = b.meta.isVideo ? 0 : b.meta.isAudio ? 1 : 2;
    if (groupA !== groupB) return groupA - groupB;
    if (groupA === 0) {
      if (b.meta.height !== a.meta.height) return b.meta.height - a.meta.height;
      if (b.meta.codec !== a.meta.codec) return b.meta.codec - a.meta.codec;
      if (b.meta.bitrate !== a.meta.bitrate) return b.meta.bitrate - a.meta.bitrate;
    } else if (groupA === 1) {
      if (b.meta.bitrate !== a.meta.bitrate) return b.meta.bitrate - a.meta.bitrate;
      if (b.meta.codec !== a.meta.codec) return b.meta.codec - a.meta.codec;
    }
    return a.origIdx - b.origIdx;
  });

  let changed = false;
  for (let k = 0; k < adaptiveIndices.length; k++) {
    if (sorted[k].origIdx !== k) {
      changed = true;
    }
    sdFields[adaptiveIndices[k]] = sorted[k].field;
  }

  return changed ? { changed: true, data: encodeProtobufFields(sdFields) } : { changed: false, data: streamingDataBuf };
}

function prioritizeHighBitrateAdaptiveFormatsJson(streamingData) {
  if (!streamingData || !Array.isArray(streamingData.adaptiveFormats) || streamingData.adaptiveFormats.length < 2) {
    return false;
  }
  const orig = streamingData.adaptiveFormats;
  const wrapped = orig.map((fmt, origIdx) => {
    const mime = String(fmt?.mimeType || "").toLowerCase();
    const height = Number(fmt?.height || 0);
    const isVideo = mime.startsWith("video/") || height > 0;
    const isAudio = !isVideo && mime.startsWith("audio/");
    const bitrate = Number(fmt?.averageBitrate || fmt?.bitrate || 0);
    return {
      fmt,
      origIdx,
      group: isVideo ? 0 : isAudio ? 1 : 2,
      height,
      codec: codecPreferenceScore(mime),
      bitrate,
    };
  });

  wrapped.sort((a, b) => {
    if (a.group !== b.group) return a.group - b.group;
    if (a.group === 0) {
      if (b.height !== a.height) return b.height - a.height;
      if (b.codec !== a.codec) return b.codec - a.codec;
      if (b.bitrate !== a.bitrate) return b.bitrate - a.bitrate;
    } else if (a.group === 1) {
      if (b.bitrate !== a.bitrate) return b.bitrate - a.bitrate;
      if (b.codec !== a.codec) return b.codec - a.codec;
    }
    return a.origIdx - b.origIdx;
  });

  let changed = false;
  for (let i = 0; i < wrapped.length; i++) {
    if (wrapped[i].origIdx !== i) changed = true;
    orig[i] = wrapped[i].fmt;
  }
  return changed;
}

function patchPlayerFields(fields, details, opts = {}) {
  let changed = false;
  let hasPlayability = false;
  const preferHighBitrate = opts.preferHighBitrate !== false;

  for (let i = fields.length - 1; i >= 0; i--) {
    const f = fields[i];
    if (f.no === PB_FIELD.PLAYER_AD_PLACEMENTS || f.no === PB_FIELD.PLAYER_AD_SLOTS) {
      fields.splice(i, 1);
      changed = true;
      continue;
    }
    if (PB_UPSELL_RENDERER_FIELDS.has(f.no)) {
      fields.splice(i, 1);
      changed = true;
      if (!details.includes("pb-player-upsell-stripped")) details.push("pb-player-upsell-stripped");
      continue;
    }
    if (f.no === PB_FIELD.PLAYER_PLAYABILITY_STATUS && f.wireType === 2) {
      hasPlayability = true;
      const psFields = tryDecodeFields(f.data);
      if (psFields && ensurePlayabilityPremiumFields(psFields)) {
        f.data = encodeProtobufFields(psFields);
        changed = true;
      }
      if (!details.includes("pb-player-premium")) details.push("pb-player-premium");
    }
    if (preferHighBitrate && f.no === PB_FIELD.PLAYER_STREAMING_DATA && f.wireType === 2) {
      const sdRes = prioritizeHighBitrateAdaptiveFormatsPb(f.data);
      if (sdRes.changed) {
        f.data = sdRes.data;
        changed = true;
        if (!details.includes("pb-high-bitrate")) details.push("pb-high-bitrate");
      }
    }
  }

  if (!hasPlayability && fields.length > 0) {
    // Only inject playabilityStatus if caller passed an explicit player message missing it?
    // Avoid injecting into empty/unrelated messages; if it's a valid player response it already has field 2.
  }

  return changed;
}

function patchNextOrSearchFields(fields, isNext, details) {
  let changed = false;
  const contentNo = isNext ? PB_FIELD.NEXT_CONTENT : PB_FIELD.SEARCH_CONTENT;
  const actionNo = isNext ? PB_FIELD.NEXT_ACTIONS : PB_FIELD.SEARCH_COMMANDS;

  for (let i = fields.length - 1; i >= 0; i--) {
    const f = fields[i];
    if (f.wireType !== 2) continue;

    if (f.no === actionNo) {
      if (hasUpsellRendererField(f.data)) {
        fields.splice(i, 1);
        changed = true;
        if (!details.includes("pb-action-upsell-stripped")) details.push("pb-action-upsell-stripped");
        continue;
      }
      const sub = tryDecodeFields(f.data);
      if (sub && stripSectionListUpsells(sub, 0, details)) {
        f.data = encodeProtobufFields(sub);
        changed = true;
      }
    } else if (f.no === contentNo) {
      const sub = tryDecodeFields(f.data);
      if (sub && stripSectionListUpsells(sub, 0, details)) {
        f.data = encodeProtobufFields(sub);
        changed = true;
      }
    }
  }
  return changed;
}

function patchProtobufPremium(bodyBuffer, opts = {}) {
  const showPremium = opts.showPremium !== undefined ? Boolean(opts.showPremium) : true;
  if (!showPremium || !bodyBuffer || bodyBuffer.length === 0) {
    return { modified: false, body: bodyBuffer, premiumPatched: false, detail: [] };
  }

  const buf = Buffer.isBuffer(bodyBuffer) ? bodyBuffer : Buffer.from(bodyBuffer);
  const url = String(opts.url || "");
  const isMusic = isMusicContext({ url, host: opts.host, reqHeaders: opts.reqHeaders });
  const brandTitle = isMusic ? "YouTube Music Premium" : "YouTube Premium";
  const premiumLogoIconType = normalizePremiumLogoIconType(opts.premiumLogoIconType);

  let fields;
  try {
    fields = decodeProtobufFields(buf);
  } catch {
    // Fail-safe: malformed or non-protobuf bytes are passed through untouched
    return { modified: false, body: bodyBuffer, premiumPatched: false, detail: [] };
  }

  if (!fields || fields.length === 0) {
    return { modified: false, body: bodyBuffer, premiumPatched: false, detail: [] };
  }

  const preferHighBitrate = opts.preferHighBitrate !== undefined ? Boolean(opts.preferHighBitrate) : true;
  const details = [];
  let changed = false;

  try {
    if (/\/youtubei\/v1\/guide(\?|$)/i.test(url)) {
      if (walkPatchTopbarLogos(fields, premiumLogoIconType, brandTitle, 0, details)) changed = true;
      if (patchGuideUpsells(fields, details)) changed = true;
    } else if (/\/youtubei\/v1\/browse(\?|$)/i.test(url)) {
      if (walkPatchTopbarLogos(fields, premiumLogoIconType, brandTitle, 0, details)) changed = true;
      if (patchBrowseFields(fields, brandTitle, details)) changed = true;
    } else if (/\/youtubei\/v1\/account\/account_menu(\?|$)/i.test(url)) {
      if (walkPatchTopbarLogos(fields, premiumLogoIconType, brandTitle, 0, details)) changed = true;
      if (patchAccountMenuFields(fields, 0, details)) changed = true;
    } else if (/\/youtubei\/v1\/account\/get_setting(\?|$)/i.test(url)) {
      if (patchGetSettingFields(fields, details)) changed = true;
    } else if (/\/youtubei\/v1\/player(\?|$)/i.test(url)) {
      if (patchPlayerFields(fields, details, { preferHighBitrate })) changed = true;
    } else if (/\/youtubei\/v1\/get_watch(\?|$)/i.test(url)) {
      for (const f of fields) {
        if (f.no === PB_FIELD.WATCH_CONTENTS && f.wireType === 2) {
          const wSub = tryDecodeFields(f.data);
          if (!wSub) continue;
          let wChanged = false;
          for (const wf of wSub) {
            if (wf.no === PB_FIELD.WATCH_PLAYER && wf.wireType === 2) {
              const pSub = tryDecodeFields(wf.data);
              if (pSub && patchPlayerFields(pSub, details, { preferHighBitrate })) {
                wf.data = encodeProtobufFields(pSub);
                wChanged = true;
              }
            } else if (wf.no === PB_FIELD.WATCH_NEXT && wf.wireType === 2) {
              const nSub = tryDecodeFields(wf.data);
              if (nSub && patchNextOrSearchFields(nSub, true, details)) {
                wf.data = encodeProtobufFields(nSub);
                wChanged = true;
              }
            }
          }
          if (wChanged) {
            f.data = encodeProtobufFields(wSub);
            changed = true;
          }
        }
      }
    } else if (/\/youtubei\/v1\/next(\?|$)/i.test(url)) {
      if (walkPatchTopbarLogos(fields, premiumLogoIconType, brandTitle, 0, details)) changed = true;
      if (patchNextOrSearchFields(fields, true, details)) changed = true;
    } else if (/\/youtubei\/v1\/search(\?|$)/i.test(url)) {
      if (walkPatchTopbarLogos(fields, premiumLogoIconType, brandTitle, 0, details)) changed = true;
      if (patchNextOrSearchFields(fields, false, details)) changed = true;
    } else if (/\/youtubei\/v1\/config(\?|$)/i.test(url)) {
      // Never mutate onesieHotConfig / opaque config blobs; only patch logo/upsells if explicitly present
      if (walkPatchTopbarLogos(fields, premiumLogoIconType, brandTitle, 0, details)) changed = true;
    } else if (/\/youtubei\/v1\/ypc\//i.test(url)) {
      for (let i = fields.length - 1; i >= 0; i--) {
        if (PB_UPSELL_RENDERER_FIELDS.has(fields[i].no)) {
          fields.splice(i, 1);
          changed = true;
          if (!details.includes("pb-ypc-upsell-stripped")) details.push("pb-ypc-upsell-stripped");
        }
      }
    } else {
      // Generic safe topbar logo pass for any other protobuf endpoint
      if (walkPatchTopbarLogos(fields, premiumLogoIconType, brandTitle, 0, details)) changed = true;
    }

    if (!changed) {
      return {
        modified: false,
        body: bodyBuffer,
        premiumPatched: details.length > 0,
        detail: details,
      };
    }

    const encoded = encodeProtobufFields(fields);
    // Safety guardrail: on browse/next/search feeds, Premium UI patching must never wipe >40% of a >=32KB response
    if (
      buf.length >= 32768 &&
      /\/youtubei\/v1\/(browse|next|search)(\?|$)/i.test(url) &&
      encoded.length < buf.length * 0.6
    ) {
      return {
        modified: false,
        body: bodyBuffer,
        premiumPatched: false,
        detail: [],
      };
    }
    // Integrity self-check: ensure our output re-parses cleanly as valid protobuf
    decodeProtobufFields(encoded);

    return {
      modified: true,
      body: encoded,
      premiumPatched: true,
      detail: details,
    };
  } catch {
    // Fail-safe: never corrupt original response
    return { modified: false, body: bodyBuffer, premiumPatched: false, detail: [] };
  }
}

// =============================================================================
// 4. JSON Premium Patcher (/youtubei/v1/* for Desktop Web, MWeb, Music Web)
// =============================================================================

function extractNodeText(obj) {
  if (!obj || typeof obj !== "object") return "";
  if (typeof obj.simpleText === "string") return obj.simpleText;
  if (Array.isArray(obj.runs)) {
    return obj.runs.map((r) => (r && typeof r.text === "string" ? r.text : "")).join("");
  }
  return "";
}

function isPaidMembershipsItem(item) {
  if (!item || typeof item !== "object") return false;
  try {
    const s = JSON.stringify(item);
    return s.includes("/paid_memberships") || s.includes("SPpaid_memberships");
  } catch {
    return false;
  }
}

function isJsonUpsellItem(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;

  const keys = Object.keys(item);
  for (const k of keys) {
    if (JSON_UPSELL_RENDERER_KEYS.has(k)) return true;
  }

  // Wrapped inside richItemRenderer.content
  if (item.richItemRenderer?.content && typeof item.richItemRenderer.content === "object") {
    for (const k of Object.keys(item.richItemRenderer.content)) {
      if (JSON_UPSELL_RENDERER_KEYS.has(k)) return true;
    }
  }

  // Popup / Dialog action items
  const popup = item.openPopupAction?.popup || item.showDialogCommand?.panelLoadingStrategy;
  if (popup && typeof popup === "object") {
    for (const k of Object.keys(popup)) {
      if (JSON_UPSELL_RENDERER_KEYS.has(k)) return true;
    }
    if (popup.dismissableDialogRenderer) {
      const dText =
        extractNodeText(popup.dismissableDialogRenderer.title) +
        " " +
        (Array.isArray(popup.dismissableDialogRenderer.dialogMessages)
          ? popup.dismissableDialogRenderer.dialogMessages.map(extractNodeText).join(" ")
          : "");
      if (UPSELL_TEXT_RE.test(dText) && !isPaidMembershipsItem(popup.dismissableDialogRenderer)) {
        return true;
      }
    }
    if (popup.inlineContent?.dialogViewModel?.customContent?.enforcementMessageViewModel) {
      return true;
    }
  }

  // Guide / Account menu entries targeting SPunlimited or "Get YouTube Premium"
  const entry =
    item.guideEntryRenderer ||
    item.compactLinkRenderer ||
    item.pivotBarItemRenderer ||
    item.navigationEndpoint
      ? item.guideEntryRenderer || item.compactLinkRenderer || item.pivotBarItemRenderer || item
      : null;

  if (entry && typeof entry === "object") {
    const nav = entry.navigationEndpoint || entry.serviceEndpoint;
    const browseId = nav?.browseEndpoint?.browseId || "";
    const urlPath =
      nav?.commandMetadata?.webCommandMetadata?.url ||
      nav?.urlEndpoint?.url ||
      "";
    if (urlPath.includes("/paid_memberships") || browseId === "SPpaid_memberships") {
      return false;
    }
    if (browseId === "SPunlimited" || /^\/premium(\?|$)/i.test(urlPath) || /\/music_premium(\?|$)/i.test(urlPath)) {
      return true;
    }
    const label =
      extractNodeText(entry.formattedTitle) ||
      extractNodeText(entry.title) ||
      entry.accessibility?.accessibilityData?.label ||
      "";
    if (label && UPSELL_TEXT_RE.test(label) && !urlPath.includes("/paid_memberships")) {
      return true;
    }
  }

  return false;
}

function patchTopbarLogoJson(logoObj, logoIconType, brandTitle, details) {
  if (!logoObj || typeof logoObj !== "object") return false;
  let changed = false;

  if (!logoObj.iconImage || typeof logoObj.iconImage !== "object") {
    logoObj.iconImage = { iconType: logoIconType };
    changed = true;
  } else if (logoObj.iconImage.iconType !== logoIconType) {
    logoObj.iconImage.iconType = logoIconType;
    changed = true;
  }

  const currentTooltip = extractNodeText(logoObj.tooltipText);
  if (currentTooltip !== brandTitle) {
    logoObj.tooltipText = { runs: [{ text: brandTitle }] };
    changed = true;
  }

  if (logoObj.overrideEntityKey !== undefined) {
    delete logoObj.overrideEntityKey;
    changed = true;
  }

  if (changed && !details.includes("json-topbar-logo")) {
    details.push("json-topbar-logo");
  }
  return changed;
}

function patchJsonPremium(root, opts = {}) {
  const showPremium = opts.showPremium !== undefined ? Boolean(opts.showPremium) : true;
  if (!showPremium || root == null || typeof root !== "object") {
    return { modified: false, premiumPatched: false, detail: [] };
  }

  const isMusic = isMusicContext(opts);
  const logoIconType = isMusic ? "MUSIC_PREMIUM_LOGO" : "YOUTUBE_PREMIUM_LOGO";
  const brandTitle = isMusic ? "YouTube Music Premium" : "YouTube Premium";
  const details = [];
  const seen = new WeakSet();
  let changed = false;

  function walk(node, depth) {
    if (depth > 45 || node == null || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        const item = node[i];
        if (isJsonUpsellItem(item)) {
          node.splice(i, 1);
          changed = true;
          if (!details.includes("json-upsell-stripped")) details.push("json-upsell-stripped");
          continue;
        }
        walk(item, depth + 1);
        // Prune emptied upsell sections cleanly
        if (item && typeof item === "object") {
          if (
            item.multiPageMenuSectionRenderer &&
            Array.isArray(item.multiPageMenuSectionRenderer.items) &&
            item.multiPageMenuSectionRenderer.items.length === 0
          ) {
            node.splice(i, 1);
            changed = true;
          } else if (
            item.guideSectionRenderer &&
            Array.isArray(item.guideSectionRenderer.items) &&
            item.guideSectionRenderer.items.length === 0
          ) {
            node.splice(i, 1);
            changed = true;
          }
        }
      }
      return;
    }

    // 1. Topbar Logo Renderers
    if (node.topbarLogoRenderer && typeof node.topbarLogoRenderer === "object") {
      if (patchTopbarLogoJson(node.topbarLogoRenderer, logoIconType, brandTitle, details)) {
        changed = true;
      }
    }
    if (node.fusionTopbarLogoRenderer && typeof node.fusionTopbarLogoRenderer === "object") {
      if (patchTopbarLogoJson(node.fusionTopbarLogoRenderer, logoIconType, brandTitle, details)) {
        changed = true;
      }
    }

    // 2. Feed Tabbed Header Renderer (e.g. mobile / browse)
    if (node.feedTabbedHeaderRenderer && typeof node.feedTabbedHeaderRenderer === "object") {
      const hdr = node.feedTabbedHeaderRenderer;
      if (hdr.title) {
        if (hdr.title.simpleText === "YouTube") {
          hdr.title.simpleText = brandTitle;
          changed = true;
          if (!details.includes("json-header-title")) details.push("json-header-title");
        } else if (Array.isArray(hdr.title.runs) && hdr.title.runs[0]?.text === "YouTube") {
          hdr.title.runs[0].text = brandTitle;
          changed = true;
          if (!details.includes("json-header-title")) details.push("json-header-title");
        }
      }
    }

    // 3. Standalone iconType swap
    if (typeof node.iconType === "string") {
      if (node.iconType === "YOUTUBE_LOGO" || node.iconType === "YOUTUBE_LOGO_RED") {
        node.iconType = logoIconType;
        changed = true;
        if (!details.includes("json-icon-type")) details.push("json-icon-type");
      } else if (node.iconType === "MUSIC_LOGO" || node.iconType === "YOUTUBE_MUSIC_LOGO") {
        node.iconType = "MUSIC_PREMIUM_LOGO";
        changed = true;
        if (!details.includes("json-icon-type")) details.push("json-icon-type");
      }
    }

    // 4. PlayabilityStatus Premium capabilities (miniplayer + background play)
    if (node.playabilityStatus && typeof node.playabilityStatus === "object") {
      const ps = node.playabilityStatus;
      if (ps.backgroundable === false) {
        ps.backgroundable = true;
        changed = true;
        if (!details.includes("json-player-premium")) details.push("json-player-premium");
      }
      if (ps.miniplayer?.miniplayerRenderer) {
        if (ps.miniplayer.miniplayerRenderer.playbackMode !== "PLAYBACK_MODE_ALLOW") {
          ps.miniplayer.miniplayerRenderer.playbackMode = "PLAYBACK_MODE_ALLOW";
          changed = true;
          if (!details.includes("json-player-premium")) details.push("json-player-premium");
        }
      } else if (ps.status === "OK" && !ps.miniplayer) {
        ps.miniplayer = { miniplayerRenderer: { playbackMode: "PLAYBACK_MODE_ALLOW" } };
        changed = true;
        if (!details.includes("json-player-premium")) details.push("json-player-premium");
      }
      if (ps.audioOnlyPlayability?.audioOnlyPlayabilityRenderer) {
        const aor = ps.audioOnlyPlayability.audioOnlyPlayabilityRenderer;
        if (aor.audioOnlyAvailability !== "FEATURE_AVAILABILITY_ALLOWED") {
          aor.audioOnlyAvailability = "FEATURE_AVAILABILITY_ALLOWED";
          changed = true;
          if (!details.includes("json-player-premium")) details.push("json-player-premium");
        }
      }
    }

    // 4b. High-Bitrate & Modern Codec Format Ordering (non-destructive)
    if (opts.preferHighBitrate !== false && node.streamingData && typeof node.streamingData === "object") {
      if (prioritizeHighBitrateAdaptiveFormatsJson(node.streamingData)) {
        changed = true;
        if (!details.includes("json-high-bitrate")) details.push("json-high-bitrate");
      }
    }

    // 5. Account Header Premium status flag (non-destructive)
    if (node.activeAccountHeaderRenderer && typeof node.activeAccountHeaderRenderer === "object") {
      const ahr = node.activeAccountHeaderRenderer;
      if (ahr.isPremium !== true) {
        ahr.isPremium = true;
        changed = true;
        if (!details.includes("json-account-premium")) details.push("json-account-premium");
      }
    }

    // 6. Experiment flags (disable anti-adblock enforcement)
    if (node.EXPERIMENT_FLAGS && typeof node.EXPERIMENT_FLAGS === "object") {
      const flags = node.EXPERIMENT_FLAGS;
      for (const k of Object.keys(flags)) {
        if (
          /adblock|ad_blocker|enforcement_message|ab_det|ab_sig|allow_ab/i.test(k) &&
          flags[k] === true
        ) {
          flags[k] = false;
          changed = true;
          if (!details.includes("json-experiment-flags")) details.push("json-experiment-flags");
        }
      }
    }

    // 7. Key-level walk & cleanup
    for (const key of Object.keys(node)) {
      if (JSON_UPSELL_STRIP_KEYS.has(key)) {
        delete node[key];
        changed = true;
        if (!details.includes("json-upsell-stripped")) details.push("json-upsell-stripped");
        continue;
      }

      if (PREMIUM_BOOL_TRUE_KEYS.has(key) && node[key] === false) {
        node[key] = true;
        changed = true;
        if (!details.includes("json-premium-flag")) details.push("json-premium-flag");
        continue;
      }

      const val = node[key];
      if (val != null && typeof val === "object") {
        walk(val, depth + 1);
      }
    }
  }

  walk(root, 0);
  return { modified: changed, premiumPatched: changed, detail: details };
}

// =============================================================================
// 5. HTML Patcher (www.youtube.com, m.youtube.com, music.youtube.com)
// =============================================================================

function findBalancedJsonEnd(str, openBraceIdx) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = openBraceIdx; i < str.length; i++) {
    const ch = str[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function safeJsonForInlineScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function patchInlineJsonAssignment(html, varRegex, opts, stripAdsFn) {
  let out = html;
  let modified = false;
  let searchFrom = 0;

  while (searchFrom < out.length) {
    varRegex.lastIndex = searchFrom;
    const m = varRegex.exec(out);
    if (!m) break;

    const braceStart = m.index + m[0].length - 1;
    const braceEnd = findBalancedJsonEnd(out, braceStart);
    if (braceEnd < 0) {
      searchFrom = braceStart + 1;
      continue;
    }

    const rawJson = out.slice(braceStart, braceEnd + 1);
    try {
      const parsed = JSON.parse(rawJson);
      let changed = false;
      if (typeof stripAdsFn === "function" && stripAdsFn(parsed)) {
        changed = true;
      }
      const premRes = patchJsonPremium(parsed, opts);
      if (premRes.modified) changed = true;

      if (changed) {
        const serialized = safeJsonForInlineScript(parsed);
        out = out.slice(0, braceStart) + serialized + out.slice(braceEnd + 1);
        modified = true;
        searchFrom = braceStart + serialized.length;
      } else {
        searchFrom = braceEnd + 1;
      }
    } catch {
      searchFrom = braceEnd + 1;
    }
  }

  return { html: out, modified };
}

function extractCspNonce(html) {
  const m = html.match(/<(?:script|style)\b[^>]*\bnonce=["']([A-Za-z0-9+/=_-]{8,128})["']/i);
  return m ? m[1] : "";
}

function buildPremiumHtmlSnippet(host, nonce, opts = {}) {
  const isMusic = isMusicContext({ host });
  const preferHighBitrate = opts.preferHighBitrate !== false;
  const sponsorBlock = opts.sponsorBlock !== false;
  const nonceAttr = nonce ? ` nonce="${nonce}"` : "";

  const css = [
    /* Hide Premium upsell promos & banners without affecting legit dialogs */
    "ytd-mealbar-promo-renderer,ytm-mealbar-promo-renderer,ytmusic-mealbar-promo-renderer,",
    "ytd-banner-promo-renderer,ytd-statement-banner-renderer,ytd-ypc-offers-renderer,",
    "ytd-single-option-survey-renderer[data-yt-upsell]{display:none!important}",
    "ytd-guide-entry-renderer:has(>a[href='/premium']),",
    "ytd-guide-entry-renderer:has(>a[href^='/premium?']),",
    "ytm-pivot-bar-item-renderer:has(a[href^='/premium']){display:none!important}",
    /* Clean Premium logo layout */
    ".yt-local-premium-brand{display:inline-flex!important;align-items:center!important;gap:4px!important;text-decoration:none!important;color:var(--yt-spec-text-primary,#0f0f0f);line-height:1!important;vertical-align:middle!important;flex-shrink:0!important;user-select:none!important;pointer-events:none!important}",
    "ytd-topbar-logo-renderer .yt-local-premium-brand{height:20px!important;padding:18px 14px 18px 16px!important;box-sizing:content-box!important}",
    "html[dark] .yt-local-premium-brand,[dark] .yt-local-premium-brand{color:#f1f1f1}",
    "@media (prefers-color-scheme:dark){body:not([light]) .yt-local-premium-brand{color:#f1f1f1}}",
    ".yt-local-premium-brand svg{display:block;flex-shrink:0}",
    ".yt-local-premium-wordmark{font-family:'YouTube Sans','Roboto',Arial,sans-serif;font-weight:700;letter-spacing:-0.05em;font-size:19px;line-height:20px;white-space:nowrap;transform:scaleX(0.95);transform-origin:left center}",
    ".yt-local-premium-wordmark-sm{font-size:17px;line-height:18px}",
    "[data-yt-local-premium-host='1'] > :not(.yt-local-premium-brand):not(#country-code):not(.country-code),",
    "[data-yt-local-premium-host='1'] yt-icon#logo-icon,",
    "[data-yt-local-premium-host='1'] ytd-logo,",
    "[data-yt-local-premium-host='1'] .yt-logo-svg,",
    "[data-yt-local-premium-host='1'] img.logo{display:none!important}",
    ".yt-local-sb-toast{position:fixed;right:16px;bottom:74px;z-index:2147483640;display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:10px;background:rgba(15,15,18,.92);color:#fff;border:1px solid rgba(255,255,255,.14);font:600 12px/1.3 'Roboto',Arial,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.45)}",
    ".yt-local-sb-undo{border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.1);color:#fff;border-radius:6px;padding:2px 8px;font:600 11px/1.4 'Roboto',Arial,sans-serif;cursor:pointer}",
  ].join("");

  const script = `(()=>{if(window.__ytLocalDnsPremium)return;window.__ytLocalDnsPremium=true;` +
    `const IS_MUSIC=${isMusic ? "true" : "false"};` +
    `const AUTO_MAX_Q=${preferHighBitrate ? "true" : "false"};` +
    `const SB_ON=${sponsorBlock ? "true" : "false"};` +
    `const LOGO_TYPE=IS_MUSIC?"MUSIC_PREMIUM_LOGO":"YOUTUBE_PREMIUM_LOGO";` +
    `const TITLE=IS_MUSIC?"YouTube Music Premium":"YouTube Premium";` +
    `const SVG_NS="http://www.w3.org/2000/svg";` +
    `const UPSELL_RE=/\\b(get youtube premium|try youtube premium|get music premium|try music premium|try premium|get premium)\\b|mua youtube premium|dùng thử youtube premium/i;` +
    `function patchCfg(){try{const c=window.ytcfg;if(c&&c.data_){c.data_.IS_SUBSCRIBER=true;if(c.data_.EXPERIMENT_FLAGS){for(const k of Object.keys(c.data_.EXPERIMENT_FLAGS)){if(/adblock|ad_blocker|enforcement_message/i.test(k)&&c.data_.EXPERIMENT_FLAGS[k]===true)c.data_.EXPERIMENT_FLAGS[k]=false;}}}}catch{}}` +
    `function patchObj(o,d){if(d>24||!o||typeof o!=="object")return;if(Array.isArray(o)){for(let i=o.length-1;i>=0;i--){const it=o[i];if(it&&typeof it==="object"&&(it.mealbarPromoRenderer||it.upsellDialogRenderer||it.bannerPromoRenderer||it.statementBannerRenderer||it.offerModuleRenderer||it.unlimitedOfferModuleRenderer)){o.splice(i,1);continue;}const ge=it&&(it.guideEntryRenderer||it.compactLinkRenderer);if(ge){const b=ge.navigationEndpoint&&ge.navigationEndpoint.browseEndpoint&&ge.navigationEndpoint.browseEndpoint.browseId;const u=ge.navigationEndpoint&&ge.navigationEndpoint.commandMetadata&&ge.navigationEndpoint.commandMetadata.webCommandMetadata&&ge.navigationEndpoint.commandMetadata.webCommandMetadata.url||"";const t=(ge.formattedTitle&&ge.formattedTitle.simpleText)||(ge.title&&ge.title.simpleText)||"";if((b==="SPunlimited"||/^\\/premium(\\?|$)/.test(u)||UPSELL_RE.test(t))&&!u.includes("/paid_memberships")){o.splice(i,1);continue;}}patchObj(it,d+1);}return;}if(o.topbarLogoRenderer){o.topbarLogoRenderer.iconImage={iconType:LOGO_TYPE};o.topbarLogoRenderer.tooltipText={runs:[{text:TITLE}]};delete o.topbarLogoRenderer.overrideEntityKey;}if(o.fusionTopbarLogoRenderer){o.fusionTopbarLogoRenderer.iconImage={iconType:LOGO_TYPE};o.fusionTopbarLogoRenderer.tooltipText={runs:[{text:TITLE}]};delete o.fusionTopbarLogoRenderer.overrideEntityKey;}if(o.iconType==="YOUTUBE_LOGO")o.iconType=LOGO_TYPE;if(o.IS_SUBSCRIBER===false)o.IS_SUBSCRIBER=true;if(o.ypcOffers)delete o.ypcOffers;for(const k of Object.keys(o)){const v=o[k];if(v&&typeof v==="object")patchObj(v,d+1);}}` +
    `patchCfg();try{if(window.ytInitialData)patchObj(window.ytInitialData,0);}catch{}` +
    `try{const origFetch=window.fetch;if(typeof origFetch==="function"){window.fetch=function(input,init){const url=typeof input==="string"?input:(input&&input.url)||"";return origFetch.apply(this,arguments).then(res=>{if(!/\\/youtubei\\/v1\\//.test(url))return res;const ct=String(res.headers.get("content-type")||"");if(!ct.includes("application/json"))return res;return res.clone().text().then(txt=>{try{const data=JSON.parse(txt);patchObj(data,0);const h=new Headers(res.headers);h.delete("content-length");h.delete("content-encoding");return new Response(JSON.stringify(data),{status:res.status,statusText:res.statusText,headers:h});}catch{return res;}}).catch(()=>res);});};}}catch{}` +
    `function mkSvg(t,a){const e=document.createElementNS(SVG_NS,t);for(const k in a)e.setAttribute(k,a[k]);return e;}` +
    `function buildBadgeEl(compact){const span=document.createElement("span");span.className="yt-local-premium-brand";span.setAttribute("aria-label",TITLE);` +
    `if(IS_MUSIC){const s=mkSvg("svg",{width:"24",height:"24",viewBox:"0 0 24 24","aria-hidden":"true"});` +
    `s.appendChild(mkSvg("circle",{cx:"12",cy:"12",r:"11",fill:"#FF0000"}));` +
    `s.appendChild(mkSvg("circle",{cx:"12",cy:"12",r:"7.5",fill:"none",stroke:"#FFFFFF","stroke-width":"1.2"}));` +
    `s.appendChild(mkSvg("polygon",{points:"10,8.6 15.8,12 10,15.4",fill:"#FFFFFF"}));span.appendChild(s);}` +
    `else{const s=mkSvg("svg",{width:compact?"26":"29",height:compact?"18":"20",viewBox:"0 0 29 20","aria-hidden":"true"});` +
    `s.appendChild(mkSvg("path",{d:"M28.4 3.1C28.1 1.9 27.1.9 25.9.6 23.6 0 14.5 0 14.5 0S5.4 0 3.1.6C1.9.9.9 1.9.6 3.1 0 5.4 0 10 0 10s0 4.6.6 6.9c.3 1.2 1.3 2.2 2.5 2.5C5.4 20 14.5 20 14.5 20s9.1 0 11.4-.6c1.2-.3 2.2-1.3 2.5-2.5.6-2.3.6-6.9.6-6.9s0-4.6-.6-6.9z",fill:"#FF0000"}));` +
    `s.appendChild(mkSvg("polygon",{points:"11.6,14.3 19.1,10 11.6,5.7",fill:"#FFFFFF"}));span.appendChild(s);}` +
    `const w=document.createElement("span");w.className="yt-local-premium-wordmark"+(compact?" yt-local-premium-wordmark-sm":"");` +
    `w.textContent=IS_MUSIC?"Music Premium":"Premium";span.appendChild(w);return span;}` +
    `let rafId=0;` +
    `function applyBranding(){rafId=0;patchCfg();if(document.documentElement.classList.contains("ytp-ext-premium")||window.__ytpLocalExt)return;` +
    `const hosts=[` +
    `...document.querySelectorAll("ytd-topbar-logo-renderer a#logo"),` +
    `...document.querySelectorAll("ytm-mobile-topbar-renderer .mobile-topbar-header-endpoint, ytm-home-logo"),` +
    `...document.querySelectorAll("ytmusic-nav-bar a.ytmusic-nav-bar, ytmusic-logo")` +
    `];for(const el of hosts){if(!el)continue;` +
    `if(!el.querySelector(".yt-local-premium-brand")){const compact=location.hostname==="m.youtube.com";el.insertBefore(buildBadgeEl(compact),el.firstChild);}` +
    `if(el.querySelector(".yt-local-premium-brand")){el.setAttribute("data-yt-local-premium-host","1");el.setAttribute("title",TITLE);}}}` +
    `function schedule(){if(!rafId)rafId=requestAnimationFrame(applyBranding);}` +
    `let qVid="";const Q_ORDER=["highres","hd2160","hd1440","hd1080","hd720"];` +
    `let sbVid="";let sbSegs=[];const sbSkipped=new Set();` +
    `function curVid(){try{const p=document.getElementById("movie_player");if(p&&typeof p.getVideoData==="function"){const vd=p.getVideoData();if(vd&&vd.video_id)return vd.video_id;}const u=new URL(location.href);return u.searchParams.get("v")||"";}catch{return "";}}` +
    `function showSbToast(cat,backTo){try{const old=document.querySelector(".yt-local-sb-toast");if(old)old.remove();const d=document.createElement("div");d.className="yt-local-sb-toast";const t=document.createElement("span");t.textContent="SponsorBlock: đã tua "+cat;d.appendChild(t);const b=document.createElement("button");b.className="yt-local-sb-undo";b.type="button";b.textContent="Hoàn tác";b.addEventListener("click",()=>{const v=document.querySelector("video.html5-main-video")||document.querySelector("video");if(v)v.currentTime=backTo;d.remove();});d.appendChild(b);(document.body||document.documentElement).appendChild(d);setTimeout(()=>{try{d.remove();}catch{}},4000);}catch{}}` +
    `function tickMedia(){if(window.__ytpLocalExt)return;const vid=curVid();if(!vid)return;` +
    `if(AUTO_MAX_Q&&vid!==qVid){try{const p=document.getElementById("movie_player");if(p&&typeof p.getAvailableQualityLevels==="function"){const lvls=p.getAvailableQualityLevels();if(Array.isArray(lvls)&&lvls.length>0){const best=Q_ORDER.find(q=>lvls.includes(q))||lvls[0];if(best){if(typeof p.setPlaybackQualityRange==="function")p.setPlaybackQualityRange(best,best);if(typeof p.setPlaybackQuality==="function")p.setPlaybackQuality(best);qVid=vid;}}}}catch{}}` +
    `if(SB_ON){if(vid!==sbVid){sbVid=vid;sbSegs=[];sbSkipped.clear();fetch("/__yt_local_sb?v="+encodeURIComponent(vid)).then(r=>r.ok?r.json():null).then(j=>{if(j&&Array.isArray(j.segments)&&sbVid===vid)sbSegs=j.segments;}).catch(()=>{});}` +
    `const v=document.querySelector("video.html5-main-video")||document.querySelector("video");if(v&&!v.paused&&sbSegs.length>0){const t=v.currentTime;for(let i=0;i<sbSegs.length;i++){const s=sbSegs[i];const key=vid+":"+i;if(!sbSkipped.has(key)&&t>=s[0]&&t<s[1]-0.5){sbSkipped.add(key);v.currentTime=s[1];showSbToast(s[2]||"sponsor",s[0]);break;}}}}}` +
    `if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",schedule,{once:true});}else{schedule();}` +
    `window.addEventListener("yt-navigate-finish",()=>{schedule();tickMedia();});window.addEventListener("popstate",()=>{schedule();tickMedia();});` +
    `if(AUTO_MAX_Q||SB_ON){const tm=setInterval(tickMedia,500);if(tm&&tm.unref)tm.unref();}` +
    `try{const mo=new MutationObserver(schedule);const root=document.documentElement||document.body;if(root)mo.observe(root,{childList:true,subtree:true});}catch{}` +
    `})();`;

  return (
    `<style id="${HTML_STYLE_ID}"${nonceAttr}>${css}</style>` +
    `<script id="${HTML_SCRIPT_ID}"${nonceAttr}>${script}</script>`
  );
}

function patchHtml(htmlInput, host, opts = {}) {
  const showPremium = opts.showPremium !== undefined ? Boolean(opts.showPremium) : true;
  const isBuf = Buffer.isBuffer(htmlInput);
  const originalStr = isBuf ? htmlInput.toString("utf8") : String(htmlInput ?? "");

  if (!showPremium || originalStr.length === 0) {
    return { modified: false, html: originalStr, premiumPatched: false, detail: [] };
  }

  // Only mutate HTML documents (avoid corrupting non-HTML fragments)
  if (!/<(?:!doctype\s+html|html|head|body)\b/i.test(originalStr)) {
    return { modified: false, html: originalStr, premiumPatched: false, detail: [] };
  }

  try {
    let html = originalStr;
    let modified = false;
    const details = [];
    const normalizedHost = String(host || "www.youtube.com").toLowerCase().split(":")[0];
    const isMusic = isMusicContext({ host: normalizedHost });
    const logoIconType = isMusic ? "MUSIC_PREMIUM_LOGO" : "YOUTUBE_PREMIUM_LOGO";
    const jsonOpts = {
      url: `https://${normalizedHost}/`,
      host: normalizedHost,
      showPremium: true,
      preferHighBitrate: opts.preferHighBitrate !== false,
    };

    // 1. Patch inline ytcfg IS_SUBSCRIBER flag
    const subReplaced = html.replace(/"IS_SUBSCRIBER"\s*:\s*false\b/g, '"IS_SUBSCRIBER":true');
    if (subReplaced !== html) {
      html = subReplaced;
      modified = true;
      details.push("html-ytcfg-subscriber");
    }

    // 2. Patch inline ytInitialData JSON object (desktop & mobile)
    const initDataRes = patchInlineJsonAssignment(
      html,
      /(?:var\s+ytInitialData|window\["ytInitialData"\]|window\.ytInitialData)\s*=\s*\{/g,
      jsonOpts,
      opts.stripAdsFn
    );
    if (initDataRes.modified) {
      html = initDataRes.html;
      modified = true;
      details.push("html-initial-data");
    }

    // 3. Patch inline ytInitialPlayerResponse JSON object
    const initPlayerRes = patchInlineJsonAssignment(
      html,
      /(?:var\s+ytInitialPlayerResponse|window\["ytInitialPlayerResponse"\]|window\.ytInitialPlayerResponse)\s*=\s*\{/g,
      jsonOpts,
      opts.stripAdsFn
    );
    if (initPlayerRes.modified) {
      html = initPlayerRes.html;
      modified = true;
      details.push("html-initial-player");
    }

    // 4. Patch hex-escaped inline initialData logo strings (m.youtube.com / music.youtube.com)
    const escapedLogoRe = /\\x22iconType\\x22:\\x22YOUTUBE_LOGO\\x22/g;
    if (escapedLogoRe.test(html)) {
      html = html.replace(escapedLogoRe, `\\x22iconType\\x22:\\x22${logoIconType}\\x22`);
      modified = true;
      details.push("html-escaped-logo");
    }

    // 5. Inject idempotent lightweight Premium branding + Auto Max Quality + SponsorBlock <style> + <script>
    if (!html.includes(`id="${HTML_SCRIPT_ID}"`) && !html.includes(`id="${HTML_STYLE_ID}"`)) {
      const nonce = extractCspNonce(html);
      const snippet = buildPremiumHtmlSnippet(normalizedHost, nonce, {
        preferHighBitrate: opts.preferHighBitrate !== false,
        sponsorBlock: opts.sponsorBlock !== false,
      });
      if (/<\/head>/i.test(html)) {
        html = html.replace(/<\/head>/i, (m) => `${snippet}${m}`);
        modified = true;
        details.push("html-branding-injected");
      } else if (/<\/body>/i.test(html)) {
        html = html.replace(/<\/body>/i, (m) => `${snippet}${m}`);
        modified = true;
        details.push("html-branding-injected");
      }
    }

    return {
      modified,
      html,
      premiumPatched: modified,
      detail: details,
    };
  } catch {
    return { modified: false, html: originalStr, premiumPatched: false, detail: [] };
  }
}

function inspectGuideTopbarLogo(bodyBuffer) {
  const iconTypes = [];
  const overrideKeys = [];
  const mtrFieldNos = new Set();
  const topbarLogoChildNos = new Set();
  const tlrFieldNos = new Set();
  const tlrDetails = [];
  try {
    const buf = Buffer.isBuffer(bodyBuffer) ? bodyBuffer : Buffer.from(bodyBuffer);
    const top = decodeProtobufFields(buf);
    function scan(fields, depth) {
      if (depth > 8 || !fields) return;
      for (const f of fields) {
        if (f.wireType !== 2 || f.data.length < 2) continue;
        if (f.no === PB_FIELD.MOBILE_TOPBAR_RENDERER) {
          const mtr = tryDecodeFields(f.data);
          if (mtr) {
            for (const mf of mtr) {
              mtrFieldNos.add(mf.no);
              if (mf.no === PB_FIELD.TOPBAR_LOGO_WRAPPER && mf.wireType === 2) {
                const wrap = tryDecodeFields(mf.data);
                if (wrap) {
                  for (const wf of wrap) topbarLogoChildNos.add(wf.no);
                }
              }
            }
            scan(mtr, depth + 1);
          }
          continue;
        }
        if (f.no === PB_FIELD.TOPBAR_LOGO_RENDERER) {
          const tlr = tryDecodeFields(f.data);
          if (tlr) {
            const entry = {};
            for (const tf of tlr) {
              tlrFieldNos.add(tf.no);
              if (tf.no === 1 && tf.wireType === 2) {
                const ic = tryDecodeFields(tf.data);
                const it = ic?.find((x) => x.no === 1 && x.wireType === 0);
                if (it) {
                  iconTypes.push(it.value);
                  entry.iconType = it.value;
                }
              } else if (tf.no === 2 && tf.wireType === 2) {
                entry.tooltipLen = tf.data.length;
                entry.tooltipRaw = tf.data.toString("utf8").replace(/[^\x20-\x7e]/g, ".");
              } else if (tf.no === 8 && tf.wireType === 2) {
                const k = tf.data.toString("utf8");
                overrideKeys.push(k);
                entry.overrideKey = k;
              } else if (tf.wireType === 0) {
                entry[`f${tf.no}_varint`] = tf.value;
              } else if (tf.wireType === 2 && tf.no !== 6) {
                entry[`f${tf.no}_len`] = tf.data.length;
              }
            }
            tlrDetails.push(entry);
          }
          continue;
        }
        if (
          f.no === PB_FIELD.GUIDE_ITEMS ||
          f.no === PB_FIELD.GUIDE_OFFLINE_ITEMS ||
          f.no === PB_FIELD.TOPBAR_LOGO_WRAPPER ||
          f.no === 1 ||
          f.no === 2 ||
          f.no === 4 ||
          f.no === 6 ||
          f.no === 9
        ) {
          const sub = tryDecodeFields(f.data);
          if (sub) scan(sub, depth + 1);
        }
      }
    }
    scan(top, 0);
  } catch {}
  return {
    iconTypes: [...new Set(iconTypes)],
    overrideKeys: [...new Set(overrideKeys)],
    topbarLogoChildNos: [...topbarLogoChildNos].sort((a, b) => a - b),
    mtrFields: [...mtrFieldNos].sort((a, b) => a - b),
    tlrFields: [...tlrFieldNos].sort((a, b) => a - b),
    tlrDetails,
  };
}

module.exports = {
  YOUTUBE_LOGO_ICON_TYPE,
  DEFAULT_PREMIUM_LOGO_ICON_TYPE,
  HTML_HOSTS,
  HTML_STYLE_ID,
  HTML_SCRIPT_ID,
  PB_FIELD,
  PB_UPSELL_RENDERER_FIELDS,
  isPatchableHtmlHost,
  isMusicContext,
  normalizePremiumLogoIconType,
  decodeProtobufFields,
  encodeProtobufFields,
  pbVarint,
  pbBytes,
  pbString,
  pbMessage,
  inspectGuideTopbarLogo,
  patchProtobufPremium,
  patchJsonPremium,
  patchHtml,
};
