/**
 * Self-contained, bilingual (EN / VI), mobile-friendly Configuration UI for CineBridge:
 *   GET /<SECRET_TOKEN>/configure
 *   GET /<SECRET_TOKEN>/cfg:<params>/configure
 *
 * Zero external CDN/CSS/JS dependencies — loads instantaneously on LAN/4G/Safari iOS.
 */

import { APP_NAME, APP_VERSION } from "./config.js";
import { BUILTIN_TORRENT_PROVIDERS } from "./presets.js";

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderConfigurePage({
  config,
  prefs,
  addonPublicBase,
  secretToken,
  upstreamHealth = {},
}) {
  const initialState = {
    appName: config.addonName || APP_NAME,
    version: APP_VERSION,
    addonPublicBase,
    tokenEncoded: encodeURIComponent(secretToken),
    prefs,
    providers: BUILTIN_TORRENT_PROVIDERS.map((p) => ({
      id: p.id,
      label: p.label,
      description: p.description,
      descriptionVi: p.descriptionVi || p.description,
    })),
    streamBackend: config.streamBackend || "stremio",
    streamMode: config.streamMode,
    enableJellyfinApi: Boolean(config.enableJellyfinApi),
    jellyfinUsername: config.jellyfinUsername || "admin",
    hasPersistentDataDir: Boolean(config.jellyfinDataDir),
    upstreamHealth,
  };

  const safeJsonState = JSON.stringify(initialState).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>${escapeHtml(config.addonName || APP_NAME)} — Configure</title>
  <style>
    :root {
      --bg: #0b0e14;
      --card: #141923;
      --card-2: #1b2230;
      --border: #263043;
      --text: #eef2f8;
      --muted: #93a1b8;
      --accent: #6c7bff;
      --accent-2: #38d9e9;
      --ok: #34d399;
      --warn: #fbbf24;
      --radius: 14px;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 14px 48px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at top, #151c2e 0%, var(--bg) 55%);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap { max-width: 740px; margin: 0 auto; }
    header {
      display: flex; align-items: center; justify-content: space-between;
      gap: 12px; margin-bottom: 18px; flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand img { width: 42px; height: 42px; border-radius: 10px; flex-shrink: 0; }
    h1 { margin: 0; font-size: 22px; letter-spacing: -0.3px; }
    .header-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .badge {
      font-size: 12px; padding: 4px 10px; border-radius: 999px;
      background: rgba(108,123,255,0.16); color: #b9c2ff;
      border: 1px solid rgba(108,123,255,0.35);
    }
    .lang-toggle {
      display: inline-flex; border-radius: 999px; overflow: hidden;
      border: 1px solid var(--border); background: var(--card-2);
    }
    .lang-toggle button {
      padding: 4px 10px; font-size: 12px; font-weight: 600;
      background: transparent; color: var(--muted); border: none; cursor: pointer;
    }
    .lang-toggle button.active { background: var(--accent); color: #fff; }
    .subtitle { color: var(--muted); font-size: 13.5px; margin: 2px 0 0; }
    .card {
      background: var(--card); border: 1px solid var(--border);
      border-radius: var(--radius); padding: 16px 18px; margin-bottom: 14px;
    }
    .card h2 {
      margin: 0 0 12px; font-size: 15px; font-weight: 600;
      display: flex; align-items: center; gap: 8px;
    }
    .row { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; }
    label.field { display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--muted); }
    select, input[type="text"], input[type="number"] {
      width: 100%; padding: 10px 12px; border-radius: 10px;
      background: var(--card-2); color: var(--text);
      border: 1px solid var(--border); font-size: 14px; outline: none;
    }
    select:focus, input:focus { border-color: var(--accent); }
    .chips { display: flex; flex-wrap: wrap; gap: 8px; }
    .chip {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 8px 12px; border-radius: 10px; cursor: pointer;
      background: var(--card-2); border: 1px solid var(--border);
      font-size: 13.5px; user-select: none; transition: 0.15s;
    }
    .chip input { accent-color: var(--accent); width: 15px; height: 15px; margin: 0; }
    .chip.active {
      background: rgba(108,123,255,0.18);
      border-color: var(--accent); color: #fff;
    }
    .provider-list { display: flex; flex-direction: column; gap: 8px; }
    .provider {
      display: flex; align-items: flex-start; gap: 10px;
      padding: 10px 12px; border-radius: 10px;
      background: var(--card-2); border: 1px solid var(--border); cursor: pointer;
    }
    .provider input { margin-top: 3px; accent-color: var(--accent); width: 16px; height: 16px; }
    .provider strong { font-size: 14px; display: block; }
    .provider span { font-size: 12.5px; color: var(--muted); }
    .toggles { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; margin-top: 12px; }
    .toggle {
      display: flex; align-items: center; gap: 10px; cursor: pointer;
      padding: 9px 12px; border-radius: 10px;
      background: var(--card-2); border: 1px solid var(--border); font-size: 13.5px;
    }
    .toggle input { accent-color: var(--accent); width: 16px; height: 16px; }
    .url-label { font-size: 12px; color: var(--muted); margin: 0 0 4px; }
    .url-box {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12.5px; word-break: break-all;
      background: #090c12; border: 1px solid var(--border);
      padding: 11px 12px; border-radius: 10px; color: var(--accent-2);
      margin-bottom: 10px;
    }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; }
    button, a.btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      padding: 10px 15px; border-radius: 10px; font-size: 13.5px; font-weight: 600;
      cursor: pointer; text-decoration: none; border: none; transition: 0.15s;
    }
    .btn-primary { background: var(--accent); color: #fff; }
    .btn-primary:hover { filter: brightness(1.08); }
    .btn-secondary { background: var(--card-2); color: var(--text); border: 1px solid var(--border); }
    .btn-secondary:hover { border-color: var(--accent); }
    .btn-ghost { background: transparent; color: var(--muted); border: 1px dashed var(--border); }
    .toast { display: none; margin-top: 10px; font-size: 13px; color: var(--ok); }
    .preview {
      margin-top: 14px; display: none;
      background: #090c12; border: 1px solid var(--border);
      border-radius: 10px; padding: 12px; font-size: 13px;
    }
    .preview-item {
      padding: 8px 0; border-bottom: 1px solid rgba(255,255,255,0.06);
      display: grid; grid-template-columns: 110px 1fr; gap: 10px;
    }
    .preview-item:last-child { border-bottom: none; }
    .preview-name { color: #b9c2ff; font-weight: 600; white-space: pre-line; font-size: 12.5px; }
    .preview-title { color: var(--text); white-space: pre-line; font-size: 12.5px; }
    .sub-pills { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .sub-pill {
      font-size: 12px; padding: 3px 8px; border-radius: 8px;
      background: rgba(52,211,153,0.12); color: #a7f3d0;
      border: 1px solid rgba(52,211,153,0.3);
    }
    .hint { font-size: 12.5px; color: var(--muted); margin-top: 8px; }
    code { color: #c7d2fe; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="brand">
        <img src="/logo.svg" alt="${escapeHtml(config.addonName || APP_NAME)}" />
        <div>
          <h1>${escapeHtml(config.addonName || APP_NAME)}</h1>
          <p class="subtitle" data-i18n="subtitle"></p>
        </div>
      </div>
      <div class="header-right">
        <span class="badge">v${escapeHtml(APP_VERSION)} · ${escapeHtml(config.streamBackend)} · ${escapeHtml(config.streamMode)}</span>
        <div class="lang-toggle" role="group" aria-label="Language">
          <button type="button" id="langEnBtn">EN</button>
          <button type="button" id="langViBtn">VI</button>
        </div>
      </div>
    </header>

    <div class="card">
      <h2 data-i18n="sec1"></h2>
      <div class="chips" id="resChips">
        <label class="chip"><input type="checkbox" value="4k" /> 4K (2160p)</label>
        <label class="chip"><input type="checkbox" value="1080p" /> Full HD (1080p)</label>
        <label class="chip"><input type="checkbox" value="720p" /> HD (720p)</label>
        <label class="chip"><input type="checkbox" value="480p" /> SD (480p)</label>
        <label class="chip"><input type="checkbox" value="cam" /> CAM / TS</label>
      </div>
      <div class="row" style="margin-top: 14px;">
        <label class="field">
          <span data-i18n="sortLabel"></span>
          <select id="sortBy">
            <option value="balanced" data-i18n="sortBalanced"></option>
            <option value="quality" data-i18n="sortQuality"></option>
            <option value="speed" data-i18n="sortSpeed"></option>
            <option value="size" data-i18n="sortSize"></option>
          </select>
        </label>
        <label class="field">
          <span data-i18n="maxGbLabel"></span>
          <select id="maxSizeGb">
            <option value="0" data-i18n="gbUnlimited"></option>
            <option value="5" data-i18n="gb5"></option>
            <option value="10" data-i18n="gb10"></option>
            <option value="20" data-i18n="gb20"></option>
            <option value="40" data-i18n="gb40"></option>
          </select>
        </label>
        <label class="field">
          <span data-i18n="minSeedsLabel"></span>
          <select id="minSeeders">
            <option value="0" data-i18n="seeds0"></option>
            <option value="3">≥ 3</option>
            <option value="10">≥ 10</option>
            <option value="25">≥ 25</option>
          </select>
        </label>
        <label class="field">
          <span data-i18n="maxStreamsLabel"></span>
          <select id="maxStreams">
            <option value="15">15</option>
            <option value="25">25</option>
            <option value="30">30</option>
            <option value="50">50</option>
          </select>
        </label>
      </div>
      <div class="toggles">
        <label class="toggle"><input type="checkbox" id="excludeAv1" /> <span data-i18n="noAv1"></span></label>
        <label class="toggle"><input type="checkbox" id="fallbackOnEmpty" /> <span data-i18n="fbEmpty"></span></label>
      </div>
    </div>

    <div class="card">
      <h2 data-i18n="sec2"></h2>
      <div class="provider-list" id="providerList"></div>
      <p class="hint" data-i18n="sec2Hint"></p>
    </div>

    <div class="card">
      <h2 data-i18n="sec3"></h2>
      <div class="row">
        <label class="field">
          <span data-i18n="langsLabel"></span>
          <select id="subLangs">
            <option value="eng">English only (eng)</option>
            <option value="vie,eng">Vietnamese + English (vie, eng)</option>
            <option value="eng,vie">English + Vietnamese (eng, vie)</option>
            <option value="spa,eng">Spanish + English (spa, eng)</option>
            <option value="fra,eng">French + English (fra, eng)</option>
            <option value="deu,eng">German + English (deu, eng)</option>
            <option value="jpn,eng">Japanese + English (jpn, eng)</option>
            <option value="kor,eng">Korean + English (kor, eng)</option>
            <option value="zho,eng">Chinese + English (zho, eng)</option>
            <option value="por,eng">Portuguese + English (por, eng)</option>
            <option value="ita,eng">Italian + English (ita, eng)</option>
            <option value="vie">Vietnamese only (vie)</option>
            <option value="custom" data-i18n="langsCustomOpt"></option>
          </select>
        </label>
        <label class="field" id="customLangsWrap" style="display:none;">
          <span data-i18n="customLangsLabel"></span>
          <input type="text" id="customLangsInput" placeholder="e.g. tha,eng or rus,eng" />
        </label>
        <label class="field">
          <span data-i18n="subModeLabel"></span>
          <select id="subLabelMode">
            <option value="hybrid" data-i18n="subModeHybrid"></option>
            <option value="iso" data-i18n="subModeIso"></option>
            <option value="labeled" data-i18n="subModeLabeled"></option>
          </select>
        </label>
        <label class="field">
          <span data-i18n="biModeLabel"></span>
          <select id="bilingualMode">
            <option value="l2-l1" data-i18n="biL2L1"></option>
            <option value="l1-l2" data-i18n="biL1L2"></option>
            <option value="both" data-i18n="biBoth"></option>
            <option value="off" data-i18n="biOff"></option>
          </select>
        </label>
        <label class="field">
          <span data-i18n="biAutoLabel"></span>
          <select id="bilingualAuto">
            <option value="none" data-i18n="biAutoNone"></option>
            <option value="vie" data-i18n="biAutoVie"></option>
            <option value="eng" data-i18n="biAutoEng"></option>
            <option value="bi-l1" data-i18n="biAutoBi1"></option>
            <option value="bi-l2" data-i18n="biAutoBi2"></option>
          </select>
        </label>
        <label class="field">
          <span data-i18n="biStyleLabel"></span>
          <select id="bilingualStyle">
            <option value="plain" data-i18n="stylePlain"></option>
            <option value="gold" data-i18n="styleGold"></option>
            <option value="italic" data-i18n="styleItalic"></option>
            <option value="gold-italic" data-i18n="styleGoldItalic"></option>
          </select>
        </label>
        <label class="field">
          <span data-i18n="maxSubsLabel"></span>
          <select id="maxSubsPerLang">
            <option value="4">4</option>
            <option value="6">6</option>
            <option value="10">10</option>
          </select>
        </label>
        <label class="field">
          <span data-i18n="prefixLabel"></span>
          <input type="text" id="streamNamePrefix" maxlength="16" placeholder="[CB]" />
        </label>
      </div>
      <div class="toggles">
        <label class="toggle"><input type="checkbox" id="compactFormat" /> <span data-i18n="compactLbl"></span></label>
        <label class="toggle"><input type="checkbox" id="embedSubtitles" /> <span data-i18n="embedLbl"></span></label>
      </div>
    </div>

    <div class="card">
      <h2 data-i18n="sec4"></h2>
      <p class="url-label" data-i18n="stremioPinnedLbl"></p>
      <div class="url-box" id="manifestUrlBox"></div>
      <div class="actions">
        <button type="button" class="btn-primary" id="saveDefaultsBtn" data-i18n="saveBtn"></button>
        <button type="button" class="btn-secondary" id="copyBtn" data-i18n="copyStremioBtn"></button>
        <a class="btn btn-secondary" id="stremioInstallBtn" href="#" data-i18n="openStremioBtn"></a>
        <button type="button" class="btn-secondary" id="testBtn" data-i18n="testBtn"></button>
        <button type="button" class="btn-ghost" id="resetBtn" data-i18n="resetBtn"></button>
      </div>
      <div class="toast" id="toast"></div>
      <p class="hint" data-i18n="sec4Hint"></p>
      <div class="preview" id="previewBox"></div>
    </div>

    <div class="card" id="jfCard" style="display:none;">
      <h2 data-i18n="sec5"></h2>
      <p class="url-label" data-i18n="jfBaseLbl"></p>
      <div class="url-box" id="jfBaseUrlBox"></div>
      <p class="url-label" data-i18n="jfPinnedLbl"></p>
      <div class="url-box" id="jfUrlBox"></div>
      <div class="actions">
        <button type="button" class="btn-primary" id="copyJfBaseBtn" data-i18n="copyJfBaseBtn"></button>
        <button type="button" class="btn-secondary" id="copyJfBtn" data-i18n="copyJfPinnedBtn"></button>
      </div>
      <div class="toast" id="jfToast"></div>
      <p class="hint" id="jfHint"></p>
    </div>
  </div>

  <script>
    const STATE = ${safeJsonState};
    const p = STATE.prefs;

    const I18N = {
      en: {
        subtitle: "Self-hosted Stremio Addon & Jellyfin Virtual Server — filters, sources & real-time bilingual subtitles",
        sec1: "🎞️ 1. Quality Filters & Sorting",
        sortLabel: "Sort Priority",
        sortBalanced: "Balanced (Quality + Seeders)",
        sortQuality: "Best Quality (4K · DV/HDR · Remux)",
        sortSpeed: "Fastest / Most Seeders",
        sortSize: "Mobile 4G/5G Lite (Healthy Seeds + Small Size)",
        maxGbLabel: "Max File Size",
        gbUnlimited: "Unlimited",
        gb5: "≤ 5 GB (Ultra-lite for 4G)",
        gb10: "≤ 10 GB (Compact)",
        gb20: "≤ 20 GB (Smooth 4K)",
        gb40: "≤ 40 GB (Exclude huge Remux)",
        minSeedsLabel: "Minimum Seeders",
        seeds0: "Any (0-seed pushed to bottom)",
        maxStreamsLabel: "Max Streams",
        noAv1: "Hide AV1 codec (older devices)",
        fbEmpty: "Relax filters automatically if 0 streams match",
        sec2: "🌐 2. Parallel Torrent Scrapers",
        sec2Hint: "Protected by Soft-Deadline (1.2s grace after first responder) & Circuit Breaker so slow/down scrapers never stall playback.",
        sec3: "💬 3. Subtitles, Auto-Select & Real-Time Bilingual Merge",
        langsLabel: "Subtitle Languages (1st, 2nd)",
        langsCustomOpt: "Custom ISO 639-2 codes...",
        customLangsLabel: "Custom codes (comma-separated, e.g. tha,eng)",
        subModeLabel: "Subtitle Label Style (text-only)",
        subModeHybrid: "App Auto-Select (#1 ISO, #2+ labeled)",
        subModeIso: "Pure ISO 639-2 (eng, vie, spa...)",
        subModeLabeled: "All labeled with source & order",
        biModeLabel: "Bilingual Merge Order (pairs 1st & 2nd language)",
        biL2L1: "2nd Lang Top · 1st Lang Bottom (e.g. EN+VI, EN+ES)",
        biL1L2: "1st Lang Top · 2nd Lang Bottom (e.g. VI+EN, ES+EN)",
        biBoth: "Both Directions",
        biOff: "Disabled",
        biAutoLabel: "Auto-Select Default Subtitle on Play",
        biAutoNone: "Off (manual select / client app default)",
        biAutoVie: "Auto-select Monolingual Vietnamese (Swiftfin)",
        biAutoEng: "Auto-select Monolingual English (Swiftfin)",
        biAutoBi1: "Auto-select Bilingual (Swiftfin & when client prefers 1st lang)",
        biAutoBi2: "Auto-select Bilingual (Swiftfin & when client prefers 2nd lang)",
        biStyleLabel: "Bilingual Bottom-Line Style",
        stylePlain: "Plain (same font on both lines)",
        styleGold: "Soft Gold (#FFE082 — easiest to scan, recommended)",
        styleItalic: "Italic bottom line",
        styleGoldItalic: "Soft Gold + Italic",
        maxSubsLabel: "Max Subtitles / Language",
        prefixLabel: "Stream Name Prefix",
        compactLbl: "Compact 2-line stream display",
        embedLbl: "Embed subtitles inside every stream",
        sec4: "🚀 4. Save Defaults or Install in Stremio / Reelo / Vidi",
        stremioPinnedLbl: "Stremio / Reelo Manifest URL (with pinned config):",
        saveBtn: "💾 Save as Server Defaults (Swiftfin & Reelo)",
        copyStremioBtn: "📋 Copy Manifest URL",
        openStremioBtn: "⚡ Open in Stremio",
        testBtn: "🧪 Live Test (Inception)",
        resetBtn: "↺ Reset",
        sec4Hint: "Click <strong>Save as Server Defaults</strong> to apply changes immediately to your base <code>/jf</code> (Swiftfin) and <code>/&lt;TOKEN&gt;/manifest.json</code> URLs without re-adding the server.",
        sec5: "📺 5. Connect Swiftfin / Streamyfin / Infuse (Jellyfin API)",
        jfBaseLbl: "Recommended Base Server URL (auto-tracks your Saved Defaults):",
        jfPinnedLbl: "Or Profile-Pinned Server URL (e.g. separate 4G ≤5GB profile):",
        copyJfBaseBtn: "📋 Copy Base /jf URL (Recommended)",
        copyJfPinnedBtn: "📋 Copy Pinned /jf/cfg URL",
        jfHintHtml: (u) => \`Open <strong>Swiftfin</strong> (or Streamyfin / Infuse Direct Mode) → <strong>Add Server</strong> → paste the URL above.<br />• <strong>Username:</strong> <code>\${u}</code> &nbsp;|&nbsp; <strong>Password:</strong> your <code>SECRET_TOKEN</code> (or <code>JELLYFIN_PASSWORD</code>).\`,
        savedDisk: "✅ Saved as server defaults on disk! Swiftfin (/jf) and Reelo now use these settings immediately.",
        savedRam: "✅ Applied in server memory! Mount a writable /data volume to persist across container restarts.",
        savedErr: (e) => \`⚠️ Applied in RAM, but failed writing to /data (\${e}). Ensure container user (UID 1000) has write permission or set user: "PUID:PGID" in Compose.\`,
        copiedManifest: "✅ Manifest URL copied!",
        copiedJf: "✅ Jellyfin Server URL copied! Paste into Swiftfin / Streamyfin → Add Server.",
        copyFail: "Please copy the URL from the box above manually.",
        testing: "⏳ Querying live scrapers & subtitles for <strong>Inception (tt1375666)</strong>...",
        testedOk: (ms, sc, subc) => \`✅ Done in <strong>\${ms}ms</strong> — Returned <strong>\${sc} streams</strong> &amp; <strong>\${subc} subtitles</strong> (top 6 shown):\`,
      },
      vi: {
        subtitle: "Cầu nối Stremio & Jellyfin Virtual Server tự host — bộ lọc, đa nguồn & phụ đề song ngữ thời gian thực",
        sec1: "🎞️ 1. Lọc độ phân giải & Chất lượng",
        sortLabel: "Cách sắp xếp ưu tiên",
        sortBalanced: "Cân bằng (Chất lượng + Seeder)",
        sortQuality: "Ưu tiên Chất lượng cao nhất (4K · DV/HDR · Remux)",
        sortSpeed: "Ưu tiên Tốc độ / Nhiều Seeder nhất",
        sortSize: "Ưu tiên Nhẹ cho 4G/5G (Seeder tốt + Dung lượng nhỏ)",
        maxGbLabel: "Giới hạn dung lượng tối đa",
        gbUnlimited: "Không giới hạn",
        gb5: "≤ 5 GB (siêu nhẹ cho 4G)",
        gb10: "≤ 10 GB (gọn cho 4G/5G)",
        gb20: "≤ 20 GB (4K mượt)",
        gb40: "≤ 40 GB (chặn Remux quá nặng)",
        minSeedsLabel: "Seeder tối thiểu",
        seeds0: "Tất cả (tự đẩy 0 seed xuống cuối)",
        maxStreamsLabel: "Số link tối đa hiển thị",
        noAv1: "Ẩn codec AV1 (cho thiết bị đời cũ)",
        fbEmpty: "Tự nới lỏng nếu phim không có độ phân giải đã chọn",
        sec2: "🌐 2. Nguồn Torrent quét song song",
        sec2Hint: "Bảo vệ bằng Soft-Deadline (không chờ nguồn chậm quá 1.2s sau nguồn đầu) & Circuit Breaker tự ngắt nguồn lỗi để luôn trả link nhanh.",
        sec3: "💬 3. Phụ đề, Tự bật mặc định & Ghép Song ngữ",
        langsLabel: "Ngôn ngữ phụ đề ưu tiên (Chính, Phụ)",
        langsCustomOpt: "Nhập mã ISO 639-2 tùy chỉnh...",
        customLangsLabel: "Mã ngôn ngữ (cách bởi dấu phẩy, vd: tha,eng)",
        subModeLabel: "Kiểu nhãn phụ đề (chỉ chữ, không cờ)",
        subModeHybrid: "Tự chọn theo App (#1 ISO, #2+ hiện chữ & nguồn)",
        subModeIso: "Chuẩn ISO hoàn toàn (vie, eng, spa...)",
        subModeLabeled: "Tất cả hiện chữ + thứ tự + nguồn",
        biModeLabel: "Chiều ghép Song ngữ (ghép ngôn ngữ 1 & 2)",
        biL2L1: "Ngôn ngữ 2 trên · Ngôn ngữ 1 dưới (vd EN+VI)",
        biL1L2: "Ngôn ngữ 1 trên · Ngôn ngữ 2 dưới (vd VI+EN)",
        biBoth: "Cả hai chiều",
        biOff: "Tắt song ngữ",
        biAutoLabel: "Tự động bật phụ đề mặc định khi vào phim",
        biAutoNone: "Không tự bật (chọn tay trong trình phát / theo App)",
        biAutoVie: "Tự bật đơn ngữ Tiếng Việt (Swiftfin)",
        biAutoEng: "Tự bật đơn ngữ Tiếng Anh (Swiftfin)",
        biAutoBi1: "Tự bật Song ngữ (Swiftfin & khi App ưu tiên ngôn ngữ 1)",
        biAutoBi2: "Tự bật Song ngữ (Swiftfin & khi App ưu tiên ngôn ngữ 2)",
        biStyleLabel: "Kiểu hiển thị dòng dưới phụ đề Song ngữ",
        stylePlain: "Tự nhiên (2 dòng cùng kiểu chữ)",
        styleGold: "Dòng dưới màu vàng nhạt (#FFE082 · khuyên dùng)",
        styleItalic: "Dòng dưới in nghiêng",
        styleGoldItalic: "Dòng dưới vàng nhạt + in nghiêng",
        maxSubsLabel: "Số bản phụ đề / ngôn ngữ",
        prefixLabel: "Nhãn đầu tên link",
        compactLbl: "Hiển thị tên link gọn 2 dòng",
        embedLbl: "Nhúng phụ đề trực tiếp vào từng link",
        sec4: "🚀 4. Lưu mặc định hoặc Cài vào Stremio / Reelo / Vidi",
        stremioPinnedLbl: "Stremio / Reelo Manifest URL (gắn sẵn cấu hình):",
        saveBtn: "💾 Lưu làm mặc định (Swiftfin & Reelo)",
        copyStremioBtn: "📋 Copy Manifest URL",
        openStremioBtn: "⚡ Mở trong Stremio",
        testBtn: "🧪 Test thử (Inception)",
        resetBtn: "↺ Mặc định",
        sec4Hint: "Bấm <strong>Lưu làm mặc định</strong> để áp dụng ngay cho link gốc <code>/jf</code> (Swiftfin) &amp; Reelo mà <strong>không cần gắn lại Server</strong>.",
        sec5: "📺 5. Kết nối Swiftfin / Streamyfin / Infuse (Jellyfin API)",
        jfBaseLbl: "URL Server gốc khuyên dùng (tự cập nhật theo nút Lưu mặc định):",
        jfPinnedLbl: "Hoặc URL khóa cấu hình riêng (vd tạo thêm hồ sơ 4G ≤5GB):",
        copyJfBaseBtn: "📋 Copy URL /jf gốc (Khuyên dùng)",
        copyJfPinnedBtn: "📋 Copy URL /jf/cfg khóa cấu hình",
        jfHintHtml: (u) => \`Mở <strong>Swiftfin</strong> (hoặc Streamyfin / Infuse Direct Mode) → <strong>Add Server</strong> → dán URL trên.<br />• <strong>Username:</strong> <code>\${u}</code> &nbsp;|&nbsp; <strong>Password:</strong> <code>SECRET_TOKEN</code> của bạn (hoặc <code>JELLYFIN_PASSWORD</code>).\`,
        savedDisk: "✅ Đã lưu cấu hình mặc định xuống ổ đĩa! Swiftfin (/jf) và Reelo áp dụng ngay lập tức.",
        savedRam: "✅ Đã áp dụng tạm vào RAM! Gắn volume /data có quyền ghi để giữ qua các lần restart.",
        savedErr: (e) => \`⚠️ Đã áp dụng tạm vào RAM nhưng KHÔNG ghi được xuống /data (\${e}). Hãy cấp quyền ghi cho UID 1000 hoặc đặt user: "1026:100" trong Compose.\`,
        copiedManifest: "✅ Đã copy Manifest URL!",
        copiedJf: "✅ Đã copy Jellyfin Server URL! Dán vào Swiftfin / Streamyfin → Add Server.",
        copyFail: "Hãy copy thủ công đường dẫn trong khung trên.",
        testing: "⏳ Đang quét thử nguồn phát & phụ đề cho <strong>Inception (tt1375666)</strong>...",
        testedOk: (ms, sc, subc) => \`✅ Xong trong <strong>\${ms}ms</strong> — Trả về <strong>\${sc} link</strong> &amp; <strong>\${subc} phụ đề</strong> (6 link đầu):\`,
      },
    };

    let currentLang = (() => {
      try {
        const saved = localStorage.getItem("cb_ui_lang");
        if (saved === "en" || saved === "vi") return saved;
      } catch {}
      return (navigator.language || "").toLowerCase().startsWith("vi") ? "vi" : "en";
    })();

    function renderProviders() {
      const el = document.getElementById("providerList");
      const checkedSet = new Set(
        el.children.length
          ? [...el.querySelectorAll('input[name="src"]:checked')].map((i) => i.value)
          : p.sources
      );
      el.innerHTML = "";
      STATE.providers.forEach((prov) => {
        const lbl = document.createElement("label");
        lbl.className = "provider";
        const checked = checkedSet.has(prov.id) ? "checked" : "";
        const desc = currentLang === "vi" ? prov.descriptionVi : prov.description;
        lbl.innerHTML = \`<input type="checkbox" name="src" value="\${prov.id}" \${checked} />
          <div><strong>\${prov.label}</strong><span>\${desc}</span></div>\`;
        lbl.querySelector("input").addEventListener("change", updateUrls);
        el.appendChild(lbl);
      });
    }

    function applyI18n() {
      const dict = I18N[currentLang] || I18N.en;
      document.documentElement.lang = currentLang;
      document.getElementById("langEnBtn").classList.toggle("active", currentLang === "en");
      document.getElementById("langViBtn").classList.toggle("active", currentLang === "vi");
      document.querySelectorAll("[data-i18n]").forEach((el) => {
        const key = el.getAttribute("data-i18n");
        if (dict[key] !== undefined) {
          if (key.endsWith("Hint")) el.innerHTML = dict[key];
          else el.textContent = dict[key];
        }
      });
      document.getElementById("jfHint").innerHTML = dict.jfHintHtml(STATE.jellyfinUsername || "admin");
      renderProviders();
    }

    document.getElementById("langEnBtn").addEventListener("click", () => {
      currentLang = "en";
      try { localStorage.setItem("cb_ui_lang", "en"); } catch {}
      applyI18n();
    });
    document.getElementById("langViBtn").addEventListener("click", () => {
      currentLang = "vi";
      try { localStorage.setItem("cb_ui_lang", "vi"); } catch {}
      applyI18n();
    });

    // Hydrate form inputs
    document.querySelectorAll("#resChips input").forEach((el) => {
      el.checked = p.resolutions.includes(el.value);
      el.parentElement.classList.toggle("active", el.checked);
    });
    document.getElementById("sortBy").value = p.sortBy;
    document.getElementById("maxSizeGb").value = String(p.maxSizeGb || 0);
    document.getElementById("minSeeders").value = String(p.minSeeders || 0);
    document.getElementById("maxStreams").value = String(p.maxStreams || 30);
    document.getElementById("excludeAv1").checked = Boolean(p.excludeAv1);
    document.getElementById("fallbackOnEmpty").checked = p.fallbackOnEmpty !== false;

    const langVal = (p.subLangs || ["eng"]).join(",");
    const langSel = document.getElementById("subLangs");
    const customWrap = document.getElementById("customLangsWrap");
    const customInput = document.getElementById("customLangsInput");
    if ([...langSel.options].some((o) => o.value === langVal)) {
      langSel.value = langVal;
    } else {
      langSel.value = "custom";
      customWrap.style.display = "flex";
      customInput.value = langVal;
    }
    langSel.addEventListener("change", () => {
      customWrap.style.display = langSel.value === "custom" ? "flex" : "none";
      updateUrls();
    });

    document.getElementById("subLabelMode").value = p.subLabelMode || "hybrid";
    const normBiMode = p.bilingualMode === "en-vi" ? "l2-l1" : p.bilingualMode === "vi-en" ? "l1-l2" : (p.bilingualMode || "l2-l1");
    document.getElementById("bilingualMode").value = normBiMode;
    const normBiAuto = p.bilingualAuto === "vi" ? "bi-l1" : p.bilingualAuto === "en" ? "bi-l2" : (p.bilingualAuto || "none");
    const biAutoEl = document.getElementById("bilingualAuto");
    if ([...biAutoEl.options].some((o) => o.value === normBiAuto)) biAutoEl.value = normBiAuto;
    document.getElementById("bilingualStyle").value = p.bilingualStyle || "plain";
    document.getElementById("maxSubsPerLang").value = String(p.maxSubsPerLang || 6);
    document.getElementById("streamNamePrefix").value = p.streamNamePrefix || "";
    document.getElementById("compactFormat").checked = p.compactFormat !== false;
    document.getElementById("embedSubtitles").checked = p.embedSubtitles !== false;

    function getActiveLangsValue() {
      if (langSel.value === "custom") {
        const cleaned = customInput.value.toLowerCase().replace(/[^a-z,]/g, "").replace(/,+/g, ",").replace(/^,|,$/g, "");
        return cleaned || "eng";
      }
      return langSel.value;
    }

    function buildConfigSegment() {
      const res = [...document.querySelectorAll("#resChips input:checked")].map((i) => i.value);
      const src = [...document.querySelectorAll('input[name="src"]:checked')].map((i) => i.value);
      const parts = [
        "res=" + (res.length ? res.join(",") : "4k,1080p,720p,480p"),
        "sort=" + document.getElementById("sortBy").value,
        "maxGb=" + document.getElementById("maxSizeGb").value,
        "minSeeds=" + document.getElementById("minSeeders").value,
        "max=" + document.getElementById("maxStreams").value,
        "noAv1=" + (document.getElementById("excludeAv1").checked ? "1" : "0"),
        "fb=" + (document.getElementById("fallbackOnEmpty").checked ? "1" : "0"),
        "src=" + (src.length ? src.join(",") : "torrentio"),
        "langs=" + getActiveLangsValue(),
        "subMode=" + document.getElementById("subLabelMode").value,
        "bi=" + document.getElementById("bilingualMode").value,
        "biAuto=" + document.getElementById("bilingualAuto").value,
        "biStyle=" + document.getElementById("bilingualStyle").value,
        "maxSubs=" + document.getElementById("maxSubsPerLang").value,
        "embedSubs=" + (document.getElementById("embedSubtitles").checked ? "1" : "0"),
        "compact=" + (document.getElementById("compactFormat").checked ? "1" : "0"),
      ];
      const prefix = document.getElementById("streamNamePrefix").value.replace(/[;=]/g, "").trim();
      if (prefix) {
        parts.push("prefix=" + encodeURIComponent(prefix));
      }
      return "cfg:" + parts.join(";");
    }

    function updateUrls() {
      document.querySelectorAll("#resChips input").forEach((el) => {
        el.parentElement.classList.toggle("active", el.checked);
      });
      const seg = buildConfigSegment();
      const basePath = \`\${STATE.addonPublicBase}/\${STATE.tokenEncoded}/\${seg}\`;
      const manifestUrl = \`\${basePath}/manifest.json\`;
      document.getElementById("manifestUrlBox").textContent = manifestUrl;
      document.getElementById("stremioInstallBtn").href = manifestUrl.replace(/^https?:\\/\\//, "stremio://");
      if (STATE.enableJellyfinApi) {
        document.getElementById("jfCard").style.display = "block";
        document.getElementById("jfBaseUrlBox").textContent = \`\${STATE.addonPublicBase}/jf\`;
        document.getElementById("jfUrlBox").textContent = \`\${STATE.addonPublicBase}/jf/\${seg}\`;
      }
      return { basePath, manifestUrl };
    }

    async function copyBoxText(boxId, toastId, okMsg) {
      const txt = document.getElementById(boxId).textContent;
      const toast = document.getElementById(toastId);
      try {
        await navigator.clipboard.writeText(txt);
        toast.style.color = "var(--ok)";
        toast.textContent = okMsg;
      } catch {
        toast.style.color = "var(--warn)";
        toast.textContent = (I18N[currentLang] || I18N.en).copyFail;
      }
      toast.style.display = "block";
    }

    document.getElementById("copyJfBaseBtn").addEventListener("click", () => {
      copyBoxText("jfBaseUrlBox", "jfToast", (I18N[currentLang] || I18N.en).copiedJf);
    });
    document.getElementById("copyJfBtn").addEventListener("click", () => {
      copyBoxText("jfUrlBox", "jfToast", (I18N[currentLang] || I18N.en).copiedJf);
    });
    document.getElementById("copyBtn").addEventListener("click", () => {
      updateUrls();
      copyBoxText("manifestUrlBox", "toast", (I18N[currentLang] || I18N.en).copiedManifest);
    });

    document.querySelectorAll("input, select").forEach((el) => {
      el.addEventListener("change", updateUrls);
      el.addEventListener("input", updateUrls);
    });

    document.getElementById("saveDefaultsBtn").addEventListener("click", async () => {
      const seg = buildConfigSegment();
      const toast = document.getElementById("toast");
      const dict = I18N[currentLang] || I18N.en;
      try {
        const res = await fetch(\`\${STATE.addonPublicBase}/\${STATE.tokenEncoded}/api/save-defaults\`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cfgSegment: seg }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "HTTP " + res.status);
        if (data.persistedToDisk) {
          toast.style.color = "var(--ok)";
          toast.textContent = dict.savedDisk;
        } else if (data.diskError) {
          toast.style.color = "var(--warn)";
          toast.textContent = dict.savedErr(data.diskError);
        } else {
          toast.style.color = "var(--ok)";
          toast.textContent = dict.savedRam;
        }
      } catch (err) {
        toast.style.color = "#f87171";
        toast.textContent = "❌ " + err.message;
      }
      toast.style.display = "block";
    });

    document.getElementById("resetBtn").addEventListener("click", () => {
      window.location.href = \`\${STATE.addonPublicBase}/\${STATE.tokenEncoded}/configure\`;
    });

    document.getElementById("testBtn").addEventListener("click", async () => {
      const { basePath } = updateUrls();
      const dict = I18N[currentLang] || I18N.en;
      const box = document.getElementById("previewBox");
      box.style.display = "block";
      box.innerHTML = dict.testing;
      const t0 = performance.now();
      try {
        const [sRes, subRes] = await Promise.all([
          fetch(\`\${basePath}/stream/movie/tt1375666.json\`),
          fetch(\`\${basePath}/subtitles/movie/tt1375666.json\`),
        ]);
        const sData = await sRes.json();
        const subData = await subRes.json();
        const ms = Math.round(performance.now() - t0);
        const topStreams = (sData.streams || []).slice(0, 6);
        const subs = (subData.subtitles || []).slice(0, 12);
        let html = \`<div style="color:#34d399;margin-bottom:8px;">\${dict.testedOk(ms, (sData.streams || []).length, (subData.subtitles || []).length)}</div>\`;
        for (const s of topStreams) {
          html += \`<div class="preview-item"><div class="preview-name"></div><div class="preview-title"></div></div>\`;
        }
        html += \`<div class="sub-pills">\${subs.map(() => '<span class="sub-pill"></span>').join("")}</div>\`;
        box.innerHTML = html;
        const items = box.querySelectorAll(".preview-item");
        topStreams.forEach((s, i) => {
          items[i].querySelector(".preview-name").textContent = s.name || "";
          items[i].querySelector(".preview-title").textContent = s.title || "";
        });
        const pills = box.querySelectorAll(".sub-pill");
        subs.forEach((sub, i) => {
          pills[i].textContent = sub.lang || sub.id;
        });
      } catch (err) {
        box.innerHTML = \`<div style="color:#f87171;">❌ \${err.message}</div>\`;
      }
    });

    applyI18n();
    updateUrls();
  </script>
</body>
</html>`;
}
