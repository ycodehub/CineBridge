/**
 * Resilient multi-source upstream aggregator for:
 * 1. Torrent stream addons (Torrentio, StremThru Torz, TorrentsDB, Peerflix, + custom)
 *    with Soft-Deadline fast-return + per-upstream CircuitBreaker.
 * 2. Clean multi-source subtitles (OpenSubtitles Direct + SubSense + OpenSubtitles v3):
 *    - App-preferred auto-selection compatibility (`hybrid` / `iso` / `labeled`, text-only, no flags)
 *    - On-demand Bilingual Subtitle Merger (`EN+VI`, `VI+EN`, or `both`) with optional auto-select
 *      hijacking (`biAuto=en|vi`) so the app automatically opens bilingual subtitles when desired.
 */

import crypto from "node:crypto";
import { buildSubSenseUrl } from "./config.js";
import {
  INFO_HASH_RE,
  SingleFlightCache,
  extractFilenameHint,
  normalizeLang,
  normalizePeerSources,
  parseContentId,
  sanitizeStreamFilename,
} from "./utils.js";
import {
  analyzeStreamMetadata,
  filterAndSortStreamItems,
  formatStreamDisplay,
} from "./formatter.js";
import { CircuitBreaker, settleWithSoftDeadline } from "./resilience.js";
import { getDefaultPreferences, resolveActiveTorrentAddons } from "./presets.js";
import { fetchAndMergeBilingualSrt, fetchCleanSingleSrt } from "./bilingual.js";

const JUNK_SUB_URL_RE = /\.(zip|rar|7z|idx|sup|ass|ssa|sub|jpg|jpeg|png|nfo|txt)(\?|$)/i;
const OPENSUB_FILE_ID_RE = /\/file(?:ad)?\/(\d+)(?:\.[a-z0-9]+)?(?:\?|$)/i;
const DL_OPENSUB_RE = /^https?:\/\/dl\.opensubtitles\.org\/.+\/file(?:ad)?\/(\d+)(?:\.[a-z0-9]+)?(?:\?|$)/i;
// Strict SRT/VTT only — exclude ASS/SSA which subs5.strem.io mislabels as application/x-subrip
const VALID_TEXT_SUB_FORMATS = new Set(["srt", "vtt"]);
const CAM_SUB_FILENAME_RE = /\b(hdcam|camrip|cam|hdts|telesync|telecine|screener|dvdscr|\bts\b|\btc\b)\b/i;
const HD_SUB_FILENAME_RE = /\b(2160p|1080p|720p|blu-?ray|bdrip|brrip|remux|web-?dl|web-?rip|uhd)\b/i;

const RELEASE_GROUP_PATTERNS = [
  ["yts", /\b(yts|yify)\b/i],
  ["rarbg", /\brarbg\b/i],
  ["sparks", /\bsparks\b/i],
  ["ctrlhd", /\bctrlhd\b/i],
  ["framestor", /\bframestor\b/i],
  ["eztv", /\beztv\b/i],
  ["ntb", /\bntb\b/i],
  ["flux", /\bflux\b/i],
  ["amzn", /\bamzn\b/i],
  ["nf", /\b(nf|netflix)\b/i],
  ["dsnp", /\bdsnp\b/i],
  ["hmax", /\bhmax\b/i],
  ["atvp", /\batvp\b/i],
  ["evo", /\bevo\b/i],
  ["tigole", /\btigole\b/i],
  ["qxr", /\bqxr\b/i],
  ["psa", /\bpsa\b/i],
  ["galaxyrg", /\bgalaxyrg\b/i],
  ["cmrg", /\bcmrg\b/i],
  ["ion10", /\bion10\b/i],
];

export function extractReleaseProfile(rawText) {
  const text = String(rawText || "");
  if (!text) return { source: "", groups: [] };
  let source = "";
  if (/\bremux\b/i.test(text) || /\b(blu-?ray|bdrip|brrip)\b/i.test(text)) source = "bluray";
  else if (/\bweb-?dl\b/i.test(text)) source = "webdl";
  else if (/\bweb-?rip\b/i.test(text)) source = "webrip";
  else if (/\bhdtv\b/i.test(text)) source = "hdtv";
  else if (/\bdvdrip\b/i.test(text)) source = "dvdrip";

  const groups = [];
  for (const [tag, re] of RELEASE_GROUP_PATTERNS) {
    if (re.test(text)) groups.push(tag);
  }
  return { source, groups };
}

export function computeReleaseMatchBonus(subProfile, targetProfile) {
  if (!subProfile || !targetProfile) return 0;
  let bonus = 0;
  if (subProfile.source && targetProfile.source && subProfile.source === targetProfile.source) {
    bonus += 90;
  }
  if (subProfile.groups?.length && targetProfile.groups?.length) {
    const targetSet = new Set(targetProfile.groups);
    if (subProfile.groups.some((g) => targetSet.has(g))) {
      bonus += 180;
    }
  }
  return bonus;
}

function extractFilenameFromExtra(rawExtra) {
  if (!rawExtra || typeof rawExtra !== "string") return "";
  for (const part of rawExtra.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).toLowerCase();
    if (k === "filename") {
      try {
        return decodeURIComponent(part.slice(eq + 1));
      } catch {
        return part.slice(eq + 1);
      }
    }
  }
  return "";
}

const SOURCE_LABELS = {
  os: "OpenSub",
  opensubtitles: "OpenSub",
  yts: "YTS",
  ytssubs: "YTS",
  yify: "YTS",
  subdl: "SubDL",
  subsrc: "SubSrc",
  subsource: "SubSrc",
  sense: "SubSense",
  subsense: "SubSense",
  podnapisi: "Podnapisi",
  sub: "Web",
};

const LANG_TEXT_CODES = {
  vie: "VI",
  eng: "EN",
  zho: "ZH",
  jpn: "JP",
  kor: "KR",
  fra: "FR",
  spa: "ES",
  deu: "DE",
  rus: "RU",
  por: "PT",
  pob: "PT",
  ita: "IT",
  tha: "TH",
  ind: "ID",
  ara: "AR",
  pol: "PL",
  tur: "TR",
  nld: "NL",
  ukr: "UA",
  hin: "HI",
  swe: "SV",
};

function langShortCode(iso) {
  return LANG_TEXT_CODES[iso] || String(iso || "SUB").slice(0, 3).toUpperCase();
}

export function isBilingualAutoSetting(biAuto) {
  return biAuto === "en" || biAuto === "vi" || biAuto === "bi-l1" || biAuto === "bi-l2";
}

function extractSubDedupeKey(url) {
  const osMatch = OPENSUB_FILE_ID_RE.exec(url);
  if (osMatch) return `opensub:${osMatch[1]}`;
  return `url:${url.replace(/^http:\/\//i, "https://")}`;
}

function isCleanSubtitleUrl(url) {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  if (JUNK_SUB_URL_RE.test(trimmed)) return false;
  return true;
}

/**
 * Rewrites expiring / `application/force-download` `dl.opensubtitles.org` links
 * to Stremio's UTF-8 CDN proxy (`subs5.strem.io`) so iOS players never get 429/force-download.
 */
function normalizeSubtitleUrl(url) {
  const trimmed = url.trim();
  const dlMatch = DL_OPENSUB_RE.exec(trimmed);
  if (dlMatch) {
    return `https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/${dlMatch[1]}`;
  }
  return trimmed;
}

function detectSubSourceKey(url, explicitSource = "") {
  if (explicitSource) {
    const k = explicitSource.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (SOURCE_LABELS[k]) return k;
  }
  const lower = url.toLowerCase();
  if (lower.includes("subs5.strem.io") || lower.includes("opensubtitles")) return "os";
  if (lower.includes("yify") || lower.includes("yts")) return "yts";
  if (lower.includes("subdl")) return "subdl";
  if (lower.includes("subsource")) return "subsrc";
  if (lower.includes("podnapisi")) return "podnapisi";
  if (lower.includes("subsense")) return "sense";
  return "sub";
}

/**
 * Formats subtitle `lang` cleanly with text only (no flag emojis):
 * - `iso`: always standard ISO 639-2 (`vie`, `eng`) so clients auto-select by app settings.
 * - `hybrid`: #1 keeps standard ISO (`vie`, `eng`) so clients auto-select automatically,
 *             while #2+ show `VI #2 (YTS)`, `EN #2 (YTS)` for clear manual switching.
 *             (If `claimIsoForBilingual` is true for this language, #1 switches to text label
 *             so the app auto-selects the bilingual track instead.)
 * - `labeled`: all entries show `VI #1 (OpenSub)`, `EN #1 (OpenSub)`.
 */
function formatSubtitleDisplayLang(
  isoLang,
  indexNum,
  sourceKey,
  subLabelMode = "hybrid",
  claimIsoForBilingual = false
) {
  if (subLabelMode === "iso" && !claimIsoForBilingual) return isoLang;
  if (subLabelMode === "hybrid" && indexNum === 1 && !claimIsoForBilingual) {
    return isoLang;
  }
  const code = LANG_TEXT_CODES[isoLang] || isoLang.toUpperCase();
  const srcName = SOURCE_LABELS[sourceKey] || "Web";
  return `${code} #${indexNum} (${srcName})`;
}

function combineAbortSignals(externalSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }
  return timeoutSignal;
}

export class UpstreamAggregator {
  constructor(config, logger = console) {
    this.config = config;
    this.logger = logger;
    this.subtitleCache = new SingleFlightCache(config.subtitleCacheTtlMs, 500);
    // Stores single-track clean subtitle definitions & cached UTF-8 SRT
    this.singleSubEntries = new SingleFlightCache(21_600_000, 4000);
    this.singleSubSrtCache = new SingleFlightCache(3_600_000, 1000);
    // Stores bilingual pair definitions (TTL 6h) & merged UTF-8 SRT files (TTL 1h)
    this.bilingualPairs = new SingleFlightCache(21_600_000, 3000);
    this.bilingualSrtCache = new SingleFlightCache(3_600_000, 500);
    this.breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 120_000 });
  }

  getHealthSnapshot() {
    return this.breaker.snapshot();
  }

  clearCaches() {
    this.subtitleCache.store.clear();
    this.breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 120_000 });
  }

  registerSingleSub({ url, fallbackUrls = [] }) {
    const key = crypto
      .createHash("sha256")
      .update(`single|${url}`)
      .digest("hex")
      .slice(0, 16);
    this.singleSubEntries.set(key, { url, fallbackUrls });
    return key;
  }

  async getCleanSingleSrt(subKey) {
    const entry = this.singleSubEntries.get(subKey);
    if (!entry) return null;

    return this.singleSubSrtCache.getOrLoad(subKey, () =>
      fetchCleanSingleSrt({
        url: entry.url,
        fallbackUrls: entry.fallbackUrls,
        timeoutMs: Math.max(this.config.upstreamTimeoutMs, 5000),
        userAgent: this.config.userAgent,
      })
    );
  }

  /**
   * Registers a bilingual subtitle pair and returns a deterministic short URL-safe key.
   */
  registerBilingualPair({
    order,
    style = "plain",
    topUrl,
    bottomUrl,
    fallbackTopUrls = [],
    fallbackBottomUrls = [],
  }) {
    const key = crypto
      .createHash("sha256")
      .update(`${order}|${style}|${topUrl}|${bottomUrl}`)
      .digest("hex")
      .slice(0, 16);
    this.bilingualPairs.set(key, {
      order,
      style,
      topUrl,
      bottomUrl,
      fallbackTopUrls,
      fallbackBottomUrls,
    });
    return key;
  }

  /**
   * Lazily fetches and merges a previously registered bilingual subtitle pair into UTF-8 SRT.
   */
  async getMergedBilingualSrt(mergeKey) {
    const pair = this.bilingualPairs.get(mergeKey);
    if (!pair) return null;

    return this.bilingualSrtCache.getOrLoad(mergeKey, () =>
      fetchAndMergeBilingualSrt({
        topUrl: pair.topUrl,
        bottomUrl: pair.bottomUrl,
        fallbackTopUrls: pair.fallbackTopUrls,
        fallbackBottomUrls: pair.fallbackBottomUrls,
        style: pair.style || "plain",
        timeoutMs: Math.max(this.config.upstreamTimeoutMs, 5000),
        userAgent: this.config.userAgent,
      })
    );
  }

  async fetchJson(
    url,
    { timeoutMs = this.config.upstreamTimeoutMs, signal = null, extraHeaders = {} } = {}
  ) {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent": this.config.userAgent,
        ...extraHeaders,
      },
      signal: combineAbortSignals(signal, timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    return res.json();
  }

  async fetchOpenSubtitlesDirect(type, rawId, targetLangs, maxPerLang, signal) {
    if (!this.config.enableOpenSubtitlesDirect) return [];

    const parsed = parseContentId(type, rawId);
    const imdbMatch = /^tt(\d+)$/i.exec(parsed.baseId);
    if (!imdbMatch) return [];
    const imdbNumeric = imdbMatch[1];

    const langs = targetLangs.length ? targetLangs : ["vie", "eng"];

    const tasks = langs.map(async (lang) => {
      const breakerKey = `opensubtitles-direct:${lang}`;
      if (!this.breaker.canRequest(breakerKey)) return [];

      const parts = [];
      if (parsed.season !== null && parsed.episode !== null) {
        parts.push(`episode-${parsed.episode}`);
      }
      parts.push(`imdbid-${imdbNumeric}`);
      if (parsed.season !== null && parsed.episode !== null) {
        parts.push(`season-${parsed.season}`);
      }
      parts.push(`sublanguageid-${encodeURIComponent(lang)}`);

      const url = `https://rest.opensubtitles.org/search/${parts.join("/")}`;
      try {
        const items = await this.fetchJson(url, {
          timeoutMs: this.config.upstreamTimeoutMs,
          signal,
          extraHeaders: { "user-agent": "TemporaryUserAgent" },
        });
        this.breaker.recordSuccess(breakerKey);
        if (!Array.isArray(items)) return [];

        const baseFiltered = items.filter((item) => {
          if (!item || !item.IDSubtitleFile) return false;
          if (String(item.SubBad) === "1") return false;
          const fmt = String(item.SubFormat || "srt").toLowerCase();
          if (!VALID_TEXT_SUB_FORMATS.has(fmt)) return false;

          if (parsed.season !== null && parsed.episode !== null) {
            const itemSeason = Number.parseInt(item.SeriesSeason, 10);
            const itemEpisode = Number.parseInt(item.SeriesEpisode, 10);
            if (Number.isFinite(itemSeason) && itemSeason > 0 && itemSeason !== parsed.season) {
              return false;
            }
            if (Number.isFinite(itemEpisode) && itemEpisode > 0 && itemEpisode !== parsed.episode) {
              return false;
            }
          }
          return true;
        });

        // Exclude "Foreign Parts Only" (Forced subtitles missing 95% of dialogue)
        // unless every single available subtitle for this title is forced-only.
        const fullSubs = baseFiltered.filter((item) => String(item.SubForeignPartsOnly) !== "1");
        const filtered = fullSubs.length > 0 ? fullSubs : baseFiltered;

        const scoreOpenSubItem = (item) => {
          const dl = Number.parseInt(item.SubDownloadsCnt || "0", 10) || 0;
          const releaseText = `${item.SubFileName || ""} ${item.MovieReleaseName || ""}`;
          const isCam = CAM_SUB_FILENAME_RE.test(releaseText);
          const isHd = !isCam && HD_SUB_FILENAME_RE.test(releaseText);
          const isHi = String(item.SubHearingImpaired) === "1";
          const dlBonus = Math.min(600, Math.round(Math.log10(dl + 1) * 100));
          const hdBonus = isHd ? 220 : 0;
          const penalty = (isCam ? 350 : 0) + (isHi ? 100 : 0);
          return 1000 + dlBonus + hdBonus - penalty;
        };

        // Note: subs5.strem.io automatically transcodes every file to UTF-8, so we MUST NOT
        // let raw SubEncoding outrank release quality & SubDownloadsCnt.
        filtered.sort((a, b) => scoreOpenSubItem(b) - scoreOpenSubItem(a));

        return filtered.slice(0, maxPerLang).map((item) => ({
          id: String(item.IDSubtitleFile),
          url: `https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/${item.IDSubtitleFile}`,
          lang: normalizeLang(item.SubLanguageID || item.ISO639 || lang),
          source: "os",
          fileName: String(item.SubFileName || ""),
          movieReleaseName: String(item.MovieReleaseName || ""),
          _score: scoreOpenSubItem(item),
        }));
      } catch (err) {
        if (!signal?.aborted) {
          this.breaker.recordFailure(breakerKey, err.message);
          this.logger.warn?.(`[subtitles] opensubtitles-direct (${lang}) failed: ${err.message}`);
        }
        return [];
      }
    });

    const settled = await Promise.all(tasks);
    return settled.flat();
  }

  /**
   * Builds lazy on-demand bilingual subtitle entries pairing ANY two configured languages
   * (e.g. EN+VI, EN+ES, EN+FR, EN+JP, EN+KR, ZH+EN...) in the chosen vertical order.
   */
  buildBilingualEntries({ diversifiedByLang, configuredLangs = [], prefs, addonPublicBase }) {
    const mode = prefs?.bilingualMode || "off";
    if (mode === "off" || !addonPublicBase) {
      return [];
    }

    // Determine primary (L1) & secondary (L2) language pair cleanly:
    // - Preserve exact EN/VI pairing for legacy `en-vi` / `vi-en` modes when both exist
    // - Otherwise pair the user's first two configured languages (works for any language pair worldwide!)
    let l1 = configuredLangs[0] || "";
    let l2 = configuredLangs[1] || "";

    if (!l2 && (l1 === "vie" || l1 === "eng") && (mode === "en-vi" || mode === "vi-en" || mode === "both")) {
      l2 = l1 === "vie" ? "eng" : "vie";
    }
    if (!l1 || !l2 || l1 === l2) return [];

    // Keep exact EN=top / VI=bottom semantics when `en-vi` / `vi-en` is explicitly chosen with EN & VI
    let topDefaultLang = l2;
    let bottomDefaultLang = l1;
    if ((mode === "en-vi" || mode === "vi-en") && [l1, l2].includes("eng") && [l1, l2].includes("vie")) {
      topDefaultLang = "eng";
      bottomDefaultLang = "vie";
    }

    const listTopDefault = diversifiedByLang.get(topDefaultLang) || [];
    const listBottomDefault = diversifiedByLang.get(bottomDefaultLang) || [];
    if (!listTopDefault.length || !listBottomDefault.length) return [];

    const encodedToken = encodeURIComponent(this.config.secretToken);
    const biAuto = prefs?.bilingualAuto || "none";
    const biStyle = prefs?.bilingualStyle || this.config.bilingualStyle || "plain";

    const plans =
      mode === "both"
        ? [
            { topLang: topDefaultLang, bottomLang: bottomDefaultLang },
            { topLang: bottomDefaultLang, bottomLang: topDefaultLang },
          ]
        : mode === "vi-en" || mode === "l1-l2"
          ? [{ topLang: bottomDefaultLang, bottomLang: topDefaultLang }]
          : [{ topLang: topDefaultLang, bottomLang: bottomDefaultLang }];

    const pairsPerOrder =
      mode === "both" ? 1 : Math.min(2, listTopDefault.length, listBottomDefault.length);

    const results = [];
    let autoAssigned = false;

    for (const plan of plans) {
      const topList = diversifiedByLang.get(plan.topLang) || [];
      const bottomList = diversifiedByLang.get(plan.bottomLang) || [];
      const orderId = `${plan.topLang}-${plan.bottomLang}`;
      const orderText = `${langShortCode(plan.topLang)}+${langShortCode(plan.bottomLang)}`;

      for (let i = 0; i < pairsPerOrder; i++) {
        const topItem = topList[i];
        const sameSourceBottom = bottomList.find(
          (b, idx) => idx >= i && b._sourceKey === topItem?._sourceKey
        );
        const bottomItem = sameSourceBottom || bottomList[i];
        if (!topItem || !bottomItem) continue;

        const fallbackTopUrls = topList
          .filter((x) => x.url !== topItem.url)
          .slice(0, 2)
          .map((x) => x.url);
        const fallbackBottomUrls = bottomList
          .filter((x) => x.url !== bottomItem.url)
          .slice(0, 2)
          .map((x) => x.url);

        const mergeKey = this.registerBilingualPair({
          order: orderId,
          style: biStyle,
          topUrl: topItem.url,
          bottomUrl: bottomItem.url,
          fallbackTopUrls,
          fallbackBottomUrls,
        });
        const mergeUrl = `${addonPublicBase}/${encodedToken}/bilingual/${mergeKey}.srt`;

        const srcTag =
          topItem._sourceLabel === bottomItem._sourceLabel
            ? topItem._sourceLabel
            : `${topItem._sourceLabel}/${bottomItem._sourceLabel}`;

        let langField = `${orderText} #${i + 1} (${srcTag})`;
        let isoBucket = "bi";

        if (!autoAssigned && i === 0) {
          if (biAuto === "en" && [plan.topLang, plan.bottomLang].includes("eng")) {
            langField = "eng";
            isoBucket = "eng";
            autoAssigned = true;
          } else if (biAuto === "vi" && [plan.topLang, plan.bottomLang].includes("vie")) {
            langField = "vie";
            isoBucket = "vie";
            autoAssigned = true;
          } else if (biAuto === "bi-l1") {
            langField = l1;
            isoBucket = l1;
            autoAssigned = true;
          } else if (biAuto === "bi-l2") {
            langField = l2;
            isoBucket = l2;
            autoAssigned = true;
          }
        }

        results.push({
          id: `bi-${orderId}-${i + 1}-${mergeKey.slice(0, 6)}`,
          url: mergeUrl,
          lang: langField,
          _isoLang: isoBucket,
          _isBilingual: true,
          _bilingualOrder: orderText,
          _pairIndex: i + 1,
          _sourceLabel: srcTag,
        });
      }
    }

    return results;
  }

  /**
   * Queries all subtitle sources in parallel with soft-deadline & circuit-breaker protection,
   * supports app-preferred auto-selection (`hybrid`/`iso`), text-only source labels (no flags),
   * and optional lazy on-demand bilingual subtitle merging (`en-vi`, `vi-en`, `both`).
   */
  async fetchMergedSubtitles(
    type,
    rawId,
    rawExtra = "",
    prefs = null,
    { budgetMs = null, addonPublicBase = "", releaseHint = "" } = {}
  ) {
    const activePrefs = prefs || getDefaultPreferences(this.config);
    const configuredLangs = activePrefs.subLangs?.length
      ? activePrefs.subLangs.map(normalizeLang)
      : this.config.preferredSubLangs;

    // Ensure companion language is fetched for legacy `langs=vie;bi=both` / `en-vi` / `vi-en`
    const fetchLangs = [...configuredLangs];
    const biMode = activePrefs.bilingualMode || "off";
    if (biMode !== "off" && fetchLangs.length === 1 && (biMode === "en-vi" || biMode === "vi-en" || biMode === "both")) {
      if (fetchLangs[0] === "vie") fetchLangs.push("eng");
      else if (fetchLangs[0] === "eng") fetchLangs.push("vie");
    }

    const perLangCap = activePrefs.maxSubsPerLang || this.config.maxSubsPerLang || 6;
    const subLabelMode = activePrefs.subLabelMode || this.config.subLabelMode || "hybrid";
    const biAuto = activePrefs.bilingualAuto || "none";

    const encodedType = encodeURIComponent(type);
    const encodedId = encodeURIComponent(rawId).replace(/%3A/gi, ":");
    const extraSuffix = rawExtra ? `/${rawExtra}` : "";

    const cacheKey = `${type}|${rawId}|${rawExtra || ""}|${fetchLangs.join(",")}`;

    const rawPool = await this.subtitleCache.getOrLoad(cacheKey, async () => {
      const taskFns = [];

      if (this.config.enableOpenSubtitlesDirect) {
        taskFns.push((signal) =>
          this.fetchOpenSubtitlesDirect(type, rawId, fetchLangs, Math.max(perLangCap, 8), signal)
        );
      }

      // If user uses built-in defaults, dynamically adapt SubSense URL to the exact `fetchLangs`
      const activeSubAddons = this.config.useDynamicSubSense
        ? [buildSubSenseUrl(fetchLangs), "https://opensubtitles-v3.strem.io"]
        : this.config.subtitleAddons;

      for (const baseUrl of activeSubAddons) {
        const breakerKey = `sub:${baseUrl}`;
        if (!this.breaker.canRequest(breakerKey)) continue;

        taskFns.push(async (signal) => {
          const primaryUrl = `${baseUrl}/subtitles/${encodedType}/${encodedId}${extraSuffix}.json`;
          try {
            const data = await this.fetchJson(primaryUrl, {
              timeoutMs: this.config.upstreamTimeoutMs,
              signal,
            });
            this.breaker.recordSuccess(breakerKey);
            if (Array.isArray(data?.subtitles) && data.subtitles.length > 0) {
              return data.subtitles;
            }
            if (extraSuffix) {
              const fallbackUrl = `${baseUrl}/subtitles/${encodedType}/${encodedId}.json`;
              const fbData = await this.fetchJson(fallbackUrl, {
                timeoutMs: this.config.upstreamTimeoutMs,
                signal,
              });
              return Array.isArray(fbData?.subtitles) ? fbData.subtitles : [];
            }
            return [];
          } catch (err) {
            if (!signal?.aborted) {
              this.breaker.recordFailure(breakerKey, err.message);
              this.logger.warn?.(`[subtitles] upstream failed (${baseUrl}): ${err.message}`);
            }
            return [];
          }
        });
      }

      const overallTimeoutMs = budgetMs || this.config.upstreamTimeoutMs;
      const settled = await settleWithSoftDeadline(taskFns, {
        graceMs: Math.min(900, Math.floor(overallTimeoutMs / 2)),
        overallTimeoutMs,
        hasData: (list) => Array.isArray(list) && list.length > 0,
      });

      const allRaw = settled.flat();
      const seenByKey = new Map();
      const collected = [];
      let order = 0;

      for (const sub of allRaw) {
        if (!sub || !isCleanSubtitleUrl(sub.url)) continue;
        const url = normalizeSubtitleUrl(sub.url);
        const dedupeKey = extractSubDedupeKey(url);

        const isoLang = normalizeLang(sub.lang);
        const priorityIdx = fetchLangs.indexOf(isoLang);

        if (this.config.onlyPreferredSubLangs && priorityIdx === -1) {
          continue;
        }

        const labelText = [
          sub.label,
          sub.fileName,
          sub.subtitleFileName,
          sub.releaseName,
          sub.movieReleaseName,
          sub.releaseFormat,
        ]
          .filter(Boolean)
          .join(" ");
        const isHi = /\b(hi|sdh|hearing[\s._-]?impaired)\b/i.test(labelText);
        const isAutoTranslated = /\b(machine|auto[\s._-]?translat|ai[\s._-]?translat)\b/i.test(
          labelText
        );
        const isCam = CAM_SUB_FILENAME_RE.test(labelText);
        const isHd = !isCam && HD_SUB_FILENAME_RE.test(labelText);

        const sourceKey = detectSubSourceKey(url, sub.source);
        const hasPrecomputedScore = typeof sub._score === "number";
        const computedScore = hasPrecomputedScore
          ? sub._score
          : 500 + (isHd ? 150 : 0) - (isAutoTranslated ? 300 : 0) - (isCam ? 350 : 0) - (isHi ? 100 : 0);

        const existing = seenByKey.get(dedupeKey);
        const releaseProfile = extractReleaseProfile(labelText);
        if (existing) {
          // Keep the highest-confidence score & richest release profile when duplicates arrive
          if (computedScore > existing._score) {
            existing._score = computedScore;
          }
          if (!existing.releaseProfile.source && releaseProfile.source) {
            existing.releaseProfile.source = releaseProfile.source;
          }
          if (releaseProfile.groups.length > 0) {
            existing.releaseProfile.groups = [
              ...new Set([...existing.releaseProfile.groups, ...releaseProfile.groups]),
            ];
          }
          continue;
        }

        order += 1;
        const entry = {
          url,
          isoLang,
          sourceKey,
          releaseProfile,
          _priority: priorityIdx === -1 ? 999 : priorityIdx,
          _score: computedScore,
          _order: order,
        };
        seenByKey.set(dedupeKey, entry);
        collected.push(entry);
      }

      collected.sort((a, b) => {
        if (a._priority !== b._priority) return a._priority - b._priority;
        if (a._score !== b._score) return b._score - a._score;
        return a._order - b._order;
      });

      return collected;
    }, { shouldCache: (list) => Array.isArray(list) && list.length > 0 });

    // Apply optional release-matched re-ranking (e.g. matching WEB-DL / BluRay / YTS / FLUX)
    // without mutating cached rawPool entries!
    const effectiveReleaseHint = releaseHint || extractFilenameFromExtra(rawExtra);
    const targetReleaseProfile = effectiveReleaseHint
      ? extractReleaseProfile(effectiveReleaseHint)
      : null;
    const rankedPool =
      targetReleaseProfile && (targetReleaseProfile.source || targetReleaseProfile.groups.length > 0)
        ? rawPool
            .map((item) => ({
              ...item,
              _effectiveScore:
                item._score + computeReleaseMatchBonus(item.releaseProfile, targetReleaseProfile),
            }))
            .sort((a, b) => {
              if (a._priority !== b._priority) return a._priority - b._priority;
              if (a._effectiveScore !== b._effectiveScore) {
                return b._effectiveScore - a._effectiveScore;
              }
              return a._order - b._order;
            })
        : rawPool;

    // Build per-language diversified lists first
    const byLang = new Map();
    for (const item of rankedPool) {
      if (!byLang.has(item.isoLang)) byLang.set(item.isoLang, []);
      byLang.get(item.isoLang).push(item);
    }

    const diversifiedByLang = new Map();
    for (const [isoLang, items] of byLang.entries()) {
      const buckets = new Map();
      for (const item of items) {
        if (!buckets.has(item.sourceKey)) buckets.set(item.sourceKey, []);
        buckets.get(item.sourceKey).push(item);
      }
      const queues = [...buckets.values()];
      const list = [];

      while (list.length < perLangCap && queues.some((q) => q.length > 0)) {
        for (const queue of queues) {
          if (list.length >= perLangCap) break;
          const next = queue.shift();
          if (!next) continue;
          list.push({
            url: next.url,
            _isoLang: isoLang,
            _sourceKey: next.sourceKey,
            _sourceLabel: SOURCE_LABELS[next.sourceKey] || "Web",
          });
        }
      }
      diversifiedByLang.set(isoLang, list);
    }

    // Build bilingual tracks if enabled and 2 matching language tracks exist
    const bilingualEntries = this.buildBilingualEntries({
      diversifiedByLang,
      configuredLangs,
      prefs: activePrefs,
      addonPublicBase,
    });

    const claimedIsoSet = new Set(
      bilingualEntries.filter((b) => /^[a-z]{3}$/.test(b.lang)).map((b) => b.lang)
    );

    // Assemble final monolingual list (only user's configured languages)
    const encodedToken = encodeURIComponent(this.config.secretToken);
    const useSubProxy = Boolean(this.config.proxySubtitles && addonPublicBase);
    const monoSubs = [];
    for (const isoLang of configuredLangs) {
      const list = diversifiedByLang.get(isoLang) || [];
      const claimIso = claimedIsoSet.has(isoLang);

      list.forEach((item, idx) => {
        const orderNum = idx + 1;
        let finalUrl = item.url;
        if (useSubProxy) {
          // Attach up to 2 sibling URLs of the same language as automatic fallbacks
          const fallbackUrls = list
            .filter((_, j) => j !== idx)
            .slice(0, 2)
            .map((other) => other.url);
          const subKey = this.registerSingleSub({ url: item.url, fallbackUrls });
          finalUrl = `${addonPublicBase}/${encodedToken}/sub/${subKey}.srt`;
        }
        monoSubs.push({
          id: `${isoLang}-${orderNum}-${item._sourceKey}`,
          url: finalUrl,
          lang: formatSubtitleDisplayLang(
            isoLang,
            orderNum,
            item._sourceKey,
            subLabelMode,
            claimIso
          ),
          _isoLang: isoLang,
          _sourceLabel: item._sourceLabel,
        });
      });
    }

    // Place bilingual tracks at the top only when bilingual auto-select is active
    const isBilingualAuto = isBilingualAutoSetting(biAuto);
    const combined = isBilingualAuto
      ? [...bilingualEntries, ...monoSubs]
      : [...monoSubs, ...bilingualEntries];

    const maxTotal = Math.max(
      this.config.maxSubtitlesResponse,
      perLangCap * configuredLangs.length + bilingualEntries.length
    );
    return combined.slice(0, maxTotal);
  }

  toPublicSubtitles(subs) {
    return (Array.isArray(subs) ? subs : []).map(({ id, url, lang }) => ({ id, url, lang }));
  }

  pickEmbeddedSubtitles(allSubtitles, prefs = null) {
    const activePrefs = prefs || getDefaultPreferences(this.config);
    if (!activePrefs.embedSubtitles || !Array.isArray(allSubtitles) || !allSubtitles.length) {
      return [];
    }
    const maxTotal = this.config.maxEmbeddedSubtitles;
    if (maxTotal <= 0) return [];

    const preferred = activePrefs.subLangs?.length
      ? activePrefs.subLangs.map(normalizeLang)
      : this.config.preferredSubLangs;

    const chosen = [];
    const chosenKeys = new Set();

    const addIfNew = (sub) => {
      const key = extractSubDedupeKey(sub.url);
      if (chosenKeys.has(key) || chosen.length >= maxTotal) return false;
      chosen.push(sub);
      chosenKeys.add(key);
      return true;
    };

    // 1. Always guarantee the #1 ISO track for every preferred language (so App auto-select works!)
    //    and include the #1 bilingual track first if bilingual auto-select is enabled.
    if (isBilingualAutoSetting(activePrefs.bilingualAuto)) {
      for (const sub of allSubtitles) {
        if (sub._isBilingual) {
          addIfNew(sub);
          break;
        }
      }
    }

    const perLangQuota = Math.max(2, Math.floor((maxTotal - 1) / Math.max(1, preferred.length)));
    for (const lang of preferred) {
      let count = 0;
      for (const sub of allSubtitles) {
        if (!sub._isBilingual && sub._isoLang === lang) {
          if (addIfNew(sub)) count += 1;
          if (count >= perLangQuota || chosen.length >= maxTotal) break;
        }
      }
    }

    // 2. Include bilingual tracks so they're immediately pickable inside stream.subtitles too
    for (const sub of allSubtitles) {
      if (sub._isBilingual) addIfNew(sub);
    }

    // 3. Top up any remaining slots
    for (const sub of allSubtitles) {
      addIfNew(sub);
    }

    return this.toPublicSubtitles(chosen);
  }

  async fetchTorrentStreams(type, rawId, prefs = null) {
    const activePrefs = prefs || getDefaultPreferences(this.config);
    const activeUrls = resolveActiveTorrentAddons(activePrefs, this.config);
    if (!activeUrls.length) return [];

    const encodedType = encodeURIComponent(type);
    const encodedId = encodeURIComponent(rawId).replace(/%3A/gi, ":");

    const taskFns = [];
    for (const baseUrl of activeUrls) {
      const breakerKey = `stream:${baseUrl}`;
      if (!this.breaker.canRequest(breakerKey)) continue;

      taskFns.push(async (signal) => {
        const url = `${baseUrl}/stream/${encodedType}/${encodedId}.json`;
        try {
          const data = await this.fetchJson(url, {
            timeoutMs: this.config.upstreamTimeoutMs,
            signal,
          });
          this.breaker.recordSuccess(breakerKey);
          const streams = Array.isArray(data?.streams) ? data.streams : [];
          return { baseUrl, streams };
        } catch (err) {
          if (!signal?.aborted) {
            this.breaker.recordFailure(breakerKey, err.message);
            this.logger.warn?.(`[streams] upstream failed (${baseUrl}): ${err.message}`);
          }
          return { baseUrl, streams: [] };
        }
      });
    }

    if (taskFns.length === 0 && activeUrls.length > 0) {
      const fallbackUrl = activeUrls[0];
      taskFns.push(async (signal) => {
        try {
          const data = await this.fetchJson(
            `${fallbackUrl}/stream/${encodedType}/${encodedId}.json`,
            { timeoutMs: this.config.upstreamTimeoutMs, signal }
          );
          this.breaker.recordSuccess(`stream:${fallbackUrl}`);
          return {
            baseUrl: fallbackUrl,
            streams: Array.isArray(data?.streams) ? data.streams : [],
          };
        } catch {
          return { baseUrl: fallbackUrl, streams: [] };
        }
      });
    }

    const settled = await settleWithSoftDeadline(taskFns, {
      graceMs: this.config.streamGraceMs,
      overallTimeoutMs: this.config.upstreamTimeoutMs,
      hasData: (res) => Array.isArray(res?.streams) && res.streams.length > 0,
    });

    const dedupMap = new Map();
    const passThroughHttp = [];

    for (const { streams } of settled) {
      for (const stream of streams) {
        if (!stream || typeof stream !== "object") continue;

        if (
          this.config.streamBackend !== "debrid" &&
          typeof stream.infoHash === "string" &&
          INFO_HASH_RE.test(stream.infoHash.trim())
        ) {
          const infoHash = stream.infoHash.trim().toLowerCase();
          const hasExplicitIdx = Number.isInteger(stream.fileIdx) && stream.fileIdx >= 0;
          const fileIdx = hasExplicitIdx ? stream.fileIdx : null;
          const key =
            type === "movie"
              ? `${infoHash}:${fileIdx ?? 0}`
              : `${infoHash}:${fileIdx === null ? "auto" : fileIdx}`;

          const rawTitle = stream.title || stream.description || "";
          const filenameHint = extractFilenameHint(stream);
          const videoSize = Number(stream?.behaviorHints?.videoSize) || null;
          const meta = analyzeStreamMetadata({
            rawName: stream.name || "",
            rawTitle,
            filename: filenameHint,
            videoSize,
          });

          const existing = dedupMap.get(key);
          if (existing) {
            const merged = new Set([
              ...(existing.sources || []),
              ...(Array.isArray(stream.sources) ? stream.sources : []),
            ]);
            existing.sources = [...merged];
            if (existing.fileIdx === null && fileIdx !== null) existing.fileIdx = fileIdx;
            if (!existing.filenameHint && filenameHint) existing.filenameHint = filenameHint;
            if (existing.meta.seeders === null && meta.seeders !== null) {
              existing.meta.seeders = meta.seeders;
            } else if (
              existing.meta.seeders !== null &&
              meta.seeders !== null &&
              meta.seeders > existing.meta.seeders
            ) {
              existing.meta.seeders = meta.seeders;
            }
            if (!existing.meta.sizeBytes && meta.sizeBytes) {
              existing.meta.sizeBytes = meta.sizeBytes;
              existing.meta.sizeGb = meta.sizeGb;
              existing.meta.sizeLabel = meta.sizeLabel;
            }
            if (!existing.behaviorHints.videoHash && stream?.behaviorHints?.videoHash) {
              existing.behaviorHints.videoHash = stream.behaviorHints.videoHash;
            }
          } else {
            dedupMap.set(key, {
              kind: "torrent",
              infoHash,
              fileIdx,
              name: stream.name || this.config.addonName,
              title: rawTitle,
              sources: Array.isArray(stream.sources) ? stream.sources : [],
              behaviorHints:
                stream.behaviorHints && typeof stream.behaviorHints === "object"
                  ? { ...stream.behaviorHints }
                  : {},
              filenameHint,
              inlineSubtitles: Array.isArray(stream.subtitles) ? stream.subtitles : [],
              meta,
            });
          }
        } else if (typeof stream.url === "string" && /^https?:\/\//i.test(stream.url)) {
          const rawTitle = stream.title || stream.description || "";
          const filenameHint = extractFilenameHint(stream);
          const videoSize = Number(stream?.behaviorHints?.videoSize) || null;
          const meta = analyzeStreamMetadata({
            rawName: stream.name || "",
            rawTitle,
            filename: filenameHint,
            videoSize,
          });
          passThroughHttp.push({
            kind: "http",
            stream,
            name: stream.name || this.config.addonName,
            title: rawTitle,
            filenameHint,
            meta,
          });
        }
      }
    }

    return [...dedupMap.values(), ...passThroughHttp];
  }

  transformStreams({
    entries,
    type,
    rawId,
    addonPublicBase,
    stremioClient,
    embeddedSubtitles = [],
    hasVietsub = false,
    prefs = null,
  }) {
    const activePrefs = prefs || getDefaultPreferences(this.config);
    const encodedToken = encodeURIComponent(this.config.secretToken);
    const encodedType = encodeURIComponent(type);
    const encodedId = encodeURIComponent(rawId).replace(/%3A/gi, ":");

    const sortedEntries = filterAndSortStreamItems(entries, activePrefs).slice(
      0,
      activePrefs.maxStreams || this.config.maxStreams
    );

    const output = [];

    for (const entry of sortedEntries) {
      if (entry.kind === "http") {
        const s = { ...entry.stream };
        if (embeddedSubtitles.length > 0) {
          s.subtitles = mergeInlineAndExternalSubs(s.subtitles, embeddedSubtitles);
        }
        output.push(s);
        continue;
      }

      const { infoHash, fileIdx, sources, filenameHint, behaviorHints, meta } = entry;
      const safeFilename = sanitizeStreamFilename(filenameHint);
      const normalizedSources = normalizePeerSources(
        infoHash,
        sources,
        this.config.maxTrackersPerStream,
        this.config.defaultTrackers
      );

      stremioClient.rememberSources(infoHash, normalizedSources);

      let playUrl = "";

      // TorrServer sorts `file_stats` alphabetically by path rather than preserving
      // raw `.torrent` `info.files[]` order, so never trust upstream `fileIdx` blindly —
      // always resolve via `/play/.../auto/...` (+ `fn` hint) on click (cached single-flight).
      const mustResolveIndex =
        stremioClient.backend === "torrserver" || fileIdx === null;

      if (this.config.streamMode === "direct") {
        const publicBase = stremioClient.getPublicBaseUrl();
        if (!mustResolveIndex) {
          playUrl = stremioClient.buildEngineStreamUrl(
            publicBase,
            infoHash,
            fileIdx,
            normalizedSources,
            safeFilename
          );
        } else if (type === "movie" && stremioClient.backend === "stremio") {
          playUrl = stremioClient.buildEngineStreamUrl(
            publicBase,
            infoHash,
            -1,
            normalizedSources,
            safeFilename
          );
        } else {
          const u = new URL(
            `${addonPublicBase}/${encodedToken}/play/${encodedType}/${encodedId}/${infoHash}/auto/${encodeURIComponent(safeFilename)}`
          );
          if (filenameHint) u.searchParams.set("fn", filenameHint);
          playUrl = u.toString();
        }
      } else {
        const idxSegment = mustResolveIndex ? "auto" : String(fileIdx);
        const u = new URL(
          `${addonPublicBase}/${encodedToken}/play/${encodedType}/${encodedId}/${infoHash}/${idxSegment}/${encodeURIComponent(safeFilename)}`
        );
        if (filenameHint && mustResolveIndex) u.searchParams.set("fn", filenameHint);
        playUrl = u.toString();
      }

      const cleanHints = { ...behaviorHints };
      delete cleanHints.notWebReady;
      if (!cleanHints.filename && safeFilename) {
        cleanHints.filename = safeFilename;
      }

      const formatted = formatStreamDisplay({
        rawName: entry.name,
        rawTitle: entry.title,
        filename: filenameHint || safeFilename,
        meta,
        type,
        rawId,
        prefix: activePrefs.streamNamePrefix,
        compact: activePrefs.compactFormat,
        hasVietsub,
      });

      const streamObj = {
        name: formatted.name,
        title: formatted.title,
        url: playUrl,
        behaviorHints: cleanHints,
      };

      const mergedSubs = mergeInlineAndExternalSubs(entry.inlineSubtitles, embeddedSubtitles);
      if (mergedSubs.length > 0) {
        streamObj.subtitles = mergedSubs;
      }

      output.push(streamObj);
    }

    return output;
  }
}

function mergeInlineAndExternalSubs(inlineSubs = [], externalSubs = []) {
  const seen = new Set();
  const merged = [];
  for (const sub of [...(Array.isArray(inlineSubs) ? inlineSubs : []), ...externalSubs]) {
    if (!sub || !isCleanSubtitleUrl(sub.url)) continue;
    const url = normalizeSubtitleUrl(sub.url);
    const key = extractSubDedupeKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      id: String(sub.id || `sub-${merged.length + 1}`),
      url,
      lang: String(sub.lang || "und"),
    });
  }
  return merged;
}
