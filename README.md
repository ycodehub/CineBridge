<div align="center">
  <img src="./assets/logo.svg" alt="CineBridge Logo" width="96" height="96" />
  <h1>CineBridge</h1>
  <p><strong>Zero-dependency Self-Hosted Jellyfin 10.10 Virtual Server &amp; Stremio Addon Bridge</strong></p>
  <p>
    Stream P2P torrents (<strong>Stremio Server</strong> / <strong>TorrServer</strong>) or <strong>Debrid</strong> links directly inside
    <strong>Swiftfin</strong>, <strong>Streamyfin</strong>, <strong>Infuse</strong>, <strong>Reelo</strong>, <strong>Vidi</strong>, and <strong>VLC</strong>
    — with real-time bilingual subtitles, Skip Intro, HD cast artwork, and ~40 MB RAM footprint.
  </p>
  <p>
    <a href="https://github.com/ycodehub/CineBridge/actions"><img src="https://img.shields.io/github/actions/workflow/status/ycodehub/CineBridge/ci-and-docker.yml?branch=main&label=CI%20%26%20Docker" alt="CI & Docker" /></a>
    <img src="https://img.shields.io/badge/Node.js-22%20LTS-339933?logo=node.js&logoColor=white" alt="Node.js 22" />
    <img src="https://img.shields.io/badge/dependencies-0-brightgreen" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/platforms-amd64%20%7C%20arm64-blue?logo=docker&logoColor=white" alt="Multi-Arch" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-informational" alt="MIT License" /></a>
  </p>
  <p><strong>English</strong> · <a href="./README.vi.md">Tiếng Việt</a></p>
</div>

---

## Why CineBridge?

Running a full media stack (Jellyfin + Radarr + Sonarr + Prowlarr + Rclone) just to watch movies on iPhone/iPad/Apple TV is heavy — and many third-party Stremio apps have been removed from the App Store.

**CineBridge** solves this in **one ~50 MB Docker container (0 npm dependencies, ~40–60 MB RAM)**:

- **Built-in Jellyfin 10.10 Virtual Server (`/jf`) with Multi-User Profiles**: Connect official App Store clients (**Swiftfin**, **Streamyfin**, **Infuse Direct Mode**) directly — no real Jellyfin server required. Supports **zero-admin multi-profile auto-creation**: any family member can type their own username + server password on first sign-in to get isolated Continue Watching, Next Up, Favorites, audio/subtitle preferences, and an optional personal password via Swiftfin's built-in *Change Password* screen.
- **Full Stremio Addon Protocol (`/<SECRET_TOKEN>/manifest.json`)**: Works simultaneously with **Reelo**, **Vidi**, **Stremio**, **Outplayer**, and **VLC**.
- **3 Pluggable Streaming Backends (`STREAM_BACKEND`)**:
  - `stremio` — Free P2P via self-hosted `stremio/server` (EngineFS)
  - `torrserver` — Free P2P via self-hosted `TorrServer MatriX` (Go, ~25 MB RAM)
  - `debrid` — **Zero torrent engine!** Single-container mode for Real-Debrid / TorBox / AllDebrid / Premiumize addons
- **Zero-Dependency Multi-Audio Container Probing (MKV/WebM & MP4/MOV)**: Inspects real container headers via tiny HTTP Range requests (with SeekHead/tail `moov` seek & passive stream sniffing) so **Swiftfin**, **Streamyfin**, and **Infuse** display every real audio track (codec, 5.1/7.1/Atmos/DTS-HD, language, dub/commentary titles), support instant track switching, honor `PREFERRED_AUDIO_LANG` / Jellyfin `AudioLanguagePreference`, and remember chosen audio language across TV episodes.
- **Real-Time Global Bilingual Subtitles**: Pair **any two ISO 639-2 languages** (`EN+VI`, `EN+ES`, `EN+FR`, `EN+JP`, `EN+KR`, `ZH+EN`, ...) with Smart-Snap alignment, optional soft-gold / italic styling, Forced/Bad/CAM filtering, release-group matching, and Clean SRT Proxy (auto-converts WebVTT/gzip and falls back cleanly on broken files).
- **Rich Cinema Experience**:
  - Auto-discovers dynamic shelves, search & localized metadata from **any** Stremio catalog addon (Cinemeta, TMDB Addon, TMDB Discover+)
  - HD cast & director portraits, character roles, YouTube trailers, per-season posters, landscape thumbs, and genre-matched *More Like This*
  - Native **Skip Intro / Recap / Credits** via TheIntroDB v2 (zero API key, 24h cached, 1.8s timeout)
  - True **Continue Watching**, **Next Up**, unplayed episode badges, cascading *Mark Season/Series Played*, silent **Next-Episode Pre-warm**, and **LRU + Stale-While-Revalidate** caching
- **Zero-Restart Control Hub & Smart Setup Diagnostics (`/<SECRET_TOKEN>/configure`, EN / VI)**:
  - Live status pills & actionable setup warnings (flags unreachable backend, missing Debrid URL, `/data` permission errors, single-language bilingual mismatch, weak token, or HTTP-only public URL with 1-click jump-to-fix).
  - Switch **Streaming Backend** (`stremio` / `torrserver` / `debrid`), paste **Debrid Addon URLs**, swap **Catalog Source** (English Cinemeta ↔ Vietnamese/Localized TMDB Discover+), toggle **Skip Intro** & **Single-URL Catalog Proxy**, and tune filters/subtitles — all tested live and saved to `/data/bridge-prefs.json` with **zero container restart**.

---

## Architecture

```text
iOS / tvOS / macOS / Android Clients
 ├── Swiftfin / Streamyfin / Infuse  ──►  https://cinebridge.yourdomain.com/jf
 └── Reelo / Vidi / Stremio / VLC    ──►  https://cinebridge.yourdomain.com/<SECRET_TOKEN>/manifest.json
                     │
                     ▼
    Reverse Proxy (Nginx / Caddy / Traefik / Synology DSM)
      HTTPS 443 -> HTTP 127.0.0.1:7000  (auto X-Accel-Buffering: no)
                     │
                     ▼
          CineBridge (Node 22 Alpine, ~40 MB RAM)
            ├── Parallel Torrent / Debrid Scrapers (Soft-Deadline + Circuit Breaker)
            ├── Multi-Source Subtitles + Real-Time Bilingual Merger + Clean SRT Proxy
            ├── Dynamic Catalog/Meta Store (SWR+LRU Cache) + Skip Intro (TheIntroDB v2)
            └── Pluggable Media Backend (HEAD + HTTP Range 206 + Instant Seek Abort):
                  • stremio/server (:11470)   [STREAM_BACKEND=stremio]
                  • TorrServer MatriX (:8090) [STREAM_BACKEND=torrserver]
                  • Debrid HTTPS / CDN        [STREAM_BACKEND=debrid]
```

---

## Choosing a Streaming Backend

| Backend | `STREAM_BACKEND` | Torrent Engine Needed? | Compose Template | Best For |
| --- | --- | --- | --- | --- |
| **Stremio Server** | `stremio` *(default)* | `stremio/server` | [`docker-compose.yml`](./docker-compose.yml) | Free P2P with proven EngineFS & disk cache |
| **TorrServer MatriX** | `torrserver` | `ghcr.io/yourok/torrserver` | [`examples/docker-compose.torrserver.yml`](./examples/docker-compose.torrserver.yml) | Ultra-light Go engine (~25 MB RAM) + live speed/peer Web UI |
| **Debrid / Direct HTTP** | `debrid` | **None (1 container)** | [`examples/docker-compose.debrid.yml`](./examples/docker-compose.debrid.yml) | Real-Debrid / TorBox / AllDebrid users wanting instant Swiftfin playback |

---

## System Requirements & Compatibility

> **No GPU & No Transcoding Required:** CineBridge streams original video/audio files via **Direct Play** (`ffmpeg` is not used). Even a low-power NAS, Raspberry Pi, or entry-level VPS can serve **4K Dolby Vision / HDR Remux** effortlessly — as long as your **client app** decodes the video natively.

### Quick Check: Can You Run CineBridge?
- **Server / Host:** Any machine running **Docker + Docker Compose** (`linux/amd64` or `linux/arm64`) — or **Node.js ≥ 20** (22 LTS recommended, zero `npm install`) for bare-metal runs.
- **HTTPS Domain:** Recommended/required for remote iOS/tvOS playback (Swiftfin, Streamyfin, Reelo, Vidi). Use Synology DSM Reverse Proxy, Caddy, Nginx, or Traefik.
- **Client App:** A Direct Play app (see compatibility table below). **Not meant for web browsers** (Chrome/Safari) that rely on server-side transcoding.
- **Account Model:** Multi-user profiles with **zero admin setup** — any user with the server password can type any profile name directly in Swiftfin to get their own isolated Continue Watching, Next Up, Favorites & preferences (and optionally set a private personal password).

### Minimum & Recommended Specs by Use Case

*(RAM values below refer to **free RAM available to containers**, excluding the host OS.)*

| Use Case | Backend / Mode | CPU | RAM (Min / Rec) | Disk Space (Min / Rec) | Server Bandwidth |
| --- | --- | --- | --- | --- | --- |
| **Ultra-Light Debrid** *(1–2 users, direct CDN)* | `debrid` + `direct` *(1 container)* | 1 vCPU *(any ARM64/x86_64)* | **128 MB** / 256 MB | **200 MB** / 500 MB | **~0 Mbps** *(JSON, subtitles & 256 KB probe only)* |
| **Debrid via Server Proxy** *(1–3 users, single IP)* | `debrid` + `proxy` *(1 container)* | 1 vCPU *(2 vCPU for multi-4K)* | **256 MB** / 512 MB | **200 MB** / 500 MB | Down & Up ≥ stream bitrate × active viewers |
| **Free P2P — RAM Cache** *(1–2 users, no SSD wear)* | `torrserver` *(2 containers)* | 1–2 cores | **512 MB** / 1–2 GB | **500 MB** / 1 GB | Down ≥ bitrate *(+ Up if remote `proxy`)* |
| **Free P2P — Disk Cache** *(1–2 users, default)* | `stremio` *(2 containers)* | 1–2 cores | **1 GB** / 2 GB | **5 GB** / 15–20 GB *(for 10 GB 4K cache)* | Down ≥ bitrate *(+ Up if remote `proxy`)* |
| **Bare-Metal (No Docker)** *(CineBridge only)* | `node src/server.js` | 1 core | **100 MB** / 256 MB | **50 MB** | Depends on backend/mode above |

> **Notes:**
> - **Low-RAM / ARM64 hosts** (e.g. Raspberry Pi 3/4, 512 MB–1 GB VPS): prefer `debrid` or `torrserver` (Go-based, lower RAM and lighter than `stremio/server`).
> - **Real-world hardware examples that run smoothly:** Synology DS220+ / DS720+ / DS920+ / DS923+ / DS423+, UGREEN/QNAP/TrueNAS/Unraid boxes, Raspberry Pi 3B+/4/5, Intel N100/J4125 Mini PCs, or a budget 1 vCPU / 1 GB VPS (Oracle Cloud Free Tier ARM, Hetzner, etc.).
> - **P2P tip:** For `stremio`/`torrserver`, playback speed depends on torrent seeders. If you live in a region with strict torrent monitoring, use a VPN or choose `debrid` mode.
> - **Debrid tip:** With `debrid` + `direct`, check your Debrid provider's concurrent-IP policy (e.g. Real-Debrid allows only 1 active IP at a time; `proxy` keeps traffic on your server's IP, while providers like TorBox allow flexible multi-IP sharing).

### Network Bandwidth Guide (per Concurrent Stream)

If you watch **away from home (4G/5G)** using `STREAM_MODE=proxy`, your home server/NAS must have enough **both download AND upload** bandwidth to relay the stream to your device.

| Video Quality | Typical Bitrate | Minimum Speed / Stream | Recommended Speed / Stream |
| --- | --- | --- | --- |
| **720p** | 2–5 Mbps | 8 Mbps | 10+ Mbps |
| **1080p** *(WEB-DL / BluRay)* | 6–15 Mbps | 20 Mbps | 30+ Mbps |
| **4K WEB-DL / DV / HDR** | 18–35 Mbps | 40 Mbps | 50+ Mbps |
| **4K BluRay Remux** *(50–80 GB)* | 55–110 Mbps | 100 Mbps | 150+ Mbps |

*(Tip: Create a separate pinned URL like `/jf/cfg:maxGb=5;sort=size` for cellular 4G/5G viewing or slow upload links.)*

### Client App Compatibility

| Status | Client App / Player | Experience |
| --- | --- | --- |
| ✅ **Recommended** | **Swiftfin** *(VLC player)*, **Streamyfin**, **Infuse** *(Direct Mode)*, **Reelo**, **Vidi**, **Stremio**, **VLC**, **Outplayer** | Full Direct Play (4K DV/HDR, multi-audio MKV/MP4 track switching, DTS/TrueHD/Atmos, bilingual SRT) |
| ⚠️ **Limited** | **Swiftfin** *(Native AVPlayer)* | Struggles with `.mkv` containers and DTS/TrueHD audio — switch to VLC player in Swiftfin |
| ❌ **Not Supported** | **Jellyfin Web** *(Chrome / Safari / Firefox)*, basic TV players without MKV/codec support | Cannot play unsupported MKV/audio codecs or switch muxed tracks because CineBridge does not transcode |

---

## Quick Start (Docker Compose)

### 1. Prepare `.env`

```bash
git clone https://github.com/ycodehub/CineBridge.git
cd CineBridge
cp .env.example .env

# Generate a strong 48-char secret token:
openssl rand -hex 24
```

Edit `.env` and set at least `SECRET_TOKEN` and `ADDON_PUBLIC_URL` (plus `PREFERRED_SUB_LANGS`, e.g. `eng`, `spa,eng`, `vie,eng`, `jpn,eng`).

### 2. Start Containers

```bash
# Default stack (Stremio Server + CineBridge)
docker compose up -d

# Or TorrServer stack:
docker compose -f examples/docker-compose.torrserver.yml up -d

# Or Single-Container Debrid mode:
docker compose -f examples/docker-compose.debrid.yml up -d
```

> **Synology DSM users:** Paste [`docker-compose.synology.yml`](./docker-compose.synology.yml) directly into **Container Manager → Project** (no SSH required), then configure the built-in DSM Reverse Proxy below.

### 3. Verify

```bash
curl -s http://127.0.0.1:7000/health
```

---

## Reverse Proxy Setup

Point HTTPS port `443` of your subdomain (e.g. `https://cinebridge.yourdomain.com`) to `http://127.0.0.1:7000`.

<details>
<summary><strong>Caddy</strong></summary>

```caddy
cinebridge.yourdomain.com {
    reverse_proxy 127.0.0.1:7000 {
        flush_interval -1
    }
}
```
</details>

<details>
<summary><strong>Nginx</strong></summary>

```nginx
server {
    listen 443 ssl http2;
    server_name cinebridge.yourdomain.com;

    location / {
        proxy_pass http://127.0.0.1:7000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_buffering off;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }
}
```
*(CineBridge also automatically emits `X-Accel-Buffering: no` on all video streams so Nginx / Synology DSM Reverse Proxy disables buffering without custom edits.)*
</details>

<details>
<summary><strong>Synology DSM Reverse Proxy</strong></summary>

Go to **Control Panel → Login Portal → Advanced → Reverse Proxy → Create**:
- **Source:** Protocol `HTTPS`, Hostname `cinebridge.yourdomain.com`, Port `443`
- **Destination:** Protocol `HTTP`, Hostname `127.0.0.1`, Port `7000`
- **Custom Header:** Click **Create → WebSocket** (`Upgrade` & `Connection`)
- **Advanced Settings:** Increase Proxy read/send timeouts to `3600` seconds

</details>

---

## Connecting Clients

### Configure Web UI (Recommended First Step)
Open **`https://cinebridge.yourdomain.com/<SECRET_TOKEN>/configure`** in any browser:
- Switch UI language (**EN / VI**)
- Choose resolutions, sorting, max size, subtitle languages, bilingual merge order & styling (`Soft Gold`, `Italic`, `Plain`)
- Click **Live Test (Inception)** to preview streams & subtitles
- Click **Save as Server Defaults** so connected apps update immediately!

### Swiftfin / Streamyfin / Infuse (Jellyfin Direct Mode)
1. Open **Swiftfin** (or Streamyfin / Infuse → Add Files → Jellyfin Direct Mode) → **Add Server**
2. **Server URL:** `https://cinebridge.yourdomain.com/jf`
   *(Optional: create profile-pinned URLs like `/jf/cfg:maxGb=5;sort=size` for cellular 4G/5G!)*
3. **Username:** Enter **any profile name** you want (e.g. `admin`, `Alex`, `Sam`, `Kids`) — a separate profile is created automatically on first sign-in! *(Supports switching profiles & setting an optional personal password inside Swiftfin Settings → Password.)*
4. **Password:** your `SECRET_TOKEN` *(or `JELLYFIN_PASSWORD` if set separately)*

### Reelo / Vidi / Stremio
Install the manifest URL:
```text
https://cinebridge.yourdomain.com/<SECRET_TOKEN>/manifest.json
```

---

## Key Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `SECRET_TOKEN` | *(required)* | Protects Stremio endpoints, `/configure`, and default Jellyfin password |
| `ADDON_PUBLIC_URL` | *(auto)* | Public HTTPS URL behind your reverse proxy |
| `STREAM_BACKEND` | `stremio` | `stremio` \| `torrserver` \| `debrid` |
| `STREAM_MODE` | `proxy` | `proxy` (recommended, single HTTPS domain) \| `direct` |
| `STREMIO_INTERNAL_URL` | `http://stremio-server:11470` | Internal URL for `stremio/server` |
| `TORRSERVER_URL` | `http://torrserver:8090` | Internal URL for TorrServer MatriX |
| `TORRENT_ADDONS` | *(empty)* | Extra / Debrid-configured Stremio stream addon manifest URLs (comma-separated) |
| `PREFERRED_AUDIO_LANG` | *(default)* | Preferred ISO 639-2 audio track for multi-audio files (e.g. `vie`, `eng`, `jpn`, `kor`; empty = container default) |
| `ENABLE_MEDIA_PROBE` | `true` | Probe real MKV/WebM & MP4/MOV headers via HTTP Range to expose all audio tracks |
| `MEDIA_PROBE_TIMEOUT_MS` | `3500` | Max timeout (ms) for container header probing before falling back to filename metadata |
| `PREFERRED_SUB_LANGS` | `eng` | ISO 639-2 codes (e.g. `eng`, `vie,eng`, `spa,eng`, `jpn,eng`, `fra,eng`) |
| `BILINGUAL_MODE` | `l2-l1` | `l2-l1` \| `l1-l2` \| `both` \| `off` (pairs first two languages in `PREFERRED_SUB_LANGS`) |
| `BILINGUAL_AUTO` | `none` | Auto-select subtitle on Play: `none` \| `<iso3>` \| `bi-l1` \| `bi-l2` |
| `BILINGUAL_STYLE` | `plain` | Bottom-line styling: `plain` \| `gold` \| `italic` \| `gold-italic` |
| `ENABLE_JELLYFIN_API` | `true` | Enable built-in Jellyfin 10.10 Virtual Server at `/jf` |
| `JELLYFIN_ALLOW_AUTO_PROFILES` | `true` | Auto-create separate user profiles on first Swiftfin sign-in (no admin needed) |
| `JELLYFIN_SHOW_PUBLIC_USERS` | `false` | Show clickable user profile cards on Swiftfin's Sign-In screen (`/Users/Public`) |
| `JELLYFIN_MAX_PROFILES` | `25` | Maximum number of user profiles allowed (1–100) |
| `JELLYFIN_CATALOG_URL` | Cinemeta | Any Stremio catalog/meta manifest URL (e.g. TMDB Addon, TMDB Discover+) |
| `ENABLE_SKIP_INTRO` | `true` | Fetch Intro/Recap/Credits segments from TheIntroDB v2 |
| `DATA_DIR` | `/data` *(if mounted)* | Persists live-saved defaults, Continue Watching, Next Up, Favorites & Settings |

See [`.env.example`](./.env.example) for the complete list.

---

## Development & Testing

```bash
# Requires Node.js >= 20 (22 LTS recommended) — zero npm install needed!
npm test
```

## License

MIT — see [LICENSE](./LICENSE).
