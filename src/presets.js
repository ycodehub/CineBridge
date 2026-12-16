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

export function loadPersistedDefaults(config, logger = console) {
  if (!config?.jellyfinDataDir) return false;
  const filePath = path.join(config.jellyfinDataDir, "bridge-prefs.json");
  try {
    if (!fs.existsSync(filePath)) return false;
    const saved = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (saved && typeof saved === "object") {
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

export function savePersistedDefaults(config, prefs, cfgSegment = "", logger = console) {
  applyRuntimeDefaults(config, prefs);
  if (!config?.jellyfinDataDir) {
    return { persistedToDisk: false };
  }
  const filePath = path.join(config.jellyfinDataDir, "bridge-prefs.json");
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({ ...prefs, cfgSegment, updatedAt: new Date().toISOString() }, null, 2),
      "utf8"
    );
    return { persistedToDisk: true, filePath };
  } catch (err) {
    logger?.warn?.(`[config] could not persist defaults to disk: ${err.message}`);
    return { persistedToDisk: false, error: err.message };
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

  // If the user explicitly set custom TORRENT_ADDONS in env that aren't built-ins, include them
  const builtinUrlSet = new Set(BUILTIN_TORRENT_PROVIDERS.map((p) => p.url));
  const customEnvUrls = (config.torrentAddons || []).filter((u) => !builtinUrlSet.has(u));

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
