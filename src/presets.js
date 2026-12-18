/**
 * Built-in verified P2P torrent providers & defensive per-URL user preferences.
 *
 * URL config segment format:
 *   /<SECRET_TOKEN>/cfg:<k1>=<v1>;<k2>=<v2>/manifest.json
 *
 * Design principles:
 * - 100% backward-compatible: `/<SECRET_TOKEN>/manifest.json` works unchanged.
 * - Zero database needed: preferences travel safely inside the Stremio manifest URL.
 * - Defensive parsing: malformed or unknown values NEVER throw or crash requests;
 *   they silently fall back to safe defaults from server config.
 */

import fs from "node:fs";
import path from "node:path";
import { normalizeAddonBaseUrl, normalizeBaseUrl } from "./config.js";
import { normalizeLang } from "./utils.js";

export const DEFAULT_CINEMETA_URL = "https://v3-cinemeta.strem.io";
export const VALID_STREAM_BACKENDS = ["stremio", "torrserver", "debrid"];
export const VALID_STREAM_MODES = ["proxy", "direct"];

export const BUILTIN_TORRENT_PROVIDERS = [
  {
    id: "torrentio",
    label: "Torrentio",
    description: "Fastest (~150ms), broad coverage across YTS, 1337x, RARBG, EZTV, TPB, Rutracker, Nyaa",
    descriptionVi: "Nhanh nhất (~150ms), phủ rộng YTS, 1337x, RARBG, EZTV, TPB, Rutracker, Nyaa",
    url: "https://torrentio.strem.fun",
    defaultEnabled: true,
  },
  {
    id: "stremthru",
    label: "StremThru Torz",
    description: "Fast (~500ms), large crowdsourced index with accurate file sizes & hashes",
    descriptionVi: "Nhanh (~500ms), kho crowdsourced lớn, đầy đủ metadata dung lượng & hash",
    url: "https://stremthru.13377001.xyz/stremio/torz/eyJzdG9yZXMiOlt7ImMiOiJwMnAifV19",
    defaultEnabled: true,
  },
  {
    id: "torrentsdb",
    label: "TorrentsDB",
    description: "Extra 4K HDR/DV releases (auto-skipped if slow via Soft-Deadline)",
    descriptionVi: "Bổ sung nhiều bản 4K HDR/DV (tự bỏ qua nếu chậm nhờ Soft-Deadline)",
    url: "https://torrentsdb.com",
    defaultEnabled: true,
  },
  {
    id: "peerflix",
    label: "Peerflix",
    description: "Optional IPFS fallback for rare & European releases",
    descriptionVi: "Nguồn dự phòng trên IPFS cho phim hiếm / Châu Âu (tùy chọn bật thêm)",
    url: "https://addon.peerflix.mov/language=en",
    defaultEnabled: false,
  },
];

export const BUILTIN_PROVIDER_MAP = new Map(
  BUILTIN_TORRENT_PROVIDERS.map((p) => [p.id, p])
);

export const VALID_RESOLUTIONS = ["4k", "1080p", "720p", "480p", "cam"];
export const VALID_SORT_MODES = ["balanced", "quality", "speed", "size"];
export const VALID_SUB_LABEL_MODES = ["hybrid", "iso", "labeled"];
export const VALID_BILINGUAL_MODES = ["off", "l2-l1", "l1-l2", "en-vi", "vi-en", "both"];
export const VALID_BILINGUAL_AUTO = ["none", "bi-l1", "bi-l2", "vi", "en"];
export const VALID_BILINGUAL_STYLES = ["plain", "italic", "gold", "gold-italic"];

const VALID_RES_SET = new Set(VALID_RESOLUTIONS);
const VALID_SORT_SET = new Set(VALID_SORT_MODES);
const VALID_SUB_LABEL_SET = new Set(VALID_SUB_LABEL_MODES);
const VALID_BILINGUAL_SET = new Set(VALID_BILINGUAL_MODES);
const VALID_BI_STYLE_SET = new Set(VALID_BILINGUAL_STYLES);

export function isValidBilingualAuto(value) {
  const v = String(value || "").toLowerCase().trim();
  return (
    v === "none" ||
    v === "en" ||
    v === "vi" ||
    v === "bi-l1" ||
    v === "bi-l2" ||
    /^[a-z]{3}$/.test(v)
  );
}

/**
 * Returns default preferences derived from server `.env` config (plus any live-saved overrides).
 */
export function getDefaultPreferences(config) {
  return {
    resolutions: [...config.defaultResolutions],
    sortBy: config.defaultSortBy,
    maxSizeGb: config.defaultMaxSizeGb,
    excludeAv1: config.defaultExcludeAv1,
    minSeeders: config.defaultMinSeeders,
    fallbackOnEmpty: config.defaultFallbackOnEmpty,
    maxStreams: config.maxStreams,
    sources: [...config.defaultTorrentSources],
    subLangs: [...config.preferredSubLangs],
    preferredAudioLang: config.preferredAudioLang || "",
    subLabelMode: config.subLabelMode,
    bilingualMode: config.bilingualMode,
    bilingualAuto: config.bilingualAuto,
    bilingualStyle: config.bilingualStyle || "plain",
    maxSubsPerLang: config.maxSubsPerLang,
    embedSubtitles: config.embedSubtitlesInStreams,
    compactFormat: config.compactStreamFormat,
    streamNamePrefix: config.streamNamePrefix,
  };
}

/**
 * Applies a sanitized preferences object onto the live runtime `config` so both
 * Stremio (`/manifest.json`) and Jellyfin (`/jf`) adopt changes immediately without restart.
 */
export function applyRuntimeDefaults(config, prefs) {
  if (!config || !prefs || typeof prefs !== "object") return;
  if (Array.isArray(prefs.resolutions) && prefs.resolutions.length > 0) {
    config.defaultResolutions = [...prefs.resolutions];
  }
  if (VALID_SORT_SET.has(prefs.sortBy)) config.defaultSortBy = prefs.sortBy;
  if (Number.isFinite(prefs.maxSizeGb)) config.defaultMaxSizeGb = prefs.maxSizeGb;
  if (typeof prefs.excludeAv1 === "boolean") config.defaultExcludeAv1 = prefs.excludeAv1;
  if (Number.isFinite(prefs.minSeeders)) config.defaultMinSeeders = prefs.minSeeders;
  if (typeof prefs.fallbackOnEmpty === "boolean") {
    config.defaultFallbackOnEmpty = prefs.fallbackOnEmpty;
  }
  if (Number.isFinite(prefs.maxStreams)) config.maxStreams = prefs.maxStreams;
  if (Array.isArray(prefs.sources) && prefs.sources.length > 0) {
    config.defaultTorrentSources = [...prefs.sources];
  }
  if (Array.isArray(prefs.subLangs) && prefs.subLangs.length > 0) {
    config.preferredSubLangs = [...prefs.subLangs];
  }
  if (typeof prefs.preferredAudioLang === "string") {
    const cleaned = prefs.preferredAudioLang.trim().toLowerCase();
    if (!cleaned || ["default", "auto", "none", "off"].includes(cleaned)) {
      config.preferredAudioLang = "";
    } else {
      const norm = normalizeLang(cleaned);
      if (norm && norm !== "und" && /^[a-z]{3}$/.test(norm)) {
        config.preferredAudioLang = norm;
      }
    }
  }
  if (VALID_SUB_LABEL_SET.has(prefs.subLabelMode)) config.subLabelMode = prefs.subLabelMode;
  if (VALID_BILINGUAL_SET.has(prefs.bilingualMode)) config.bilingualMode = prefs.bilingualMode;
  if (isValidBilingualAuto(prefs.bilingualAuto)) config.bilingualAuto = prefs.bilingualAuto;
  if (VALID_BI_STYLE_SET.has(prefs.bilingualStyle)) config.bilingualStyle = prefs.bilingualStyle;
  if (Number.isFinite(prefs.maxSubsPerLang)) config.maxSubsPerLang = prefs.maxSubsPerLang;
  if (typeof prefs.embedSubtitles === "boolean") {
    config.embedSubtitlesInStreams = prefs.embedSubtitles;
  }
  if (typeof prefs.compactFormat === "boolean") {
    config.compactStreamFormat = prefs.compactFormat;
  }
  if (typeof prefs.streamNamePrefix === "string") {
    config.streamNamePrefix = prefs.streamNamePrefix;
  }
}

export function getServerSettings(config, { includeSecrets = false } = {}) {
  const catalogUrls =
    Array.isArray(config.jellyfinCatalogUrls) && config.jellyfinCatalogUrls.length > 0
      ? [...config.jellyfinCatalogUrls]
      : [config.jellyfinCatalogUrl || DEFAULT_CINEMETA_URL];
  const base = {
    streamBackend: config.streamBackend || "stremio",
    streamMode: config.streamMode || "proxy",
    stremioInternalUrl: config.stremioInternalUrl || "http://stremio-server:11470",
    stremioPublicUrl: config.stremioPublicUrl || "",
    torrserverUrl: config.torrserverUrl || "http://torrserver:8090",
    torrserverPublicUrl: config.torrserverPublicUrl || "",
    torrserverUsername: config.torrserverUsername || "",
    hasTorrserverPassword: Boolean(config.torrserverPassword || config.torrserverAuthHeader),
    torrentAddons: Array.isArray(config.torrentAddons) ? [...config.torrentAddons] : [],
    jellyfinCatalogUrl: catalogUrls[0],
    jellyfinCatalogUrls: catalogUrls,
    jellyfinMaxViews: Number(config.jellyfinMaxViews) || 15,
    enableCatalogProxy: Boolean(config.enableCatalogProxy),
    catalogProxyUrl: config.catalogProxyUrl || "",
    enableMediaProbe: config.enableMediaProbe !== false,
    enableSkipIntro: config.enableSkipIntro !== false,
    jellyfinAllowAutoProfiles: config.jellyfinAllowAutoProfiles !== false,
    jellyfinShowPublicUsers: Boolean(config.jellyfinShowPublicUsers),
    jellyfinMaxProfiles: Number(config.jellyfinMaxProfiles) || 25,
    jellyfinServerName: config.jellyfinServerName || "",
    addonName: config.addonName || "CineBridge",
  };
  if (includeSecrets) {
    base.torrserverPassword = config.torrserverPassword || "";
  }
  return base;
}

/**
 * Validates and normalizes live-editable server settings submitted from `/configure`.
 * Never mutates `config` until all fields pass strict protocol & format checks.
 */
export function validateAndNormalizeServerSettings(raw, config) {
  const errors = [];
  const current = getServerSettings(config, { includeSecrets: true });
  if (!raw || typeof raw !== "object") {
    return { ok: true, settings: current, errors: [] };
  }

  const next = { ...current };

  if (raw.streamBackend !== undefined) {
    const b = String(raw.streamBackend || "").trim().toLowerCase();
    if (!VALID_STREAM_BACKENDS.includes(b)) {
      errors.push(`Invalid STREAM_BACKEND: "${raw.streamBackend}"`);
    } else {
      next.streamBackend = b;
    }
  }

  if (raw.streamMode !== undefined) {
    const m = String(raw.streamMode || "").trim().toLowerCase();
    if (!VALID_STREAM_MODES.includes(m)) {
      errors.push(`Invalid STREAM_MODE: "${raw.streamMode}"`);
    } else {
      next.streamMode = m;
    }
  }

  const parseOptionalBase = (val, fieldName, fallback = "") => {
    const s = String(val ?? "").trim();
    if (!s) return fallback;
    try {
      return normalizeBaseUrl(s, fieldName);
    } catch {
      errors.push(`Invalid URL for ${fieldName}: "${s}" (must start with http:// or https://)`);
      return fallback;
    }
  };

  if (raw.stremioInternalUrl !== undefined) {
    next.stremioInternalUrl = parseOptionalBase(
      raw.stremioInternalUrl,
      "STREMIO_INTERNAL_URL",
      "http://stremio-server:11470"
    );
  }
  if (raw.stremioPublicUrl !== undefined) {
    next.stremioPublicUrl = parseOptionalBase(raw.stremioPublicUrl, "STREMIO_PUBLIC_URL", "");
  }
  if (raw.torrserverUrl !== undefined) {
    next.torrserverUrl = parseOptionalBase(
      raw.torrserverUrl,
      "TORRSERVER_URL",
      "http://torrserver:8090"
    );
  }
  if (raw.torrserverPublicUrl !== undefined) {
    next.torrserverPublicUrl = parseOptionalBase(
      raw.torrserverPublicUrl,
      "TORRSERVER_PUBLIC_URL",
      ""
    );
  }

  if (raw.torrserverUsername !== undefined) {
    next.torrserverUsername = String(raw.torrserverUsername ?? "").trim().slice(0, 128);
  }
  if (raw.clearTorrserverPassword === true) {
    next.torrserverPassword = "";
  } else if (typeof raw.torrserverPassword === "string" && raw.torrserverPassword.length > 0) {
    next.torrserverPassword = raw.torrserverPassword.slice(0, 256);
  }

  if (raw.torrentAddons !== undefined) {
    const rawList = Array.isArray(raw.torrentAddons)
      ? raw.torrentAddons
      : String(raw.torrentAddons || "")
          .split(/[\r\n,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
    const normalized = [];
    const seen = new Set();
    for (const entry of rawList.slice(0, 20)) {
      const s = String(entry || "").trim();
      if (!s) continue;
      try {
        const u = normalizeAddonBaseUrl(s);
        if (u && !seen.has(u)) {
          seen.add(u);
          normalized.push(u);
        }
      } catch {
        errors.push(`Invalid addon URL in Custom/Debrid Addons: "${s}"`);
      }
    }
    next.torrentAddons = normalized;
  }

  if (raw.jellyfinCatalogUrls !== undefined || raw.jellyfinCatalogUrl !== undefined) {
    const source =
      raw.jellyfinCatalogUrls !== undefined ? raw.jellyfinCatalogUrls : raw.jellyfinCatalogUrl;
    const rawList = Array.isArray(source)
      ? source
      : String(source ?? "")
          .split(/[\r\n,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
    const normalized = [];
    const seen = new Set();
    for (const entry of rawList.slice(0, 6)) {
      const s = String(entry || "").trim();
      if (!s) continue;
      try {
        const u = normalizeAddonBaseUrl(s);
        if (u && !seen.has(u)) {
          seen.add(u);
          normalized.push(u);
        }
      } catch {
        errors.push(`Invalid Catalog Addon URL: "${s}"`);
      }
    }
    next.jellyfinCatalogUrls = normalized.length > 0 ? normalized : [DEFAULT_CINEMETA_URL];
    next.jellyfinCatalogUrl = next.jellyfinCatalogUrls[0];
  }

  if (raw.jellyfinMaxViews !== undefined) {
    const n = Number.parseInt(String(raw.jellyfinMaxViews), 10);
    if (Number.isFinite(n)) {
      next.jellyfinMaxViews = Math.min(25, Math.max(2, n));
    }
  }

  if (raw.enableCatalogProxy !== undefined) {
    next.enableCatalogProxy = Boolean(raw.enableCatalogProxy);
  }

  if (raw.catalogProxyUrl !== undefined) {
    const s = String(raw.catalogProxyUrl ?? "").trim();
    if (!s) {
      next.catalogProxyUrl = "";
    } else {
      try {
        next.catalogProxyUrl = normalizeAddonBaseUrl(s);
      } catch {
        errors.push(`Invalid Catalog Proxy URL: "${s}"`);
      }
    }
  }

  if (raw.enableMediaProbe !== undefined) {
    next.enableMediaProbe = Boolean(raw.enableMediaProbe);
  }

  if (raw.enableSkipIntro !== undefined) {
    next.enableSkipIntro = Boolean(raw.enableSkipIntro);
  }

  if (raw.jellyfinAllowAutoProfiles !== undefined) {
    next.jellyfinAllowAutoProfiles = Boolean(raw.jellyfinAllowAutoProfiles);
  }

  if (raw.jellyfinShowPublicUsers !== undefined) {
    next.jellyfinShowPublicUsers = Boolean(raw.jellyfinShowPublicUsers);
  }

  if (raw.jellyfinMaxProfiles !== undefined) {
    const n = Number.parseInt(String(raw.jellyfinMaxProfiles), 10);
    if (Number.isFinite(n)) {
      next.jellyfinMaxProfiles = Math.min(100, Math.max(1, n));
    }
  }

  if (raw.jellyfinServerName !== undefined) {
    next.jellyfinServerName = String(raw.jellyfinServerName ?? "").trim().slice(0, 48);
  }

  if (raw.addonName !== undefined) {
    const name = String(raw.addonName ?? "").trim().slice(0, 48);
    if (name) next.addonName = name;
  }

  // Cross-field validation: direct mode on P2P backends requires a public URL
  if (
    next.streamMode === "direct" &&
    next.streamBackend === "stremio" &&
    !next.stremioPublicUrl
  ) {
    errors.push(
      "STREMIO_PUBLIC_URL is required when Delivery Mode is Direct with Stremio Server (or switch Delivery Mode to Proxy)."
    );
  }
  if (
    next.streamMode === "direct" &&
    next.streamBackend === "torrserver" &&
    !next.torrserverPublicUrl
  ) {
    errors.push(
      "TORRSERVER_PUBLIC_URL is required when Delivery Mode is Direct with TorrServer (or switch Delivery Mode to Proxy)."
    );
  }

  next.hasTorrserverPassword = Boolean(next.torrserverPassword);
  return { ok: errors.length === 0, settings: next, errors };
}

/**
 * Applies validated live server settings directly onto `config` without restarting.
 */
export function applyServerSettings(config, settings) {
  if (!config || !settings || typeof settings !== "object") {
    return { backendChanged: false, catalogChanged: false, addonsChanged: false };
  }

  const prevBackend = `${config.streamBackend}|${config.streamMode}|${config.stremioInternalUrl}|${config.torrserverUrl}|${config.torrserverAuthHeader}`;
  const prevCatalog = `${JSON.stringify(config.jellyfinCatalogUrls || [config.jellyfinCatalogUrl])}|${config.jellyfinMaxViews}|${config.enableCatalogProxy}|${config.catalogProxyUrl}`;
  const prevAddons = JSON.stringify(config.torrentAddons || []);

  if (VALID_STREAM_BACKENDS.includes(settings.streamBackend)) {
    config.streamBackend = settings.streamBackend;
  }
  if (VALID_STREAM_MODES.includes(settings.streamMode)) {
    config.streamMode = settings.streamMode;
  }
  if (typeof settings.stremioInternalUrl === "string" && settings.stremioInternalUrl) {
    config.stremioInternalUrl = settings.stremioInternalUrl;
  }
  if (typeof settings.stremioPublicUrl === "string") {
    config.stremioPublicUrl = settings.stremioPublicUrl;
  }
  if (typeof settings.torrserverUrl === "string" && settings.torrserverUrl) {
    config.torrserverUrl = settings.torrserverUrl;
  }
  if (typeof settings.torrserverPublicUrl === "string") {
    config.torrserverPublicUrl = settings.torrserverPublicUrl;
  }
  if (typeof settings.torrserverUsername === "string") {
    config.torrserverUsername = settings.torrserverUsername;
  }
  if (typeof settings.torrserverPassword === "string") {
    config.torrserverPassword = settings.torrserverPassword;
  }
  config.torrserverAuthHeader =
    config.torrserverUsername || config.torrserverPassword
      ? `Basic ${Buffer.from(
          `${config.torrserverUsername || ""}:${config.torrserverPassword || ""}`,
          "utf8"
        ).toString("base64")}`
      : "";

  if (Array.isArray(settings.torrentAddons)) {
    config.torrentAddons = [...settings.torrentAddons];
  }
  if (Array.isArray(settings.jellyfinCatalogUrls) && settings.jellyfinCatalogUrls.length > 0) {
    config.jellyfinCatalogUrls = [...settings.jellyfinCatalogUrls];
    config.jellyfinCatalogUrl = settings.jellyfinCatalogUrls[0];
  } else if (typeof settings.jellyfinCatalogUrl === "string" && settings.jellyfinCatalogUrl) {
    config.jellyfinCatalogUrl = settings.jellyfinCatalogUrl;
    config.jellyfinCatalogUrls = [settings.jellyfinCatalogUrl];
  }
  if (Number.isFinite(settings.jellyfinMaxViews)) {
    config.jellyfinMaxViews = Math.min(25, Math.max(2, settings.jellyfinMaxViews));
  }
  if (typeof settings.enableCatalogProxy === "boolean") {
    config.enableCatalogProxy = settings.enableCatalogProxy;
  }
  if (typeof settings.catalogProxyUrl === "string") {
    config.catalogProxyUrl = settings.catalogProxyUrl;
  }
  if (typeof settings.enableMediaProbe === "boolean") {
    config.enableMediaProbe = settings.enableMediaProbe;
  }
  if (typeof settings.enableSkipIntro === "boolean") {
    config.enableSkipIntro = settings.enableSkipIntro;
  }
  if (typeof settings.jellyfinAllowAutoProfiles === "boolean") {
    config.jellyfinAllowAutoProfiles = settings.jellyfinAllowAutoProfiles;
  }
  if (typeof settings.jellyfinShowPublicUsers === "boolean") {
    config.jellyfinShowPublicUsers = settings.jellyfinShowPublicUsers;
  }
  if (Number.isFinite(settings.jellyfinMaxProfiles)) {
    config.jellyfinMaxProfiles = Math.min(100, Math.max(1, settings.jellyfinMaxProfiles));
  }
  if (typeof settings.jellyfinServerName === "string") {
    config.jellyfinServerName = settings.jellyfinServerName;
  }
  if (typeof settings.addonName === "string" && settings.addonName) {
    config.addonName = settings.addonName;
  }

  const nextBackend = `${config.streamBackend}|${config.streamMode}|${config.stremioInternalUrl}|${config.torrserverUrl}|${config.torrserverAuthHeader}`;
  const nextCatalog = `${JSON.stringify(config.jellyfinCatalogUrls || [config.jellyfinCatalogUrl])}|${config.jellyfinMaxViews}|${config.enableCatalogProxy}|${config.catalogProxyUrl}`;
  const nextAddons = JSON.stringify(config.torrentAddons || []);

  return {
    backendChanged: prevBackend !== nextBackend,
    catalogChanged: prevCatalog !== nextCatalog,
    addonsChanged: prevAddons !== nextAddons,
  };
}

export function loadPersistedDefaults(config, logger = console) {
  if (!config?.jellyfinDataDir) return false;
  const filePath = path.join(config.jellyfinDataDir, "bridge-prefs.json");
  try {
    if (!fs.existsSync(filePath)) return false;
    const saved = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (saved && typeof saved === "object") {
      if (saved.serverSettings && typeof saved.serverSettings === "object") {
        const checked = validateAndNormalizeServerSettings(saved.serverSettings, config);
        if (checked.ok) {
          applyServerSettings(config, checked.settings);
        } else {
          logger?.warn?.(
            `[config] ignored invalid persisted serverSettings: ${checked.errors.join("; ")}`
          );
        }
      }
      if (typeof saved.cfgSegment === "string" && saved.cfgSegment.startsWith("cfg:")) {
        const { prefs } = parseConfigSegment(saved.cfgSegment, config);
        applyRuntimeDefaults(config, prefs);
        return true;
      }
      applyRuntimeDefaults(config, saved);
      return true;
    }
  } catch (err) {
    logger?.warn?.(`[config] could not load persisted defaults: ${err.message}`);
  }
  return false;
}

export function savePersistedDefaults(
  config,
  prefs,
  cfgSegment = "",
  logger = console,
  serverSettings = null
) {
  let changeFlags = { backendChanged: false, catalogChanged: false, addonsChanged: false };
  if (serverSettings && typeof serverSettings === "object") {
    changeFlags = applyServerSettings(config, serverSettings);
  }
  applyRuntimeDefaults(config, prefs);
  if (!config?.jellyfinDataDir) {
    return { persistedToDisk: false, changeFlags };
  }
  const filePath = path.join(config.jellyfinDataDir, "bridge-prefs.json");
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const payload = {
      ...prefs,
      cfgSegment,
      serverSettings: getServerSettings(config, { includeSecrets: true }),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), "utf8");
    return { persistedToDisk: true, filePath, changeFlags };
  } catch (err) {
    logger?.warn?.(`[config] could not persist defaults to disk: ${err.message}`);
    return { persistedToDisk: false, error: err.message, changeFlags };
  }
}

function parseBoolFlag(raw, fallback) {
  if (raw === "1" || raw === "true" || raw === "yes") return true;
  if (raw === "0" || raw === "false" || raw === "no") return false;
  return fallback;
}

function clampNumber(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Parses a URL config segment like `cfg:res=4k,1080p;sort=speed;maxGb=10`
 * into a sanitized preferences object merged over server defaults.
 * Never throws on invalid input.
 */
export function parseConfigSegment(segment, config) {
  const defaults = getDefaultPreferences(config);
  if (typeof segment !== "string" || !segment.startsWith("cfg:")) {
    return { prefs: defaults, hasCustomConfig: false, normalizedSegment: "" };
  }

  const rawBody = segment.slice("cfg:".length);
  if (!rawBody) {
    return { prefs: defaults, hasCustomConfig: false, normalizedSegment: "" };
  }

  const prefs = {
    ...defaults,
    resolutions: [...defaults.resolutions],
    sources: [...defaults.sources],
    subLangs: [...defaults.subLangs],
  };

  for (const pair of rawBody.split(";")) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = pair.slice(0, eqIdx).trim();
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (!rawVal && key !== "prefix") continue;

    switch (key) {
      case "res": {
        const list = rawVal
          .toLowerCase()
          .split(",")
          .map((v) => v.trim())
          .filter((v) => VALID_RES_SET.has(v));
        if (list.length > 0) prefs.resolutions = [...new Set(list)];
        break;
      }
      case "sort": {
        const v = rawVal.toLowerCase();
        if (VALID_SORT_SET.has(v)) prefs.sortBy = v;
        break;
      }
      case "maxGb": {
        prefs.maxSizeGb = clampNumber(rawVal, defaults.maxSizeGb, 0, 500);
        break;
      }
      case "noAv1": {
        prefs.excludeAv1 = parseBoolFlag(rawVal.toLowerCase(), defaults.excludeAv1);
        break;
      }
      case "minSeeds": {
        prefs.minSeeders = Math.round(clampNumber(rawVal, defaults.minSeeders, 0, 500));
        break;
      }
      case "fb": {
        prefs.fallbackOnEmpty = parseBoolFlag(
          rawVal.toLowerCase(),
          defaults.fallbackOnEmpty
        );
        break;
      }
      case "max": {
        prefs.maxStreams = Math.round(clampNumber(rawVal, defaults.maxStreams, 5, 100));
        break;
      }
      case "src": {
        const list = rawVal
          .toLowerCase()
          .split(",")
          .map((v) => v.trim())
          .filter((v) => BUILTIN_PROVIDER_MAP.has(v) || v === "custom");
        if (list.length > 0) prefs.sources = [...new Set(list)];
        break;
      }
      case "langs": {
        const list = rawVal
          .toLowerCase()
          .split(",")
          .map((v) => v.trim())
          .filter((v) => /^[a-z]{2,3}$/.test(v));
        if (list.length > 0) prefs.subLangs = [...new Set(list)].slice(0, 5);
        break;
      }
      case "audioLang": {
        const v = rawVal.toLowerCase().trim();
        if (!v || ["default", "auto", "none", "off"].includes(v)) {
          prefs.preferredAudioLang = "";
        } else if (/^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/.test(v)) {
          const norm = normalizeLang(v);
          if (norm && norm !== "und" && /^[a-z]{3}$/.test(norm)) {
            prefs.preferredAudioLang = norm;
          }
        }
        break;
      }
      case "subMode": {
        const v = rawVal.toLowerCase();
        if (VALID_SUB_LABEL_SET.has(v)) prefs.subLabelMode = v;
        break;
      }
      case "bi": {
        const v = rawVal.toLowerCase();
        if (VALID_BILINGUAL_SET.has(v)) prefs.bilingualMode = v;
        break;
      }
      case "biAuto": {
        const v = rawVal.toLowerCase();
        if (isValidBilingualAuto(v)) prefs.bilingualAuto = v;
        break;
      }
      case "biStyle": {
        const v = rawVal.toLowerCase();
        if (VALID_BI_STYLE_SET.has(v)) prefs.bilingualStyle = v;
        break;
      }
      case "maxSubs": {
        prefs.maxSubsPerLang = Math.round(
          clampNumber(rawVal, defaults.maxSubsPerLang, 1, 20)
        );
        break;
      }
      case "embedSubs": {
        prefs.embedSubtitles = parseBoolFlag(
          rawVal.toLowerCase(),
          defaults.embedSubtitles
        );
        break;
      }
      case "compact": {
        prefs.compactFormat = parseBoolFlag(
          rawVal.toLowerCase(),
          defaults.compactFormat
        );
        break;
      }
      case "prefix": {
        const cleaned = rawVal.replace(/[^\w\s[\]()+.-]/g, "").trim().slice(0, 16);
        prefs.streamNamePrefix = cleaned;
        break;
      }
      default:
        // Ignore unknown keys gracefully
        break;
    }
  }

  return {
    prefs,
    hasCustomConfig: true,
    normalizedSegment: segment,
  };
}

/**
 * Resolves the concrete list of torrent addon base URLs to query for a given preferences object.
 * Combines enabled built-in providers + any custom URLs configured in `TORRENT_ADDONS`.
 */
export function resolveActiveTorrentAddons(prefs, config) {
  const urls = [];
  const seen = new Set();

  const pushUrl = (u) => {
    if (!u || seen.has(u)) return;
    seen.add(u);
    urls.push(u);
  };

  // If the user explicitly set custom TORRENT_ADDONS in env/UI that aren't built-ins, include them
  const builtinUrlSet = new Set(BUILTIN_TORRENT_PROVIDERS.map((p) => p.url));
  const customEnvUrls = (config.torrentAddons || []).filter((u) => !builtinUrlSet.has(u));

  // In Debrid mode, query configured Debrid addons directly instead of public P2P scrapers
  if (config.streamBackend === "debrid" && customEnvUrls.length > 0) {
    for (const u of customEnvUrls) pushUrl(u);
    return urls;
  }

  const selectedIds = Array.isArray(prefs?.sources) ? prefs.sources : [];

  for (const id of selectedIds) {
    if (id === "custom") {
      for (const u of customEnvUrls) pushUrl(u);
      continue;
    }
    const provider = BUILTIN_PROVIDER_MAP.get(id);
    if (provider) pushUrl(provider.url);
  }

  // Always include custom env addons unless user explicitly omitted everything
  for (const u of customEnvUrls) pushUrl(u);

  // Absolute safety net: never return 0 torrent addons
  if (urls.length === 0) {
    for (const u of config.torrentAddons || []) pushUrl(u);
    if (urls.length === 0) pushUrl(BUILTIN_TORRENT_PROVIDERS[0].url);
  }

  return urls;
}
