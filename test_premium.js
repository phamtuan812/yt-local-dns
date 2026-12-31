"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");

const {
  YOUTUBE_LOGO_ICON_TYPE,
  DEFAULT_PREMIUM_LOGO_ICON_TYPE,
  HTML_STYLE_ID,
  HTML_SCRIPT_ID,
  PB_FIELD,
  decodeProtobufFields,
  encodeProtobufFields,
  pbVarint,
  pbString,
  pbMessage,
  patchProtobufPremium,
  patchJsonPremium,
  patchHtml,
  isPatchableHtmlHost,
} = require("./yt_premium");
const { createYouTubePatcher } = require("./yt_patcher");
const { buildPortalHtml } = require("./portal");
const serverMod = require("./server");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`[PASS] ${name}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      s.close(() => resolve(addr.port));
    });
    s.on("error", reject);
  });
}

function httpReq({ host = "127.0.0.1", port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      );
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function httpsReq({ host = "127.0.0.1", port, servername, ca, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host,
        port,
        servername,
        ca,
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

async function waitForPortal(port, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await httpReq({ port, reqPath: "/status" });
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Portal on port ${port} failed to start within ${timeoutMs}ms`);
}

function pbLabel(text) {
  return [pbMessage(1, [pbString(1, text)])];
}

// =============================================================================
// 1. Binary Protobuf Patching Tests
// =============================================================================

async function runProtobufTests() {
  const patcher = createYouTubePatcher({
    scriptArgs: { showPremium: true, premiumLogoIconType: DEFAULT_PREMIUM_LOGO_ICON_TYPE, debug: false },
  });

  await test("PB /youtubei/v1/guide: rewrites topbarLogoRenderer iconType 158->537, tooltip, strips overrideEntityKey & SPunlimited", () => {
    const makeTopbar = () =>
      pbMessage(PB_FIELD.MOBILE_TOPBAR_RENDERER, [
        pbMessage(PB_FIELD.TOPBAR_LOGO_WRAPPER, [
          pbMessage(PB_FIELD.TOPBAR_LOGO_RENDERER, [
            pbMessage(1, [pbVarint(1, YOUTUBE_LOGO_ICON_TYPE)]),
            pbMessage(2, pbLabel("YouTube")),
            pbString(6, "tracking_xyz"),
            pbString(8, "EgZ0b3BiYXIg9QEoAQ%3D%3D"),
          ]),
        ]),
      ]);

    const guideSec = pbMessage(PB_FIELD.GUIDE_SECTION_RENDERER, [
      pbMessage(1, [pbMessage(318370163, [pbString(1, "FEwhat_to_watch"), pbString(2, "Home")])]),
      pbMessage(1, [pbMessage(318370163, [pbString(1, "SPunlimited"), pbString(2, "Get YouTube Premium")])]),
    ]);

    const raw = encodeProtobufFields([
      pbMessage(PB_FIELD.GUIDE_ITEMS, [makeTopbar()]),
      pbMessage(PB_FIELD.GUIDE_ITEMS, [guideSec]),
      pbMessage(PB_FIELD.GUIDE_OFFLINE_ITEMS, [makeTopbar()]),
    ]);

    const res = patcher.patchResponse({
      url: "https://youtubei.googleapis.com/youtubei/v1/guide?alt=proto",
      reqHeaders: { "user-agent": "com.google.ios.youtube/20.10.4" },
      status: 200,
      respHeaders: { "content-type": "application/x-protobuf" },
      bodyBuffer: raw,
    });

    assert.equal(res.modified, true);
    assert.equal(res.premiumPatched, true);
    const decoded = decodeProtobufFields(res.body);
    assert.ok(decoded.length >= 2);

    // Inspect both field 4 and field 6 topbarLogoRenderers
    let checkedLogos = 0;
    for (const top of decoded) {
      if (top.no === PB_FIELD.GUIDE_ITEMS || top.no === PB_FIELD.GUIDE_OFFLINE_ITEMS) {
        const sub = decodeProtobufFields(top.data);
        for (const s of sub) {
          if (s.no === PB_FIELD.MOBILE_TOPBAR_RENDERER) {
            const mtr = decodeProtobufFields(s.data);
            const wrap = mtr.find((x) => x.no === PB_FIELD.TOPBAR_LOGO_WRAPPER);
            assert.ok(wrap);
            const tlrWrap = decodeProtobufFields(wrap.data).find((x) => x.no === PB_FIELD.TOPBAR_LOGO_RENDERER);
            assert.ok(tlrWrap);
            const tlr = decodeProtobufFields(tlrWrap.data);
            const icon = decodeProtobufFields(tlr.find((x) => x.no === 1).data);
            assert.equal(icon.find((x) => x.no === 1).value, DEFAULT_PREMIUM_LOGO_ICON_TYPE);
            assert.equal(tlr.find((x) => x.no === 8), undefined, "overrideEntityKey must be stripped");
            const tooltipText = decodeProtobufFields(decodeProtobufFields(tlr.find((x) => x.no === 2).data)[0].data)[0].data.toString("utf8");
            assert.equal(tooltipText, "YouTube Premium");
            checkedLogos++;
          }
        }
      }
    }
    assert.equal(checkedLogos, 2, "Both items(4) and offlineItems(6) topbar logos must be patched");
    const outStr = res.body.toString("utf8");
    assert.ok(outStr.includes("FEwhat_to_watch"), "Normal guide item must survive");
    assert.ok(!outStr.includes("SPunlimited"), "SPunlimited upsell must be stripped");
  });

  await test("PB /youtubei/v1/guide: custom premiumLogoIconType config respected", () => {
    const customPatcher = createYouTubePatcher({
      scriptArgs: { showPremium: true, premiumLogoIconType: 1150 },
    });
    const raw = encodeProtobufFields([
      pbMessage(PB_FIELD.GUIDE_ITEMS, [
        pbMessage(PB_FIELD.MOBILE_TOPBAR_RENDERER, [
          pbMessage(PB_FIELD.TOPBAR_LOGO_WRAPPER, [
            pbMessage(PB_FIELD.TOPBAR_LOGO_RENDERER, [
              pbMessage(1, [pbVarint(1, YOUTUBE_LOGO_ICON_TYPE)]),
            ]),
          ]),
        ]),
      ]),
    ]);
    const res = customPatcher.patchResponse({
      url: "https://youtubei.googleapis.com/youtubei/v1/guide?alt=proto",
      reqHeaders: {},
      status: 200,
      respHeaders: { "content-type": "application/x-protobuf" },
      bodyBuffer: raw,
    });
    assert.equal(res.modified, true);
    const top = decodeProtobufFields(res.body)[0];
    const mtr = decodeProtobufFields(decodeProtobufFields(top.data)[0].data);
    const tlr = decodeProtobufFields(decodeProtobufFields(mtr[0].data)[0].data);
    const icon = decodeProtobufFields(tlr[0].data);
    assert.equal(icon[0].value, 1150);
  });

  await test("PB /youtubei/v1/browse: patches header title, strips interstitial & feed upsell while preserving sibling videos", () => {
    const itemSection = pbMessage(PB_FIELD.ITEM_SECTION_RENDERER, [
      pbMessage(1, [pbString(1, "normal_video_1_keep")]),
      pbMessage(1, [pbMessage(96907215, [pbString(1, "mealbar_promo_strip")])]),
      pbMessage(1, [pbString(1, "SPunlimited_card_strip")]),
      pbMessage(1, [pbString(1, "normal_video_2_keep")]),
    ]);
    const sectionList = pbMessage(PB_FIELD.SECTION_LIST_RENDERER, [
      pbMessage(1, [itemSection]),
    ]);
    const raw = encodeProtobufFields([
      pbMessage(PB_FIELD.BROWSE_HEADER, [
        pbMessage(PB_FIELD.FEED_TABBED_HEADER_RENDERER, [
          pbMessage(1, pbLabel("YouTube")),
        ]),
      ]),
      pbMessage(PB_FIELD.BROWSE_CONTENTS, [
        pbMessage(PB_FIELD.SINGLE_COLUMN_RESULTS, [
          pbMessage(1, [pbMessage(PB_FIELD.TAB_RENDERER, [pbMessage(4, [sectionList])])]),
        ]),
      ]),
      pbMessage(PB_FIELD.BROWSE_INTERSTITIALS, [
        pbString(1, "image_centric_interstitial.eml"),
        pbString(2, "Try YouTube Premium"),
      ]),
    ]);

    const res = patcher.patchResponse({
      url: "https://youtubei.googleapis.com/youtubei/v1/browse?alt=proto",
      reqHeaders: { "user-agent": "com.google.ios.youtube/20.10.4" },
      status: 200,
      respHeaders: { "content-type": "application/x-protobuf" },
      bodyBuffer: raw,
    });

    assert.equal(res.modified, true);
    assert.equal(res.premiumPatched, true);
    decodeProtobufFields(res.body); // wire-valid check
    const outText = res.body.toString("utf8");
    assert.ok(outText.includes("YouTube Premium"), "Browse header must become YouTube Premium");
    assert.ok(!outText.includes("image_centric_interstitial.eml"), "Interstitial must be stripped");
    assert.ok(!outText.includes("mealbar_promo_strip"), "mealbarPromoRenderer must be stripped");
    assert.ok(!outText.includes("SPunlimited_card_strip"), "Upsell card must be stripped");
    assert.ok(outText.includes("normal_video_1_keep"), "Sibling video 1 MUST survive");
    assert.ok(outText.includes("normal_video_2_keep"), "Sibling video 2 MUST survive");
  });

  await test("PB /youtubei/v1/browse regression: preserves large onResponseReceivedAction (field 10), shelfRenderer, and ElementRenderer home videos mentioning Premium/Try free", () => {
    function makeEmlCard(emlName, titleText) {
      return pbMessage(1, [
        pbMessage(153515154, [
          pbMessage(172660663, [
            pbString(1, titleText),
            pbMessage(2, [pbMessage(183314536, [pbString(1, emlName)])]),
          ]),
        ]),
      ]);
    }
    const homeCards = [];
    for (let i = 0; i < 15; i++) {
      homeCards.push(
        makeEmlCard(
          "home_video_with_context.eml",
          `Video #${i} - Review YouTube Premium & Dùng thử miễn phí & Try it free ${"x".repeat(2500)}`
        )
      );
    }
    // One genuine upsell EML card + one mealbarPromoRenderer that SHOULD be stripped
    homeCards.push(makeEmlCard("image_centric_interstitial.eml", "Get YouTube Premium promo"));
    homeCards.push(pbMessage(1, [pbMessage(96907215, [pbString(1, "mealbar_home_strip")])]));

    const homeSectionList = pbMessage(PB_FIELD.SECTION_LIST_RENDERER, [
      pbMessage(1, [pbMessage(PB_FIELD.ITEM_SECTION_RENDERER, homeCards)]),
      pbMessage(1, [
        pbMessage(51845067, [
          pbString(1, "Trending shelf - Try YouTube Premium review"),
          pbString(2, "shelf_video_keep"),
        ]),
      ]),
    ]);

    const raw = encodeProtobufFields([
      pbMessage(PB_FIELD.BROWSE_ACTIONS, [homeSectionList]),
      pbMessage(PB_FIELD.BROWSE_INTERSTITIALS, [
        pbString(1, "home_video_with_context.eml"),
        pbString(2, "Try YouTube Premium normal payload " + "y".repeat(20000)),
      ]),
    ]);

    const res = patchProtobufPremium(raw, {
      url: "https://youtubei.googleapis.com/youtubei/v1/browse?alt=proto",
      reqHeaders: { "user-agent": "com.google.ios.youtube/20.10.4" },
      showPremium: true,
    });

    assert.equal(res.modified, true);
    decodeProtobufFields(res.body);
    const outText = res.body.toString("utf8");
    assert.ok(outText.includes("Video #0 - Review YouTube Premium"), "Normal EML home videos must NEVER be wiped");
    assert.ok(outText.includes("Video #14 - Review YouTube Premium"), "All normal EML home videos must survive");
    assert.ok(outText.includes("shelf_video_keep"), "shelfRenderer must NEVER be wiped");
    assert.ok(!outText.includes("mealbar_home_strip"), "mealbarPromoRenderer must still be stripped");
    assert.ok(!outText.includes("image_centric_interstitial.eml"), "Explicit upsell EML must still be stripped");
    assert.ok(res.body.length > raw.length * 0.9, `Home feed must retain >90% bytes (got ${res.body.length}/${raw.length})`);
  });

  await test("PB /youtubei/v1/account/account_menu: strips SPunlimited upsell, keeps /paid_memberships, avoids Maasea error", () => {
    const menuSection = pbMessage(PB_FIELD.MULTI_PAGE_MENU_SECTION_RENDERER, [
      pbMessage(1, [
        pbMessage(PB_FIELD.COMPACT_LINK_RENDERER, [
          pbString(1, "Get YouTube Premium"),
          pbString(2, "SPunlimited"),
        ]),
      ]),
      pbMessage(1, [
        pbMessage(PB_FIELD.COMPACT_LINK_RENDERER, [
          pbString(1, "Purchases and memberships"),
          pbString(2, "/paid_memberships"),
        ]),
      ]),
      pbMessage(1, [
        pbMessage(PB_FIELD.COMPACT_LINK_RENDERER, [
          pbString(1, "Settings"),
          pbString(2, "FEsettings"),
        ]),
      ]),
    ]);
    const raw = encodeProtobufFields([pbMessage(4, [menuSection])]);

    const res = patcher.patchResponse({
      url: "https://youtubei.googleapis.com/youtubei/v1/account/account_menu?alt=proto",
      reqHeaders: { "user-agent": "com.google.ios.youtube/20.10.4" },
      status: 200,
      respHeaders: { "content-type": "application/x-protobuf" },
      bodyBuffer: raw,
    });

    assert.equal(res.modified, true);
    assert.equal(res.engine, "premium-pb");
    assert.equal(res.premiumPatched, true);
    decodeProtobufFields(res.body);
    const outText = res.body.toString("utf8");
    assert.ok(!outText.includes("Get YouTube Premium"));
    assert.ok(!outText.includes("SPunlimited"));
    assert.ok(outText.includes("/paid_memberships"), "/paid_memberships must be preserved");
    assert.ok(outText.includes("FEsettings"), "Normal menu items must be preserved");
  });

  await test("PB /youtubei/v1/account/get_setting: enables backgroundPlayback/download flags & strips setting upsells", () => {
    const raw = encodeProtobufFields([
      pbMessage(PB_FIELD.SETTING_ITEMS, [
        pbMessage(PB_FIELD.BG_PLAYBACK_SETTING_RENDERER, [
          pbVarint(2, 0),
          pbVarint(3, 0),
          pbVarint(9, 0),
          pbVarint(10, 0),
        ]),
      ]),
      pbMessage(PB_FIELD.SETTING_ITEMS, [pbString(1, "Get YouTube Premium")]),
    ]);

    const res = patchProtobufPremium(raw, {
      url: "https://youtubei.googleapis.com/youtubei/v1/account/get_setting?alt=proto",
      showPremium: true,
    });
    assert.equal(res.modified, true);
    assert.equal(res.premiumPatched, true);
    const top = decodeProtobufFields(res.body);
    assert.ok(!res.body.toString("utf8").includes("Get YouTube Premium"));
    const bgWrap = top.find((f) => f.no === PB_FIELD.SETTING_ITEMS);
    assert.ok(bgWrap);
    const bgRenderer = decodeProtobufFields(bgWrap.data).find(
      (f) => f.no === PB_FIELD.BG_PLAYBACK_SETTING_RENDERER
    );
    assert.ok(bgRenderer);
    const bgFields = decodeProtobufFields(bgRenderer.data);
    for (const fieldNo of [2, 3, 9, 10]) {
      assert.equal(bgFields.find((f) => f.no === fieldNo)?.value, 1, `Field ${fieldNo} must be 1`);
    }
  });

  await test("PB /youtubei/v1/config: preserves opaque onesieHotConfig untouched", () => {
    const raw = encodeProtobufFields([
      pbMessage(1, [
        pbMessage(16, [
          pbMessage(7, [
            pbMessage(138536474, [
              pbMessage(146311580, [
                pbString(1, "CLIENT_KEY_BYTES_123456789012345678901234567890"),
                pbString(2, "ENCRYPT_KEY_BYTES"),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]);

    const res = patchProtobufPremium(raw, {
      url: "https://youtubei.googleapis.com/youtubei/v1/config?alt=proto",
      showPremium: true,
    });
    assert.equal(res.modified, false);
    assert.deepEqual(res.body, raw);
  });

  await test("PB /youtubei/v1/player: strips adPlacements/adSlots and enables bg + PiP ability", () => {
    const raw = encodeProtobufFields([
      pbMessage(PB_FIELD.PLAYER_PLAYABILITY_STATUS, [
        pbVarint(1, 0),
        pbMessage(PB_FIELD.PLAYABILITY_BG_RENDER, [
          pbMessage(PB_FIELD.BG_ABILITY, [pbVarint(1, 0)]),
        ]),
        pbMessage(PB_FIELD.PLAYABILITY_PIP_RENDER, [
          pbMessage(PB_FIELD.PIP_ABILITY, [pbVarint(1, 0), pbVarint(8, 0)]),
        ]),
      ]),
      pbMessage(PB_FIELD.PLAYER_AD_PLACEMENTS, [pbString(1, "ad_placement_data")]),
      pbMessage(PB_FIELD.PLAYER_AD_SLOTS, [pbString(1, "ad_slot_data")]),
      pbString(11, "video_details_preserved"),
    ]);

    const res = patcher.patchResponse({
      url: "https://youtubei.googleapis.com/youtubei/v1/player?alt=proto",
      reqHeaders: { "user-agent": "com.google.ios.youtube/20.10.4" },
      status: 200,
      respHeaders: { "content-type": "application/x-protobuf" },
      bodyBuffer: raw,
    });

    assert.equal(res.modified, true);
    assert.equal(res.premiumPatched, true);
    const fields = decodeProtobufFields(res.body);
    assert.equal(fields.find((f) => f.no === PB_FIELD.PLAYER_AD_PLACEMENTS), undefined);
    assert.equal(fields.find((f) => f.no === PB_FIELD.PLAYER_AD_SLOTS), undefined);
    const ps = decodeProtobufFields(fields.find((f) => f.no === PB_FIELD.PLAYER_PLAYABILITY_STATUS).data);
    const bgRender = decodeProtobufFields(ps.find((f) => f.no === PB_FIELD.PLAYABILITY_BG_RENDER).data);
    const bgAb = decodeProtobufFields(bgRender.find((f) => f.no === PB_FIELD.BG_ABILITY).data);
    assert.equal(bgAb.find((f) => f.no === 1).value, 1);
    const pipRender = decodeProtobufFields(ps.find((f) => f.no === PB_FIELD.PLAYABILITY_PIP_RENDER).data);
    const pipAb = decodeProtobufFields(pipRender.find((f) => f.no === PB_FIELD.PIP_ABILITY).data);
    assert.equal(pipAb.find((f) => f.no === 1).value, 1);
    assert.equal(pipAb.find((f) => f.no === 8).value, 1);
  });

  await test("PB /youtubei/v1/player: preferHighBitrate sorts adaptiveFormats(3) by max res/AV1/VP9 + max audio bitrate non-destructively", () => {
    function makeFmt(itag, mime, bitrate, height, avgBr) {
      const fields = [pbVarint(1, itag), pbString(5, mime), pbVarint(6, bitrate)];
      if (height) fields.push(pbVarint(8, height));
      if (avgBr) fields.push(pbVarint(31, avgBr));
      return pbMessage(PB_FIELD.STREAMING_ADAPTIVE_FORMATS, fields);
    }
    const raw = encodeProtobufFields([
      pbMessage(PB_FIELD.PLAYER_PLAYABILITY_STATUS, [pbVarint(1, 0)]),
      pbMessage(PB_FIELD.PLAYER_STREAMING_DATA, [
        pbString(1, "21540"),
        makeFmt(139, 'audio/mp4; codecs="mp4a.40.5"', 50000, 0, 48000),
        makeFmt(136, 'video/mp4; codecs="avc1.4D401F"', 1050000, 720, 990000),
        makeFmt(137, 'video/mp4; codecs="avc1.640028"', 4300000, 1080, 3000000),
        makeFmt(248, 'video/webm; codecs="vp9"', 3500000, 1080, 2600000),
        makeFmt(313, 'video/webm; codecs="vp9"', 18000000, 2160, 14000000),
        makeFmt(140, 'audio/mp4; codecs="mp4a.40.2"', 130000, 0, 129000),
        makeFmt(251, 'audio/webm; codecs="opus"', 160000, 0, 145000),
      ]),
    ]);

    const res = patchProtobufPremium(raw, {
      url: "https://youtubei.googleapis.com/youtubei/v1/player?alt=proto",
      showPremium: true,
      preferHighBitrate: true,
    });
    assert.equal(res.modified, true);
    assert.ok(res.detail.includes("pb-high-bitrate"));
    const top = decodeProtobufFields(res.body);
    const sd = decodeProtobufFields(top.find((f) => f.no === PB_FIELD.PLAYER_STREAMING_DATA).data);
    const itags = sd
      .filter((f) => f.no === PB_FIELD.STREAMING_ADAPTIVE_FORMATS)
      .map((f) => decodeProtobufFields(f.data).find((x) => x.no === 1).value);
    assert.equal(itags.length, 7, "All 7 formats must be preserved (non-destructive)");
    assert.deepEqual(itags, [313, 248, 137, 136, 251, 140, 139]);
  });

  await test("PB /youtubei/v1/get_watch: patches embedded player(2) + next(3) cleanly", () => {
    const playerMsg = encodeProtobufFields([
      pbMessage(PB_FIELD.PLAYER_PLAYABILITY_STATUS, [pbVarint(1, 0)]),
      pbMessage(PB_FIELD.PLAYER_AD_PLACEMENTS, [pbString(1, "watch_ad")]),
    ]);
    const nextMsg = encodeProtobufFields([
      pbMessage(PB_FIELD.NEXT_ACTIONS, [pbMessage(96907215, [pbString(1, "Try YouTube Premium")])]),
      pbMessage(PB_FIELD.NEXT_CONTENT, [pbString(1, "normal_next_content")]),
    ]);
    const raw = encodeProtobufFields([
      pbMessage(PB_FIELD.WATCH_CONTENTS, [
        pbMessage(PB_FIELD.WATCH_PLAYER, decodeProtobufFields(playerMsg)),
        pbMessage(PB_FIELD.WATCH_NEXT, decodeProtobufFields(nextMsg)),
      ]),
    ]);

    const res = patcher.patchWatchPayload(raw, { "user-agent": "com.google.ios.youtube/20.10.4" });
    assert.equal(res.modified, true);
    assert.equal(res.premiumPatched, true);
    decodeProtobufFields(res.body);
    const outText = res.body.toString("utf8");
    assert.ok(!outText.includes("watch_ad"));
    assert.ok(!outText.includes("Try YouTube Premium"));
    assert.ok(outText.includes("normal_next_content"));
  });

  await test("PB malformed / truncated bytes: fail-safe passthrough unchanged", () => {
    const badSamples = [
      Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
      Buffer.from([0x0a, 0x7f, 0x01, 0x02]), // length 127, only 2 bytes present
      Buffer.from([0x00, 0x01, 0x02]), // field number 0 (invalid)
      Buffer.from("not protobuf at all <html/>"),
    ];
    for (const bad of badSamples) {
      const r = patchProtobufPremium(bad, {
        url: "https://youtubei.googleapis.com/youtubei/v1/guide?alt=proto",
        showPremium: true,
      });
      assert.equal(r.modified, false);
      assert.equal(r.premiumPatched, false);
      assert.deepEqual(r.body, bad);
    }
  });

  await test("PB runtime toggle setPremiumEnabled(false/true) works without restart", () => {
    const guideRaw = encodeProtobufFields([
      pbMessage(PB_FIELD.GUIDE_ITEMS, [
        pbMessage(PB_FIELD.MOBILE_TOPBAR_RENDERER, [
          pbMessage(PB_FIELD.TOPBAR_LOGO_WRAPPER, [
            pbMessage(PB_FIELD.TOPBAR_LOGO_RENDERER, [
              pbMessage(1, [pbVarint(1, YOUTUBE_LOGO_ICON_TYPE)]),
            ]),
          ]),
        ]),
      ]),
    ]);

    patcher.setPremiumEnabled(false);
    assert.equal(patcher.getPremiumEnabled(), false);
    const offRes = patcher.patchResponse({
      url: "https://youtubei.googleapis.com/youtubei/v1/guide?alt=proto",
      reqHeaders: {},
      status: 200,
      respHeaders: { "content-type": "application/x-protobuf" },
      bodyBuffer: guideRaw,
    });
    assert.equal(offRes.premiumPatched, false);

    patcher.setPremiumEnabled(true);
    assert.equal(patcher.getPremiumEnabled(), true);
    const onRes = patcher.patchResponse({
      url: "https://youtubei.googleapis.com/youtubei/v1/guide?alt=proto",
      reqHeaders: {},
      status: 200,
      respHeaders: { "content-type": "application/x-protobuf" },
      bodyBuffer: guideRaw,
    });
    assert.equal(onRes.modified, true);
    assert.equal(onRes.premiumPatched, true);
  });
}

// =============================================================================
// 2. JSON Patching Tests (/youtubei/v1/*)
// =============================================================================

async function runJsonTests() {
  const patcher = createYouTubePatcher({ scriptArgs: { showPremium: true } });

  await test("JSON /youtubei/v1/browse (www): topbarLogoRenderer -> YOUTUBE_PREMIUM_LOGO, upsells & ads stripped", () => {
    const payload = {
      topbar: {
        desktopTopbarRenderer: {
          logo: {
            topbarLogoRenderer: {
              iconImage: { iconType: "YOUTUBE_LOGO" },
              tooltipText: { runs: [{ text: "YouTube Home" }] },
              overrideEntityKey: "EgZ0b3BiYXIg9QEoAQ%3D%3D",
            },
          },
        },
      },
      onResponseReceivedActions: [
        { openPopupAction: { popup: { mealbarPromoRenderer: { title: "Try YouTube Premium" } } } },
        { openPopupAction: { popup: { normalToast: { text: "Saved" } } } },
      ],
      contents: [
        { adSlotRenderer: { id: "ad1" } },
        { bannerPromoRenderer: { id: "promo1" } },
        { videoRenderer: { videoId: "dQw4w9WgXcQ" } },
      ],
      ypcOffers: [{ offerId: "offer1" }],
    };

    const res = patcher.patchResponse({
      url: "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
      reqHeaders: { host: "www.youtube.com" },
      status: 200,
      respHeaders: { "content-type": "application/json; charset=UTF-8" },
      bodyBuffer: Buffer.from(JSON.stringify(payload)),
    });

    assert.equal(res.modified, true);
    assert.equal(res.premiumPatched, true);
    const out = JSON.parse(res.body.toString("utf8"));
    const logo = out.topbar.desktopTopbarRenderer.logo.topbarLogoRenderer;
    assert.equal(logo.iconImage.iconType, "YOUTUBE_PREMIUM_LOGO");
    assert.equal(logo.tooltipText.runs[0].text, "YouTube Premium");
    assert.equal(logo.overrideEntityKey, undefined);
    assert.equal(out.ypcOffers, undefined);
    assert.equal(out.onResponseReceivedActions.length, 1);
    assert.ok(out.onResponseReceivedActions[0].openPopupAction.popup.normalToast);
    assert.equal(out.contents.length, 1);
    assert.equal(out.contents[0].videoRenderer.videoId, "dQw4w9WgXcQ");
  });

  await test("JSON /youtubei/v1/browse (music.youtube.com): MUSIC_PREMIUM_LOGO + IS_SUBSCRIBER=true", () => {
    const payload = {
      IS_SUBSCRIBER: false,
      topbar: {
        fusionTopbarLogoRenderer: {
          iconImage: { iconType: "YOUTUBE_LOGO" },
          tooltipText: { runs: [{ text: "YouTube Music" }] },
        },
      },
      tabs: [
        { pivotBarItemRenderer: { title: { simpleText: "Home" }, navigationEndpoint: { browseEndpoint: { browseId: "FEmusic_home" } } } },
        { pivotBarItemRenderer: { title: { simpleText: "Get Music Premium" }, navigationEndpoint: { browseEndpoint: { browseId: "SPunlimited" } } } },
      ],
    };

    const res = patcher.patchResponse({
      url: "https://music.youtube.com/youtubei/v1/browse",
      reqHeaders: { host: "music.youtube.com", origin: "https://music.youtube.com" },
      status: 200,
      respHeaders: { "content-type": "application/json" },
      bodyBuffer: Buffer.from(JSON.stringify(payload)),
    });

    assert.equal(res.modified, true);
    assert.equal(res.premiumPatched, true);
    const out = JSON.parse(res.body.toString("utf8"));
    assert.equal(out.IS_SUBSCRIBER, true);
    assert.equal(out.topbar.fusionTopbarLogoRenderer.iconImage.iconType, "MUSIC_PREMIUM_LOGO");
    assert.equal(out.topbar.fusionTopbarLogoRenderer.tooltipText.runs[0].text, "YouTube Music Premium");
    assert.equal(out.tabs.length, 1);
    assert.equal(out.tabs[0].pivotBarItemRenderer.title.simpleText, "Home");
  });

  await test("JSON /youtubei/v1/account/account_menu: sets isPremium, strips upsell section, preserves /paid_memberships", () => {
    const payload = {
      actions: [
        {
          openPopupAction: {
            popup: {
              multiPageMenuRenderer: {
                header: { activeAccountHeaderRenderer: { accountName: { simpleText: "Tester" } } },
                sections: [
                  {
                    multiPageMenuSectionRenderer: {
                      items: [
                        {
                          compactLinkRenderer: {
                            title: { simpleText: "Get YouTube Premium" },
                            navigationEndpoint: { browseEndpoint: { browseId: "SPunlimited" } },
                          },
                        },
                      ],
                    },
                  },
                  {
                    multiPageMenuSectionRenderer: {
                      items: [
                        {
                          compactLinkRenderer: {
                            title: { simpleText: "Purchases and memberships" },
                            navigationEndpoint: {
                              commandMetadata: { webCommandMetadata: { url: "/paid_memberships" } },
                            },
                          },
                        },
                        {
                          compactLinkRenderer: {
                            title: { simpleText: "Appearance" },
                            navigationEndpoint: { commandMetadata: { webCommandMetadata: { url: "/settings" } } },
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    };

    const res = patcher.patchResponse({
      url: "https://www.youtube.com/youtubei/v1/account/account_menu",
      reqHeaders: { host: "www.youtube.com" },
      status: 200,
      respHeaders: { "content-type": "application/json" },
      bodyBuffer: Buffer.from(JSON.stringify(payload)),
    });

    assert.equal(res.modified, true);
    assert.equal(res.premiumPatched, true);
    const out = JSON.parse(res.body.toString("utf8"));
    const mpm = out.actions[0].openPopupAction.popup.multiPageMenuRenderer;
    assert.equal(mpm.header.activeAccountHeaderRenderer.isPremium, true);
    assert.equal(mpm.sections.length, 1, "Emptied upsell section must be pruned");
    assert.equal(mpm.sections[0].multiPageMenuSectionRenderer.items.length, 2);
    assert.equal(
      mpm.sections[0].multiPageMenuSectionRenderer.items[0].compactLinkRenderer.navigationEndpoint.commandMetadata.webCommandMetadata.url,
      "/paid_memberships"
    );
  });

  await test("JSON /youtubei/v1/player + malformed JSON fail-safe + toggle off keeps ad-blocking", () => {
    const player = {
      adPlacements: [{ id: 1 }],
      adSlots: [{ id: 2 }],
      playerAds: [{ id: 3 }],
      playabilityStatus: {
        status: "OK",
        backgroundable: false,
        miniplayer: { miniplayerRenderer: { playbackMode: "PLAYBACK_MODE_PAUSED_ONLY" } },
      },
      videoDetails: { title: "Demo" },
    };
    const res = patcher.patchResponse({
      url: "https://youtubei.googleapis.com/youtubei/v1/player",
      reqHeaders: {},
      status: 200,
      respHeaders: { "content-type": "application/json" },
      bodyBuffer: Buffer.from(JSON.stringify(player)),
    });
    const out = JSON.parse(res.body.toString("utf8"));
    assert.equal(out.adPlacements, undefined);
    assert.equal(out.adSlots, undefined);
    assert.equal(out.playerAds, undefined);
    assert.equal(out.playabilityStatus.backgroundable, true);
    assert.equal(out.playabilityStatus.miniplayer.miniplayerRenderer.playbackMode, "PLAYBACK_MODE_ALLOW");

    // Malformed JSON fail-safe
    const badJson = Buffer.from("{broken json");
    const badRes = patcher.patchResponse({
      url: "https://youtubei.googleapis.com/youtubei/v1/player",
      reqHeaders: {},
      status: 200,
      respHeaders: { "content-type": "application/json" },
      bodyBuffer: badJson,
    });
    assert.equal(badRes.modified, false);
    assert.equal(badRes.engine, "json-err-fallback");
    assert.deepEqual(badRes.body, badJson);

    // Toggle off preserves ad-blocking while skipping Premium logo swap
    patcher.setPremiumEnabled(false);
    const mixed = {
      adPlacements: [{ id: 9 }],
      topbarLogoRenderer: { iconImage: { iconType: "YOUTUBE_LOGO" } },
    };
    const offRes = patcher.patchResponse({
      url: "https://www.youtube.com/youtubei/v1/browse",
      reqHeaders: { host: "www.youtube.com" },
      status: 200,
      respHeaders: { "content-type": "application/json" },
      bodyBuffer: Buffer.from(JSON.stringify(mixed)),
    });
    const offOut = JSON.parse(offRes.body.toString("utf8"));
    assert.equal(offOut.adPlacements, undefined, "Ad blocking must remain active when Premium UI is OFF");
    assert.equal(offOut.topbarLogoRenderer.iconImage.iconType, "YOUTUBE_LOGO");
    assert.equal(offRes.premiumPatched, false);
    patcher.setPremiumEnabled(true);
  });
}

// =============================================================================
// 3. HTML Patching Tests (www / m / music.youtube.com)
// =============================================================================

async function runHtmlTests() {
  const patcher = createYouTubePatcher({ scriptArgs: { showPremium: true } });

  await test("HTML www.youtube.com: patches ytcfg/ytInitialData/ytInitialPlayerResponse, attaches CSP nonce, valid injected JS, idempotent", () => {
    const sampleHtml = `<!doctype html>
<html>
<head>
  <script nonce="AbCdEf1234567890">ytcfg.set({"IS_SUBSCRIBER":false,"HL":"vi"});</script>
  <script nonce="AbCdEf1234567890">var ytInitialData = {"topbar":{"desktopTopbarRenderer":{"logo":{"topbarLogoRenderer":{"iconImage":{"iconType":"YOUTUBE_LOGO"},"tooltipText":{"runs":[{"text":"YouTube Home"}]}}}}},"contents":[{"mealbarPromoRenderer":{"x":1}},{"videoRenderer":{"videoId":"abc"}}]};</script>
  <script nonce="AbCdEf1234567890">var ytInitialPlayerResponse = {"adPlacements":[{"id":1}],"playabilityStatus":{"status":"OK","backgroundable":false}};</script>
</head>
<body><ytd-topbar-logo-renderer><a id="logo"></a></ytd-topbar-logo-renderer></body>
</html>`;

    const res = patcher.patchHtml(sampleHtml, "www.youtube.com");
    assert.equal(res.modified, true);
    assert.equal(res.premiumPatched, true);
    assert.ok(res.html.includes('"IS_SUBSCRIBER":true'));
    const initDataMatch = res.html.match(/var ytInitialData = (\{[\s\S]*?\});<\/script>/);
    assert.ok(initDataMatch && initDataMatch[1], "Inline ytInitialData must remain parseable");
    const parsedInitData = JSON.parse(initDataMatch[1]);
    assert.equal(
      parsedInitData.topbar.desktopTopbarRenderer.logo.topbarLogoRenderer.iconImage.iconType,
      "YOUTUBE_PREMIUM_LOGO"
    );
    assert.equal(parsedInitData.contents.length, 1, "mealbarPromoRenderer must be stripped from ytInitialData");
    assert.equal(parsedInitData.contents[0].videoRenderer.videoId, "abc");
    const initPlayerMatch = res.html.match(/var ytInitialPlayerResponse = (\{[\s\S]*?\});<\/script>/);
    assert.ok(initPlayerMatch && initPlayerMatch[1], "Inline ytInitialPlayerResponse must remain parseable");
    const parsedInitPlayer = JSON.parse(initPlayerMatch[1]);
    assert.equal(parsedInitPlayer.adPlacements, undefined, "adPlacements must be stripped from ytInitialPlayerResponse");
    assert.equal(parsedInitPlayer.playabilityStatus.backgroundable, true);
    assert.ok(res.html.includes(`<style id="${HTML_STYLE_ID}" nonce="AbCdEf1234567890">`));
    assert.ok(res.html.includes(`<script id="${HTML_SCRIPT_ID}" nonce="AbCdEf1234567890">`));

    // Verify injected JS compiles cleanly & deletes content-length / content-encoding in fetch wrapper
    const m = res.html.match(new RegExp(`<script id="${HTML_SCRIPT_ID}"[^>]*>([\\s\\S]*?)<\\/script>`));
    assert.ok(m && m[1], "Injected script block must exist");
    new Function(m[1]);
    assert.ok(m[1].includes('h.delete("content-length")'));
    assert.ok(m[1].includes('h.delete("content-encoding")'));

    // Idempotency check
    const second = patcher.patchHtml(res.html, "www.youtube.com");
    assert.equal(second.modified, false, "Second patchHtml pass must be idempotent");
    assert.equal(second.html, res.html);
  });

  await test("HTML m.youtube.com & music.youtube.com: escaped logo, IS_SUBSCRIBER, IS_MUSIC flag", () => {
    const mHtml = `<!doctype html><html><head></head><body><script>initialData.push({data:'{\\x22iconType\\x22:\\x22YOUTUBE_LOGO\\x22}'});</script></body></html>`;
    const mRes = patcher.patchHtml(mHtml, "m.youtube.com");
    assert.equal(mRes.modified, true);
    assert.ok(mRes.html.includes("\\x22iconType\\x22:\\x22YOUTUBE_PREMIUM_LOGO\\x22"));
    assert.ok(mRes.html.includes("IS_MUSIC=false"));

    const musicHtml = `<!doctype html><html><head><script>ytcfg.set({"IS_SUBSCRIBER":false});</script></head><body><script>var d='{\\x22iconType\\x22:\\x22YOUTUBE_LOGO\\x22}';</script></body></html>`;
    const musicRes = patcher.patchHtml(musicHtml, "music.youtube.com");
    assert.equal(musicRes.modified, true);
    assert.ok(musicRes.html.includes('"IS_SUBSCRIBER":true'));
    assert.ok(musicRes.html.includes("\\x22iconType\\x22:\\x22MUSIC_PREMIUM_LOGO\\x22"));
    assert.ok(musicRes.html.includes("IS_MUSIC=true"));
  });

  await test("HTML toggle-off & non-HTML/non-YouTube host fail-safe", () => {
    const html = `<!doctype html><html><head></head><body>hi</body></html>`;
    const offRes = patchHtml(html, "www.youtube.com", { showPremium: false });
    assert.equal(offRes.modified, false);
    assert.equal(offRes.html, html);

    patcher.setPremiumEnabled(false);
    const viaPatcherOff = patcher.patchResponse({
      url: "https://www.youtube.com/",
      reqHeaders: { host: "www.youtube.com" },
      status: 200,
      respHeaders: { "content-type": "text/html; charset=utf-8" },
      bodyBuffer: Buffer.from(html),
    });
    assert.equal(viaPatcherOff.modified, false);
    assert.equal(viaPatcherOff.engine, "html-noop");
    patcher.setPremiumEnabled(true);

    // Non-HTML fragment
    const frag = `{"not": "html"}`;
    const fragRes = patchHtml(frag, "www.youtube.com", { showPremium: true });
    assert.equal(fragRes.modified, false);
    assert.equal(fragRes.html, frag);

    // Non-YouTube host check
    assert.equal(isPatchableHtmlHost("example.com"), false);
    assert.equal(isPatchableHtmlHost("youtubei.googleapis.com"), false);
    assert.equal(isPatchableHtmlHost("www.youtube.com"), true);
    assert.equal(isPatchableHtmlHost("m.youtube.com"), true);
    assert.equal(isPatchableHtmlHost("music.youtube.com"), true);
  });
}

// =============================================================================
// 4. Server Helpers, Portal HTML & Live Server Routing/Toggle Tests
// =============================================================================

async function runServerAndPortalTests() {
  await test("server.js helpers: decompressBody, compressBodyForClient, clampAcceptEncoding, sanitizeRequestHeaders", () => {
    const sample = Buffer.from("Hello YouTube Premium Local DNS!");

    // decompressBody
    assert.deepEqual(serverMod.decompressBody(zlib.gzipSync(sample), "gzip"), sample);
    assert.deepEqual(serverMod.decompressBody(zlib.gzipSync(sample), "x-gzip"), sample);
    assert.deepEqual(serverMod.decompressBody(zlib.brotliCompressSync(sample), "br"), sample);
    assert.deepEqual(serverMod.decompressBody(zlib.deflateSync(sample), "deflate"), sample);
    assert.deepEqual(serverMod.decompressBody(zlib.deflateRawSync(sample), "deflate"), sample);
    assert.deepEqual(serverMod.decompressBody(sample, "identity"), sample);
    assert.deepEqual(serverMod.decompressBody(Buffer.alloc(0), "gzip"), Buffer.alloc(0));

    // compressBodyForClient
    const g = serverMod.compressBodyForClient(sample, "gzip, deflate, br");
    assert.equal(g.encoding, "gzip");
    assert.deepEqual(zlib.gunzipSync(g.body), sample);

    const b = serverMod.compressBodyForClient(sample, "br, zstd");
    assert.equal(b.encoding, "br");
    assert.deepEqual(zlib.brotliDecompressSync(b.body), sample);

    const d = serverMod.compressBodyForClient(sample, "deflate;q=0.8, gzip;q=0");
    assert.equal(d.encoding, "deflate");
    assert.deepEqual(zlib.inflateSync(d.body), sample);

    const id = serverMod.compressBodyForClient(sample, "");
    assert.equal(id.encoding, null);
    assert.deepEqual(id.body, sample);

    // clampAcceptEncoding / sanitizeRequestHeaders regression test
    assert.equal(serverMod.clampAcceptEncoding("gzip, deflate, br, zstd"), "gzip, deflate, br");
    assert.equal(serverMod.clampAcceptEncoding("gzip"), "gzip");
    assert.equal(serverMod.clampAcceptEncoding(""), "identity");
    assert.equal(serverMod.clampAcceptEncoding("zstd"), "identity");
    assert.equal(serverMod.clampAcceptEncoding("gzip;q=0, br"), "br");
    assert.equal(serverMod.clampAcceptEncoding("*"), "gzip, deflate, br");

    const h1 = serverMod.sanitizeRequestHeaders({ "accept-encoding": "gzip", "content-length": "10" }, "www.youtube.com", true);
    assert.equal(h1["accept-encoding"], "gzip");
    assert.equal(h1["content-length"], undefined);
    const h2 = serverMod.sanitizeRequestHeaders({}, "www.youtube.com", true);
    assert.equal(h2["accept-encoding"], "identity");
  });

  await test("portal.js buildPortalHtml: renders Premium toggle, telemetry tiles, valid inline JS", () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "config.example.json"), "utf8"));
    cfg.advertiseIp = "127.0.0.1";
    const html = buildPortalHtml(cfg, {
      dnsQueries: 10,
      dnsHijacked: 5,
      dohQueries: 3,
      adUrlsBlocked: 7,
      onesieRejected: 1,
      umpPatched: 2,
      pbPatched: 4,
      jsonPatched: 6,
      htmlPatched: 8,
      premiumPatched: 12,
      showPremium: true,
      upstreamErrors: 0,
    });
    assert.ok(html.includes('id="premiumToggle" checked'));
    assert.ok(html.includes('id="premiumBadge">PREMIUM · ON<'));
    assert.ok(html.includes('id="stPremium">12<'));
    assert.ok(html.includes('id="stHtml">8<'));
    assert.ok(html.includes("Hiển thị logo &amp; giao diện YouTube Premium"));
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch && scriptMatch[1]);
    new Function(scriptMatch[1]);
  });

  await test("Live server.js: portal /status, /api/premium toggle (200/400/405), and live MITM HTML patch ON vs OFF", async () => {
    const dnsPort = await getFreePort();
    const dotPort = await getFreePort();
    const httpsPort = await getFreePort();
    const portalPort = await getFreePort();
    const caPem = fs.readFileSync(path.join(__dirname, "certs", "ca.crt"));

    const srv = spawn(process.execPath, [path.join(__dirname, "server.js")], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        BIND_IP: "127.0.0.1",
        PUBLIC_IP: "127.0.0.1",
        DNS_PORT: String(dnsPort),
        DOT_PORT: String(dotPort),
        HTTPS_PORT: String(httpsPort),
        PORTAL_PORT: String(portalPort),
        SHOW_PREMIUM: "1",
      },
    });
    let stderrBuf = "";
    srv.stderr.on("data", (d) => {
      stderrBuf += d.toString();
    });

    try {
      await waitForPortal(portalPort);

      // Portal root
      const rootRes = await httpReq({ port: portalPort, reqPath: "/" });
      assert.equal(rootRes.status, 200);
      assert.ok(rootRes.body.toString("utf8").includes("premiumToggle"));

      // GET /status
      const st0 = JSON.parse((await httpReq({ port: portalPort, reqPath: "/status" })).body.toString("utf8"));
      assert.equal(st0.showPremium, true);
      assert.equal(st0.premiumBranding, true);
      assert.equal(typeof st0.premiumPatched, "number");
      assert.equal(typeof st0.htmlPatched, "number");

      // GET /api/premium
      const ap0 = await httpReq({ port: portalPort, reqPath: "/api/premium" });
      assert.equal(ap0.status, 200);
      assert.equal(JSON.parse(ap0.body.toString("utf8")).showPremium, true);

      // Live MITM GET https://www.youtube.com/ with Premium ON (gzip)
      const htmlOn = await httpsReq({
        port: httpsPort,
        servername: "www.youtube.com",
        ca: caPem,
        reqPath: "/",
        headers: {
          "accept-encoding": "gzip",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36",
        },
      });
      assert.equal(htmlOn.status, 200);
      assert.equal(htmlOn.headers["alt-svc"], undefined, "alt-svc must be stripped");
      assert.equal(Number(htmlOn.headers["content-length"]), htmlOn.body.length, "content-length must match exact body bytes");
      const encOn = String(htmlOn.headers["content-encoding"] || "");
      assert.ok(encOn === "gzip" || encOn === "", `Client only advertised gzip, got encoding=${encOn}`);
      const htmlOnText = encOn === "gzip" ? zlib.gunzipSync(htmlOn.body).toString("utf8") : htmlOn.body.toString("utf8");
      assert.ok(htmlOnText.includes(`id="${HTML_SCRIPT_ID}"`), "Live www.youtube.com HTML must contain Premium script when ON");
      assert.ok(htmlOnText.includes(`id="${HTML_STYLE_ID}"`), "Live www.youtube.com HTML must contain Premium style when ON");

      // Verify telemetry incremented
      const st1 = JSON.parse((await httpReq({ port: portalPort, reqPath: "/status" })).body.toString("utf8"));
      assert.ok(st1.htmlPatched >= 1, `Expected htmlPatched >= 1, got ${st1.htmlPatched}`);
      assert.ok(st1.premiumPatched >= 1, `Expected premiumPatched >= 1, got ${st1.premiumPatched}`);

      // POST /api/premium -> OFF
      const offPost = await httpReq({
        port: portalPort,
        method: "POST",
        reqPath: "/api/premium",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(offPost.status, 200);
      assert.equal(JSON.parse(offPost.body.toString("utf8")).showPremium, false);

      // Live MITM GET https://www.youtube.com/ with Premium OFF (identity / no accept-encoding)
      const htmlOff = await httpsReq({
        port: httpsPort,
        servername: "www.youtube.com",
        ca: caPem,
        reqPath: "/",
        headers: {
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36",
        },
      });
      assert.equal(htmlOff.status, 200);
      const htmlOffText =
        htmlOff.headers["content-encoding"] === "gzip"
          ? zlib.gunzipSync(htmlOff.body).toString("utf8")
          : htmlOff.body.toString("utf8");
      assert.ok(!htmlOffText.includes(`id="${HTML_SCRIPT_ID}"`), "HTML must NOT be injected when Premium is toggled OFF");

      // Error handling on /api/premium: 400 on bad JSON, 405 on DELETE
      const badJsonRes = await httpReq({
        port: portalPort,
        method: "POST",
        reqPath: "/api/premium",
        headers: { "content-type": "application/json" },
        body: "{bad",
      });
      assert.equal(badJsonRes.status, 400);

      const methodNotAllowed = await httpReq({
        port: portalPort,
        method: "DELETE",
        reqPath: "/api/premium",
      });
      assert.equal(methodNotAllowed.status, 405);

      // Toggle back ON via query param
      const onQuery = await httpReq({
        port: portalPort,
        method: "POST",
        reqPath: "/api/premium?enabled=true",
      });
      assert.equal(onQuery.status, 200);
      assert.equal(JSON.parse(onQuery.body.toString("utf8")).showPremium, true);

      // Toggle preferHighBitrate & sponsorBlock live via /api/premium
      const flagsPost = await httpReq({
        port: portalPort,
        method: "POST",
        reqPath: "/api/premium",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ preferHighBitrate: false, sponsorBlock: false }),
      });
      assert.equal(flagsPost.status, 200);
      const flagsJson = JSON.parse(flagsPost.body.toString("utf8"));
      assert.equal(flagsJson.preferHighBitrate, false);
      assert.equal(flagsJson.sponsorBlock, false);

      // Same-origin SponsorBlock proxy endpoint /__yt_local_sb returns empty when toggled OFF
      const sbOff = await httpsReq({
        port: httpsPort,
        servername: "www.youtube.com",
        ca: caPem,
        reqPath: "/__yt_local_sb?v=dQw4w9WgXcQ",
      });
      assert.equal(sbOff.status, 200);
      assert.deepEqual(JSON.parse(sbOff.body.toString("utf8")), { ok: true, segments: [] });

      // Restore flags ON
      await httpReq({
        port: portalPort,
        method: "POST",
        reqPath: "/api/premium",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ preferHighBitrate: true, sponsorBlock: true }),
      });
    } finally {
      srv.kill();
      if (stderrBuf.includes("SyntaxError") || stderrBuf.includes("ReferenceError")) {
        throw new Error(`Unexpected server stderr:\n${stderrBuf}`);
      }
    }
  });

  await test("Live server.js: PORTAL_ADMIN_TOKEN enforces 403 without token and 200 with x-admin-token", async () => {
    const dnsPort = await getFreePort();
    const dotPort = await getFreePort();
    const httpsPort = await getFreePort();
    const portalPort = await getFreePort();
    const srv = spawn(process.execPath, [path.join(__dirname, "server.js")], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        BIND_IP: "127.0.0.1",
        PUBLIC_IP: "127.0.0.1",
        DNS_PORT: String(dnsPort),
        DOT_PORT: String(dotPort),
        HTTPS_PORT: String(httpsPort),
        PORTAL_PORT: String(portalPort),
        PORTAL_ADMIN_TOKEN: "secret-admin-42",
      },
    });
    try {
      await waitForPortal(portalPort);
      const st = JSON.parse((await httpReq({ port: portalPort, reqPath: "/status" })).body.toString("utf8"));
      assert.equal(st.adminProtected, true);

      const portalPage = (await httpReq({ port: portalPort, reqPath: "/" })).body.toString("utf8");
      assert.ok(portalPage.includes('id="adminTokenInput"'), "Portal must show admin token field when protected");

      const denied = await httpReq({
        port: portalPort,
        method: "POST",
        reqPath: "/api/premium",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(denied.status, 403, "POST /api/premium without token must return 403");

      const allowed = await httpReq({
        port: portalPort,
        method: "POST",
        reqPath: "/api/premium",
        headers: { "content-type": "application/json", "x-admin-token": "secret-admin-42" },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(allowed.status, 200, "POST /api/premium with valid x-admin-token must return 200");
      assert.equal(JSON.parse(allowed.body.toString("utf8")).showPremium, false);
    } finally {
      srv.kill();
    }
  });
}

// =============================================================================
// 5. Web-Extension Static & VM Verification (web-extension/inject_main.js)
// =============================================================================

function createMockDom(hostname = "www.youtube.com") {
  const listeners = new Map();
  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...c) => c.forEach((x) => set.add(x)),
      remove: (...c) => c.forEach((x) => set.delete(x)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return !!force;
      },
      contains: (c) => set.has(c),
      get value() { return [...set].join(" "); },
    };
  };

  function makeEl(tagName, namespaceURI = null) {
    const attrs = new Map();
    const children = [];
    const el = {
      nodeType: 1,
      namespaceURI,
      tagName: tagName.toUpperCase(),
      className: "",
      classList: makeClassList(),
      children,
      textContent: "",
      parentNode: null,
      style: {},
      get firstChild() {
        return children[0] || null;
      },
      get innerHTML() {
        return "";
      },
      set innerHTML(_v) {
        throw new TypeError(
          "Failed to set the 'innerHTML' property on 'Element': This document requires 'TrustedHTML' assignment."
        );
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === "class") {
          el.className = String(v);
          el.classList = makeClassList(String(v).split(/\s+/).filter(Boolean));
        }
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(child) {
        child.parentNode = el;
        children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentNode = el;
        const idx = children.indexOf(ref);
        if (idx >= 0) children.splice(idx, 0, child);
        else children.push(child);
        return child;
      },
      remove() {
        if (el.parentNode) {
          const idx = el.parentNode.children.indexOf(el);
          if (idx >= 0) el.parentNode.children.splice(idx, 1);
          el.parentNode = null;
        }
      },
      matches(sel) {
        const matchSimple = (node, s) => {
          if (s.startsWith(".")) return node.classList.contains(s.slice(1)) || node.className.split(/\s+/).includes(s.slice(1));
          if (s.startsWith("#")) return node.getAttribute("id") === s.slice(1);
          if (s.startsWith("[")) {
            const m = s.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
            if (!m) return false;
            return m[2] !== undefined ? node.getAttribute(m[1]) === m[2] : node.hasAttribute(m[1]);
          }
          if (s.includes("#")) {
            const [t, id] = s.split("#");
            return (!t || node.tagName === t.toUpperCase()) && node.getAttribute("id") === id;
          }
          if (s.includes(".")) {
            const [t, cls] = s.split(".");
            return (!t || node.tagName === t.toUpperCase()) && (node.classList.contains(cls) || node.className.split(/\s+/).includes(cls));
          }
          return node.tagName === s.toUpperCase();
        };
        return sel.split(",").some((part) => {
          const tokens = part.trim().split(/\s+/).filter(Boolean);
          if (tokens.length === 0) return false;
          if (!matchSimple(el, tokens[tokens.length - 1])) return false;
          let cur = el.parentNode;
          for (let i = tokens.length - 2; i >= 0; i--) {
            let found = false;
            while (cur) {
              if (matchSimple(cur, tokens[i])) {
                found = true;
                cur = cur.parentNode;
                break;
              }
              cur = cur.parentNode;
            }
            if (!found) return false;
          }
          return true;
        });
      },
      querySelectorAll(sel) {
        const out = [];
        function visit(node) {
          for (const c of node.children) {
            if (c.matches(sel)) out.push(c);
            visit(c);
          }
        }
        visit(el);
        return out;
      },
      querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (cur.matches(sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      addEventListener() {},
      prepend(child) {
        child.parentNode = el;
        children.unshift(child);
      },
    };
    return el;
  }

  const documentElement = makeEl("html");
  const body = makeEl("body");
  documentElement.appendChild(body);

  const document = {
    readyState: "complete",
    documentElement,
    body,
    createElement: (tag) => makeEl(tag, null),
    createElementNS: (ns, tag) => makeEl(tag, ns),
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    querySelector: (sel) => documentElement.querySelector(sel),
    addEventListener() {},
  };

  class CustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const windowObj = {
    location: { hostname },
    document,
    CustomEvent,
    Headers,
    Response,
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => fn(),
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      const fns = listeners.get(ev.type) || [];
      for (const fn of fns) fn(ev);
      return true;
    },
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); t.unref(); return t; },
    setTimeout,
    clearInterval,
    clearTimeout,
    fetch: async (_url) =>
      new Response(
        JSON.stringify({
          actions: [
            {
              openPopupAction: {
                popup: {
                  multiPageMenuRenderer: {
                    header: { activeAccountHeaderRenderer: { accountName: { simpleText: "User" } } },
                    sections: [
                      {
                        multiPageMenuSectionRenderer: {
                          items: [
                            { compactLinkRenderer: { title: { simpleText: "Get YouTube Premium" }, navigationEndpoint: { browseEndpoint: { browseId: "SPunlimited" } } } },
                            { compactLinkRenderer: { title: { simpleText: "Purchases and memberships" }, navigationEndpoint: { commandMetadata: { webCommandMetadata: { url: "/paid_memberships" } } } } },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json; charset=UTF-8",
            "content-length": "99999",
            "content-encoding": "gzip",
          },
        }
      ),
  };

  class MockXHR {
    constructor() {
      this._listeners = [];
      this.readyState = 0;
      this.status = 0;
      this.responseType = "";
      this.responseText = "";
      this.response = "";
    }
    addEventListener(type, fn) {
      if (type === "readystatechange") this._listeners.push(fn);
    }
    open(method, url) {
      this._method = method;
      this._url = url;
    }
    send() {
      this.readyState = 4;
      this.status = 200;
      this.responseText = JSON.stringify({
        topbar: { desktopTopbarRenderer: { logo: { topbarLogoRenderer: { iconImage: { iconType: "YOUTUBE_LOGO" } } } } },
        contents: [{ mealbarPromoRenderer: { id: "u1" } }, { videoRenderer: { videoId: "v1" } }],
      });
      this.response = this.responseText;
      for (const fn of this._listeners) fn.call(this);
    }
  }
  windowObj.XMLHttpRequest = MockXHR;
  windowObj.window = windowObj;

  return { windowObj, document, makeEl, CustomEvent, MockXHR };
}

async function runWebExtVmTests() {
  const injectCode = fs.readFileSync(path.join(__dirname, "web-extension", "inject_main.js"), "utf8");

  await test("web-extension/inject_main.js VM (www.youtube.com): ytcfg, ytInitialData, fetch, XHR, DOM branding/idempotency/revert, v1.1.0 adblock", async () => {
    const { windowObj, document, makeEl, CustomEvent, MockXHR } = createMockDom("www.youtube.com");

    // Mount desktop masthead renderer + #country-code + player right controls before running inject_main
    const renderer = makeEl("ytd-topbar-logo-renderer");
    const anchor = makeEl("a");
    anchor.setAttribute("id", "logo");
    anchor.setAttribute("title", "YouTube Home");
    const country = makeEl("span");
    country.setAttribute("id", "country-code");
    anchor.appendChild(country);
    renderer.appendChild(anchor);
    document.body.appendChild(renderer);
    const rightControls = makeEl("div");
    rightControls.setAttribute("class", "ytp-right-controls");
    document.body.appendChild(rightControls);

    const ctx = vm.createContext(windowObj);
    vm.runInContext(injectCode, ctx, { filename: "web-extension/inject_main.js" });

    assert.ok(windowObj.__ytpLocalExt, "__ytpLocalExt must be exposed");

    // 1. ytcfg trap
    windowObj.ytcfg = {
      data_: {
        IS_SUBSCRIBER: false,
        EXPERIMENT_FLAGS: {
          ab_det_fet_wr: true,
          web_enable_adblock_enforcement_message: true,
          show_premium_upsell: true,
        },
      },
      set(obj) {
        Object.assign(this.data_, obj);
      },
    };
    assert.equal(windowObj.ytcfg.data_.IS_SUBSCRIBER, true);
    assert.equal(windowObj.ytcfg.data_.IS_PREMIUM, true);
    assert.equal(windowObj.ytcfg.data_.EXPERIMENT_FLAGS.ab_det_fet_wr, false);
    assert.equal(windowObj.ytcfg.data_.EXPERIMENT_FLAGS.web_enable_adblock_enforcement_message, false);
    assert.equal(windowObj.ytcfg.data_.EXPERIMENT_FLAGS.show_premium_upsell, false);

    // 2. ytInitialPlayerResponse trap (v1.1.0 adblock + anti-adblock + Premium background/miniplayer)
    windowObj.ytInitialPlayerResponse = {
      adPlacements: [{ ad: 1 }],
      adSlots: [{ ad: 2 }],
      playerAds: [{ ad: 3 }],
      auxiliaryUi: { messageRenderers: { enforcementMessageViewModel: { msg: "turn off adblock" } } },
      playabilityStatus: {
        background: { backgroundPlayerRenderer: { backgroundable: false } },
        miniplayer: { miniplayerRenderer: { playbackMode: "PLAYBACK_MODE_PAUSED_ONLY" } },
      },
    };
    assert.equal(windowObj.ytInitialPlayerResponse.adPlacements, undefined);
    assert.equal(windowObj.ytInitialPlayerResponse.adSlots, undefined);
    assert.equal(windowObj.ytInitialPlayerResponse.playerAds, undefined);
    assert.equal(windowObj.ytInitialPlayerResponse.auxiliaryUi.messageRenderers.enforcementMessageViewModel, undefined);
    assert.equal(windowObj.ytInitialPlayerResponse.playabilityStatus.background.backgroundPlayerRenderer.backgroundable, true);
    assert.equal(windowObj.ytInitialPlayerResponse.playabilityStatus.miniplayer.miniplayerRenderer.playbackMode, "PLAYBACK_MODE_ALLOW");

    // 3. ytInitialData trap
    windowObj.ytInitialData = {
      topbar: {
        desktopTopbarRenderer: {
          logo: {
            topbarLogoRenderer: {
              iconImage: { iconType: "YOUTUBE_LOGO" },
              tooltipText: { runs: [{ text: "YouTube Home" }] },
            },
          },
        },
      },
      onResponseReceivedActions: [
        { openPopupAction: { popup: { enforcementMessageViewModel: { blocked: true } } } },
        { openPopupAction: { popup: { upsellDialogRenderer: { title: "Try Premium" } } } },
        { openPopupAction: { popup: { okDialog: { keep: true } } } },
      ],
    };
    assert.equal(windowObj.ytInitialData.topbar.desktopTopbarRenderer.logo.topbarLogoRenderer.iconImage.iconType, "YOUTUBE_PREMIUM_LOGO");
    assert.equal(windowObj.ytInitialData.topbar.desktopTopbarRenderer.logo.topbarLogoRenderer.tooltipText.runs[0].text, "YouTube Premium");
    assert.equal(windowObj.ytInitialData.onResponseReceivedActions.length, 1);
    assert.equal(windowObj.ytInitialData.onResponseReceivedActions[0].openPopupAction.popup.okDialog.keep, true);

    // 4. fetch() hook on /youtubei/v1/account/account_menu
    const fRes = await windowObj.fetch("https://www.youtube.com/youtubei/v1/account/account_menu");
    assert.equal(fRes.headers.get("content-length"), null, "content-length must be cleared on patched fetch Response");
    assert.equal(fRes.headers.get("content-encoding"), null, "content-encoding must be cleared on patched fetch Response");
    const fJson = await fRes.json();
    const mpm = fJson.actions[0].openPopupAction.popup.multiPageMenuRenderer;
    assert.equal(mpm.header.activeAccountHeaderRenderer.isPremium, true);
    assert.equal(mpm.sections[0].multiPageMenuSectionRenderer.items.length, 1);
    assert.equal(mpm.sections[0].multiPageMenuSectionRenderer.items[0].compactLinkRenderer.title.simpleText, "Purchases and memberships");

    // 5. XMLHttpRequest hook on /youtubei/v1/browse
    const xhr = new MockXHR();
    xhr.open("POST", "https://www.youtube.com/youtubei/v1/browse");
    xhr.send();
    const xhrJson = JSON.parse(xhr.responseText);
    assert.equal(xhrJson.topbar.desktopTopbarRenderer.logo.topbarLogoRenderer.iconImage.iconType, "YOUTUBE_PREMIUM_LOGO");
    assert.equal(xhrJson.contents.length, 1);
    assert.equal(xhrJson.contents[0].videoRenderer.videoId, "v1");

    // 6. DOM branding mount (under strict Trusted Types — innerHTML throws!), #country-code preservation, PiP button, idempotency, and revert on toggle OFF
    assert.equal(renderer.getAttribute("data-ytp-premium-branded"), "1");
    assert.equal(anchor.getAttribute("title"), "YouTube Premium");
    const mountedLogos = anchor.querySelectorAll(".ytp-ext-premium-logo");
    assert.equal(mountedLogos.length, 1);
    assert.equal(mountedLogos[0].querySelectorAll("svg").length, 1, "Premium play SVG must be mounted via createElementNS");
    assert.equal(mountedLogos[0].querySelector(".ytp-ext-premium-wordmark")?.textContent, "Premium");
    assert.equal(anchor.children[anchor.children.length - 1], country, "#country-code must remain after logo");
    const pipBtns = rightControls.querySelectorAll(".ytp-ext-pip-btn");
    assert.equal(pipBtns.length, 1, "PiP button must mount cleanly under strict Trusted Types");
    assert.equal(pipBtns[0].querySelectorAll("svg").length, 1);

    // Idempotency
    windowObj.__ytpLocalExt.syncPremiumBranding();
    assert.equal(anchor.querySelectorAll(".ytp-ext-premium-logo").length, 1);

    // Toggle OFF via ytp-local-config event -> full clean revert
    windowObj.dispatchEvent(new CustomEvent("ytp-local-config", { detail: { premiumBranding: false } }));
    assert.equal(anchor.querySelectorAll(".ytp-ext-premium-logo").length, 0);
    assert.equal(renderer.getAttribute("data-ytp-premium-branded"), null);
    assert.equal(anchor.getAttribute("title"), "YouTube Home");
    assert.equal(document.documentElement.classList.contains("ytp-ext-premium"), false);
  });

  await test("web-extension/inject_main.js VM (music.youtube.com): MUSIC_PREMIUM_LOGO, Music DOM branding, Vietnamese upsell removal", () => {
    const { windowObj, document, makeEl } = createMockDom("music.youtube.com");
    const musicLogo = makeEl("ytmusic-logo");
    document.body.appendChild(musicLogo);

    const ctx = vm.createContext(windowObj);
    vm.runInContext(injectCode, ctx, { filename: "web-extension/inject_main.js" });

    assert.equal(musicLogo.getAttribute("data-ytp-premium-branded"), "1");
    assert.equal(musicLogo.getAttribute("title"), "YouTube Music Premium");
    assert.equal(musicLogo.querySelectorAll(".ytp-ext-premium-logo--music").length, 1);

    const data = {
      topbar: { fusionTopbarLogoRenderer: { iconImage: { iconType: "MUSIC_LOGO" } } },
      items: [
        { compactLinkRenderer: { title: { simpleText: "Dùng thử miễn phí" } } },
        { compactLinkRenderer: { title: { simpleText: "Đăng ký YouTube Premium" } } },
        { compactLinkRenderer: { title: { simpleText: "Thư viện" } } },
      ],
    };
    windowObj.__ytpLocalExt.patchPremiumObject(data, "https://music.youtube.com/youtubei/v1/browse");
    assert.equal(data.topbar.fusionTopbarLogoRenderer.iconImage.iconType, "MUSIC_PREMIUM_LOGO");
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].compactLinkRenderer.title.simpleText, "Thư viện");
  });

  await test("yt_premium.js HTML injected script executes cleanly under strict Trusted Types (zero innerHTML)", () => {
    const sampleHtml = `<!doctype html><html><head></head><body><ytd-topbar-logo-renderer><a id="logo"></a></ytd-topbar-logo-renderer></body></html>`;
    const patched = patchHtml(sampleHtml, "www.youtube.com", { showPremium: true });
    const m = patched.html.match(new RegExp(`<script id="${HTML_SCRIPT_ID}"[^>]*>([\\s\\S]*?)<\\/script>`));
    assert.ok(m && m[1]);
    assert.ok(!m[1].includes("innerHTML"), "Injected HTML script must never reference innerHTML (Trusted Types)");

    const { windowObj, document, makeEl } = createMockDom("www.youtube.com");
    const renderer = makeEl("ytd-topbar-logo-renderer");
    const anchor = makeEl("a");
    anchor.setAttribute("id", "logo");
    renderer.appendChild(anchor);
    document.body.appendChild(renderer);

    const ctx = vm.createContext(windowObj);
    vm.runInContext(m[1], ctx, { filename: "yt_premium_injected.js" });
    assert.equal(anchor.getAttribute("data-yt-local-premium-host"), "1");
    const brand = anchor.querySelector(".yt-local-premium-brand");
    assert.ok(brand, "DNS HTML injected Premium logo must mount under strict Trusted Types");
    assert.equal(brand.querySelectorAll("svg").length, 1);
    assert.equal(brand.querySelector(".yt-local-premium-wordmark")?.textContent, "Premium");
  });

  await test("web-extension/inject_main.js VM v1.3.0: Auto Max Quality & SponsorBlock skip + Trusted-Types-safe Undo toast", () => {
    const { windowObj, document, makeEl, CustomEvent } = createMockDom("www.youtube.com");
    windowObj.location.href = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    windowObj.URL = URL;

    let selectedQuality = null;
    const moviePlayer = makeEl("div");
    moviePlayer.setAttribute("id", "movie_player");
    moviePlayer.getVideoData = () => ({ video_id: "dQw4w9WgXcQ" });
    moviePlayer.getAvailableQualityLevels = () => ["hd2160", "hd1440", "hd1080", "hd720", "auto"];
    moviePlayer.setPlaybackQualityRange = (q) => { selectedQuality = q; };
    moviePlayer.setPlaybackQuality = (q) => { selectedQuality = q; };
    document.body.appendChild(moviePlayer);

    const video = makeEl("video");
    video.setAttribute("class", "html5-main-video");
    video.paused = false;
    video.currentTime = 15;
    document.body.appendChild(video);

    let requestedSbVid = null;
    windowObj.addEventListener("ytp-local-sb-req", (ev) => {
      requestedSbVid = ev.detail.videoId;
    });

    const ctx = vm.createContext(windowObj);
    vm.runInContext(injectCode, ctx, { filename: "web-extension/inject_main.js" });

    // Auto Max Quality picks hd2160
    assert.equal(windowObj.__ytpLocalExt.applyAutoMaxQuality(), true);
    assert.equal(selectedQuality, "hd2160", "Auto Max Quality must pick highest quality hd2160");

    // SponsorBlock requests segments, receives [10, 30, "sponsor"], skips video to 30 & mounts Trusted-Types-safe toast
    windowObj.__ytpLocalExt.tickSponsorBlock();
    assert.equal(requestedSbVid, "dQw4w9WgXcQ");
    windowObj.dispatchEvent(new CustomEvent("ytp-local-sb-res", {
      detail: { videoId: "dQw4w9WgXcQ", segments: [[10, 30, "sponsor"]] },
    }));
    windowObj.__ytpLocalExt.tickSponsorBlock();
    assert.equal(video.currentTime, 30, "SponsorBlock must jump past sponsor segment [10, 30]");
    const toast = document.querySelector(".ytp-ext-sb-toast");
    assert.ok(toast, "SponsorBlock Undo toast must mount cleanly under strict Trusted Types");
    assert.ok(toast.querySelector(".ytp-ext-sb-undo"), "Undo button must exist");
  });
}

async function main() {
  await runProtobufTests();
  await runJsonTests();
  await runHtmlTests();
  await runServerAndPortalTests();
  await runWebExtVmTests();
  console.log(`\nALL ${passed} PREMIUM VERIFICATION TESTS PASSED.`);
}

main().catch((err) => {
  console.error("PREMIUM TEST SUITE FAILED:", err);
  process.exit(1);
});
