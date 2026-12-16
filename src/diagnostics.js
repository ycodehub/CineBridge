/**
 * Live Setup Diagnostics & Smart Warning Engine for CineBridge.
 *
 * Checks backend connectivity, catalog manifest reachability, persistent `/data`
 * write access, Debrid/Direct mode prerequisites, security hygiene, and subtitle
 * configuration consistency — returning bilingual (EN / VI) actionable hints.
 */

import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CINEMETA_URL, getDefaultPreferences } from "./presets.js";

const PLACEHOLDER_TOKEN_RE = /^(change-?me|thay-?bang|replace-?me|your-?token|secret|password|admin|123456|test)/i;
const LOCALHOST_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/i;

/**
 * Safely checks whether `dataDir` exists and is writable without leaving stray files behind.
 */
export function checkDataDirWritable(dataDir) {
  if (!dataDir) {
    return { configured: false, writable: false, error: null };
  }
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const probeFile = path.join(dataDir, `.cb-write-probe-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probeFile, "ok", "utf8");
    fs.unlinkSync(probeFile);
    return { configured: true, writable: true, error: null };
  } catch (err) {
    return {
      configured: true,
      writable: false,
      error: err?.code ? `${err.code}: ${err.message}` : String(err?.message || err),
    };
  }
}

/**
 * Probes a Stremio catalog addon `/manifest.json` to verify reachability and catalog count.
 */
export async function probeCatalogAddon(catalogBaseUrl, userAgent = "CineBridge", timeoutMs = 3500) {
  const base = String(catalogBaseUrl || DEFAULT_CINEMETA_URL).replace(/\/+$/, "");
  const startedAt = Date.now();
  try {
    const res = await fetch(`${base}/manifest.json`, {
      headers: {
        accept: "application/json",
        "user-agent": userAgent,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      return {
        reachable: false,
        url: base,
        isDefault: base === DEFAULT_CINEMETA_URL,
        name: "",
        catalogCount: 0,
        latencyMs,
        error: `HTTP ${res.status}`,
      };
    }
    const manifest = await res.json();
    const catalogs = Array.isArray(manifest?.catalogs) ? manifest.catalogs : [];
    return {
      reachable: true,
      url: base,
      isDefault: base === DEFAULT_CINEMETA_URL,
      name: String(manifest?.name || "Catalog Addon"),
      catalogCount: catalogs.length,
      latencyMs,
      error: null,
    };
  } catch (err) {
    return {
      reachable: false,
      url: base,
      isDefault: base === DEFAULT_CINEMETA_URL,
      name: "",
      catalogCount: 0,
      latencyMs: Date.now() - startedAt,
      error: err?.message || "Connection failed",
    };
  }
}

/**
 * Probes one or multiple Stremio catalog addon `/manifest.json` endpoints in parallel.
 */
export async function probeCatalogAddons(catalogBaseUrls = [], userAgent = "CineBridge", timeoutMs = 3500) {
  const list = (Array.isArray(catalogBaseUrls) ? catalogBaseUrls : [catalogBaseUrls])
    .map((u) => String(u || "").trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const effective = list.length > 0 ? [...new Set(list)] : [DEFAULT_CINEMETA_URL];
  const results = await Promise.all(
    effective.map((u) => probeCatalogAddon(u, userAgent, timeoutMs))
  );
  const reachableResults = results.filter((r) => r.reachable);
  const totalCatalogs = reachableResults.reduce((acc, r) => acc + (r.catalogCount || 0), 0);
  const first = results[0];
  return {
    reachable: reachableResults.length > 0,
    allReachable: reachableResults.length === results.length,
    totalAddons: results.length,
    reachableCount: reachableResults.length,
    url: first?.url || DEFAULT_CINEMETA_URL,
    isDefault: results.length === 1 && Boolean(first?.isDefault),
    name:
      results.length === 1
        ? first?.name || (first?.isDefault ? "Cinemeta" : "Custom Catalog")
        : `${reachableResults.length}/${results.length} addons`,
    catalogCount: totalCatalogs,
    latencyMs: Math.max(0, ...results.map((r) => r.latencyMs || 0)),
    error: reachableResults.length === 0 ? first?.error || "Connection failed" : null,
    items: results,
  };
}

/**
 * Evaluates all live setup & configuration diagnostics for `/configure` and `/api/diagnostics`.
 */
export async function runSetupDiagnostics({
  config,
  prefs = null,
  stremioClient = null,
  addonPublicBase = "",
  probeNetwork = true,
} = {}) {
  const activePrefs = prefs || getDefaultPreferences(config);
  const issues = [];

  const storage = checkDataDirWritable(config.jellyfinDataDir);

  let backend = {
    type: config.streamBackend || "stremio",
    mode: config.streamMode || "proxy",
    reachable: config.streamBackend === "debrid" ? (config.torrentAddons || []).length > 0 : false,
    status: 0,
    latencyMs: 0,
    detail: "",
    error: null,
  };

  const catalogUrls =
    Array.isArray(config.jellyfinCatalogUrls) && config.jellyfinCatalogUrls.length > 0
      ? config.jellyfinCatalogUrls
      : [config.jellyfinCatalogUrl || DEFAULT_CINEMETA_URL];

  let catalog = {
    reachable: true,
    allReachable: true,
    totalAddons: catalogUrls.length,
    reachableCount: catalogUrls.length,
    url: catalogUrls[0],
    isDefault: catalogUrls.length === 1 && catalogUrls[0] === DEFAULT_CINEMETA_URL,
    name:
      catalogUrls.length === 1
        ? catalogUrls[0] === DEFAULT_CINEMETA_URL
          ? "Cinemeta"
          : "Custom Catalog"
        : `${catalogUrls.length} addons`,
    catalogCount: 0,
    latencyMs: 0,
    error: null,
    items: [],
  };

  if (probeNetwork) {
    const [backendRes, catalogRes] = await Promise.all([
      stremioClient?.testBackend
        ? stremioClient.testBackend()
        : Promise.resolve(backend),
      probeCatalogAddons(catalogUrls, config.userAgent),
    ]);
    backend = { ...backend, ...backendRes };
    catalog = catalogRes;
  }

  // 1. Debrid backend missing custom addon URL
  if (config.streamBackend === "debrid" && (!config.torrentAddons || config.torrentAddons.length === 0)) {
    issues.push({
      id: "debrid_missing_addon",
      level: "error",
      target: "card-backend",
      en: "Debrid mode requires at least 1 Debrid-configured Stremio addon URL (e.g. Torrentio with Real-Debrid / TorBox, Comet, or MediaFusion). Paste it in Streaming Backend → Custom / Debrid Addons.",
      vi: "Chế độ Debrid cần ít nhất 1 link Stremio Addon đã gắn key Debrid (vd Torrentio Real-Debrid/TorBox, Comet hoặc MediaFusion). Hãy dán link vào mục Backend → Addon tùy chỉnh / Debrid.",
    });
  }

  // 2. Backend unreachable (Stremio Server or TorrServer)
  if (probeNetwork && config.streamBackend !== "debrid" && !backend.reachable) {
    if (config.streamBackend === "torrserver" && backend.status === 401) {
      issues.push({
        id: "torrserver_auth_required",
        level: "error",
        target: "card-backend",
        en: "TorrServer responded HTTP 401 (Authentication Required). Enter your TorrServer username & password below and click Save.",
        vi: "TorrServer trả về lỗi HTTP 401 (yêu cầu đăng nhập). Hãy nhập Username & Password của TorrServer bên dưới rồi bấm Lưu.",
      });
    } else if (config.streamBackend === "torrserver") {
      issues.push({
        id: "backend_unreachable",
        level: "error",
        target: "card-backend",
        en: `Cannot reach TorrServer at ${config.torrserverUrl} (${backend.error || "unreachable"}). Ensure the torrserver container is running on the same Docker network, or switch Backend.`,
        vi: `Không kết nối được tới TorrServer tại ${config.torrserverUrl} (${backend.error || "không phản hồi"}). Kiểm tra container torrserver có đang chạy cùng Docker network không, hoặc đổi Backend.`,
      });
    } else {
      issues.push({
        id: "backend_unreachable",
        level: "error",
        target: "card-backend",
        en: `Cannot reach Stremio Server at ${config.stremioInternalUrl} (${backend.error || "unreachable"}). Verify stremio-server is running on the same Docker network, or switch to TorrServer / Debrid.`,
        vi: `Không kết nối được tới Stremio Server tại ${config.stremioInternalUrl} (${backend.error || "không phản hồi"}). Kiểm tra container stremio-server cùng Docker network, hoặc chuyển sang TorrServer / Debrid.`,
      });
    }
  } else if (probeNetwork && config.streamBackend === "debrid" && !backend.reachable && (config.torrentAddons || []).length > 0) {
    issues.push({
      id: "debrid_addon_unreachable",
      level: "warn",
      target: "card-backend",
      en: `Configured Debrid addon could not be reached right now (${backend.error || "timeout"}). Double-check your manifest URL or API key.`,
      vi: `Không gọi thử được tới Debrid addon vừa cấu hình (${backend.error || "timeout"}). Hãy kiểm tra lại link manifest hoặc API key.`,
    });
  }

  // 3. Direct delivery mode missing public URL for P2P engine
  if (
    config.streamMode === "direct" &&
    config.streamBackend === "stremio" &&
    !config.stremioPublicUrl
  ) {
    issues.push({
      id: "direct_missing_public_url",
      level: "error",
      target: "card-backend",
      en: "Direct mode with Stremio Server requires STREMIO_PUBLIC_URL (HTTPS), or switch Delivery Mode to Proxy (Recommended).",
      vi: "Chế độ phát Direct với Stremio Server cần điền URL công khai (HTTPS), hoặc chuyển về chế độ Proxy (Khuyên dùng).",
    });
  }
  if (
    config.streamMode === "direct" &&
    config.streamBackend === "torrserver" &&
    !config.torrserverPublicUrl
  ) {
    issues.push({
      id: "direct_missing_public_url",
      level: "error",
      target: "card-backend",
      en: "Direct mode with TorrServer requires TORRSERVER_PUBLIC_URL (HTTPS), or switch Delivery Mode to Proxy (Recommended).",
      vi: "Chế độ phát Direct với TorrServer cần điền URL công khai (HTTPS), hoặc chuyển về chế độ Proxy (Khuyên dùng).",
    });
  }

  // 4. Persistent `/data` volume checks
  if (!storage.configured) {
    issues.push({
      id: "data_not_configured",
      level: "warn",
      target: "card-save",
      en: "Persistent /data storage is not mounted. Changes saved here apply immediately in RAM, but will reset on container restart until you mount a /data volume.",
      vi: "Chưa mount thư mục lưu trữ /data. Cấu hình bấm Lưu sẽ áp dụng ngay trong RAM, nhưng sẽ mất khi khởi động lại container nếu chưa mount volume /data.",
    });
  } else if (!storage.writable) {
    issues.push({
      id: "data_not_writable",
      level: "error",
      target: "card-save",
      en: `Storage directory "${config.jellyfinDataDir}" is not writable (${storage.error}). Use a Docker named volume (cinebridge_data:/data) or match host UID/GID (e.g. user: "1026:100" on Synology).`,
      vi: `Không ghi được vào thư mục "${config.jellyfinDataDir}" (${storage.error}). Trên Synology nên dùng named volume (cinebridge_data:/data) hoặc thêm user: "1026:100" trong Compose.`,
    });
  }

  // 5. Catalog reachability & localized catalog hint
  if (probeNetwork && !catalog.reachable) {
    issues.push({
      id: "catalog_unreachable",
      level: "warn",
      target: "card-catalog",
      en: `None of the configured catalog addons responded (${catalog.error}). CineBridge will fall back to Cinemeta (English) until reachable.`,
      vi: `Không có kho phim nào phản hồi (${catalog.error}). CineBridge sẽ tạm dùng kho dự phòng Cinemeta (tiếng Anh).`,
    });
  } else if (probeNetwork && catalog.totalAddons > 1 && !catalog.allReachable) {
    const failed = (catalog.items || []).filter((i) => !i.reachable);
    const failedSummary = failed.map((f) => `${f.url} (${f.error})`).join(", ");
    issues.push({
      id: "catalog_partial_unreachable",
      level: "warn",
      target: "card-catalog",
      en: `${failed.length} of ${catalog.totalAddons} catalog addons failed to respond: ${failedSummary}. Other configured catalogs remain active.`,
      vi: `${failed.length}/${catalog.totalAddons} kho phim không phản hồi: ${failedSummary}. Các kho phim còn lại vẫn hoạt động bình thường.`,
    });
  } else if (catalog.isDefault) {
    issues.push({
      id: "catalog_default_info",
      level: "info",
      target: "card-catalog",
      en: "Using default English catalog (Cinemeta). Want localized titles (Vietnamese, Spanish, Japanese...) or Netflix/Disney+/Trakt shelves? Add 1 or more catalog addons in Section 2.",
      vi: "Đang dùng kho phim mặc định tiếng Anh (Cinemeta). Muốn tên phim Tiếng Việt và kệ Netflix/Disney+/Trakt? Thêm 1 hoặc nhiều Catalog Addon ở Mục 2 bên dưới (đổi ngay không cần restart).",
    });
  }

  // 6. Zero stream sources check
  const enabledBuiltins = (activePrefs.sources || []).filter((s) => s !== "custom");
  const hasCustomAddons = (config.torrentAddons || []).length > 0;
  if (config.streamBackend !== "debrid" && enabledBuiltins.length === 0 && !hasCustomAddons) {
    issues.push({
      id: "no_sources_selected",
      level: "error",
      target: "card-sources",
      en: "No stream sources enabled. Select at least one P2P scraper or add a Custom / Debrid addon URL.",
      vi: "Chưa bật nguồn tìm phim nào. Hãy tick ít nhất 1 nguồn P2P hoặc dán link Custom / Debrid addon.",
    });
  }

  // 7. Bilingual merge vs single subtitle language
  const subLangs = Array.isArray(activePrefs.subLangs) ? activePrefs.subLangs : [];
  if (activePrefs.bilingualMode && activePrefs.bilingualMode !== "off" && subLangs.length < 2) {
    issues.push({
      id: "bilingual_single_lang",
      level: "warn",
      target: "card-subtitles",
      en: `Bilingual subtitle merge is enabled (${activePrefs.bilingualMode}), but only 1 subtitle language (${subLangs[0] || "none"}) is selected. Pick 2 languages (e.g. vie,eng or spa,eng) to generate bilingual tracks.`,
      vi: `Đang bật ghép phụ đề song ngữ nhưng mới chọn 1 ngôn ngữ (${subLangs[0] || "trống"}). Hãy chọn cặp 2 ngôn ngữ (vd vie,eng) để tạo phụ đề song ngữ.`,
    });
  }

  // 8. Auto-select subtitle target not present in subLangs
  const autoTarget = String(activePrefs.bilingualAuto || "none").toLowerCase();
  if (
    autoTarget !== "none" &&
    autoTarget !== "bi-l1" &&
    autoTarget !== "bi-l2" &&
    autoTarget !== "en" &&
    autoTarget !== "vi" &&
    subLangs.length > 0 &&
    !subLangs.includes(autoTarget)
  ) {
    issues.push({
      id: "auto_sub_mismatch",
      level: "warn",
      target: "card-subtitles",
      en: `Auto-select subtitle is set to "${autoTarget.toUpperCase()}", which is not in your selected Subtitle Languages (${subLangs.join(", ")}).`,
      vi: `Phụ đề tự bật đang chọn "${autoTarget.toUpperCase()}" nhưng không nằm trong danh sách ngôn ngữ phụ đề (${subLangs.join(", ")}).`,
    });
  }

  // 9. Security / HTTPS public URL hygiene
  if (
    !config.secretToken ||
    config.secretToken.length < 12 ||
    PLACEHOLDER_TOKEN_RE.test(config.secretToken)
  ) {
    issues.push({
      id: "weak_secret_token",
      level: "warn",
      target: "card-connect",
      en: "SECRET_TOKEN looks short or uses a placeholder value. Generate a strong random token (`openssl rand -hex 24`) in your Docker `.env` before exposing to the internet.",
      vi: "SECRET_TOKEN đang ngắn hoặc dùng chuỗi mẫu. Nên tạo token ngẫu nhiên dài (`openssl rand -hex 24`) trong `.env` nếu mở truy cập từ internet.",
    });
  }

  const effectivePublic = config.addonPublicUrl || addonPublicBase || "";
  if (effectivePublic) {
    try {
      const u = new URL(effectivePublic);
      if (u.protocol === "http:" && !LOCALHOST_HOST_RE.test(u.hostname)) {
        issues.push({
          id: "http_public_url",
          level: "warn",
          target: "card-connect",
          en: `Public URL uses plain HTTP (${u.origin}). iOS apps (Swiftfin, Reelo, Infuse) require HTTPS over cellular/internet — put CineBridge behind an HTTPS reverse proxy.`,
          vi: `URL công khai đang dùng HTTP thường (${u.origin}). App iOS (Swiftfin, Reelo, Infuse) cần HTTPS khi xem qua 4G/5G — hãy đặt CineBridge sau Reverse Proxy HTTPS.`,
        });
      }
    } catch {
      // Ignore unparseable URL
    }
  } else {
    issues.push({
      id: "public_url_missing",
      level: "info",
      target: "card-connect",
      en: "ADDON_PUBLIC_URL is not set in `.env` — CineBridge is auto-detecting it from the current browser Host header.",
      vi: "Chưa đặt biến ADDON_PUBLIC_URL trong `.env` — CineBridge đang tự nhận theo tên miền trình duyệt hiện tại.",
    });
  }

  const errorCount = issues.filter((i) => i.level === "error").length;
  const warnCount = issues.filter((i) => i.level === "warn").length;

  return {
    ok: errorCount === 0,
    errorCount,
    warnCount,
    status: {
      backend,
      catalog,
      storage,
    },
    issues,
  };
}
