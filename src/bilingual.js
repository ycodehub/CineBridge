/**
 * On-demand Bilingual Subtitle Merger (SRT / WebVTT -> clean UTF-8 SRT).
 *
 * Uses Smart Snap + Event-Sweep timeline fusion:
 * - Parses both SRT and WebVTT cleanly (handles UTF-8 BOM, CRLF, optional raw gzip).
 * - Strips ASS override blocks ({\an8}) and malformed HTML tags so iOS players
 *   (Reelo, Vidi, AVPlayer, Infuse, Outplayer, VLC) never render raw markup.
 * - Snaps near-aligned start/end timestamps (<= 350ms) across the two languages
 *   so lines appear and disappear smoothly together without 0.2s flicker slices.
 * - Merges active intervals cleanly in chosen vertical order (top line / bottom line),
 *   dropping micro-slices (< 120ms) and coalescing identical adjacent intervals.
 * - Graceful fallback: if one remote file fails to fetch/parse, returns the other
 *   valid track instead of returning an error to the player.
 */

import zlib from "node:zlib";

const TIME_LINE_RE =
  /^\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{1,3})/;

function toMs(h, m, s, ms) {
  const hours = h ? Number.parseInt(h, 10) : 0;
  const mins = Number.parseInt(m, 10);
  const secs = Number.parseInt(s, 10);
  const millis = Number.parseInt(String(ms).padEnd(3, "0").slice(0, 3), 10);
  return ((hours * 60 + mins) * 60 + secs) * 1000 + millis;
}

export function formatSrtTime(totalMs) {
  const clamped = Math.max(0, Math.round(totalMs));
  const ms = clamped % 1000;
  const totalSec = Math.floor(clamped / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return (
    String(h).padStart(2, "0") +
    ":" +
    String(m).padStart(2, "0") +
    ":" +
    String(s).padStart(2, "0") +
    "," +
    String(ms).padStart(3, "0")
  );
}

function cleanCueText(rawLines, { preserveLineBreaks = false } = {}) {
  const cleaned = rawLines
    .map((line) =>
      String(line || "")
        .replace(/\{\\[^}]*\}/g, "") // Strip ASS tags like {\an8}
        .replace(/<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}>/g, "") // Strip WebVTT inline karaoke timestamps
        .replace(/<\/?(?:font|b|i|u|c|v|ruby|rt|span|div)[^>]*>/gi, "") // Strip HTML/VTT styling tags
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter(Boolean);
  return (preserveLineBreaks ? cleaned.join("\n") : cleaned.join(" ")).trim();
}

/**
 * Parses an SRT or WebVTT string into normalized `{ start, end, text }` cues sorted by start time.
 */
export function parseSubtitleText(rawText, { preserveLineBreaks = false } = {}) {
  if (!rawText || typeof rawText !== "string") return [];
  const normalized = rawText
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");

  // Reject ASS/SSA scripts and HTML error pages cleanly so fallback triggers
  if (/^\s*\[Script Info\]/i.test(normalized) || /^\s*<(?:!doctype|html)\b/i.test(normalized)) {
    return [];
  }

  // Split on blank lines even when fan-made SRT files contain trailing spaces/tabs on separator lines
  const blocks = normalized.split(/\n[ \t]*\n+/);
  const cues = [];

  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trimEnd());
    if (!lines.length) continue;

    // Skip WEBVTT header / NOTE / STYLE blocks
    const firstTrim = lines[0].trim();
    if (/^(WEBVTT|NOTE\b|STYLE\b|REGION\b)/i.test(firstTrim)) continue;

    let timeLineIdx = -1;
    let timeMatch = null;
    for (let i = 0; i < Math.min(lines.length, 3); i++) {
      const m = TIME_LINE_RE.exec(lines[i]);
      if (m) {
        timeLineIdx = i;
        timeMatch = m;
        break;
      }
    }
    if (timeLineIdx === -1 || !timeMatch) continue;

    const start = toMs(timeMatch[1], timeMatch[2], timeMatch[3], timeMatch[4]);
    const end = toMs(timeMatch[5], timeMatch[6], timeMatch[7], timeMatch[8]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

    const text = cleanCueText(lines.slice(timeLineIdx + 1), { preserveLineBreaks });
    if (!text) continue;

    cues.push({ start, end, text });
  }

  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  return cues;
}

/**
 * Snaps secondary cues' start/end timestamps to primary cues when within `snapMs`
 * to prevent short 100-350ms flicker slices at line transitions.
 */
function snapSecondaryToPrimary(primaryCues, secondaryCues, snapMs = 350) {
  if (!primaryCues.length || !secondaryCues.length) {
    return secondaryCues.map((c) => ({ ...c }));
  }

  let pIdx = 0;
  return secondaryCues.map((sec) => {
    while (pIdx < primaryCues.length - 1 && primaryCues[pIdx].end + snapMs < sec.start) {
      pIdx += 1;
    }

    let start = sec.start;
    let end = sec.end;

    // Inspect nearby primary cues within window
    for (let i = pIdx; i < primaryCues.length; i++) {
      const p = primaryCues[i];
      if (p.start > sec.end + snapMs) break;

      if (Math.abs(p.start - start) <= snapMs) {
        start = p.start;
      }
      if (Math.abs(p.end - end) <= snapMs) {
        end = p.end;
      }
    }

    if (end <= start) {
      start = sec.start;
      end = sec.end;
    }
    return { start, end, text: sec.text };
  });
}

function createActiveCollector(cues) {
  // Pre-compute prefix max end so we can safely advance the sliding pointer even with overlapping cues
  const maxEndPrefix = new Array(cues.length);
  let maxEnd = 0;
  for (let i = 0; i < cues.length; i++) {
    if (cues[i].end > maxEnd) maxEnd = cues[i].end;
    maxEndPrefix[i] = maxEnd;
  }
  let ptr = 0;

  return (midTime) => {
    while (ptr < cues.length && maxEndPrefix[ptr] <= midTime) {
      ptr += 1;
    }
    const parts = [];
    for (let i = ptr; i < cues.length; i++) {
      const c = cues[i];
      if (c.start > midTime) break;
      if (c.end > midTime) {
        const flat = c.text.replace(/\n+/g, " ").trim();
        if (flat && !parts.includes(flat)) parts.push(flat);
      }
    }
    return parts.join(" ");
  };
}

function formatBottomLine(text, style = "plain") {
  if (!text) return "";
  if (style === "italic") return `<i>${text}</i>`;
  if (style === "gold") return `<font color="#FFE082">${text}</font>`;
  if (style === "gold-italic") return `<font color="#FFE082"><i>${text}</i></font>`;
  return text;
}

/**
 * Merges two cue tracks into a single clean SRT string with `topCues` placed above `bottomCues`.
 * Optionally styles the bottom line (`plain` | `italic` | `gold` | `gold-italic`) for effortless reading.
 */
export function mergeCueTracksToSrt(
  topCues,
  bottomCues,
  { snapMs = 350, minSliceMs = 120, style = "plain" } = {}
) {
  const safeTop = Array.isArray(topCues) ? topCues : [];
  const safeBottom = Array.isArray(bottomCues) ? bottomCues : [];

  if (safeTop.length === 0 && safeBottom.length === 0) return "";
  if (safeTop.length === 0) {
    return cuesToSrt(
      safeBottom.map((c) => ({ ...c, text: formatBottomLine(c.text.replace(/\n+/g, " ").trim(), style) }))
    );
  }
  if (safeBottom.length === 0) return cuesToSrt(safeTop);

  const snappedBottom = snapSecondaryToPrimary(safeTop, safeBottom, snapMs);
  snappedBottom.sort((a, b) => a.start - b.start || a.end - b.end);

  // Collect all sorted unique time boundaries
  const boundarySet = new Set();
  for (const c of safeTop) {
    boundarySet.add(c.start);
    boundarySet.add(c.end);
  }
  for (const c of snappedBottom) {
    boundarySet.add(c.start);
    boundarySet.add(c.end);
  }
  const boundaries = [...boundarySet].sort((a, b) => a - b);

  const collectTop = createActiveCollector(safeTop);
  const collectBottom = createActiveCollector(snappedBottom);

  const merged = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const segStart = boundaries[i];
    const segEnd = boundaries[i + 1];
    if (segEnd - segStart < minSliceMs) continue;

    const mid = (segStart + segEnd) / 2;
    const topText = collectTop(mid);
    const rawBottomText = collectBottom(mid);

    if (!topText && !rawBottomText) continue;

    const styledBottom = rawBottomText ? formatBottomLine(rawBottomText, style) : "";
    const combinedText =
      topText && styledBottom ? `${topText}\n${styledBottom}` : topText || styledBottom;

    const prev = merged[merged.length - 1];
    if (prev && prev.text === combinedText && segStart - prev.end <= 50) {
      prev.end = segEnd;
    } else {
      merged.push({ start: segStart, end: segEnd, text: combinedText });
    }
  }

  return cuesToSrt(merged);
}

export function cuesToSrt(cues) {
  const out = [];
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    out.push(`${i + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}`);
  }
  return out.join("\n\n") + (out.length ? "\n" : "");
}

export const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024; // 5 MB safety cap against oversized/gzip-bomb subtitle payloads

async function readBoundedResponseBuffer(res, maxBytes = MAX_SUBTITLE_BYTES) {
  const declaredLen = Number.parseInt(res.headers.get("content-length") || "", 10);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    try {
      await res.body?.cancel?.();
    } catch {}
    throw new Error(`Subtitle payload too large (${declaredLen} bytes > ${maxBytes})`);
  }

  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Subtitle payload too large (${buf.length} bytes > ${maxBytes})`);
    }
    return buf;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        throw new Error(`Subtitle payload exceeded ${maxBytes} bytes limit`);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return Buffer.concat(chunks, total);
}

/**
 * Downloads a subtitle URL safely (auto-decompressing raw `.gz` payloads with strict size caps).
 */
async function downloadSubtitleText(
  url,
  { timeoutMs = 4500, userAgent = "Mozilla/5.0", maxBytes = MAX_SUBTITLE_BYTES } = {}
) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        accept: "text/plain, application/x-subrip, text/vtt, */*",
        "user-agent": userAgent,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.ok) {
      const buf = await readBoundedResponseBuffer(res, maxBytes);
      // Handle raw gzipped `.srt.gz` if upstream forgot Content-Encoding header (capped against gzip bombs)
      if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
        return zlib.gunzipSync(buf, { maxOutputLength: maxBytes }).toString("utf8");
      }
      return buf.toString("utf8");
    }

    lastErr = new Error(`HTTP ${res.status} fetching subtitle`);
    // Retry once quickly on transient 5xx (e.g. Cloudflare 520 on subs5.strem.io)
    if (res.status >= 500 && attempt === 0) {
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    throw lastErr;
  }
  throw lastErr;
}

/**
 * Downloads and normalizes a single subtitle track (SRT / WebVTT / raw gzip)
 * into clean UTF-8 SRT. If the primary URL fails or returns invalid/empty/ASS/HTML content,
 * automatically falls back through `fallbackUrls` of the same language so iOS players
 * never receive a broken or NULL subtitle payload.
 */
export async function fetchCleanSingleSrt({
  url,
  fallbackUrls = [],
  timeoutMs = 5000,
  userAgent = "Mozilla/5.0",
}) {
  const candidates = [url, ...(Array.isArray(fallbackUrls) ? fallbackUrls : [])].filter(Boolean);
  let lastError = null;

  for (const candidateUrl of candidates) {
    try {
      const raw = await downloadSubtitleText(candidateUrl, { timeoutMs, userAgent });
      const cues = parseSubtitleText(raw, { preserveLineBreaks: true });
      if (cues.length > 0) {
        return cuesToSrt(cues);
      }
      lastError = new Error("Empty or unsupported subtitle format");
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError || new Error("No valid subtitle candidate available");
}

async function fetchFirstValidCues(urls, { timeoutMs, userAgent }) {
  for (const url of urls.filter(Boolean)) {
    try {
      const raw = await downloadSubtitleText(url, { timeoutMs, userAgent });
      const cues = parseSubtitleText(raw);
      if (cues.length > 0) return cues;
    } catch {
      // Try next candidate
    }
  }
  return [];
}

/**
 * Fetches two subtitle tracks in parallel and fuses them into a single UTF-8 SRT file.
 * Automatically tries per-language fallback URLs if a primary track fails or is ASS/empty,
 * and falls back gracefully to whichever track succeeds if one language has no valid source.
 */
export async function fetchAndMergeBilingualSrt({
  topUrl,
  bottomUrl,
  fallbackTopUrls = [],
  fallbackBottomUrls = [],
  style = "plain",
  timeoutMs = 5000,
  userAgent = "Mozilla/5.0",
}) {
  const [topCues, bottomCues] = await Promise.all([
    fetchFirstValidCues([topUrl, ...fallbackTopUrls], { timeoutMs, userAgent }),
    fetchFirstValidCues([bottomUrl, ...fallbackBottomUrls], { timeoutMs, userAgent }),
  ]);

  if (topCues.length === 0 && bottomCues.length === 0) {
    throw new Error("Both subtitle sources failed or returned empty cues");
  }

  return mergeCueTracksToSrt(topCues, bottomCues, { style });
}
