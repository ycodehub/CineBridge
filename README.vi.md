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

- **Tích hợp sẵn Jellyfin 10.10 Virtual Server (`/jf`):** Kết nối thẳng từ các app chính chủ App Store (**Swiftfin**, **Streamyfin**, **Infuse Direct Mode**) mà không cần cài Jellyfin server thật hay bộ `*arr`.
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

### 2. Kết nối Swiftfin / Streamyfin / Infuse
- **Server URL:** `https://cinebridge.yourdomain.com/jf`
- **Username:** `admin` *(hoặc `JELLYFIN_USERNAME`)*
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
