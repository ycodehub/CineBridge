/**
 * Deterministic 32-hex Jellyfin ID codec and stateless HMAC auth tokens.
 *
 * Zero-database design:
 * - Every IMDb movie, series, season, and episode maps 1-to-1 to a valid 32-char hex UUID
 *   preserving leading zeros in IMDb IDs (e.g. `tt0133093` <-> `10070000001330930000000000000000`).
 * - Access tokens are HMAC-SHA256 derived from `SECRET_TOKEN` so Swiftfin/Streamyfin stay
 *   logged in across NAS container restarts without needing a database.
 */

import crypto from "node:crypto";
import { verifySecretToken } from "../utils.js";

export const LIB_MOVIES_ID = "00000000000000000000000000000001";
export const LIB_SERIES_ID = "00000000000000000000000000000002";

/**
 * Encodes a 1-based library view index into a deterministic 32-char hex ID
 * (`0000...0001`, `0000...0002`, ..., `0000...000a`).
 */
export function encodeLibraryId(index) {
  const n = Math.max(1, Math.min(255, Number.parseInt(index, 10) || 1));
  return n.toString(16).padStart(32, "0");
}

export function isLibraryId(rawId) {
  const id = normalizeGuid(rawId);
  return /^0{30}[0-9a-f]{2}$/.test(id) && id !== "0".repeat(32);
}

/**
 * Deterministic 32-char hex ID for Genres (`50...`) and Persons (`60...`).
 * Prefix `50` and `60` never collide with Library IDs (`00...`) or IMDb items (`10..40`).
 */
export function encodeGenreId(name) {
  const clean = String(name || "").trim().toLowerCase();
  if (!clean) return null;
  const hash = crypto.createHash("sha256").update(`jf-genre|${clean}`).digest("hex").slice(0, 30);
  return `50${hash}`;
}

export function isGenreId(rawId) {
  return /^50[0-9a-f]{30}$/.test(normalizeGuid(rawId));
}

export function encodePersonId(name) {
  const clean = String(name || "").trim().toLowerCase();
  if (!clean) return null;
  const hash = crypto.createHash("sha256").update(`jf-person|${clean}`).digest("hex").slice(0, 30);
  return `60${hash}`;
}

export function isPersonId(rawId) {
  return /^60[0-9a-f]{30}$/.test(normalizeGuid(rawId));
}

const KIND_CODES = {
  movie: "10",
  series: "20",
  season: "30",
  episode: "40",
};

const CODE_TO_KIND = {
  "10": "movie",
  "20": "series",
  "30": "season",
  "40": "episode",
};

export function normalizeGuid(id) {
  return String(id || "")
    .trim()
    .toLowerCase()
    .replace(/-/g, "");
}

export function deriveServerId(addonId, secretToken) {
  return crypto
    .createHash("sha256")
    .update(`jf-server|${addonId}|${secretToken}`)
    .digest("hex")
    .slice(0, 32);
}

export function deriveUserId(username, secretToken) {
  const canonical = normalizeUsernameKey(username) || "admin";
  return crypto
    .createHash("sha256")
    .update(`jf-user|${canonical}|${secretToken}`)
    .digest("hex")
    .slice(0, 32);
}

export function deriveAccessToken(username, secretToken) {
  const canonical = normalizeUsernameKey(username) || "admin";
  return crypto
    .createHmac("sha256", secretToken)
    .update(`jf-token|${canonical}`)
    .digest("hex");
}

/**
 * Validates and cleans a user-supplied Jellyfin profile display name.
 * Allows Unicode letters (e.g. Vietnamese names), digits, spaces, `-`, `_`, `.` (1..32 chars).
 */
export function sanitizeProfileUsername(rawName) {
  if (typeof rawName !== "string") return "";
  const normalized = rawName.normalize("NFC").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > 32) return "";
  // Reject control chars, URL/path delimiters, quotes, or purely dot names
  if (/[\u0000-\u001f\u007f/\\?#@%:<>"'`|]/.test(normalized)) return "";
  if (/^\.+$/.test(normalized)) return "";
  return normalized;
}

export function normalizeUsernameKey(rawName) {
  return sanitizeProfileUsername(rawName).toLowerCase();
}

/**
 * Issues a compact, URL-safe, revocable HMAC-signed per-user access token:
 *   `cb1_<userId32>_<tokenVersion>_<hmac32>`
 */
export function issueProfileAccessToken(userId, tokenVersion, signingKey) {
  const id = normalizeGuid(userId);
  const ver = Math.max(0, Number.parseInt(tokenVersion, 10) || 0);
  const sig = crypto
    .createHmac("sha256", String(signingKey || ""))
    .update(`cb1|${id}|${ver}`)
    .digest("hex")
    .slice(0, 32);
  return `cb1_${id}_${ver}_${sig}`;
}

/**
 * Verifies a `cb1_<userId32>_<tokenVersion>_<hmac32>` token in constant time.
 * Returns `{ userId, tokenVersion }` if valid, else `null`.
 */
export function verifyProfileAccessToken(providedToken, signingKey) {
  if (typeof providedToken !== "string") return null;
  const match = /^cb1_([0-9a-f]{32})_(\d{1,6})_([0-9a-f]{32})$/.exec(providedToken.trim());
  if (!match) return null;
  const userId = match[1];
  const tokenVersion = Number.parseInt(match[2], 10);
  const providedSig = match[3];
  const expectedSig = crypto
    .createHmac("sha256", String(signingKey || ""))
    .update(`cb1|${userId}|${tokenVersion}`)
    .digest("hex")
    .slice(0, 32);
  if (!verifySecretToken(providedSig, expectedSig)) return null;
  return { userId, tokenVersion };
}

/**
 * Hashes a user's optional personal password with Node's built-in salted scrypt.
 */
export function hashUserPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 32).toString("hex");
  return `scrypt:${salt}:${hash}`;
}

/**
 * Verifies a plaintext password against a stored `scrypt:<salt>:<hash>` record in constant time.
 */
export function verifyUserPasswordHash(password, storedHash) {
  if (typeof password !== "string" || typeof storedHash !== "string") return false;
  const parts = storedHash.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 32).toString("hex");
    return verifySecretToken(derived, expectedHex);
  } catch {
    return false;
  }
}

export function verifyAccessToken(providedToken, expectedToken) {
  if (!providedToken || !expectedToken) return false;
  return verifySecretToken(String(providedToken).trim(), expectedToken);
}

/**
 * Encodes an IMDb descriptor into a deterministic 32-char lowercase hex Jellyfin ID.
 * Layout (32 chars):
 *   [0..1]   kind (`10`=movie, `20`=series, `30`=season, `40`=episode)
 *   [2..3]   original IMDb digit length (`07` for `tt0133093`, `08` for `tt34991493`)
 *   [4..15]  12-digit zero-padded numeric IMDb ID
 *   [16..19] `0000` reserved
 *   [20..25] 6-digit zero-padded season number
 *   [26..31] 6-digit zero-padded episode number
 */
export function encodeImdbItemId(kind, imdbId, season = 0, episode = 0) {
  const kindCode = KIND_CODES[kind];
  if (!kindCode) return null;

  const match = /^tt(\d{1,12})$/i.exec(String(imdbId || "").trim());
  if (!match) return null;

  const digits = match[1];
  const lenHex = String(digits.length).padStart(2, "0");
  const numPart = digits.padStart(12, "0");
  const sPart = String(Math.max(0, Number.parseInt(season, 10) || 0))
    .slice(0, 6)
    .padStart(6, "0");
  const ePart = String(Math.max(0, Number.parseInt(episode, 10) || 0))
    .slice(0, 6)
    .padStart(6, "0");

  return `${kindCode}${lenHex}${numPart}0000${sPart}${ePart}`;
}

/**
 * Decodes a 32-char Jellyfin ID back into its IMDb / Library descriptor.
 */
export function decodeJellyfinId(rawId) {
  const id = normalizeGuid(rawId);
  if (id === LIB_MOVIES_ID) return { kind: "library", libraryType: "movie", libraryIndex: 1, id };
  if (id === LIB_SERIES_ID) return { kind: "library", libraryType: "series", libraryIndex: 2, id };
  if (isLibraryId(id)) {
    const idx = Number.parseInt(id.slice(30), 16);
    return { kind: "library", libraryType: "mixed", libraryIndex: idx, id };
  }

  if (!/^\d{32}$/.test(id)) return null;

  const kind = CODE_TO_KIND[id.slice(0, 2)];
  if (!kind) return null;

  const digitLen = Number.parseInt(id.slice(2, 4), 10);
  if (!Number.isFinite(digitLen) || digitLen < 1 || digitLen > 12) return null;

  const rawNum = id.slice(4, 16);
  const digits = rawNum.slice(12 - digitLen);
  const imdbId = `tt${digits}`;
  const season = Number.parseInt(id.slice(20, 26), 10) || 0;
  const episode = Number.parseInt(id.slice(26, 32), 10) || 0;

  return {
    kind,
    id,
    imdbId,
    season,
    episode,
    stremioType: kind === "movie" ? "movie" : "series",
    stremioId: kind === "episode" ? `${imdbId}:${season}:${episode}` : imdbId,
  };
}

export function mediaSourceIdFor(itemId, infoHash, fileIdx, cfgKey = "") {
  const input = cfgKey
    ? `ms|${itemId}|${infoHash}|${fileIdx ?? "auto"}|${cfgKey}`
    : `ms|${itemId}|${infoHash}|${fileIdx ?? "auto"}`;
  return crypto
    .createHash("sha256")
    .update(input)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Extracts Jellyfin / Emby access token from standard headers or query parameters.
 */
export function extractJellyfinToken(req, searchParams) {
  const authHeader =
    req.headers["authorization"] ||
    req.headers["x-emby-authorization"] ||
    "";
  if (typeof authHeader === "string" && authHeader) {
    const tokenMatch = /Token\s*=\s*"?([^",\s]+)"?/i.exec(authHeader);
    if (tokenMatch) return tokenMatch[1].trim();
  }

  const embyToken = req.headers["x-emby-token"] || req.headers["x-mediabrowser-token"];
  if (typeof embyToken === "string" && embyToken.trim()) {
    return embyToken.trim();
  }

  for (const [k, v] of searchParams.entries()) {
    const lower = k.toLowerCase();
    if ((lower === "api_key" || lower === "apikey" || lower === "token") && v.trim()) {
      return v.trim();
    }
  }

  return "";
}
