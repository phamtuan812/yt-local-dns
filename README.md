# YT-Local-DNS & Web Extension

Bộ công cụ tự host cục bộ (open-source, không phụ thuộc app VPN/Proxy trả phí) gồm 2 phần độc lập:
1. **YT-Local-DNS Server (iOS / LAN)**: Hệ thống **Split-DNS (DoH/DoT/UDP)** + **HTTP/2 TLS Proxy** tự động loại bỏ quảng cáo, mở khóa phát nền (Background Play), Picture-in-Picture (PiP) và dịch phụ đề trực tiếp trên ứng dụng YouTube iOS thông qua cấu hình `.mobileconfig`.
2. **YT Premium Local Extension (Chrome / Edge / Brave — Manifest V3)**: Tiện ích trình duyệt nhẹ, không cần chạy server hay cài chứng chỉ CA, chặn quảng cáo video/feed, vượt thông báo chống adblock, giữ phát nền và gắn nút PiP (`Alt+P`).

---

## Kiến trúc & Quy trình hoạt động chi tiết

### Tại sao DNS thuần không xử lý được YouTube?
YouTube phân phối cả video nội dung lẫn quảng cáo trên cùng các tên miền (`*.googlevideo.com`, `youtubei.googleapis.com`), đồng thời trả toàn bộ trạng thái quảng cáo (`adPlacements`, `adSlots`) và quyền phát nền/PiP (`playabilityStatus`) bên trong **binary Protobuf** qua HTTPS/QUIC. Một DNS thuần chỉ trả địa chỉ IP nên không thể lọc path hay chỉnh sửa payload.

Hệ thống giải quyết bài toán này qua **5 tầng xử lý phối hợp**:

```mermaid
flowchart TD
    IOS["iPhone / iPad (YouTube App)"]
    WEB["Trình duyệt & App khác (Safari, Facebook...)"]
    ISP["Wi-Fi / ISP DNS mặc định"]

    subgraph LOCAL["Local Server (Node.js - LAN IP)"]
        DNS["1. Smart DNS Server\nUDP/TCP 53 · DoT 853 · DoH 443"]
        MITM["2. HTTP/2 TLS Proxy (Port 443)\nStrip alt-svc · Block Ad URLs"]
        ONESIE["3. Onesie Interceptor\n/initplayback -> 200 (0B)"]
        PATCH["4. Protobuf / JSON Patcher\nMaasea Engine (Node VM)"]
        PORTAL["Setup Portal (:8088)\n.mobileconfig + Live Telemetry"]
    end

    UPDOH["Upstream DoH\n1.1.1.1 / 8.8.8.8"]
    GOOGLE["Google / YouTube Origin\n(youtubei & googlevideo)"]

    WEB -->|"Split-DNS Bypass"| ISP
    IOS -->|"SupplementalMatchDomains\n(chỉ 6 domain YouTube)"| DNS
    DNS -->|"A -> LAN IP\nAAAA/SVCB/HTTPS -> NOERROR(0)"| IOS
    DNS -->|"Domain ngoài / redirector*"| UPDOH
    IOS -->|"TCP HTTP/2 (QUIC disabled)"| MITM
    MITM -->|"POST *.googlevideo.com/initplayback"| ONESIE
    ONESIE -->|"Ép fallback về v1/player & get_watch"| IOS
    MITM -->|"POST youtubei/v1/(browse|player|get_watch|...)"| PATCH
    PATCH -->|"Resolve IP thật qua 1.1.1.1"| GOOGLE
    GOOGLE -->|"Protobuf Response"| PATCH
    PATCH -->|"Strip ads + Unlock PiP/BG Play"| IOS
    MITM -->|"Stream /videoplayback (Keep-Alive)"| GOOGLE
```

---

### Chi tiết từng bước trong luồng xử lý (iOS)

#### Bước 1: Split-DNS ở tầng hệ điều hành (`gen_certs.py` → `.mobileconfig`)
- File cấu hình Apple `.mobileconfig` gộp 2 payload:
  - `com.apple.security.root`: Root CA cục bộ tự sinh riêng cho máy chủ của bạn (`YT-Local-DNS Root CA`).
  - `com.apple.dnsSettings.managed`: Cấu hình DoH (`https://dns.ytlocal.test/dns-query`) hoặc DoT (`:853`) kèm trường **`SupplementalMatchDomains`** và **`OnDemandRules`** (chỉ bật trên Wi-Fi, tự ngắt khi sang 4G/5G).
- **Cơ chế Split-DNS**: iOS chỉ gửi truy vấn DNS của 6 domain YouTube (`youtubei.googleapis.com`, `www/s/m/music.youtube.com`, `googlevideo.com`) về máy chủ LAN. Toàn bộ các trang web và ứng dụng khác đi thẳng DNS Wi-Fi — **không ảnh hưởng lướt web kể cả khi tắt server trên PC**.

#### Bước 2: Điều hướng DNS & Triệt QUIC/HTTP3 (`dns_server.js`)
- Lắng nghe đồng thời trên **UDP 53**, **TCP 53**, **DoT 853** và **DoH 443 (`/dns-query`)**.
- Với các domain YouTube được quản lý (ngoại trừ `redirector*.googlevideo.com`):
  - Truy vấn bản ghi `A` → trả IP LAN của server (`TTL=60`).
  - Truy vấn `AAAA` (Type 28), `SVCB` (Type 64) và `HTTPS` (Type 65) → trả `NOERROR` với `0` bản ghi. Điều này ngăn Cronet trên iOS dùng IPv6 hoặc kết nối QUIC/UDP (HTTP/3), buộc app hạ xuống kết nối **TCP HTTP/2** qua cổng `443`.
- Với các truy vấn cần chuyển tiếp ra ngoài:
  - Dùng **Upstream DoH persistent keep-alive** (`https://1.1.1.1/dns-query`, fallback `https://8.8.8.8/dns-query`) để tránh rớt gói hoặc cắt cụt (`TC=1`) trên UDP 53, có fallback UDP→TCP và bộ nhớ đệm RAM 30 giây.

#### Bước 3: Bẻ Onesie/UMP & Chặn Ad URL (`server.js`)
- Cổng `443` chạy `http2.createSecureServer({ allowHTTP1: true })` với chứng chỉ Leaf Cert có SAN bao phủ toàn bộ domain quản lý và `*.googlevideo.com` (hiệu lực 365 ngày đúng chuẩn Apple).
- Strip toàn bộ header `alt-svc` ở response để app không tự nâng cấp lại lên HTTP/3.
- **Xử lý Onesie/UMP**: Trên YouTube iOS phiên bản mới, khi bấm xem video, app gửi `POST *.googlevideo.com/initplayback?...&ack=...` hoặc `&oad=...` chứa request phát video đã mã hóa thay vì gọi trực tiếp `/youtubei/v1/player`. Server trả ngay `200 OK` rỗng (`0B`) cho `/initplayback` → app tự động fallback sang gọi **`POST youtubei.googleapis.com/youtubei/v1/get_watch`** hoặc **`/youtubei/v1/player`** dạng Protobuf chuẩn.
- Chặn trực tiếp các URL quảng cáo/tracking: `/pagead/*`, `/ptracking*`, `/api/stats/ads*`, `/api/stats/qoe?adcontext=*` (trả `200 ""`) và redirect `302` bỏ tham số `&ctier=L`.
- Các request tải luồng video thực (`/videoplayback`) được stream thẳng (`pipe`) qua `https.Agent({ keepAlive: true })` không đệm vào RAM.

```mermaid
sequenceDiagram
    participant App as YouTube iOS App
    participant Srv as YT-Local-DNS (:443)
    participant YT as Google Origin

    App->>Srv: POST rrX.googlevideo.com/initplayback?...&oad=...
    Srv-->>App: 200 OK (0 bytes) [Force Fallback]
    App->>Srv: POST youtubei.googleapis.com/youtubei/v1/get_watch (Protobuf)
    Srv->>YT: Forward via real IP (resolved by 1.1.1.1)
    YT-->>Srv: 200 OK (gzip binary Protobuf + adSlots)
    Note over Srv: Gunzip -> Maasea Patcher<br/>Strip adPlacements/adSlots<br/>Enable PiP & Background Play -> Gzip
    Srv-->>App: 200 OK (Patched Protobuf, no alt-svc)
    App->>Srv: GET rrX.googlevideo.com/videoplayback (Stream)
    Srv->>YT: Keep-Alive Pipe
    YT-->>App: Clean Video Stream (0 Ads)
```

#### Bước 4: Patch Protobuf, JSON & HTML (`yt_patcher.js` + `yt_premium.js`)
- Khi nhận response từ các endpoint `/youtubei/v1/(browse|next|player|search|reel/reel_watch_sequence|guide|account/get_setting|account/account_menu|get_watch|config|log_event|ypc/get_offers)` hoặc trang `text/html` trên `www.youtube.com`, `m.youtube.com`, `music.youtube.com`:
  1. Giải nén body (`gzip`, `br`, `deflate`).
  2. Nếu `content-type` là `application/x-protobuf`: chạy engine [vendor/youtube.response.js](vendor/youtube.response.js) (cho 10 endpoint Maasea hỗ trợ) rồi chạy lớp hậu xử lý wire-safe trong [yt_premium.js](yt_premium.js) để cập nhật `topbarLogoRenderer`, tiêu đề `browse`, gọt các mục mời mua Premium (`SPunlimited`, `mealbarPromoRenderer`, `image_centric_interstitial.eml`, upsell trong `account_menu`) và giữ cờ phát nền / PiP.
  3. Nếu `content-type` là `application/json` (trình duyệt web): xóa `adPlacements`, `adSlots`, `playerAds`, `adBreakHeartbeatParams`, các feed ad renderer, đồng thời chuyển logo sang `YOUTUBE_PREMIUM_LOGO` / `MUSIC_PREMIUM_LOGO`, bật cờ `IS_SUBSCRIBER` và gỡ các banner/menu mời mua Premium.
  4. Nếu `content-type` là `text/html` (khi chế độ Premium UI đang bật): patch trực tiếp `ytcfg`/`ytInitialData`/`ytInitialPlayerResponse` trong trang và chèn snippet CSS/JS siêu nhẹ (tôn trọng CSP `nonce`) để hiển thị logo **YouTube Premium** / **YouTube Music Premium** ngay cả trên trình duyệt không cài Extension.
  5. Nén lại đúng theo `accept-encoding` của client (`gzip`, `br`, `deflate` hoặc không nén), cập nhật `content-length` và trả về client. Nếu có bất kỳ ngoại lệ nào, hệ thống fail-safe trả về nguyên vẹn payload gốc.
- Toàn bộ kết nối đi ra Google đều tự phân giải IPv4 qua `1.1.1.1`/`8.8.8.8` (có cache 5 phút), không dùng OS DNS nên tuyệt đối không bị vòng lặp (loopback).

---

### Chế độ YouTube Premium Branding & UI (Không cần tài khoản Premium)

Chế độ hiển thị logo & giao diện **YouTube Premium** mặc định được bật (`scriptArgs.showPremium: true` trong `config.json`) và có thể bật/tắt tức thì ngay trên **Setup Portal** (`http://<LAN-IP>:8088` hoặc `POST /api/premium` với `{"enabled": true|false}`) mà không cần khởi động lại server. Trình duyệt dùng Extension cũng có công tắc độc lập **"Hiển thị YouTube Premium"** trong popup.

> **Lưu ý quan trọng:** Hệ thống hoạt động hoàn toàn cục bộ, **không cần và tuyệt đối không chia sẻ tài khoản/cookie YouTube Premium**.

| Hạng mục | Hoạt động qua Local DNS/MITM (+ Extension) không cần tài khoản | Bắt buộc tài khoản Premium thật (Server Google kiểm soát) |
|---|---|---|
| **Chặn quảng cáo** (video, Shorts, feed, tìm kiếm, UMP/Onesie) | Có | — |
| **Phát nền (Background Play) & Picture-in-Picture (PiP)** | Có (iOS & Web) | — |
| **Logo & giao diện YouTube Premium / YT Music Premium trên Web** (`www`, `m`, `music.youtube.com`) | Có (`YOUTUBE_PREMIUM_LOGO`, `IS_SUBSCRIBER: true`, ẩn banner/nudge mời mua Premium) | — |
| **Logo YouTube Premium & gỡ upsell trên app YouTube iOS** | Có (đổi `topbarLogoRenderer.iconImage.iconType` từ `158` -> `537` (`YOUTUBE_PREMIUM_LOGO`), ẩn `SPunlimited` & upsell trong `guide`/`browse`/`account_menu`; đổi nóng trực tiếp trên Portal `:8088` hoặc `scriptArgs.premiumLogoIconType`) | — |
| **Ưu tiên Bitrate / Codec cao & Auto Max Quality (4K / 1440p / AV1 / VP9 / Audio 128k+)** | Có (sắp xếp `adaptiveFormats` không phá hỏng fallback trên cả Protobuf iOS lẫn JSON/Web; Extension v1.3.0 tự chọn chất lượng cao nhất) | — |
| **SponsorBlock tự tua đoạn tài trợ trong video (kèm nút Hoàn tác)** | Có (tra cứu hash prefix SHA-256 ẩn danh qua Extension `v1.3.0` và endpoint nội bộ `/__yt_local_sb` trên DNS proxy) | — |
| **Khóa bảo vệ Admin trên Portal `:8088`** | Có (đặt `portalAdminToken` trong `config.json` hoặc `PORTAL_ADMIN_TOKEN` cho triển khai nhiều người dùng) | — |
| **1080p Premium (Enhanced Bitrate `itag 616`)** | Không | Có (Google chỉ cấp chữ ký CDN cho tài khoản có gói trả phí) |
| **Tải video offline chính thức trong app (`/youtubei/v1/offline/*`)** | Không | Có (DRM & giấy phép offline xác thực phía server) |
| **YouTube Music 256kbps AAC (`itag 141`), Jump Ahead, hóa đơn `/paid_memberships`** | Không | Có (kiểm tra quyền đăng ký trực tiếp trên máy chủ Google) |

*\*Ghi chú iOS native: mã `537` (`YOUTUBE_PREMIUM_LOGO`) đã kiểm chứng thực tế trên YouTube iOS `guide?alt=proto`; có thể đổi nóng sang các biến thể khác (`688`, `741`, `1150` hoặc số tùy chọn) ngay trên Portal `:8088` hoặc `config.json`.*

---

### Quy trình hoạt động của Extension YouTube Web (`web-extension/`)

Hoạt động hoàn toàn cục bộ trên trình duyệt nhân Chromium (Manifest V3) qua 3 lớp:
1. **Network Layer (`rules.json` — Declarative Net Request)**: Chặn các request quảng cáo (`pagead`, `ptracking`, `api/stats/ads`, `get_midroll_*`, `qoe?adcontext`, `doubleclick`, `googlesyndication`), giới hạn `initiatorDomains` chỉ trong `youtube.com` và `music.youtube.com`.
2. **Page Main World (`inject_main.js` — `document_start`)**:
   - Cài `Object.defineProperty` trap trên `window.ytInitialPlayerResponse` và `window.ytInitialData` để gọt quảng cáo và `enforcementMessageViewModel` trước khi player khởi tạo.
   - Hook `window.fetch` và `XMLHttpRequest` trên `/youtubei/v1/*` để làm sạch dữ liệu khi chuyển video SPA.
   - Ghi đè `document.hidden = false`, `document.visibilityState = "visible"`, chặn sự kiện `visibilitychange` và tự bấm bỏ qua hộp thoại *"Tiếp tục xem?"*.
   - Fallback SSAI: nếu player xuất hiện class `.ad-showing`/`.ad-interrupting`, tự mute, tua đến cuối video quảng cáo, bấm nút Skip và khôi phục trạng thái âm thanh cũ.
   - Gắn nút **Picture-in-Picture** vào `.ytp-right-controls` kèm phím tắt `Alt + P`.
3. **UI & Sync (`bridge.js`, `cosmetic.css`, `popup.html`, `popup.js`)**: Đồng bộ công tắc tính năng thời gian thực qua `chrome.storage.local` và hiển thị bộ đếm trực tiếp trên popup giao diện dark-mode theo phong cách Raycast.

---

## Cấu trúc thư mục

```text
.
├── config.example.json      # Mẫu cấu hình (start.ps1 tự tạo config.json kèm IP LAN)
├── gen_certs.py             # Tạo Root CA, Leaf Cert (SAN *.googlevideo.com) & 3 file .mobileconfig
├── dns_server.js            # Smart DNS (UDP/TCP 53, DoT 853, DoH upstream + RAM cache)
├── yt_patcher.js            # Runtime shim chạy Protobuf/JSON/HTML patcher + ad URL matcher
├── yt_premium.js            # Wire-safe Protobuf, JSON & HTML YouTube Premium branding/upsell patcher
├── yt_ump.js                # Bộ giải mã & patch luồng Onesie/UMP trực tiếp trong RAM
├── server.js                # HTTP/2 TLS MITM Proxy (:443) + DoH endpoint + Portal server (:8088)
├── portal.js                # Giao diện Setup Portal, Live Telemetry & công tắc bật/tắt Premium UI
├── start.ps1                # Script khởi chạy Windows (tự tạo config/cert + tùy chọn mở Firewall)
├── test_e2e.js              # Kiểm thử tự động toàn luồng (DNS, DoT, DoH, Onesie, Protobuf live)
├── vendor/
│   ├── youtube.response.js  # Upstream Maasea protobuf response patcher
│   └── youtube.request.js   # Upstream reference
└── web-extension/           # Chrome / Edge / Brave Manifest V3 Extension
    ├── manifest.json
    ├── rules.json
    ├── inject_main.js
    ├── bridge.js
    ├── cosmetic.css
    ├── popup.html
    ├── popup.js
    └── icons/
```

---

## Hướng dẫn cài đặt & sử dụng

### Yêu cầu môi trường (cho phần Local DNS Server)
- **Node.js** `>= 20` (không cần `npm install` — 100% thư viện chuẩn Node.js).
- **Python 3.10+** với gói `cryptography` (`pip install cryptography`) chỉ dùng 1 lần để sinh chứng chỉ CA và file `.mobileconfig`.
- Chạy PowerShell với quyền **Administrator** (để bind cổng `53`, `443`, `853`).

### 1. Chạy YT-Local-DNS Server (Windows)
```powershell
git clone https://github.com/phamtuan812/yt-local-dns.git
cd yt-local-dns

# Cài thư viện tạo chứng chỉ (nếu chưa có)
pip install cryptography

# Chạy lần đầu (tự tạo config.json theo IP LAN, sinh chứng chỉ + .mobileconfig và mở Firewall mạng Private)
powershell -ExecutionPolicy Bypass -File .\start.ps1 -AddFirewall
```

Các tùy chọn khác của `start.ps1`:
- `.\start.ps1 -RegenCerts`: tạo lại Leaf Cert & `.mobileconfig` khi đổi IP Wi-Fi (giữ nguyên Root CA cũ, không cần trust lại trên iPhone).
- `.\start.ps1 -RemoveFirewall`: gỡ toàn bộ firewall rule `YT-Local-DNS-*`.

### 2. Cài lên iPhone / iPad (cùng mạng Wi-Fi)
1. Mở **Safari** truy cập `http://<LAN-IP>:8088`.
2. Bấm **Tải Profile Split-DoH + Root CA** → chọn **Allow**.
3. Vào **Settings → General → VPN & Device Management** → cài profile **YT-Local-DNS (Split DoH + CA)**.
4. Vào **Settings → General → About → Certificate Trust Settings** → bật công tắc **YT-Local-DNS Root CA**.
5. Vuốt đóng hẳn app YouTube rồi mở lại.

### 3. Cài Extension cho YouTube Web (Chrome / Edge / Brave)
1. Mở `chrome://extensions` (hoặc `edge://extensions`).
2. Bật **Developer mode** (góc trên bên phải).
3. Bấm **Load unpacked** → chọn thư mục `web-extension`.
4. Tải lại tab `youtube.com` hoặc `music.youtube.com`.

### 4. Chạy kiểm thử tự động E2E
```powershell
node test_e2e.js
```
Kiểm tra toàn bộ: DNS `A`/`AAAA`/`HTTPS(65)` hijack, DoT `:853`, DoH `:443`, bypass `redirector.googlevideo.com`, chặn `/initplayback`, chặn `/pagead`, và gọi trực tiếp API `youtubei/v1/player` thật từ Google (cả JSON lẫn binary Protobuf).

---

## Bảo mật & Lưu ý
- Thư mục `certs/`, `profiles/`, `config.json`, `state.json` được chặn tuyệt đối trong `.gitignore` — mỗi người dùng tự sinh cặp khóa Root CA riêng trên máy của mình, **không bao giờ chia sẻ `certs/ca.key`**.
- Thiết kế dành cho môi trường mạng nội bộ (LAN cá nhân). Không mở cổng `53`/`443` công khai ra Internet nếu không có cơ chế giới hạn IP.
- Phần xử lý Protobuf trong `vendor/youtube.response.js` tham khảo từ dự án mã nguồn mở [Maasea/sgmodule](https://github.com/Maasea/sgmodule).

## Ủng hộ dự án (Donate)

Nếu dự án hữu ích với bạn, bạn có thể mời tác giả một ly cà phê qua VietQR / MB Bank:

<p align="center">
  <img src="assets/donate-qr.jpg" alt="VietQR Donate - MB Bank - PHAM VU TUAN ANH" width="280" />
</p>

| Thông tin | Chi tiết |
|---|---|
| **Ngân hàng** | MB Bank (Ngân hàng Quân đội) |
| **Số tài khoản** | `081220061983` |
| **Chủ tài khoản** | `PHAM VU TUAN ANH` |

---

## Giấy phép
Phát hành theo giấy phép **MIT License** — xem chi tiết tại [LICENSE](LICENSE).
