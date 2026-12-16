/**
 * Multi-provider stream metadata parser, filter, sorter, and clean 2-line display formatter.
 *
 * Parses metadata consistently across Torrentio, StremThru Torz, TorrentsDB, Peerflix,
 * and generic Stremio torrent addons.
 */

import { parseContentId } from "./utils.js";

const FLAG_REGEX = /[\u{1F1E6}-\u{1F1FF}]{2}/gu;

const FLAG_TO_CODE = {
  "🇬🇧": "EN",
  "🇺🇸": "EN",
  "🇨🇦": "EN",
  "🇦🇺": "EN",
  "🇻🇳": "VI",
  "🇷🇺": "RU",
  "🇺🇦": "UA",
  "🇯🇵": "JP",
  "🇰🇷": "KR",
  "🇨🇳": "ZH",
  "🇹🇼": "ZH",
  "🇭🇰": "ZH",
  "🇫🇷": "FR",
  "🇩🇪": "DE",
  "🇪🇸": "ES",
  "🇲🇽": "ES",
  "🇦🇷": "ES",
  "🇨🇴": "ES",
  "🇮🇹": "IT",
  "🇵🇹": "PT",
  "🇧🇷": "PT",
  "🇵🇱": "PL",
  "🇹🇷": "TR",
  "🇮🇳": "HI",
  "🇹🇭": "TH",
  "🇮🇩": "ID",
  "🇳🇱": "NL",
  "🇸🇪": "SV",
  "🇩🇰": "DA",
  "🇳🇴": "NO",
  "🇫🇮": "FI",
  "🇨🇿": "CS",
  "🇭🇺": "HU",
  "🇷🇴": "RO",
  "🇬🇷": "EL",
  "🇮🇱": "HE",
  "🇦🇪": "AR",
  "🇸🇦": "AR",
  "🇲🇾": "MS",
  "🇵🇭": "TL",
};

const VIETNAMESE_DUB_HINT_RE =
  /(?:thuy[eêếệ]t[\s._-]*minh|l[oôồộ]ng[\s._-]*ti[eêếệ]ng|\buslt\b|\btm[\s._-]*lt\b)/i;
const MULTI_AUDIO_HINT_RE = /\b(?:dual[\s._-]*audio|multi[\s._-]*audio|multi)\b/i;

const RES_RANK = {
  "4k": 5,
  "1080p": 4,
  "720p": 3,
  "480p": 2,
  other: 1,
  cam: 0,
};

const RES_DISPLAY = {
  "4k": "4K",
  "1080p": "1080p",
  "720p": "720p",
  "480p": "480p",
  cam: "CAM",
  other: "HD",
};

function detectResolutionKey(text) {
  if (/\b(hdcam|camrip|cam|hdts|telesync|\bts\b|telecine|\btc\b)\b/i.test(text)) {
    return "cam";
  }
  if (/\b(2160p|4k|uhd)\b/i.test(text)) return "4k";
  if (/\b1080p\b/i.test(text)) return "1080p";
  if (/\b720p\b/i.test(text)) return "720p";
  if (/\b(480p|576p|dvdrip|sdtv)\b/i.test(text)) return "480p";
  return "other";
}

function detectHdrTags(text) {
  const tags = [];
  if (/\b(dv|dovi|dolby[\s._-]?vision)\b/i.test(text)) tags.push("DV");
  if (/\bhdr10\+/i.test(text)) tags.push("HDR10+");
  else if (/\b(hdr10|hdr)\b/i.test(text)) tags.push("HDR");
  return tags;
}

function detectSource(text) {
  if (/\bremux\b/i.test(text)) return { label: "Remux", rank: 5 };
  if (/\b(uhd[\s._-]?)?(blu-?ray|bdrip|brrip|bdremux)\b/i.test(text)) {
    return { label: "BluRay", rank: 4 };
  }
  if (/\bweb-?dl\b/i.test(text)) return { label: "WEB-DL", rank: 3 };
  if (/\bweb-?rip\b/i.test(text)) return { label: "WEBRip", rank: 2 };
  if (/\b(hdtv|hdrip)\b/i.test(text)) return { label: "HDTV", rank: 1 };
  return { label: "", rank: 0 };
}

function detectVideoCodec(text) {
  if (/\bav1\b/i.test(text)) return "AV1";
  if (/\b(hevc|[hx]\.?265)\b/i.test(text)) return "HEVC";
  if (/\b(avc|[hx]\.?264)\b/i.test(text)) return "H.264";
  return "";
}

function detectAudio(text) {
  if (/\batmos\b/i.test(text)) return "Atmos";
  if (/\btruehd\b/i.test(text)) return "TrueHD";
  if (/\bdts[\s:._-]*x\b/i.test(text)) return "DTS:X";
  if (/\bdts[\s._-]?(?:hd(?:[\s._-]?ma)?|lossless)\b/i.test(text)) return "DTS-HD";
  if (/\bdts\b/i.test(text)) return "DTS";
  if (/\b(ddp|dd\+|e-?ac-?3)\b/i.test(text)) return "DD+";
  if (/\b(dd5\.1|dd\s*\|\s*5\.1|ac-?3)\b/i.test(text)) return "DD 5.1";
  if (/\bflac\b/i.test(text)) return "FLAC";
  if (/\bopus\b/i.test(text)) return "Opus";
  if (/\baac\b/i.test(text)) return "AAC";
  return "";
}

function parseSizeToBytes(sizeStr) {
  const m = /([0-9]+(?:\.[0-9]+)?)\s*(TB|GB|MB)/i.exec(sizeStr || "");
  if (!m) return null;
  const val = Number.parseFloat(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2].toUpperCase();
  if (unit === "TB") return Math.round(val * 1024 * 1024 * 1024 * 1024);
  if (unit === "GB") return Math.round(val * 1024 * 1024 * 1024);
  if (unit === "MB") return Math.round(val * 1024 * 1024);
  return null;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb >= 10 ? gb.toFixed(1) : gb.toFixed(2)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${Math.round(mb)} MB`;
}

/**
 * Extracts structured metadata from any supported torrent stream entry.
 */
export function analyzeStreamMetadata({
  rawName = "",
  rawTitle = "",
  filename = "",
  videoSize = null,
}) {
  const combined = `${rawName}\n${rawTitle}\n${filename}`;
  const resKey = detectResolutionKey(combined);
  const hdrTags = detectHdrTags(combined);
  const source = detectSource(combined);
  const videoCodec = detectVideoCodec(combined);
  const audio = detectAudio(combined);

  // Extract size: prefer exact `behaviorHints.videoSize` (StremThru Torz), else icon 💾 / 📦
  const sizeIconMatch = /[💾📦]\s*([0-9]+(?:\.[0-9]+)?\s*(?:TB|GB|MB))/i.exec(rawTitle);
  const parsedBytes =
    Number.isFinite(videoSize) && videoSize > 0
      ? videoSize
      : parseSizeToBytes(sizeIconMatch?.[1] || "");
  const sizeLabel = sizeIconMatch
    ? sizeIconMatch[1].trim()
    : formatBytes(parsedBytes);

  const seedMatch = /👤\s*([0-9]+)/.exec(rawTitle);
  const seeders = seedMatch ? Number.parseInt(seedMatch[1], 10) : null;

  // Tracker / indexer name: ⚙️ (Torrentio/TorrentsDB) or 🔍 (StremThru Torz) or 🌐 (Peerflix)
  const providerMatch = /(?:⚙️|⚙|🔍|🌐)\s*([^\n\r]+)/u.exec(rawTitle);
  const provider = providerMatch
    ? providerMatch[1].replace(/\uFE0F/g, "").trim().slice(0, 22)
    : "";

  // Audio languages: convert flag emojis to clean text codes (EN, VI, RU...) instead of flags
  const audioLineMatch = /🎙️([^\n\r]+)/u.exec(rawTitle);
  const flagSourceText = audioLineMatch ? audioLineMatch[1] : rawTitle.replace(/💬[^\n\r]*/gu, "");
  const audioLangs = [];
  for (const flag of flagSourceText.match(FLAG_REGEX) || []) {
    const code = FLAG_TO_CODE[flag];
    if (code && !audioLangs.includes(code)) audioLangs.push(code);
  }

  // Detect explicit Vietnamese dubbing markers (never confuse with Vietsub!)
  const hasVietnameseDub = VIETNAMESE_DUB_HINT_RE.test(combined);
  if (hasVietnameseDub && !audioLangs.includes("VI")) {
    audioLangs.push("VI");
  }
  const isMultiAudio = audioLangs.length >= 2 || MULTI_AUDIO_HINT_RE.test(combined);

  return {
    resKey,
    resLabel: RES_DISPLAY[resKey] || "HD",
    resRank: RES_RANK[resKey] ?? 1,
    hdrTags,
    hdrRank: hdrTags.includes("DV") ? 3 : hdrTags.includes("HDR10+") ? 2 : hdrTags.length ? 1 : 0,
    sourceLabel: source.label,
    sourceRank: source.rank,
    videoCodec,
    isAv1: videoCodec === "AV1",
    isCam: resKey === "cam",
    audio,
    sizeBytes: parsedBytes,
    sizeGb: parsedBytes ? parsedBytes / (1024 * 1024 * 1024) : null,
    sizeLabel,
    seeders,
    provider,
    audioLangs: audioLangs.slice(0, 8),
    hasVietnameseDub,
    isMultiAudio,
  };
}

/**
 * Applies user resolution, size, AV1, and seeder filters with optional safety fallback,
 * then sorts according to the chosen strategy (`balanced`, `quality`, `speed`, `size`).
 */
export function filterAndSortStreamItems(items, prefs) {
  if (!Array.isArray(items) || items.length === 0) return [];

  const allowedRes = new Set(prefs?.resolutions || ["4k", "1080p", "720p", "480p"]);
  const maxSizeGb = Number(prefs?.maxSizeGb || 0);
  const excludeAv1 = Boolean(prefs?.excludeAv1);
  const minSeeders = Number(prefs?.minSeeders || 0);
  const sortBy = prefs?.sortBy || "balanced";
  const fallbackOnEmpty = prefs?.fallbackOnEmpty !== false;

  const passesFilter = (item) => {
    const m = item.meta;
    if (!m) return true; // Pass-through HTTP streams

    // Resolution filter (`other` only passes when lower tiers like 720p/480p are allowed)
    if (m.resKey === "other") {
      if (!allowedRes.has("720p") && !allowedRes.has("480p")) {
        return false;
      }
    } else if (!allowedRes.has(m.resKey)) {
      return false;
    }

    if (excludeAv1 && m.isAv1) return false;
    if (maxSizeGb > 0 && m.sizeGb !== null && m.sizeGb > maxSizeGb) return false;
    if (minSeeders > 0 && m.seeders !== null && m.seeders < minSeeders) return false;

    return true;
  };

  let filtered = items.filter(passesFilter);

  // Safety net: if strict filters wiped out every result (e.g. an older movie only has 720p),
  // gracefully return the best available streams instead of appearing broken.
  if (filtered.length === 0 && fallbackOnEmpty) {
    filtered = items.slice();
  }

  const scoreBalanced = (m) => {
    const seeds = m.seeders ?? 10; // Unknown seeder count treated neutrally
    const deadPenalty = m.seeders === 0 ? -1000 : 0;
    const seedScore = Math.log10(seeds + 1) * 22;
    const resScore = m.resRank * 18;
    const hdrScore = m.hdrRank * 3 + m.sourceRank * 2;
    return deadPenalty + resScore + seedScore + hdrScore;
  };

  filtered.sort((a, b) => {
    const ma = a.meta;
    const mb = b.meta;
    if (!ma && !mb) return 0;
    if (!ma) return -1;
    if (!mb) return 1;

    // Always push confirmed 0-seeder torrents to the bottom
    const aDead = ma.seeders === 0 ? 1 : 0;
    const bDead = mb.seeders === 0 ? 1 : 0;
    if (aDead !== bDead) return aDead - bDead;

    if (sortBy === "speed") {
      const sa = ma.seeders ?? -1;
      const sb = mb.seeders ?? -1;
      if (sa !== sb) return sb - sa;
      if (ma.resRank !== mb.resRank) return mb.resRank - ma.resRank;
      return (ma.sizeGb ?? 999) - (mb.sizeGb ?? 999);
    }

    if (sortBy === "quality") {
      if (ma.resRank !== mb.resRank) return mb.resRank - ma.resRank;
      if (ma.hdrRank !== mb.hdrRank) return mb.hdrRank - ma.hdrRank;
      if (ma.sourceRank !== mb.sourceRank) return mb.sourceRank - ma.sourceRank;
      const sa = ma.seeders ?? 0;
      const sb = mb.seeders ?? 0;
      if (sa !== sb) return sb - sa;
      return (mb.sizeGb ?? 0) - (ma.sizeGb ?? 0);
    }

    if (sortBy === "size") {
      // Mobile 4G/5G friendly: healthy seeders (>= 5) first, then smallest watchable file
      const aHealthy = (ma.seeders ?? 5) >= 5 ? 0 : 1;
      const bHealthy = (mb.seeders ?? 5) >= 5 ? 0 : 1;
      if (aHealthy !== bHealthy) return aHealthy - bHealthy;
      const ga = ma.sizeGb ?? 999;
      const gb = mb.sizeGb ?? 999;
      if (Math.abs(ga - gb) > 0.1) return ga - gb;
      return (mb.seeders ?? 0) - (ma.seeders ?? 0);
    }

    // Default: "balanced"
    return scoreBalanced(mb) - scoreBalanced(ma);
  });

  return filtered;
}

/**
 * Formats `{ name, title }` into a crisp mobile-friendly 2-line display.
 */
export function formatStreamDisplay({
  rawName = "",
  rawTitle = "",
  filename = "",
  meta = null,
  type = "movie",
  rawId = "",
  prefix = "[CB]",
  compact = true,
  hasVietsub = false,
}) {
  const m = meta || analyzeStreamMetadata({ rawName, rawTitle, filename });

  if (!compact) {
    const displayName = prefix ? `${prefix} ${rawName}`.trim() : rawName;
    return {
      name: displayName || prefix || "CineBridge Stream",
      title: rawTitle || filename || "Direct Stream",
    };
  }

  // Left badge (`name`): max 2 ultra-short lines
  const topLine = [prefix, m.resLabel].filter(Boolean).join(" ").trim();
  const subBadge = m.hdrTags.length > 0 ? m.hdrTags.join(" · ") : m.sourceLabel;
  const formattedName = subBadge ? `${topLine}\n${subBadge}` : topLine;

  // Line 1 of `title`: Episode tag (for series) + Source · Codec · Audio
  const line1Parts = [];
  const parsedId = parseContentId(type, rawId);
  if (parsedId.season !== null && parsedId.episode !== null) {
    const s = String(parsedId.season).padStart(2, "0");
    const e = String(parsedId.episode).padStart(2, "0");
    line1Parts.push(`S${s}E${e}`);
  }
  if (m.sourceLabel && m.sourceLabel !== subBadge) line1Parts.push(m.sourceLabel);
  if (m.videoCodec) line1Parts.push(m.videoCodec);
  if (m.audio) line1Parts.push(m.audio);

  const line1Icon = parsedId.season !== null ? "📺" : "🎬";
  const line1 =
    line1Parts.length > 0
      ? `${line1Icon} ${line1Parts.join(" · ")}`
      : `${line1Icon} ${m.sourceLabel || m.resLabel || "Direct Stream"}`;

  // Line 2 of `title`: Size · Seeders · Audio Langs (text) · VI Sub · Tracker
  const line2Parts = [];
  if (m.sizeLabel) line2Parts.push(`💾 ${m.sizeLabel}`);
  if (m.seeders !== null) line2Parts.push(`👤 ${m.seeders}`);
  if (m.audioLangs?.length > 0) line2Parts.push(m.audioLangs.slice(0, 4).join("/"));
  if (hasVietsub) line2Parts.push("VI Sub");
  if (m.provider) line2Parts.push(m.provider);

  const formattedTitle =
    line2Parts.length > 0 ? `${line1}\n${line2Parts.join(" · ")}` : line1;

  return {
    name: formattedName,
    title: formattedTitle,
  };
}
