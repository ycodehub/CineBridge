/**
 * Interactive Bilingual (EN / VI) Zero-Restart Control Panel served at
 * `GET /<SECRET_TOKEN>/configure` (and `GET /<SECRET_TOKEN>/cfg:.../configure`).
 *
 * Zero external assets or CDN dependencies — works completely offline on LAN/NAS.
 */

import { APP_NAME, APP_VERSION } from "./config.js";
import { BUILTIN_TORRENT_PROVIDERS, DEFAULT_CINEMETA_URL, getServerSettings } from "./presets.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderConfigurePage({
  config,
  prefs,
  serverSettings = null,
  initialDiagnostics = null,
  addonPublicBase,
  secretToken,
  upstreamHealth = {},
  profiles = [],
}) {
  const safeServerSettings = serverSettings || getServerSettings(config);
  const providers = BUILTIN_TORRENT_PROVIDERS.map((p) => {
    const health = upstreamHealth[p.url] || { state: "closed", failures: 0 };
    return {
      id: p.id,
      label: p.label,
      description: p.description,
      descriptionVi: p.descriptionVi || p.description,
      healthState: health.state,
    };
  });

  const initialState = {
    addonPublicBase,
    tokenEncoded: encodeURIComponent(secretToken),
    appVersion: APP_VERSION,
    defaultCinemetaUrl: DEFAULT_CINEMETA_URL,
    jellyfinEnabled: Boolean(config.enableJellyfinApi),
    jellyfinUsername: config.jellyfinUsername || "admin",
    jellyfinCustomPassword: Boolean(config.jellyfinPassword),
    dataDirConfigured: Boolean(config.jellyfinDataDir),
    prefs,
    serverSettings: safeServerSettings,
    initialDiagnostics,
    providers,
    profiles: Array.isArray(profiles) ? profiles : [],
  };

  const safeJsonState = JSON.stringify(initialState).replace(/</g, "\\u003c");
  const titleBrand = config.addonName || APP_NAME;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>${escapeHtml(titleBrand)} — Control Hub</title>
  <style>
    :root {
      --bg: #0b0f19;
      --card: #121827;
      --card-2: #172033;
      --border: #253049;
      --text: #e6ecff;
      --muted: #8f9bb8;
      --accent: #6c7bff;
      --accent-2: #38d9e9;
      --ok: #2ecc71;
      --warn: #f1c40f;
      --danger: #e74c3c;
      --info: #4aa3ff;
      --radius: 14px;
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at top right, #171e38 0%, var(--bg) 55%);
      color: var(--text);
      line-height: 1.5;
      padding: 20px 14px 92px;
    }
    .wrap { max-width: 960px; margin: 0 auto; }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 16px;
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand img { width: 44px; height: 44px; border-radius: 11px; flex-shrink: 0; }
    h1 {
      margin: 0;
      font-size: 1.45rem;
      background: linear-gradient(90deg, #fff, var(--accent-2));
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .subtitle { color: var(--muted); font-size: 0.88rem; margin: 2px 0 0; }
    .header-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: rgba(108, 123, 255, 0.14);
      border: 1px solid rgba(108, 123, 255, 0.35);
      color: #c8d0ff;
      padding: 5px 11px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 600;
    }
    .lang-toggle {
      display: inline-flex;
      background: var(--card-2);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 2px;
      gap: 2px;
    }
    .lang-toggle button {
      border: none;
      background: transparent;
      color: var(--muted);
      font-size: 0.76rem;
      font-weight: 700;
      padding: 4px 10px;
      border-radius: 999px;
      cursor: pointer;
    }
    .lang-toggle button.active {
      background: var(--accent);
      color: #fff;
    }

    /* Status strip */
    .status-strip {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-bottom: 14px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 6px 12px;
      border-radius: 999px;
      font-size: 0.8rem;
      font-weight: 600;
      background: var(--card);
      border: 1px solid var(--border);
      color: var(--text);
    }
    .pill .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--muted);
      flex-shrink: 0;
    }
    .pill.ok { border-color: rgba(46, 204, 113, 0.45); background: rgba(46, 204, 113, 0.08); }
    .pill.ok .dot { background: var(--ok); box-shadow: 0 0 8px rgba(46, 204, 113, 0.65); }
    .pill.warn { border-color: rgba(241, 196, 15, 0.45); background: rgba(241, 196, 15, 0.08); }
    .pill.warn .dot { background: var(--warn); }
    .pill.error { border-color: rgba(231, 76, 60, 0.55); background: rgba(231, 76, 60, 0.1); }
    .pill.error .dot { background: var(--danger); box-shadow: 0 0 8px rgba(231, 76, 60, 0.65); }
    .pill-refresh {
      margin-left: auto;
      padding: 6px 11px;
      font-size: 0.78rem;
      border-radius: 999px;
      background: var(--card-2);
      border: 1px solid var(--border);
      color: var(--muted);
      cursor: pointer;
    }
    .pill-refresh:hover { color: var(--text); border-color: var(--accent); }

    /* Diagnostics alert panel */
    .diag-panel {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-bottom: 16px;
    }
    .diag-item {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 13px;
      border-radius: 12px;
      font-size: 0.85rem;
      border: 1px solid var(--border);
      background: var(--card);
    }
    .diag-item.error {
      border-color: rgba(231, 76, 60, 0.55);
      background: rgba(231, 76, 60, 0.11);
      color: #ffd5d0;
    }
    .diag-item.warn {
      border-color: rgba(241, 196, 15, 0.45);
      background: rgba(241, 196, 15, 0.09);
      color: #fff2bf;
    }
    .diag-item.info {
      border-color: rgba(74, 163, 255, 0.38);
      background: rgba(74, 163, 255, 0.08);
      color: #cfe6ff;
    }
    .diag-item.ok {
      border-color: rgba(46, 204, 113, 0.45);
      background: rgba(46, 204, 113, 0.09);
      color: #ccf7dc;
    }
    .diag-body { display: flex; gap: 8px; align-items: flex-start; }
    .diag-icon { flex-shrink: 0; font-size: 0.95rem; line-height: 1.4; }
    .diag-jump {
      flex-shrink: 0;
      font-size: 0.76rem;
      font-weight: 700;
      padding: 4px 10px;
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.08);
      color: #fff;
      border: 1px solid rgba(255, 255, 255, 0.15);
      cursor: pointer;
      white-space: nowrap;
    }
    .diag-jump:hover { background: rgba(255, 255, 255, 0.16); }

    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px;
      margin-bottom: 14px;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28);
      transition: border-color 0.25s, box-shadow 0.25s;
    }
    .card.highlight {
      border-color: var(--accent-2);
      box-shadow: 0 0 0 2px rgba(56, 217, 233, 0.35), 0 8px 28px rgba(0, 0, 0, 0.35);
    }
    .card h2 {
      margin: 0 0 12px;
      font-size: 1.02rem;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .backend-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 10px;
      margin-bottom: 14px;
    }
    @media (max-width: 720px) {
      .backend-grid { grid-template-columns: 1fr; }
    }
    .backend-opt {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 12px 13px;
      border-radius: 12px;
      background: var(--card-2);
      border: 1.5px solid var(--border);
      cursor: pointer;
      user-select: none;
      transition: all 0.15s;
    }
    .backend-opt input { display: none; }
    .backend-opt .b-title { font-weight: 700; font-size: 0.92rem; display: flex; align-items: center; gap: 6px; }
    .backend-opt .b-desc { font-size: 0.78rem; color: var(--muted); }
    .backend-opt.active {
      border-color: var(--accent);
      background: rgba(108, 123, 255, 0.15);
      box-shadow: 0 0 0 1px rgba(108, 123, 255, 0.35);
    }
    .backend-opt.active .b-title { color: #fff; }

    .row {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 12px;
    }
    .row-2 {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 14px;
    }
    @media (max-width: 760px) {
      .row-2 { grid-template-columns: 1fr; }
    }
    label.field {
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 0.85rem;
      color: var(--muted);
    }
    label.field.full { grid-column: 1 / -1; }
    select, input[type="number"], input[type="text"], input[type="password"], textarea {
      width: 100%;
      background: var(--card-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 9px 11px;
      font-size: 0.9rem;
      font-family: inherit;
      outline: none;
    }
    textarea {
      min-height: 74px;
      resize: vertical;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.82rem;
    }
    select:focus, input:focus, textarea:focus { border-color: var(--accent); }
    .inline-input-row {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    .inline-input-row input { flex: 1; }
    .chips { display: flex; flex-wrap: wrap; gap: 8px; }
    .chip {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 7px 12px;
      border-radius: 999px;
      background: var(--card-2);
      border: 1px solid var(--border);
      cursor: pointer;
      font-size: 0.86rem;
      user-select: none;
      transition: all 0.15s;
    }
    .chip input { accent-color: var(--accent); width: 15px; height: 15px; margin: 0; }
    .chip.active {
      background: rgba(108, 123, 255, 0.18);
      border-color: var(--accent);
      color: #fff;
    }
    .provider-list { display: flex; flex-direction: column; gap: 8px; }
    .provider {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      background: var(--card-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      cursor: pointer;
    }
    .provider-left { display: flex; gap: 10px; align-items: flex-start; }
    .provider-left input { accent-color: var(--accent); margin-top: 3px; width: 16px; height: 16px; }
    .provider-name { font-weight: 600; font-size: 0.92rem; }
    .provider-desc { color: var(--muted); font-size: 0.8rem; margin-top: 2px; }
    .status-dot {
      font-size: 0.74rem;
      padding: 3px 8px;
      border-radius: 999px;
      white-space: nowrap;
      font-weight: 600;
    }
    .st-ok { background: rgba(46, 204, 113, 0.15); color: var(--ok); }
    .st-warn { background: rgba(241, 196, 15, 0.15); color: var(--warn); }
    .dimmed { opacity: 0.58; }
    .toggles { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 12px; }
    .toggle {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      cursor: pointer;
      font-size: 0.88rem;
    }
    .toggle input { accent-color: var(--accent); width: 16px; height: 16px; }
    .url-box {
      background: #080c15;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.78rem;
      word-break: break-all;
      color: var(--accent-2);
      margin-bottom: 10px;
    }
    .url-label { font-size: 0.8rem; color: var(--muted); margin: 10px 0 5px; font-weight: 600; }
    .connect-pane {
      background: var(--card-2);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px;
      display: flex;
      flex-direction: column;
    }
    .connect-pane h3 { margin: 0 0 6px; font-size: 0.96rem; display: flex; align-items: center; gap: 6px; }
    .actions { display: flex; flex-wrap: wrap; gap: 9px; margin-top: 8px; }
    button, a.btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      border: none;
      border-radius: 10px;
      padding: 9px 14px;
      font-size: 0.87rem;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
      transition: transform 0.08s, opacity 0.15s;
    }
    button:active, a.btn:active { transform: scale(0.98); }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-primary { background: linear-gradient(135deg, var(--accent), #4f5ef7); color: #fff; }
    .btn-secondary { background: var(--card-2); color: var(--text); border: 1px solid var(--border); }
    .btn-secondary:hover { border-color: var(--accent); }
    .btn-ghost { background: transparent; color: var(--muted); border: 1px dashed var(--border); }
    .btn-sm { padding: 7px 11px; font-size: 0.8rem; }
    .toast {
      margin-top: 8px;
      font-size: 0.84rem;
      min-height: 18px;
      color: var(--ok);
    }
    .toast.err { color: var(--danger); }
    .toast.warn { color: var(--warn); }
    .preview {
      margin-top: 12px;
      background: #080c15;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      display: none;
      font-size: 0.84rem;
    }
    .preview-item { padding: 8px 0; border-bottom: 1px solid rgba(255,255,255,0.06); }
    .preview-item:last-child { border-bottom: none; }
    .preview-name { font-weight: 600; color: #fff; white-space: pre-line; }
    .preview-title { color: var(--muted); white-space: pre-line; margin-top: 3px; font-size: 0.8rem; }
    .hint { color: var(--muted); font-size: 0.8rem; margin-top: 8px; }
    .divider { height: 1px; background: var(--border); margin: 14px 0; }
    .sub-box {
      background: rgba(8, 12, 21, 0.55);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      margin-top: 12px;
      transition: border-color 0.2s, background 0.2s;
    }
    .sub-box.required {
      border-color: rgba(108, 123, 255, 0.55);
      background: rgba(108, 123, 255, 0.08);
    }
    .field-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 4px;
    }
    .tag-pill {
      display: inline-flex;
      align-items: center;
      font-size: 0.72rem;
      font-weight: 700;
      padding: 2px 8px;
      border-radius: 999px;
      letter-spacing: 0.01em;
    }
    .tag-opt { background: rgba(143, 155, 184, 0.16); color: #b8c4e0; }
    .tag-req { background: rgba(231, 76, 60, 0.2); color: #ffb3aa; }
    .tag-rec { background: rgba(46, 204, 113, 0.18); color: #7ef0ae; }
    .builder-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
      margin-top: 8px;
    }
    .builder-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 5px 10px;
      border-radius: 8px;
      background: var(--card-2);
      border: 1px solid var(--border);
      color: #cde3ff;
      font-size: 0.78rem;
      font-weight: 600;
      text-decoration: none;
      transition: border-color 0.15s, background 0.15s;
    }
    .builder-chip:hover {
      border-color: var(--accent-2);
      background: rgba(56, 217, 233, 0.12);
      color: #fff;
    }
    .catalog-dir {
      margin-top: 12px;
      background: rgba(8, 12, 21, 0.55);
      border: 1px solid var(--border);
      border-radius: 11px;
      padding: 12px;
    }
    .catalog-dir-title {
      font-size: 0.84rem;
      font-weight: 700;
      color: #dbe3ff;
      margin: 0 0 4px;
    }
    .catalog-dir-steps {
      font-size: 0.78rem;
      color: var(--muted);
      margin: 0 0 10px;
    }
    .dir-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 8px;
    }
    .dir-card {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 10px 11px;
      border-radius: 10px;
      background: var(--card-2);
      border: 1px solid var(--border);
      text-decoration: none;
      color: var(--text);
      transition: border-color 0.15s, transform 0.1s, background 0.15s;
    }
    .dir-card:hover {
      border-color: var(--accent-2);
      background: rgba(108, 123, 255, 0.12);
      transform: translateY(-1px);
    }
    .dir-card-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-weight: 700;
      font-size: 0.84rem;
    }
    .dir-card-desc {
      font-size: 0.76rem;
      color: var(--muted);
      line-height: 1.4;
    }
    .promo-tip {
      margin-top: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      padding: 9px 12px;
      border-radius: 10px;
      background: rgba(74, 163, 255, 0.08);
      border: 1px solid rgba(74, 163, 255, 0.3);
      font-size: 0.81rem;
      color: #cfe6ff;
    }

    /* Sticky bottom save bar when unsaved changes exist */
    .sticky-bar {
      position: fixed;
      left: 50%;
      bottom: 14px;
      transform: translateX(-50%) translateY(120%);
      width: min(920px, calc(100% - 24px));
      background: rgba(18, 24, 39, 0.96);
      backdrop-filter: blur(10px);
      border: 1px solid var(--accent);
      border-radius: 14px;
      padding: 10px 14px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      box-shadow: 0 12px 36px rgba(0, 0, 0, 0.55);
      z-index: 50;
      transition: transform 0.2s ease;
    }
    .sticky-bar.visible { transform: translateX(-50%) translateY(0); }
    .sticky-text { font-size: 0.86rem; font-weight: 600; color: #dbe3ff; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="brand">
        <img src="/logo.svg" alt="${escapeHtml(titleBrand)}" />
        <div>
          <h1 id="headerTitle">${escapeHtml(titleBrand)}</h1>
          <p class="subtitle" data-i18n="subtitle"></p>
        </div>
      </div>
      <div class="header-right">
        <span class="badge" id="headerBadge">v${escapeHtml(APP_VERSION)} · ${escapeHtml(safeServerSettings.streamBackend)} · ${escapeHtml(safeServerSettings.streamMode)}</span>
        <div class="lang-toggle" role="group" aria-label="Language">
          <button type="button" id="langEnBtn">EN</button>
          <button type="button" id="langViBtn">VI</button>
        </div>
      </div>
    </header>

    <!-- Live Status Pills -->
    <div class="status-strip">
      <span class="pill" id="pillBackend"><span class="dot"></span><span id="pillBackendText">Backend...</span></span>
      <span class="pill" id="pillCatalog"><span class="dot"></span><span id="pillCatalogText">Catalog...</span></span>
      <span class="pill" id="pillStorage"><span class="dot"></span><span id="pillStorageText">Storage...</span></span>
      <button type="button" class="pill-refresh" id="refreshDiagBtn" data-i18n="refreshDiag"></button>
    </div>

    <!-- Smart Setup Diagnostics & Warnings Panel -->
    <div class="diag-panel" id="diagPanel"></div>

    <!-- Card 1: Streaming Backend & Custom / Debrid Addons -->
    <div class="card" id="card-backend">
      <h2 data-i18n="secBackend"></h2>
      <div class="backend-grid" id="backendSelector">
        <label class="backend-opt" data-backend="stremio">
          <input type="radio" name="streamBackend" value="stremio" />
          <span class="b-title">🟣 Stremio Server</span>
          <span class="b-desc" data-i18n="bStremioDesc"></span>
        </label>
        <label class="backend-opt" data-backend="torrserver">
          <input type="radio" name="streamBackend" value="torrserver" />
          <span class="b-title">⚡ TorrServer MatriX</span>
          <span class="b-desc" data-i18n="bTorrDesc"></span>
        </label>
        <label class="backend-opt" data-backend="debrid">
          <input type="radio" name="streamBackend" value="debrid" />
          <span class="b-title">☁️ Debrid / Direct HTTP</span>
          <span class="b-desc" data-i18n="bDebridDesc"></span>
        </label>
      </div>

      <div class="row">
        <label class="field">
          <span data-i18n="deliveryModeLbl"></span>
          <select id="streamMode">
            <option value="proxy" data-i18n="modeProxy"></option>
            <option value="direct" data-i18n="modeDirect"></option>
          </select>
        </label>

        <label class="field" id="wrapStremioInternal">
          <span data-i18n="stremioUrlLbl"></span>
          <input type="text" id="stremioInternalUrl" placeholder="http://stremio-server:11470" />
        </label>

        <label class="field" id="wrapStremioPublic" style="display:none;">
          <span data-i18n="stremioPubLbl"></span>
          <input type="text" id="stremioPublicUrl" placeholder="https://stremio.yourdomain.com" />
        </label>

        <label class="field" id="wrapTorrUrl" style="display:none;">
          <span data-i18n="torrUrlLbl"></span>
          <input type="text" id="torrserverUrl" placeholder="http://torrserver:8090" />
        </label>

        <label class="field" id="wrapTorrPublic" style="display:none;">
          <span data-i18n="torrPubLbl"></span>
          <input type="text" id="torrserverPublicUrl" placeholder="https://torrserver.yourdomain.com" />
        </label>

        <label class="field" id="wrapTorrUser" style="display:none;">
          <span data-i18n="torrUserLbl"></span>
          <input type="text" id="torrserverUsername" placeholder="(optional)" autocomplete="off" />
        </label>

        <label class="field" id="wrapTorrPass" style="display:none;">
          <span id="torrPassLblSpan" data-i18n="torrPassLbl"></span>
          <input type="password" id="torrserverPassword" placeholder="(leave blank to keep)" autocomplete="new-password" />
        </label>
      </div>

      <div class="sub-box" id="customAddonsBox">
        <div class="field-head">
          <span style="font-size: 0.86rem; font-weight: 600; color: var(--text);" id="customAddonsLbl" data-i18n="customAddonsLbl"></span>
          <span class="tag-pill tag-opt" id="customAddonsTag" data-i18n="tagOptP2p"></span>
        </div>
        <textarea id="torrentAddons" placeholder="https://torrentio.strem.fun/realdebrid=YOUR_KEY/manifest.json"></textarea>
        <p class="hint" id="customAddonsHint" data-i18n="customAddonsHint"></p>
        <div id="debridBuildersWrap" style="margin-top: 8px;">
          <div style="font-size: 0.77rem; color: var(--muted); font-weight: 600;" data-i18n="streamBuildersTitle"></div>
          <div class="builder-strip">
            <a class="builder-chip" href="https://torrentio.strem.fun/configure" target="_blank" rel="noopener noreferrer">↗ Torrentio (RD / TorBox / AD)</a>
            <a class="builder-chip" href="https://comet.elfhosted.com/configure" target="_blank" rel="noopener noreferrer">↗ Comet (ElfHosted)</a>
            <a class="builder-chip" href="https://mediafusion.elfhosted.com/configure" target="_blank" rel="noopener noreferrer">↗ MediaFusion</a>
            <a class="builder-chip" href="https://aiostreams.elfhosted.com/configure" target="_blank" rel="noopener noreferrer">↗ AIOStreams</a>
          </div>
        </div>
      </div>

      <div class="actions">
        <button type="button" class="btn-secondary btn-sm" id="testBackendBtn" data-i18n="testBackendBtn"></button>
      </div>
      <div class="toast" id="backendTestToast"></div>
    </div>

    <!-- Card 2: Catalog, Metadata & App Experience -->
    <div class="card" id="card-catalog">
      <h2 data-i18n="secCatalog"></h2>
      <div class="row">
        <label class="field">
          <span data-i18n="catalogModeLbl"></span>
          <select id="catalogMode">
            <option value="cinemeta" data-i18n="catalogCinemeta"></option>
            <option value="custom" data-i18n="catalogCustom"></option>
          </select>
        </label>
        <label class="field">
          <span data-i18n="maxViewsLbl"></span>
          <select id="jellyfinMaxViews">
            <option value="10">10</option>
            <option value="15">15 (Default)</option>
            <option value="20">20</option>
            <option value="25">25</option>
          </select>
        </label>
        <label class="field">
          <span data-i18n="jfServerNameLbl"></span>
          <input type="text" id="jellyfinServerName" maxlength="48" placeholder="CineBridge" />
        </label>
      </div>

      <div class="promo-tip" id="catalogPromoTip" style="display:none;">
        <span data-i18n="catalogPromoText"></span>
        <button type="button" class="btn-secondary btn-sm" id="switchCustomCatBtn" data-i18n="catalogPromoBtn"></button>
      </div>

      <div id="customCatalogWrap" style="margin-top: 12px; display:none;">
        <div class="field-head">
          <span style="font-size: 0.85rem; font-weight: 600; color: var(--text);" data-i18n="catalogUrlLbl"></span>
          <span class="tag-pill tag-rec" data-i18n="tagMultiCatalog"></span>
        </div>
        <textarea id="jellyfinCatalogUrls" placeholder="https://tmdb-discover-plus.elfhosted.com/.../manifest.json&#10;https://7a82163c306e-stremio-netflix-catalog-addon.baby-beamup.club/.../manifest.json"></textarea>
        <div class="actions" style="margin-top: 8px;">
          <button type="button" class="btn-secondary btn-sm" id="testCatalogBtn" data-i18n="testCatalogBtn"></button>
          <button type="button" class="btn-ghost btn-sm" id="addCinemetaBtn" data-i18n="addCinemetaBtn"></button>
        </div>
        <p class="hint" data-i18n="catalogCustomHint"></p>

        <div class="catalog-dir">
          <p class="catalog-dir-title" data-i18n="catDirTitle"></p>
          <p class="catalog-dir-steps" data-i18n="catDirSteps"></p>
          <div class="dir-grid" id="catalogDirGrid"></div>
        </div>
      </div>
      <div class="toast" id="catalogTestToast"></div>

      <div class="toggles">
        <label class="toggle"><input type="checkbox" id="jellyfinAllowAutoProfiles" /> <span data-i18n="autoProfilesLbl"></span></label>
        <label class="toggle"><input type="checkbox" id="jellyfinShowPublicUsers" /> <span data-i18n="publicUsersLbl"></span></label>
        <label class="toggle"><input type="checkbox" id="enableMediaProbe" /> <span data-i18n="mediaProbeLbl"></span></label>
        <label class="toggle"><input type="checkbox" id="enableSkipIntro" /> <span data-i18n="skipIntroLbl"></span></label>
        <label class="toggle"><input type="checkbox" id="enableCatalogProxy" /> <span data-i18n="catalogProxyLbl"></span></label>
      </div>
      <div id="profilesSection" style="margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--border);">
        <div class="field-head" style="margin-bottom: 6px;">
          <span style="font-size: 0.85rem; font-weight: 600; color: var(--text);" data-i18n="profilesTitle"></span>
          <span class="tag-pill tag-rec" id="profilesCountBadge"></span>
        </div>
        <div id="profilesList" style="display:flex;flex-direction:column;gap:6px;"></div>
        <div class="toast" id="profilesToast"></div>
        <p class="hint" data-i18n="profilesHint"></p>
      </div>
      <p class="hint" data-i18n="catalogHint"></p>
    </div>

    <!-- Card 3: Quality Filters, Sorting & Parallel Scrapers -->
    <div class="card" id="card-filters">
      <h2 data-i18n="secFilters"></h2>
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

      <div class="divider"></div>
      <div id="card-sources">
        <h2 style="font-size: 0.94rem; margin-bottom: 8px;" data-i18n="secSources"></h2>
        <div class="provider-list" id="providerList"></div>
        <p class="hint" id="sourcesHint" data-i18n="secSourcesHint"></p>
      </div>
    </div>

    <!-- Card 4: Subtitles & Global Bilingual Merger -->
    <div class="card" id="card-subtitles">
      <h2 data-i18n="secSubtitles"></h2>
      <div class="row">
        <label class="field">
          <span data-i18n="audioLangLabel"></span>
          <select id="preferredAudioLang">
            <option value="" data-i18n="audioLangDefault"></option>
            <option value="vie">Vietnamese (vie)</option>
            <option value="eng">English (eng)</option>
            <option value="jpn">Japanese (jpn)</option>
            <option value="kor">Korean (kor)</option>
            <option value="zho">Chinese (zho)</option>
            <option value="spa">Spanish (spa)</option>
            <option value="fra">French (fra)</option>
            <option value="deu">German (deu)</option>
            <option value="rus">Russian (rus)</option>
            <option value="ita">Italian (ita)</option>
            <option value="por">Portuguese (por)</option>
            <option value="hin">Hindi (hin)</option>
            <option value="tha">Thai (tha)</option>
          </select>
        </label>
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
          <select id="bilingualAuto"></select>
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

    <!-- Card 5: Save Live to Server & Test Stream -->
    <div class="card" id="card-save">
      <h2 data-i18n="secSave"></h2>
      <div class="actions">
        <button type="button" class="btn-primary" id="saveDefaultsBtn" data-i18n="saveBtn"></button>
        <button type="button" class="btn-secondary" id="testBtn" data-i18n="testBtn"></button>
        <button type="button" class="btn-ghost" id="resetBtn" data-i18n="resetBtn"></button>
      </div>
      <div class="toast" id="toast"></div>
      <p class="hint" data-i18n="saveHint"></p>
      <div class="preview" id="previewBox"></div>
    </div>

    <!-- Card 6: Connect Client Apps (2 Equal Outputs: Jellyfin /jf + Stremio Addon) -->
    <div class="card" id="card-connect">
      <h2 data-i18n="secConnect"></h2>
      <div class="row-2">
        <!-- Output A: Jellyfin Virtual Server (/jf) -->
        <div class="connect-pane" id="jfPane">
          <h3 data-i18n="jfPaneTitle"></h3>
          <p class="hint" style="margin: 0 0 6px;" data-i18n="jfPaneSub"></p>
          <p class="url-label" data-i18n="jfBaseLbl"></p>
          <div class="url-box" id="jfBaseUrlBox"></div>
          <p class="url-label" data-i18n="jfPinnedLbl"></p>
          <div class="url-box" id="jfUrlBox"></div>
          <div class="actions">
            <button type="button" class="btn-primary btn-sm" id="copyJfBaseBtn" data-i18n="copyJfBaseBtn"></button>
            <button type="button" class="btn-secondary btn-sm" id="copyJfBtn" data-i18n="copyJfPinnedBtn"></button>
          </div>
          <div class="toast" id="jfToast"></div>
          <p class="hint" id="jfHint"></p>
        </div>

        <!-- Output B: Stremio Addon Protocol -->
        <div class="connect-pane">
          <h3 data-i18n="stremioPaneTitle"></h3>
          <p class="hint" style="margin: 0 0 6px;" data-i18n="stremioPaneSub"></p>
          <p class="url-label" data-i18n="stremioBaseLbl"></p>
          <div class="url-box" id="manifestBaseUrlBox"></div>
          <p class="url-label" data-i18n="stremioPinnedLbl"></p>
          <div class="url-box" id="manifestUrlBox"></div>
          <div class="actions">
            <button type="button" class="btn-primary btn-sm" id="copyBaseBtn" data-i18n="copyStremioBaseBtn"></button>
            <button type="button" class="btn-secondary btn-sm" id="copyBtn" data-i18n="copyStremioBtn"></button>
            <a class="btn btn-secondary btn-sm" id="stremioInstallBtn" href="#" data-i18n="openStremioBtn"></a>
          </div>
          <div class="toast" id="stremioToast"></div>
          <p class="hint" data-i18n="stremioHint"></p>
        </div>
      </div>
    </div>
  </div>

  <!-- Sticky Save Reminder Bar when user edits settings -->
  <div class="sticky-bar" id="stickyBar">
    <span class="sticky-text" data-i18n="unsavedBanner"></span>
    <div class="actions" style="margin:0;">
      <button type="button" class="btn-primary btn-sm" id="stickySaveBtn" data-i18n="saveBtn"></button>
    </div>
  </div>

  <script>
    const STATE = ${safeJsonState};
    const p = STATE.prefs;
    const srv = STATE.serverSettings;

    const ISO_SHORT = {
      eng: "EN", vie: "VI", spa: "ES", fra: "FR", deu: "DE",
      jpn: "JP", kor: "KR", zho: "ZH", por: "PT", pob: "PT-BR",
      ita: "IT", rus: "RU", tha: "TH", ind: "ID", nld: "NL",
      pol: "PL", tur: "TR", ara: "AR", hin: "HI", ukr: "UK",
    };

    const I18N = {
      en: {
        subtitle: "Universal self-hosted media bridge — any torrent/debrid backend & catalog → Jellyfin (/jf) & Stremio Addon",
        refreshDiag: "↻ Recheck Status",
        secBackend: "🔌 1. Streaming Backend & Custom / Debrid Addons",
        bStremioDesc: "Self-hosted stremio/server (free P2P EngineFS + disk cache)",
        bTorrDesc: "Self-hosted TorrServer MatriX (lightweight Go P2P, RAM cache)",
        bDebridDesc: "Zero torrent engine — direct HTTPS via Real-Debrid / TorBox / AllDebrid",
        deliveryModeLbl: "Video Delivery Mode",
        modeProxy: "Proxy via CineBridge (Recommended — 1 HTTPS domain)",
        modeDirect: "Direct URL / 307 Redirect (Zero server bandwidth)",
        stremioUrlLbl: "Stremio Server Internal URL",
        stremioPubLbl: "Stremio Server Public HTTPS URL (required for Direct)",
        torrUrlLbl: "TorrServer Internal URL",
        torrPubLbl: "TorrServer Public HTTPS URL (required for Direct)",
        torrUserLbl: "TorrServer Username (optional)",
        torrPassLbl: "TorrServer Password",
        torrPassSaved: "TorrServer Password (saved ✓ — leave blank to keep)",
        customAddonsLbl: "Extra Stream / Video Source Addon URLs (1 per line)",
        customAddonsLblDebrid: "Debrid Stream Addon URLs — Video Links (1 per line)",
        tagOptP2p: "Optional (leave empty for free P2P)",
        tagReqDebrid: "Required for Debrid",
        customAddonsHint: "Optional in free P2P mode — CineBridge already searches Torrentio, StremThru & TorrentsDB in Section 3. Only paste extra Stremio VIDEO stream addons here (for Catalog/Metadata like TMDB, use Section 2 below).",
        customAddonsHintDebrid: "Paste your Debrid-configured Stremio stream addon manifest URL (Real-Debrid, TorBox, AllDebrid, Premiumize). Saved privately on server — never leaked into Swiftfin/Reelo URLs.",
        streamBuildersTitle: "Need a Debrid / Stream addon manifest? Configure one here, then copy & paste its Manifest URL above:",
        testBackendBtn: "🔌 Test Backend Connection",
        secCatalog: "🎬 2. Catalog, Metadata & App Experience (No Restart)",
        catalogModeLbl: "Movie & Series Catalog Source (Posters, Titles, Descriptions)",
        maxViewsLbl: "Max Home Shelves (Swiftfin)",
        catalogCinemeta: "Cinemeta Only (Built-in Default — English)",
        catalogCustom: "Multi / Custom Catalog Addons (1 or multiple URLs — TMDB + Netflix + Trakt...)",
        catalogPromoText: "Want Vietnamese / localized titles & descriptions or combine Netflix/Disney+/Trakt shelves?",
        catalogPromoBtn: "Add Multiple / Custom Catalogs →",
        catalogUrlLbl: "Catalog Addon Manifest URLs (1 per line, up to 6)",
        tagMultiCatalog: "Supports multiple addons simultaneously",
        testCatalogBtn: "🧪 Test All Catalogs",
        addCinemetaBtn: "+ Add Cinemeta (EN)",
        catalogCustomHint: "Paste 1 or multiple Catalog Addon URLs (1 per line). Line 1 gets highest priority for titles & descriptions (e.g. put localized TMDB on Line 1, then Streaming Catalogs or Trakt on Line 2). Shelves are merged fairly onto Swiftfin Home!",
        catDirTitle: "✨ Don't have a Catalog Addon yet? Create 1 or more free in 30 seconds:",
        catDirSteps: "1. Open any builder below and choose your language / shelves  →  2. Copy its Manifest URL (right-click Install → Copy Link)  →  3. Paste 1 per line above, click Test All Catalogs, then Save!",
        jfServerNameLbl: "Jellyfin Display Name (Swiftfin / Infuse)",
        autoProfilesLbl: "Auto-create separate Swiftfin user profiles on first login (zero admin setup — each user gets private Continue Watching & preferences)",
        publicUsersLbl: "Show clickable profile cards on Swiftfin Sign-In screen (/Users/Public — convenient for Apple TV / home LAN)",
        profilesTitle: "👥 Active User Profiles (Swiftfin / Streamyfin / Infuse)",
        profilesHint: "When Auto-Create is enabled, anyone with your server password can type any name directly in Swiftfin to create their own profile (and optionally set a private password in Swiftfin Settings → Password).",
        profilePrimary: "Primary",
        profileCustomPw: "🔒 Personal PW",
        profileResetPw: "Reset PW",
        profileDelete: "Delete",
        mediaProbeLbl: "Auto-probe real multi-audio tracks inside MKV / MP4 files (Swiftfin / Streamyfin / Infuse)",
        skipIntroLbl: "Enable native Skip Intro & Credits (TheIntroDB v2)",
        catalogProxyLbl: "Also proxy this Catalog in Stremio Addon (1-URL all-in-one for Reelo/Vidi)",
        catalogHint: "Applies instantly to Jellyfin (/jf) and Stremio Catalog Proxy — clears catalog cache automatically with zero restart.",
        secFilters: "🎞️ 3. Quality Filters, Sorting & P2P Scrapers",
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
        secSources: "🌐 Parallel P2P Torrent Scrapers",
        secSourcesHint: "Protected by Soft-Deadline (1.2s grace after first responder) & Circuit Breaker so slow/down scrapers never stall playback.",
        secSourcesDebridNote: "Debrid mode active: CineBridge queries your Custom/Debrid Addon URLs directly and skips public P2P scrapers.",
        secSubtitles: "🎧 4. Multi-Audio & Real-Time Global Bilingual Subtitles",
        audioLangLabel: "Preferred Audio Track Language (Multi-Audio)",
        audioLangDefault: "Container Default (keep original track)",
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
        biStyleLabel: "Bilingual Bottom-Line Style",
        stylePlain: "Plain White",
        styleGold: "Soft Gold (#FFD966) — Recommended",
        styleItalic: "Italic",
        styleGoldItalic: "Soft Gold + Italic",
        maxSubsLabel: "Max Subs / Language",
        prefixLabel: "Stream Prefix",
        compactLbl: "Compact 2-line mobile formatting",
        embedLbl: "Embed subtitles directly inside stream results",
        secSave: "💾 5. Apply Live to Server (Zero Restart)",
        saveBtn: "💾 Save to Server (Apply Immediately)",
        testBtn: "🧪 Live Test Stream (Inception)",
        resetBtn: "↺ Reset Form",
        saveHint: "Saves Backend, Catalog, Filters & Subtitles straight to /data/bridge-prefs.json and applies instantly to all connected clients without restarting Docker.",
        secConnect: "📱 6. Connect Your Client Apps",
        jfPaneTitle: "📺 Jellyfin Apps (Swiftfin · Streamyfin · Infuse)",
        jfPaneSub: "Full Netflix-style UI: catalogs, cast photos, Continue Watching, Skip Intro, bilingual subs & Direct Play HTTP.",
        jfBaseLbl: "Recommended Base URL (follows live saved defaults):",
        jfPinnedLbl: "Optional Profile-Pinned URL (e.g. separate 4G/5G profile):",
        copyJfBaseBtn: "📋 Copy /jf URL",
        copyJfPinnedBtn: "📋 Copy Pinned /jf",
        stremioPaneTitle: "🧩 Stremio Protocol Apps (Reelo · Vidi · Stremio)",
        stremioPaneSub: "Install once as an Addon — delivers ready-to-play HTTP video links & real-time bilingual subtitles.",
        stremioBaseLbl: "Recommended Base Manifest (follows live saved defaults):",
        stremioPinnedLbl: "Optional Profile-Pinned Manifest URL:",
        copyStremioBaseBtn: "📋 Copy Base Manifest",
        copyStremioBtn: "📋 Copy Pinned Manifest",
        openStremioBtn: "🚀 Open in Stremio",
        stremioHint: "Use the Base Manifest so future changes saved here update automatically without reinstalling.",
        unsavedBanner: "● You have unsaved changes — click Save to apply live (no restart needed)",
        allHealthy: "All setup checks passed — CineBridge is ready to stream!",
        jumpFix: "Fix →",
        checking: "Checking...",
        copiedBase: "✅ Copied Base URL! Future changes saved here apply automatically.",
        copiedPinned: "✅ Copied Profile-Pinned URL!",
        saving: "⏳ Validating & applying live to server...",
        savedDisk: "✅ Saved to /data/bridge-prefs.json & applied immediately (zero restart)!",
        savedRam: "⚠️ Applied in RAM immediately, but could NOT write to disk (mount /data or fix folder permissions).",
        testingBackend: "⏳ Testing connection...",
        testingCatalog: "⏳ Probing catalog manifest...",
        testingStream: "⏳ Fetching real Inception (tt1375666) streams & subtitles...",
        resetDone: "↺ Restored last saved server configuration.",
        statusOk: "OK",
        statusCooldown: "Cooldown",
      },
      vi: {
        subtitle: "Cầu nối phim tự host đa năng — mọi backend torrent/debrid & kho phim → Jellyfin (/jf) & Stremio Addon",
        refreshDiag: "↻ Kiểm tra lại trạng thái",
        secBackend: "🔌 1. Backend phát video & Addon tùy chỉnh / Debrid",
        bStremioDesc: "Chạy cùng stremio/server (P2P miễn phí, bộ đệm đĩa EngineFS)",
        bTorrDesc: "Chạy cùng TorrServer MatriX (Go siêu nhẹ, đệm RAM không mòn ổ)",
        bDebridDesc: "Không cần torrent engine — phát thẳng HTTPS từ Real-Debrid / TorBox",
        deliveryModeLbl: "Chế độ truyền phát video",
        modeProxy: "Proxy qua CineBridge (Khuyên dùng — chỉ cần 1 domain HTTPS)",
        modeDirect: "Link trực tiếp / 307 Redirect (0 băng thông qua server)",
        stremioUrlLbl: "URL nội bộ Stremio Server",
        stremioPubLbl: "URL HTTPS công khai Stremio Server (bắt buộc ở chế độ Direct)",
        torrUrlLbl: "URL nội bộ TorrServer",
        torrPubLbl: "URL HTTPS công khai TorrServer (bắt buộc ở chế độ Direct)",
        torrUserLbl: "Tài khoản TorrServer (tùy chọn)",
        torrPassLbl: "Mật khẩu TorrServer",
        torrPassSaved: "Mật khẩu TorrServer (đã lưu ✓ — để trống nếu giữ nguyên)",
        customAddonsLbl: "Link Addon tìm link phát phim bổ sung (mỗi dòng 1 link)",
        customAddonsLblDebrid: "Link Debrid Addon — Nguồn phát phim HTTPS (mỗi dòng 1 link)",
        tagOptP2p: "Tùy chọn — Để trống nếu dùng P2P miễn phí",
        tagReqDebrid: "Bắt buộc ở chế độ Debrid",
        customAddonsHint: "Nếu dùng P2P miễn phí thì cứ để trống vì CineBridge đã quét sẵn Torrentio, StremThru & TorrentsDB ở Mục 3. Ô này chỉ dành cho addon TÌM LINK PHÁT PHIM (còn kho phim/mô tả tiếng Việt như TMDB dán ở Mục 2 bên dưới).",
        customAddonsHintDebrid: "Dán link manifest.json của addon đã gắn key Debrid (Real-Debrid, TorBox, AllDebrid, Premiumize). Lưu kín trên server — không bao giờ lộ API key ra URL app Swiftfin/Reelo.",
        streamBuildersTitle: "Chưa có link Debrid / Stream Addon? Bấm mở 1 trang dưới để tạo rồi copy link Manifest dán vào ô trên:",
        testBackendBtn: "🔌 Kiểm tra kết nối Backend",
        secCatalog: "🎬 2. Kho phim (Catalog), Metadata & Trải nghiệm App (Không cần restart)",
        catalogModeLbl: "Nguồn kho phim & thông tin phim (Poster, Tên phim, Mô tả)",
        maxViewsLbl: "Số kệ tối đa trên Trang chủ",
        catalogCinemeta: "Chỉ dùng Cinemeta (Mặc định có sẵn — Tiếng Anh)",
        catalogCustom: "Gộp 1 hoặc nhiều Kho phim tùy chỉnh (TMDB Tiếng Việt + Netflix + Trakt...)",
        catalogPromoText: "Muốn tên phim Tiếng Việt hoặc gộp nhiều kho (TMDB + Netflix/Disney+ + Trakt) lên cùng trang chủ?",
        catalogPromoBtn: "Thêm nhiều Kho phim / Tiếng Việt →",
        catalogUrlLbl: "Danh sách link Catalog Addon (mỗi dòng 1 link, tối đa 6 kho)",
        tagMultiCatalog: "Hỗ trợ gộp nhiều kho cùng lúc",
        testCatalogBtn: "🧪 Test tất cả kho phim",
        addCinemetaBtn: "+ Thêm Cinemeta (EN)",
        catalogCustomHint: "Dán 1 hoặc nhiều link Catalog Addon (mỗi dòng 1 link). Dòng đầu tiên được ưu tiên lấy tên & mô tả phim (vd đặt TMDB Discover+ Tiếng Việt ở dòng 1, dán thêm Streaming Catalogs / Trakt ở dòng 2 — các kệ sẽ tự gộp công bằng lên Swiftfin!).",
        catDirTitle: "✨ Chưa có sẵn Addon Kho phim? Tạo miễn phí trong 30 giây tại các nguồn uy tín:",
        catDirSteps: "1. Bấm mở 1 hoặc nhiều trang dưới để chọn ngôn ngữ (vd Vietnamese) & kệ phim  →  2. Copy link Manifest (chuột phải Install → Copy Link)  →  3. Dán mỗi dòng 1 link vào ô trên, bấm Test rồi Lưu!",
        jfServerNameLbl: "Tên hiển thị máy chủ Jellyfin (trên Swiftfin / Infuse)",
        autoProfilesLbl: "Tự tạo profile Swiftfin riêng khi đăng nhập lần đầu (không cần admin — mỗi người có Xem tiếp, Yêu thích & cài đặt riêng)",
        publicUsersLbl: "Hiện thẻ chọn nhanh profile trên màn hình đăng nhập Swiftfin (/Users/Public — tiện cho Apple TV / mạng gia đình)",
        profilesTitle: "👥 Danh sách Profile người dùng (Swiftfin / Streamyfin / Infuse)",
        profilesHint: "Khi bật Tự tạo profile, bất kỳ ai có mật khẩu server chỉ cần nhập tên bất kỳ trên Swiftfin là tự có profile riêng (và có thể tự đặt mật khẩu riêng ngay trong Cài đặt → Đổi mật khẩu của Swiftfin).",
        profilePrimary: "Mặc định",
        profileCustomPw: "🔒 MK riêng",
        profileResetPw: "Đặt lại MK",
        profileDelete: "Xóa",
        mediaProbeLbl: "Tự đọc danh sách đa luồng âm thanh thật trong file MKV / MP4 (chọn tiếng trên Swiftfin / Infuse)",
        skipIntroLbl: "Bật nút Bỏ qua Intro / Credits tự động (TheIntroDB v2)",
        catalogProxyLbl: "Bật Catalog Proxy cho Stremio Addon (1 link duy nhất cho Reelo/Vidi)",
        catalogHint: "Áp dụng ngay lập tức cho Jellyfin (/jf) và Stremio Catalog Proxy — tự xóa cache kho phim cũ mà không phải khởi động lại Docker.",
        secFilters: "🎞️ 3. Lọc độ phân giải, Sắp xếp & Nguồn P2P",
        sortLabel: "Cách sắp xếp ưu tiên",
        sortBalanced: "Cân bằng (Chất lượng + Seeder)",
        sortQuality: "Ưu tiên Chất lượng cao nhất (4K · DV/HDR · Remux)",
        sortSpeed: "Ưu tiên Tốc độ / Nhiều Seeder nhất",
        sortSize: "Tối ưu 4G/5G (Đủ seed + Dung lượng gọn)",
        maxGbLabel: "Giới hạn dung lượng tối đa",
        gbUnlimited: "Không giới hạn",
        gb5: "≤ 5 GB (Siêu nhẹ cho 4G)",
        gb10: "≤ 10 GB (Gọn mượt)",
        gb20: "≤ 20 GB (4K mượt mà)",
        gb40: "≤ 40 GB (Loại Remux quá nặng)",
        minSeedsLabel: "Số Seeder tối thiểu",
        seeds0: "Tất cả (0-seed tự đẩy xuống cuối)",
        maxStreamsLabel: "Số link tối đa trả về",
        noAv1: "Ẩn chuẩn nén AV1 (máy đời cũ)",
        fbEmpty: "Tự động nới lọc nếu không tìm thấy link nào khớp",
        secSources: "🌐 Nguồn quét Torrent song song (P2P)",
        secSourcesHint: "Bảo vệ bởi Soft-Deadline (chờ tối đa 1.2s sau nguồn nhanh nhất) & Circuit Breaker để không bao giờ bị treo.",
        secSourcesDebridNote: "Đang bật chế độ Debrid: CineBridge gọi thẳng các link Debrid Addon ở mục 1 và bỏ qua nguồn P2P công cộng.",
        secSubtitles: "🎧 4. Âm thanh Đa luồng & Phụ đề Song ngữ thời gian thực",
        audioLangLabel: "Ngôn ngữ luồng âm thanh ưu tiên (Phim nhiều bản tiếng)",
        audioLangDefault: "Mặc định của file gốc (giữ nguyên track chính)",
        langsLabel: "Ngôn ngữ phụ đề (Ngôn ngữ 1, Ngôn ngữ 2)",
        langsCustomOpt: "Tự nhập mã ISO 639-2 khác...",
        customLangsLabel: "Mã ISO cách nhau bằng dấu phẩy (vd: tha,eng)",
        subModeLabel: "Kiểu hiển thị nhãn phụ đề",
        subModeHybrid: "Tối ưu tự chọn theo app (#1 chuẩn ISO, #2+ kèm nguồn)",
        subModeIso: "Chuẩn ISO thuần (eng, vie, spa...)",
        subModeLabeled: "Đầy đủ tên nguồn & thứ tự cho mọi bản",
        biModeLabel: "Chiều ghép phụ đề Song ngữ (cặp ngôn ngữ 1 & 2)",
        biL2L1: "Dòng trên Ngôn ngữ 2 · Dòng dưới Ngôn ngữ 1 (vd: EN+VI)",
        biL1L2: "Dòng trên Ngôn ngữ 1 · Dòng dưới Ngôn ngữ 2 (vd: VI+EN)",
        biBoth: "Tạo cả 2 chiều song ngữ",
        biOff: "Tắt phụ đề song ngữ",
        biAutoLabel: "Phụ đề tự bật mặc định khi bấm xem",
        biAutoNone: "Tắt (tự chọn thủ công / theo cài đặt app)",
        biStyleLabel: "Kiểu chữ dòng dưới phụ đề Song ngữ",
        stylePlain: "Chữ trắng thường",
        styleGold: "Vàng dịu (#FFD966) — Khuyên dùng",
        styleItalic: "In nghiêng (Italic)",
        styleGoldItalic: "Vàng dịu + In nghiêng",
        maxSubsLabel: "Số bản phụ đề / ngôn ngữ",
        prefixLabel: "Tiền tố tên link",
        compactLbl: "Hiển thị 2 dòng gọn đẹp cho di động",
        embedLbl: "Nhúng sẵn phụ đề vào từng link phim",
        secSave: "💾 5. Lưu cấu hình lên Server (Áp dụng ngay — Không cần restart)",
        saveBtn: "💾 Lưu cấu hình (Áp dụng ngay)",
        testBtn: "🧪 Test thực tế phim Inception",
        resetBtn: "↺ Hoàn tác",
        saveHint: "Lưu toàn bộ Backend, Kho phim, Bộ lọc & Phụ đề xuống /data/bridge-prefs.json và áp dụng ngay lập tức cho mọi app mà không cần restart Docker.",
        secConnect: "📱 6. Kết nối ứng dụng xem phim",
        jfPaneTitle: "📺 App chuẩn Jellyfin (Swiftfin · Streamyfin · Infuse)",
        jfPaneSub: "Giao diện chuẩn như Netflix: kho phim, ảnh diễn viên, Xem tiếp, Skip Intro, phụ đề song ngữ & phát HTTP trực tiếp.",
        jfBaseLbl: "Link chuẩn khuyên dùng (tự cập nhật theo cấu hình lưu ở trang này):",
        jfPinnedLbl: "Link ghim bộ lọc riêng (tùy chọn cho 4G/5G ≤5GB):",
        copyJfBaseBtn: "📋 Copy link /jf chuẩn",
        copyJfPinnedBtn: "📋 Copy link /jf ghim",
        stremioPaneTitle: "🧩 App chuẩn Stremio Addon (Reelo · Vidi · Stremio)",
        stremioPaneSub: "Cài 1 lần như Addon — tự động trả về link HTTP sẵn xem kèm phụ đề song ngữ.",
        stremioBaseLbl: "Link Manifest chuẩn (tự cập nhật khi bấm Lưu ở trang này):",
        stremioPinnedLbl: "Link Manifest ghim cấu hình riêng:",
        copyStremioBaseBtn: "📋 Copy Manifest chuẩn",
        copyStremioBtn: "📋 Copy Manifest ghim",
        openStremioBtn: "🚀 Mở trong Stremio",
        stremioHint: "Nên dùng Link Manifest chuẩn để sau này đổi cấu hình trên web là app tự nhận luôn, không phải cài lại.",
        unsavedBanner: "● Bạn có thay đổi chưa lưu — bấm Lưu để áp dụng ngay (không cần restart)",
        allHealthy: "Tất cả kiểm tra đều ổn — CineBridge đã sẵn sàng phát phim!",
        jumpFix: "Đi tới sửa →",
        checking: "Đang kiểm tra...",
        copiedBase: "✅ Đã copy link chuẩn! Mọi chỉnh sửa lưu ở trang này sẽ tự áp dụng.",
        copiedPinned: "✅ Đã copy link ghim cấu hình riêng!",
        saving: "⏳ Đang kiểm tra hợp lệ & lưu cấu hình trực tiếp lên server...",
        savedDisk: "✅ Đã lưu bền vững vào /data/bridge-prefs.json và áp dụng ngay (không cần restart)!",
        savedRam: "⚠️ Đã áp dụng ngay trong RAM nhưng CHƯA ghi được ra ổ đĩa (cần mount /data hoặc cấp quyền ghi).",
        testingBackend: "⏳ Đang kiểm tra kết nối backend...",
        testingCatalog: "⏳ Đang đọc manifest kho phim...",
        testingStream: "⏳ Đang gọi thử phim Inception (tt1375666) thực tế...",
        resetDone: "↺ Đã hoàn tác về cấu hình đang chạy trên server.",
        statusOk: "Sẵn sàng",
        statusCooldown: "Tạm nghỉ",
      },
    };

    let currentLang = (() => {
      try {
        const saved = localStorage.getItem("cinebridge_ui_lang");
        if (saved === "en" || saved === "vi") return saved;
      } catch {}
      return (navigator.language || "").toLowerCase().startsWith("vi") ? "vi" : "en";
    })();

    let lastServerDiag = STATE.initialDiagnostics || null;
    let isDirty = false;
    let savedSnapshot = "";

    function t(key) {
      return (I18N[currentLang] && I18N[currentLang][key]) || I18N.en[key] || key;
    }

    function escapeDom(str) {
      return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function shortLang(code) {
      const c = String(code || "").toLowerCase().trim();
      return ISO_SHORT[c] || c.toUpperCase();
    }

    function getSelectedBackend() {
      const checked = document.querySelector('#backendSelector input[name="streamBackend"]:checked');
      return checked ? checked.value : "stremio";
    }

    function getSelectedSubLangs() {
      const sel = document.getElementById("subLangs").value;
      const raw = sel === "custom" ? document.getElementById("customLangsInput").value : sel;
      const list = raw
        .toLowerCase()
        .split(/[\\s,;]+/)
        .map((s) => s.trim())
        .filter((s) => /^[a-z]{2,3}$/.test(s));
      return list.length > 0 ? [...new Set(list)] : ["eng"];
    }

    function rebuildAutoSubDropdown(preferredValue = null) {
      const sel = document.getElementById("bilingualAuto");
      const currentVal = preferredValue !== null ? preferredValue : sel.value;
      const langs = getSelectedSubLangs();
      const l1 = langs[0] || "eng";
      const l2 = langs[1] || "";
      const s1 = shortLang(l1);
      const s2 = l2 ? shortLang(l2) : "";

      const opts = [{ val: "none", text: t("biAutoNone") }];
      opts.push({
        val: l1,
        text:
          currentLang === "vi"
            ? \`Tự chọn phụ đề đơn \${s1} (\${l1.toUpperCase()})\`
            : \`Auto-select Monolingual \${s1} (\${l1.toUpperCase()})\`,
      });
      if (l2) {
        opts.push({
          val: l2,
          text:
            currentLang === "vi"
              ? \`Tự chọn phụ đề đơn \${s2} (\${l2.toUpperCase()})\`
              : \`Auto-select Monolingual \${s2} (\${l2.toUpperCase()})\`,
        });
        opts.push({
          val: "bi-l2",
          text:
            currentLang === "vi"
              ? \`Tự chọn Song ngữ \${s2}+\${s1} (dòng trên \${s2})\`
              : \`Auto-select Bilingual \${s2}+\${s1} (\${s2} Top)\`,
        });
        opts.push({
          val: "bi-l1",
          text:
            currentLang === "vi"
              ? \`Tự chọn Song ngữ \${s1}+\${s2} (dòng trên \${s1})\`
              : \`Auto-select Bilingual \${s1}+\${s2} (\${s1} Top)\`,
        });
      }

      // Preserve legacy/custom value if not in options
      const normalizedCur =
        currentVal === "en" ? "bi-l2" : currentVal === "vi" ? "bi-l1" : currentVal || "none";
      if (normalizedCur && !opts.some((o) => o.val === normalizedCur)) {
        opts.push({ val: normalizedCur, text: \`Custom (\${normalizedCur.toUpperCase()})\` });
      }

      sel.innerHTML = "";
      for (const o of opts) {
        const el = document.createElement("option");
        el.value = o.val;
        el.textContent = o.text;
        sel.appendChild(el);
      }
      sel.value = opts.some((o) => o.val === normalizedCur) ? normalizedCur : "none";
    }

    function updateBackendVisibility() {
      const backend = getSelectedBackend();
      const mode = document.getElementById("streamMode").value;

      document.querySelectorAll("#backendSelector .backend-opt").forEach((el) => {
        el.classList.toggle("active", el.dataset.backend === backend);
      });

      document.getElementById("wrapStremioInternal").style.display = backend === "stremio" ? "flex" : "none";
      document.getElementById("wrapStremioPublic").style.display =
        backend === "stremio" && mode === "direct" ? "flex" : "none";

      document.getElementById("wrapTorrUrl").style.display = backend === "torrserver" ? "flex" : "none";
      document.getElementById("wrapTorrPublic").style.display =
        backend === "torrserver" && mode === "direct" ? "flex" : "none";
      document.getElementById("wrapTorrUser").style.display = backend === "torrserver" ? "flex" : "none";
      document.getElementById("wrapTorrPass").style.display = backend === "torrserver" ? "flex" : "none";

      document.getElementById("customAddonsLbl").textContent =
        backend === "debrid" ? t("customAddonsLblDebrid") : t("customAddonsLbl");
      document.getElementById("customAddonsHint").textContent =
        backend === "debrid" ? t("customAddonsHintDebrid") : t("customAddonsHint");
      const addonsTag = document.getElementById("customAddonsTag");
      addonsTag.textContent = backend === "debrid" ? t("tagReqDebrid") : t("tagOptP2p");
      addonsTag.className = "tag-pill " + (backend === "debrid" ? "tag-req" : "tag-opt");
      document.getElementById("customAddonsBox").classList.toggle("required", backend === "debrid");
      document.getElementById("debridBuildersWrap").style.display =
        backend === "debrid" || parseAddonLines().length > 0 ? "block" : "none";

      const providerList = document.getElementById("providerList");
      const customLines = parseAddonLines();
      const dimP2p = backend === "debrid" && customLines.length > 0;
      providerList.classList.toggle("dimmed", dimP2p);
      document.getElementById("sourcesHint").textContent = dimP2p
        ? t("secSourcesDebridNote")
        : t("secSourcesHint");
    }

    const CATALOG_BUILDERS = [
      {
        name: "TMDB Discover+",
        badge: "★ VI / 40+ Langs",
        url: "https://tmdb-discover-plus.elfhosted.com/configure",
        en: "Best all-round choice: localized titles, descriptions & genres (VI, ES, JP, KR...) + Netflix/Disney+/Apple TV+ shelves.",
        vi: "Khuyên dùng số 1: tên phim, mô tả & thể loại Tiếng Việt (hỗ trợ 40+ ngôn ngữ) + kệ Netflix, Disney+, Apple TV+.",
      },
      {
        name: "TMDB Addon (ElfHosted)",
        badge: "TMDB + RPDB",
        url: "https://tmdb.elfhosted.com/configure",
        en: "Classic localized TMDB metadata, AI search & optional IMDb/Rotten Tomatoes rating posters.",
        vi: "Kho TMDB đa ngôn ngữ kinh điển, tìm kiếm thông minh & hỗ trợ poster gắn điểm IMDb.",
      },
      {
        name: "AIOLists",
        badge: "All-in-One",
        url: "https://aiolists.elfhosted.com/configure",
        en: "Combine TMDB, Trakt, MDBList, Letterboxd & AniList into a single organized catalog.",
        vi: "Gom TMDB, Trakt, MDBList, Letterboxd & AniList vào cùng 1 kho phim gọn gàng.",
      },
      {
        name: "Streaming Catalogs",
        badge: "Netflix · Max",
        url: "https://7a82163c306e-stremio-netflix-catalog-addon.baby-beamup.club/configure",
        en: "Curated shelves by streaming platform (Netflix, Disney+, Max, Prime Video, Apple TV+).",
        vi: "Tách riêng kệ phim theo từng nền tảng (Netflix, Disney+, Max, Prime Video, Apple TV+).",
      },
      {
        name: "Trakt TV",
        badge: "Lists & Trends",
        url: "https://trakt.dexter21767.com/configure",
        en: "Trending, popular & your personal Trakt watchlists.",
        vi: "Bảng xếp hạng thịnh hành & danh sách Trakt cá nhân của bạn.",
      },
    ];

    function renderCatalogBuilders() {
      const grid = document.getElementById("catalogDirGrid");
      if (!grid) return;
      grid.innerHTML = "";
      for (const item of CATALOG_BUILDERS) {
        const a = document.createElement("a");
        a.className = "dir-card";
        a.href = item.url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        const desc = currentLang === "vi" ? item.vi : item.en;
        a.innerHTML = \`
          <div class="dir-card-top">
            <span>↗ \${escapeDom(item.name)}</span>
            <span class="tag-pill tag-rec">\${escapeDom(item.badge)}</span>
          </div>
          <div class="dir-card-desc">\${escapeDom(desc)}</div>
        \`;
        grid.appendChild(a);
      }
    }

    function updateCatalogVisibility() {
      const mode = document.getElementById("catalogMode").value;
      document.getElementById("customCatalogWrap").style.display = mode === "custom" ? "block" : "none";
      document.getElementById("catalogPromoTip").style.display = mode === "cinemeta" ? "flex" : "none";
    }

    function parseAddonLines() {
      return document
        .getElementById("torrentAddons")
        .value.split(/[\\r\\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    function parseCatalogLines() {
      return document
        .getElementById("jellyfinCatalogUrls")
        .value.split(/[\\r\\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 6);
    }

    function collectServerSettings() {
      const backend = getSelectedBackend();
      const catalogMode = document.getElementById("catalogMode").value;
      const customCatUrls = parseCatalogLines();
      const resolvedCatalogUrls =
        catalogMode === "custom" && customCatUrls.length > 0
          ? customCatUrls
          : [STATE.defaultCinemetaUrl];
      const payload = {
        streamBackend: backend,
        streamMode: document.getElementById("streamMode").value,
        stremioInternalUrl: document.getElementById("stremioInternalUrl").value.trim(),
        stremioPublicUrl: document.getElementById("stremioPublicUrl").value.trim(),
        torrserverUrl: document.getElementById("torrserverUrl").value.trim(),
        torrserverPublicUrl: document.getElementById("torrserverPublicUrl").value.trim(),
        torrserverUsername: document.getElementById("torrserverUsername").value.trim(),
        torrentAddons: parseAddonLines(),
        jellyfinCatalogUrls: resolvedCatalogUrls,
        jellyfinCatalogUrl: resolvedCatalogUrls[0],
        jellyfinMaxViews: Number.parseInt(document.getElementById("jellyfinMaxViews").value, 10) || 15,
        enableCatalogProxy: document.getElementById("enableCatalogProxy").checked,
        enableMediaProbe: document.getElementById("enableMediaProbe").checked,
        enableSkipIntro: document.getElementById("enableSkipIntro").checked,
        jellyfinAllowAutoProfiles: document.getElementById("jellyfinAllowAutoProfiles").checked,
        jellyfinShowPublicUsers: document.getElementById("jellyfinShowPublicUsers").checked,
        jellyfinServerName: document.getElementById("jellyfinServerName").value.trim(),
      };
      const passVal = document.getElementById("torrserverPassword").value;
      if (passVal) payload.torrserverPassword = passVal;
      return payload;
    }

    function buildCfgSegment() {
      const res = [...document.querySelectorAll("#resChips input:checked")].map((i) => i.value);
      const src = [...document.querySelectorAll("#providerList input:checked")].map((i) => i.value);
      const sort = document.getElementById("sortBy").value;
      const maxGb = document.getElementById("maxSizeGb").value;
      const minSeeds = document.getElementById("minSeeders").value;
      const max = document.getElementById("maxStreams").value;
      const noAv1 = document.getElementById("excludeAv1").checked ? "1" : "0";
      const fb = document.getElementById("fallbackOnEmpty").checked ? "1" : "0";
      const langs = getSelectedSubLangs().join(",");
      const audioLang = document.getElementById("preferredAudioLang").value || "";
      const subMode = document.getElementById("subLabelMode").value;
      const bi = document.getElementById("bilingualMode").value;
      const biAuto = document.getElementById("bilingualAuto").value || "none";
      const biStyle = document.getElementById("bilingualStyle").value;
      const maxSubs = document.getElementById("maxSubsPerLang").value;
      const embedSubs = document.getElementById("embedSubtitles").checked ? "1" : "0";
      const compact = document.getElementById("compactFormat").checked ? "1" : "0";
      const prefix = document.getElementById("streamNamePrefix").value.trim();

      const parts = [
        \`res=\${res.join(",") || "4k,1080p,720p,480p"}\`,
        \`sort=\${sort}\`,
        \`maxGb=\${maxGb}\`,
        \`minSeeds=\${minSeeds}\`,
        \`max=\${max}\`,
        \`noAv1=\${noAv1}\`,
        \`fb=\${fb}\`,
        \`src=\${src.join(",") || "torrentio"}\`,
        \`langs=\${langs}\`,
        \`audioLang=\${audioLang || "default"}\`,
        \`subMode=\${subMode}\`,
        \`bi=\${bi}\`,
        \`biAuto=\${biAuto}\`,
        \`biStyle=\${biStyle}\`,
        \`maxSubs=\${maxSubs}\`,
        \`embedSubs=\${embedSubs}\`,
        \`compact=\${compact}\`,
      ];
      if (prefix && prefix !== "[CB]") {
        parts.push(\`prefix=\${encodeURIComponent(prefix)}\`);
      }
      return "cfg:" + parts.join(";");
    }

    function computeClientSideIssues() {
      const issues = [];
      const ss = collectServerSettings();
      const res = [...document.querySelectorAll("#resChips input:checked")];
      const src = [...document.querySelectorAll("#providerList input:checked")];
      const langs = getSelectedSubLangs();
      const biMode = document.getElementById("bilingualMode").value;
      const biAuto = document.getElementById("bilingualAuto").value;

      if (ss.streamBackend === "debrid" && ss.torrentAddons.length === 0) {
        issues.push({
          id: "debrid_missing_addon",
          level: "error",
          target: "card-backend",
          en: "Debrid mode requires at least 1 Debrid Stremio addon URL (e.g. Torrentio Real-Debrid/TorBox, Comet, MediaFusion).",
          vi: "Chế độ Debrid cần dán ít nhất 1 link Debrid Addon (vd Torrentio Real-Debrid/TorBox, Comet, MediaFusion) ở mục 1.",
        });
      }
      if (ss.streamMode === "direct" && ss.streamBackend === "stremio" && !ss.stremioPublicUrl) {
        issues.push({
          id: "direct_missing_public_url",
          level: "error",
          target: "card-backend",
          en: "Direct mode with Stremio Server requires a Public HTTPS URL (or switch Delivery Mode to Proxy).",
          vi: "Chế độ phát Direct với Stremio Server bắt buộc có URL HTTPS công khai (hoặc đổi lại chế độ Proxy).",
        });
      }
      if (ss.streamMode === "direct" && ss.streamBackend === "torrserver" && !ss.torrserverPublicUrl) {
        issues.push({
          id: "direct_missing_public_url",
          level: "error",
          target: "card-backend",
          en: "Direct mode with TorrServer requires a Public HTTPS URL (or switch Delivery Mode to Proxy).",
          vi: "Chế độ phát Direct với TorrServer bắt buộc có URL HTTPS công khai (hoặc đổi lại chế độ Proxy).",
        });
      }
      if (document.getElementById("catalogMode").value === "custom" && parseCatalogLines().length === 0) {
        issues.push({
          id: "catalog_custom_empty",
          level: "warn",
          target: "card-catalog",
          en: "Multi/Custom Catalog mode is selected, but no Catalog Addon URL is pasted — CineBridge will fall back to Cinemeta (English).",
          vi: "Bạn đang chọn Gộp / Kho phim tùy chỉnh nhưng chưa dán link nào — CineBridge sẽ tạm dùng Cinemeta (tiếng Anh).",
        });
      }
      if (res.length === 0) {
        issues.push({
          id: "no_res_selected",
          level: "warn",
          target: "card-filters",
          en: "No video resolutions selected — select at least 1 resolution (e.g. 1080p, 4K).",
          vi: "Chưa chọn độ phân giải nào — hãy chọn ít nhất 1 mức (vd 1080p, 4K).",
        });
      }
      if (ss.streamBackend !== "debrid" && src.length === 0 && ss.torrentAddons.length === 0) {
        issues.push({
          id: "no_sources_selected",
          level: "error",
          target: "card-sources",
          en: "No stream sources enabled. Tick at least 1 P2P scraper or add a Custom Addon URL.",
          vi: "Chưa bật nguồn tìm phim nào. Hãy tick ít nhất 1 nguồn P2P hoặc thêm link Custom Addon.",
        });
      }
      if (biMode !== "off" && langs.length < 2) {
        issues.push({
          id: "bilingual_single_lang",
          level: "warn",
          target: "card-subtitles",
          en: \`Bilingual merge is enabled, but only 1 subtitle language (\${langs[0]}) is selected. Choose 2 languages (e.g. vie,eng or spa,eng).\`,
          vi: \`Đang bật phụ đề song ngữ nhưng mới chọn 1 ngôn ngữ (\${langs[0]}). Hãy chọn cặp 2 ngôn ngữ (vd vie,eng) để ghép song ngữ.\`,
        });
      }
      if (
        biAuto &&
        biAuto !== "none" &&
        biAuto !== "bi-l1" &&
        biAuto !== "bi-l2" &&
        !langs.includes(biAuto)
      ) {
        issues.push({
          id: "auto_sub_mismatch",
          level: "warn",
          target: "card-subtitles",
          en: \`Auto-select subtitle (\${biAuto.toUpperCase()}) is not in your selected Subtitle Languages.\`,
          vi: \`Phụ đề tự bật (\${biAuto.toUpperCase()}) không nằm trong danh sách ngôn ngữ phụ đề đã chọn.\`,
        });
      }
      return issues;
    }

    function renderStatusPills(diag) {
      const pillB = document.getElementById("pillBackend");
      const pillC = document.getElementById("pillCatalog");
      const pillS = document.getElementById("pillStorage");
      if (!diag || !diag.status) return;

      const b = diag.status.backend || {};
      const bName = b.type === "torrserver" ? "TorrServer" : b.type === "debrid" ? "Debrid" : "Stremio Server";
      pillB.className = "pill " + (b.reachable ? "ok" : "error");
      document.getElementById("pillBackendText").textContent = b.reachable
        ? \`\${bName}: \${b.detail || "OK"}\${b.latencyMs ? \` (\${b.latencyMs}ms)\` : ""}\`
        : \`\${bName}: \${b.error || (currentLang === "vi" ? "Không kết nối được" : "Unreachable")}\`;

      const c = diag.status.catalog || {};
      pillC.className = "pill " + (c.reachable ? "ok" : "warn");
      document.getElementById("pillCatalogText").textContent = c.reachable
        ? \`Catalog: \${c.name || (c.isDefault ? "Cinemeta" : "Custom")}\${c.catalogCount ? \` (\${c.catalogCount})\` : ""}\`
        : \`Catalog: \${currentLang === "vi" ? "Lỗi (dùng dự phòng)" : "Fallback Cinemeta"}\`;

      const s = diag.status.storage || {};
      if (!s.configured) {
        pillS.className = "pill warn";
        document.getElementById("pillStorageText").textContent =
          currentLang === "vi" ? "Lưu trữ: Chỉ RAM (chưa mount /data)" : "Storage: RAM only (/data unmounted)";
      } else if (!s.writable) {
        pillS.className = "pill error";
        document.getElementById("pillStorageText").textContent =
          currentLang === "vi" ? "Lưu trữ: Lỗi quyền ghi /data" : "Storage: /data not writable";
      } else {
        pillS.className = "pill ok";
        document.getElementById("pillStorageText").textContent =
          currentLang === "vi" ? "Lưu trữ: /data bền vững" : "Storage: /data persistent";
      }
    }

    function renderDiagnosticsPanel() {
      const panel = document.getElementById("diagPanel");
      const clientIssues = computeClientSideIssues();
      const clientIds = new Set(clientIssues.map((i) => i.id));
      const serverIssues = (lastServerDiag?.issues || []).filter((i) => {
        // Avoid duplicating issues now evaluated live by form controls
        if (clientIds.has(i.id)) return false;
        if (
          ["debrid_missing_addon", "direct_missing_public_url", "no_sources_selected", "bilingual_single_lang", "auto_sub_mismatch"].includes(
            i.id
          )
        ) {
          return false;
        }
        return true;
      });

      const merged = [...clientIssues, ...serverIssues];
      const weight = { error: 0, warn: 1, info: 2 };
      merged.sort((a, b) => (weight[a.level] ?? 9) - (weight[b.level] ?? 9));

      const hasProblems = merged.some((i) => i.level === "error" || i.level === "warn");
      panel.innerHTML = "";

      if (!hasProblems) {
        const okEl = document.createElement("div");
        okEl.className = "diag-item ok";
        okEl.innerHTML = \`<div class="diag-body"><span class="diag-icon">✅</span><span>\${escapeDom(t("allHealthy"))}</span></div>\`;
        panel.appendChild(okEl);
      }

      for (const item of merged) {
        const icon = item.level === "error" ? "🔴" : item.level === "warn" ? "🟡" : "💡";
        const msg = currentLang === "vi" ? item.vi || item.en : item.en || item.vi;
        const row = document.createElement("div");
        row.className = \`diag-item \${item.level}\`;
        const jumpBtn = item.target
          ? \`<button type="button" class="diag-jump" data-jump="\${escapeDom(item.target)}">\${escapeDom(t("jumpFix"))}</button>\`
          : "";
        row.innerHTML = \`<div class="diag-body"><span class="diag-icon">\${icon}</span><span>\${escapeDom(msg)}</span></div>\${jumpBtn}\`;
        panel.appendChild(row);
      }

      panel.querySelectorAll("[data-jump]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const el = document.getElementById(btn.dataset.jump);
          if (!el) return;
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          el.classList.add("highlight");
          setTimeout(() => el.classList.remove("highlight"), 1800);
        });
      });
    }

    function computeSnapshot() {
      return JSON.stringify({ cfg: buildCfgSegment(), ss: collectServerSettings() });
    }

    function updateDirtyState() {
      const cur = computeSnapshot();
      isDirty = Boolean(savedSnapshot && cur !== savedSnapshot);
      document.getElementById("stickyBar").classList.toggle("visible", isDirty);
    }

    function updateUrls() {
      const cfg = buildCfgSegment();
      const baseManifest = \`\${STATE.addonPublicBase}/\${STATE.tokenEncoded}/manifest.json\`;
      const pinnedManifest = \`\${STATE.addonPublicBase}/\${STATE.tokenEncoded}/\${cfg}/manifest.json\`;

      document.getElementById("manifestBaseUrlBox").textContent = baseManifest;
      document.getElementById("manifestUrlBox").textContent = pinnedManifest;
      document.getElementById("stremioInstallBtn").href =
        "stremio://" + baseManifest.replace(/^https?:\\/\\//, "");

      if (STATE.jellyfinEnabled) {
        const jfBase = \`\${STATE.addonPublicBase}/jf\`;
        const jfPinned = \`\${STATE.addonPublicBase}/jf/\${cfg}\`;
        document.getElementById("jfBaseUrlBox").textContent = jfBase;
        document.getElementById("jfUrlBox").textContent = jfPinned;
        const passText = STATE.jellyfinCustomPassword
          ? currentLang === "vi"
            ? "Mật khẩu JELLYFIN_PASSWORD"
            : "your JELLYFIN_PASSWORD"
          : currentLang === "vi"
            ? "SECRET_TOKEN của bạn"
            : "your SECRET_TOKEN";
        const autoProf = document.getElementById("jellyfinAllowAutoProfiles").checked;
        document.getElementById("jfHint").textContent = autoProf
          ? currentLang === "vi"
            ? \`Đăng nhập — Username: nhập tên bất kỳ để tự tạo profile riêng (vd: \${STATE.jellyfinUsername}, Minh, Linh...) · Password: \${passText}\`
            : \`Login — Username: any name (auto-creates a separate profile, e.g. \${STATE.jellyfinUsername}, Alex, Sam) · Password: \${passText}\`
          : currentLang === "vi"
            ? \`Đăng nhập — Username: \${STATE.jellyfinUsername} · Password: \${passText}\`
            : \`Login — Username: \${STATE.jellyfinUsername} · Password: \${passText}\`;
      } else {
        document.getElementById("jfPane").style.display = "none";
      }

      document.querySelectorAll("#resChips .chip").forEach((chip) => {
        chip.classList.toggle("active", chip.querySelector("input").checked);
      });

      const ss = collectServerSettings();
      document.getElementById("headerBadge").textContent = \`v\${STATE.appVersion} · \${ss.streamBackend} · \${ss.streamMode}\`;
      updateBackendVisibility();
      updateCatalogVisibility();
      renderDiagnosticsPanel();
      updateDirtyState();
    }

    function renderProviders() {
      const list = document.getElementById("providerList");
      const currentChecked = new Set(
        list.children.length > 0
          ? [...list.querySelectorAll("input:checked")].map((i) => i.value)
          : p.sources || ["torrentio", "stremthru", "torrentsdb"]
      );
      list.innerHTML = "";
      for (const prov of STATE.providers) {
        const el = document.createElement("label");
        el.className = "provider";
        const checked = currentChecked.has(prov.id) ? "checked" : "";
        const stClass = prov.healthState === "open" ? "st-warn" : "st-ok";
        const stLabel = prov.healthState === "open" ? t("statusCooldown") : t("statusOk");
        const desc = currentLang === "vi" ? prov.descriptionVi : prov.description;
        el.innerHTML = \`
          <div class="provider-left">
            <input type="checkbox" value="\${escapeDom(prov.id)}" \${checked} />
            <div>
              <div class="provider-name">\${escapeDom(prov.label)}</div>
              <div class="provider-desc">\${escapeDom(desc)}</div>
            </div>
          </div>
          <span class="status-dot \${stClass}">\${stLabel}</span>
        \`;
        el.querySelector("input").addEventListener("change", updateUrls);
        list.appendChild(el);
      }
    }

    function applyTranslations() {
      document.documentElement.lang = currentLang;
      document.getElementById("langEnBtn").classList.toggle("active", currentLang === "en");
      document.getElementById("langViBtn").classList.toggle("active", currentLang === "vi");
      document.querySelectorAll("[data-i18n]").forEach((el) => {
        const key = el.getAttribute("data-i18n");
        if (key && I18N[currentLang][key] !== undefined) {
          el.textContent = I18N[currentLang][key];
        }
      });
      if (srv.hasTorrserverPassword) {
        document.getElementById("torrPassLblSpan").textContent = t("torrPassSaved");
      }
      renderProviders();
      renderCatalogBuilders();
      renderProfilesList();
      rebuildAutoSubDropdown();
      renderStatusPills(lastServerDiag);
      updateUrls();
    }

    function setFormFromState(prefsObj, serverObj) {
      // Backend & Server settings
      const bVal = serverObj.streamBackend || "stremio";
      document.querySelectorAll('#backendSelector input[name="streamBackend"]').forEach((r) => {
        r.checked = r.value === bVal;
      });
      document.getElementById("streamMode").value = serverObj.streamMode || "proxy";
      document.getElementById("stremioInternalUrl").value = serverObj.stremioInternalUrl || "";
      document.getElementById("stremioPublicUrl").value = serverObj.stremioPublicUrl || "";
      document.getElementById("torrserverUrl").value = serverObj.torrserverUrl || "";
      document.getElementById("torrserverPublicUrl").value = serverObj.torrserverPublicUrl || "";
      document.getElementById("torrserverUsername").value = serverObj.torrserverUsername || "";
      document.getElementById("torrserverPassword").value = "";
      document.getElementById("torrentAddons").value = (serverObj.torrentAddons || []).join("\\n");

      const catUrls =
        Array.isArray(serverObj.jellyfinCatalogUrls) && serverObj.jellyfinCatalogUrls.length > 0
          ? serverObj.jellyfinCatalogUrls.map((u) => String(u).replace(/\\/+$/, ""))
          : [(serverObj.jellyfinCatalogUrl || STATE.defaultCinemetaUrl).replace(/\\/+$/, "")];
      const isDefaultOnly = catUrls.length === 1 && catUrls[0] === STATE.defaultCinemetaUrl;
      document.getElementById("catalogMode").value = isDefaultOnly ? "cinemeta" : "custom";
      document.getElementById("jellyfinCatalogUrls").value = isDefaultOnly ? "" : catUrls.join("\\n");
      const maxViewsSel = document.getElementById("jellyfinMaxViews");
      const mvStr = String(serverObj.jellyfinMaxViews || 15);
      maxViewsSel.value = [...maxViewsSel.options].some((o) => o.value === mvStr) ? mvStr : "15";
      document.getElementById("jellyfinServerName").value = serverObj.jellyfinServerName || "";
      document.getElementById("jellyfinAllowAutoProfiles").checked =
        serverObj.jellyfinAllowAutoProfiles !== false;
      document.getElementById("jellyfinShowPublicUsers").checked = Boolean(
        serverObj.jellyfinShowPublicUsers
      );
      document.getElementById("enableMediaProbe").checked = serverObj.enableMediaProbe !== false;
      document.getElementById("enableSkipIntro").checked = serverObj.enableSkipIntro !== false;
      document.getElementById("enableCatalogProxy").checked = Boolean(serverObj.enableCatalogProxy);

      // Filters & Subtitles
      const resSet = new Set(prefsObj.resolutions || ["4k", "1080p", "720p", "480p"]);
      document.querySelectorAll("#resChips input").forEach((inp) => {
        inp.checked = resSet.has(inp.value);
      });
      document.getElementById("sortBy").value = prefsObj.sortBy || "balanced";
      document.getElementById("maxSizeGb").value = String(prefsObj.maxSizeGb ?? 0);
      document.getElementById("minSeeders").value = String(prefsObj.minSeeders ?? 0);
      document.getElementById("maxStreams").value = String(prefsObj.maxStreams ?? 30);
      document.getElementById("excludeAv1").checked = Boolean(prefsObj.excludeAv1);
      document.getElementById("fallbackOnEmpty").checked = prefsObj.fallbackOnEmpty !== false;

      const audioLangSel = document.getElementById("preferredAudioLang");
      const audioLangVal = prefsObj.preferredAudioLang || "";
      audioLangSel.value = [...audioLangSel.options].some((o) => o.value === audioLangVal)
        ? audioLangVal
        : "";

      const langsStr = (prefsObj.subLangs || ["eng"]).join(",");
      const langSelect = document.getElementById("subLangs");
      if ([...langSelect.options].some((o) => o.value === langsStr)) {
        langSelect.value = langsStr;
        document.getElementById("customLangsWrap").style.display = "none";
      } else {
        langSelect.value = "custom";
        document.getElementById("customLangsWrap").style.display = "flex";
        document.getElementById("customLangsInput").value = langsStr;
      }

      document.getElementById("subLabelMode").value = prefsObj.subLabelMode || "hybrid";
      const normalizedBi =
        prefsObj.bilingualMode === "en-vi"
          ? "l2-l1"
          : prefsObj.bilingualMode === "vi-en"
            ? "l1-l2"
            : prefsObj.bilingualMode || "l2-l1";
      document.getElementById("bilingualMode").value = normalizedBi;
      rebuildAutoSubDropdown(prefsObj.bilingualAuto || "none");
      document.getElementById("bilingualStyle").value = prefsObj.bilingualStyle || "plain";
      document.getElementById("maxSubsPerLang").value = String(prefsObj.maxSubsPerLang ?? 6);
      document.getElementById("streamNamePrefix").value = prefsObj.streamNamePrefix || "[CB]";
      document.getElementById("compactFormat").checked = prefsObj.compactFormat !== false;
      document.getElementById("embedSubtitles").checked = prefsObj.embedSubtitles !== false;

      const srcSet = new Set(prefsObj.sources || ["torrentio", "stremthru", "torrentsdb"]);
      document.querySelectorAll("#providerList input").forEach((inp) => {
        inp.checked = srcSet.has(inp.value);
      });
    }

    let currentProfiles = Array.isArray(STATE.profiles) ? STATE.profiles : [];

    function renderProfilesList() {
      const sec = document.getElementById("profilesSection");
      if (!STATE.jellyfinEnabled) {
        sec.style.display = "none";
        return;
      }
      sec.style.display = "block";
      document.getElementById("profilesCountBadge").textContent = \`\${currentProfiles.length} profiles\`;
      const wrap = document.getElementById("profilesList");
      wrap.innerHTML = "";
      for (const prof of currentProfiles) {
        const row = document.createElement("div");
        row.style.cssText =
          "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid var(--border);border-radius:10px;background:var(--card-2);font-size:0.84rem;flex-wrap:wrap;";
        const badges = [];
        if (prof.isPrimary) {
          badges.push(\`<span class="tag-pill tag-rec">\${escapeDom(t("profilePrimary"))}</span>\`);
        }
        if (prof.hasCustomPassword) {
          badges.push(\`<span class="tag-pill tag-opt">\${escapeDom(t("profileCustomPw"))}</span>\`);
        }
        const stats = \`🎬 \${prof.watchedCount || 0} · ❤️ \${prof.favoriteCount || 0}\`;
        const btns = [];
        if (prof.hasCustomPassword) {
          btns.push(
            \`<button type="button" class="btn-ghost btn-sm" data-prof-reset="\${escapeDom(prof.id)}">\${escapeDom(t("profileResetPw"))}</button>\`
          );
        }
        if (!prof.isPrimary) {
          btns.push(
            \`<button type="button" class="btn-ghost btn-sm" style="color:var(--danger)" data-prof-del="\${escapeDom(prof.id)}">\${escapeDom(t("profileDelete"))}</button>\`
          );
        }
        row.innerHTML = \`
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong>\${escapeDom(prof.username)}</strong>
            \${badges.join(" ")}
            <span style="color:var(--muted);font-size:0.78rem;">\${stats}</span>
          </div>
          <div style="display:flex;gap:6px;">\${btns.join("")}</div>
        \`;
        wrap.appendChild(row);
      }

      const runProfileAction = async (action, userId) => {
        const toast = document.getElementById("profilesToast");
        toast.className = "toast";
        try {
          const res = await fetch(\`\${STATE.addonPublicBase}/\${STATE.tokenEncoded}/api/profiles\`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action, userId }),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) {
            toast.className = "toast err";
            toast.textContent = "❌ " + (data.error || ("HTTP " + res.status));
            return;
          }
          currentProfiles = Array.isArray(data.profiles) ? data.profiles : currentProfiles;
          renderProfilesList();
          toast.textContent = "✅ Updated";
        } catch (err) {
          toast.className = "toast err";
          toast.textContent = "❌ " + err.message;
        }
      };

      wrap.querySelectorAll("[data-prof-reset]").forEach((btn) => {
        btn.addEventListener("click", () => runProfileAction("reset-password", btn.dataset.profReset));
      });
      wrap.querySelectorAll("[data-prof-del]").forEach((btn) => {
        btn.addEventListener("click", () => runProfileAction("delete", btn.dataset.profDel));
      });
    }

    async function fetchLiveDiagnostics() {
      const btn = document.getElementById("refreshDiagBtn");
      btn.disabled = true;
      btn.textContent = t("checking");
      try {
        const res = await fetch(\`\${STATE.addonPublicBase}/\${STATE.tokenEncoded}/api/diagnostics\`);
        const data = await res.json();
        if (res.ok && data) {
          lastServerDiag = data;
          renderStatusPills(data);
          renderDiagnosticsPanel();
        }
      } catch {}
      btn.disabled = false;
      btn.textContent = t("refreshDiag");
    }

    async function saveAllToServer() {
      const toast = document.getElementById("toast");
      toast.className = "toast";
      toast.textContent = t("saving");
      document.getElementById("saveDefaultsBtn").disabled = true;
      document.getElementById("stickySaveBtn").disabled = true;
      try {
        const cfg = buildCfgSegment();
        const serverSettings = collectServerSettings();
        const res = await fetch(\`\${STATE.addonPublicBase}/\${STATE.tokenEncoded}/api/save-defaults\`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cfgSegment: cfg, serverSettings }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          const msg = Array.isArray(data?.errors) ? data.errors.join(" | ") : data?.error || ("HTTP " + res.status);
          toast.className = "toast err";
          toast.textContent = "❌ " + msg;
        } else {
          Object.assign(p, data.prefs || {});
          Object.assign(srv, data.serverSettings || {});
          document.getElementById("torrserverPassword").value = "";
          if (srv.hasTorrserverPassword) {
            document.getElementById("torrPassLblSpan").textContent = t("torrPassSaved");
          }
          if (srv.jellyfinServerName) {
            document.getElementById("headerTitle").textContent = srv.jellyfinServerName;
          }
          if (data.diagnostics) {
            lastServerDiag = data.diagnostics;
            renderStatusPills(data.diagnostics);
          }
          savedSnapshot = computeSnapshot();
          updateUrls();
          if (data.persistedToDisk) {
            toast.className = "toast";
            toast.textContent = t("savedDisk");
          } else {
            toast.className = "toast warn";
            toast.textContent = t("savedRam") + (data.diskError ? \` (\${data.diskError})\` : "");
          }
        }
      } catch (err) {
        toast.className = "toast err";
        toast.textContent = "❌ " + err.message;
      } finally {
        document.getElementById("saveDefaultsBtn").disabled = false;
        document.getElementById("stickySaveBtn").disabled = false;
      }
    }

    function init() {
      renderProviders();
      setFormFromState(p, srv);
      applyTranslations();
      savedSnapshot = computeSnapshot();
      updateDirtyState();

      document.getElementById("langEnBtn").addEventListener("click", () => {
        currentLang = "en";
        try { localStorage.setItem("cinebridge_ui_lang", "en"); } catch {}
        applyTranslations();
      });
      document.getElementById("langViBtn").addEventListener("click", () => {
        currentLang = "vi";
        try { localStorage.setItem("cinebridge_ui_lang", "vi"); } catch {}
        applyTranslations();
      });

      document.querySelectorAll('#backendSelector input[name="streamBackend"]').forEach((r) => {
        r.addEventListener("change", updateUrls);
      });
      document.getElementById("catalogMode").addEventListener("change", updateUrls);
      document.getElementById("switchCustomCatBtn").addEventListener("click", () => {
        document.getElementById("catalogMode").value = "custom";
        updateUrls();
        document.getElementById("jellyfinCatalogUrls").focus();
      });
      document.getElementById("addCinemetaBtn").addEventListener("click", () => {
        const lines = parseCatalogLines();
        if (!lines.includes(STATE.defaultCinemetaUrl)) {
          lines.push(STATE.defaultCinemetaUrl);
          document.getElementById("jellyfinCatalogUrls").value = lines.join("\\n");
          updateUrls();
        }
      });
      document.getElementById("subLangs").addEventListener("change", () => {
        const isCustom = document.getElementById("subLangs").value === "custom";
        document.getElementById("customLangsWrap").style.display = isCustom ? "flex" : "none";
        rebuildAutoSubDropdown();
        updateUrls();
      });
      document.getElementById("customLangsInput").addEventListener("input", () => {
        rebuildAutoSubDropdown();
        updateUrls();
      });

      document.querySelectorAll("input, select, textarea").forEach((el) => {
        if (el.id === "subLangs" || el.id === "customLangsInput") return;
        el.addEventListener("change", updateUrls);
        if (el.tagName === "TEXTAREA" || el.type === "text" || el.type === "password") {
          el.addEventListener("input", updateUrls);
        }
      });

      document.getElementById("refreshDiagBtn").addEventListener("click", fetchLiveDiagnostics);
      document.getElementById("saveDefaultsBtn").addEventListener("click", saveAllToServer);
      document.getElementById("stickySaveBtn").addEventListener("click", saveAllToServer);

      document.getElementById("testBackendBtn").addEventListener("click", async () => {
        const toast = document.getElementById("backendTestToast");
        toast.className = "toast";
        toast.textContent = t("testingBackend");
        try {
          const res = await fetch(\`\${STATE.addonPublicBase}/\${STATE.tokenEncoded}/api/test-backend\`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ target: "backend", serverSettings: collectServerSettings() }),
          });
          const data = await res.json();
          if (!res.ok) {
            toast.className = "toast err";
            toast.textContent = "❌ " + (data.error || ("HTTP " + res.status));
            return;
          }
          const r = data.result || {};
          if (r.reachable) {
            toast.className = "toast";
            toast.textContent = \`✅ Connected: \${r.detail || r.type} (\${r.latencyMs}ms)\`;
          } else {
            toast.className = "toast err";
            toast.textContent = \`❌ Unreachable: \${r.error || "failed"}\`;
          }
        } catch (err) {
          toast.className = "toast err";
          toast.textContent = "❌ " + err.message;
        }
      });

      document.getElementById("testCatalogBtn").addEventListener("click", async () => {
        const toast = document.getElementById("catalogTestToast");
        toast.className = "toast";
        toast.textContent = t("testingCatalog");
        try {
          const urls = parseCatalogLines();
          const res = await fetch(\`\${STATE.addonPublicBase}/\${STATE.tokenEncoded}/api/test-backend\`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ target: "catalog", catalogUrls: urls }),
          });
          const data = await res.json();
          if (!res.ok) {
            toast.className = "toast err";
            toast.textContent = "❌ " + (data.error || ("HTTP " + res.status));
            return;
          }
          const r = data.result || {};
          const items = Array.isArray(r.items) ? r.items : [r];
          const summary = items
            .map((it) =>
              it.reachable
                ? \`✅ \${it.name} (\${it.catalogCount} catalogs, \${it.latencyMs}ms)\`
                : \`❌ \${it.url} (\${it.error || "failed"})\`
            )
            .join("  |  ");
          toast.className = r.allReachable ? "toast" : r.reachable ? "toast warn" : "toast err";
          toast.textContent = summary || (r.reachable ? "✅ OK" : "❌ Unreachable");
        } catch (err) {
          toast.className = "toast err";
          toast.textContent = "❌ " + err.message;
        }
      });

      const copyWithToast = async (text, toastId, msg) => {
        const el = document.getElementById(toastId);
        el.className = "toast";
        try {
          await navigator.clipboard.writeText(text);
          el.textContent = msg;
        } catch {
          el.textContent = "Copy manually from box above.";
        }
      };

      document.getElementById("copyJfBaseBtn").addEventListener("click", () =>
        copyWithToast(document.getElementById("jfBaseUrlBox").textContent, "jfToast", t("copiedBase"))
      );
      document.getElementById("copyJfBtn").addEventListener("click", () =>
        copyWithToast(document.getElementById("jfUrlBox").textContent, "jfToast", t("copiedPinned"))
      );
      document.getElementById("copyBaseBtn").addEventListener("click", () =>
        copyWithToast(document.getElementById("manifestBaseUrlBox").textContent, "stremioToast", t("copiedBase"))
      );
      document.getElementById("copyBtn").addEventListener("click", () =>
        copyWithToast(document.getElementById("manifestUrlBox").textContent, "stremioToast", t("copiedPinned"))
      );

      document.getElementById("resetBtn").addEventListener("click", () => {
        setFormFromState(p, srv);
        renderProviders();
        updateUrls();
        savedSnapshot = computeSnapshot();
        updateDirtyState();
        const toast = document.getElementById("toast");
        toast.className = "toast";
        toast.textContent = t("resetDone");
      });

      document.getElementById("testBtn").addEventListener("click", async () => {
        const box = document.getElementById("previewBox");
        box.style.display = "block";
        box.textContent = t("testingStream");
        const cfg = buildCfgSegment();
        const testUrl = \`\${STATE.addonPublicBase}/\${STATE.tokenEncoded}/\${cfg}/stream/movie/tt1375666.json\`;
        try {
          const started = performance.now();
          const res = await fetch(testUrl);
          const data = await res.json();
          const ms = Math.round(performance.now() - started);
          const streams = Array.isArray(data.streams) ? data.streams : [];
          if (streams.length === 0) {
            box.innerHTML = \`<div style="color:var(--warn)">⚠️ 0 streams (\${ms}ms). Check Backend/Debrid settings or relax filters.</div>\`;
            return;
          }
          const subCount = Array.isArray(streams[0].subtitles) ? streams[0].subtitles.length : 0;
          const top = streams.slice(0, 6);
          box.innerHTML =
            \`<div style="color:var(--ok);margin-bottom:8px;font-weight:600">✅ \${streams.length} streams · \${subCount} embedded subs (\${ms}ms)</div>\` +
            top
              .map(
                (s) =>
                  \`<div class="preview-item"><div class="preview-name">\${escapeDom(s.name)}</div><div class="preview-title">\${escapeDom(s.title)}</div></div>\`
              )
              .join("");
        } catch (err) {
          box.innerHTML = \`<div style="color:var(--danger)">❌ Error: \${escapeDom(err.message)}</div>\`;
        }
      });

      // Run async live network diagnostics right after fast initial paint
      fetchLiveDiagnostics();
    }

    init();
  </script>
</body>
</html>`;
}
