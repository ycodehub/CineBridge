/**
 * Configuration loader and validator for CineBridge.
 * Zero external dependencies — reads process.env with safe defaults.
 */

import fs from "node:fs";
import { normalizeLang } from "./utils.js";

export const APP_NAME = "CineBridge";
export const APP_VERSION = "1.1.0";

function parseList(raw, fallback = []) {
  if (!raw || typeof raw !== "string") return fallback;
  return raw
    .split(/[,\n]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseIntEnv(name, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid integer for ${name}: "${raw}" (expected ${min}..${max})`);
  }
  return parsed;
}

function parseBoolEnv(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const lower = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(lower)) return true;
  if (["0", "false", "no", "off"].includes(lower)) return false;
  throw new Error(`Invalid boolean for ${name}: "${raw}"`);
}

/**
 * Builds a SubSense addon base URL dynamically configured for the given ISO 639-2 language codes.
 */
export function buildSubSenseUrl(langs = ["eng"]) {
  const clean = [...new Set((Array.isArray(langs) ? langs : []).map((l) => String(l || "").toLowerCase().trim()).filter((l) => /^[a-z]{2,3}$/.test(l)))];
  const effective = clean.length > 0 ? clean.slice(0, 5) : ["eng"];
  const encoded = Buffer.from(JSON.stringify({ languages: effective }), "utf8").toString("base64");
  return `https://subsense.nepiraw.com/${encoded}`;
}

/**
 * Strips trailing slashes and trailing `/manifest.json` from any Stremio addon URL
 * so users can paste either base URLs or full manifest URLs into `.env`.
 */
export function normalizeAddonBaseUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  let cleaned = rawUrl.trim();
  if (cleaned.startsWith("stremio://")) {
    cleaned = "https://" + cleaned.slice("stremio://".length);
  }
  cleaned = cleaned.replace(/\/+$/, "");
  if (cleaned.toLowerCase().endsWith("/manifest.json")) {
    cleaned = cleaned.slice(0, -"/manifest.json".length);
  }
  cleaned = cleaned.replace(/\/+$/, "");
  const parsed = new URL(cleaned);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol in addon URL: ${rawUrl}`);
  }
  return cleaned;
}

export function normalizeBaseUrl(rawUrl, fieldName) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const cleaned = rawUrl.trim().replace(/\/+$/, "");
  const parsed = new URL(cleaned);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid protocol for ${fieldName}: ${rawUrl}`);
  }
  return cleaned;
}

export function loadConfig(env = process.env) {
  const prevEnv = process.env;
  if (env !== process.env) {
    process.env = env;
  }

  try {
    const secretToken = (process.env.SECRET_TOKEN || "").trim();
    if (!secretToken) {
      throw new Error(
        "SECRET_TOKEN is required (example: generate with `openssl rand -hex 24`)."
      );
    }
    if (/[/?#\s]/.test(secretToken)) {
      throw new Error("SECRET_TOKEN must not contain /, ?, #, or whitespace.");
    }

    // Pluggable media streaming backend: "stremio" | "torrserver" | "debrid"
    const rawBackend = (process.env.STREAM_BACKEND || "stremio").trim().toLowerCase();
    const streamBackend =
      rawBackend === "torrserver" || rawBackend === "debrid" ? rawBackend : "stremio";

    const streamMode = (process.env.STREAM_MODE || "proxy").trim().toLowerCase();
    if (streamMode !== "proxy" && streamMode !== "direct") {
      throw new Error(`STREAM_MODE must be "proxy" or "direct", got "${streamMode}"`);
    }

    const stremioInternalUrl = normalizeBaseUrl(
      process.env.STREMIO_INTERNAL_URL || "http://stremio-server:11470",
      "STREMIO_INTERNAL_URL"
    );

    const stremioPublicUrl = process.env.STREMIO_PUBLIC_URL
      ? normalizeBaseUrl(process.env.STREMIO_PUBLIC_URL, "STREMIO_PUBLIC_URL")
      : "";

    const torrserverUrl = normalizeBaseUrl(
      process.env.TORRSERVER_URL || "http://torrserver:8090",
      "TORRSERVER_URL"
    );

    const torrserverPublicUrl = process.env.TORRSERVER_PUBLIC_URL
      ? normalizeBaseUrl(process.env.TORRSERVER_PUBLIC_URL, "TORRSERVER_PUBLIC_URL")
      : "";

    const torrUser = (process.env.TORRSERVER_USERNAME || "").trim();
    const torrPass = (process.env.TORRSERVER_PASSWORD || "").trim();
    const torrserverAuthHeader =
      torrUser || torrPass
        ? `Basic ${Buffer.from(`${torrUser}:${torrPass}`, "utf8").toString("base64")}`
        : "";

    if (streamMode === "direct" && streamBackend === "stremio" && !stremioPublicUrl) {
      throw new Error(
        "STREMIO_PUBLIC_URL is required when STREAM_MODE=direct and STREAM_BACKEND=stremio."
      );
    }
    if (streamMode === "direct" && streamBackend === "torrserver" && !torrserverPublicUrl) {
      throw new Error(
        "TORRSERVER_PUBLIC_URL is required when STREAM_MODE=direct and STREAM_BACKEND=torrserver."
      );
    }

    const addonPublicUrl = process.env.ADDON_PUBLIC_URL
      ? normalizeBaseUrl(process.env.ADDON_PUBLIC_URL, "ADDON_PUBLIC_URL")
      : "";

    const rawTorrentAddons = parseList(process.env.TORRENT_ADDONS, []);
    const torrentAddons = rawTorrentAddons.map(normalizeAddonBaseUrl);

    const hasExplicitSources =
      process.env.DEFAULT_TORRENT_SOURCES !== undefined &&
      process.env.DEFAULT_TORRENT_SOURCES.trim() !== "";
    const hasCustomOnly =
      torrentAddons.length > 0 &&
      (streamBackend === "debrid" ||
        torrentAddons.every(
          (u) => u.startsWith("http://127.0.0.1") || u.startsWith("http://localhost")
        ));

    const defaultTorrentSources = hasExplicitSources
      ? parseList(process.env.DEFAULT_TORRENT_SOURCES, []).map((s) => s.toLowerCase())
      : hasCustomOnly
        ? ["custom"]
        : ["torrentio", "stremthru", "torrentsdb"];

    const defaultResolutions = parseList(process.env.DEFAULT_RESOLUTIONS, [
      "4k",
      "1080p",
      "720p",
      "480p",
    ]).map((r) => r.toLowerCase());

    const defaultSortBy = (process.env.DEFAULT_SORT_BY || "balanced").trim().toLowerCase();
    const subLabelMode = (process.env.SUB_LABEL_MODE || "hybrid").trim().toLowerCase();
    const bilingualMode = (process.env.BILINGUAL_MODE || "l2-l1").trim().toLowerCase();
    const bilingualAuto = (process.env.BILINGUAL_AUTO || "none").trim().toLowerCase();
    const bilingualStyle = (process.env.BILINGUAL_STYLE || "plain").trim().toLowerCase();

    const preferredSubLangs = parseList(process.env.PREFERRED_SUB_LANGS, ["eng"]).map((l) =>
      l.toLowerCase()
    );
    const rawPreferredAudio = (process.env.PREFERRED_AUDIO_LANG || "").trim().toLowerCase();
    const preferredAudioLang =
      rawPreferredAudio &&
      !["default", "auto", "none", "off", "und"].includes(rawPreferredAudio)
        ? (() => {
            const norm = normalizeLang(rawPreferredAudio);
            return norm && norm !== "und" ? norm : "";
          })()
        : "";

    const hasExplicitSubtitleAddons =
      process.env.SUBTITLE_ADDONS !== undefined && process.env.SUBTITLE_ADDONS.trim() !== "";
    const rawSubtitleAddons = hasExplicitSubtitleAddons
      ? parseList(process.env.SUBTITLE_ADDONS, [])
      : [
          // Dynamic SubSense configured automatically for the user's preferred languages
          buildSubSenseUrl(preferredSubLangs),
          // Official Stremio OpenSubtitles v3 fallback
          "https://opensubtitles-v3.strem.io",
        ];
    const subtitleAddons = rawSubtitleAddons.map(normalizeAddonBaseUrl);

    const defaultTrackers = parseList(process.env.DEFAULT_TRACKERS, [
      "tracker:udp://tracker.opentrackr.org:1337/announce",
      "tracker:udp://open.stealth.si:80/announce",
      "tracker:udp://tracker.torrent.eu.org:451/announce",
      "tracker:udp://exodus.desync.com:6969/announce",
    ]);

    const catalogProxyUrl = process.env.CATALOG_PROXY_URL
      ? normalizeAddonBaseUrl(process.env.CATALOG_PROXY_URL)
      : "";

    const rawJellyfinCatalogs = parseList(
      process.env.JELLYFIN_CATALOG_URL || "https://v3-cinemeta.strem.io",
      ["https://v3-cinemeta.strem.io"]
    );
    const jellyfinCatalogUrls = [
      ...new Set(rawJellyfinCatalogs.map(normalizeAddonBaseUrl).filter(Boolean)),
    ].slice(0, 6);
    if (jellyfinCatalogUrls.length === 0) {
      jellyfinCatalogUrls.push("https://v3-cinemeta.strem.io");
    }

    const dataDirRaw =
      (process.env.DATA_DIR || process.env.JELLYFIN_DATA_DIR || "").trim() ||
      (process.env.DATA_DIR === undefined &&
      process.env.JELLYFIN_DATA_DIR === undefined &&
      fs.existsSync("/data")
        ? "/data"
        : "");

    const validBilingualModes = new Set(["off", "en-vi", "vi-en", "l2-l1", "l1-l2", "both"]);

    return {
      host: (process.env.HOST || "0.0.0.0").trim(),
      port: parseIntEnv("PORT", 7000, 1, 65535),
      secretToken,
      addonId: (process.env.ADDON_ID || "io.cinebridge.addon").trim(),
      addonName: (process.env.ADDON_NAME || APP_NAME).trim(),
      streamNamePrefix: (
        process.env.STREAM_NAME_PREFIX !== undefined
          ? process.env.STREAM_NAME_PREFIX
          : "[CB]"
      ).trim(),
      addonDescription: (
        process.env.ADDON_DESCRIPTION ||
        "Self-hosted Stremio Addon & Jellyfin Virtual Server bridging P2P torrent engines (Stremio Server / TorrServer) and Debrid streams with clean & real-time bilingual subtitles."
      ).trim(),

      streamBackend, // "stremio" | "torrserver" | "debrid"
      streamMode, // "proxy" | "direct"
      stremioInternalUrl,
      stremioPublicUrl,
      torrserverUrl,
      torrserverPublicUrl,
      torrserverUsername: torrUser,
      torrserverPassword: torrPass,
      torrserverAuthHeader,
      addonPublicUrl,

      torrentAddons,
      defaultTorrentSources,
      defaultResolutions,
      defaultSortBy: ["balanced", "quality", "speed", "size"].includes(defaultSortBy)
        ? defaultSortBy
        : "balanced",
      defaultMaxSizeGb: parseIntEnv("DEFAULT_MAX_SIZE_GB", 0, 0, 500),
      defaultExcludeAv1: parseBoolEnv("DEFAULT_EXCLUDE_AV1", false),
      defaultMinSeeders: parseIntEnv("DEFAULT_MIN_SEEDERS", 0, 0, 500),
      defaultFallbackOnEmpty: parseBoolEnv("DEFAULT_FALLBACK_ON_EMPTY", true),

      subtitleAddons,
      useDynamicSubSense: !hasExplicitSubtitleAddons,
      preferredSubLangs,
      preferredAudioLang,
      subLabelMode: ["hybrid", "iso", "labeled"].includes(subLabelMode)
        ? subLabelMode
        : "hybrid",
      bilingualMode: validBilingualModes.has(bilingualMode) ? bilingualMode : "l2-l1",
      bilingualAuto:
        ["none", "en", "vi", "bi-l1", "bi-l2"].includes(bilingualAuto) ||
        /^[a-z]{3}$/.test(bilingualAuto)
          ? bilingualAuto
          : "none",
      bilingualStyle: ["plain", "italic", "gold", "gold-italic"].includes(bilingualStyle)
        ? bilingualStyle
        : "plain",
      onlyPreferredSubLangs: parseBoolEnv("ONLY_PREFERRED_SUB_LANGS", true),
      enableOpenSubtitlesDirect: parseBoolEnv("ENABLE_OPENSUBTITLES_DIRECT", true),
      proxySubtitles: parseBoolEnv("PROXY_SUBTITLES", true),
      embedSubtitlesInStreams: parseBoolEnv("EMBED_SUBTITLES_IN_STREAMS", true),
      maxEmbeddedSubtitles: parseIntEnv("MAX_EMBEDDED_SUBTITLES", 8, 0, 100),
      maxSubsPerLang: parseIntEnv("MAX_SUBS_PER_LANG", 6, 1, 50),
      maxSubtitlesResponse: parseIntEnv("MAX_SUBTITLES_RESPONSE", 16, 1, 200),
      compactStreamFormat: parseBoolEnv("COMPACT_STREAM_FORMAT", true),

      maxStreams: parseIntEnv("MAX_STREAMS", 30, 5, 200),
      maxTrackersPerStream: parseIntEnv("MAX_TRACKERS_PER_STREAM", 12, 1, 40),
      defaultTrackers,
      upstreamTimeoutMs: parseIntEnv("UPSTREAM_TIMEOUT_MS", 4500, 1000, 60000),
      streamGraceMs: parseIntEnv("STREAM_GRACE_MS", 1200, 200, 10000),
      subtitleEmbedBudgetMs: parseIntEnv("SUBTITLE_EMBED_BUDGET_MS", 2500, 500, 15000),
      createTimeoutMs: parseIntEnv("CREATE_TIMEOUT_MS", 30000, 3000, 120000),
      subtitleCacheTtlMs: parseIntEnv("SUBTITLE_CACHE_TTL_MS", 300000, 0, 3600000),
      fileIdxCacheTtlMs: parseIntEnv("FILEIDX_CACHE_TTL_MS", 1800000, 0, 86400000),
      trackerCacheTtlMs: parseIntEnv("TRACKER_CACHE_TTL_MS", 21600000, 60000, 86400000),

      catalogProxyUrl: catalogProxyUrl || "",
      enableCatalogProxy: parseBoolEnv("ENABLE_CATALOG_PROXY", false),

      // Built-in Jellyfin 10.10 Virtual Server (`/jf`) for Swiftfin, Streamyfin, Infuse
      enableJellyfinApi: parseBoolEnv("ENABLE_JELLYFIN_API", true),
      jellyfinUsername: (process.env.JELLYFIN_USERNAME || "admin").trim(),
      jellyfinPassword: (process.env.JELLYFIN_PASSWORD || "").trim(),
      jellyfinServerName: (process.env.JELLYFIN_SERVER_NAME || "").trim(),
      jellyfinIsAdmin: parseBoolEnv("JELLYFIN_IS_ADMIN", false),
      jellyfinAllowAutoProfiles: parseBoolEnv("JELLYFIN_ALLOW_AUTO_PROFILES", true),
      jellyfinShowPublicUsers: parseBoolEnv("JELLYFIN_SHOW_PUBLIC_USERS", false),
      jellyfinMaxProfiles: parseIntEnv("JELLYFIN_MAX_PROFILES", 25, 1, 100),
      jellyfinCatalogUrl: jellyfinCatalogUrls[0],
      jellyfinCatalogUrls,
      jellyfinFallbackCatalogUrl: normalizeAddonBaseUrl(
        process.env.JELLYFIN_FALLBACK_CATALOG_URL || "https://v3-cinemeta.strem.io"
      ),
      jellyfinMaxViews: parseIntEnv("JELLYFIN_MAX_VIEWS", 15, 2, 25),
      jellyfinDataDir: dataDirRaw,
      enableMediaProbe: parseBoolEnv("ENABLE_MEDIA_PROBE", true),
      mediaProbeTimeoutMs: parseIntEnv("MEDIA_PROBE_TIMEOUT_MS", 3500, 500, 15000),
      enableSkipIntro: parseBoolEnv("ENABLE_SKIP_INTRO", true),
      skipIntroBaseUrl: (process.env.SKIP_INTRO_BASE_URL || "https://api.theintrodb.org")
        .trim()
        .replace(/\/+$/, ""),

      userAgent: (
        process.env.UPSTREAM_USER_AGENT ||
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
      ).trim(),
      logLevel: (process.env.LOG_LEVEL || "info").trim().toLowerCase(),
    };
  } finally {
    process.env = prevEnv;
  }
}
