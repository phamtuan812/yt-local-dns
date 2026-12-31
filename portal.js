"use strict";

function buildPortalHtml(cfg, stats) {
  const ip = cfg.advertiseIp || (cfg.publicIp && cfg.publicIp.trim()) || cfg.bindIp;
  const isPublic = Boolean(cfg.publicIp && cfg.publicIp.trim());
  const portalUrl = `http://${ip}:${cfg.portalPort}`;
  const showPremium =
    stats.showPremium !== undefined
      ? Boolean(stats.showPremium)
      : stats.premiumBranding !== undefined
        ? Boolean(stats.premiumBranding)
        : cfg.scriptArgs?.showPremium !== undefined
          ? Boolean(cfg.scriptArgs.showPremium)
          : true;
  const premiumLogoIconType = Number(stats.premiumLogoIconType ?? cfg.scriptArgs?.premiumLogoIconType ?? 537);
  const preferHighBitrate =
    stats.preferHighBitrate !== undefined
      ? Boolean(stats.preferHighBitrate)
      : cfg.scriptArgs?.preferHighBitrate !== undefined
        ? Boolean(cfg.scriptArgs.preferHighBitrate)
        : true;
  const sponsorBlock =
    stats.sponsorBlock !== undefined
      ? Boolean(stats.sponsorBlock)
      : cfg.scriptArgs?.sponsorBlock !== undefined
        ? Boolean(cfg.scriptArgs.sponsorBlock)
        : true;
  const adminProtected = Boolean(stats.adminProtected ?? (cfg.portalAdminToken && String(cfg.portalAdminToken).trim()));
  const managedDomains = [
    ...cfg.hijackDomains,
    ...(cfg.hijackSuffixes || []).map((s) => `*.${s}`),
  ];

  const domainChips = managedDomains
    .map((d) => `<span class="domain-chip">${d}</span>`)
    .join("");

  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>YT-Local-DNS · Control Console</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
  :root {
    --bg-void: #07080a;
    --bg-surface: #101114;
    --bg-elevated: #17181d;
    --border-subtle: rgba(255, 255, 255, 0.06);
    --border-strong: rgba(255, 255, 255, 0.12);
    --text-primary: #f7f8f8;
    --text-secondary: #a6aab2;
    --text-muted: #686c75;
    --accent-red: #ff5c5c;
    --accent-red-soft: rgba(255, 92, 92, 0.14);
    --accent-green: #5fc992;
    --accent-green-soft: rgba(95, 201, 146, 0.14);
    --accent-amber: #f5b951;
    --accent-amber-soft: rgba(245, 185, 81, 0.14);
    --accent-blue: #55b3ff;
    --font-sans: "Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
    --font-mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    --ease: cubic-bezier(0.22, 1, 0.36, 1);
  }

  * { box-sizing: border-box; margin: 0; padding: 0; }

  html {
    background: var(--bg-void);
    color: var(--text-primary);
    font-family: var(--font-sans);
    font-feature-settings: "calt", "kern", "liga", "ss03";
    -webkit-font-smoothing: antialiased;
  }

  body {
    min-height: 100dvh;
    background:
      radial-gradient(620px 300px at 50% -80px, rgba(255, 92, 92, 0.14), rgba(255, 92, 92, 0) 70%),
      var(--bg-void);
    padding: 24px 16px 48px;
    letter-spacing: 0.15px;
    line-height: 1.5;
  }

  .wrap {
    max-width: 780px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  /* Topbar */
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .brand-mark {
    width: 40px;
    height: 40px;
    border-radius: 11px;
    background: linear-gradient(180deg, #ff5e5e 0%, #d82929 100%);
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.38),
      inset 0 -1px 0 rgba(0, 0, 0, 0.25),
      0 10px 24px rgba(255, 92, 92, 0.28);
    flex-shrink: 0;
  }

  .brand-mark svg {
    width: 19px;
    height: 19px;
    fill: #fff;
    transform: translateX(1px);
  }

  .brand h1 {
    font-size: 19px;
    font-weight: 600;
    letter-spacing: -0.2px;
    line-height: 1.2;
  }

  .brand p {
    font-size: 12.5px;
    color: var(--text-secondary);
  }

  .live-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 12px;
    border-radius: 999px;
    background: var(--accent-green-soft);
    border: 1px solid rgba(95, 201, 146, 0.24);
    color: var(--accent-green);
    font-family: var(--font-mono);
    font-size: 11.5px;
    font-weight: 500;
  }

  .live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    box-shadow: 0 0 10px currentColor;
  }

  /* Endpoint Strip */
  .endpoint-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    background: var(--bg-surface);
    border: 1px solid var(--border-subtle);
    border-radius: 12px;
    padding: 10px 14px;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
  }

  .ep-list {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .ep-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: var(--font-mono);
    font-size: 12px;
    color: var(--text-primary);
    background: var(--bg-elevated);
    border: 1px solid var(--border-subtle);
    padding: 4px 9px;
    border-radius: 7px;
  }

  .ep-chip span {
    color: var(--text-muted);
    font-size: 10.5px;
  }

  .copy-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border-strong);
    color: var(--text-primary);
    font-family: var(--font-sans);
    font-size: 12px;
    font-weight: 500;
    padding: 6px 12px;
    border-radius: 8px;
    cursor: pointer;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.07);
    transition: opacity 150ms ease;
  }

  .copy-btn:hover { opacity: 0.72; }
  .copy-btn svg { width: 13px; height: 13px; stroke: currentColor; fill: none; stroke-width: 2; }

  /* Card Base */
  .card {
    background: linear-gradient(180deg, #131418 0%, #0f1013 100%);
    border: 1px solid var(--border-subtle);
    border-radius: 16px;
    padding: 20px;
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.05),
      0 12px 32px rgba(0, 0, 0, 0.35);
  }

  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 14px;
  }

  .card-title {
    font-size: 14.5px;
    font-weight: 600;
    color: var(--text-primary);
  }

  .card-badge {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--text-secondary);
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border-subtle);
    padding: 3px 8px;
    border-radius: 999px;
  }

  /* Primary Raycast Pill CTA */
  .cta-primary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    width: 100%;
    text-decoration: none;
    background: rgba(255, 255, 255, 0.92);
    color: #141518;
    padding: 14px 18px;
    border-radius: 14px;
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 1),
      0 8px 24px rgba(0, 0, 0, 0.4);
    transition: opacity 160ms ease, transform 160ms var(--ease);
    margin-bottom: 10px;
  }

  .cta-primary:hover {
    opacity: 0.92;
    transform: translateY(-1px);
  }

  .cta-main-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .cta-main-title {
    font-size: 14.5px;
    font-weight: 600;
    letter-spacing: 0.1px;
  }

  .cta-main-sub {
    font-size: 12px;
    color: #464952;
    font-weight: 500;
  }

  .cta-tag {
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 600;
    background: #141518;
    color: #fff;
    padding: 5px 10px;
    border-radius: 999px;
    white-space: nowrap;
  }

  /* Secondary Action Grid */
  .btn-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 10px;
  }

  @media (max-width: 640px) {
    .btn-grid { grid-template-columns: 1fr; }
  }

  .cta-sec {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    text-decoration: none;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--border-strong);
    color: var(--text-primary);
    padding: 12px 14px;
    border-radius: 11px;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
    transition: opacity 150ms ease, border-color 150ms ease;
  }

  .cta-sec:hover {
    opacity: 0.78;
    border-color: rgba(255, 255, 255, 0.22);
  }

  .cta-sec-title {
    font-size: 13px;
    font-weight: 600;
    display: block;
  }

  .cta-sec-sub {
    font-size: 11px;
    color: var(--text-muted);
    display: block;
    margin-top: 1px;
  }

  .cta-sec svg {
    width: 15px;
    height: 15px;
    stroke: var(--text-secondary);
    fill: none;
    stroke-width: 2;
    flex-shrink: 0;
  }

  /* Live Stats Grid */
  .stats-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 10px;
  }

  @media (max-width: 640px) {
    .stats-grid { grid-template-columns: repeat(2, 1fr); }
  }

  .stat-tile {
    background: var(--bg-void);
    border: 1px solid var(--border-subtle);
    border-radius: 12px;
    padding: 13px 14px;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.03);
  }

  .stat-label {
    font-size: 11.5px;
    color: var(--text-muted);
    font-weight: 500;
  }

  .stat-num {
    font-size: 24px;
    font-weight: 600;
    letter-spacing: -0.5px;
    font-variant-numeric: tabular-nums;
    margin-top: 4px;
    color: var(--text-primary);
  }

  .stat-tile.accent .stat-num { color: var(--accent-red); }
  .stat-tile.ok .stat-num { color: var(--accent-green); }
  .stat-tile.premium .stat-num { color: var(--accent-amber); }

  /* Premium Branding Toggle Row */
  .toggle-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 13px 14px;
    margin-bottom: 14px;
    border-radius: 12px;
    background: var(--bg-void);
    border: 1px solid var(--border-subtle);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.03);
  }

  .toggle-meta {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }

  .toggle-title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .toggle-title {
    font-size: 13.5px;
    font-weight: 600;
    color: var(--text-primary);
  }

  .toggle-sub {
    font-size: 11.5px;
    color: var(--text-muted);
  }

  .premium-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 999px;
    font-family: var(--font-mono);
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.2px;
  }

  .premium-badge.on {
    background: var(--accent-amber-soft);
    border: 1px solid rgba(245, 185, 81, 0.28);
    color: var(--accent-amber);
  }

  .premium-badge.off {
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border-subtle);
    color: var(--text-muted);
  }

  .switch {
    position: relative;
    display: inline-block;
    width: 44px;
    height: 24px;
    flex-shrink: 0;
  }

  .switch input {
    opacity: 0;
    width: 0;
    height: 0;
  }

  .slider {
    position: absolute;
    inset: 0;
    cursor: pointer;
    background: rgba(255, 255, 255, 0.1);
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    transition: background 180ms var(--ease), border-color 180ms var(--ease);
  }

  .slider::before {
    content: "";
    position: absolute;
    height: 18px;
    width: 18px;
    left: 2px;
    top: 2px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
    transition: transform 180ms var(--ease);
  }

  .switch input:checked + .slider {
    background: linear-gradient(180deg, #ff5e5e 0%, #d82929 100%);
    border-color: rgba(255, 92, 92, 0.55);
  }

  .switch input:checked + .slider::before {
    transform: translateX(20px);
  }

  .switch input:disabled + .slider {
    opacity: 0.55;
    cursor: wait;
  }

  .stat-foot {
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--text-muted);
    margin-top: 2px;
  }

  /* Managed Domains Strip */
  .domain-wrap {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 14px;
    padding-top: 14px;
    border-top: 1px solid var(--border-subtle);
  }

  .domain-chip {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--text-secondary);
    background: rgba(255, 255, 255, 0.035);
    border: 1px solid var(--border-subtle);
    padding: 3px 8px;
    border-radius: 6px;
  }

  /* Stepper */
  .steps {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .step {
    display: flex;
    align-items: flex-start;
    gap: 12px;
  }

  .step-num {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    color: var(--text-primary);
    font-family: var(--font-mono);
    font-size: 11.5px;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-top: 1px;
  }

  .step-body {
    font-size: 13px;
    color: var(--text-secondary);
  }

  .step-body b {
    color: var(--text-primary);
    font-weight: 600;
  }

  .step-body code {
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--accent-blue);
    background: rgba(85, 179, 255, 0.1);
    padding: 1px 6px;
    border-radius: 5px;
  }
</style>
</head>
<body>
  <main class="wrap">
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M8 5.14v14l11-7-11-7z"/></svg>
        </div>
        <div>
          <h1>YT-Local-DNS</h1>
          <p>Split-DNS &amp; Protobuf Patch Console · Isolated Lab</p>
        </div>
      </div>
      <div class="live-pill">
        <span class="live-dot"></span>
        <span id="liveState">${isPublic ? "ONLINE · PUBLIC + LAN" : "ONLINE · SPLIT-DNS"}</span>
      </div>
    </header>

    <section class="endpoint-bar" aria-label="Địa chỉ dịch vụ">
      <div class="ep-list">
        <div class="ep-chip"><span>IP</span>${ip}</div>
        <div class="ep-chip"><span>DNS</span>${cfg.dnsPort}</div>
        <div class="ep-chip"><span>DoT</span>${cfg.dotPort}</div>
        <div class="ep-chip"><span>DoH / MITM</span>${cfg.httpsPort}</div>
      </div>
      <button type="button" class="copy-btn" id="copyIpBtn" data-ip="${ip}">
        <svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
        <span id="copyLabel">Copy IP</span>
      </button>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">Cài Profile cho iPhone / iPad</h2>
        <span class="card-badge">Mở bằng Safari</span>
      </div>

      <a class="cta-primary" href="/profiles/yt-local-dns-doh.mobileconfig">
        <div class="cta-main-copy">
          <span class="cta-main-title">Tải Profile Split-DoH + Root CA (${cfg.allowCellular !== false ? "Wi-Fi + 4G/5G" : "Wi-Fi Only"})</span>
          <span class="cta-main-sub">Chỉ route YouTube qua ${ip}:443 · Web &amp; app khác đi thẳng không bị chặn mạng</span>
        </div>
        <span class="cta-tag">Khuyên dùng</span>
      </a>

      <div class="btn-grid">
        <a class="cta-sec" href="/profiles/yt-local-dns-dot.mobileconfig">
          <div>
            <span class="cta-sec-title">Split-DoT + CA</span>
            <span class="cta-sec-sub">DNS-over-TLS :${cfg.dotPort}</span>
          </div>
          <svg viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
        </a>

        <a class="cta-sec" href="/profiles/yt-local-dns-doh-wifi-only.mobileconfig">
          <div>
            <span class="cta-sec-title">Split-DoH (Wi-Fi Only)</span>
            <span class="cta-sec-sub">Tự tắt khi sang 4G/5G</span>
          </div>
          <svg viewBox="0 0 24 24"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>
        </a>

        <a class="cta-sec" href="/certs/ca.crt">
          <div>
            <span class="cta-sec-title">Root CA (.crt)</span>
            <span class="cta-sec-sub">Windows / macOS · <span style="opacity:.75">CA-only</span></span>
          </div>
          <svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
        </a>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">Live Telemetry &amp; Premium UI</h2>
        <span class="card-badge" id="syncTag">Auto-sync 2s</span>
      </div>

      <div class="toggle-row">
        <div class="toggle-meta">
          <div class="toggle-title-wrap">
            <span class="toggle-title">Hiển thị logo &amp; giao diện YouTube Premium</span>
            <span class="premium-badge ${showPremium ? "on" : "off"}" id="premiumBadge">${showPremium ? "PREMIUM · ON" : "PREMIUM · OFF"}</span>
          </div>
          <span class="toggle-sub">Bật/tắt tức thì cho Protobuf (iOS), JSON API &amp; HTML (www / m / music.youtube.com) — không cần khởi động lại</span>
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px;">
            <span style="font-size:11px;color:var(--text-muted);font-family:var(--font-mono);">iOS iconType:</span>
            <button type="button" class="copy-btn icon-preset" data-icon="537" style="padding:3px 8px;font-size:11px;">537 · Premium (Chuẩn)</button>
            <button type="button" class="copy-btn icon-preset" data-icon="688" style="padding:3px 8px;font-size:11px;">688 · [P] nhỏ</button>
            <button type="button" class="copy-btn icon-preset" data-icon="741" style="padding:3px 8px;font-size:11px;">741 · [P] lớn</button>
            <button type="button" class="copy-btn icon-preset" data-icon="1150" style="padding:3px 8px;font-size:11px;">1150 · Cairo</button>
            <input type="number" id="iconTypeInput" value="${premiumLogoIconType}" min="1" max="9999" style="width:68px;padding:3px 6px;border-radius:6px;border:1px solid var(--border-strong);background:var(--bg-void);color:var(--text-primary);font-family:var(--font-mono);font-size:11.5px;">
            <button type="button" class="copy-btn" id="applyIconBtn" style="padding:3px 9px;font-size:11px;">Đổi ngay</button>
            <span id="iconTypeStatus" style="font-size:11px;color:var(--accent-green);font-family:var(--font-mono);">active=${premiumLogoIconType}</span>
          </div>
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-top:10px;padding-top:8px;border-top:1px solid var(--border-subtle);">
            <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--text-secondary);cursor:pointer;">
              <input type="checkbox" id="highBitrateToggle"${preferHighBitrate ? " checked" : ""}>
              <span>Ưu tiên Bitrate / Codec cao (AV1/VP9 + Audio 128k+)</span>
            </label>
            <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--text-secondary);cursor:pointer;">
              <input type="checkbox" id="sponsorBlockToggle"${sponsorBlock ? " checked" : ""}>
              <span>SponsorBlock tự tua tài trợ (Web/Safari)</span>
            </label>
          </div>
          ${adminProtected ? `<div style="display:flex;align-items:center;gap:8px;margin-top:8px;"><span style="font-size:11px;color:var(--accent-amber);font-family:var(--font-mono);">Admin Token:</span><input type="password" id="adminTokenInput" placeholder="Nhập portalAdminToken để đổi cấu hình" style="flex:1;max-width:260px;padding:4px 8px;border-radius:6px;border:1px solid var(--border-strong);background:var(--bg-void);color:var(--text-primary);font-family:var(--font-mono);font-size:11.5px;"></div>` : ""}
        </div>
        <label class="switch" aria-label="Hiển thị logo và giao diện YouTube Premium">
          <input type="checkbox" id="premiumToggle"${showPremium ? " checked" : ""}>
          <span class="slider"></span>
        </label>
      </div>

      <div class="stats-grid">
        <div class="stat-tile premium">
          <div class="stat-label">Premium Patched</div>
          <div class="stat-num" id="stPremium">${stats.premiumPatched ?? 0}</div>
          <div class="stat-foot">PB + JSON + HTML</div>
        </div>
        <div class="stat-tile accent">
          <div class="stat-label">Protobuf Patched</div>
          <div class="stat-num" id="stPb">${stats.pbPatched}</div>
          <div class="stat-foot">iOS YouTube API</div>
        </div>
        <div class="stat-tile">
          <div class="stat-label">HTML Patched</div>
          <div class="stat-num" id="stHtml">${stats.htmlPatched ?? 0}</div>
          <div class="stat-foot">www / m / music</div>
        </div>
        <div class="stat-tile">
          <div class="stat-label">UMP Onesie Patched</div>
          <div class="stat-num" id="stUmp">${stats.umpPatched ?? 0}</div>
          <div class="stat-foot">Fallback: <span id="stOnesie">${stats.onesieRejected}</span></div>
        </div>
        <div class="stat-tile">
          <div class="stat-label">Ad URLs Blocked</div>
          <div class="stat-num" id="stAd">${stats.adUrlsBlocked}</div>
          <div class="stat-foot">pagead / ptracking</div>
        </div>
        <div class="stat-tile">
          <div class="stat-label">DNS Hijacked</div>
          <div class="stat-num" id="stHijack">${stats.dnsHijacked}</div>
          <div class="stat-foot">Total DNS: <span id="stDns">${stats.dnsQueries}</span></div>
        </div>
        <div class="stat-tile">
          <div class="stat-label">DoH Queries</div>
          <div class="stat-num" id="stDoh">${stats.dohQueries}</div>
          <div class="stat-foot">HTTP/2 /dns-query</div>
        </div>
        <div class="stat-tile ${(stats.upstreamErrors || 0) > 0 ? "accent" : "ok"}" id="errTile">
          <div class="stat-label">Upstream Errors</div>
          <div class="stat-num" id="stErr">${stats.upstreamErrors}</div>
          <div class="stat-foot">JSON patched: <span id="stJson">${stats.jsonPatched}</span></div>
        </div>
      </div>

      <div class="domain-wrap" aria-label="Managed Split-DNS domains">
        ${domainChips}
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">Kích hoạt nhanh trên iOS (chỉ làm 1 lần)</h2>
        <span class="card-badge">${portalUrl}</span>
      </div>

      <div class="steps">
        <div class="step">
          <div class="step-num">01</div>
          <div class="step-body">Mở <code>${portalUrl}</code> bằng <b>Safari</b> &rarr; bấm <b>Tải Profile Split-DoH + Root CA</b> &rarr; chọn <b>Allow</b>.</div>
        </div>
        <div class="step">
          <div class="step-num">02</div>
          <div class="step-body">Vào <b>Settings &gt; General &gt; VPN &amp; Device Management</b> &rarr; cài profile <b>YT-Local-DNS (Split DoH + CA)</b>.</div>
        </div>
        <div class="step">
          <div class="step-num">03</div>
          <div class="step-body">Vào <b>Settings &gt; General &gt; About &gt; Certificate Trust Settings</b> &rarr; bật <b>YT-Local-DNS Root CA</b>, sau đó vuốt tắt hẳn app YouTube rồi mở lại.</div>
        </div>
      </div>
    </section>
  </main>

  <script>
    const copyBtn = document.getElementById("copyIpBtn");
    const copyLbl = document.getElementById("copyLabel");
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(copyBtn.dataset.ip);
        copyLbl.textContent = "Đã copy";
        setTimeout(() => { copyLbl.textContent = "Copy IP"; }, 1400);
      } catch {}
    });

    const premiumToggle = document.getElementById("premiumToggle");
    const premiumBadge = document.getElementById("premiumBadge");
    const highBitrateToggle = document.getElementById("highBitrateToggle");
    const sponsorBlockToggle = document.getElementById("sponsorBlockToggle");
    const adminTokenInput = document.getElementById("adminTokenInput");
    let togglingPremium = false;

    function getAdminHeaders() {
      const h = { "content-type": "application/json" };
      if (adminTokenInput && adminTokenInput.value.trim()) {
        h["x-admin-token"] = adminTokenInput.value.trim();
      }
      return h;
    }

    function renderPremiumState(enabled) {
      const on = Boolean(enabled);
      premiumToggle.checked = on;
      premiumBadge.textContent = on ? "PREMIUM · ON" : "PREMIUM · OFF";
      premiumBadge.className = "premium-badge " + (on ? "on" : "off");
    }

    async function postPremiumConfig(payload) {
      const r = await fetch("/api/premium", {
        method: "POST",
        headers: getAdminHeaders(),
        body: JSON.stringify(payload),
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.json();
    }

    premiumToggle.addEventListener("change", async () => {
      const desired = premiumToggle.checked;
      togglingPremium = true;
      premiumToggle.disabled = true;
      try {
        const data = await postPremiumConfig({ enabled: desired });
        renderPremiumState(data.showPremium ?? data.premiumBranding ?? desired);
      } catch {
        renderPremiumState(!desired);
      } finally {
        premiumToggle.disabled = false;
        togglingPremium = false;
      }
    });

    if (highBitrateToggle) {
      highBitrateToggle.addEventListener("change", async () => {
        const desired = highBitrateToggle.checked;
        try {
          const data = await postPremiumConfig({ preferHighBitrate: desired });
          highBitrateToggle.checked = Boolean(data.preferHighBitrate ?? desired);
        } catch {
          highBitrateToggle.checked = !desired;
        }
      });
    }

    if (sponsorBlockToggle) {
      sponsorBlockToggle.addEventListener("change", async () => {
        const desired = sponsorBlockToggle.checked;
        try {
          const data = await postPremiumConfig({ sponsorBlock: desired });
          sponsorBlockToggle.checked = Boolean(data.sponsorBlock ?? desired);
        } catch {
          sponsorBlockToggle.checked = !desired;
        }
      });
    }

    const iconTypeInput = document.getElementById("iconTypeInput");
    const applyIconBtn = document.getElementById("applyIconBtn");
    const iconTypeStatus = document.getElementById("iconTypeStatus");

    async function setIconType(val) {
      const n = parseInt(val, 10);
      if (!Number.isInteger(n) || n <= 0) return;
      try {
        const data = await postPremiumConfig({ premiumLogoIconType: n });
        const cur = data.premiumLogoIconType ?? n;
        iconTypeInput.value = cur;
        iconTypeStatus.textContent = "active=" + cur + " (mở lại app YT)";
      } catch {
        iconTypeStatus.textContent = "cần Admin Token";
      }
    }

    applyIconBtn.addEventListener("click", () => setIconType(iconTypeInput.value));
    document.querySelectorAll(".icon-preset").forEach((btn) => {
      btn.addEventListener("click", () => setIconType(btn.dataset.icon));
    });

    async function pollStatus() {
      try {
        const r = await fetch("/status", { cache: "no-store" });
        if (!r.ok) return;
        const s = await r.json();
        document.getElementById("stPremium").textContent = s.premiumPatched ?? 0;
        document.getElementById("stPb").textContent = s.pbPatched ?? 0;
        document.getElementById("stHtml").textContent = s.htmlPatched ?? 0;
        document.getElementById("stUmp").textContent = s.umpPatched ?? 0;
        document.getElementById("stOnesie").textContent = s.onesieRejected ?? 0;
        document.getElementById("stAd").textContent = s.adUrlsBlocked ?? 0;
        document.getElementById("stHijack").textContent = s.dnsHijacked ?? 0;
        document.getElementById("stDns").textContent = s.dnsQueries ?? 0;
        document.getElementById("stDoh").textContent = s.dohQueries ?? 0;
        document.getElementById("stErr").textContent = s.upstreamErrors ?? 0;
        document.getElementById("stJson").textContent = s.jsonPatched ?? 0;
        if (!togglingPremium && (s.showPremium !== undefined || s.premiumBranding !== undefined)) {
          renderPremiumState(s.showPremium ?? s.premiumBranding);
        }
        const errTile = document.getElementById("errTile");
        errTile.className = "stat-tile " + ((s.upstreamErrors || 0) > 0 ? "accent" : "ok");
      } catch {}
    }
    setInterval(pollStatus, 2000);
  </script>
</body>
</html>`;
}

module.exports = { buildPortalHtml };
