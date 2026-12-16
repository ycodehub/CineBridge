/**
 * Core utilities:
 * - Timing-safe token comparison
 * - InfoHash validation & EngineFS peerSearch source normalization (tracker:/dht:)
 * - IMDb / Kitsu series ID parser & smart episode filename matcher
 * - Language normalization (ISO 639-2: vie, eng, ...)
 * - Lightweight TTL cache with single-flight promise deduplication
 */

import crypto from "node:crypto";

export const INFO_HASH_RE = /^[0-9a-fA-F]{40}$/;

const VIDEO_EXT_RE = /\.(mkv|mp4|m4v|avi|mov|wmv|ts|m2ts|webm|mpg|mpeg)$/i;
const SAMPLE_RE = /(^|[\\/._ -])sample([\\/._ -]|$)/i;

const LANG_ALIASES = new Map([
  ["vi", "vie"],
  ["vie", "vie"],
  ["vn", "vie"],
  ["vi-vn", "vie"],
  ["viet", "vie"],
  ["vietnamese", "vie"],
  ["tieng viet", "vie"],
  ["en", "eng"],
  ["eng", "eng"],
  ["english", "eng"],
  ["en-us", "eng"],
  ["en-gb", "eng"],
  ["en-au", "eng"],
  ["en-ca", "eng"],
  ["zh", "zho"],
  ["chi", "zho"],
  ["zho", "zho"],
  ["cmn", "zho"],
  ["yue", "zho"],
  ["zh-hans", "zho"],
  ["zh-hant", "zho"],
  ["zh-cn", "zho"],
  ["zh-tw", "zho"],
  ["zh-hk", "zho"],
  ["chinese", "zho"],
  ["mandarin", "zho"],
  ["cantonese", "zho"],
  ["ja", "jpn"],
  ["jp", "jpn"],
  ["jpn", "jpn"],
  ["ja-jp", "jpn"],
  ["japanese", "jpn"],
  ["ko", "kor"],
  ["kr", "kor"],
  ["kor", "kor"],
  ["ko-kr", "kor"],
  ["korean", "kor"],
  ["fr", "fra"],
  ["fre", "fra"],
  ["fra", "fra"],
  ["fr-fr", "fra"],
  ["fr-ca", "fra"],
  ["french", "fra"],
  ["es", "spa"],
  ["spa", "spa"],
  ["es-es", "spa"],
  ["es-mx", "spa"],
  ["es-419", "spa"],
  ["spanish", "spa"],
  ["de", "deu"],
  ["ger", "deu"],
  ["deu", "deu"],
  ["de-de", "deu"],
  ["german", "deu"],
  ["ru", "rus"],
  ["rus", "rus"],
  ["ru-ru", "rus"],
  ["russian", "rus"],
  ["ua", "ukr"],
  ["uk", "ukr"],
  ["ukr", "ukr"],
  ["ukrainian", "ukr"],
  ["it", "ita"],
  ["ita", "ita"],
  ["it-it", "ita"],
  ["italian", "ita"],
  ["pt", "por"],
  ["por", "por"],
  ["pt-pt", "por"],
  ["portuguese", "por"],
  ["pob", "pob"],
  ["pt-br", "pob"],
  ["pl", "pol"],
  ["pol", "pol"],
  ["polish", "pol"],
  ["tr", "tur"],
  ["tur", "tur"],
  ["turkish", "tur"],
  ["hi", "hin"],
  ["hin", "hin"],
  ["hindi", "hin"],
  ["th", "tha"],
  ["tha", "tha"],
  ["thai", "tha"],
  ["id", "ind"],
  ["ind", "ind"],
  ["indonesian", "ind"],
  ["nl", "nld"],
  ["dut", "nld"],
  ["nld", "nld"],
  ["dutch", "nld"],
  ["sv", "swe"],
  ["swe", "swe"],
  ["swedish", "swe"],
  ["ar", "ara"],
  ["ara", "ara"],
  ["arabic", "ara"],
  ["cs", "ces"],
  ["cze", "ces"],
  ["ces", "ces"],
  ["czech", "ces"],
  ["hu", "hun"],
  ["hun", "hun"],
  ["hungarian", "hun"],
  ["ro", "ron"],
  ["rum", "ron"],
  ["ron", "ron"],
  ["romanian", "ron"],
  ["el", "ell"],
  ["gre", "ell"],
  ["ell", "ell"],
  ["greek", "ell"],
  ["he", "heb"],
  ["iw", "heb"],
  ["heb", "heb"],
  ["hebrew", "heb"],
  ["da", "dan"],
  ["dan", "dan"],
  ["danish", "dan"],
  ["no", "nor"],
  ["nb", "nor"],
  ["nn", "nor"],
  ["nor", "nor"],
  ["norwegian", "nor"],
  ["fi", "fin"],
  ["fin", "fin"],
  ["finnish", "fin"],
  ["ms", "msa"],
  ["may", "msa"],
  ["msa", "msa"],
  ["malay", "msa"],
  ["tl", "tgl"],
  ["fil", "tgl"],
  ["tgl", "tgl"],
  ["filipino", "tgl"],
  ["und", "und"],
  ["unknown", "und"],
  ["mul", "und"],
]);

const LANG_DISPLAY_NAMES = new Map([
  ["eng", "English"],
  ["vie", "Vietnamese"],
  ["jpn", "Japanese"],
  ["kor", "Korean"],
  ["zho", "Chinese"],
  ["fra", "French"],
  ["deu", "German"],
  ["spa", "Spanish"],
  ["rus", "Russian"],
  ["ukr", "Ukrainian"],
  ["ita", "Italian"],
  ["por", "Portuguese"],
  ["pob", "Portuguese (BR)"],
  ["pol", "Polish"],
  ["tur", "Turkish"],
  ["hin", "Hindi"],
  ["tha", "Thai"],
  ["ind", "Indonesian"],
  ["nld", "Dutch"],
  ["swe", "Swedish"],
  ["ara", "Arabic"],
  ["ces", "Czech"],
  ["hun", "Hungarian"],
  ["ron", "Romanian"],
  ["ell", "Greek"],
  ["heb", "Hebrew"],
  ["dan", "Danish"],
  ["nor", "Norwegian"],
  ["fin", "Finnish"],
  ["msa", "Malay"],
  ["tgl", "Filipino"],
  ["und", "Undetermined"],
]);

/**
 * Returns a clean English display name for an ISO 639-2 language code.
 */
export function getLanguageDisplayName(isoCode) {
  const norm = normalizeLang(isoCode);
  return LANG_DISPLAY_NAMES.get(norm) || (norm && norm !== "und" ? norm.toUpperCase() : "Undetermined");
}

/**
 * Constant-time token verification to prevent timing attacks.
 */
export function verifySecretToken(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Redacts the secret token from any logged path/message.
 */
export function redactToken(text, secretToken) {
  if (!text || !secretToken) return String(text || "");
  return String(text).split(secretToken).join("***");
}

/**
 * Parses Stremio content IDs such as:
 * - movie:  "tt0133093"
 * - series: "tt0903747:1:2" -> { baseId: "tt0903747", season: 1, episode: 2 }
 * - anime:  "kitsu:1234:5"  -> { baseId: "kitsu:1234", season: 1, episode: 5 }
 */
export function parseContentId(type, rawId) {
  const id = decodeURIComponent(String(rawId || "")).trim();
  const parts = id.split(":");

  if (type === "series" || type === "anime") {
    if (parts[0] === "kitsu" && parts.length >= 3) {
      const ep = Number.parseInt(parts[2], 10);
      return {
        rawId: id,
        baseId: `${parts[0]}:${parts[1]}`,
        season: 1,
        episode: Number.isFinite(ep) ? ep : null,
      };
    }
    if (parts.length >= 3) {
      const season = Number.parseInt(parts[parts.length - 2], 10);
      const episode = Number.parseInt(parts[parts.length - 1], 10);
      if (Number.isFinite(season) && Number.isFinite(episode)) {
        return {
          rawId: id,
          baseId: parts.slice(0, -2).join(":"),
          season,
          episode,
        };
      }
    }
  }

  return {
    rawId: id,
    baseId: id,
    season: null,
    episode: null,
  };
}

/**
 * Normalizes tracker/DHT sources for Stremio EngineFS `peer-search`.
 *
 * CRITICAL (verified from Stremio/enginefs & Ivshti/peer-search source code):
 * - `peer-search` ONLY accepts entries starting with `tracker:` or `dht:`.
 * - Passing `?tr=...` on `GET /:hash/:idx` OVERRIDES EngineFS's default `["dht:<hash>"]`,
 *   so we MUST always include `dht:<infoHash>` in the returned list.
 */
export function normalizePeerSources(
  infoHash,
  rawSources = [],
  maxTrackers = 12,
  fallbackTrackers = []
) {
  const hash = String(infoHash || "").toLowerCase();
  const dhtEntry = `dht:${hash}`;
  const seen = new Set();
  const trackers = [];

  const pushSource = (raw) => {
    if (typeof raw !== "string") return;
    const item = raw.trim();
    if (!item || item.startsWith("dht:")) return;

    let normalized = "";
    if (item.startsWith("tracker:")) {
      const inner = item.slice("tracker:".length).trim();
      if (/^(udp|https?|wss?):\/\//i.test(inner)) {
        normalized = `tracker:${inner}`;
      }
    } else if (/^(udp|https?|wss?):\/\//i.test(item)) {
      normalized = `tracker:${item}`;
    }

    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      trackers.push(normalized);
    }
  };

  for (const raw of Array.isArray(rawSources) ? rawSources : []) {
    pushSource(raw);
  }

  // If upstream omitted trackers completely, inject reliable public trackers
  // alongside DHT so peer discovery on iOS starts noticeably faster.
  if (trackers.length === 0 && Array.isArray(fallbackTrackers)) {
    for (const raw of fallbackTrackers) {
      pushSource(raw);
    }
  }

  // Prioritize fast UDP trackers first, then HTTP/HTTPS, and cap length to prevent
  // Reverse Proxy / iOS AVPlayer URL length truncation.
  trackers.sort((a, b) => {
    const aUdp = a.startsWith("tracker:udp://") ? 0 : 1;
    const bUdp = b.startsWith("tracker:udp://") ? 0 : 1;
    if (aUdp !== bUdp) return aUdp - bUdp;
    return a.length - b.length;
  });

  const selected = trackers.slice(0, Math.max(0, maxTrackers));
  selected.push(dhtEntry);
  return selected;
}

/**
 * Builds a clean, ASCII-only URL-safe filename ending in a recognizable video extension
 * so strict iOS Swift URL parsers (Reelo, Vidi, Infuse, Outplayer, VLC) never choke on
 * parentheses, brackets, or non-ASCII percent-encoded characters.
 */
export function sanitizeStreamFilename(rawName, fallbackExt = ".mkv") {
  if (!rawName || typeof rawName !== "string") {
    return `video${fallbackExt}`;
  }
  const base = rawName.split(/[\\/]/).pop() || "";
  const extMatch = VIDEO_EXT_RE.exec(base);
  const ext = extMatch ? extMatch[0].toLowerCase() : fallbackExt;
  const stem = extMatch ? base.slice(0, -extMatch[0].length) : base;

  // Transliterate / strip diacritics and keep strictly RFC-unreserved ASCII [A-Za-z0-9._-]
  const asciiStem = stem
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, ".")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 80);

  if (!asciiStem) return `video${ext}`;
  return `${asciiStem}${ext}`;
}

/**
 * Attempts to extract a reasonable filename hint from a Stremio stream object.
 */
export function extractFilenameHint(stream) {
  const hint = stream?.behaviorHints?.filename;
  if (typeof hint === "string" && hint.trim()) {
    return hint.trim();
  }
  const text = String(stream?.title || stream?.description || "");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (VIDEO_EXT_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return "";
}

/**
 * Fallback episode/movie matcher on EngineFS `files` array when `guessedFileIdx` is -1
 * or unavailable (especially useful for multi-season packs / anime numbering).
 */
export function matchBestFileIdx(files, { season = null, episode = null, filenameHint = "" } = {}) {
  if (!Array.isArray(files) || files.length === 0) return -1;

  const indexed = files.map((file, idx) => ({
    idx,
    name: String(file?.name || ""),
    path: String(file?.path || file?.name || ""),
    length: Number(file?.length || 0),
  }));

  // 1. Exact filename hint match (if upstream provided behaviorHints.filename)
  if (filenameHint) {
    const targetLower = filenameHint.toLowerCase();
    const targetBase = targetLower.split(/[\\/]/).pop();
    const exact = indexed.find(
      (f) => f.name.toLowerCase() === targetBase || f.path.toLowerCase().endsWith(targetLower)
    );
    if (exact) return exact.idx;
  }

  const videoFiles = indexed.filter((f) => VIDEO_EXT_RE.test(f.path) && !SAMPLE_RE.test(f.path));
  const pool = videoFiles.length > 0 ? videoFiles : indexed;

  // 2. Series episode matching (S01E02, 1x02, Season 1 / Episode 2, E02)
  if (Number.isFinite(season) && Number.isFinite(episode)) {
    const s2 = String(season).padStart(2, "0");
    const e2 = String(episode).padStart(2, "0");

    const patterns = [
      // S01E02, S1E2, S01.E02, S01_E02, S01 - E02
      new RegExp(`(^|[^a-z0-9])s0?${season}[\\s._-]*e0?${episode}(?![0-9])`, "i"),
      // 1x02, 01x02
      new RegExp(`(^|[^a-z0-9])0?${season}x0?${episode}(?![0-9])`, "i"),
      // Season 01 ... Episode 02
      new RegExp(`season[\\s._-]*0?${season}.*(?:episode|ep)[\\s._-]*0?${episode}(?![0-9])`, "i"),
      // Fallback: standalone E02 / Ep02 / - 02 (common in single-season packs & anime)
      new RegExp(`(^|[^a-z0-9])(?:ep?|episode)[\\s._-]*0?${episode}(?![0-9])`, "i"),
      new RegExp(`(^|[\\s._-])0?${e2}([\\s._-]|\\[|\\(|\\.|$)`, "i"),
    ];

    for (const pattern of patterns) {
      const matches = pool.filter((f) => pattern.test(f.path));
      if (matches.length > 0) {
        // Prefer largest matching video file (avoids bonus clips / trailers)
        matches.sort((a, b) => b.length - a.length);
        return matches[0].idx;
      }
    }
    // Also check if s2 matches directory name and e2 matches filename
    const dirMatches = pool.filter(
      (f) =>
        new RegExp(`s0?${season}(?![0-9])`, "i").test(f.path) &&
        new RegExp(`(?<![0-9])0?${episode}(?![0-9])`).test(f.name)
    );
    if (dirMatches.length > 0) {
      dirMatches.sort((a, b) => b.length - a.length);
      return dirMatches[0].idx;
    }
    // Unused var s2 guard kept clean
    void s2;
  }

  // 3. Movie / fallback: pick the largest video file
  const sorted = [...pool].sort((a, b) => b.length - a.length);
  return sorted[0].idx;
}

/**
 * Normalizes a subtitle language string to 3-letter ISO 639-2 code when known.
 */
export function normalizeLang(rawLang) {
  if (!rawLang || typeof rawLang !== "string") return "und";
  const cleaned = rawLang.trim().toLowerCase();
  if (LANG_ALIASES.has(cleaned)) return LANG_ALIASES.get(cleaned);
  // Handle values like "vie-VN" or "eng (HI)"
  const primary = cleaned.split(/[\s_-]+/)[0];
  if (LANG_ALIASES.has(primary)) return LANG_ALIASES.get(primary);
  return primary || "und";
}

/**
 * Returns the public base URL of this addon from config or reverse proxy headers.
 */
export function resolveAddonPublicBase(req, config) {
  if (config.addonPublicUrl) return config.addonPublicUrl;
  const protoHeader = req.headers["x-forwarded-proto"];
  const proto =
    (Array.isArray(protoHeader) ? protoHeader[0] : protoHeader)?.split(",")[0]?.trim() ||
    "http";
  const hostHeader = req.headers["x-forwarded-host"] || req.headers.host || `127.0.0.1:${config.port}`;
  const host = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader).split(",")[0].trim();
  return `${proto}://${host}`;
}

/**
 * Lightweight in-memory LRU + TTL cache with single-flight promise deduplication
 * and optional Stale-While-Revalidate (SWR) background refresh.
 */
export class SingleFlightCache {
  constructor(ttlMs = 300000, maxEntries = 500) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.store = new Map();
    this.inFlight = new Map();
  }

  _touch(key, entry) {
    // True LRU: move accessed key to newest position in Map insertion order
    this.store.delete(key);
    this.store.set(key, entry);
  }

  get(key) {
    if (this.ttlMs <= 0) return undefined;
    const entry = this.store.get(key);
    if (!entry) return undefined;
    const now = Date.now();
    if (now > entry.expiresAt) {
      if (!entry.staleUntil || now > entry.staleUntil) {
        this.store.delete(key);
      }
      return undefined;
    }
    this._touch(key, entry);
    return entry.value;
  }

  set(key, value, { staleTtlMs = 0 } = {}) {
    if (this.ttlMs <= 0) return;
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) this.store.delete(oldestKey);
    }
    const expiresAt = Date.now() + this.ttlMs;
    const staleUntil = staleTtlMs > 0 ? expiresAt + staleTtlMs : 0;
    this.store.set(key, { value, expiresAt, staleUntil });
  }

  async getOrLoad(key, loader, { shouldCache = null, staleTtlMs = 0 } = {}) {
    const now = Date.now();
    const entry = this.ttlMs > 0 ? this.store.get(key) : undefined;

    if (entry) {
      if (now <= entry.expiresAt) {
        this._touch(key, entry);
        return entry.value;
      }
      if (staleTtlMs > 0 && entry.staleUntil && now <= entry.staleUntil) {
        // Stale-While-Revalidate: return cached data immediately (~0ms) and refresh quietly in background
        this._touch(key, entry);
        if (!this.inFlight.has(key)) {
          const bgPromise = (async () => {
            try {
              const fresh = await loader();
              if (!shouldCache || shouldCache(fresh)) {
                this.set(key, fresh, { staleTtlMs });
              }
            } catch {
              // Keep stale value safely if background refresh fails
            } finally {
              this.inFlight.delete(key);
            }
          })();
          this.inFlight.set(key, bgPromise);
        }
        return entry.value;
      }
      this.store.delete(key);
    }

    if (this.inFlight.has(key)) {
      return this.inFlight.get(key);
    }

    const promise = (async () => {
      try {
        const result = await loader();
        if (!shouldCache || shouldCache(result)) {
          this.set(key, result, { staleTtlMs });
        }
        return result;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, promise);
    return promise;
  }
}
