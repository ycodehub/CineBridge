/**
 * Dynamic Stremio Catalog & Metadata store for the Jellyfin Virtual Server (/jf).
 *
 * Automatically inspects `/manifest.json` of `JELLYFIN_CATALOG_URL` (e.g. TMDB Discover+ Vietnamese,
 * TMDB Addon, Cinemeta, AIOMetadata) to discover:
 * - Browse catalogs -> exposed directly as Home Screen Libraries (Views) in Swiftfin/Streamyfin.
 * - Search catalogs -> used for native Vietnamese & English search in Swiftfin.
 * - Meta resource -> provides Vietnamese titles, overviews, genres, posters, and episode titles.
 *
 * Always falls back safely to Cinemeta (`JELLYFIN_FALLBACK_CATALOG_URL`) if the primary addon
 * times out, fails, lacks `meta`, or is missing series episode lists.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SingleFlightCache } from "../utils.js";
import { CircuitBreaker } from "../resilience.js";
import {
  LIB_MOVIES_ID,
  LIB_SERIES_ID,
  decodeJellyfinId,
  deriveUserId,
  encodeGenreId,
  encodeImdbItemId,
  encodeLibraryId,
  encodePersonId,
  normalizeGuid,
  normalizeUsernameKey,
  sanitizeProfileUsername,
} from "./ids.js";

const DEFAULT_FALLBACK_CATALOG = "https://v3-cinemeta.strem.io";
const CATALOG_STALE_TTL_MS = 2_700_000; // 45 min Stale-While-Revalidate window
const META_STALE_TTL_MS = 7_200_000; // 2h Stale-While-Revalidate window

// Maps localized TMDB Vietnamese genre names & common aliases to canonical English catalog options
const GENRE_ALIAS_CANDIDATES = new Map([
  ["phim hành động", ["Action", "Action & Adventure"]],
  ["hành động", ["Action", "Action & Adventure"]],
  ["action", ["Action", "Action & Adventure"]],
  ["phim phiêu lưu", ["Adventure", "Action & Adventure"]],
  ["phiêu lưu", ["Adventure", "Action & Adventure"]],
  ["adventure", ["Adventure", "Action & Adventure"]],
  ["phim hành động & phiêu lưu", ["Action & Adventure", "Action", "Adventure"]],
  ["hành động & phiêu lưu", ["Action & Adventure", "Action", "Adventure"]],
  ["action & adventure", ["Action & Adventure", "Action", "Adventure"]],
  ["phim hoạt hình", ["Animation"]],
  ["hoạt hình", ["Animation"]],
  ["animation", ["Animation"]],
  ["phim hài", ["Comedy"]],
  ["hài", ["Comedy"]],
  ["comedy", ["Comedy"]],
  ["phim hình sự", ["Crime"]],
  ["hình sự", ["Crime"]],
  ["crime", ["Crime"]],
  ["phim tài liệu", ["Documentary"]],
  ["tài liệu", ["Documentary"]],
  ["documentary", ["Documentary"]],
  ["phim chính kịch", ["Drama"]],
  ["chính kịch", ["Drama"]],
  ["drama", ["Drama"]],
  ["phim gia đình", ["Family"]],
  ["gia đình", ["Family"]],
  ["family", ["Family"]],
  ["phim giả tưởng", ["Fantasy", "Sci-Fi & Fantasy"]],
  ["giả tưởng", ["Fantasy", "Sci-Fi & Fantasy"]],
  ["fantasy", ["Fantasy", "Sci-Fi & Fantasy"]],
  ["phim khoa học viễn tưởng", ["Science Fiction", "Sci-Fi", "Sci-Fi & Fantasy"]],
  ["khoa học viễn tưởng", ["Science Fiction", "Sci-Fi", "Sci-Fi & Fantasy"]],
  ["sci-fi", ["Sci-Fi", "Science Fiction", "Sci-Fi & Fantasy"]],
  ["science fiction", ["Science Fiction", "Sci-Fi", "Sci-Fi & Fantasy"]],
  ["phim khoa học viễn tưởng & giả tưởng", ["Sci-Fi & Fantasy", "Science Fiction", "Sci-Fi", "Fantasy"]],
  ["khoa học viễn tưởng & giả tưởng", ["Sci-Fi & Fantasy", "Science Fiction", "Sci-Fi", "Fantasy"]],
  ["sci-fi & fantasy", ["Sci-Fi & Fantasy", "Science Fiction", "Sci-Fi", "Fantasy"]],
  ["phim lịch sử", ["History"]],
  ["lịch sử", ["History"]],
  ["history", ["History"]],
  ["phim kinh dị", ["Horror"]],
  ["kinh dị", ["Horror"]],
  ["horror", ["Horror"]],
  ["phim nhạc", ["Music"]],
  ["phim âm nhạc", ["Music"]],
  ["âm nhạc", ["Music"]],
  ["music", ["Music"]],
  ["phim bí ẩn", ["Mystery"]],
  ["bí ẩn", ["Mystery"]],
  ["mystery", ["Mystery"]],
  ["phim lãng mạn", ["Romance"]],
  ["lãng mạn", ["Romance"]],
  ["romance", ["Romance"]],
  ["phim gây cấn", ["Thriller"]],
  ["gây cấn", ["Thriller"]],
  ["thriller", ["Thriller"]],
  ["chương trình truyền hình", ["TV Movie"]],
  ["phim truyền hình", ["TV Movie"]],
  ["tv movie", ["TV Movie"]],
  ["phim chiến tranh", ["War", "War & Politics"]],
  ["chiến tranh", ["War", "War & Politics"]],
  ["war", ["War", "War & Politics"]],
  ["phim chiến tranh & chính trị", ["War & Politics", "War"]],
  ["chiến tranh & chính trị", ["War & Politics", "War"]],
  ["war & politics", ["War & Politics", "War"]],
  ["phim miền tây", ["Western"]],
  ["miền tây", ["Western"]],
  ["western", ["Western"]],
  ["trẻ em", ["Kids", "Family"]],
  ["phim trẻ em", ["Kids", "Family"]],
  ["kids", ["Kids", "Family"]],
  ["tin tức", ["News"]],
  ["news", ["News"]],
  ["thực tế", ["Reality"]],
  ["truyền hình thực tế", ["Reality"]],
  ["reality", ["Reality"]],
  ["phim dài tập", ["Soap"]],
  ["soap", ["Soap"]],
  ["trò chuyện", ["Talk"]],
  ["talk", ["Talk"]],
]);

/**
 * Translates any localized or aliased genre name (e.g. Vietnamese `"Phim Hành Động"`, `"Sci-Fi"`)
 * into the exact option accepted by a catalog addon's `extra[genre].options` (e.g. `"Action"`, `"Science Fiction"`).
 */
export function resolveGenreForCatalog(rawGenre, type = "movie", allowedOptions = []) {
  const clean = String(rawGenre || "").trim();
  if (!clean) return "";
  const lower = clean.toLowerCase();

  const normalizedAllowed = Array.isArray(allowedOptions)
    ? allowedOptions.filter((o) => typeof o === "string" && o.trim() && o.toLowerCase() !== "all")
    : [];

  if (normalizedAllowed.length > 0) {
    // 1. Direct case-insensitive match
    const direct = normalizedAllowed.find((o) => o.toLowerCase() === lower);
    if (direct) return direct;

    // 2. Match via VI <-> EN alias table (prefer series-style compound genres for series)
    const baseCandidates = GENRE_ALIAS_CANDIDATES.get(lower) || [];
    const orderedCandidates =
      type === "series"
        ? [
            ...baseCandidates.filter((c) => c.includes("&")),
            ...baseCandidates.filter((c) => !c.includes("&")),
          ]
        : [
            ...baseCandidates.filter((c) => !c.includes("&")),
            ...baseCandidates.filter((c) => c.includes("&")),
          ];

    for (const candidate of orderedCandidates) {
      const hit = normalizedAllowed.find((o) => o.toLowerCase() === candidate.toLowerCase());
      if (hit) return hit;
    }
    return "";
  }

  // Fallback when catalog didn't publish explicit options (e.g. generic addon / Cinemeta)
  const fallbackCandidates = GENRE_ALIAS_CANDIDATES.get(lower);
  if (fallbackCandidates?.length) {
    return type === "series"
      ? fallbackCandidates.find((c) => c.includes("&")) || fallbackCandidates[0]
      : fallbackCandidates[0];
  }
  return clean;
}

function extractCatalogGenreOptions(cat) {
  const extra = Array.isArray(cat?.extra) ? cat.extra : [];
  const genreExtra = extra.find((e) => e && e.name === "genre");
  const opts = Array.isArray(genreExtra?.options) ? genreExtra.options : [];
  return opts
    .map((o) => String(o || "").trim())
    .filter((o) => o && o.toLowerCase() !== "all");
}

const FALLBACK_GENRES = [
  "Action",
  "Adventure",
  "Animation",
  "Comedy",
  "Crime",
  "Documentary",
  "Drama",
  "Family",
  "Fantasy",
  "Horror",
  "Mystery",
  "Romance",
  "Sci-Fi",
  "Thriller",
];

export const DEFAULT_USER_CONFIG = {
  PlayDefaultAudioTrack: true,
  AudioLanguagePreference: "",
  SubtitleLanguagePreference: "",
  DisplayMissingEpisodes: false,
  GroupedFolders: [],
  SubtitleMode: "Default",
  DisplayCollectionsView: false,
  EnableLocalPassword: false,
  OrderedViews: [],
  LatestItemsExcludes: [],
  MyMediaExcludes: [],
  HidePlayedInLatest: false,
  RememberAudioSelections: true,
  RememberSubtitleSelections: true,
  EnableNextEpisodeAutoPlay: true,
};

function buildDefaultCinemetaDescriptor(baseUrl) {
  return {
    baseUrl,
    hasMeta: true,
    views: [
      {
        id: LIB_MOVIES_ID,
        name: "Movies",
        type: "movie",
        collectionType: "movies",
        catalogId: "top",
        sourceUrl: baseUrl,
        pageSize: 100,
      },
      {
        id: LIB_SERIES_ID,
        name: "TV Shows",
        type: "series",
        collectionType: "tvshows",
        catalogId: "top",
        sourceUrl: baseUrl,
        pageSize: 100,
      },
    ],
    searchCatalogs: {
      movie: { catalogId: "top", sourceUrl: baseUrl },
      series: { catalogId: "top", sourceUrl: baseUrl },
    },
  };
}

function hasResource(manifest, resourceName) {
  const resources = Array.isArray(manifest?.resources) ? manifest.resources : [];
  return resources.some((r) =>
    typeof r === "string" ? r === resourceName : r && r.name === resourceName
  );
}

function isSearchRequiredCatalog(cat) {
  const extra = Array.isArray(cat?.extra) ? cat.extra : [];
  const searchExtra = extra.find((e) => e && e.name === "search");
  if (!searchExtra) return false;
  if (searchExtra.isRequired) return true;
  // Also treat catalogs explicitly named/id'd as search-only (e.g. `tmdb-search-movie`)
  const idLower = String(cat.id || "").toLowerCase();
  const nameLower = String(cat.name || "").toLowerCase();
  return idLower.includes("search") || nameLower.includes("search");
}

function supportsSearchExtra(cat) {
  const extra = Array.isArray(cat?.extra) ? cat.extra : [];
  if (extra.some((e) => e && e.name === "search")) return true;
  const extraSupported = Array.isArray(cat?.extraSupported) ? cat.extraSupported : [];
  return extraSupported.includes("search");
}

export class JellyfinMetadataStore {
  constructor(config, logger = console) {
    this.config = config;
    this.logger = logger;

    this.descriptorCache = new SingleFlightCache(3_600_000, 10); // 1h manifest cache
    this.catalogCache = new SingleFlightCache(900_000, 300); // 15 min
    this.metaCache = new SingleFlightCache(1_800_000, 1000); // 30 min
    this.imageMap = new SingleFlightCache(3_600_000, 5000); // 60 min
    this.segmentsCache = new SingleFlightCache(86_400_000, 1000); // 24h Skip Intro cache
    this.segmentsBreaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 120_000 });

    this.primaryUsername = sanitizeProfileUsername(config.jellyfinUsername || "admin") || "admin";
    this.primaryUserId = deriveUserId(this.primaryUsername, config.secretToken);

    this.profiles = new Map(); // userId -> profile record
    this.profilesByCanonical = new Map(); // canonicalName -> userId
    this.watchStateByUser = new Map(); // userId -> Map<itemId, row>
    this.userSettingsByUser = new Map(); // userId -> { userConfig, displayPrefs: Map, audioSelections: Map }

    this.knownGenres = new Map(); // genreId -> displayName (from seen catalog/meta items)
    this.manifestGenres = new Map(); // genreId -> displayName (pre-loaded from manifest extra.options)
    this.knownPersons = new Map(); // personId -> { id, name, role, photo }

    this.usersFile = config.jellyfinDataDir
      ? path.join(config.jellyfinDataDir, "users.json")
      : "";
    this.stateFile = config.jellyfinDataDir
      ? path.join(config.jellyfinDataDir, "watch-state.json")
      : "";
    this.settingsFile = config.jellyfinDataDir
      ? path.join(config.jellyfinDataDir, "user-settings.json")
      : "";
    this._saveTimer = null;
    this._settingsSaveTimer = null;

    this._ensurePrimaryProfile();
    this._loadUsers();
    this._loadWatchState();
    this._loadUserSettings();
  }

  _resolveUserKey(userId) {
    const norm = normalizeGuid(userId);
    return norm || this.primaryUserId;
  }

  _getUserWatchMap(userId) {
    const key = this._resolveUserKey(userId);
    let map = this.watchStateByUser.get(key);
    if (!map) {
      map = new Map();
      this.watchStateByUser.set(key, map);
    }
    return map;
  }

  _getUserSettingsBucket(userId) {
    const key = this._resolveUserKey(userId);
    let bucket = this.userSettingsByUser.get(key);
    if (!bucket) {
      bucket = {
        userConfig: { ...DEFAULT_USER_CONFIG },
        displayPrefs: new Map(),
        audioSelections: new Map(),
      };
      this.userSettingsByUser.set(key, bucket);
    }
    return bucket;
  }

  _ensurePrimaryProfile() {
    const canonical = normalizeUsernameKey(this.primaryUsername) || "admin";
    const nowIso = new Date().toISOString();
    const existing = this.profiles.get(this.primaryUserId);
    if (existing) {
      existing.username = this.primaryUsername;
      existing.canonicalName = canonical;
      existing.isPrimary = true;
      existing.isAdmin = Boolean(this.config.jellyfinIsAdmin);
      this.profilesByCanonical.set(canonical, this.primaryUserId);
      return existing;
    }
    const profile = {
      id: this.primaryUserId,
      username: this.primaryUsername,
      canonicalName: canonical,
      isPrimary: true,
      isAdmin: Boolean(this.config.jellyfinIsAdmin),
      passwordHash: "",
      tokenVersion: 0,
      createdAt: nowIso,
      lastLoginAt: nowIso,
    };
    this.profiles.set(profile.id, profile);
    this.profilesByCanonical.set(canonical, profile.id);
    return profile;
  }

  _loadUsers() {
    if (!this.usersFile) return;
    try {
      if (!fs.existsSync(this.usersFile)) return;
      const parsed = JSON.parse(fs.readFileSync(this.usersFile, "utf8"));
      const rawList = Array.isArray(parsed?.profiles) ? parsed.profiles : [];
      for (const row of rawList) {
        const cleanName = sanitizeProfileUsername(row?.username);
        if (!cleanName) continue;
        const canonical = normalizeUsernameKey(cleanName);
        if (!canonical) continue;
        const derivedId = deriveUserId(canonical, this.config.secretToken);
        const isPrimary = derivedId === this.primaryUserId;
        const profile = {
          id: derivedId,
          username: isPrimary ? this.primaryUsername : cleanName,
          canonicalName: canonical,
          isPrimary,
          isAdmin: isPrimary ? Boolean(this.config.jellyfinIsAdmin) : Boolean(row?.isAdmin),
          passwordHash: typeof row?.passwordHash === "string" ? row.passwordHash : "",
          tokenVersion: Math.max(0, Number.parseInt(row?.tokenVersion, 10) || 0),
          createdAt: typeof row?.createdAt === "string" ? row.createdAt : new Date().toISOString(),
          lastLoginAt:
            typeof row?.lastLoginAt === "string" ? row.lastLoginAt : new Date().toISOString(),
        };
        this.profiles.set(profile.id, profile);
        this.profilesByCanonical.set(canonical, profile.id);
      }
      this._ensurePrimaryProfile();
    } catch (err) {
      this.logger.warn?.(`[jellyfin] could not load user profiles: ${err.message}`);
    }
  }

  _saveUsersSync() {
    if (!this.usersFile) return;
    try {
      fs.mkdirSync(path.dirname(this.usersFile), { recursive: true });
      const payload = {
        version: 1,
        profiles: this.listProfiles(),
      };
      fs.writeFileSync(this.usersFile, JSON.stringify(payload, null, 2), "utf8");
    } catch (err) {
      this.logger.warn?.(`[jellyfin] could not save user profiles: ${err.message}`);
    }
  }

  getProfileById(userId) {
    const id = normalizeGuid(userId);
    if (!id) return null;
    return this.profiles.get(id) || null;
  }

  getProfileByUsername(rawUsername) {
    const canonical = normalizeUsernameKey(rawUsername);
    if (!canonical) return null;
    const id = this.profilesByCanonical.get(canonical);
    return id ? this.profiles.get(id) || null : null;
  }

  listProfiles() {
    return [...this.profiles.values()].sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.username.localeCompare(b.username);
    });
  }

  createProfile(rawUsername, { isAdmin = false } = {}) {
    const cleanName = sanitizeProfileUsername(rawUsername);
    if (!cleanName) return null;
    const canonical = normalizeUsernameKey(cleanName);
    const existingId = this.profilesByCanonical.get(canonical);
    if (existingId && this.profiles.has(existingId)) {
      return this.profiles.get(existingId);
    }

    const id = deriveUserId(canonical, this.config.secretToken);
    const nowIso = new Date().toISOString();
    const profile = {
      id,
      username: cleanName,
      canonicalName: canonical,
      isPrimary: id === this.primaryUserId,
      isAdmin: id === this.primaryUserId ? Boolean(this.config.jellyfinIsAdmin) : Boolean(isAdmin),
      passwordHash: "",
      tokenVersion: 0,
      createdAt: nowIso,
      lastLoginAt: nowIso,
    };
    this.profiles.set(profile.id, profile);
    this.profilesByCanonical.set(canonical, profile.id);
    this._saveUsersSync();
    return profile;
  }

  touchProfileLogin(userId) {
    const profile = this.getProfileById(userId);
    if (!profile) return;
    profile.lastLoginAt = new Date().toISOString();
    this._saveUsersSync();
  }

  setProfilePasswordHash(userId, passwordHash, { bumpTokenVersion = false } = {}) {
    const profile = this.getProfileById(userId);
    if (!profile) return null;
    profile.passwordHash = typeof passwordHash === "string" ? passwordHash : "";
    if (bumpTokenVersion) {
      profile.tokenVersion = (Number(profile.tokenVersion) || 0) + 1;
    }
    this._saveUsersSync();
    return profile;
  }

  deleteProfile(userId) {
    const profile = this.getProfileById(userId);
    if (!profile || profile.isPrimary) return false;
    this.profiles.delete(profile.id);
    this.profilesByCanonical.delete(profile.canonicalName);
    this.watchStateByUser.delete(profile.id);
    this.userSettingsByUser.delete(profile.id);
    this._saveUsersSync();
    this._scheduleSave();
    this._scheduleSettingsSave();
    return true;
  }

  listProfileSummaries() {
    return this.listProfiles().map((p) => {
      const watchMap = this.watchStateByUser.get(p.id);
      let watchedCount = 0;
      let favoriteCount = 0;
      if (watchMap) {
        for (const row of watchMap.values()) {
          if (row?.played) watchedCount += 1;
          if (row?.isFavorite) favoriteCount += 1;
        }
      }
      return {
        id: p.id,
        username: p.username,
        isPrimary: Boolean(p.isPrimary),
        isAdmin: Boolean(p.isAdmin),
        hasCustomPassword: Boolean(p.passwordHash),
        watchedCount,
        favoriteCount,
        createdAt: p.createdAt,
        lastLoginAt: p.lastLoginAt,
      };
    });
  }

  get primaryBases() {
    const raw =
      Array.isArray(this.config.jellyfinCatalogUrls) && this.config.jellyfinCatalogUrls.length > 0
        ? this.config.jellyfinCatalogUrls
        : [this.config.jellyfinCatalogUrl || DEFAULT_FALLBACK_CATALOG];
    const clean = [...new Set(raw.map((u) => String(u || "").trim().replace(/\/+$/, "")).filter(Boolean))];
    return clean.length > 0 ? clean : [DEFAULT_FALLBACK_CATALOG];
  }

  get primaryBase() {
    return this.primaryBases[0];
  }

  get fallbackBase() {
    return (this.config.jellyfinFallbackCatalogUrl || DEFAULT_FALLBACK_CATALOG).replace(/\/+$/, "");
  }

  get maxViews() {
    return Number(this.config.jellyfinMaxViews) || 15;
  }

  clearCatalogCaches() {
    this.descriptorCache.store.clear();
    this.catalogCache.store.clear();
    this.metaCache.store.clear();
    this.imageMap.store.clear();
    this.knownGenres.clear();
    this.manifestGenres.clear();
  }

  _loadWatchState() {
    if (!this.stateFile) return;
    try {
      if (fs.existsSync(this.stateFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
        if (parsed && typeof parsed === "object") {
          if (parsed.version === 2 && parsed.users && typeof parsed.users === "object") {
            for (const [uid, itemsObj] of Object.entries(parsed.users)) {
              if (!itemsObj || typeof itemsObj !== "object") continue;
              const map = this._getUserWatchMap(uid);
              for (const [itemId, row] of Object.entries(itemsObj)) {
                if (row && typeof row === "object") map.set(itemId, row);
              }
            }
          } else {
            // Transparent v1 -> v2 migration into the primary profile
            const primaryMap = this._getUserWatchMap(this.primaryUserId);
            for (const [k, v] of Object.entries(parsed)) {
              if (v && typeof v === "object") primaryMap.set(k, v);
            }
          }
        }
      }
    } catch (err) {
      this.logger.warn?.(`[jellyfin] could not load watch state: ${err.message}`);
    }
  }

  _loadUserSettings() {
    if (!this.settingsFile) return;
    try {
      if (fs.existsSync(this.settingsFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.settingsFile, "utf8"));
        const hydrateBucket = (uid, raw) => {
          if (!raw || typeof raw !== "object") return;
          const bucket = this._getUserSettingsBucket(uid);
          if (raw.userConfig && typeof raw.userConfig === "object") {
            bucket.userConfig = { ...DEFAULT_USER_CONFIG, ...raw.userConfig };
          }
          if (raw.displayPrefs && typeof raw.displayPrefs === "object") {
            for (const [k, v] of Object.entries(raw.displayPrefs)) {
              if (v && typeof v === "object") bucket.displayPrefs.set(k, v);
            }
          }
          if (raw.audioSelections && typeof raw.audioSelections === "object") {
            for (const [k, v] of Object.entries(raw.audioSelections)) {
              if (v && typeof v === "object") bucket.audioSelections.set(k, v);
            }
          }
        };

        if (parsed?.version === 2 && parsed.users && typeof parsed.users === "object") {
          for (const [uid, raw] of Object.entries(parsed.users)) {
            hydrateBucket(uid, raw);
          }
        } else if (parsed && typeof parsed === "object") {
          // Transparent v1 -> v2 migration into the primary profile
          hydrateBucket(this.primaryUserId, parsed);
        }
      }
    } catch (err) {
      this.logger.warn?.(`[jellyfin] could not load user settings: ${err.message}`);
    }
  }

  _scheduleSave() {
    if (!this.stateFile) return;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
        const users = {};
        for (const [uid, map] of this.watchStateByUser.entries()) {
          if (map.size > 0) {
            users[uid] = Object.fromEntries(map.entries());
          }
        }
        fs.writeFileSync(
          this.stateFile,
          JSON.stringify({ version: 2, users }, null, 2),
          "utf8"
        );
      } catch (err) {
        this.logger.warn?.(`[jellyfin] could not save watch state: ${err.message}`);
      }
    }, 1000);
    this._saveTimer.unref?.();
  }

  _scheduleSettingsSave() {
    if (!this.settingsFile) return;
    if (this._settingsSaveTimer) return;
    this._settingsSaveTimer = setTimeout(() => {
      this._settingsSaveTimer = null;
      try {
        fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true });
        const users = {};
        for (const [uid, bucket] of this.userSettingsByUser.entries()) {
          users[uid] = {
            userConfig: bucket.userConfig,
            displayPrefs: Object.fromEntries(bucket.displayPrefs.entries()),
            audioSelections: Object.fromEntries(bucket.audioSelections.entries()),
          };
        }
        fs.writeFileSync(
          this.settingsFile,
          JSON.stringify({ version: 2, users }, null, 2),
          "utf8"
        );
      } catch (err) {
        this.logger.warn?.(`[jellyfin] could not save user settings: ${err.message}`);
      }
    }, 500);
    this._settingsSaveTimer.unref?.();
  }

  getUserConfig(defaultOrderedViews = [LIB_MOVIES_ID, LIB_SERIES_ID], userId = null) {
    const bucket = this._getUserSettingsBucket(userId);
    const merged = { ...DEFAULT_USER_CONFIG, ...bucket.userConfig };
    if (!Array.isArray(merged.OrderedViews) || merged.OrderedViews.length === 0) {
      merged.OrderedViews = [...defaultOrderedViews];
    }
    return merged;
  }

  updateUserConfig(patch, userId = null) {
    const bucket = this._getUserSettingsBucket(userId);
    if (!patch || typeof patch !== "object") return this.getUserConfig(undefined, userId);
    const allowedKeys = Object.keys(DEFAULT_USER_CONFIG);
    for (const key of allowedKeys) {
      const camelKey = key[0].toLowerCase() + key.slice(1);
      if (patch[key] !== undefined) {
        bucket.userConfig[key] = patch[key];
      } else if (patch[camelKey] !== undefined) {
        bucket.userConfig[key] = patch[camelKey];
      }
    }
    this._scheduleSettingsSave();
    return this.getUserConfig(undefined, userId);
  }

  getDisplayPreferences(prefId = "usersettings", client = "Swiftfin", userId = null) {
    const bucket = this._getUserSettingsBucket(userId);
    const key = String(prefId || "usersettings").toLowerCase();
    const saved = bucket.displayPrefs.get(key);
    return {
      Id: prefId || "usersettings",
      SortBy: "SortName",
      SortOrder: "Ascending",
      RememberIndexing: false,
      RememberSorting: false,
      PrimaryImageHeight: 250,
      PrimaryImageWidth: 250,
      CustomPrefs: {},
      ScrollDirection: "Horizontal",
      ShowBackdrop: true,
      ShowSidebar: false,
      Client: client || "Swiftfin",
      ...(saved || {}),
    };
  }

  updateDisplayPreferences(prefId = "usersettings", body = {}, userId = null) {
    const bucket = this._getUserSettingsBucket(userId);
    const key = String(prefId || "usersettings").toLowerCase();
    const prev = this.getDisplayPreferences(prefId, "Swiftfin", userId);
    const next = {
      ...prev,
      ...(body && typeof body === "object" ? body : {}),
      Id: prefId || prev.Id,
      CustomPrefs: {
        ...(prev.CustomPrefs || {}),
        ...(body?.CustomPrefs && typeof body.CustomPrefs === "object" ? body.CustomPrefs : {}),
      },
    };
    bucket.displayPrefs.set(key, next);
    this._scheduleSettingsSave();
    return next;
  }

  rememberAudioSelection(
    itemId,
    { seriesImdbId = "", mediaSourceId = "", audioIndex = null, language = "", userId = null } = {}
  ) {
    if (!itemId) return;
    const bucket = this._getUserSettingsBucket(userId);
    const nowIso = new Date().toISOString();
    const put = (key, value) => {
      if (bucket.audioSelections.has(key)) bucket.audioSelections.delete(key);
      else if (bucket.audioSelections.size >= 500) {
        const oldest = bucket.audioSelections.keys().next().value;
        if (oldest !== undefined) bucket.audioSelections.delete(oldest);
      }
      bucket.audioSelections.set(key, value);
    };

    const cleanLang = language && language !== "und" ? String(language).toLowerCase() : "";
    put(itemId, {
      mediaSourceId: mediaSourceId || "",
      audioIndex: Number.isInteger(audioIndex) ? audioIndex : null,
      language: cleanLang,
      updatedAt: nowIso,
    });

    // Also persist series-level audio language preference so next episodes inherit user choice
    if (seriesImdbId && cleanLang) {
      put(`series:${seriesImdbId}`, {
        language: cleanLang,
        updatedAt: nowIso,
      });
    }
    this._scheduleSettingsSave();
  }

  getRememberedAudioSelection(itemId, seriesImdbId = "", userId = null) {
    const bucket = this._getUserSettingsBucket(userId);
    return {
      item: itemId ? bucket.audioSelections.get(itemId) || null : null,
      series: seriesImdbId ? bucket.audioSelections.get(`series:${seriesImdbId}`) || null : null,
    };
  }

  rememberGenres(genres) {
    if (!Array.isArray(genres)) return;
    for (const raw of genres) {
      const name = String(raw || "").trim();
      if (!name) continue;
      const id = encodeGenreId(name);
      if (id && !this.knownGenres.has(id)) {
        if (this.knownGenres.size >= 200) {
          const oldest = this.knownGenres.keys().next().value;
          if (oldest) this.knownGenres.delete(oldest);
        }
        this.knownGenres.set(id, name);
      }
    }
  }

  getKnownGenres() {
    if (this.knownGenres.size > 0) {
      return [...this.knownGenres.entries()]
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }
    if (this.manifestGenres.size > 0) {
      return [...this.manifestGenres.entries()]
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }
    return FALLBACK_GENRES.map((name) => ({ id: encodeGenreId(name), name }));
  }

  getGenreNameById(genreId) {
    const direct = this.knownGenres.get(genreId) || this.manifestGenres.get(genreId);
    if (direct) return direct;
    const fallback = FALLBACK_GENRES.find((name) => encodeGenreId(name) === genreId);
    return fallback || "";
  }

  rememberPerson(name, role = "Actor", photo = "") {
    const clean = String(name || "").trim();
    if (!clean) return null;
    const id = encodePersonId(clean);
    if (!id) return null;
    const cleanPhoto = typeof photo === "string" && /^https?:\/\//i.test(photo.trim()) ? photo.trim() : "";
    const existing = this.knownPersons.get(id);
    if (!existing) {
      if (this.knownPersons.size >= 1000) {
        const oldest = this.knownPersons.keys().next().value;
        if (oldest) this.knownPersons.delete(oldest);
      }
      this.knownPersons.set(id, { id, name: clean, role: role || "Actor", photo: cleanPhoto });
    } else if (cleanPhoto && !existing.photo) {
      existing.photo = cleanPhoto;
    }
    if (cleanPhoto) {
      this.rememberImage(id, "primary", cleanPhoto);
    }
    return id;
  }

  getPersonById(personId) {
    return this.knownPersons.get(personId) || null;
  }

  getKnownPersons(limit = 50) {
    return [...this.knownPersons.values()].slice(0, limit);
  }

  getUserData(itemId, userId = null) {
    const watchState = this._getUserWatchMap(userId);
    const row = watchState.get(itemId);
    return {
      PlaybackPositionTicks: row?.positionTicks || 0,
      PlayCount: row?.playCount || 0,
      IsFavorite: Boolean(row?.isFavorite),
      Played: Boolean(row?.played),
      LastPlayedDate: row?.lastPlayedDate || undefined,
      PlayedPercentage: row?.playedPercentage || undefined,
      Key: itemId,
      ItemId: itemId,
    };
  }

  updateProgress(itemId, { positionTicks = 0, runtimeTicks = 0, played = null, userId = null } = {}) {
    const watchState = this._getUserWatchMap(userId);
    const prev = watchState.get(itemId) || {};
    const pos = Math.max(0, Number(positionTicks) || 0);
    const pct =
      runtimeTicks > 0
        ? Math.min(100, Math.round((pos / runtimeTicks) * 1000) / 10)
        : prev.playedPercentage;
    const isPlayed =
      played !== null
        ? Boolean(played)
        : pct !== undefined && pct >= 90
          ? true
          : Boolean(prev.played);

    const next = {
      ...prev,
      positionTicks: isPlayed ? 0 : pos,
      playCount: isPlayed ? Math.max(1, prev.playCount || 0) : prev.playCount || 0,
      played: isPlayed,
      playedPercentage: isPlayed ? 100 : pct,
      lastPlayedDate: new Date().toISOString(),
    };
    watchState.set(itemId, next);
    this._scheduleSave();
    return this.getUserData(itemId, userId);
  }

  setPlayed(itemId, played, userId = null) {
    const watchState = this._getUserWatchMap(userId);
    const prev = watchState.get(itemId) || {};
    const next = {
      ...prev,
      positionTicks: 0,
      played: Boolean(played),
      playCount: played ? Math.max(1, prev.playCount || 0) : 0,
      playedPercentage: played ? 100 : 0,
      lastPlayedDate: new Date().toISOString(),
    };
    watchState.set(itemId, next);
    this._scheduleSave();
    return this.getUserData(itemId, userId);
  }

  /**
   * Computes real watched/unplayed episode statistics for a Series or single Season
   * so Swiftfin displays accurate unplayed badges and completion progress.
   */
  getCollectionWatchStats(imdbId, videos = [], { seasonNumber = null, userId = null } = {}) {
    const watchState = this._getUserWatchMap(userId);
    const list = (Array.isArray(videos) ? videos : []).filter((v) => {
      const s = Number.parseInt(v?.season, 10);
      const e = Number.parseInt(v?.episode ?? v?.number, 10);
      if (!Number.isFinite(s) || !Number.isFinite(e)) return false;
      if (seasonNumber !== null) return s === seasonNumber;
      return s > 0; // Exclude Season 0 Specials from series-level regular count
    });

    const totalEpisodes = list.length;
    if (totalEpisodes === 0) {
      return {
        totalEpisodes: 0,
        playedEpisodes: 0,
        unplayedCount: undefined,
        playedPercentage: undefined,
        allPlayed: false,
      };
    }

    let playedEpisodes = 0;
    for (const v of list) {
      const s = Number.parseInt(v.season, 10);
      const e = Number.parseInt(v.episode ?? v.number, 10);
      const epId = encodeImdbItemId("episode", imdbId, s, e);
      if (epId && watchState.get(epId)?.played) {
        playedEpisodes += 1;
      }
    }

    const unplayedCount = Math.max(0, totalEpisodes - playedEpisodes);
    const playedPercentage = Math.round((playedEpisodes / totalEpisodes) * 1000) / 10;
    return {
      totalEpisodes,
      playedEpisodes,
      unplayedCount,
      playedPercentage,
      allPlayed: playedEpisodes === totalEpisodes,
    };
  }

  /**
   * Cascades Mark Played / Unplayed across all episodes of a Season or Series
   * so checkmarks, unplayed badges, and Next Up stay 100% in sync.
   */
  setCollectionPlayed(
    collectionItemId,
    imdbId,
    videos = [],
    played,
    { seasonNumber = null, userId = null } = {}
  ) {
    const watchState = this._getUserWatchMap(userId);
    const nowIso = new Date().toISOString();
    const list = (Array.isArray(videos) ? videos : []).filter((v) => {
      const s = Number.parseInt(v?.season, 10);
      const e = Number.parseInt(v?.episode ?? v?.number, 10);
      if (!Number.isFinite(s) || !Number.isFinite(e)) return false;
      if (seasonNumber !== null) return s === seasonNumber;
      return s > 0;
    });

    for (const v of list) {
      const s = Number.parseInt(v.season, 10);
      const e = Number.parseInt(v.episode ?? v.number, 10);
      const epId = encodeImdbItemId("episode", imdbId, s, e);
      if (!epId) continue;
      const prev = watchState.get(epId) || {};
      watchState.set(epId, {
        ...prev,
        positionTicks: 0,
        played: Boolean(played),
        playCount: played ? Math.max(1, prev.playCount || 0) : 0,
        playedPercentage: played ? 100 : 0,
        lastPlayedDate: nowIso,
      });
    }

    const base = this.setPlayed(collectionItemId, played, userId);
    const stats = this.getCollectionWatchStats(imdbId, videos, { seasonNumber, userId });
    return {
      ...base,
      UnplayedItemCount: stats.unplayedCount,
      PlayedPercentage: stats.playedPercentage ?? base.PlayedPercentage,
      Played: stats.totalEpisodes > 0 ? stats.allPlayed : base.Played,
    };
  }

  /**
   * Fetches Skip Intro / Recap / Credits segments from TheIntroDB v2 (zero API key,
   * 24h cached, strict 1.8s timeout + CircuitBreaker so it never stalls playback).
   */
  async fetchMediaSegments(decoded, runtimeTicks = 0) {
    if (!this.config.enableSkipIntro || !this.config.skipIntroBaseUrl) return [];
    if (!decoded?.imdbId || (decoded.kind !== "movie" && decoded.kind !== "episode")) {
      return [];
    }

    const cacheKey = `${decoded.id}|${runtimeTicks || 0}`;
    const breakerKey = `segments:${this.config.skipIntroBaseUrl}`;

    return this.segmentsCache.getOrLoad(
      cacheKey,
      async () => {
        if (!this.segmentsBreaker.canRequest(breakerKey)) return [];
        const qs = new URLSearchParams({ imdb_id: decoded.imdbId });
        if (decoded.kind === "episode") {
          qs.set("season", String(decoded.season));
          qs.set("episode", String(decoded.episode));
        }
        const url = `${this.config.skipIntroBaseUrl}/v2/media?${qs.toString()}`;
        try {
          const res = await fetch(url, {
            headers: { accept: "application/json", "user-agent": this.config.userAgent },
            signal: AbortSignal.timeout(1800),
          });
          if (res.status === 404) {
            this.segmentsBreaker.recordSuccess(breakerKey);
            return [];
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          this.segmentsBreaker.recordSuccess(breakerKey);

          const typeMap = [
            ["intro", "Intro"],
            ["recap", "Recap"],
            ["credits", "Outro"],
            ["outro", "Outro"],
            ["preview", "Preview"],
          ];

          const segments = [];
          for (const [srcKey, jfType] of typeMap) {
            const rawArr = Array.isArray(data?.[srcKey])
              ? data[srcKey]
              : data?.[srcKey] && typeof data[srcKey] === "object"
                ? [data[srcKey]]
                : [];

            rawArr.forEach((seg, idx) => {
              if (!seg || typeof seg !== "object") return;
              const startMs =
                seg.start_ms === null || seg.start_ms === undefined
                  ? 0
                  : Number(seg.start_ms);
              if (!Number.isFinite(startMs) || startMs < 0) return;

              const startTicks = Math.round(startMs * 10_000);
              let endTicks = 0;
              if (seg.end_ms === null || seg.end_ms === undefined) {
                endTicks =
                  runtimeTicks > startTicks
                    ? runtimeTicks
                    : startTicks + 300_000_000; // +30s safe fallback when credits end is open
              } else {
                const endMs = Number(seg.end_ms);
                if (!Number.isFinite(endMs)) return;
                endTicks = Math.round(endMs * 10_000);
              }

              if (endTicks <= startTicks) return;

              const segId = crypto
                .createHash("sha256")
                .update(`seg|${decoded.id}|${jfType}|${idx}|${startTicks}|${endTicks}`)
                .digest("hex")
                .slice(0, 32);

              segments.push({
                Id: segId,
                ItemId: decoded.id,
                Type: jfType,
                StartTicks: startTicks,
                EndTicks: endTicks,
              });
            });
          }

          segments.sort((a, b) => a.StartTicks - b.StartTicks);
          return segments;
        } catch (err) {
          this.segmentsBreaker.recordFailure(breakerKey, err.message);
          this.logger.warn?.(`[jellyfin] Skip Intro lookup failed (${decoded.stremioId}): ${err.message}`);
          return [];
        }
      },
      // Cache genuine hits and genuine 404 empty lists only when circuit breaker stayed healthy
      { shouldCache: () => this.segmentsBreaker.canRequest(breakerKey) }
    );
  }

  setFavorite(itemId, isFavorite, userId = null) {
    const watchState = this._getUserWatchMap(userId);
    const prev = watchState.get(itemId) || {};
    const next = { ...prev, isFavorite: Boolean(isFavorite) };
    watchState.set(itemId, next);
    this._scheduleSave();
    return this.getUserData(itemId, userId);
  }

  getResumableItemIds(limit = 12, userId = null) {
    const watchState = this._getUserWatchMap(userId);
    return [...watchState.entries()]
      .filter(([, v]) => !v.played && v.positionTicks > 0)
      .sort((a, b) =>
        String(b[1].lastPlayedDate || "").localeCompare(String(a[1].lastPlayedDate || ""))
      )
      .slice(0, limit)
      .map(([id]) => id);
  }

  getFavoriteItemIds(limit = 50, userId = null) {
    const watchState = this._getUserWatchMap(userId);
    return [...watchState.entries()]
      .filter(([, v]) => Boolean(v.isFavorite))
      .sort((a, b) =>
        String(b[1].lastPlayedDate || "").localeCompare(String(a[1].lastPlayedDate || ""))
      )
      .slice(0, limit)
      .map(([id]) => id);
  }

  getPlayedItemIds(limit = 50, userId = null) {
    const watchState = this._getUserWatchMap(userId);
    return [...watchState.entries()]
      .filter(([, v]) => Boolean(v.played))
      .sort((a, b) =>
        String(b[1].lastPlayedDate || "").localeCompare(String(a[1].lastPlayedDate || ""))
      )
      .slice(0, limit)
      .map(([id]) => id);
  }

  /**
   * Returns latest watched episode progress per series (sorted most recent first)
   * so `/Shows/NextUp` can compute the true next unwatched episode.
   */
  getLatestWatchedEpisodesBySeries(limit = 12, userId = null) {
    const watchState = this._getUserWatchMap(userId);
    const byImdb = new Map();
    for (const [id, row] of watchState.entries()) {
      if (!row?.played) continue;
      const dec = decodeJellyfinId(id);
      if (!dec || dec.kind !== "episode") continue;
      const prev = byImdb.get(dec.imdbId);
      const isNewer =
        !prev ||
        dec.season > prev.season ||
        (dec.season === prev.season && dec.episode > prev.episode);
      if (isNewer) {
        byImdb.set(dec.imdbId, {
          imdbId: dec.imdbId,
          season: dec.season,
          episode: dec.episode,
          lastPlayedDate: row.lastPlayedDate || "",
        });
      }
    }
    return [...byImdb.values()]
      .sort((a, b) => String(b.lastPlayedDate).localeCompare(String(a.lastPlayedDate)))
      .slice(0, limit);
  }

  /**
   * Finds the next unwatched regular episode after `(afterSeason, afterEpisode)` for a series.
   * Reused by both `/Shows/NextUp` and silent Next-Episode Pre-warm.
   */
  async findNextUnwatchedEpisode(imdbId, afterSeason, afterEpisode, userId = null) {
    const meta = await this.fetchMeta("series", imdbId);
    const videos = (Array.isArray(meta?.videos) ? meta.videos : [])
      .filter((v) => Number.isFinite(Number(v.season)) && Number(v.season) > 0)
      .sort((a, b) => {
        const sa = Number(a.season);
        const sb = Number(b.season);
        if (sa !== sb) return sa - sb;
        return (Number(a.episode ?? a.number) || 0) - (Number(b.episode ?? b.number) || 0);
      });

    const nextVideo = videos.find((v) => {
      const s = Number(v.season);
      const e = Number(v.episode ?? v.number);
      const isAfter = s > afterSeason || (s === afterSeason && e > afterEpisode);
      if (!isAfter) return false;
      const epId = encodeImdbItemId("episode", imdbId, s, e);
      return epId && !this.getUserData(epId, userId).Played;
    });

    if (!meta || !nextVideo) return null;
    const season = Number(nextVideo.season);
    const episode = Number(nextVideo.episode ?? nextVideo.number);
    return {
      meta,
      video: nextVideo,
      season,
      episode,
      episodeId: encodeImdbItemId("episode", imdbId, season, episode),
    };
  }

  rememberImage(itemId, type, url) {
    if (!itemId || !url) return;
    this.imageMap.set(`${itemId}:${String(type).toLowerCase()}`, url);
  }

  getRememberedImage(itemId, type) {
    return this.imageMap.get(`${itemId}:${String(type).toLowerCase()}`) || "";
  }

  async _fetchJson(url, timeoutMs = Math.max(this.config.upstreamTimeoutMs, 6500)) {
    const res = await fetch(url, {
      headers: {
        accept: "application/json",
        "user-agent": this.config.userAgent,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return res.json();
  }

  /**
   * Discovers and merges browse views, search catalogs, and meta sources across
   * ONE OR MULTIPLE configured Stremio catalog addons in parallel.
   * Uses fair-share view budgeting so verbose addons never starve other configured addons.
   */
  async getCatalogDescriptor() {
    const bases = this.primaryBases;
    if (bases.length === 1 && bases[0] === DEFAULT_FALLBACK_CATALOG) {
      return buildDefaultCinemetaDescriptor(bases[0]);
    }

    const cacheKey = `${bases.join("|")}|max=${this.maxViews}`;
    return this.descriptorCache.getOrLoad(cacheKey, async () => {
      const manifests = await Promise.all(
        bases.map(async (baseUrl) => {
          if (baseUrl === DEFAULT_FALLBACK_CATALOG) {
            return {
              baseUrl,
              addonName: "Cinemeta",
              manifest: {
                name: "Cinemeta",
                resources: ["catalog", "meta"],
                catalogs: [
                  { type: "movie", id: "top", name: "Movies", pageSize: 100, extra: [{ name: "search" }, { name: "genre" }] },
                  { type: "series", id: "top", name: "TV Shows", pageSize: 100, extra: [{ name: "search" }, { name: "genre" }] },
                ],
              },
            };
          }
          try {
            const manifest = await this._fetchJson(`${baseUrl}/manifest.json`, 6000);
            const addonName = String(manifest?.name || "Catalog").trim();
            return { baseUrl, addonName, manifest };
          } catch (err) {
            this.logger.warn?.(
              `[jellyfin] primary catalog manifest failed (${baseUrl}), skipping/falling back: ${err.message}`
            );
            return null;
          }
        })
      );

      const healthy = manifests.filter(Boolean);
      if (healthy.length === 0) {
        return buildDefaultCinemetaDescriptor(this.fallbackBase);
      }

      const searchCatalogs = { movie: [], series: [] };
      const seenSearch = new Set();
      const metaSources = [];
      const browseGroups = [];

      for (const { baseUrl, addonName, manifest } of healthy) {
        if (hasResource(manifest, "meta") && !metaSources.includes(baseUrl)) {
          metaSources.push(baseUrl);
        }

        const rawCatalogs = Array.isArray(manifest?.catalogs) ? manifest.catalogs : [];
        const relevant = rawCatalogs.filter(
          (c) => c && (c.type === "movie" || c.type === "series") && c.id
        );

        const groupCandidates = [];
        for (const cat of relevant) {
          if (supportsSearchExtra(cat)) {
            const sKey = `${cat.type}|${baseUrl}|${cat.id}`;
            if (!seenSearch.has(sKey)) {
              seenSearch.add(sKey);
              searchCatalogs[cat.type].push({
                catalogId: String(cat.id),
                sourceUrl: baseUrl,
              });
            }
          }
          if (!isSearchRequiredCatalog(cat)) {
            groupCandidates.push({
              ...cat,
              _sourceUrl: baseUrl,
              _addonName: addonName,
            });
          }
        }
        if (groupCandidates.length > 0) {
          browseGroups.push(groupCandidates);
        }
      }

      if (browseGroups.length === 0) {
        return buildDefaultCinemetaDescriptor(this.fallbackBase);
      }

      // Fair-share view budgeting so Addon #2/#3 are never starved by a large Addon #1
      const maxViews = this.maxViews;
      let selectedCandidates = [];
      if (browseGroups.length === 1) {
        selectedCandidates = browseGroups[0].slice(0, maxViews);
      } else {
        const floor = Math.max(2, Math.floor(maxViews / browseGroups.length));
        const quotas = browseGroups.map((g) => Math.min(g.length, floor));
        let used = quotas.reduce((a, b) => a + b, 0);
        let remaining = Math.max(0, maxViews - used);
        for (let i = 0; i < browseGroups.length && remaining > 0; i += 1) {
          const extraAvailable = browseGroups[i].length - quotas[i];
          if (extraAvailable > 0) {
            const add = Math.min(extraAvailable, remaining);
            quotas[i] += add;
            remaining -= add;
          }
        }
        for (let i = 0; i < browseGroups.length; i += 1) {
          selectedCandidates.push(...browseGroups[i].slice(0, quotas[i]));
        }
      }

      // Disambiguate duplicate names across types (movie vs series) and across addons
      const nameTypeCounts = new Map();
      const nameTotalCounts = new Map();
      for (const cat of selectedCandidates) {
        const baseName = String(cat.name || cat.id).trim().toLowerCase();
        nameTotalCounts.set(baseName, (nameTotalCounts.get(baseName) || 0) + 1);
        const ntKey = `${baseName}|${cat.type}`;
        nameTypeCounts.set(ntKey, (nameTypeCounts.get(ntKey) || 0) + 1);
      }

      const firstMovieIdx = selectedCandidates.findIndex((c) => c.type === "movie");
      const firstSeriesIdx = selectedCandidates.findIndex((c) => c.type === "series");

      const views = [];
      let nextExtraIdx = 3;

      const formatViewName = (cat) => {
        const rawName = String(cat.name || cat.id).trim();
        const lower = rawName.toLowerCase();
        const typeSuffix = cat.type === "movie" ? "Movies" : "TV Shows";
        const sameNameAndType = (nameTypeCounts.get(`${lower}|${cat.type}`) || 0) > 1;
        const sameNameDiffType = (nameTotalCounts.get(lower) || 0) > (nameTypeCounts.get(`${lower}|${cat.type}`) || 0);
        let label = rawName;
        if (sameNameDiffType) label = `${label} (${typeSuffix})`;
        if (sameNameAndType && cat._addonName) {
          const shortAddon = cat._addonName.slice(0, 18).trim();
          label = `${label} · ${shortAddon}`;
        }
        return label;
      };

      selectedCandidates.forEach((cat, idx) => {
        let viewId;
        if (idx === firstMovieIdx) viewId = LIB_MOVIES_ID;
        else if (idx === firstSeriesIdx) viewId = LIB_SERIES_ID;
        else {
          viewId = encodeLibraryId(nextExtraIdx);
          nextExtraIdx += 1;
        }

        const genreOptions = extractCatalogGenreOptions(cat);
        for (const g of genreOptions) {
          const gId = encodeGenreId(g);
          if (gId && !this.manifestGenres.has(gId)) this.manifestGenres.set(gId, g);
        }

        views.push({
          id: viewId,
          name: formatViewName(cat),
          type: cat.type,
          collectionType: cat.type === "movie" ? "movies" : "tvshows",
          catalogId: String(cat.id),
          sourceUrl: cat._sourceUrl,
          addonName: cat._addonName,
          pageSize: Number(cat.pageSize) > 0 ? Number(cat.pageSize) : 20,
          genreOptions,
        });
      });

      return {
        baseUrl: healthy[0].baseUrl,
        baseUrls: healthy.map((h) => h.baseUrl),
        metaSources,
        hasMeta: metaSources.length > 0,
        views,
        searchCatalogs: {
          movie:
            searchCatalogs.movie.length > 0
              ? searchCatalogs.movie
              : [{ catalogId: "top", sourceUrl: this.fallbackBase }],
          series:
            searchCatalogs.series.length > 0
              ? searchCatalogs.series
              : [{ catalogId: "top", sourceUrl: this.fallbackBase }],
        },
      };
    });
  }

  async getLibraryViews() {
    const desc = await this.getCatalogDescriptor();
    return desc.views;
  }

  async getViewById(viewId) {
    const views = await this.getLibraryViews();
    return views.find((v) => v.id === viewId) || null;
  }

  async _fetchCatalogUrl(baseUrl, type, catalogId, { search = "", skip = 0, genre = "" } = {}) {
    const extraParts = [];
    if (search) extraParts.push(`search=${encodeURIComponent(search)}`);
    if (genre) extraParts.push(`genre=${encodeURIComponent(genre)}`);
    if (skip > 0 && !search) extraParts.push(`skip=${skip}`);

    const suffix = extraParts.length ? `/${extraParts.join("&")}` : "";
    const url = `${baseUrl}/catalog/${encodeURIComponent(type)}/${encodeURIComponent(catalogId)}${suffix}.json`;

    return this.catalogCache.getOrLoad(
      url,
      async () => {
        try {
          const data = await this._fetchJson(url);
          return Array.isArray(data?.metas) ? data.metas : [];
        } catch (err) {
          this.logger.warn?.(`[jellyfin] catalog fetch failed (${url}): ${err.message}`);
          return [];
        }
      },
      {
        shouldCache: (list) => Array.isArray(list) && list.length > 0,
        staleTtlMs: search ? 0 : CATALOG_STALE_TTL_MS,
      }
    );
  }

  async fetchCatalogForView(view, { skip = 0, genre = "" } = {}) {
    if (!view) return [];
    const mappedGenre = genre
      ? resolveGenreForCatalog(genre, view.type, view.genreOptions)
      : "";
    const metas = await this._fetchCatalogUrl(view.sourceUrl, view.type, view.catalogId, {
      skip,
      genre: mappedGenre,
    });
    if (metas.length > 0 || view.sourceUrl === this.fallbackBase || skip > 0) {
      return metas;
    }
    // Safe fallback to Cinemeta if primary addon returned empty for page 1
    const fbGenre = genre ? resolveGenreForCatalog(genre, view.type, []) : "";
    return this._fetchCatalogUrl(this.fallbackBase, view.type, "top", { skip, genre: fbGenre });
  }

  /**
   * Fetches an exact `[startIndex, startIndex + limit)` window aligned cleanly to the catalog's
   * native `pageSize` (e.g. 20 for TMDB Discover+, 100 for Cinemeta) across up to 3 parallel pages,
   * eliminating pagination gaps and reporting accurate end-of-catalog counts.
   */
  async fetchCatalogWindowForView(view, { startIndex = 0, limit = 30, genre = "" } = {}) {
    if (!view) return { metas: [], totalEstimate: 0, reachedEnd: true };
    const pageSize = Math.max(10, Number(view.pageSize) || 20);
    const firstSkip = Math.floor(startIndex / pageSize) * pageSize;
    const endTarget = startIndex + limit;

    const skips = [];
    for (let s = firstSkip; s < endTarget && skips.length < 3; s += pageSize) {
      skips.push(s);
    }

    const pages = await Promise.all(
      skips.map((skip) => this.fetchCatalogForView(view, { skip, genre }))
    );

    const seen = new Set();
    const merged = [];
    let reachedEnd = false;

    for (const page of pages) {
      if (!Array.isArray(page) || page.length < pageSize) {
        reachedEnd = true;
      }
      for (const meta of Array.isArray(page) ? page : []) {
        const key = String(meta?.imdb_id || meta?.imdbId || meta?.id || "");
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(meta);
      }
    }

    const localOffset = Math.max(0, startIndex - firstSkip);
    const windowMetas = merged.slice(localOffset, localOffset + limit);
    const totalEstimate = reachedEnd
      ? firstSkip + merged.length
      : Math.max(startIndex + windowMetas.length + pageSize, firstSkip + merged.length);

    return {
      metas: windowMetas,
      totalEstimate,
      reachedEnd,
    };
  }

  async fetchCatalog(type, { search = "", skip = 0, genre = "" } = {}) {
    const desc = await this.getCatalogDescriptor();

    if (search) {
      const rawTarget = desc.searchCatalogs[type];
      const targets = Array.isArray(rawTarget) ? rawTarget : rawTarget ? [rawTarget] : [];
      const selected = targets.slice(0, 2);
      const lists = await Promise.all(
        selected.map((target) =>
          this._fetchCatalogUrl(target.sourceUrl, type, target.catalogId, { search })
        )
      );
      const seen = new Set();
      const merged = [];
      for (const list of lists) {
        for (const meta of Array.isArray(list) ? list : []) {
          const k = String(meta?.imdb_id || meta?.imdbId || meta?.id || "");
          if (!k || seen.has(k)) continue;
          seen.add(k);
          merged.push(meta);
        }
      }
      if (merged.length > 0 || selected.some((t) => t.sourceUrl === this.fallbackBase)) {
        return merged;
      }
      return this._fetchCatalogUrl(this.fallbackBase, type, "top", { search });
    }

    // Prefer a broad view (Popular / Top Rated / Trending) that supports genre filtering
    // when browsing globally by genre (avoids narrow theatrical lists like "Now Playing").
    const typeViews = desc.views.filter((v) => v.type === type);
    const preferredView =
      (genre &&
        (typeViews.find(
          (v) =>
            /popular|top rated|trending/i.test(v.name) &&
            Array.isArray(v.genreOptions) &&
            v.genreOptions.length > 0
        ) ||
          typeViews.find((v) => Array.isArray(v.genreOptions) && v.genreOptions.length > 0))) ||
      typeViews[0];

    if (preferredView) {
      return this.fetchCatalogForView(preferredView, { skip, genre });
    }
    const fbGenre = genre ? resolveGenreForCatalog(genre, type, []) : "";
    return this._fetchCatalogUrl(this.fallbackBase, type, "top", { skip, genre: fbGenre });
  }

  /**
   * Fetches broad genre-matched recommendations for `/Items/:id/Similar` ("More Like This"),
   * preferring broad catalogs (Popular / Top Rated / Trending) over small theatrical lists like Now Playing.
   */
  async fetchSimilarCandidates(type, genres = []) {
    const desc = await this.getCatalogDescriptor();
    const typeViews = desc.views.filter((v) => v.type === type);
    const broadView =
      typeViews.find(
        (v) =>
          /popular|top rated|trending/i.test(v.name) &&
          Array.isArray(v.genreOptions) &&
          v.genreOptions.length > 0
      ) ||
      typeViews.find((v) => /popular|top rated|trending/i.test(v.name)) ||
      typeViews[0] ||
      null;

    const primaryGenre = Array.isArray(genres) && genres.length > 0 ? genres[0] : "";
    let metas = [];
    if (broadView) {
      metas = await this.fetchCatalogForView(broadView, { genre: primaryGenre });
      if (metas.length < 4 && primaryGenre) {
        const extra = await this.fetchCatalogForView(broadView, {});
        metas = [...metas, ...extra];
      }
    } else {
      const fbGenre = primaryGenre ? resolveGenreForCatalog(primaryGenre, type, []) : "";
      metas = await this._fetchCatalogUrl(this.fallbackBase, type, "top", { genre: fbGenre });
    }
    return metas;
  }

  /**
   * Fetches item metadata preferring the primary Vietnamese/TMDB addon,
   * automatically falling back to (or merging episode lists from) Cinemeta when needed.
   */
  async fetchMeta(type, imdbId) {
    const key = `${this.primaryBases.join("|")}|${type}|${imdbId}`;
    return this.metaCache.getOrLoad(key, async () => {
      const desc = await this.getCatalogDescriptor();
      let primaryMeta = null;

      const metaBases =
        Array.isArray(desc.metaSources) && desc.metaSources.length > 0
          ? desc.metaSources
          : desc.hasMeta && desc.baseUrl
            ? [desc.baseUrl]
            : [];

      for (const baseUrl of metaBases) {
        if (baseUrl === this.fallbackBase) continue;
        try {
          const url = `${baseUrl}/meta/${encodeURIComponent(type)}/${encodeURIComponent(imdbId)}.json`;
          const data = await this._fetchJson(url, 6000);
          if (data?.meta && typeof data.meta === "object") {
            primaryMeta = data.meta;
            break;
          }
        } catch (err) {
          this.logger.warn?.(
            `[jellyfin] primary meta failed (${baseUrl} ${type}/${imdbId}), trying next/fallback: ${err.message}`
          );
        }
      }

      // If primary returned complete metadata (and for series, includes episode videos), return it
      const hasVideos =
        type !== "series" ||
        (Array.isArray(primaryMeta?.videos) && primaryMeta.videos.length > 0);
      if (primaryMeta && hasVideos) {
        return primaryMeta;
      }

      // Fallback to Cinemeta (and merge Cinemeta episodes into Vietnamese primaryMeta if available)
      try {
        const fbUrl = `${this.fallbackBase}/meta/${encodeURIComponent(type)}/${encodeURIComponent(imdbId)}.json`;
        const fbData = await this._fetchJson(fbUrl, 6000);
        const fbMeta = fbData?.meta || null;
        if (primaryMeta && fbMeta) {
          return {
            ...fbMeta,
            ...primaryMeta,
            videos:
              Array.isArray(primaryMeta.videos) && primaryMeta.videos.length > 0
                ? primaryMeta.videos
                : fbMeta.videos || [],
          };
        }
        return primaryMeta || fbMeta;
      } catch (err) {
        this.logger.warn?.(`[jellyfin] fallback meta failed (${type}/${imdbId}): ${err.message}`);
        return primaryMeta;
      }
    }, { shouldCache: (val) => Boolean(val), staleTtlMs: META_STALE_TTL_MS });
  }
}
