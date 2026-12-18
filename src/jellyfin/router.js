/**
 * Lightweight Jellyfin 10.10 Virtual Server Router mounted at:
 *   /jf/...
 *   /jf/cfg:<params>/...
 *
 * Allows native App Store Jellyfin clients (Swiftfin, Streamyfin, Infuse Direct Mode)
 * to browse catalogs, search, pick stream versions (4K/1080p/Fast), direct-play from
 * self-hosted `stremio/server`, and select clean monolingual + bilingual (`EN+VI`/`VI+EN`)
 * external SRT subtitles — completely independent from Reelo/Stremio routes.
 */

import {
  LIB_MOVIES_ID,
  LIB_SERIES_ID,
  decodeJellyfinId,
  deriveAccessToken,
  deriveServerId,
  deriveUserId,
  encodeGenreId,
  encodeImdbItemId,
  extractJellyfinToken,
  hashUserPassword,
  isGenreId,
  isPersonId,
  issueProfileAccessToken,
  mediaSourceIdFor,
  normalizeGuid,
  sanitizeProfileUsername,
  verifyAccessToken,
  verifyProfileAccessToken,
  verifyUserPasswordHash,
} from "./ids.js";
import { JellyfinMetadataStore } from "./metadata.js";
import {
  buildEpisodeDto,
  buildGenreDto,
  buildLibraryViewDto,
  buildMediaSourceDto,
  buildMovieOrSeriesDto,
  buildPersonDto,
  buildPublicSystemInfo,
  buildSeasonDto,
  buildSystemInfo,
  buildUserDto,
  buildYearDto,
  parseRuntimeToTicks,
} from "./dto.js";
import { parseConfigSegment } from "../presets.js";
import { filterAndSortStreamItems } from "../formatter.js";
import { extractReleaseProfile, isBilingualAutoSetting } from "../upstream.js";
import { probeMediaBuffer, probeMediaUrl } from "../mediaProbe.js";
import {
  SingleFlightCache,
  normalizeLang,
  normalizePeerSources,
  resolveAddonPublicBase,
  sanitizeStreamFilename,
  verifySecretToken,
} from "../utils.js";

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function parseOptionalInt(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number.parseInt(String(raw), 10);
  return Number.isFinite(n) ? n : null;
}

function getQueryParam(searchParams, name) {
  const lower = name.toLowerCase();
  for (const [k, v] of searchParams.entries()) {
    if (k.toLowerCase() === lower) return v;
  }
  return "";
}

function getQueryInt(searchParams, name, fallback) {
  const raw = getQueryParam(searchParams, name);
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function readJsonBody(req, maxBytes = 1_048_576) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function buildCompactMediaSourceName(entry) {
  const m = entry.meta;
  if (!m) return entry.name || "Direct Stream";
  const parts = [
    m.resLabel || "HD",
    m.hdrTags?.join(" ") || "",
    m.sourceLabel || "",
    m.videoCodec || "",
    m.audio || "",
    m.sizeLabel || "",
    m.seeders !== null ? `${m.seeders} seeds` : "",
  ].filter(Boolean);
  return parts.join(" · ");
}

function pickBestAudioStreamByLang(audioStreams, targetLang) {
  if (!Array.isArray(audioStreams) || audioStreams.length === 0 || !targetLang) return null;
  const normTarget = normalizeLang(targetLang);
  if (!normTarget || normTarget === "und") return null;

  const matches = audioStreams.filter((s) => normalizeLang(s.Language) === normTarget);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];

  // Prefer main (non-commentary) tracks over commentary tracks
  const nonCommentary = matches.filter(
    (s) => !/\bcommentary\b/i.test(`${s.Title || ""} ${s.DisplayTitle || ""}`)
  );
  return nonCommentary[0] || matches[0];
}

function isPrivateOrLoopbackIp(ip) {
  const raw = String(ip || "").replace(/^::ffff:/i, "").trim();
  if (!raw) return true;
  if (raw === "::1" || raw === "localhost" || raw.startsWith("127.")) return true;
  if (raw.startsWith("10.") || raw.startsWith("192.168.")) return true;
  const m172 = /^172\.(\d{1,3})\./.exec(raw);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return /^f[cd][0-9a-f]{2}:/i.test(raw);
}

function extractClientIp(req) {
  const remoteIp = String(req.socket?.remoteAddress || "").trim();
  if (isPrivateOrLoopbackIp(remoteIp)) {
    const xff = req.headers["x-forwarded-for"];
    const firstXff = (Array.isArray(xff) ? xff[0] : String(xff || ""))
      .split(",")[0]
      .trim()
      .slice(0, 64);
    if (firstXff) return firstXff;
    const xReal = String(req.headers["x-real-ip"] || "").trim().slice(0, 64);
    if (xReal) return xReal;
  }
  return (remoteIp || "unknown").slice(0, 64);
}

function stampUrlApiKey(urlStr, encodedApiKey) {
  if (!urlStr || typeof urlStr !== "string" || !encodedApiKey) return urlStr;
  return urlStr.replace(/([?&]api_key=)[^&]*/i, (_, prefix) => `${prefix}${encodedApiKey}`);
}

function raceWithTimeout(promise, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), Math.max(100, timeoutMs));
    timer.unref?.();
    Promise.resolve(promise)
      .then((val) => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch(() => {
        clearTimeout(timer);
        resolve(null);
      });
  });
}

export class JellyfinRouter {
  constructor(config, { stremioClient, upstream, logger = console }) {
    this.config = config;
    this.stremioClient = stremioClient;
    this.upstream = upstream;
    this.logger = logger;

    this.username = sanitizeProfileUsername(config.jellyfinUsername || "admin") || "admin";
    this.password = config.jellyfinPassword || config.secretToken;
    this.isAdmin = Boolean(config.jellyfinIsAdmin);
    this.serverId = deriveServerId(config.addonId, config.secretToken);
    this.userId = deriveUserId(this.username, config.secretToken);
    this.accessToken = deriveAccessToken(this.username, this.password);
    this.tokenSigningKey = `${this.password}|${config.secretToken}`;

    this.metadata = new JellyfinMetadataStore(config, logger);
    // Maps msid -> resolved torrent & subtitle entries (TTL 6h)
    this.mediaSourceCache = new SingleFlightCache(21_600_000, 3000);
    // Maps itemId -> actual runtimeTicks for accurate progress percentage calculation
    this.runtimeCache = new SingleFlightCache(21_600_000, 3000);
    // Cache of built MediaSources per item+cfg (TTL 5m) so Detail -> Play & Next-Ep Pre-warm are instant
    this.itemSourcesCache = new SingleFlightCache(300_000, 500);
    // Tracks recently pre-warmed next episodes so we pre-warm each episode at most once
    this.prewarmedNextEp = new SingleFlightCache(1_800_000, 200);
    // Caches real probed MKV/MP4 container tracks per source (TTL 6h) with single-flight dedupe
    this.mediaProbeCache = new SingleFlightCache(21_600_000, 2000);
    // Short cooldown (60s) after a failed/timed-out probe so cold torrents never stall repeat requests
    this.probeFailCooldown = new SingleFlightCache(60_000, 2000);
    // Bounded per-IP brute-force protection for /Users/AuthenticateByName (10 failures / 5 min)
    this.authFailures = new Map();
    this.authRateLimitMax = Number(config.jellyfinAuthMaxAttempts) || 10;
    this.authRateLimitWindowMs = Number(config.jellyfinAuthWindowMs) || 300_000;
  }

  _checkAuthRateLimit(clientIp) {
    const now = Date.now();
    const entry = this.authFailures.get(clientIp);
    if (!entry) return { blocked: false, retryAfterSec: 0 };
    if (now >= entry.resetAt) {
      this.authFailures.delete(clientIp);
      return { blocked: false, retryAfterSec: 0 };
    }
    if (entry.count >= this.authRateLimitMax) {
      return {
        blocked: true,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  _recordAuthFailure(clientIp) {
    const now = Date.now();
    const prev = this.authFailures.get(clientIp);
    let next;
    if (prev && now < prev.resetAt) {
      next = { count: prev.count + 1, resetAt: prev.resetAt };
    } else {
      next = { count: 1, resetAt: now + this.authRateLimitWindowMs };
    }
    if (this.authFailures.has(clientIp)) {
      this.authFailures.delete(clientIp);
    } else if (this.authFailures.size >= 1000) {
      const oldest = this.authFailures.keys().next().value;
      if (oldest !== undefined) this.authFailures.delete(oldest);
    }
    this.authFailures.set(clientIp, next);
  }

  _clearAuthFailure(clientIp) {
    this.authFailures.delete(clientIp);
  }

  get serverName() {
    return this.config.jellyfinServerName || this.config.addonName || "CineBridge";
  }

  clearResolvedCaches({ catalogChanged = false, backendChanged = false, addonsChanged = false } = {}) {
    this.itemSourcesCache.store.clear();
    this.prewarmedNextEp.store.clear();
    if (backendChanged || addonsChanged) {
      this.mediaSourceCache.store.clear();
      this.mediaProbeCache.store.clear();
      this.probeFailCooldown.store.clear();
    }
    if (catalogChanged) {
      this.metadata.clearCatalogCaches();
    }
  }

  /**
   * Silently pre-warms torrent & subtitle metadata (JSON only, zero torrent downloading)
   * for the next unwatched episode when the viewer reaches >= 80% of the current episode.
   */
  async _prewarmNextEpisode({
    imdbId,
    season,
    episode,
    prefs,
    cfgKey,
    jfPublicBase,
    addonPublicBase,
    userId = null,
  }) {
    try {
      const next = await this.metadata.findNextUnwatchedEpisode(imdbId, season, episode, userId);
      if (!next || !next.episodeId) return;
      const nextDec = decodeJellyfinId(next.episodeId);
      if (!nextDec || nextDec.kind !== "episode") return;

      const runtimeTicks = parseRuntimeToTicks(next.video?.runtime || next.meta?.runtime, 48);
      await this._resolveMediaSourcesForItem({
        decoded: nextDec,
        runtimeTicks,
        prefs,
        cfgKey,
        jfPublicBase,
        addonPublicBase,
      });
      if (this.config.logLevel !== "silent") {
        this.logger.info?.(
          `[jellyfin-prewarm] ready ${nextDec.stremioId} (next after S${season}E${episode})`
        );
      }
    } catch {
      // Best-effort background optimization; never disrupt active playback
    }
  }

  _issueTokenForProfile(profile) {
    if (!profile) return this.accessToken;
    if (profile.isPrimary && (Number(profile.tokenVersion) || 0) === 0) {
      return this.accessToken;
    }
    return issueProfileAccessToken(profile.id, profile.tokenVersion || 0, this.tokenSigningKey);
  }

  _verifyPasswordForProfile(profile, candidatePassword) {
    if (typeof candidatePassword !== "string" || !candidatePassword) return false;
    if (profile?.passwordHash) {
      return verifyUserPasswordHash(candidatePassword, profile.passwordHash);
    }
    return verifySecretToken(candidatePassword, this.password);
  }

  async _buildUserDtoForProfile(profile) {
    const target = profile || this.metadata.getProfileById(this.userId);
    const views = await this.metadata.getLibraryViews();
    const defaultOrderedViews = views.map((v) => v.id);
    const userConfig = this.metadata.getUserConfig(defaultOrderedViews, target.id);
    return buildUserDto({
      userId: target.id,
      username: target.username,
      serverId: this.serverId,
      isAdmin: Boolean(target.isAdmin),
      userConfig,
      orderedViews: defaultOrderedViews,
      lastLoginDate: target.lastLoginAt || target.createdAt,
    });
  }

  _buildSessionDto(profile = null) {
    const target = profile || this.metadata.getProfileById(this.userId);
    const uid = target?.id || this.userId;
    const uname = target?.username || this.username;
    return {
      Id: uid,
      UserId: uid,
      UserName: uname,
      Client: "Swiftfin",
      ApplicationVersion: "1.0.0",
      DeviceName: "iOS",
      DeviceId: uid,
      ServerId: this.serverId,
      IsActive: true,
      LastActivityDate: new Date().toISOString(),
      SupportsMediaControl: false,
      SupportsRemoteControl: false,
      PlayState: { CanSeek: true, IsPaused: false, IsMuted: false },
      Capabilities: {
        PlayableMediaTypes: ["Video"],
        SupportedCommands: [],
        SupportsMediaControl: false,
      },
    };
  }

  listProfiles() {
    return this.metadata.listProfileSummaries();
  }

  createProfileByAdmin(rawUsername) {
    const cleanName = sanitizeProfileUsername(rawUsername);
    if (!cleanName) {
      return { ok: false, error: "Invalid username (use 1-32 characters without / \\ ? # @ % :)" };
    }
    const existing = this.metadata.getProfileByUsername(cleanName);
    if (existing) {
      return { ok: false, error: `Profile "${existing.username}" already exists.` };
    }
    const maxProfiles = Math.max(1, Number(this.config.jellyfinMaxProfiles) || 25);
    if (this.metadata.listProfiles().length >= maxProfiles) {
      return { ok: false, error: `Maximum profile limit reached (${maxProfiles}).` };
    }
    const created = this.metadata.createProfile(cleanName);
    return { ok: true, profile: created };
  }

  resetProfilePasswordByAdmin(targetUserId) {
    const profile = this.metadata.getProfileById(targetUserId);
    if (!profile) return { ok: false, error: "Profile not found" };
    this.metadata.setProfilePasswordHash(profile.id, "", { bumpTokenVersion: true });
    return { ok: true };
  }

  deleteProfileByAdmin(targetUserId) {
    const profile = this.metadata.getProfileById(targetUserId);
    if (!profile) return { ok: false, error: "Profile not found" };
    if (profile.isPrimary) {
      return { ok: false, error: "Cannot delete the primary server profile." };
    }
    this.metadata.deleteProfile(profile.id);
    return { ok: true };
  }

  /**
   * Computes `DefaultSubtitleStreamIndex` / `DefaultAudioStreamIndex` on cloned MediaSources
   * without mutating cached DTOs, honoring per-user preferences and stamping the requesting
   * user's own `api_key` so tokens are never leaked across profiles.
   */
  _applyStreamPreferences(
    mediaSources,
    {
      requestedSubIndex = null,
      requestedAudioIndex = null,
      prefs = null,
      rememberedAudio = null,
      userId = null,
      userApiKey = "",
    } = {}
  ) {
    if (!Array.isArray(mediaSources) || mediaSources.length === 0) return [];
    const userCfg = this.metadata.getUserConfig(undefined, userId);
    const subMode = String(userCfg.SubtitleMode || "Default").toLowerCase();
    const prefSubLang = userCfg.SubtitleLanguagePreference
      ? normalizeLang(userCfg.SubtitleLanguagePreference)
      : "";
    const biAuto = prefs?.bilingualAuto || "none";

    const playDefaultAudio = userCfg.PlayDefaultAudioTrack !== false;
    const rememberAudio = userCfg.RememberAudioSelections !== false;
    const userPrefAudioLang = userCfg.AudioLanguagePreference
      ? normalizeLang(userCfg.AudioLanguagePreference)
      : "";
    const rawCfgAudioLang = String(prefs?.preferredAudioLang || "").trim().toLowerCase();
    const cfgPrefAudioLang =
      rawCfgAudioLang && rawCfgAudioLang !== "default" && rawCfgAudioLang !== "auto"
        ? normalizeLang(rawCfgAudioLang)
        : "";
    const encodedUserKey = encodeURIComponent(userApiKey || this.accessToken);

    return mediaSources.map((ms) => {
      const streams = Array.isArray(ms.MediaStreams) ? ms.MediaStreams : [];
      const subStreams = streams.filter((s) => s.Type === "Subtitle");
      const audioStreams = streams.filter((s) => s.Type === "Audio");

      let chosenSubIdx = -1;
      const isBiTitle = (s) => /^[A-Z]{2,3}\+[A-Z]{2,3}\b/.test(String(s.DisplayTitle || s.Title || ""));

      if (requestedSubIndex !== null) {
        if (requestedSubIndex === -1 || subStreams.some((s) => s.Index === requestedSubIndex)) {
          chosenSubIdx = requestedSubIndex;
        }
      } else if (subMode === "none") {
        chosenSubIdx = -1;
      } else if (isBilingualAutoSetting(biAuto)) {
        // Bilingual auto-select (falls back to matching monolingual if bilingual was turned off)
        const biTrack = subStreams.find(isBiTitle);
        if (biTrack) {
          chosenSubIdx = biTrack.Index;
        } else {
          const fbIso =
            biAuto === "vi"
              ? "vie"
              : biAuto === "en"
                ? "eng"
                : biAuto === "bi-l1"
                  ? normalizeLang(prefs?.subLangs?.[0] || "eng")
                  : normalizeLang(prefs?.subLangs?.[1] || prefs?.subLangs?.[0] || "eng");
          const fbTrack = subStreams.find((s) => normalizeLang(s.Language) === fbIso);
          if (fbTrack) chosenSubIdx = fbTrack.Index;
        }
      } else if (/^[a-z]{3}$/.test(biAuto)) {
        // Monolingual auto-select on Swiftfin for any configured ISO 639-2 language
        const monoTrack = subStreams.find(
          (s) => normalizeLang(s.Language) === biAuto && !isBiTitle(s)
        );
        if (monoTrack) chosenSubIdx = monoTrack.Index;
      } else if (prefSubLang && prefSubLang !== "und") {
        const langTrack = subStreams.find(
          (s) => normalizeLang(s.Language) === prefSubLang
        );
        if (langTrack) chosenSubIdx = langTrack.Index;
      } else if (subMode === "always" && subStreams.length > 0) {
        chosenSubIdx = subStreams[0].Index;
      }

      // Audio stream selection in canonical priority order
      let chosenAudioIdx = ms.DefaultAudioStreamIndex ?? 1;
      if (audioStreams.length > 0) {
        let picked = null;

        // 1. Explicit client selection from PlaybackInfo
        if (requestedAudioIndex !== null) {
          picked = audioStreams.find((s) => s.Index === requestedAudioIndex) || null;
        }

        // 2. Remembered selection for this item or parent series (when enabled)
        if (!picked && rememberAudio && rememberedAudio) {
          const itemMem = rememberedAudio.item;
          if (itemMem) {
            if (
              itemMem.mediaSourceId &&
              itemMem.mediaSourceId === ms.Id &&
              Number.isInteger(itemMem.audioIndex)
            ) {
              picked = audioStreams.find((s) => s.Index === itemMem.audioIndex) || null;
            }
            if (!picked && itemMem.language) {
              picked = pickBestAudioStreamByLang(audioStreams, itemMem.language);
            }
          }
          if (!picked && rememberedAudio.series?.language) {
            picked = pickBestAudioStreamByLang(audioStreams, rememberedAudio.series.language);
          }
        }

        // 3. Jellyfin User.Configuration.AudioLanguagePreference (when PlayDefaultAudioTrack is false)
        if (!picked && !playDefaultAudio && userPrefAudioLang && userPrefAudioLang !== "und") {
          picked = pickBestAudioStreamByLang(audioStreams, userPrefAudioLang);
        }

        // 4. CineBridge preferred audio language (configured in /configure, cfg:audioLang, or .env)
        if (!picked && cfgPrefAudioLang && cfgPrefAudioLang !== "und") {
          picked = pickBestAudioStreamByLang(audioStreams, cfgPrefAudioLang);
        }

        // 5. Container default audio track (or User.Configuration tie-breaker when none marked default)
        if (!picked) {
          picked = audioStreams.find((s) => s.IsDefault) || null;
        }
        if (!picked && userPrefAudioLang && userPrefAudioLang !== "und") {
          picked = pickBestAudioStreamByLang(audioStreams, userPrefAudioLang);
        }
        if (!picked) {
          picked = audioStreams[0];
        }

        chosenAudioIdx = picked.Index;
      }

      return {
        ...ms,
        Path: stampUrlApiKey(ms.Path, encodedUserKey),
        DirectStreamUrl: stampUrlApiKey(ms.DirectStreamUrl, encodedUserKey),
        DefaultAudioStreamIndex: chosenAudioIdx,
        DefaultSubtitleStreamIndex: chosenSubIdx,
        MediaStreams: streams.map((s) => {
          if (s.Type === "Subtitle") {
            return {
              ...s,
              IsDefault: s.Index === chosenSubIdx,
              DeliveryUrl: s.DeliveryUrl
                ? stampUrlApiKey(s.DeliveryUrl, encodedUserKey)
                : s.DeliveryUrl,
            };
          }
          if (s.Type === "Audio") {
            return { ...s, IsDefault: s.Index === chosenAudioIdx };
          }
          return s;
        }),
      };
    });
  }

  async _buildItemsByIds(rawIds, limit = 50, userId = null) {
    const items = [];
    for (const rawId of rawIds.slice(0, limit)) {
      const id = normalizeGuid(rawId);
      if (!id) continue;
      if (isGenreId(id)) {
        const gName = this.metadata.getGenreNameById(id);
        if (gName) items.push(buildGenreDto({ id, name: gName, serverId: this.serverId }));
        continue;
      }
      if (isPersonId(id)) {
        const person = this.metadata.getPersonById(id);
        if (person) {
          items.push(
            buildPersonDto({
              id: person.id,
              name: person.name,
              role: person.role,
              photo: person.photo,
              serverId: this.serverId,
            })
          );
        }
        continue;
      }

      const dec = decodeJellyfinId(id);
      if (!dec) continue;
      if (dec.kind === "library") {
        const view = await this.metadata.getViewById(dec.id);
        items.push(
          buildLibraryViewDto({
            id: dec.id,
            name: view?.name || (dec.libraryType === "movie" ? "Movies" : "TV Shows"),
            collectionType:
              view?.collectionType || (dec.libraryType === "movie" ? "movies" : "tvshows"),
            serverId: this.serverId,
          })
        );
      } else if (dec.kind === "movie" || dec.kind === "series") {
        const meta = await this.metadata.fetchMeta(dec.kind, dec.imdbId);
        if (meta) {
          const dto = buildMovieOrSeriesDto({
            meta,
            type: dec.kind,
            serverId: this.serverId,
            metadataStore: this.metadata,
            userId,
          });
          if (dto) items.push(dto);
        }
      } else if (dec.kind === "season") {
        const meta = await this.metadata.fetchMeta("series", dec.imdbId);
        if (meta) {
          const epCount = (meta.videos || []).filter((v) => Number(v.season) === dec.season).length;
          const dto = buildSeasonDto({
            seriesMeta: meta,
            seasonNumber: dec.season,
            episodeCount: epCount,
            serverId: this.serverId,
            metadataStore: this.metadata,
            userId,
          });
          if (dto) items.push(dto);
        }
      } else if (dec.kind === "episode") {
        const meta = await this.metadata.fetchMeta("series", dec.imdbId);
        const video = meta?.videos?.find(
          (v) =>
            Number(v.season) === dec.season &&
            Number(v.episode ?? v.number) === dec.episode
        );
        if (meta && video) {
          const dto = buildEpisodeDto({
            seriesMeta: meta,
            video,
            serverId: this.serverId,
            metadataStore: this.metadata,
            userId,
          });
          if (dto) items.push(dto);
        }
      }
    }
    return items;
  }

  _applyClientFiltersAndSort(items, searchParams) {
    let list = Array.isArray(items) ? items.slice() : [];

    const yearsParam = getQueryParam(searchParams, "Years");
    if (yearsParam) {
      const wantedYears = new Set(
        yearsParam
          .split(",")
          .map((y) => Number.parseInt(y.trim(), 10))
          .filter(Number.isFinite)
      );
      if (wantedYears.size > 0) {
        list = list.filter((it) => wantedYears.has(it.ProductionYear));
      }
    }

    const ratingsParam = getQueryParam(searchParams, "OfficialRatings");
    if (ratingsParam) {
      const wantedRatings = new Set(
        ratingsParam
          .split(",")
          .map((r) => r.trim().toUpperCase())
          .filter(Boolean)
      );
      if (wantedRatings.size > 0) {
        list = list.filter((it) => it.OfficialRating && wantedRatings.has(it.OfficialRating.toUpperCase()));
      }
    }

    const filters = getQueryParam(searchParams, "Filters")
      .toLowerCase()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const isPlayedParam = getQueryParam(searchParams, "IsPlayed").toLowerCase();
    const isFavParam = getQueryParam(searchParams, "IsFavorite").toLowerCase();

    if (filters.includes("isfavorite") || isFavParam === "true") {
      list = list.filter((it) => it.UserData?.IsFavorite);
    }
    if (filters.includes("isplayed") || isPlayedParam === "true") {
      list = list.filter((it) => it.UserData?.Played);
    }
    if (filters.includes("isunplayed") || isPlayedParam === "false") {
      list = list.filter((it) => !it.UserData?.Played);
    }
    if (filters.includes("isresumable")) {
      list = list.filter((it) => !it.UserData?.Played && (it.UserData?.PlaybackPositionTicks || 0) > 0);
    }

    const sortBy = getQueryParam(searchParams, "SortBy")
      .split(",")[0]
      ?.trim()
      .toLowerCase();
    const sortOrder = getQueryParam(searchParams, "SortOrder").trim().toLowerCase();
    const dir = sortOrder === "descending" ? -1 : 1;

    if (sortBy === "sortname" || sortBy === "name") {
      list.sort((a, b) => dir * String(a.Name || "").localeCompare(String(b.Name || "")));
    } else if (sortBy === "productionyear" || sortBy === "premieredate") {
      list.sort((a, b) => dir * ((a.ProductionYear || 0) - (b.ProductionYear || 0)));
    } else if (sortBy === "communityrating") {
      list.sort((a, b) => dir * ((a.CommunityRating || 0) - (b.CommunityRating || 0)));
    } else if (sortBy === "datecreated") {
      list.sort(
        (a, b) => dir * String(a.DateCreated || "").localeCompare(String(b.DateCreated || ""))
      );
    } else if (sortBy === "random") {
      for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
      }
    }

    return list;
  }

  _sendCors(res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, HEAD, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Origin, X-Requested-With, Content-Type, Accept, Range, If-Range, Authorization, X-Emby-Authorization, X-Emby-Token, X-MediaBrowser-Token"
    );
    res.setHeader(
      "Access-Control-Expose-Headers",
      "Content-Length, Content-Range, Accept-Ranges, Content-Disposition"
    );
  }

  _sendJson(req, res, statusCode, payload, cacheControl = "no-store") {
    this._sendCors(res);
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": cacheControl,
    });
    if (req.method === "HEAD") res.end();
    else res.end(body);
  }

  _sendEmpty(res, statusCode = 204) {
    this._sendCors(res);
    res.writeHead(statusCode);
    res.end();
  }

  _sendSrt(req, res, srtText) {
    this._sendCors(res);
    const body = Buffer.from(srtText, "utf8");
    res.writeHead(200, {
      "Content-Type": "application/x-subrip; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": "public, max-age=3600",
    });
    if (req.method === "HEAD") res.end();
    else res.end(body);
  }

  _authenticateRequest(req, searchParams) {
    const provided = extractJellyfinToken(req, searchParams);
    if (!provided) return null;

    // 1. Signed per-user profile token (`cb1_<userId32>_<tokenVersion>_<hmac32>`)
    const parsed = verifyProfileAccessToken(provided, this.tokenSigningKey);
    if (parsed) {
      const profile = this.metadata.getProfileById(parsed.userId);
      if (profile && (Number(profile.tokenVersion) || 0) === parsed.tokenVersion) {
        return profile;
      }
      return null;
    }

    // 2. Legacy primary user token (backward-compatible for existing admin sessions)
    const primary = this.metadata.getProfileById(this.userId);
    if (
      primary &&
      (Number(primary.tokenVersion) || 0) === 0 &&
      verifyAccessToken(provided, this.accessToken)
    ) {
      return primary;
    }

    // 3. Raw server password (backward-compatible for direct API calls when primary has no custom pw)
    if (
      primary &&
      (Number(primary.tokenVersion) || 0) === 0 &&
      !primary.passwordHash &&
      verifySecretToken(provided, this.password)
    ) {
      return primary;
    }

    return null;
  }

  _resolveTargetProfile(rawUserSegment, authUser, { requireSelfOrAdmin = true } = {}) {
    if (!rawUserSegment || rawUserSegment.toLowerCase() === "me") {
      return authUser;
    }
    const targetId = normalizeGuid(rawUserSegment);
    if (!targetId || targetId === authUser.id) {
      return authUser;
    }
    if (requireSelfOrAdmin && !authUser.isAdmin) {
      return null;
    }
    return this.metadata.getProfileById(targetId) || null;
  }

  _buildProbeKey(msRecord) {
    if (!msRecord) return "";
    if (msRecord.kind === "http" && msRecord.directUrl) {
      return `http:${msRecord.directUrl}`;
    }
    const idxPart = Number.isInteger(msRecord.resolvedFileIdx)
      ? String(msRecord.resolvedFileIdx)
      : Number.isInteger(msRecord.fileIdx) && msRecord.fileIdx >= 0
        ? String(msRecord.fileIdx)
        : `fn:${msRecord.filenameHint || msRecord.filename || "auto"}`;
    return `${this.stremioClient.backend}:${msRecord.infoHash}:${idxPart}`;
  }

  _buildMediaSourceFromRecord(msRecord, { probedMedia = null, jfPublicBase }) {
    const dto = buildMediaSourceDto({
      itemId: msRecord.itemId,
      msid: msRecord.msid,
      displayName: msRecord.displayName,
      meta: msRecord.meta,
      filename: msRecord.resolvedFilename || msRecord.filename,
      runtimeTicks: msRecord.runtimeTicks,
      apiKey: "__CB_USER_TOKEN__",
      jfPublicBase,
      subtitles: msRecord.subtitles || [],
      probedMedia,
    });

    // Preserve previous subtitle index mapping so cached Detail-page DeliveryUrls never 404
    // after container probing upgrades audio track counts and shifts external subtitle indices.
    if (msRecord.subtitlesByIndex instanceof Map && msRecord.subtitlesByIndex.size > 0) {
      if (!(msRecord.prevSubtitlesByIndex instanceof Map)) {
        msRecord.prevSubtitlesByIndex = new Map();
      }
      for (const [idx, sub] of msRecord.subtitlesByIndex.entries()) {
        msRecord.prevSubtitlesByIndex.set(idx, sub);
      }
    }

    const nextSubMap = new Map();
    const extSubStreams = dto.MediaStreams.filter((s) => s.Type === "Subtitle" && s.IsExternal);
    extSubStreams.forEach((streamDto, idx) => {
      const subItem = msRecord.subtitles?.[idx];
      if (subItem) nextSubMap.set(streamDto.Index, subItem);
    });
    msRecord.subtitlesByIndex = nextSubMap;
    msRecord.probedMedia = probedMedia || null;
    if (probedMedia?.runtimeTicks > 0) {
      msRecord.runtimeTicks = probedMedia.runtimeTicks;
      this.runtimeCache.set(msRecord.itemId, probedMedia.runtimeTicks);
    }

    return dto;
  }

  _replaceCachedMediaSourceDto(itemId, upgradedDto) {
    if (!itemId || !upgradedDto?.Id) return;
    const prefix = `${itemId}|`;
    for (const [key, entry] of this.itemSourcesCache.store.entries()) {
      if (!key.startsWith(prefix) || !Array.isArray(entry?.value)) continue;
      const idx = entry.value.findIndex((ms) => ms?.Id === upgradedDto.Id);
      if (idx >= 0) {
        const nextList = entry.value.slice();
        nextList[idx] = upgradedDto;
        entry.value = nextList;
      }
    }
  }

  async _probeMediaSourceRecord(msRecord, { timeoutMs = null } = {}) {
    if (!msRecord || this.config.enableMediaProbe === false) {
      return msRecord?.probedMedia || null;
    }

    const probeKey = this._buildProbeKey(msRecord);
    if (!probeKey) return null;

    const cached = this.mediaProbeCache.get(probeKey);
    if (cached) return cached;
    if (this.probeFailCooldown.get(probeKey)) return null;

    const budgetMs = Math.max(
      250,
      Number(timeoutMs) || Number(this.config.mediaProbeTimeoutMs) || 3500
    );

    const probed = await this.mediaProbeCache.getOrLoad(
      probeKey,
      async () => {
        const startedAt = Date.now();
        try {
          if (msRecord.kind === "http" && msRecord.directUrl) {
            return await probeMediaUrl(msRecord.directUrl, {
              headers: { "user-agent": this.config.userAgent },
              timeoutMs: budgetMs,
            });
          }

          if (msRecord.kind !== "torrent") return null;

          let fileIdx = Number.isInteger(msRecord.resolvedFileIdx)
            ? msRecord.resolvedFileIdx
            : msRecord.fileIdx;
          let finalFilename = msRecord.resolvedFilename || msRecord.filename;

          if (
            !Number.isInteger(msRecord.resolvedFileIdx) &&
            (this.stremioClient.backend === "torrserver" ||
              fileIdx === null ||
              fileIdx === undefined ||
              fileIdx < 0)
          ) {
            if (
              msRecord.type === "movie" &&
              !msRecord.filenameHint &&
              this.stremioClient.backend === "stremio"
            ) {
              fileIdx = -1;
            } else {
              const resolved = await raceWithTimeout(
                this.stremioClient.resolveFileIdx({
                  infoHash: msRecord.infoHash,
                  type: msRecord.type,
                  id: msRecord.rawId,
                  sources: msRecord.sources,
                  filenameHint: msRecord.filenameHint,
                }),
                Math.min(budgetMs, 2500)
              );
              if (!resolved) return null;
              fileIdx = resolved.fileIdx;
              finalFilename = resolved.filename || finalFilename;
              msRecord.resolvedFileIdx = fileIdx;
              msRecord.resolvedFilename = finalFilename;
            }
          }

          const remainingMs = budgetMs - (Date.now() - startedAt);
          if (remainingMs < 150) return null;

          const internalUrl = this.stremioClient.buildEngineStreamUrl(
            this.stremioClient.getInternalBaseUrl(),
            msRecord.infoHash,
            fileIdx,
            msRecord.sources,
            finalFilename
          );

          return await probeMediaUrl(internalUrl, {
            headers: this.stremioClient.getBackendAuthHeaders(),
            timeoutMs: remainingMs,
          });
        } catch {
          return null;
        }
      },
      {
        shouldCache: (r) =>
          Boolean(r && (r.audioTracks?.length > 0 || r.videoTracks?.length > 0)),
      }
    );

    if (!probed) {
      this.probeFailCooldown.set(probeKey, true);
      return null;
    }

    // Also cache under resolved fileIdx key if fileIdx was lazily resolved during probe
    const resolvedKey = this._buildProbeKey(msRecord);
    if (resolvedKey && resolvedKey !== probeKey) {
      this.mediaProbeCache.set(resolvedKey, probed);
    }

    return probed;
  }

  async _upgradeMediaSourcesWithProbe(
    mediaSources,
    {
      targetMsId = "",
      jfPublicBase,
      itemId = "",
      activeProbe = false,
      maxActiveProbes = 1,
      timeoutMs = null,
    } = {}
  ) {
    if (!Array.isArray(mediaSources) || mediaSources.length === 0) return [];
    const upgraded = mediaSources.slice();

    // Pass 1 (0ms synchronous): apply any already-cached container probe results
    for (let i = 0; i < upgraded.length; i += 1) {
      const ms = upgraded[i];
      const msRecord = this.mediaSourceCache.get(ms.Id);
      if (!msRecord) continue;
      const probeKey = this._buildProbeKey(msRecord);
      const cached = this.mediaProbeCache.get(probeKey) || msRecord.probedMedia;
      if (cached && !msRecord._dtoMatchesProbe) {
        const nextDto = this._buildMediaSourceFromRecord(msRecord, {
          probedMedia: cached,
          jfPublicBase,
        });
        msRecord._dtoMatchesProbe = true;
        upgraded[i] = nextDto;
        this._replaceCachedMediaSourceDto(itemId || msRecord.itemId, nextDto);
      }
    }

    if (!activeProbe || this.config.enableMediaProbe === false) {
      return upgraded;
    }

    // Pass 2 (bounded active probe): inspect only the targeted or primary source
    const targetIndices = [];
    if (targetMsId) {
      const idx = upgraded.findIndex((ms) => ms.Id === targetMsId);
      if (idx >= 0) targetIndices.push(idx);
    } else {
      for (let i = 0; i < Math.min(maxActiveProbes, upgraded.length); i += 1) {
        targetIndices.push(i);
      }
    }

    for (const idx of targetIndices) {
      const ms = upgraded[idx];
      const msRecord = this.mediaSourceCache.get(ms.Id);
      if (!msRecord) continue;
      const probeKey = this._buildProbeKey(msRecord);
      if (this.mediaProbeCache.get(probeKey) && msRecord._dtoMatchesProbe) continue;

      const probed = await this._probeMediaSourceRecord(msRecord, { timeoutMs });
      if (probed) {
        const nextDto = this._buildMediaSourceFromRecord(msRecord, {
          probedMedia: probed,
          jfPublicBase,
        });
        msRecord._dtoMatchesProbe = true;
        upgraded[idx] = nextDto;
        this._replaceCachedMediaSourceDto(itemId || msRecord.itemId, nextDto);
      }
    }

    return upgraded;
  }

  _handlePassiveMediaSniff(msRecord, buf, totalSize, { jfPublicBase }) {
    if (!msRecord || !buf || buf.length < 12) return;
    const probeKey = this._buildProbeKey(msRecord);
    if (!probeKey || this.mediaProbeCache.get(probeKey)) return;

    const probed = probeMediaBuffer(buf, { totalFileSize: totalSize });
    if (!probed) return;

    this.mediaProbeCache.set(probeKey, probed);
    this.probeFailCooldown.store.delete(probeKey);
    const nextDto = this._buildMediaSourceFromRecord(msRecord, {
      probedMedia: probed,
      jfPublicBase,
    });
    msRecord._dtoMatchesProbe = true;
    this._replaceCachedMediaSourceDto(msRecord.itemId, nextDto);
  }

  /**
   * Builds and caches Jellyfin `MediaSources` (with external monolingual + bilingual subtitles)
   * for a decoded Movie or Episode item.
   */
  async _resolveMediaSourcesForItem({ decoded, runtimeTicks, prefs, cfgKey, jfPublicBase, addonPublicBase }) {
    const cacheKey = `${decoded.id}|${cfgKey}`;
    return this.itemSourcesCache.getOrLoad(cacheKey, async () => {
      const [entries, allSubs] = await Promise.all([
        this.upstream.fetchTorrentStreams(decoded.stremioType, decoded.stremioId, prefs),
        this.upstream.fetchMergedSubtitles(decoded.stremioType, decoded.stremioId, "", prefs, {
          budgetMs: this.config.subtitleEmbedBudgetMs,
          addonPublicBase,
        }),
      ]);

      const sorted = filterAndSortStreamItems(entries, prefs).slice(
        0,
        Math.min(prefs.maxStreams || 25, 25)
      );

      // Re-rank cached subtitle pool per distinct video release signature (0 extra network calls!)
      // so BluRay / WEB-DL / YTS / FLUX video versions automatically get matching subtitles #1.
      const subsBySig = new Map();
      const getSubsForEntry = async (entry) => {
        const hint = `${entry.filenameHint || ""} ${entry.title || ""}`.trim();
        const prof = extractReleaseProfile(hint);
        const sig = `${prof.source}|${prof.groups.join(",")}`;
        if (!prof.source && prof.groups.length === 0) return allSubs;
        if (subsBySig.has(sig)) return subsBySig.get(sig);
        const ranked = await this.upstream.fetchMergedSubtitles(
          decoded.stremioType,
          decoded.stremioId,
          "",
          prefs,
          {
            budgetMs: this.config.subtitleEmbedBudgetMs,
            addonPublicBase,
            releaseHint: hint,
          }
        );
        subsBySig.set(sig, ranked);
        return ranked;
      };

      const mediaSources = [];

      for (const entry of sorted) {
        if (entry.kind === "http" && entry.stream?.url) {
          const msid = mediaSourceIdFor(decoded.id, entry.stream.url, "http", cfgKey);
          const safeFilename = sanitizeStreamFilename(entry.filenameHint || entry.stream.url);
          const entrySubs = await getSubsForEntry(entry);

          if (runtimeTicks) {
            this.runtimeCache.set(decoded.id, runtimeTicks);
          }

          const existing = this.mediaSourceCache.get(msid);
          const msRecord = {
            kind: "http",
            msid,
            itemId: decoded.id,
            type: decoded.stremioType,
            rawId: decoded.stremioId,
            directUrl: entry.stream.url,
            displayName: buildCompactMediaSourceName(entry),
            meta: entry.meta,
            filename: safeFilename,
            runtimeTicks: runtimeTicks || null,
            subtitles: entrySubs,
            prevSubtitlesByIndex: existing?.subtitlesByIndex || existing?.prevSubtitlesByIndex || null,
            probedMedia: null,
            _dtoMatchesProbe: false,
          };
          const cachedProbe = this.mediaProbeCache.get(this._buildProbeKey(msRecord)) || null;
          this.mediaSourceCache.set(msid, msRecord);
          const dto = this._buildMediaSourceFromRecord(msRecord, {
            probedMedia: cachedProbe,
            jfPublicBase,
          });
          msRecord._dtoMatchesProbe = Boolean(cachedProbe);
          mediaSources.push(dto);
          continue;
        }

        if (entry.kind !== "torrent" || this.config.streamBackend === "debrid") continue;
        const msid = mediaSourceIdFor(decoded.id, entry.infoHash, entry.fileIdx, cfgKey);
        const safeFilename = sanitizeStreamFilename(entry.filenameHint);
        const entrySubs = await getSubsForEntry(entry);
        const normalizedSources = normalizePeerSources(
          entry.infoHash,
          entry.sources,
          this.config.maxTrackersPerStream,
          this.config.defaultTrackers
        );
        this.stremioClient.rememberSources(entry.infoHash, normalizedSources);

        if (runtimeTicks) {
          this.runtimeCache.set(decoded.id, runtimeTicks);
        }

        const existing = this.mediaSourceCache.get(msid);
        const msRecord = {
          kind: "torrent",
          msid,
          itemId: decoded.id,
          type: decoded.stremioType,
          rawId: decoded.stremioId,
          infoHash: entry.infoHash,
          fileIdx: entry.fileIdx,
          resolvedFileIdx: existing?.resolvedFileIdx,
          resolvedFilename: existing?.resolvedFilename,
          displayName: buildCompactMediaSourceName(entry),
          meta: entry.meta,
          filename: safeFilename,
          filenameHint: entry.filenameHint,
          runtimeTicks: runtimeTicks || null,
          sources: normalizedSources,
          subtitles: entrySubs,
          prevSubtitlesByIndex: existing?.subtitlesByIndex || existing?.prevSubtitlesByIndex || null,
          probedMedia: null,
          _dtoMatchesProbe: false,
        };
        const cachedProbe = this.mediaProbeCache.get(this._buildProbeKey(msRecord)) || null;
        this.mediaSourceCache.set(msid, msRecord);
        const dto = this._buildMediaSourceFromRecord(msRecord, {
          probedMedia: cachedProbe,
          jfPublicBase,
        });
        msRecord._dtoMatchesProbe = Boolean(cachedProbe);
        mediaSources.push(dto);
      }

      return mediaSources;
    });
  }

  /**
   * Handles any HTTP request mounted under `/jf` (or `/jf/cfg:<params>`).
   */
  async handle(req, res, { parsedUrl, restSegments }) {
    this._sendCors(res);

    if (req.method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Max-Age": "86400" });
      res.end();
      return;
    }

    const searchParams = parsedUrl.searchParams;
    let rest = restSegments;
    let configMeta = parseConfigSegment("", this.config);
    let cfgPathPrefix = "";

    if (rest[0] && safeDecode(rest[0]).startsWith("cfg:")) {
      const decodedSeg = safeDecode(rest[0]);
      configMeta = parseConfigSegment(decodedSeg, this.config);
      cfgPathPrefix = `/${encodeURIComponent(decodedSeg)}`;
      rest = rest.slice(1);
    }

    const { prefs } = configMeta;
    const addonPublicBase = resolveAddonPublicBase(req, this.config);
    const jfPublicBase = `${addonPublicBase}/jf${cfgPathPrefix}`;

    // Normalize relative Jellyfin path (case-insensitive matching for Swiftfin/Streamyfin)
    const relPath = "/" + rest.map((s) => safeDecode(s)).join("/");
    const lowerPath = relPath.toLowerCase().replace(/\/+$/, "") || "/";

    // -------------------------------------------------------------------------
    // 1. PUBLIC ENDPOINTS (Required before Swiftfin/Streamyfin shows login UI)
    // -------------------------------------------------------------------------
    if (lowerPath === "/system/ping") {
      this._sendJson(req, res, 200, "Jellyfin Server");
      return;
    }

    if (lowerPath === "/system/info/public") {
      this._sendJson(
        req,
        res,
        200,
        buildPublicSystemInfo({ serverId: this.serverId, serverName: this.serverName })
      );
      return;
    }

    if (lowerPath === "/branding/configuration") {
      const disclaimer =
        this.config.jellyfinAllowAutoProfiles !== false
          ? "Sign in with any profile name (new profiles are created automatically) and your CineBridge password."
          : "Sign in with your CineBridge username and SECRET_TOKEN (or JELLYFIN_PASSWORD).";
      this._sendJson(req, res, 200, {
        LoginDisclaimer: disclaimer,
        CustomCss: "",
        SplashscreenEnabled: false,
      });
      return;
    }

    if (lowerPath === "/branding/css" || lowerPath === "/branding/css.css") {
      this._sendCors(res);
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
      res.end("");
      return;
    }

    if (lowerPath === "/quickconnect/enabled") {
      this._sendJson(req, res, 200, false);
      return;
    }

    if (lowerPath === "/users/public") {
      if (this.config.jellyfinShowPublicUsers) {
        const profiles = this.metadata.listProfiles();
        const dtos = [];
        for (const p of profiles) {
          dtos.push(await this._buildUserDtoForProfile(p));
        }
        this._sendJson(req, res, 200, dtos);
      } else {
        // Default: return empty array so user types username/password cleanly (prevents username leak)
        this._sendJson(req, res, 200, []);
      }
      return;
    }

    if (lowerPath === "/users/authenticatebyname" && req.method === "POST") {
      const clientIp = extractClientIp(req);
      const limit = this._checkAuthRateLimit(clientIp);
      if (limit.blocked) {
        res.setHeader("Retry-After", String(limit.retryAfterSec));
        this._sendJson(req, res, 429, {
          error: "Too many failed login attempts. Try again later.",
        });
        return;
      }

      const body = await readJsonBody(req);
      const rawInputUser = String(body.Username ?? body.username ?? "").trim();
      const inputPw = String(body.Pw ?? body.pw ?? body.Password ?? body.password ?? "").trim();
      const cleanUser = sanitizeProfileUsername(rawInputUser);

      if (!cleanUser || !inputPw) {
        this._recordAuthFailure(clientIp);
        if (this.config.logLevel !== "silent") {
          this.logger.warn?.(
            `[jellyfin-auth] 401 rejected login (reason=${!cleanUser ? "invalid_username" : "empty_password"})`
          );
        }
        this._sendJson(req, res, 401, { error: "Invalid username or password" });
        return;
      }

      let profile = this.metadata.getProfileByUsername(cleanUser);
      if (profile) {
        if (!this._verifyPasswordForProfile(profile, inputPw)) {
          this._recordAuthFailure(clientIp);
          if (this.config.logLevel !== "silent") {
            this.logger.warn?.(
              `[jellyfin-auth] 401 for "${profile.username}" (reason=wrong_password, customPw=${Boolean(profile.passwordHash)})`
            );
          }
          this._sendJson(req, res, 401, { error: "Invalid username or password" });
          return;
        }
        this.metadata.touchProfileLogin(profile.id);
      } else {
        // Auto-create new profile on first login when master password matches (zero admin intervention!)
        const masterMatches = verifySecretToken(inputPw, this.password);
        if (!masterMatches || this.config.jellyfinAllowAutoProfiles === false) {
          this._recordAuthFailure(clientIp);
          if (this.config.logLevel !== "silent") {
            this.logger.warn?.(
              `[jellyfin-auth] 401 for new profile "${cleanUser}" (reason=${!masterMatches ? "wrong_server_password" : "auto_profiles_disabled"})`
            );
          }
          this._sendJson(req, res, 401, { error: "Invalid username or password" });
          return;
        }
        const maxProfiles = Math.max(1, Number(this.config.jellyfinMaxProfiles) || 25);
        if (this.metadata.listProfiles().length >= maxProfiles) {
          this._sendJson(req, res, 403, {
            error: `Maximum number of user profiles reached (${maxProfiles}).`,
          });
          return;
        }
        profile = this.metadata.createProfile(cleanUser);
        if (this.config.logLevel !== "silent" && profile) {
          this.logger.info?.(`[jellyfin] auto-created profile "${profile.username}" (${profile.id.slice(0, 8)})`);
        }
      }

      this._clearAuthFailure(clientIp);
      const userDto = await this._buildUserDtoForProfile(profile);
      const issuedToken = this._issueTokenForProfile(profile);

      this._sendJson(req, res, 200, {
        User: userDto,
        SessionInfo: this._buildSessionDto(profile),
        AccessToken: issuedToken,
        ServerId: this.serverId,
      });
      return;
    }

    // Quietly return 404 for user profile avatar checks (Swiftfin probes on every screen)
    if (
      /^\/users\/[^/]+\/images\/[^/]+(?:\/\d+)?$/i.test(lowerPath) &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      this._sendEmpty(res, 404);
      return;
    }

    // -------------------------------------------------------------------------
    // 2. PUBLIC IMAGE REDIRECTS (Swiftfin often loads posters without auth header)
    // -------------------------------------------------------------------------
    const imgMatch = /^\/items\/([^/]+)\/images\/([^/]+)(?:\/\d+)?$/i.exec(relPath);
    if (imgMatch && (req.method === "GET" || req.method === "HEAD")) {
      const itemId = normalizeGuid(imgMatch[1]);
      const imgType = imgMatch[2].toLowerCase();
      let targetImg = this.metadata.getRememberedImage(itemId, imgType);

      if (!targetImg) {
        const decoded = decodeJellyfinId(itemId);
        if (decoded?.imdbId) {
          if (imgType === "backdrop" || imgType === "thumb") {
            targetImg = `https://images.metahub.space/background/medium/${decoded.imdbId}/img`;
          } else if (imgType === "logo") {
            targetImg = `https://images.metahub.space/logo/medium/${decoded.imdbId}/img`;
          } else {
            targetImg = `https://images.metahub.space/poster/medium/${decoded.imdbId}/img`;
          }
        }
      }

      if (!targetImg) {
        this._sendEmpty(res, 404);
        return;
      }

      res.writeHead(302, {
        Location: targetImg,
        "Cache-Control": "public, max-age=86400",
      });
      res.end();
      return;
    }

    // -------------------------------------------------------------------------
    // 3. AUTHENTICATION GUARD FOR ALL OTHER JELLYFIN ENDPOINTS
    // -------------------------------------------------------------------------
    const authUser = this._authenticateRequest(req, searchParams);
    if (!authUser) {
      this._sendJson(req, res, 401, { error: "Unauthorized" });
      return;
    }
    const authUserId = authUser.id;
    const authUserToken = this._issueTokenForProfile(authUser);

    // -------------------------------------------------------------------------
    // 4. SYSTEM / USER / SESSION BOILERPLATE
    // -------------------------------------------------------------------------
    if (lowerPath === "/system/info") {
      this._sendJson(
        req,
        res,
        200,
        buildSystemInfo({ serverId: this.serverId, serverName: this.serverName })
      );
      return;
    }

    if (lowerPath === "/system/endpoint") {
      this._sendJson(req, res, 200, { IsLocal: false, IsInNetwork: false });
      return;
    }

    if (lowerPath === "/system/configuration") {
      this._sendJson(req, res, 200, {
        ServerName: this.serverName,
        UICulture: "en-US",
        IsStartupWizardCompleted: true,
        QuickConnectAvailable: false,
        EnableMetrics: false,
        EnableFolderView: false,
      });
      return;
    }

    if (lowerPath === "/system/logs") {
      this._sendJson(req, res, 200, []);
      return;
    }

    if (lowerPath === "/system/activitylog/entries") {
      this._sendJson(req, res, 200, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
      return;
    }

    if (lowerPath === "/system/storage") {
      this._sendJson(req, res, 200, {
        ProgramDataFolder: { Path: "/app", FreeSpace: 0, UsedSpace: 0 },
        WebFolder: { Path: "/app", FreeSpace: 0, UsedSpace: 0 },
        ImageCacheFolder: { Path: "/tmp", FreeSpace: 0, UsedSpace: 0 },
        CacheFolder: { Path: "/tmp", FreeSpace: 0, UsedSpace: 0 },
        LogFolder: { Path: "/tmp", FreeSpace: 0, UsedSpace: 0 },
        InternalMetadataFolder: { Path: "/tmp", FreeSpace: 0, UsedSpace: 0 },
        TranscodingTempFolder: { Path: "/tmp", FreeSpace: 0, UsedSpace: 0 },
        Libraries: [],
      });
      return;
    }

    if (lowerPath === "/sessions" && req.method === "GET") {
      this._sendJson(req, res, 200, [this._buildSessionDto(authUser)]);
      return;
    }

    if (lowerPath === "/devices" && req.method === "GET") {
      this._sendJson(req, res, 200, {
        Items: [
          {
            Id: authUserId,
            Name: "Swiftfin / iOS",
            AppName: "Swiftfin",
            AppVersion: "1.0.0",
            LastUserId: authUserId,
            LastUserName: authUser.username,
            DateLastActivity: new Date().toISOString(),
          },
        ],
        TotalRecordCount: 1,
        StartIndex: 0,
      });
      return;
    }

    if (lowerPath === "/plugins" || lowerPath === "/scheduledtasks" || lowerPath === "/backup") {
      this._sendJson(req, res, 200, []);
      return;
    }

    if (lowerPath === "/auth/keys") {
      this._sendJson(req, res, 200, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
      return;
    }

    if (/^\/notifications\/[^/]+\/summary$/i.test(lowerPath)) {
      this._sendJson(req, res, 200, { UnreadCount: 0, MaxUnreadNotificationLevel: "Normal" });
      return;
    }

    if (lowerPath === "/quickconnect/authorize" || lowerPath === "/quickconnect/state") {
      this._sendJson(req, res, 400, {
        Message: "Quick Connect is disabled on CineBridge virtual server.",
      });
      return;
    }

    // User list (GET /Users)
    if (lowerPath === "/users" && req.method === "GET") {
      if (authUser.isAdmin) {
        const dtos = [];
        for (const p of this.metadata.listProfiles()) {
          dtos.push(await this._buildUserDtoForProfile(p));
        }
        this._sendJson(req, res, 200, dtos);
      } else {
        this._sendJson(req, res, 200, [await this._buildUserDtoForProfile(authUser)]);
      }
      return;
    }

    // User Configuration (GET / POST /Users/:id/Configuration or /Users/Configuration)
    const userCfgMatch = /^\/users(?:\/([^/]+))?\/configuration$/i.exec(relPath);
    if (userCfgMatch) {
      const targetProfile = this._resolveTargetProfile(userCfgMatch[1], authUser, {
        requireSelfOrAdmin: true,
      });
      if (!targetProfile) {
        this._sendJson(req, res, 403, { error: "Forbidden" });
        return;
      }
      const views = await this.metadata.getLibraryViews();
      const defaultOrder = views.map((v) => v.id);
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        this.metadata.updateUserConfig(body, targetProfile.id);
        this._sendEmpty(res, 204);
      } else {
        this._sendJson(req, res, 200, this.metadata.getUserConfig(defaultOrder, targetProfile.id));
      }
      return;
    }

    // Self-Service Per-Profile Password Change (POST /Users/:id/Password or /Users/Password)
    const userPwMatch = /^\/users(?:\/([^/]+))?\/password$/i.exec(relPath);
    if (userPwMatch && req.method === "POST") {
      const targetProfile = this._resolveTargetProfile(userPwMatch[1], authUser, {
        requireSelfOrAdmin: true,
      });
      if (!targetProfile) {
        this._sendJson(req, res, 403, { Message: "Forbidden" });
        return;
      }

      const clientIp = extractClientIp(req);
      const limit = this._checkAuthRateLimit(clientIp);
      if (limit.blocked) {
        res.setHeader("Retry-After", String(limit.retryAfterSec));
        this._sendJson(req, res, 429, {
          Message: "Too many failed attempts. Try again later.",
        });
        return;
      }

      const body = await readJsonBody(req);
      const currentPw = String(body.CurrentPw ?? body.currentPw ?? "").trim();
      const newPw = String(body.NewPw ?? body.newPw ?? "").trim();
      const resetPw = Boolean(body.ResetPassword ?? body.resetPassword);

      // Non-admin users must always verify their current password before changing/resetting it
      if (!authUser.isAdmin || targetProfile.id === authUser.id) {
        if (!this._verifyPasswordForProfile(targetProfile, currentPw)) {
          this._recordAuthFailure(clientIp);
          this._sendJson(req, res, 401, { Message: "Current password is incorrect." });
          return;
        }
      }
      this._clearAuthFailure(clientIp);

      if (resetPw) {
        this.metadata.setProfilePasswordHash(targetProfile.id, "", {
          bumpTokenVersion: targetProfile.id !== authUser.id,
        });
        this._sendEmpty(res, 204);
        return;
      }

      if (newPw.length < 4 || newPw.length > 128) {
        this._sendJson(req, res, 400, {
          Message: "New password must be between 4 and 128 characters.",
        });
        return;
      }

      const hashed = hashUserPassword(newPw);
      this.metadata.setProfilePasswordHash(targetProfile.id, hashed, {
        bumpTokenVersion: targetProfile.id !== authUser.id,
      });
      this._sendEmpty(res, 204);
      return;
    }

    if (/^\/users\/[^/]+\/images\/[^/]+(?:\/\d+)?$/i.test(lowerPath)) {
      if (req.method === "DELETE") {
        this._sendEmpty(res, 204);
      } else {
        this._sendJson(req, res, 400, {
          Message: "Profile avatar upload is not supported on this virtual server.",
        });
      }
      return;
    }

    if (/^\/users\/[^/]+\/groupingoptions$/i.test(lowerPath)) {
      this._sendJson(req, res, 200, []);
      return;
    }

    const singleUserMatch = /^\/users\/([^/]+)$/i.exec(relPath);
    if (singleUserMatch && req.method === "GET") {
      const targetProfile = this._resolveTargetProfile(singleUserMatch[1], authUser, {
        requireSelfOrAdmin: true,
      });
      if (!targetProfile) {
        this._sendJson(req, res, 403, { error: "Forbidden" });
        return;
      }
      this._sendJson(req, res, 200, await this._buildUserDtoForProfile(targetProfile));
      return;
    }

    // Playback Bitrate Test (CRITICAL for Swiftfin Auto Bitrate before launching player!)
    if (lowerPath === "/playback/bitratetest" && (req.method === "GET" || req.method === "HEAD")) {
      const requested = getQueryInt(searchParams, "Size", 500_000);
      const byteSize = Math.max(1, Math.min(requested, 10_000_000));
      this._sendCors(res);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": byteSize,
        "Cache-Control": "no-store",
      });
      if (req.method === "HEAD") {
        res.end();
      } else {
        res.end(Buffer.alloc(byteSize));
      }
      return;
    }

    if (
      lowerPath === "/sessions/capabilities/full" ||
      lowerPath === "/sessions/capabilities" ||
      lowerPath === "/sessions/logout" ||
      lowerPath === "/sessions/playing/ping" ||
      lowerPath === "/videos/activeencodings" ||
      lowerPath === "/livestreams/close"
    ) {
      this._sendEmpty(res, 204);
      return;
    }

    if (lowerPath.startsWith("/displaypreferences/")) {
      const prefId = safeDecode(rest[1] || "usersettings");
      const client = getQueryParam(searchParams, "client") || "Swiftfin";
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        this.metadata.updateDisplayPreferences(prefId, body, authUserId);
        this._sendEmpty(res, 204);
      } else {
        this._sendJson(
          req,
          res,
          200,
          this.metadata.getDisplayPreferences(prefId, client, authUserId)
        );
      }
      return;
    }

    if (lowerPath === "/localization/cultures") {
      this._sendJson(req, res, 200, [
        { Name: "Vietnamese", DisplayName: "Vietnamese", TwoLetterISOLanguageName: "vi", ThreeLetterISOLanguageName: "vie", ThreeLetterISOLanguageNames: ["vie"] },
        { Name: "English", DisplayName: "English", TwoLetterISOLanguageName: "en", ThreeLetterISOLanguageName: "eng", ThreeLetterISOLanguageNames: ["eng"] },
      ]);
      return;
    }

    if (lowerPath === "/localization/countries" || lowerPath === "/localization/parentalratings" || lowerPath === "/localization/options") {
      this._sendJson(req, res, 200, []);
      return;
    }

    // -------------------------------------------------------------------------
    // 5. VIEWS & MEDIA FOLDERS (Dynamic Libraries discovered from JELLYFIN_CATALOG_URL)
    // -------------------------------------------------------------------------
    if (
      /^\/(?:users\/[^/]+\/)?(?:views|userviews)$/i.test(lowerPath) ||
      lowerPath === "/library/mediafolders"
    ) {
      const views = await this.metadata.getLibraryViews();
      const items = views.map((v) =>
        buildLibraryViewDto({
          id: v.id,
          name: v.name,
          collectionType: v.collectionType,
          serverId: this.serverId,
        })
      );
      this._sendJson(req, res, 200, {
        Items: items,
        TotalRecordCount: items.length,
        StartIndex: 0,
      });
      return;
    }

    // -------------------------------------------------------------------------
    // 5b. FILTERS, GENRES, STUDIOS, YEARS, PERSONS (Swiftfin Library & Search Filters)
    // -------------------------------------------------------------------------
    if (lowerPath === "/items/filters2") {
      // Exact Jellyfin 10.10 `QueryFilters` DTO for `jellyfin-sdk-swift`:
      // Genres: NameIDPair[], AudioLanguages & SubtitleLanguages: NameValuePair[], Tags: string[]
      const genres = this.metadata
        .getKnownGenres()
        .map((g) => ({ Name: g.name, Id: g.id }));
      this._sendJson(req, res, 200, {
        Genres: genres,
        Tags: [],
        AudioLanguages: [
          { Name: "English", Value: "eng" },
          { Name: "Vietnamese", Value: "vie" },
          { Name: "Japanese", Value: "jpn" },
          { Name: "Korean", Value: "kor" },
          { Name: "Chinese", Value: "zho" },
          { Name: "Spanish", Value: "spa" },
          { Name: "French", Value: "fra" },
          { Name: "German", Value: "deu" },
          { Name: "Russian", Value: "rus" },
          { Name: "Italian", Value: "ita" },
          { Name: "Portuguese", Value: "por" },
          { Name: "Hindi", Value: "hin" },
          { Name: "Thai", Value: "tha" },
        ],
        SubtitleLanguages: [
          { Name: "Vietnamese", Value: "vie" },
          { Name: "English", Value: "eng" },
        ],
      });
      return;
    }

    if (lowerPath === "/items/filters") {
      // Exact Jellyfin 10.10 `QueryFiltersLegacy` DTO for `jellyfin-sdk-swift`
      const currentYear = new Date().getFullYear();
      const years = [];
      for (let y = currentYear; y >= 1980; y--) years.push(y);
      this._sendJson(req, res, 200, {
        Genres: this.metadata.getKnownGenres().map((g) => g.name),
        OfficialRatings: ["G", "PG", "PG-13", "R", "TV-G", "TV-PG", "TV-14", "TV-MA"],
        Tags: [],
        Years: years,
      });
      return;
    }

    if (lowerPath === "/genres" && req.method === "GET") {
      const startIndex = Math.max(0, getQueryInt(searchParams, "StartIndex", 0));
      const limit = Math.min(getQueryInt(searchParams, "Limit", 50), 100);
      const allGenres = this.metadata.getKnownGenres();
      const items = allGenres
        .slice(startIndex, startIndex + limit)
        .map((g) => buildGenreDto({ id: g.id, name: g.name, serverId: this.serverId }));
      this._sendJson(req, res, 200, {
        Items: items,
        TotalRecordCount: allGenres.length,
        StartIndex: startIndex,
      });
      return;
    }

    const singleGenreMatch = /^\/genres\/([^/]+)$/i.exec(relPath);
    if (singleGenreMatch && req.method === "GET") {
      const name = safeDecode(singleGenreMatch[1]).trim();
      const id = encodeGenreId(name);
      this.metadata.rememberGenres([name]);
      this._sendJson(req, res, 200, buildGenreDto({ id, name, serverId: this.serverId }));
      return;
    }

    if (lowerPath === "/years" && req.method === "GET") {
      const currentYear = new Date().getFullYear();
      const allYears = [];
      for (let y = currentYear; y >= 1980; y--) {
        allYears.push(buildYearDto({ year: y, serverId: this.serverId }));
      }
      const startIndex = Math.max(0, getQueryInt(searchParams, "StartIndex", 0));
      const limit = Math.min(getQueryInt(searchParams, "Limit", 50), 100);
      this._sendJson(req, res, 200, {
        Items: allYears.slice(startIndex, startIndex + limit),
        TotalRecordCount: allYears.length,
        StartIndex: startIndex,
      });
      return;
    }

    if (lowerPath === "/studios" && req.method === "GET") {
      this._sendJson(req, res, 200, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
      return;
    }

    if (lowerPath === "/persons" && req.method === "GET") {
      const limit = Math.min(getQueryInt(searchParams, "Limit", 50), 100);
      const persons = this.metadata
        .getKnownPersons(limit)
        .map((p) =>
          buildPersonDto({
            id: p.id,
            name: p.name,
            role: p.role,
            photo: p.photo,
            serverId: this.serverId,
          })
        );
      this._sendJson(req, res, 200, {
        Items: persons,
        TotalRecordCount: persons.length,
        StartIndex: 0,
      });
      return;
    }

    const singlePersonMatch = /^\/persons\/([^/]+)$/i.exec(relPath);
    if (singlePersonMatch && req.method === "GET") {
      const name = safeDecode(singlePersonMatch[1]).trim();
      const id = this.metadata.rememberPerson(name, "Actor");
      const saved = this.metadata.getPersonById(id);
      this._sendJson(
        req,
        res,
        200,
        buildPersonDto({
          id,
          name,
          role: saved?.role || "Actor",
          photo: saved?.photo || "",
          serverId: this.serverId,
        })
      );
      return;
    }

    // -------------------------------------------------------------------------
    // 6. RESUME / CONTINUE WATCHING & NEXT UP
    // -------------------------------------------------------------------------
    if (/^\/(?:users\/[^/]+\/)?(?:items\/resume|useritems\/resume)$/i.test(lowerPath)) {
      const limit = getQueryInt(searchParams, "Limit", 12);
      const parentId = normalizeGuid(getQueryParam(searchParams, "ParentId"));
      const parentDec = parentId ? decodeJellyfinId(parentId) : null;

      let ids = this.metadata.getResumableItemIds(Math.max(limit * 4, 50), authUserId);
      if (parentDec) {
        ids = ids.filter((id) => {
          const d = decodeJellyfinId(id);
          if (!d) return false;
          if (parentDec.kind === "series") return d.kind === "episode" && d.imdbId === parentDec.imdbId;
          if (parentDec.kind === "season") {
            return d.kind === "episode" && d.imdbId === parentDec.imdbId && d.season === parentDec.season;
          }
          if (parentDec.kind === "library") {
            if (parentDec.libraryType === "movie") return d.kind === "movie";
            if (parentDec.libraryType === "series") return d.kind === "episode" || d.kind === "series";
          }
          return true;
        });
      }

      const items = await this._buildItemsByIds(ids.slice(0, limit), limit, authUserId);
      this._sendJson(req, res, 200, {
        Items: items,
        TotalRecordCount: items.length,
        StartIndex: 0,
      });
      return;
    }

    if (lowerPath === "/items/counts") {
      this._sendJson(req, res, 200, {
        MovieCount: 500,
        SeriesCount: 500,
        EpisodeCount: 5000,
        ArtistCount: 0,
        ProgramCount: 0,
        TrailerCount: 0,
        SongCount: 0,
        AlbumCount: 0,
        MusicVideoCount: 0,
        BoxSetCount: 0,
        BookCount: 0,
        ItemCount: 6000,
      });
      return;
    }

    if (lowerPath === "/shows/nextup") {
      const limit = Math.min(getQueryInt(searchParams, "Limit", 12), 50);
      const filterSeriesId = normalizeGuid(getQueryParam(searchParams, "SeriesId"));
      const filterDec = filterSeriesId ? decodeJellyfinId(filterSeriesId) : null;

      let watchedList = this.metadata.getLatestWatchedEpisodesBySeries(limit, authUserId);
      if (filterDec?.imdbId) {
        watchedList = watchedList.filter((w) => w.imdbId === filterDec.imdbId);
      }

      const nextUpItems = [];
      for (const entry of watchedList) {
        const next = await this.metadata.findNextUnwatchedEpisode(
          entry.imdbId,
          entry.season,
          entry.episode,
          authUserId
        );
        if (next) {
          const dto = buildEpisodeDto({
            seriesMeta: next.meta,
            video: next.video,
            serverId: this.serverId,
            metadataStore: this.metadata,
            userId: authUserId,
          });
          if (dto) nextUpItems.push(dto);
        }
      }

      this._sendJson(req, res, 200, {
        Items: nextUpItems.slice(0, limit),
        TotalRecordCount: nextUpItems.length,
        StartIndex: 0,
      });
      return;
    }

    // -------------------------------------------------------------------------
    // 7. LATEST ITEMS IN A LIBRARY (Home Screen rows in Swiftfin!)
    // -------------------------------------------------------------------------
    if (/^\/(?:users\/[^/]+\/)?items\/latest$/i.test(lowerPath)) {
      const parentId = normalizeGuid(getQueryParam(searchParams, "ParentId"));
      const limit = Math.min(getQueryInt(searchParams, "Limit", 20), 50);
      const view = parentId ? await this.metadata.getViewById(parentId) : null;
      const targetType = view?.type || (parentId === LIB_SERIES_ID ? "series" : "movie");
      const metas = view
        ? await this.metadata.fetchCatalogForView(view)
        : await this.metadata.fetchCatalog(targetType);

      const hidePlayed = Boolean(this.metadata.getUserConfig(undefined, authUserId).HidePlayedInLatest);
      const items = metas
        .map((meta) =>
          buildMovieOrSeriesDto({
            meta,
            type: targetType,
            serverId: this.serverId,
            metadataStore: this.metadata,
            userId: authUserId,
            parentId: view?.id || null,
          })
        )
        .filter((dto) => Boolean(dto) && (!hidePlayed || !dto.UserData?.Played))
        .slice(0, limit);

      // Note: Jellyfin `/Items/Latest` returns a raw JSON array (not `{ Items: [...] }`)!
      this._sendJson(req, res, 200, items, "private, max-age=60");
      return;
    }

    // -------------------------------------------------------------------------
    // 8. SEARCH HINTS
    // -------------------------------------------------------------------------
    if (lowerPath === "/search/hints") {
      const term = getQueryParam(searchParams, "SearchTerm").trim();
      const limit = Math.min(getQueryInt(searchParams, "Limit", 24), 50);
      if (!term) {
        this._sendJson(req, res, 200, { SearchHints: [], TotalRecordCount: 0 });
        return;
      }

      const [movieMetas, seriesMetas] = await Promise.all([
        this.metadata.fetchCatalog("movie", { search: term }),
        this.metadata.fetchCatalog("series", { search: term }),
      ]);

      const hints = [];
      for (const [mType, list] of [
        ["movie", movieMetas],
        ["series", seriesMetas],
      ]) {
        for (const meta of list) {
          const dto = buildMovieOrSeriesDto({
            meta,
            type: mType,
            serverId: this.serverId,
            metadataStore: this.metadata,
            userId: authUserId,
          });
          if (!dto) continue;
          hints.push({
            ItemId: dto.Id,
            Id: dto.Id,
            Name: dto.Name,
            ProductionYear: dto.ProductionYear,
            PrimaryImageTag: dto.ImageTags.Primary,
            Type: dto.Type,
            RunTimeTicks: dto.RunTimeTicks,
            MediaType: dto.MediaType,
          });
        }
      }

      const sliced = hints.slice(0, limit);
      this._sendJson(req, res, 200, {
        SearchHints: sliced,
        TotalRecordCount: sliced.length,
      });
      return;
    }

    // -------------------------------------------------------------------------
    // 9. SHOWS: SEASONS & EPISODES
    // -------------------------------------------------------------------------
    const seasonsMatch = /^\/shows\/([^/]+)\/seasons$/i.exec(relPath);
    if (seasonsMatch) {
      const dec = decodeJellyfinId(seasonsMatch[1]);
      if (!dec || dec.kind !== "series") {
        this._sendJson(req, res, 200, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
        return;
      }
      const meta = await this.metadata.fetchMeta("series", dec.imdbId);
      const videos = Array.isArray(meta?.videos) ? meta.videos : [];
      const seasonCounts = new Map();
      for (const v of videos) {
        const s = Number.parseInt(v.season, 10);
        if (!Number.isFinite(s) || s < 0) continue;
        seasonCounts.set(s, (seasonCounts.get(s) || 0) + 1);
      }

      const seasonNums = [...seasonCounts.keys()].sort((a, b) => {
        if (a === 0) return 1; // Put Specials last
        if (b === 0) return -1;
        return a - b;
      });

      const items = seasonNums
        .map((s) =>
          buildSeasonDto({
            seriesMeta: meta,
            seasonNumber: s,
            episodeCount: seasonCounts.get(s),
            serverId: this.serverId,
            metadataStore: this.metadata,
            userId: authUserId,
          })
        )
        .filter(Boolean);

      this._sendJson(req, res, 200, {
        Items: items,
        TotalRecordCount: items.length,
        StartIndex: 0,
      });
      return;
    }

    const episodesMatch = /^\/shows\/([^/]+)\/episodes$/i.exec(relPath);
    if (episodesMatch) {
      const dec = decodeJellyfinId(episodesMatch[1]);
      // Note: Swiftfin's `EpisodeLibrary` passes `seasonID` in the `:seriesId` path slot
      // (`GET /Shows/{seasonID}/Episodes?seasonId={seasonID}`), so accept series, season, or episode IDs!
      if (
        !dec ||
        (dec.kind !== "series" && dec.kind !== "season" && dec.kind !== "episode")
      ) {
        this._sendJson(req, res, 200, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
        return;
      }

      const meta = await this.metadata.fetchMeta("series", dec.imdbId);
      const videos = Array.isArray(meta?.videos) ? meta.videos : [];

      const sortEpisodes = (list) =>
        list.slice().sort((a, b) => {
          const sa = Number(a.season) || 0;
          const sb = Number(b.season) || 0;
          if (sa !== sb) return sa - sb;
          return (Number(a.episode ?? a.number) || 0) - (Number(b.episode ?? b.number) || 0);
        });

      // Handle `AdjacentTo={episodeId}` (used by Swiftfin EpisodeMediaPlayerQueue for Next/Prev Episode)
      const adjacentToParam = normalizeGuid(getQueryParam(searchParams, "AdjacentTo"));
      if (adjacentToParam) {
        const adjDec = decodeJellyfinId(adjacentToParam);
        if (adjDec && adjDec.kind === "episode") {
          const regularSorted = sortEpisodes(
            videos.filter((v) => {
              const s = Number.parseInt(v.season, 10);
              return Number.isFinite(s) && s > 0;
            })
          );
          const pool =
            adjDec.season === 0
              ? sortEpisodes(videos.filter((v) => Number.isFinite(Number.parseInt(v.season, 10))))
              : regularSorted;

          const idx = pool.findIndex(
            (v) =>
              Number(v.season) === adjDec.season &&
              Number(v.episode ?? v.number) === adjDec.episode
          );

          const windowVideos =
            idx >= 0 ? pool.slice(Math.max(0, idx - 1), Math.min(pool.length, idx + 2)) : [];
          const items = windowVideos
            .map((video) =>
              buildEpisodeDto({
                seriesMeta: meta,
                video,
                serverId: this.serverId,
                metadataStore: this.metadata,
                userId: authUserId,
              })
            )
            .filter(Boolean);

          this._sendJson(req, res, 200, {
            Items: items,
            TotalRecordCount: items.length,
            StartIndex: 0,
          });
          return;
        }
      }

      const seasonIdParam = normalizeGuid(getQueryParam(searchParams, "SeasonId"));
      const seasonParam = getQueryParam(searchParams, "Season");
      let filterSeason = dec.kind === "season" ? dec.season : null;
      if (seasonIdParam) {
        const sDec = decodeJellyfinId(seasonIdParam);
        if (sDec && sDec.kind === "season") filterSeason = sDec.season;
      } else if (seasonParam !== "") {
        const parsedS = Number.parseInt(seasonParam, 10);
        if (Number.isFinite(parsedS)) filterSeason = parsedS;
      }

      const filtered = sortEpisodes(
        videos.filter((v) => {
          const s = Number.parseInt(v.season, 10);
          if (!Number.isFinite(s)) return false;
          if (filterSeason !== null && s !== filterSeason) return false;
          return true;
        })
      );

      const startIndex = Math.max(0, getQueryInt(searchParams, "StartIndex", 0));
      const limit = Math.min(getQueryInt(searchParams, "Limit", 100), 200);
      const items = filtered
        .slice(startIndex, startIndex + limit)
        .map((video) =>
          buildEpisodeDto({
            seriesMeta: meta,
            video,
            serverId: this.serverId,
            metadataStore: this.metadata,
            userId: authUserId,
          })
        )
        .filter(Boolean);

      this._sendJson(req, res, 200, {
        Items: items,
        TotalRecordCount: filtered.length,
        StartIndex: startIndex,
      });
      return;
    }

    // -------------------------------------------------------------------------
    // 10. SIMILAR ("More Like This"), MEDIA SEGMENTS, INTROS, SPECIAL FEATURES, TRAILERS, ANCESTORS
    // -------------------------------------------------------------------------
    const similarMatch = /^\/(?:items|movies|shows)\/([^/]+)\/similar$/i.exec(relPath);
    if (similarMatch && req.method === "GET") {
      const limit = Math.min(getQueryInt(searchParams, "Limit", 12), 24);
      const dec = decodeJellyfinId(similarMatch[1]);
      if (!dec || (dec.kind !== "movie" && dec.kind !== "series")) {
        this._sendJson(req, res, 200, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
        return;
      }

      const meta = await this.metadata.fetchMeta(dec.kind, dec.imdbId);
      const sourceGenres = Array.isArray(meta?.genres)
        ? meta.genres.filter((g) => typeof g === "string")
        : [];
      const sourceGenreSet = new Set(sourceGenres.map((g) => g.toLowerCase()));

      const rawCandidates = await this.metadata.fetchSimilarCandidates(dec.kind, sourceGenres);
      const seenIds = new Set([dec.id]);
      const scored = [];

      for (const candidateMeta of rawCandidates) {
        const dto = buildMovieOrSeriesDto({
          meta: candidateMeta,
          type: dec.kind,
          serverId: this.serverId,
          metadataStore: this.metadata,
          userId: authUserId,
        });
        if (!dto || seenIds.has(dto.Id)) continue;
        seenIds.add(dto.Id);

        let sharedGenres = 0;
        for (const g of dto.Genres || []) {
          if (sourceGenreSet.has(String(g).toLowerCase())) sharedGenres += 1;
        }
        scored.push({ dto, sharedGenres });
      }

      scored.sort((a, b) => b.sharedGenres - a.sharedGenres);
      const items = scored.slice(0, limit).map((x) => x.dto);

      this._sendJson(
        req,
        res,
        200,
        {
          Items: items,
          TotalRecordCount: items.length,
          StartIndex: 0,
        },
        "private, max-age=120"
      );
      return;
    }

    // Real Skip Intro / Recap / Credits via TheIntroDB v2 (`GET /MediaSegments/:itemId`)
    const segMatch = /^\/mediasegments\/([^/]+)$/i.exec(relPath);
    if (segMatch && req.method === "GET") {
      const dec = decodeJellyfinId(segMatch[1]);
      if (!dec || (dec.kind !== "movie" && dec.kind !== "episode")) {
        this._sendJson(req, res, 200, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
        return;
      }

      const cachedRuntime = this.runtimeCache.get(dec.id) || 0;
      let segments = await this.metadata.fetchMediaSegments(dec, cachedRuntime);

      const includeTypesParam = getQueryParam(searchParams, "IncludeSegmentTypes");
      if (includeTypesParam) {
        const allowed = new Set(
          includeTypesParam
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        );
        if (allowed.size > 0) {
          segments = segments.filter((s) => allowed.has(String(s.Type || "").toLowerCase()));
        }
      }

      this._sendJson(
        req,
        res,
        200,
        {
          Items: segments,
          TotalRecordCount: segments.length,
          StartIndex: 0,
        },
        "public, max-age=3600"
      );
      return;
    }

    if (
      /^\/items\/[^/]+\/(?:intros|themesongs|themevideos)$/i.test(lowerPath) ||
      /^\/users\/[^/]+\/items\/[^/]+\/intros$/i.test(lowerPath)
    ) {
      this._sendJson(req, res, 200, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
      return;
    }

    if (
      /^\/items\/[^/]+\/(?:specialfeatures|localtrailers)$/i.test(lowerPath) ||
      /^\/users\/[^/]+\/items\/[^/]+\/(?:specialfeatures|localtrailers)$/i.test(lowerPath)
    ) {
      this._sendJson(req, res, 200, []);
      return;
    }

    const ancestorsMatch = /^\/(?:users\/[^/]+\/)?items\/([^/]+)\/ancestors$/i.exec(relPath);
    if (ancestorsMatch && req.method === "GET") {
      const dec = decodeJellyfinId(ancestorsMatch[1]);
      const ancestors = [];
      if (dec?.kind === "episode") {
        const meta = await this.metadata.fetchMeta("series", dec.imdbId);
        if (meta) {
          const epCount = (meta.videos || []).filter((v) => Number(v.season) === dec.season).length;
          const seasonDto = buildSeasonDto({
            seriesMeta: meta,
            seasonNumber: dec.season,
            episodeCount: epCount,
            serverId: this.serverId,
            metadataStore: this.metadata,
            userId: authUserId,
          });
          const seriesDto = buildMovieOrSeriesDto({
            meta,
            type: "series",
            serverId: this.serverId,
            metadataStore: this.metadata,
            userId: authUserId,
          });
          if (seasonDto) ancestors.push(seasonDto);
          if (seriesDto) ancestors.push(seriesDto);
        }
        const tvView = await this.metadata.getViewById(LIB_SERIES_ID);
        ancestors.push(
          buildLibraryViewDto({
            id: LIB_SERIES_ID,
            name: tvView?.name || "TV Shows",
            collectionType: "tvshows",
            serverId: this.serverId,
          })
        );
      } else if (dec?.kind === "season") {
        const meta = await this.metadata.fetchMeta("series", dec.imdbId);
        if (meta) {
          const seriesDto = buildMovieOrSeriesDto({
            meta,
            type: "series",
            serverId: this.serverId,
            metadataStore: this.metadata,
            userId: authUserId,
          });
          if (seriesDto) ancestors.push(seriesDto);
        }
        const tvView = await this.metadata.getViewById(LIB_SERIES_ID);
        ancestors.push(
          buildLibraryViewDto({
            id: LIB_SERIES_ID,
            name: tvView?.name || "TV Shows",
            collectionType: "tvshows",
            serverId: this.serverId,
          })
        );
      } else if (dec?.kind === "movie" || dec?.kind === "series") {
        const libId = dec.kind === "movie" ? LIB_MOVIES_ID : LIB_SERIES_ID;
        const view = await this.metadata.getViewById(libId);
        ancestors.push(
          buildLibraryViewDto({
            id: libId,
            name: view?.name || (dec.kind === "movie" ? "Movies" : "TV Shows"),
            collectionType: dec.kind === "movie" ? "movies" : "tvshows",
            serverId: this.serverId,
          })
        );
      }
      this._sendJson(req, res, 200, ancestors);
      return;
    }

    if (/^\/items\/[^/]+\/thememedia$/i.test(lowerPath)) {
      this._sendJson(req, res, 200, {
        ThemeVideosResult: { Items: [], TotalRecordCount: 0, StartIndex: 0 },
        ThemeSongsResult: { Items: [], TotalRecordCount: 0, StartIndex: 0 },
        SoundtrackSongsResult: { Items: [], TotalRecordCount: 0, StartIndex: 0 },
      });
      return;
    }

    // -------------------------------------------------------------------------
    // 11. SINGLE ITEM DETAIL: GET /Users/:userId/Items/:itemId or /Items/:itemId
    // -------------------------------------------------------------------------
    const singleItemMatch = /^\/(?:users\/[^/]+\/)?items\/([^/]+)$/i.exec(relPath);
    if (singleItemMatch && req.method === "GET") {
      const normalizedItemId = normalizeGuid(singleItemMatch[1]);

      if (isGenreId(normalizedItemId)) {
        const gName = this.metadata.getGenreNameById(normalizedItemId);
        if (gName) {
          this._sendJson(
            req,
            res,
            200,
            buildGenreDto({ id: normalizedItemId, name: gName, serverId: this.serverId })
          );
          return;
        }
      }

      if (isPersonId(normalizedItemId)) {
        const person = this.metadata.getPersonById(normalizedItemId);
        if (person) {
          this._sendJson(
            req,
            res,
            200,
            buildPersonDto({
              id: person.id,
              name: person.name,
              role: person.role,
              photo: person.photo,
              serverId: this.serverId,
            })
          );
          return;
        }
      }

      const dec = decodeJellyfinId(normalizedItemId);
      if (!dec) {
        this._sendJson(req, res, 404, { error: "Item not found" });
        return;
      }

      if (dec.kind === "library") {
        const view = await this.metadata.getViewById(dec.id);
        const dto = buildLibraryViewDto({
          id: dec.id,
          name: view?.name || (dec.libraryType === "movie" ? "Movies" : "TV Shows"),
          collectionType: view?.collectionType || (dec.libraryType === "movie" ? "movies" : "tvshows"),
          serverId: this.serverId,
        });
        this._sendJson(req, res, 200, dto);
        return;
      }

      const meta = await this.metadata.fetchMeta(dec.stremioType, dec.imdbId);
      if (!meta) {
        this._sendJson(req, res, 404, { error: "Metadata not found" });
        return;
      }

      if (dec.kind === "movie") {
        const runtimeTicks = parseRuntimeToTicks(meta.runtime, 115);
        const rawSources = await this._resolveMediaSourcesForItem({
          decoded: dec,
          runtimeTicks,
          prefs,
          cfgKey: cfgPathPrefix,
          jfPublicBase,
          addonPublicBase,
        });
        const topIsHttp =
          rawSources[0] && this.mediaSourceCache.get(rawSources[0].Id)?.kind === "http";
        const upgradedSources = await this._upgradeMediaSourcesWithProbe(rawSources, {
          jfPublicBase,
          itemId: dec.id,
          activeProbe: Boolean(topIsHttp),
          maxActiveProbes: 1,
          timeoutMs: Math.min(this.config.mediaProbeTimeoutMs || 3500, 1500),
        });
        const rememberedAudio = this.metadata.getRememberedAudioSelection(dec.id, "", authUserId);
        const mediaSources = this._applyStreamPreferences(upgradedSources, {
          prefs,
          rememberedAudio,
          userId: authUserId,
          userApiKey: authUserToken,
        });
        const dto = buildMovieOrSeriesDto({
          meta,
          type: "movie",
          serverId: this.serverId,
          metadataStore: this.metadata,
          userId: authUserId,
          mediaSources,
        });
        this._sendJson(req, res, 200, dto);
        return;
      }

      if (dec.kind === "series") {
        const dto = buildMovieOrSeriesDto({
          meta,
          type: "series",
          serverId: this.serverId,
          metadataStore: this.metadata,
          userId: authUserId,
        });
        this._sendJson(req, res, 200, dto);
        return;
      }

      if (dec.kind === "season") {
        const epCount = (meta.videos || []).filter((v) => Number(v.season) === dec.season).length;
        const dto = buildSeasonDto({
          seriesMeta: meta,
          seasonNumber: dec.season,
          episodeCount: epCount,
          serverId: this.serverId,
          metadataStore: this.metadata,
          userId: authUserId,
        });
        this._sendJson(req, res, 200, dto);
        return;
      }

      if (dec.kind === "episode") {
        const video = (meta.videos || []).find(
          (v) =>
            Number(v.season) === dec.season &&
            Number(v.episode ?? v.number) === dec.episode
        );
        const runtimeTicks = parseRuntimeToTicks(video?.runtime || meta.runtime, 48);
        const rawSources = await this._resolveMediaSourcesForItem({
          decoded: dec,
          runtimeTicks,
          prefs,
          cfgKey: cfgPathPrefix,
          jfPublicBase,
          addonPublicBase,
        });
        const topIsHttp =
          rawSources[0] && this.mediaSourceCache.get(rawSources[0].Id)?.kind === "http";
        const upgradedSources = await this._upgradeMediaSourcesWithProbe(rawSources, {
          jfPublicBase,
          itemId: dec.id,
          activeProbe: Boolean(topIsHttp),
          maxActiveProbes: 1,
          timeoutMs: Math.min(this.config.mediaProbeTimeoutMs || 3500, 1500),
        });
        const rememberedAudio = this.metadata.getRememberedAudioSelection(
          dec.id,
          dec.imdbId,
          authUserId
        );
        const mediaSources = this._applyStreamPreferences(upgradedSources, {
          prefs,
          rememberedAudio,
          userId: authUserId,
          userApiKey: authUserToken,
        });
        const dto = buildEpisodeDto({
          seriesMeta: meta,
          video: video || { season: dec.season, episode: dec.episode },
          serverId: this.serverId,
          metadataStore: this.metadata,
          userId: authUserId,
          mediaSources,
        });
        this._sendJson(req, res, 200, dto);
        return;
      }
    }

    // -------------------------------------------------------------------------
    // 12. ITEMS LISTING, FILTERS & SEARCH: GET /Users/:userId/Items or /Items
    // -------------------------------------------------------------------------
    if (/^\/(?:users\/[^/]+\/)?items$/i.test(lowerPath) && req.method === "GET") {
      const idsParam = getQueryParam(searchParams, "Ids").trim();
      const parentId = normalizeGuid(getQueryParam(searchParams, "ParentId"));
      const rawSearchTerm = getQueryParam(searchParams, "SearchTerm").trim();
      const includeTypes = getQueryParam(searchParams, "IncludeItemTypes")
        .toLowerCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const startIndex = Math.max(0, getQueryInt(searchParams, "StartIndex", 0));
      const limit = Math.min(getQueryInt(searchParams, "Limit", 30), 100);
      const filtersParam = getQueryParam(searchParams, "Filters")
        .toLowerCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const isFavParam = getQueryParam(searchParams, "IsFavorite").toLowerCase();
      const isPlayedParam = getQueryParam(searchParams, "IsPlayed").toLowerCase();

      // Resolve Genre name from either `Genres=` or `GenreIds=`
      let genre = getQueryParam(searchParams, "Genres").split(",")[0]?.trim() || "";
      if (!genre) {
        const genreIdParam = normalizeGuid(getQueryParam(searchParams, "GenreIds").split(",")[0]);
        if (genreIdParam) genre = this.metadata.getGenreNameById(genreIdParam);
      }
      if (!genre && parentId && isGenreId(parentId)) {
        genre = this.metadata.getGenreNameById(parentId);
      }

      // Resolve Person search when tapping a cast member / director in Swiftfin
      let searchTerm = rawSearchTerm;
      if (!searchTerm) {
        const personNameParam = getQueryParam(searchParams, "Person").trim();
        const personIdParam = normalizeGuid(getQueryParam(searchParams, "PersonIds").split(",")[0]);
        if (personNameParam) {
          searchTerm = personNameParam;
        } else if (personIdParam) {
          searchTerm = this.metadata.getPersonById(personIdParam)?.name || "";
        } else if (parentId && isPersonId(parentId)) {
          searchTerm = this.metadata.getPersonById(parentId)?.name || "";
        }
      }

      // 12a. Direct batch lookup by `Ids=id1,id2,...`
      if (idsParam) {
        const idList = idsParam.split(",").map((s) => s.trim()).filter(Boolean);
        const items = await this._buildItemsByIds(idList, limit, authUserId);
        this._sendJson(req, res, 200, {
          Items: items,
          TotalRecordCount: items.length,
          StartIndex: 0,
        });
        return;
      }

      // 12b. User-state driven lists (Favorites / Resumable / Played) when browsing without SearchTerm
      if (!searchTerm && (filtersParam.includes("isfavorite") || isFavParam === "true")) {
        const favIds = this.metadata.getFavoriteItemIds(limit + startIndex, authUserId);
        let items = await this._buildItemsByIds(favIds, limit + startIndex, authUserId);
        if (includeTypes.length > 0) {
          items = items.filter((it) => includeTypes.includes(String(it.Type || "").toLowerCase()));
        }
        items = this._applyClientFiltersAndSort(items, searchParams);
        const sliced = items.slice(startIndex, startIndex + limit);
        this._sendJson(req, res, 200, {
          Items: sliced,
          TotalRecordCount: items.length,
          StartIndex: startIndex,
        });
        return;
      }

      if (!searchTerm && filtersParam.includes("isresumable")) {
        const pDec = parentId ? decodeJellyfinId(parentId) : null;
        let resumeIds = this.metadata.getResumableItemIds(
          Math.max((limit + startIndex) * 4, 50),
          authUserId
        );
        if (pDec?.kind === "series") {
          resumeIds = resumeIds.filter((id) => {
            const d = decodeJellyfinId(id);
            return d?.kind === "episode" && d.imdbId === pDec.imdbId;
          });
        } else if (pDec?.kind === "season") {
          resumeIds = resumeIds.filter((id) => {
            const d = decodeJellyfinId(id);
            return d?.kind === "episode" && d.imdbId === pDec.imdbId && d.season === pDec.season;
          });
        }
        let items = await this._buildItemsByIds(resumeIds, limit + startIndex, authUserId);
        if (includeTypes.length > 0) {
          items = items.filter((it) => includeTypes.includes(String(it.Type || "").toLowerCase()));
        }
        const sliced = items.slice(startIndex, startIndex + limit);
        this._sendJson(req, res, 200, {
          Items: sliced,
          TotalRecordCount: items.length,
          StartIndex: startIndex,
        });
        return;
      }

      if (!searchTerm && !parentId && (filtersParam.includes("isplayed") || isPlayedParam === "true")) {
        const playedIds = this.metadata.getPlayedItemIds(limit + startIndex, authUserId);
        let items = await this._buildItemsByIds(playedIds, limit + startIndex, authUserId);
        if (includeTypes.length > 0) {
          items = items.filter((it) => includeTypes.includes(String(it.Type || "").toLowerCase()));
        }
        const sliced = items.slice(startIndex, startIndex + limit);
        this._sendJson(req, res, 200, {
          Items: sliced,
          TotalRecordCount: items.length,
          StartIndex: startIndex,
        });
        return;
      }

      // 12c. Check if ParentId is a Series or Season (some clients browse seasons/episodes via /Items)
      if (parentId) {
        const pDec = decodeJellyfinId(parentId);
        if (pDec?.kind === "series") {
          const meta = await this.metadata.fetchMeta("series", pDec.imdbId);
          const videos = Array.isArray(meta?.videos) ? meta.videos : [];

          // Swiftfin calls `/Items?ParentId={seriesId}&IncludeItemTypes=Episode&Recursive=true`
          // to populate the Play button with the first available episode!
          if (includeTypes.includes("episode")) {
            const regularSorted = videos
              .filter((v) => {
                const s = Number.parseInt(v.season, 10);
                return Number.isFinite(s) && s > 0;
              })
              .sort((a, b) => {
                const sa = Number(a.season) || 0;
                const sb = Number(b.season) || 0;
                if (sa !== sb) return sa - sb;
                return (Number(a.episode ?? a.number) || 0) - (Number(b.episode ?? b.number) || 0);
              });
            const epPool = regularSorted.length > 0 ? regularSorted : videos;
            const epItems = epPool
              .slice(startIndex, startIndex + limit)
              .map((video) =>
                buildEpisodeDto({
                  seriesMeta: meta,
                  video,
                  serverId: this.serverId,
                  metadataStore: this.metadata,
                  userId: authUserId,
                })
              )
              .filter(Boolean);
            this._sendJson(req, res, 200, {
              Items: epItems,
              TotalRecordCount: epPool.length,
              StartIndex: startIndex,
            });
            return;
          }

          const seasonCounts = new Map();
          for (const v of videos) {
            const s = Number.parseInt(v.season, 10);
            if (Number.isFinite(s) && s >= 0) seasonCounts.set(s, (seasonCounts.get(s) || 0) + 1);
          }
          const items = [...seasonCounts.keys()]
            .sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b))
            .map((s) =>
              buildSeasonDto({
                seriesMeta: meta,
                seasonNumber: s,
                episodeCount: seasonCounts.get(s),
                serverId: this.serverId,
                metadataStore: this.metadata,
                userId: authUserId,
              })
            )
            .filter(Boolean);
          this._sendJson(req, res, 200, { Items: items, TotalRecordCount: items.length, StartIndex: 0 });
          return;
        }
        if (pDec?.kind === "season") {
          const meta = await this.metadata.fetchMeta("series", pDec.imdbId);
          const videos = (meta?.videos || [])
            .filter((v) => Number(v.season) === pDec.season)
            .sort((a, b) => (Number(a.episode ?? a.number) || 0) - (Number(b.episode ?? b.number) || 0));
          const items = videos
            .slice(startIndex, startIndex + limit)
            .map((video) =>
              buildEpisodeDto({
                seriesMeta: meta,
                video,
                serverId: this.serverId,
                metadataStore: this.metadata,
                userId: authUserId,
              })
            )
            .filter(Boolean);
          this._sendJson(req, res, 200, {
            Items: items,
            TotalRecordCount: videos.length,
            StartIndex: startIndex,
          });
          return;
        }
      }

      // 12d. Check if ParentId is a Dynamic Library View (e.g. TMDB Discover+ "Now Playing" / "Trending")
      if (parentId && !searchTerm && !isGenreId(parentId) && !isPersonId(parentId)) {
        const view = await this.metadata.getViewById(parentId);
        if (view) {
          const { metas, totalEstimate, reachedEnd } =
            await this.metadata.fetchCatalogWindowForView(view, {
              startIndex,
              limit,
              genre,
            });
          const rawItems = metas
            .map((meta) =>
              buildMovieOrSeriesDto({
                meta,
                type: view.type,
                serverId: this.serverId,
                metadataStore: this.metadata,
                userId: authUserId,
                parentId: view.id,
              })
            )
            .filter(Boolean);
          const filteredItems = this._applyClientFiltersAndSort(rawItems, searchParams);
          const sliced = filteredItems.slice(0, limit);
          const totalCount =
            filteredItems.length < rawItems.length
              ? filteredItems.length
              : reachedEnd
                ? Math.max(startIndex + sliced.length, totalEstimate)
                : totalEstimate;
          this._sendJson(
            req,
            res,
            200,
            {
              Items: sliced,
              TotalRecordCount: totalCount,
              StartIndex: startIndex,
            },
            "private, max-age=60"
          );
          return;
        }
      }

      const effectiveParentIsVirtual = isGenreId(parentId) || isPersonId(parentId);
      const wantMovies =
        parentId === LIB_MOVIES_ID ||
        ((!parentId || effectiveParentIsVirtual) &&
          (includeTypes.length === 0 || includeTypes.includes("movie")));
      const wantSeries =
        parentId === LIB_SERIES_ID ||
        ((!parentId || effectiveParentIsVirtual) &&
          (includeTypes.length === 0 || includeTypes.includes("series")));

      const tasks = [];
      if (wantMovies) {
        tasks.push(
          this.metadata
            .fetchCatalog("movie", { search: searchTerm, skip: startIndex, genre })
            .then((list) =>
              list.map((meta) =>
                buildMovieOrSeriesDto({
                  meta,
                  type: "movie",
                  serverId: this.serverId,
                  metadataStore: this.metadata,
                  userId: authUserId,
                })
              )
            )
        );
      }
      if (wantSeries) {
        tasks.push(
          this.metadata
            .fetchCatalog("series", { search: searchTerm, skip: startIndex, genre })
            .then((list) =>
              list.map((meta) =>
                buildMovieOrSeriesDto({
                  meta,
                  type: "series",
                  serverId: this.serverId,
                  metadataStore: this.metadata,
                  userId: authUserId,
                })
              )
            )
        );
      }

      const combined = this._applyClientFiltersAndSort(
        (await Promise.all(tasks)).flat().filter(Boolean),
        searchParams
      );
      const sliced = combined.slice(0, limit);

      this._sendJson(
        req,
        res,
        200,
        {
          Items: sliced,
          TotalRecordCount: searchTerm ? combined.length : Math.max(startIndex + sliced.length + 50, combined.length),
          StartIndex: startIndex,
        },
        "private, max-age=60"
      );
      return;
    }

    // -------------------------------------------------------------------------
    // 13. PLAYBACK INFO: GET|POST /Items/:itemId/PlaybackInfo
    // -------------------------------------------------------------------------
    const pbMatch = /^\/items\/([^/]+)\/playbackinfo$/i.exec(relPath);
    if (pbMatch) {
      const body = req.method === "POST" ? await readJsonBody(req) : {};
      const dec = decodeJellyfinId(pbMatch[1]);
      if (!dec || (dec.kind !== "movie" && dec.kind !== "episode")) {
        this._sendJson(req, res, 404, { error: "Playable item not found" });
        return;
      }

      const meta = await this.metadata.fetchMeta(dec.stremioType, dec.imdbId);
      const runtimeTicks = parseRuntimeToTicks(
        meta?.runtime,
        dec.kind === "movie" ? 115 : 48
      );
      const mediaSources = await this._resolveMediaSourcesForItem({
        decoded: dec,
        runtimeTicks,
        prefs,
        cfgKey: cfgPathPrefix,
        jfPublicBase,
        addonPublicBase,
      });

      const requestedMsId = normalizeGuid(
        body?.MediaSourceId ||
          body?.mediaSourceId ||
          getQueryParam(searchParams, "MediaSourceId")
      );
      const requestedSubIndex = parseOptionalInt(
        body?.SubtitleStreamIndex ??
          body?.subtitleStreamIndex ??
          getQueryParam(searchParams, "SubtitleStreamIndex")
      );
      const requestedAudioIndex = parseOptionalInt(
        body?.AudioStreamIndex ??
          body?.audioStreamIndex ??
          getQueryParam(searchParams, "AudioStreamIndex")
      );

      const matchedSources =
        requestedMsId && mediaSources.some((ms) => ms.Id === requestedMsId)
          ? mediaSources.filter((ms) => ms.Id === requestedMsId)
          : mediaSources;
      const upgradedSources = await this._upgradeMediaSourcesWithProbe(matchedSources, {
        targetMsId: requestedMsId,
        jfPublicBase,
        itemId: dec.id,
        activeProbe: true,
        maxActiveProbes: 1,
      });
      const rememberedAudio = this.metadata.getRememberedAudioSelection(
        dec.id,
        dec.kind === "episode" ? dec.imdbId : "",
        authUserId
      );
      const filteredSources = this._applyStreamPreferences(upgradedSources, {
        requestedSubIndex,
        requestedAudioIndex,
        prefs,
        rememberedAudio,
        userId: authUserId,
        userApiKey: authUserToken,
      });

      // Remember explicit audio track selection for resume & subsequent episodes
      if (
        requestedAudioIndex !== null &&
        requestedAudioIndex >= 0 &&
        this.metadata.getUserConfig(undefined, authUserId).RememberAudioSelections !== false
      ) {
        const primaryMs = filteredSources[0];
        const chosenTrack = primaryMs?.MediaStreams?.find(
          (s) => s.Type === "Audio" && s.Index === requestedAudioIndex
        );
        if (primaryMs && chosenTrack) {
          this.metadata.rememberAudioSelection(dec.id, {
            seriesImdbId: dec.kind === "episode" ? dec.imdbId : "",
            mediaSourceId: primaryMs.Id,
            audioIndex: requestedAudioIndex,
            language: chosenTrack.Language || "",
            userId: authUserId,
          });
        }
      }

      if (this.config.logLevel !== "silent") {
        const audioTracksCount =
          filteredSources[0]?.MediaStreams?.filter((s) => s.Type === "Audio").length || 0;
        this.logger.info?.(
          `[jellyfin] PlaybackInfo ${dec.stremioType}/${dec.stremioId} -> ${filteredSources.length} sources (audio=${filteredSources[0]?.DefaultAudioStreamIndex ?? -1}/${audioTracksCount}, subIdx=${filteredSources[0]?.DefaultSubtitleStreamIndex ?? -1})`
        );
      }

      this._sendJson(req, res, 200, {
        MediaSources: filteredSources,
        PlaySessionId: `${dec.id}-${Date.now()}`,
      });
      return;
    }

    // -------------------------------------------------------------------------
    // 14. EXTERNAL SUBTITLE DELIVERY:
    //     GET|HEAD /Videos/:itemId/:mediaSourceId/Subtitles/:index(/0)/Stream.srt
    // -------------------------------------------------------------------------
    const subMatch = /^\/videos\/([^/]+)\/([^/]+)\/subtitles\/(\d+)(?:\/\d+)?\/stream\.[a-z0-9]+$/i.exec(
      relPath
    );
    if (subMatch && (req.method === "GET" || req.method === "HEAD")) {
      const msid = normalizeGuid(subMatch[2]);
      const streamIndex = Number.parseInt(subMatch[3], 10);

      const msRecord = this.mediaSourceCache.get(msid);
      const subItem =
        msRecord?.subtitlesByIndex?.get(streamIndex) ||
        msRecord?.prevSubtitlesByIndex?.get(streamIndex) ||
        msRecord?.subtitles?.[streamIndex - 2];
      if (!subItem) {
        this._sendEmpty(res, 404);
        return;
      }

      // Resolve directly through our clean SRT proxy / bilingual merger
      const subUrl = subItem.url || "";
      const singleMatch = /\/sub\/([a-f0-9]{16})\.srt/i.exec(subUrl);
      const biMatch = /\/bilingual\/([a-f0-9]{16})\.srt/i.exec(subUrl);

      let srtText = null;
      if (biMatch) {
        srtText = await this.upstream.getMergedBilingualSrt(biMatch[1]);
      } else if (singleMatch) {
        srtText = await this.upstream.getCleanSingleSrt(singleMatch[1]);
      } else if (/^https?:\/\//i.test(subUrl)) {
        const key = this.upstream.registerSingleSub({ url: subUrl });
        srtText = await this.upstream.getCleanSingleSrt(key);
      }

      if (!srtText) {
        this._sendEmpty(res, 404);
        return;
      }

      this._sendSrt(req, res, srtText);
      return;
    }

    // -------------------------------------------------------------------------
    // 15. DIRECT VIDEO STREAMING:
    //     GET|HEAD /Videos/:itemId/stream(.ext)?MediaSourceId=...&Static=true
    // -------------------------------------------------------------------------
    const videoMatch = /^\/videos\/([^/]+)\/(?:stream(?:\.[a-z0-9]+)?|original(?:\.[a-z0-9]+)?)$/i.exec(
      relPath
    );
    if (videoMatch && (req.method === "GET" || req.method === "HEAD")) {
      const itemId = normalizeGuid(videoMatch[1]);
      const dec = decodeJellyfinId(itemId);
      const msid = normalizeGuid(getQueryParam(searchParams, "MediaSourceId"));

      let msRecord = msid ? this.mediaSourceCache.get(msid) : null;

      // If client omitted MediaSourceId or cache expired, resolve top stream automatically
      if (!msRecord && dec && (dec.kind === "movie" || dec.kind === "episode")) {
        const sources = await this._resolveMediaSourcesForItem({
          decoded: dec,
          runtimeTicks: undefined,
          prefs,
          cfgKey: cfgPathPrefix,
          jfPublicBase,
          addonPublicBase,
        });
        const picked = (msid && sources.find((s) => s.Id === msid)) || sources[0];
        if (picked) msRecord = this.mediaSourceCache.get(picked.Id);
      }

      if (!msRecord) {
        this._sendEmpty(res, 404);
        return;
      }

      const passiveSniffCallback =
        req.method === "GET" &&
        this.config.enableMediaProbe !== false &&
        !this.mediaProbeCache.get(this._buildProbeKey(msRecord))
          ? (buf, totalSize) =>
              this._handlePassiveMediaSniff(msRecord, buf, totalSize, { jfPublicBase })
          : null;

      // Direct HTTP / Debrid stream (Real-Debrid, TorBox, AllDebrid, etc.)
      if (msRecord.kind === "http" && msRecord.directUrl) {
        if (this.config.streamMode === "direct") {
          res.writeHead(307, {
            Location: msRecord.directUrl,
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
        if (this.config.logLevel !== "silent") {
          this.logger.info?.(
            `[jellyfin-play:http] ${req.method} ${msRecord.type}/${msRecord.rawId} range=${req.headers.range || "none"}`
          );
        }
        await this.stremioClient.proxyStream(req, res, msRecord.directUrl, {
          onInitialBytes: passiveSniffCallback,
        });
        return;
      }

      let fileIdx = Number.isInteger(msRecord.resolvedFileIdx)
        ? msRecord.resolvedFileIdx
        : msRecord.fileIdx;
      let finalFilename = msRecord.resolvedFilename || msRecord.filename;

      // TorrServer sorts `file_stats` alphabetically by path (unlike raw `.torrent` `info.files[]`
      // order reported by Torrentio), so always resolve exact 1-based TorrServer ID on Play (cached).
      if (
        !Number.isInteger(msRecord.resolvedFileIdx) &&
        (this.stremioClient.backend === "torrserver" ||
          fileIdx === null ||
          fileIdx === undefined ||
          fileIdx < 0)
      ) {
        if (
          msRecord.type === "movie" &&
          !msRecord.filenameHint &&
          this.stremioClient.backend === "stremio"
        ) {
          fileIdx = -1;
        } else {
          const resolved = await this.stremioClient.resolveFileIdx({
            infoHash: msRecord.infoHash,
            type: msRecord.type,
            id: msRecord.rawId,
            sources: msRecord.sources,
            filenameHint: msRecord.filenameHint,
          });
          fileIdx = resolved.fileIdx;
          finalFilename = resolved.filename || finalFilename;
          msRecord.resolvedFileIdx = fileIdx;
          msRecord.resolvedFilename = finalFilename;
        }
      }

      if (this.config.logLevel !== "silent") {
        this.logger.info?.(
          `[jellyfin-play:${this.stremioClient.backend}] ${req.method} ${msRecord.type}/${msRecord.rawId} ${msRecord.infoHash}/${fileIdx} range=${req.headers.range || "none"}`
        );
      }

      const internalUrl = this.stremioClient.buildEngineStreamUrl(
        this.stremioClient.getInternalBaseUrl(),
        msRecord.infoHash,
        fileIdx,
        msRecord.sources,
        finalFilename
      );

      await this.stremioClient.proxyStream(req, res, internalUrl, {
        extraHeaders: this.stremioClient.getBackendAuthHeaders(),
        onInitialBytes: passiveSniffCallback,
      });
      return;
    }

    // -------------------------------------------------------------------------
    // 16. PLAYBACK REPORTING & PLAYED / FAVORITE STATE
    // -------------------------------------------------------------------------
    if (
      (lowerPath === "/sessions/playing" ||
        lowerPath === "/sessions/playing/progress" ||
        lowerPath === "/sessions/playing/stopped") &&
      req.method === "POST"
    ) {
      const body = await readJsonBody(req);
      const itemId = normalizeGuid(body.ItemId || body.itemId);
      if (itemId) {
        const positionTicks = Number(body.PositionTicks ?? body.positionTicks ?? 0);
        const msId = normalizeGuid(body.MediaSourceId || body.mediaSourceId);
        const reportedAudioIdx = parseOptionalInt(
          body.AudioStreamIndex ?? body.audioStreamIndex
        );
        const dec = decodeJellyfinId(itemId);
        const msRecord = msId ? this.mediaSourceCache.get(msId) : null;

        if (
          reportedAudioIdx !== null &&
          reportedAudioIdx >= 0 &&
          this.metadata.getUserConfig(undefined, authUserId).RememberAudioSelections !== false
        ) {
          const matchedAudio = msRecord?.probedMedia?.audioTracks?.find(
            (t) => t.index === reportedAudioIdx
          );
          const fallbackLang =
            matchedAudio?.language ||
            (msRecord?.meta?.audioLangs?.[reportedAudioIdx - 1]
              ? normalizeLang(msRecord.meta.audioLangs[reportedAudioIdx - 1])
              : "");
          this.metadata.rememberAudioSelection(itemId, {
            seriesImdbId: dec?.kind === "episode" ? dec.imdbId : "",
            mediaSourceId: msId || "",
            audioIndex: reportedAudioIdx,
            language: fallbackLang,
            userId: authUserId,
          });
        }

        const cachedRuntime =
          msRecord?.runtimeTicks ||
          this.runtimeCache.get(itemId);
        const runtimeTicks =
          cachedRuntime || (dec?.kind === "movie" ? 115 * 600_000_000 : 48 * 600_000_000);
        const userData = this.metadata.updateProgress(itemId, {
          positionTicks,
          runtimeTicks,
          userId: authUserId,
        });

        // Smart Next-Episode Pre-warm: once viewer passes 80% of an episode,
        // silently warm torrent/subtitle JSON list for the next episode (zero video downloading).
        if (
          dec?.kind === "episode" &&
          runtimeTicks > 0 &&
          (userData.Played || positionTicks / runtimeTicks >= 0.8)
        ) {
          const prewarmKey = `${authUserId}|${dec.imdbId}:${dec.season}:${dec.episode}|${cfgPathPrefix}`;
          if (!this.prewarmedNextEp.get(prewarmKey)) {
            this.prewarmedNextEp.set(prewarmKey, true);
            void this._prewarmNextEpisode({
              imdbId: dec.imdbId,
              season: dec.season,
              episode: dec.episode,
              prefs,
              cfgKey: cfgPathPrefix,
              jfPublicBase,
              addonPublicBase,
              userId: authUserId,
            });
          }
        }
      }
      this._sendEmpty(res, 204);
      return;
    }

    const playedMatch = /^\/(?:users\/([^/]+)\/)?(?:playeditems|userplayeditems)\/([^/]+)$/i.exec(
      relPath
    );
    if (playedMatch && (req.method === "POST" || req.method === "DELETE")) {
      const targetProfile = this._resolveTargetProfile(playedMatch[1], authUser, {
        requireSelfOrAdmin: true,
      });
      if (!targetProfile) {
        this._sendJson(req, res, 403, { error: "Forbidden" });
        return;
      }
      const itemId = normalizeGuid(playedMatch[2]);
      const isPlayed = req.method === "POST";
      const dec = decodeJellyfinId(itemId);
      let data;
      if (dec && (dec.kind === "season" || dec.kind === "series")) {
        const meta = await this.metadata.fetchMeta("series", dec.imdbId);
        data = this.metadata.setCollectionPlayed(
          itemId,
          dec.imdbId,
          meta?.videos || [],
          isPlayed,
          { seasonNumber: dec.kind === "season" ? dec.season : null, userId: targetProfile.id }
        );
      } else {
        data = this.metadata.setPlayed(itemId, isPlayed, targetProfile.id);
      }
      this._sendJson(req, res, 200, data);
      return;
    }

    const favMatch = /^\/(?:users\/([^/]+)\/)?(?:favoriteitems|userfavoriteitems)\/([^/]+)$/i.exec(
      relPath
    );
    if (favMatch && (req.method === "POST" || req.method === "DELETE")) {
      const targetProfile = this._resolveTargetProfile(favMatch[1], authUser, {
        requireSelfOrAdmin: true,
      });
      if (!targetProfile) {
        this._sendJson(req, res, 403, { error: "Forbidden" });
        return;
      }
      const itemId = normalizeGuid(favMatch[2]);
      const data = this.metadata.setFavorite(itemId, req.method === "POST", targetProfile.id);
      this._sendJson(req, res, 200, data);
      return;
    }

    // Fallback for minor optional Jellyfin endpoints (e.g. LiveTv, Notifications, Plugins)
    if (lowerPath === "/livetv/info") {
      this._sendJson(req, res, 200, { Services: [], IsEnabled: false, EnabledUsers: [] });
      return;
    }

    if (this.config.logLevel !== "silent") {
      this.logger.warn?.(`[jellyfin-404] ${req.method} ${relPath}`);
    }
    this._sendJson(req, res, 404, { error: "Not found" });
  }
}
