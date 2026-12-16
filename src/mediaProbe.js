/**
 * Zero-dependency binary container prober for CineBridge.
 *
 * Extracts real container tracks (Video, Audio, Subtitle count, exact 0-based
 * stream indices, codecs, channel counts/layouts, sample rates, bit depths,
 * languages, track names, default/forced/commentary flags, and exact runtime)
 * directly from remote HTTP/Torrent streams using minimal HTTP Range requests
 * (typically a single 256 KB read, with at most 1 targeted seek when MKV
 * `Tracks` or MP4 `moov` lives at the tail of the file).
 *
 * Supported containers:
 * - Matroska / WebM (`.mkv`, `.webm`, `.mka`) via EBML spec
 * - ISOBMFF / QuickTime (`.mp4`, `.m4v`, `.mov`) via box parser (`moov`, `dac3`, `dec3`, `dOps`, `esds`)
 */

import http from "node:http";
import https from "node:https";
import { normalizeLang } from "./utils.js";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// EBML / Matroska Element IDs
const EBML_HEADER_ID = 0x1a45dfa3;
const EBML_DOCTYPE_ID = 0x4282;
const MKV_SEGMENT_ID = 0x18538067;
const MKV_SEEKHEAD_ID = 0x114d9b74;
const MKV_SEEK_ID = 0x4dbb;
const MKV_SEEK_ELEMENT_ID = 0x53ab;
const MKV_SEEK_POSITION_ID = 0x53ac;
const MKV_INFO_ID = 0x1549a966;
const MKV_TIMESTAMPSCALE_ID = 0x2ad7b1;
const MKV_DURATION_ID = 0x4489;
const MKV_TRACKS_ID = 0x1654ae6b;
const MKV_TRACK_ENTRY_ID = 0xae;
const MKV_CLUSTER_ID = 0x1f43b675;
const MKV_ATTACHMENTS_ID = 0x1941a469;
const MKV_CHAPTERS_ID = 0x1043a770;
const MKV_TAGS_ID = 0x1254c367;
const MKV_VOID_ID = 0xec;

const MKV_SKIPPABLE_META_IDS = new Set([
  MKV_ATTACHMENTS_ID,
  MKV_CHAPTERS_ID,
  MKV_TAGS_ID,
  MKV_VOID_ID,
]);

const MKV_TRACK_NUMBER_ID = 0xd7;
const MKV_TRACK_TYPE_ID = 0x83;
const MKV_FLAG_ENABLED_ID = 0xb9;
const MKV_FLAG_DEFAULT_ID = 0x88;
const MKV_FLAG_FORCED_ID = 0x55aa;
const MKV_FLAG_HEARING_IMPAIRED_ID = 0x55ab;
const MKV_FLAG_VISUAL_IMPAIRED_ID = 0x55ad;
const MKV_FLAG_ORIGINAL_ID = 0x55ae;
const MKV_FLAG_COMMENTARY_ID = 0x55bc;
const MKV_NAME_ID = 0x536e;
const MKV_LANGUAGE_ID = 0x22b59c;
const MKV_LANGUAGE_BCP47_ID = 0x22b59d;
const MKV_CODEC_ID = 0x86;
const MKV_VIDEO_ID = 0xe0;
const MKV_PIXEL_WIDTH_ID = 0xb0;
const MKV_PIXEL_HEIGHT_ID = 0xba;
const MKV_COLOUR_ID = 0x55b0;
const MKV_TRANSFER_CHAR_ID = 0x55ba;
const MKV_BLOCK_ADD_MAPPING_ID = 0x41e4;
const MKV_BLOCK_ADD_ID_TYPE_ID = 0x41e7;
const MKV_AUDIO_ID = 0xe1;
const MKV_SAMPLING_FREQ_ID = 0xb5;
const MKV_OUTPUT_SAMPLING_FREQ_ID = 0x78b5;
const MKV_CHANNELS_ID = 0x9f;
const MKV_BIT_DEPTH_ID = 0x6264;

const AC3_ACMOD_CHANNELS = [2, 1, 2, 3, 3, 4, 4, 5];
const AAC_FREQ_TABLE = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];
const AAC_CHANNELS_TABLE = [0, 1, 2, 3, 4, 5, 6, 8];

const GENERIC_HANDLER_NAMES = new Set([
  "soundhandler",
  "videohandler",
  "subtitlehandler",
  "core media audio",
  "core media video",
  "core media data handler",
  "gpac iso audio handler",
  "gpac iso video handler",
  "bento4 sound handler",
  "bento4 video handler",
  "isomedia file produced by google, 5-11-2011",
  "mainconcept mp4 sound media handler",
  "mainconcept mp4 video media handler",
  "apple sound media handler",
  "apple video media handler",
  "l-smash audio handler",
  "l-smash video handler",
]);

const VIETNAMESE_DUB_NAME_RE =
  /(?:thuy[eêếệ]t[\s._-]*minh|l[oôồộ]ng[\s._-]*ti[eêếệ]ng|ti[eêếệ]ng[\s._-]*vi[eêệ]t|\bvietnamese\b|\buslt\b)/i;

const TRACK_NAME_LANG_PATTERNS = [
  { re: VIETNAMESE_DUB_NAME_RE, lang: "vie" },
  { re: /\b(?:japanese|nihongo|tiếng nhật)\b/i, lang: "jpn" },
  { re: /\b(?:korean|hangul|tiếng hàn)\b/i, lang: "kor" },
  { re: /\b(?:chinese|mandarin|cantonese|putonghua|tiếng trung|quảng đông|phổ thông)\b/i, lang: "zho" },
  { re: /\b(?:french|français|francais|vff|vfq|truefrench)\b/i, lang: "fra" },
  { re: /\b(?:german|deutsch)\b/i, lang: "deu" },
  { re: /\b(?:spanish|español|espanol|castellano|latino)\b/i, lang: "spa" },
  { re: /\b(?:russian|русский)\b/i, lang: "rus" },
  { re: /\b(?:ukrainian|українська)\b/i, lang: "ukr" },
  { re: /\b(?:italian|italiano)\b/i, lang: "ita" },
  { re: /\b(?:portuguese|português|portugues|brasil|brazilian)\b/i, lang: "por" },
  { re: /\b(?:hindi)\b/i, lang: "hin" },
  { re: /\b(?:thai|ภาษาไทย|tiếng thái)\b/i, lang: "tha" },
  { re: /\b(?:indonesian|bahasa)\b/i, lang: "ind" },
  { re: /\b(?:polish|polski)\b/i, lang: "pol" },
  { re: /\b(?:turkish|türkçe|turkce)\b/i, lang: "tur" },
  { re: /\b(?:arabic|العربية)\b/i, lang: "ara" },
  { re: /\b(?:dutch|nederlands)\b/i, lang: "nld" },
  { re: /\b(?:swedish|svenska)\b/i, lang: "swe" },
  { re: /\b(?:english)\b/i, lang: "eng" },
];

export function channelLayoutFromCount(channels) {
  const n = Number(channels);
  if (!Number.isFinite(n) || n <= 0) return "stereo";
  if (n === 1) return "mono";
  if (n === 2) return "stereo";
  if (n === 3) return "2.1";
  if (n === 4) return "quad";
  if (n === 5) return "5.0";
  if (n === 6) return "5.1";
  if (n === 7) return "6.1";
  if (n >= 8) return "7.1";
  return `${n}ch`;
}

function inferLanguageFromTrackName(name) {
  if (!name || typeof name !== "string") return "";
  for (const { re, lang } of TRACK_NAME_LANG_PATTERNS) {
    if (re.test(name)) return lang;
  }
  return "";
}

function resolveTrackLanguage({ rawLang = "", bcp47 = "", explicit = false, name = "" }) {
  const candidate = bcp47 || rawLang || "";
  let normalized = candidate ? normalizeLang(candidate) : "und";

  // Vietnamese dubbing rippers often leave mkvmerge's default `eng` / `und` header while
  // naming the track "Thuyết Minh" or "Lồng Tiếng" — promote cleanly to `vie`.
  if (name && VIETNAMESE_DUB_NAME_RE.test(name)) {
    if (!explicit || normalized === "und" || normalized === "eng") {
      return "vie";
    }
  }

  // If language was omitted or explicitly `und`, infer from clear human track name
  if (!explicit || normalized === "und") {
    const inferred = inferLanguageFromTrackName(name);
    if (inferred) return inferred;
  }

  return normalized || "und";
}

function mapMkvAudioCodec(codecId, trackName = "") {
  const id = String(codecId || "").toUpperCase();
  const lowerName = String(trackName || "").toLowerCase();
  const isAtmos = /\batmos\b|\bjoc\b/.test(lowerName);

  if (id.startsWith("A_TRUEHD") || id.startsWith("A_MLP")) {
    return {
      codec: "truehd",
      profile: isAtmos ? "Dolby TrueHD + Dolby Atmos" : "",
      isAtmos,
    };
  }
  if (id.startsWith("A_EAC3")) {
    return {
      codec: "eac3",
      profile: isAtmos ? "Dolby Digital Plus + Dolby Atmos" : "",
      isAtmos,
    };
  }
  if (id.startsWith("A_AC3")) {
    return { codec: "ac3", profile: "", isAtmos: false };
  }
  if (id.startsWith("A_DTS/LOSSLESS")) {
    return {
      codec: "dts",
      profile: /\bdts[\s:._-]*x\b/.test(lowerName) ? "DTS:X" : "DTS-HD MA",
      isAtmos: false,
    };
  }
  if (id.startsWith("A_DTS")) {
    const profile = /\bdts[\s:._-]*x\b/.test(lowerName)
      ? "DTS:X"
      : /\bdts[\s._-]*hd/i.test(lowerName)
        ? "DTS-HD MA"
        : "";
    return { codec: "dts", profile, isAtmos: false };
  }
  if (id.startsWith("A_AAC")) {
    return { codec: "aac", profile: "", isAtmos: false };
  }
  if (id.startsWith("A_OPUS")) {
    return { codec: "opus", profile: "", isAtmos: false };
  }
  if (id.startsWith("A_VORBIS")) {
    return { codec: "vorbis", profile: "", isAtmos: false };
  }
  if (id.startsWith("A_FLAC")) {
    return { codec: "flac", profile: "", isAtmos: false };
  }
  if (id.startsWith("A_ALAC")) {
    return { codec: "alac", profile: "", isAtmos: false };
  }
  if (id.startsWith("A_MPEG/L3")) {
    return { codec: "mp3", profile: "", isAtmos: false };
  }
  if (id.startsWith("A_MPEG/L2")) {
    return { codec: "mp2", profile: "", isAtmos: false };
  }
  if (id.startsWith("A_PCM")) {
    return { codec: "pcm", profile: "", isAtmos: false };
  }
  return { codec: "aac", profile: "", isAtmos: false };
}

function mapMkvVideoCodec(codecId) {
  const id = String(codecId || "").toUpperCase();
  if (id.includes("HEVC") || id.includes("H265")) return "hevc";
  if (id.includes("AVC") || id.includes("H264")) return "h264";
  if (id.includes("AV1")) return "av1";
  if (id.includes("VP9")) return "vp9";
  if (id.includes("VP8")) return "vp8";
  if (id.includes("MPEG2")) return "mpeg2video";
  if (id.includes("MPEG4")) return "mpeg4";
  return "h264";
}

function mapMp4AudioCodec(fourcc, trackName = "", dec3Atmos = false) {
  const f = String(fourcc || "").toLowerCase();
  const lowerName = String(trackName || "").toLowerCase();
  const isAtmos = dec3Atmos || /\batmos\b|\bjoc\b/.test(lowerName);

  if (f === "ec-3") {
    return {
      codec: "eac3",
      profile: isAtmos ? "Dolby Digital Plus + Dolby Atmos" : "",
      isAtmos,
    };
  }
  if (f === "ac-3") return { codec: "ac3", profile: "", isAtmos: false };
  if (f === "mlpa") {
    return {
      codec: "truehd",
      profile: isAtmos ? "Dolby TrueHD + Dolby Atmos" : "",
      isAtmos,
    };
  }
  if (f === "dtsh" || f === "dtsl") {
    return { codec: "dts", profile: "DTS-HD MA", isAtmos: false };
  }
  if (f === "dtsc" || f === "dtse" || f === "dts+" || f === "dtsx") {
    return { codec: "dts", profile: f === "dtsx" ? "DTS:X" : "", isAtmos: false };
  }
  if (f === "opus") return { codec: "opus", profile: "", isAtmos: false };
  if (f === "flac") return { codec: "flac", profile: "", isAtmos: false };
  if (f === "alac") return { codec: "alac", profile: "", isAtmos: false };
  if (f === ".mp3" || f === "mp3 ") return { codec: "mp3", profile: "", isAtmos: false };
  if (f === "lpcm" || f === "sowt" || f === "twos" || f === "in24" || f === "in32") {
    return { codec: "pcm", profile: "", isAtmos: false };
  }
  return { codec: "aac", profile: "", isAtmos: false };
}

function mapMp4VideoCodec(fourcc) {
  const f = String(fourcc || "").toLowerCase();
  if (f === "hvc1" || f === "hev1" || f === "dvh1" || f === "dvhe") return "hevc";
  if (f === "avc1" || f === "avc3" || f === "dva1" || f === "dvav") return "h264";
  if (f === "av01" || f === "dav1") return "av1";
  if (f === "vp09") return "vp9";
  if (f === "vp08") return "vp8";
  if (f === "mp4v") return "mpeg4";
  return "h264";
}

function normalizeDefaultAudioFlags(audioTracks) {
  if (!Array.isArray(audioTracks) || audioTracks.length === 0) return;
  const defaultCandidates = audioTracks.filter((t) => t.isDefault);
  if (defaultCandidates.length === 1) return;
  if (defaultCandidates.length > 1) {
    // Prefer the first explicitly marked default track, else the first default candidate
    const explicit = defaultCandidates.find((t) => t._explicitDefault) || defaultCandidates[0];
    for (const t of audioTracks) {
      t.isDefault = t === explicit;
    }
    return;
  }
  // No track marked default -> fall back to first audio track
  audioTracks[0].isDefault = true;
}

// =============================================================================
// EBML / Matroska / WebM Parser
// =============================================================================

function readEbmlId(buf, offset, end) {
  if (offset >= end) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let len = 1;
  if (first & 0x80) len = 1;
  else if (first & 0x40) len = 2;
  else if (first & 0x20) len = 3;
  else if (first & 0x10) len = 4;
  else return null;
  if (offset + len > end) return null;

  let id = 0;
  for (let i = 0; i < len; i += 1) {
    id = id * 256 + buf[offset + i];
  }
  return { id, length: len };
}

function readEbmlSize(buf, offset, end) {
  if (offset >= end) return null;
  const first = buf[offset];
  if (first === 0) return null;

  let len = 0;
  for (let i = 0; i < 8; i += 1) {
    if (first & (0x80 >> i)) {
      len = i + 1;
      break;
    }
  }
  if (len === 0 || offset + len > end) return null;

  const mask = (0x80 >> (len - 1)) - 1;
  let val = BigInt(first & mask);
  let allOnes = BigInt(mask);
  for (let i = 1; i < len; i += 1) {
    val = (val << 8n) | BigInt(buf[offset + i]);
    allOnes = (allOnes << 8n) | 0xffn;
  }

  if (val === allOnes) {
    return { size: null, isUnknown: true, length: len };
  }
  const safeNum =
    val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : Number.MAX_SAFE_INTEGER;
  return { size: safeNum, isUnknown: false, length: len };
}

function readEbmlUint(buf, offset, size) {
  if (size <= 0 || offset + size > buf.length) return 0;
  let val = 0n;
  const cap = Math.min(size, 8);
  for (let i = 0; i < cap; i += 1) {
    val = (val << 8n) | BigInt(buf[offset + i]);
  }
  return val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : Number.MAX_SAFE_INTEGER;
}

function readEbmlFloat(buf, offset, size) {
  if (offset + size > buf.length) return 0;
  if (size === 4) return buf.readFloatBE(offset);
  if (size === 8) return buf.readDoubleBE(offset);
  return 0;
}

function readEbmlString(buf, offset, size, encoding = "utf8") {
  if (size <= 0 || offset + size > buf.length) return "";
  return buf
    .toString(encoding, offset, offset + size)
    .replace(/\0+$/g, "")
    .trim();
}

function parseMkvSeekHead(buf, start, end) {
  const seeks = new Map();
  let pos = start;
  while (pos < end) {
    const idInfo = readEbmlId(buf, pos, end);
    if (!idInfo) break;
    pos += idInfo.length;
    const szInfo = readEbmlSize(buf, pos, end);
    if (!szInfo || szInfo.isUnknown) break;
    pos += szInfo.length;
    const childEnd = Math.min(end, pos + szInfo.size);

    if (idInfo.id === MKV_SEEK_ID) {
      let sp = pos;
      let targetId = 0;
      let targetPos = null;
      while (sp < childEnd) {
        const sId = readEbmlId(buf, sp, childEnd);
        if (!sId) break;
        sp += sId.length;
        const sSz = readEbmlSize(buf, sp, childEnd);
        if (!sSz || sSz.isUnknown) break;
        sp += sSz.length;
        const valEnd = Math.min(childEnd, sp + sSz.size);
        if (sId.id === MKV_SEEK_ELEMENT_ID && sSz.size > 0 && sSz.size <= 4) {
          targetId = readEbmlUint(buf, sp, sSz.size);
        } else if (sId.id === MKV_SEEK_POSITION_ID) {
          targetPos = readEbmlUint(buf, sp, sSz.size);
        }
        sp = valEnd;
      }
      if (targetId && targetPos !== null && !seeks.has(targetId)) {
        seeks.set(targetId, targetPos);
      }
    }
    pos = childEnd;
  }
  return seeks;
}

function parseMkvInfo(buf, start, end) {
  let timestampScale = 1_000_000; // Default 1ms in ns per Matroska spec
  let duration = 0;
  let pos = start;
  while (pos < end) {
    const idInfo = readEbmlId(buf, pos, end);
    if (!idInfo) break;
    pos += idInfo.length;
    const szInfo = readEbmlSize(buf, pos, end);
    if (!szInfo || szInfo.isUnknown) break;
    pos += szInfo.length;
    const childEnd = Math.min(end, pos + szInfo.size);
    if (idInfo.id === MKV_TIMESTAMPSCALE_ID) {
      const v = readEbmlUint(buf, pos, szInfo.size);
      if (v > 0) timestampScale = v;
    } else if (idInfo.id === MKV_DURATION_ID) {
      const d = readEbmlFloat(buf, pos, szInfo.size);
      if (Number.isFinite(d) && d > 0) duration = d;
    }
    pos = childEnd;
  }
  const runtimeTicks =
    duration > 0 ? Math.round((duration * timestampScale) / 100) : null;
  return { runtimeTicks };
}

function parseMkvTracksPayload(buf, start, end) {
  const videoTracks = [];
  const audioTracks = [];
  let subtitleTrackCount = 0;
  let containerTrackCount = 0;

  let pos = start;
  while (pos < end) {
    const idInfo = readEbmlId(buf, pos, end);
    if (!idInfo) break;
    pos += idInfo.length;
    const szInfo = readEbmlSize(buf, pos, end);
    if (!szInfo || szInfo.isUnknown) break;
    pos += szInfo.length;
    const entryEnd = Math.min(end, pos + szInfo.size);

    if (idInfo.id === MKV_TRACK_ENTRY_ID) {
      const streamIndex = containerTrackCount;
      containerTrackCount += 1;

      let trackNumber = streamIndex + 1;
      let trackType = 0;
      let flagEnabled = true;
      let flagDefault = true; // Matroska spec default = 1
      let explicitDefault = false;
      let flagForced = false;
      let flagHearingImpaired = false;
      let flagVisualImpaired = false;
      let flagOriginal = false;
      let flagCommentary = false;
      let name = "";
      let language = "";
      let languageBcp47 = "";
      let codecId = "";

      // Video fields
      let pixelWidth = 0;
      let pixelHeight = 0;
      let transferChar = 0;
      let isDolbyVision = false;

      // Audio fields
      let samplingFreq = 0;
      let outputSamplingFreq = 0;
      let channels = 0;
      let bitDepth = 0;

      let tp = pos;
      while (tp < entryEnd) {
        const fId = readEbmlId(buf, tp, entryEnd);
        if (!fId) break;
        tp += fId.length;
        const fSz = readEbmlSize(buf, tp, entryEnd);
        if (!fSz || fSz.isUnknown) break;
        tp += fSz.length;
        const fEnd = Math.min(entryEnd, tp + fSz.size);

        switch (fId.id) {
          case MKV_TRACK_NUMBER_ID:
            trackNumber = readEbmlUint(buf, tp, fSz.size);
            break;
          case MKV_TRACK_TYPE_ID:
            trackType = readEbmlUint(buf, tp, fSz.size);
            break;
          case MKV_FLAG_ENABLED_ID:
            flagEnabled = readEbmlUint(buf, tp, fSz.size) !== 0;
            break;
          case MKV_FLAG_DEFAULT_ID:
            flagDefault = readEbmlUint(buf, tp, fSz.size) !== 0;
            explicitDefault = flagDefault;
            break;
          case MKV_FLAG_FORCED_ID:
            flagForced = readEbmlUint(buf, tp, fSz.size) !== 0;
            break;
          case MKV_FLAG_HEARING_IMPAIRED_ID:
            flagHearingImpaired = readEbmlUint(buf, tp, fSz.size) !== 0;
            break;
          case MKV_FLAG_VISUAL_IMPAIRED_ID:
            flagVisualImpaired = readEbmlUint(buf, tp, fSz.size) !== 0;
            break;
          case MKV_FLAG_ORIGINAL_ID:
            flagOriginal = readEbmlUint(buf, tp, fSz.size) !== 0;
            break;
          case MKV_FLAG_COMMENTARY_ID:
            flagCommentary = readEbmlUint(buf, tp, fSz.size) !== 0;
            break;
          case MKV_NAME_ID:
            name = readEbmlString(buf, tp, fSz.size, "utf8");
            break;
          case MKV_LANGUAGE_ID:
            language = readEbmlString(buf, tp, fSz.size, "ascii");
            break;
          case MKV_LANGUAGE_BCP47_ID:
            languageBcp47 = readEbmlString(buf, tp, fSz.size, "utf8");
            break;
          case MKV_CODEC_ID:
            codecId = readEbmlString(buf, tp, fSz.size, "ascii");
            break;
          case MKV_VIDEO_ID: {
            let vp = tp;
            while (vp < fEnd) {
              const vId = readEbmlId(buf, vp, fEnd);
              if (!vId) break;
              vp += vId.length;
              const vSz = readEbmlSize(buf, vp, fEnd);
              if (!vSz || vSz.isUnknown) break;
              vp += vSz.length;
              const vEnd = Math.min(fEnd, vp + vSz.size);
              if (vId.id === MKV_PIXEL_WIDTH_ID) {
                pixelWidth = readEbmlUint(buf, vp, vSz.size);
              } else if (vId.id === MKV_PIXEL_HEIGHT_ID) {
                pixelHeight = readEbmlUint(buf, vp, vSz.size);
              } else if (vId.id === MKV_COLOUR_ID) {
                let cp = vp;
                while (cp < vEnd) {
                  const cId = readEbmlId(buf, cp, vEnd);
                  if (!cId) break;
                  cp += cId.length;
                  const cSz = readEbmlSize(buf, cp, vEnd);
                  if (!cSz || cSz.isUnknown) break;
                  cp += cSz.length;
                  const cEnd = Math.min(vEnd, cp + cSz.size);
                  if (cId.id === MKV_TRANSFER_CHAR_ID) {
                    transferChar = readEbmlUint(buf, cp, cSz.size);
                  }
                  cp = cEnd;
                }
              }
              vp = vEnd;
            }
            break;
          }
          case MKV_BLOCK_ADD_MAPPING_ID: {
            let bp = tp;
            while (bp < fEnd) {
              const bId = readEbmlId(buf, bp, fEnd);
              if (!bId) break;
              bp += bId.length;
              const bSz = readEbmlSize(buf, bp, fEnd);
              if (!bSz || bSz.isUnknown) break;
              bp += bSz.length;
              const bEnd = Math.min(fEnd, bp + bSz.size);
              if (bId.id === MKV_BLOCK_ADD_ID_TYPE_ID) {
                const addType = readEbmlUint(buf, bp, bSz.size);
                // `dvcC` (0x64766343) or `dvvC` (0x64767643) = Dolby Vision
                if (addType === 0x64766343 || addType === 0x64767643) {
                  isDolbyVision = true;
                }
              }
              bp = bEnd;
            }
            break;
          }
          case MKV_AUDIO_ID: {
            let ap = tp;
            while (ap < fEnd) {
              const aId = readEbmlId(buf, ap, fEnd);
              if (!aId) break;
              ap += aId.length;
              const aSz = readEbmlSize(buf, ap, fEnd);
              if (!aSz || aSz.isUnknown) break;
              ap += aSz.length;
              const aEnd = Math.min(fEnd, ap + aSz.size);
              if (aId.id === MKV_SAMPLING_FREQ_ID) {
                samplingFreq = Math.round(readEbmlFloat(buf, ap, aSz.size));
              } else if (aId.id === MKV_OUTPUT_SAMPLING_FREQ_ID) {
                outputSamplingFreq = Math.round(readEbmlFloat(buf, ap, aSz.size));
              } else if (aId.id === MKV_CHANNELS_ID) {
                channels = readEbmlUint(buf, ap, aSz.size);
              } else if (aId.id === MKV_BIT_DEPTH_ID) {
                bitDepth = readEbmlUint(buf, ap, aSz.size);
              }
              ap = aEnd;
            }
            break;
          }
          default:
            break;
        }
        tp = fEnd;
      }

      if (trackType === 1) {
        const videoRangeType = isDolbyVision
          ? "DOVI"
          : transferChar === 16
            ? "HDR10"
            : transferChar === 18
              ? "HLG"
              : "SDR";
        videoTracks.push({
          index: streamIndex,
          trackNumber,
          codec: mapMkvVideoCodec(codecId),
          width: pixelWidth || 0,
          height: pixelHeight || 0,
          videoRange: videoRangeType === "SDR" ? "SDR" : "HDR",
          videoRangeType,
          isDefault: flagDefault,
          isForced: flagForced,
          title: name || "",
        });
      } else if (trackType === 2 && flagEnabled) {
        const explicitLang = Boolean(languageBcp47 || language);
        const langIso = resolveTrackLanguage({
          rawLang: language || "eng",
          bcp47: languageBcp47,
          explicit: explicitLang,
          name,
        });
        const mapped = mapMkvAudioCodec(codecId, name);
        const effChannels = channels > 0 ? channels : 2;
        const effSampleRate = outputSamplingFreq || samplingFreq || 48000;
        const isCommentary = flagCommentary || /\bcommentary\b/i.test(name);

        audioTracks.push({
          index: streamIndex,
          trackNumber,
          codec: mapped.codec,
          profile: mapped.profile || "",
          isAtmos: mapped.isAtmos,
          language: langIso,
          title: name || "",
          channels: effChannels,
          channelLayout: channelLayoutFromCount(effChannels),
          sampleRate: effSampleRate,
          bitDepth: bitDepth || 0,
          isDefault: flagDefault,
          _explicitDefault: explicitDefault,
          isForced: flagForced,
          isHearingImpaired: flagHearingImpaired,
          isVisualImpaired: flagVisualImpaired,
          isOriginal: flagOriginal,
          isCommentary,
        });
      } else if (trackType === 17) {
        subtitleTrackCount += 1;
      }
    }

    pos = entryEnd;
  }

  normalizeDefaultAudioFlags(audioTracks);
  return { videoTracks, audioTracks, subtitleTrackCount, containerTrackCount };
}

/**
 * Parses a standalone MKV `Tracks` element (or sequential top-level Segment elements
 * starting after a large metadata block such as embedded font `Attachments`).
 */
export function parseMkvTracksElement(buf) {
  if (!buf || buf.length < 6) return null;
  let pos = 0;
  let runtimeTicks = null;
  while (pos < buf.length) {
    const idInfo = readEbmlId(buf, pos, buf.length);
    if (!idInfo) break;
    pos += idInfo.length;
    const szInfo = readEbmlSize(buf, pos, buf.length);
    if (!szInfo) break;
    pos += szInfo.length;
    if (idInfo.id === MKV_CLUSTER_ID) break;

    const end = szInfo.isUnknown ? buf.length : Math.min(buf.length, pos + szInfo.size);
    if (idInfo.id === MKV_TRACKS_ID) {
      const tracks = parseMkvTracksPayload(buf, pos, end);
      return { ...tracks, runtimeTicks };
    }
    if (idInfo.id === MKV_INFO_ID && !szInfo.isUnknown && pos + szInfo.size <= buf.length) {
      const info = parseMkvInfo(buf, pos, end);
      if (info.runtimeTicks) runtimeTicks = info.runtimeTicks;
    }
    if (szInfo.isUnknown) break;
    pos += szInfo.size;
  }
  return null;
}

/**
 * Parses Matroska / WebM container headers from an initial byte buffer.
 */
export function parseMkvBuffer(buf) {
  if (!buf || buf.length < 12) return null;
  // Fast magic check: EBML Header ID `1A 45 DF A3`
  if (buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) {
    return null;
  }

  const hdrId = readEbmlId(buf, 0, buf.length);
  if (!hdrId || hdrId.id !== EBML_HEADER_ID) return null;
  const hdrSz = readEbmlSize(buf, hdrId.length, buf.length);
  if (!hdrSz || hdrSz.isUnknown) return null;
  const hdrPayloadStart = hdrId.length + hdrSz.length;
  const hdrEnd = hdrPayloadStart + hdrSz.size;
  if (hdrEnd > buf.length) return null;

  let container = "mkv";
  let hp = hdrPayloadStart;
  while (hp < hdrEnd) {
    const fId = readEbmlId(buf, hp, hdrEnd);
    if (!fId) break;
    hp += fId.length;
    const fSz = readEbmlSize(buf, hp, hdrEnd);
    if (!fSz || fSz.isUnknown) break;
    hp += fSz.length;
    const fEnd = Math.min(hdrEnd, hp + fSz.size);
    if (fId.id === EBML_DOCTYPE_ID) {
      const docType = readEbmlString(buf, hp, fSz.size, "ascii").toLowerCase();
      if (docType === "webm") container = "webm";
    }
    hp = fEnd;
  }

  // Locate Segment (`18 53 80 67`)
  let pos = hdrEnd;
  let segmentDataOffset = -1;
  let segmentEnd = buf.length;
  while (pos < buf.length) {
    const idInfo = readEbmlId(buf, pos, buf.length);
    if (!idInfo) break;
    pos += idInfo.length;
    const szInfo = readEbmlSize(buf, pos, buf.length);
    if (!szInfo) break;
    pos += szInfo.length;
    if (idInfo.id === MKV_SEGMENT_ID) {
      segmentDataOffset = pos;
      segmentEnd = szInfo.isUnknown
        ? buf.length
        : Math.min(buf.length, pos + szInfo.size);
      break;
    }
    if (szInfo.isUnknown) break;
    pos += szInfo.size;
  }

  if (segmentDataOffset < 0) return null;

  let seeks = new Map();
  let runtimeTicks = null;
  let tracksResult = null;
  let skippedMetadataEnd = -1;
  const needRanges = [];

  pos = segmentDataOffset;
  while (pos < segmentEnd) {
    const elemStart = pos;
    const idInfo = readEbmlId(buf, pos, segmentEnd);
    if (!idInfo) break;
    pos += idInfo.length;
    const szInfo = readEbmlSize(buf, pos, segmentEnd);
    if (!szInfo) break;
    pos += szInfo.length;

    if (idInfo.id === MKV_CLUSTER_ID) {
      break;
    }

    const payloadStart = pos;
    const hasFullPayload = !szInfo.isUnknown && payloadStart + szInfo.size <= segmentEnd;

    if (idInfo.id === MKV_SEEKHEAD_ID && hasFullPayload) {
      const found = parseMkvSeekHead(buf, payloadStart, payloadStart + szInfo.size);
      for (const [k, v] of found.entries()) {
        if (!seeks.has(k)) seeks.set(k, v);
      }
    } else if (idInfo.id === MKV_INFO_ID && hasFullPayload) {
      const info = parseMkvInfo(buf, payloadStart, payloadStart + szInfo.size);
      if (info.runtimeTicks) runtimeTicks = info.runtimeTicks;
    } else if (idInfo.id === MKV_TRACKS_ID) {
      if (hasFullPayload) {
        tracksResult = parseMkvTracksPayload(buf, payloadStart, payloadStart + szInfo.size);
      } else if (!szInfo.isUnknown && szInfo.size > 0) {
        // Tracks element starts inside our initial slice but extends slightly past it
        needRanges.push({
          kind: "mkv-tracks",
          start: elemStart,
          end: payloadStart + szInfo.size - 1,
        });
        break;
      }
    } else if (
      !hasFullPayload &&
      !szInfo.isUnknown &&
      MKV_SKIPPABLE_META_IDS.has(idInfo.id) &&
      payloadStart + szInfo.size > segmentEnd
    ) {
      // Large metadata element (e.g. Anime embedded font Attachments) before Tracks
      skippedMetadataEnd = payloadStart + szInfo.size;
    }

    if (szInfo.isUnknown) break;
    pos = payloadStart + szInfo.size;
    if (tracksResult && runtimeTicks !== null) break;
  }

  if (!tracksResult && needRanges.length === 0 && seeks.has(MKV_TRACKS_ID)) {
    const absOffset = segmentDataOffset + seeks.get(MKV_TRACKS_ID);
    if (absOffset >= 0) {
      needRanges.push({
        kind: "mkv-tracks",
        start: absOffset,
        end: absOffset + 262_143,
      });
    }
  } else if (!tracksResult && needRanges.length === 0 && skippedMetadataEnd > buf.length) {
    needRanges.push({
      kind: "mkv-tracks",
      start: skippedMetadataEnd,
      end: skippedMetadataEnd + 262_143,
    });
  }

  return {
    container,
    videoTracks: tracksResult?.videoTracks || [],
    audioTracks: tracksResult?.audioTracks || [],
    subtitleTrackCount: tracksResult?.subtitleTrackCount || 0,
    containerTrackCount: tracksResult?.containerTrackCount || 0,
    runtimeTicks,
    needRanges,
  };
}

// =============================================================================
// ISOBMFF / MP4 / M4V / MOV Parser
// =============================================================================

function readBoxHeader(buf, offset, end) {
  if (offset + 8 > end) return null;
  const size32 = buf.readUInt32BE(offset);
  const type = buf.toString("latin1", offset + 4, offset + 8);
  if (size32 === 1) {
    if (offset + 16 > end) return null;
    const big = buf.readBigUInt64BE(offset + 8);
    if (big < 16n) return null;
    const totalSize =
      big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : Number.MAX_SAFE_INTEGER;
    return { type, headerSize: 16, totalSize, openEnded: false };
  }
  if (size32 === 0) {
    return { type, headerSize: 8, totalSize: null, openEnded: true };
  }
  if (size32 < 8) return null;
  return { type, headerSize: 8, totalSize: size32, openEnded: false };
}

function decodeMp4Language(packed) {
  const c1 = (packed >> 10) & 0x1f;
  const c2 = (packed >> 5) & 0x1f;
  const c3 = packed & 0x1f;
  if (c1 >= 1 && c1 <= 26 && c2 >= 1 && c2 <= 26 && c3 >= 1 && c3 <= 26) {
    return String.fromCharCode(c1 + 0x60, c2 + 0x60, c3 + 0x60);
  }
  return "und";
}

function parseDac3Channels(buf, start, end) {
  if (start + 3 > end) return 0;
  const val = (buf[start] << 16) | (buf[start + 1] << 8) | buf[start + 2];
  const acmod = (val >> 11) & 0x07;
  const lfeon = (val >> 10) & 0x01;
  return (AC3_ACMOD_CHANNELS[acmod] || 2) + lfeon;
}

function parseDec3Info(buf, start, end) {
  if (start + 5 > end) return { channels: 0, isAtmos: false };
  const head = buf.readUInt16BE(start);
  const numIndSub = head & 0x07;
  let pos = start + 2;
  let maxChannels = 0;

  for (let i = 0; i <= numIndSub; i += 1) {
    if (pos + 3 > end) break;
    const s0 = buf.readUInt16BE(pos);
    const acmod = (s0 >> 1) & 0x07;
    const lfeon = s0 & 0x01;
    let ch = (AC3_ACMOD_CHANNELS[acmod] || 2) + lfeon;

    const b2 = buf[pos + 2];
    const numDepSub = (b2 >> 1) & 0x0f;
    if (numDepSub > 0 && pos + 4 <= end) {
      const chanLoc = ((b2 & 0x01) << 8) | buf[pos + 3];
      // Bit 6 (0x040) = Lrs/Rrs pair, bit 7 (0x080) = Lsd/Rsd pair -> 7.1 (8ch)
      if (chanLoc & 0x0c0) ch = Math.max(ch, 8);
      pos += 4;
    } else {
      pos += 3;
    }
    if (ch > maxChannels) maxChannels = ch;
  }

  let isAtmos = false;
  if (pos + 2 <= end) {
    // ETSI TS 102 366 F.6.1: flag_ec3_extension_type_a (bit 0 of byte at `pos`) = Atmos JOC
    if ((buf[pos] & 0x01) === 1) {
      isAtmos = true;
    }
  }
  return { channels: maxChannels, isAtmos };
}

function parseEsdsAudioConfig(buf, start, end) {
  // FullBox: skip 4-byte version/flags
  let pos = start + 4;
  if (pos >= end) return { channels: 0, sampleRate: 0 };

  const readDescSize = () => {
    let size = 0;
    for (let i = 0; i < 4 && pos < end; i += 1) {
      const b = buf[pos++];
      size = (size << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return size;
  };

  while (pos + 2 < end) {
    const tag = buf[pos++];
    const size = readDescSize();
    if (pos + size > end) break;

    if (tag === 0x03) {
      // ES_Descriptor: 2B ES_ID + 1B flags
      if (pos + 3 > end) break;
      const flags = buf[pos + 2];
      pos += 3;
      if (flags & 0x80) pos += 2; // dependsOn_ES_ID
      if (flags & 0x40 && pos < end) pos += 1 + buf[pos]; // URL
      if (flags & 0x20) pos += 2; // OCR_ES_Id
      continue;
    }
    if (tag === 0x04) {
      // DecoderConfigDescriptor: 13B fixed fields before DecoderSpecificInfo (0x05)
      if (pos + 13 > end) break;
      pos += 13;
      continue;
    }
    if (tag === 0x05 && size >= 2) {
      // AudioSpecificConfig bit reader
      const readBits = (bitState, n) => {
        let out = 0;
        for (let i = 0; i < n; i += 1) {
          const byteIdx = pos + (bitState.bit >> 3);
          if (byteIdx >= pos + size) return 0;
          const shift = 7 - (bitState.bit & 7);
          out = (out << 1) | ((buf[byteIdx] >> shift) & 1);
          bitState.bit += 1;
        }
        return out;
      };
      const st = { bit: 0 };
      let objType = readBits(st, 5);
      if (objType === 31) objType = 32 + readBits(st, 6);
      const freqIdx = readBits(st, 4);
      const sampleRate =
        freqIdx === 15 ? readBits(st, 24) : AAC_FREQ_TABLE[freqIdx] || 0;
      const chanCfg = readBits(st, 4);
      const channels = AAC_CHANNELS_TABLE[chanCfg] || 0;
      return { channels, sampleRate };
    }
    pos += size;
  }
  return { channels: 0, sampleRate: 0 };
}

function cleanHandlerName(raw) {
  const trimmed = String(raw || "").replace(/\0+$/g, "").trim();
  if (!trimmed) return "";
  if (GENERIC_HANDLER_NAMES.has(trimmed.toLowerCase())) return "";
  return trimmed;
}

function parseMp4TrackBox(buf, start, end, streamIndex) {
  let trackId = streamIndex + 1;
  let enabled = true;
  let tkhdWidth = 0;
  let tkhdHeight = 0;
  let handlerType = "";
  let handlerName = "";
  let udtaName = "";
  let mdhdLang = "";
  let elngLang = "";
  let sampleFourcc = "";
  let sampleWidth = 0;
  let sampleHeight = 0;
  let videoRangeType = "SDR";
  let audioChannels = 0;
  let audioSampleRate = 0;
  let audioBitDepth = 0;
  let dec3Atmos = false;

  const walkStsd = (stsdStart, stsdEnd) => {
    if (stsdStart + 8 > stsdEnd) return;
    const entryCount = buf.readUInt32BE(stsdStart + 4);
    if (entryCount <= 0) return;
    const entryOff = stsdStart + 8;
    const hdr = readBoxHeader(buf, entryOff, stsdEnd);
    if (!hdr) return;
    sampleFourcc = hdr.type;
    const entryPayload = entryOff + hdr.headerSize;
    const entryEnd = hdr.openEnded
      ? stsdEnd
      : Math.min(stsdEnd, entryOff + hdr.totalSize);

    if (handlerType === "vide") {
      if (entryPayload + 28 <= entryEnd) {
        sampleWidth = buf.readUInt16BE(entryPayload + 24);
        sampleHeight = buf.readUInt16BE(entryPayload + 26);
      }
      const lowerFourcc = sampleFourcc.toLowerCase();
      if (lowerFourcc === "dvh1" || lowerFourcc === "dvhe" || lowerFourcc === "dva1" || lowerFourcc === "dvav" || lowerFourcc === "dav1") {
        videoRangeType = "DOVI";
      }
      // Child boxes inside VisualSampleEntry start at payload + 78
      let vp = entryPayload + 78;
      while (vp + 8 <= entryEnd) {
        const ch = readBoxHeader(buf, vp, entryEnd);
        if (!ch) break;
        const cPay = vp + ch.headerSize;
        const cEnd = ch.openEnded ? entryEnd : Math.min(entryEnd, vp + ch.totalSize);
        if (ch.type === "dvcC" || ch.type === "dvvC") {
          videoRangeType = "DOVI";
        } else if (ch.type === "colr" && cPay + 10 <= cEnd) {
          const colorType = buf.toString("latin1", cPay, cPay + 4);
          if (colorType === "nclx" && videoRangeType === "SDR") {
            const transfer = buf.readUInt16BE(cPay + 6);
            if (transfer === 16) videoRangeType = "HDR10";
            else if (transfer === 18) videoRangeType = "HLG";
          }
        }
        if (cEnd <= vp) break;
        vp = cEnd;
      }
    } else if (handlerType === "soun") {
      if (entryPayload + 28 <= entryEnd) {
        const version = buf.readUInt16BE(entryPayload + 8);
        audioChannels = buf.readUInt16BE(entryPayload + 16);
        audioBitDepth = buf.readUInt16BE(entryPayload + 18);
        audioSampleRate = buf.readUInt16BE(entryPayload + 24);

        let childStart = entryPayload + 28;
        if (version === 1) childStart = entryPayload + 44;
        else if (version === 2) {
          if (entryPayload + 64 <= entryEnd) {
            const srFloat = buf.readDoubleBE(entryPayload + 28);
            if (Number.isFinite(srFloat) && srFloat > 0) audioSampleRate = Math.round(srFloat);
            audioChannels = buf.readUInt32BE(entryPayload + 36) || audioChannels;
          }
          childStart = entryPayload + 64;
        }

        let ap = childStart;
        while (ap + 8 <= entryEnd) {
          const ch = readBoxHeader(buf, ap, entryEnd);
          if (!ch) break;
          const cPay = ap + ch.headerSize;
          const cEnd = ch.openEnded ? entryEnd : Math.min(entryEnd, ap + ch.totalSize);
          if (ch.type === "dac3") {
            const chCnt = parseDac3Channels(buf, cPay, cEnd);
            if (chCnt > 0) audioChannels = chCnt;
          } else if (ch.type === "dec3") {
            const d3 = parseDec3Info(buf, cPay, cEnd);
            if (d3.channels > 0) audioChannels = d3.channels;
            if (d3.isAtmos) dec3Atmos = true;
          } else if (ch.type === "dOps" && cPay + 2 <= cEnd) {
            const opCh = buf[cPay + 1];
            if (opCh > 0) audioChannels = opCh;
          } else if (ch.type === "esds") {
            const es = parseEsdsAudioConfig(buf, cPay, cEnd);
            if (es.channels > 0) audioChannels = es.channels;
            if (es.sampleRate > 0) audioSampleRate = es.sampleRate;
          }
          if (cEnd <= ap) break;
          ap = cEnd;
        }
      }
    }
  };

  const walkContainer = (cStart, cEnd) => {
    let pos = cStart;
    while (pos + 8 <= cEnd) {
      const hdr = readBoxHeader(buf, pos, cEnd);
      if (!hdr) break;
      const pStart = pos + hdr.headerSize;
      const bEnd = hdr.openEnded ? cEnd : Math.min(cEnd, pos + hdr.totalSize);

      if (hdr.type === "tkhd" && pStart + 4 <= bEnd) {
        const version = buf[pStart];
        const flags = (buf[pStart + 1] << 16) | (buf[pStart + 2] << 8) | buf[pStart + 3];
        enabled = (flags & 1) !== 0;
        if (version === 0 && pStart + 84 <= bEnd) {
          trackId = buf.readUInt32BE(pStart + 12);
          tkhdWidth = buf.readUInt16BE(pStart + 76);
          tkhdHeight = buf.readUInt16BE(pStart + 80);
        } else if (version === 1 && pStart + 96 <= bEnd) {
          trackId = buf.readUInt32BE(pStart + 20);
          tkhdWidth = buf.readUInt16BE(pStart + 88);
          tkhdHeight = buf.readUInt16BE(pStart + 92);
        }
      } else if (hdr.type === "mdia" || hdr.type === "minf" || hdr.type === "stbl") {
        walkContainer(pStart, bEnd);
      } else if (hdr.type === "mdhd" && pStart + 4 <= bEnd) {
        const version = buf[pStart];
        const langOff = version === 1 ? pStart + 32 : pStart + 20;
        if (langOff + 2 <= bEnd) {
          mdhdLang = decodeMp4Language(buf.readUInt16BE(langOff));
        }
      } else if (hdr.type === "elng" && pStart + 5 <= bEnd) {
        elngLang = buf
          .toString("utf8", pStart + 4, bEnd)
          .replace(/\0+$/g, "")
          .trim();
      } else if (hdr.type === "hdlr" && pStart + 24 <= bEnd) {
        handlerType = buf.toString("latin1", pStart + 8, pStart + 12);
        if (bEnd > pStart + 24) {
          const nameLen = bEnd - (pStart + 24);
          let rawName;
          // QuickTime MOV uses 1-byte Pascal length prefix; ISO MP4 uses null-terminated UTF-8
          if (buf[pStart + 24] === nameLen - 1 && nameLen > 1 && buf[pStart + 24] > 0) {
            rawName = buf.toString("utf8", pStart + 25, bEnd);
          } else {
            rawName = buf.toString("utf8", pStart + 24, bEnd);
          }
          handlerName = cleanHandlerName(rawName);
        }
      } else if (hdr.type === "stsd") {
        walkStsd(pStart, bEnd);
      } else if (hdr.type === "udta") {
        let up = pStart;
        while (up + 8 <= bEnd) {
          const uh = readBoxHeader(buf, up, bEnd);
          if (!uh) break;
          const uPay = up + uh.headerSize;
          const uEnd = uh.openEnded ? bEnd : Math.min(bEnd, up + uh.totalSize);
          if (uh.type === "name" && uEnd > uPay) {
            const candidate = cleanHandlerName(buf.toString("utf8", uPay, uEnd));
            if (candidate) udtaName = candidate;
          }
          if (uEnd <= up) break;
          up = uEnd;
        }
      }

      if (bEnd <= pos) break;
      pos = bEnd;
    }
  };

  walkContainer(start, end);

  const title = udtaName || handlerName || "";

  if (handlerType === "vide") {
    return {
      kind: "video",
      track: {
        index: streamIndex,
        trackNumber: trackId,
        codec: mapMp4VideoCodec(sampleFourcc),
        width: sampleWidth || tkhdWidth || 0,
        height: sampleHeight || tkhdHeight || 0,
        videoRange: videoRangeType === "SDR" ? "SDR" : "HDR",
        videoRangeType,
        isDefault: enabled,
        isForced: false,
        title,
      },
    };
  }

  if (handlerType === "soun") {
    const explicitLang = Boolean(elngLang || (mdhdLang && mdhdLang !== "und"));
    const langIso = resolveTrackLanguage({
      rawLang: mdhdLang || "und",
      bcp47: elngLang,
      explicit: explicitLang,
      name: title,
    });
    const mapped = mapMp4AudioCodec(sampleFourcc, title, dec3Atmos);
    const effChannels = audioChannels > 0 ? audioChannels : 2;
    const effSampleRate = audioSampleRate > 0 ? audioSampleRate : 48000;
    const isCommentary = /\bcommentary\b/i.test(title);

    return {
      kind: "audio",
      track: {
        index: streamIndex,
        trackNumber: trackId,
        codec: mapped.codec,
        profile: mapped.profile || "",
        isAtmos: mapped.isAtmos,
        language: langIso,
        title,
        channels: effChannels,
        channelLayout: channelLayoutFromCount(effChannels),
        sampleRate: effSampleRate,
        bitDepth: audioBitDepth || 0,
        isDefault: enabled,
        _explicitDefault: enabled,
        isForced: false,
        isHearingImpaired: false,
        isVisualImpaired: false,
        isOriginal: false,
        isCommentary,
      },
    };
  }

  if (
    handlerType === "sbtl" ||
    handlerType === "subt" ||
    handlerType === "text" ||
    handlerType === "clcp"
  ) {
    return { kind: "subtitle" };
  }

  return { kind: "other" };
}

/**
 * Parses a complete `moov` box payload (or buffer starting with a `moov` box).
 */
export function parseMp4MoovBox(buf, start = 0, end = buf?.length || 0, container = "mp4") {
  if (!buf || end - start < 8) return null;
  let pos = start;
  let limit = end;

  // Allow caller to pass buffer starting at `moov` header itself
  const maybeMoov = readBoxHeader(buf, start, end);
  if (maybeMoov && maybeMoov.type === "moov") {
    pos = start + maybeMoov.headerSize;
    limit = maybeMoov.openEnded ? end : Math.min(end, start + maybeMoov.totalSize);
  }

  let runtimeTicks = null;
  const videoTracks = [];
  const audioTracks = [];
  let subtitleTrackCount = 0;
  let containerTrackCount = 0;

  while (pos + 8 <= limit) {
    const hdr = readBoxHeader(buf, pos, limit);
    if (!hdr) break;
    const pStart = pos + hdr.headerSize;
    const bEnd = hdr.openEnded ? limit : Math.min(limit, pos + hdr.totalSize);

    if (hdr.type === "mvhd" && pStart + 4 <= bEnd) {
      const version = buf[pStart];
      let timescale = 0;
      let duration = 0;
      if (version === 0 && pStart + 20 <= bEnd) {
        timescale = buf.readUInt32BE(pStart + 12);
        duration = buf.readUInt32BE(pStart + 16);
      } else if (version === 1 && pStart + 32 <= bEnd) {
        timescale = buf.readUInt32BE(pStart + 20);
        const durBig = buf.readBigUInt64BE(pStart + 24);
        duration =
          durBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(durBig) : Number.MAX_SAFE_INTEGER;
      }
      if (timescale > 0 && duration > 0) {
        runtimeTicks = Math.round((duration / timescale) * 10_000_000);
      }
    } else if (hdr.type === "trak") {
      const parsed = parseMp4TrackBox(buf, pStart, bEnd, containerTrackCount);
      containerTrackCount += 1;
      if (parsed.kind === "video") videoTracks.push(parsed.track);
      else if (parsed.kind === "audio") audioTracks.push(parsed.track);
      else if (parsed.kind === "subtitle") subtitleTrackCount += 1;
    }

    if (bEnd <= pos) break;
    pos = bEnd;
  }

  normalizeDefaultAudioFlags(audioTracks);
  return {
    container,
    videoTracks,
    audioTracks,
    subtitleTrackCount,
    containerTrackCount,
    runtimeTicks,
    needRanges: [],
  };
}

const VALID_ISOBMFF_FIRST_BOXES = new Set(["ftyp", "moov", "mdat", "free", "skip", "wide"]);

/**
 * Parses MP4 / M4V / MOV container headers from an initial byte buffer.
 */
export function parseMp4Buffer(buf, { totalFileSize = null } = {}) {
  if (!buf || buf.length < 12) return null;
  const firstHdr = readBoxHeader(buf, 0, buf.length);
  if (!firstHdr || !VALID_ISOBMFF_FIRST_BOXES.has(firstHdr.type)) return null;

  let container = "mp4";
  if (firstHdr.type === "ftyp" && buf.length >= 12) {
    const brand = buf.toString("latin1", 8, 12).trim().toLowerCase();
    if (brand === "qt") container = "mov";
  }

  let pos = 0;
  const needRanges = [];

  while (pos + 8 <= buf.length) {
    const hdr = readBoxHeader(buf, pos, buf.length);
    if (!hdr) break;

    if (hdr.type === "moov") {
      if (!hdr.openEnded && pos + hdr.totalSize <= buf.length) {
        return parseMp4MoovBox(buf, pos, pos + hdr.totalSize, container);
      }
      if (!hdr.openEnded && hdr.totalSize > 0) {
        needRanges.push({
          kind: "mp4-moov",
          start: pos,
          end: pos + hdr.totalSize - 1,
          container,
        });
        break;
      }
      // Open-ended moov inside available buffer
      return parseMp4MoovBox(buf, pos, buf.length, container);
    }

    if (hdr.openEnded) {
      // e.g. open-ended mdat: try tail of file if total size is known
      if (Number.isFinite(totalFileSize) && totalFileSize > buf.length) {
        const tailSize = Math.min(1_048_576, totalFileSize);
        needRanges.push({
          kind: "mp4-tail",
          start: Math.max(0, totalFileSize - tailSize),
          end: totalFileSize - 1,
          container,
        });
      }
      break;
    }

    const nextPos = pos + hdr.totalSize;
    if (nextPos > buf.length) {
      // Box (typically `mdat`) extends past our initial slice — `moov` sits right after it!
      if (Number.isFinite(totalFileSize) && nextPos < totalFileSize) {
        needRanges.push({
          kind: "mp4-moov",
          start: nextPos,
          end: totalFileSize - 1,
          container,
        });
      } else if (!Number.isFinite(totalFileSize)) {
        needRanges.push({
          kind: "mp4-moov",
          start: nextPos,
          end: nextPos + 2_097_151,
          container,
        });
      }
      break;
    }
    pos = nextPos;
  }

  return {
    container,
    videoTracks: [],
    audioTracks: [],
    subtitleTrackCount: 0,
    containerTrackCount: 0,
    runtimeTicks: null,
    needRanges,
  };
}

/**
 * Auto-detects MKV/WebM or MP4/M4V/MOV from a binary buffer and extracts container tracks.
 */
export function parseMediaBuffer(buf, opts = {}) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return parseMkvBuffer(buf);
  }
  return parseMp4Buffer(buf, opts);
}

// =============================================================================
// Bounded HTTP Range Fetcher & Full URL Prober
// =============================================================================

function parseTotalSizeFromContentRange(header) {
  if (!header || typeof header !== "string") return null;
  const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(header);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Fetches at most `maxBytes` starting at `[start, end]` via HTTP Range.
 * Safely aborts immediately if an upstream ignores Range and streams 200 OK.
 */
function fetchRangeSlice(
  targetUrl,
  { start = 0, end = 262_143, maxBytes = 262_144, headers = {}, timeoutMs = 3500, maxRedirects = 5 } = {}
) {
  return new Promise((resolve) => {
    let settled = false;
    let currentReq = null;

    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (currentReq && !currentReq.destroyed) {
        currentReq.destroy();
      }
      resolve(result);
    };

    const timer = setTimeout(() => done(null), Math.max(200, timeoutMs));
    timer.unref?.();

    const doRequest = (urlStr, redirectsLeft, sendExtraHeaders) => {
      if (settled) return;
      let parsed;
      try {
        parsed = new URL(urlStr);
      } catch {
        done(null);
        return;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        done(null);
        return;
      }

      const client = parsed.protocol === "https:" ? https : http;
      const clampedEnd = Math.min(end, start + maxBytes - 1);
      const reqHeaders = {
        ...(sendExtraHeaders ? headers : {}),
        range: `bytes=${start}-${clampedEnd}`,
        accept: "*/*",
      };

      currentReq = client.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method: "GET",
          headers: reqHeaders,
        },
        (res) => {
          const status = res.statusCode || 0;

          if (REDIRECT_STATUSES.has(status) && res.headers.location && redirectsLeft > 0) {
            res.resume();
            try {
              const nextUrl = new URL(res.headers.location, parsed).toString();
              const sameOrigin = new URL(nextUrl).origin === parsed.origin;
              doRequest(nextUrl, redirectsLeft - 1, sameOrigin && sendExtraHeaders);
            } catch {
              done(null);
            }
            return;
          }

          if (status !== 206 && status !== 200) {
            res.resume();
            done(null);
            return;
          }

          // If we requested a non-zero offset and upstream ignored Range (200 OK),
          // abort rather than reading gigabytes from byte 0.
          if (status === 200 && start > 0) {
            res.destroy();
            done(null);
            return;
          }

          const totalSize =
            status === 206
              ? parseTotalSizeFromContentRange(res.headers["content-range"])
              : Number.parseInt(res.headers["content-length"] || "", 10) || null;

          const chunks = [];
          let collected = 0;

          const finishWithBuffer = () => {
            const raw = Buffer.concat(chunks, collected);
            done({
              buffer: raw.length > maxBytes ? raw.subarray(0, maxBytes) : raw,
              totalSize,
              status,
            });
          };

          res.on("data", (chunk) => {
            if (settled) return;
            const remaining = maxBytes - collected;
            if (remaining <= 0) {
              res.destroy();
              finishWithBuffer();
              return;
            }
            if (chunk.length > remaining) {
              chunks.push(chunk.subarray(0, remaining));
              collected += remaining;
              res.destroy();
              finishWithBuffer();
            } else {
              chunks.push(chunk);
              collected += chunk.length;
              if (collected >= maxBytes) {
                res.destroy();
                finishWithBuffer();
              }
            }
          });

          res.on("end", finishWithBuffer);
          res.on("error", () => {
            if (collected >= 12) finishWithBuffer();
            else done(null);
          });
        }
      );

      currentReq.on("error", () => done(null));
      currentReq.end();
    };

    doRequest(targetUrl, maxRedirects, true);
  });
}

function finalizeProbeResult(parsed) {
  if (!parsed) return null;
  if (
    (!Array.isArray(parsed.audioTracks) || parsed.audioTracks.length === 0) &&
    (!Array.isArray(parsed.videoTracks) || parsed.videoTracks.length === 0)
  ) {
    return null;
  }
  return {
    container: parsed.container,
    videoTracks: parsed.videoTracks || [],
    audioTracks: (parsed.audioTracks || []).map(({ _explicitDefault, ...rest }) => rest),
    subtitleTrackCount: parsed.subtitleTrackCount || 0,
    containerTrackCount: parsed.containerTrackCount || 0,
    runtimeTicks: parsed.runtimeTicks || null,
  };
}

/**
 * Synchronous convenience helper for passive stream sniffing: parses an in-memory
 * initial buffer and returns a finalized probe result (or `null` if incomplete/unknown).
 */
export function probeMediaBuffer(buf, opts = {}) {
  return finalizeProbeResult(parseMediaBuffer(buf, opts));
}

/**
 * Probes a remote HTTP/Torrent media URL via minimal HTTP Range requests and
 * returns structured container tracks, or `null` on timeout / unrecognized format.
 */
export async function probeMediaUrl(
  url,
  {
    headers = {},
    timeoutMs = 3500,
    maxRedirects = 5,
    initialBytes = 262_144,
    maxFollowUpBytes = 4 * 1024 * 1024,
  } = {}
) {
  const startedAt = Date.now();
  const initial = await fetchRangeSlice(url, {
    start: 0,
    end: initialBytes - 1,
    maxBytes: initialBytes,
    headers,
    timeoutMs,
    maxRedirects,
  });
  if (!initial?.buffer || initial.buffer.length < 12) return null;

  const firstParse = parseMediaBuffer(initial.buffer, {
    totalFileSize: initial.totalSize,
  });
  if (!firstParse) return null;

  if (firstParse.audioTracks.length > 0 || firstParse.videoTracks.length > 0) {
    return finalizeProbeResult(firstParse);
  }

  // Follow-up Range fetch when MKV `Tracks` (via SeekHead) or MP4 `moov` lives past initial slice
  const need = firstParse.needRanges?.[0];
  if (!need) return null;

  const remainingMs = timeoutMs - (Date.now() - startedAt);
  if (remainingMs < 150) return null;

  const requestedLen = need.end - need.start + 1;
  const sliceLen = Math.min(Math.max(requestedLen, 65_536), maxFollowUpBytes);
  const rawFollowEnd = need.start + sliceLen - 1;
  const followEnd =
    Number.isFinite(initial.totalSize) && initial.totalSize > need.start
      ? Math.min(rawFollowEnd, initial.totalSize - 1)
      : rawFollowEnd;
  const follow = await fetchRangeSlice(url, {
    start: need.start,
    end: followEnd,
    maxBytes: sliceLen,
    headers,
    timeoutMs: remainingMs,
    maxRedirects,
  });
  if (!follow?.buffer || follow.buffer.length < 12) return null;

  if (need.kind === "mkv-tracks") {
    const mkvTracks = parseMkvTracksElement(follow.buffer);
    if (!mkvTracks) return null;
    return finalizeProbeResult({
      container: firstParse.container,
      ...mkvTracks,
      runtimeTicks: firstParse.runtimeTicks || mkvTracks.runtimeTicks,
    });
  }

  if (need.kind === "mp4-moov") {
    // Follow-up range might start directly at `moov` or have a small `free`/`skip` box before it
    let pos = 0;
    while (pos + 8 <= follow.buffer.length) {
      const hdr = readBoxHeader(follow.buffer, pos, follow.buffer.length);
      if (!hdr) break;
      if (hdr.type === "moov") {
        const end = hdr.openEnded
          ? follow.buffer.length
          : Math.min(follow.buffer.length, pos + hdr.totalSize);
        return finalizeProbeResult(
          parseMp4MoovBox(follow.buffer, pos, end, need.container || firstParse.container)
        );
      }
      if (hdr.openEnded || pos + hdr.totalSize <= pos) break;
      pos += hdr.totalSize;
    }
    return null;
  }

  if (need.kind === "mp4-tail") {
    // Scan tail slice for a valid `moov` box signature
    const idx = follow.buffer.indexOf("moov", 4, "latin1");
    if (idx >= 4) {
      const start = idx - 4;
      const hdr = readBoxHeader(follow.buffer, start, follow.buffer.length);
      if (hdr && hdr.type === "moov") {
        const end = hdr.openEnded
          ? follow.buffer.length
          : Math.min(follow.buffer.length, start + hdr.totalSize);
        return finalizeProbeResult(
          parseMp4MoovBox(follow.buffer, start, end, need.container || firstParse.container)
        );
      }
    }
  }

  return null;
}
