<div align="center">
  <img src="./assets/logo.svg" alt="CineBridge Logo" width="96" height="96" />
  <h1>CineBridge</h1>
  <p><strong>Jellyfin 10.10 Virtual Server &amp; Stremio Addon Bridge tự host (0 thư viện ngoài)</strong></p>
  <p>
    Phát phim trực tiếp từ <strong>Stremio Server</strong>, <strong>TorrServer</strong> hoặc <strong>Debrid</strong> trên
    <strong>Swiftfin</strong>, <strong>Streamyfin</strong>, <strong>Infuse</strong>, <strong>Reelo</strong>, <strong>Vidi</strong> &amp; <strong>VLC</strong>
    — kèm phụ đề song ngữ thời gian thực, Skip Intro, ảnh diễn viên HD, chỉ tốn ~40 MB RAM.
  </p>
  <p><a href="./README.md">English</a> · <strong>Tiếng Việt</strong></p>
</div>

---

## Điểm nổi bật của CineBridge

- **Tích hợp sẵn Jellyfin 10.10 Virtual Server (`/jf`) hỗ trợ Nhiều Profile Người Dùng:** Kết nối thẳng từ các app chính chủ App Store (**Swiftfin**, **Streamyfin**, **Infuse Direct Mode**) mà không cần cài Jellyfin server thật hay bộ `*arr`. Hỗ trợ **tự tạo profile riêng ngay khi đăng nhập không cần admin can thiệp** — mỗi thành viên tự nhập tên bất kỳ + mật khẩu server để có riêng *Xem tiếp*, *Next Up*, *Yêu thích*, cài đặt phụ đề/âm thanh và có thể tự đặt mật khẩu riêng ngay trong Swiftfin.
- **Hỗ trợ song song Stremio Addon Protocol (`/<SECRET_TOKEN>/manifest.json`):** Dùng mượt trên **Reelo**, **Vidi**, **Stremio**, **Outplayer**, **VLC**.
- **3 Backend phát video tùy chọn (`STREAM_BACKEND`):**
  1. `stremio` *(Mặc định)*: P2P miễn phí 100% qua `stremio/server` tự host.
  2. `torrserver`: P2P miễn phí qua **TorrServer MatriX** (Go, siêu nhẹ ~25 MB RAM, có Web UI xem tốc độ/peer và chỉnh bộ đệm RAM).
  3. `debrid`: **Không cần cài torrent engine** — chạy đúng 1 container CineBridge nối với add-on đã gắn Real-Debrid / TorBox / AllDebrid.
- **Hỗ trợ Đa luồng Âm thanh chuẩn xác (Zero-dependency MKV/WebM & MP4/MOV Prober):**
  - Tự đọc trực tiếp header container thật qua HTTP Range siêu nhẹ (~256 KB, hỗ trợ tự seek `SeekHead`/`moov` cuối file và tự bắt header thụ động khi phát) để **Swiftfin**, **Streamyfin**, **Infuse** hiển thị đầy đủ từng luồng tiếng (codec, 5.1/7.1/Atmos/DTS-HD, ngôn ngữ, nhãn Thuyết Minh / Lồng Tiếng / Commentary).
  - Cho phép người dùng chọn và chuyển đổi luồng âm thanh mượt mà, tự ưu tiên ngôn ngữ âm thanh cấu hình (`PREFERRED_AUDIO_LANG` hoặc trên `/configure`), và tự nhớ ngôn ngữ tiếng đã chọn sang các tập tiếp theo của phim bộ.
- **Phụ đề sạch đa nguồn & Ghép Song ngữ cho MỌI ngôn ngữ:**
  - Tự lọc bỏ phụ đề lỗi (`Bad`), phụ đề `Forced`, ưu tiên bản chuẩn **BluRay / WEB-DL** khớp nhóm phát hành và chuẩn hóa mọi file sang UTF-8 SRT sạch (chống lỗi NULL trên iOS).
  - Ghép song ngữ thời gian thực cho **bất kỳ cặp 2 ngôn ngữ nào** (`EN+VI`, `VI+EN`, `EN+ES`, `EN+JP`, `EN+KR`...), hỗ trợ tô **màu vàng nhạt / in nghiêng** cho dòng dưới để mắt tách 2 ngôn ngữ siêu nhàn.
- **Trải nghiệm xem phim trọn vẹn trên Swiftfin:**
  - Tự phát hiện kệ phim, tìm kiếm và thông tin Tiếng Việt từ kho phim bất kỳ (ví dụ **TMDB Discover+**, TMDB Addon, Cinemeta).
  - Đủ ảnh chân dung HD & tên vai diễn của Diễn viên/Đạo diễn, nút Trailer YouTube, poster riêng theo từng Mùa, ảnh bìa ngang (`Thumb`), mục *Phim liên quan*, nút **Skip Intro / Credits** (TheIntroDB v2).
  - Đủ *Xem tiếp (Continue Watching)*, *Next Up*, đếm số tập chưa xem, đánh dấu đã xem cả Mùa/Bộ, **Pre-warm tập tiếp theo** khi xem qua 80%, và **Cache LRU + Stale-While-Revalidate** mở Trang chủ tức thì.
- **Bảng điều khiển Zero-Restart & Cảnh báo chẩn đoán thông minh (`/<SECRET_TOKEN>/configure`, EN / VI):**
  - Thanh trạng thái sống (Backend / Kho phim / Ổ đĩa `/data`) và bảng tự động nhắc lỗi cấu hình (mất kết nối backend, thiếu link Debrid, lỗi quyền ghi `/data`, chọn 1 ngôn ngữ khi bật song ngữ, thiếu HTTPS...) kèm nút nhảy thẳng tới mục cần sửa.
  - Chuyển đổi **Backend** (`stremio` / `torrserver` / `debrid`), dán **link Debrid Addon**, đổi **Kho phim Anh ↔ Việt (TMDB Discover+)**, bật/tắt **Skip Intro** & **Catalog Proxy**, chỉnh bộ lọc và phụ đề song ngữ — bấm **Lưu cấu hình** là áp dụng ngay cho Swiftfin (`/jf`) và Reelo **không cần khởi động lại Docker**.

---

## Yêu cầu cấu hình tối thiểu & Khả năng tương thích

> **Không cần GPU & Không cần Transcode:** CineBridge truyền thẳng file video/âm thanh gốc (**Direct Play**, không dùng `ffmpeg`). Nhờ vậy, ngay cả NAS đời cũ, Raspberry Pi hay VPS giá rẻ 1 vCPU vẫn kéo mượt **4K Dolby Vision / HDR Remux** — miễn là **ứng dụng trên thiết bị xem** hỗ trợ tự giải mã.

### Kiểm tra nhanh: Bạn có chạy được không?
- **Máy chủ / Thiết bị cài đặt:** Mọi thiết bị chạy được **Docker + Docker Compose** (`linux/amd64` hoặc `linux/arm64`) — hoặc **Node.js ≥ 20** (khuyên dùng 22 LTS, không cần `npm install`) nếu chạy trực tiếp không qua Docker.
- **Tên miền HTTPS:** Khuyên dùng/bắt buộc khi xem từ xa trên iPhone/iPad/Apple TV (Swiftfin, Streamyfin, Reelo, Vidi) qua Synology DSM Reverse Proxy, Caddy, Nginx hoặc Traefik.
- **Ứng dụng xem phim:** Cần app hỗ trợ Direct Play (xem bảng bên dưới). **Không dành cho trình duyệt Web** (Chrome/Safari) vì hệ thống không chuyển mã (transcode).
- **Mô hình tài khoản:** Hỗ trợ **nhiều profile riêng biệt** không cần admin tạo trước — mỗi người chỉ cần nhập tên profile bất kỳ + mật khẩu server trên Swiftfin là có lịch sử *Xem tiếp*, *Yêu thích* và cài đặt riêng (có thể tự đặt mật khẩu cá nhân ngay trong app).

### Cấu hình tối thiểu & khuyến nghị theo từng trường hợp

*(Mức RAM bên dưới là **RAM trống dành cho container**, chưa tính hệ điều hành máy chủ.)*

| Trường hợp sử dụng | Backend / Chế độ | CPU | RAM (Tối thiểu / Khuyên dùng) | Ổ đĩa trống (Tối thiểu / Khuyên dùng) | Băng thông máy chủ |
| --- | --- | --- | --- | --- | --- |
| **Debrid siêu nhẹ** *(1–2 người, tải thẳng CDN)* | `debrid` + `direct` *(1 container)* | 1 vCPU *(mọi ARM64/x86_64)* | **128 MB** / 256 MB | **200 MB** / 500 MB | **~0 Mbps** *(chỉ JSON, phụ đề & 256 KB đọc header)* |
| **Debrid qua Proxy** *(1–3 người, gộp chung 1 IP)* | `debrid` + `proxy` *(1 container)* | 1 vCPU *(2 vCPU nếu nhiều luồng 4K)* | **256 MB** / 512 MB | **200 MB** / 500 MB | Down & Up ≥ bitrate phim × số người xem |
| **P2P miễn phí — Đệm RAM** *(1–2 người, không mòn ổ)* | `torrserver` *(2 container)* | 1–2 nhân | **512 MB** / 1–2 GB | **500 MB** / 1 GB | Down ≥ bitrate *(+ Up nếu xem xa qua `proxy`)* |
| **P2P miễn phí — Đệm đĩa** *(1–2 người, mặc định)* | `stremio` *(2 container)* | 1–2 nhân | **1 GB** / 2 GB | **5 GB** / 15–20 GB *(nếu tăng cache 4K lên 10 GB)* | Down ≥ bitrate *(+ Up nếu xem xa qua `proxy`)* |
| **Chạy thẳng không Docker** *(chỉ riêng CineBridge)* | `node src/server.js` | 1 nhân | **100 MB** / 256 MB | **50 MB** | Tùy backend/chế độ ở trên |

> **Lưu ý thực tế:**
> - **Máy RAM thấp / ARM64** (Raspberry Pi 3/4, VPS 512 MB–1 GB): nên ưu tiên `debrid` hoặc `torrserver` (viết bằng Go, nhẹ hơn nhiều so với `stremio/server`).
> - **Ví dụ phần cứng thực tế chạy mượt:** Synology DS220+ / DS720+ / DS920+ / DS923+ / DS423+, NAS UGREEN/QNAP/TrueNAS/Unraid, Raspberry Pi 3B+/4/5, Mini PC Intel N100/J4125, hoặc VPS 1 vCPU / 1 GB RAM (Oracle Cloud Free Tier ARM, Hetzner...).
> - **Khi dùng P2P (`stremio`/`torrserver`):** Tốc độ phụ thuộc số lượng seeder của phim. Nếu muốn xem phim cũ/ít seed hoặc không lo vấn đề bản quyền P2P, hãy dùng `debrid`.
> - **Khi dùng Debrid (`debrid` + `direct`):** Lưu ý chính sách giới hạn 1 IP cùng lúc của nhà cung cấp (vd Real-Debrid chỉ cho 1 IP truy cập đồng thời — nếu muốn xem chung nhiều mạng thì dùng `proxy` để gộp về IP server, hoặc dùng dịch vụ hỗ trợ nhiều IP như TorBox).

### Băng thông mạng yêu cầu (trên mỗi luồng xem cùng lúc)

Nếu bạn xem phim **từ xa (4G/5G bên ngoài nhà)** ở chế độ `STREAM_MODE=proxy`, đường truyền của NAS/server cần đủ **cả tốc độ tải xuống (Download) lẫn tải lên (Upload)** để đẩy luồng video ra điện thoại.

| Chất lượng phim | Bitrate phổ biến | Tối thiểu / 1 luồng | Khuyên dùng / 1 luồng |
| --- | --- | --- | --- |
| **720p** | 2–5 Mbps | 8 Mbps | 10+ Mbps |
| **1080p** *(WEB-DL / BluRay)* | 6–15 Mbps | 20 Mbps | 30+ Mbps |
| **4K WEB-DL / DV / HDR** | 18–35 Mbps | 40 Mbps | 50+ Mbps |
| **4K BluRay Remux** *(50–80 GB)* | 55–110 Mbps | 100 Mbps | 150+ Mbps |

*(Mẹo: Khi dùng 4G/5G hoặc mạng Upload yếu, hãy tạo link ghim riêng giới hạn dung lượng như `/jf/cfg:maxGb=5;sort=size`.)*

### Mức độ tương thích ứng dụng xem phim

| Trạng thái | Ứng dụng / Trình phát | Trải nghiệm thực tế |
| --- | --- | --- |
| ✅ **Khuyên dùng** | **Swiftfin** *(trình phát VLC)*, **Streamyfin**, **Infuse** *(Direct Mode)*, **Reelo**, **Vidi**, **Stremio**, **VLC**, **Outplayer** | Chạy chuẩn Direct Play (4K DV/HDR, chọn/đổi đa luồng âm thanh MKV/MP4, DTS/TrueHD/Atmos, phụ đề song ngữ) |
| ⚠️ **Hạn chế** | **Swiftfin** *(Native AVPlayer)* | Hỗ trợ kém file `.mkv` và âm thanh DTS/TrueHD — hãy bật trình phát VLC trong cài đặt Swiftfin |
| ❌ **Không hỗ trợ** | **Jellyfin Web** *(Chrome / Safari / Firefox)*, app TV cơ bản không tự giải mã MKV/âm thanh vòm | Không phát được hoặc không đổi được tiếng trên file `.mkv` / DTS / TrueHD vì CineBridge không transcode |

---

## Triển khai nhanh trên Synology DSM (Container Manager — không cần SSH)

### Bước 1: Chuẩn bị network (nếu đã có sẵn container `stremio-server`)
1. Vào **Container Manager → Network → Add** → tạo Bridge network tên `stremio-net`.
2. Chọn `stremio-net` → **Manage** → gắn container `stremio-server` đang chạy vào mạng này.

### Bước 2: Tạo Project `cinebridge`
1. Vào **Container Manager → Project → Create**:
   - **Project name:** `cinebridge`
   - **Source:** chọn **Create docker-compose.yml** → dán nội dung file [`docker-compose.synology.yml`](./docker-compose.synology.yml).
   - Thay `SECRET_TOKEN` (chuỗi ngẫu nhiên dài) và `ADDON_PUBLIC_URL` (subdomain HTTPS của bạn).
   - *(Khuyên dùng)*: Nếu muốn kho phim & mô tả Tiếng Việt trên Swiftfin, bỏ comment `JELLYFIN_CATALOG_URL` và dán link `manifest.json` của add-on TMDB Discover+ của bạn.
2. Bấm **Next → Done** để Synology tự kéo image `ghcr.io/ycodehub/cinebridge:latest` và chạy.

> **Lưu ý quyền ghi `/data` trên Synology:**
> - Nếu dùng `cinebridge_data:/data` (named volume mặc định trong file mẫu) thì ghi được ngay **không bao giờ bị lỗi `EACCES`**.
> - Nếu bạn muốn bind-mount ra thư mục thật (vd `/volume1/docker/cinebridge:/data`), chỉ cần bỏ comment dòng `user: "1026:100"` trong compose (hoặc cấp quyền Read/Write cho thư mục trong File Station).

### Bước 3: Reverse Proxy mặc định trên Synology DSM
Vào **Control Panel → Login Portal → Advanced → Reverse Proxy → Create**:
- **Source:** `HTTPS`, Hostname `cinebridge.yourdomain.com`, Port `443`
- **Destination:** `HTTP`, Hostname `127.0.0.1`, Port `7000`
- **Custom Header:** Create → **WebSocket**
- **Advanced Settings:** `Proxy send timeout` = `86400`, `Proxy read timeout` = `86400` *(không cần sửa Nginx vì CineBridge tự trả `X-Accel-Buffering: no`)*.

---

## Kết nối ứng dụng trên iPhone / iPad / Apple TV

### 1. Tinh chỉnh cấu hình trên Web
Mở **`https://cinebridge.yourdomain.com/<SECRET_TOKEN>/configure`** trên Safari → chọn bộ lọc chất lượng, phụ đề song ngữ (khuyên thử dòng dưới màu vàng nhạt), chọn tự bật phụ đề mặc định → bấm **💾 Lưu làm mặc định**.

### 2. Kết nối Swiftfin / Streamyfin / Infuse (hỗ trợ nhiều Profile)
- **Server URL:** `https://cinebridge.yourdomain.com/jf`
- **Username:** nhập **tên profile bất kỳ** (vd `admin`, `Minh`, `Linh`, `Bé Na`...) — lần đầu đăng nhập sẽ **tự tạo profile mới hoàn toàn độc lập**, không cần admin thao tác! *(Có thể bật hiện thẻ chọn nhanh profile cho Apple TV trong `/configure`, và từng người tự đổi sang mật khẩu cá nhân trong Cài đặt → Đổi mật khẩu của Swiftfin.)*
- **Password:** chính là `SECRET_TOKEN` của bạn *(hoặc `JELLYFIN_PASSWORD` nếu đặt riêng)*

### 3. Kết nối Reelo / Vidi / Stremio
Cài đặt đường dẫn manifest:
```text
https://cinebridge.yourdomain.com/<SECRET_TOKEN>/manifest.json
```

---

## Dùng với TorrServer hoặc Debrid (không cần Stremio Server)
- **Với TorrServer MatriX:** xem [`examples/docker-compose.torrserver.yml`](./examples/docker-compose.torrserver.yml) (`STREAM_BACKEND=torrserver`).
- **Với Real-Debrid / TorBox / AllDebrid (chỉ 1 container duy nhất):** xem [`examples/docker-compose.debrid.yml`](./examples/docker-compose.debrid.yml) (`STREAM_BACKEND=debrid`).
- **Mẹo tăng bộ đệm đĩa cho `stremio-server`:** Sửa `"cacheSize": 10737418240` (10 GB) trong `server-settings.json` của `stremio-server` rồi restart để tua lùi phim 4K gần như tức thì.

---

## Kiểm thử cục bộ

```bash
# Node.js >= 20 (khuyên dùng 22 LTS), không cần npm install
npm test
```
