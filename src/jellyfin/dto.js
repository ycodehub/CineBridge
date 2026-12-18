/**
 * Strict Jellyfin 10.10 DTO builders tuned for `jellyfin-sdk-swift` (Swiftfin),
 * Streamyfin, and Infuse (Direct Mode).
 */

import {
  LIB_MOVIES_ID,
  LIB_SERIES_ID,
  encodeGenreId,
  encodeImdbItemId,
  encodePersonId,
} from "./ids.js";
import { getLanguageDisplayName, normalizeLang } from "../utils.js";
import { channelLayoutFromCount } from "../mediaProbe.js";

export const TICKS_PER_MINUTE = 600_000_000;
export const SERVER_VERSION = "10.10.3";

export function parseRuntimeToTicks(runtime, fallbackMinutes = 0) {
  if (typeof runtime === "number" && runtime > 0) {
    return Math.round(runtime * TICKS_PER_MINUTE);
  }
  if (typeof runtime === "string" && runtime.trim()) {
    const lower = runtime.toLowerCase();
    let minutes = 0;
    const h = lower.match(/(\d+)\s*h/);
    const m = lower.match(/(\d+)\s*m/);
    if (h) minutes += Number.parseInt(h[1], 10) * 60;
    if (m) minutes += Number.parseInt(m[1], 10);
    if (!h && !m) {
      const n = lower.match(/(\d+)/);
      if (n) minutes = Number.parseInt(n[1], 10);
    }
    if (minutes > 0) return minutes * TICKS_PER_MINUTE;
  }
  return fallbackMinutes > 0 ? fallbackMinutes * TICKS_PER_MINUTE : undefined;
}

function parseYear(meta) {
  const raw = meta?.year ?? meta?.releaseInfo ?? meta?.released ?? "";
  const m = /(\d{4})/.exec(String(raw));
  return m ? Number.parseInt(m[1], 10) : undefined;
}

function parseOfficialRating(meta) {
  const cert = typeof meta?.app_extras?.certification === "string" ? meta.app_extras.certification.trim() : "";
  if (cert) return cert.toUpperCase();
  const raw = String(meta?.releaseInfo || "");
  const m = /\b(G|PG-13|PG|R|NC-17|TV-Y7|TV-Y|TV-G|TV-PG|TV-14|TV-MA|NR)\b/i.exec(raw);
  return m ? m[1].toUpperCase() : undefined;
}

function parseStringList(val) {
  if (Array.isArray(val)) {
    return val.map((v) => String(v || "").trim()).filter(Boolean);
  }
  if (typeof val === "string" && val.trim()) {
    return val
      .split(/\s*,\s*/)
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

function normalizeSeriesStatus(rawStatus) {
  const lower = String(rawStatus || "").trim().toLowerCase();
  if (!lower) return undefined;
  if (lower.includes("end") || lower.includes("cancel")) return "Ended";
  if (lower.includes("return") || lower.includes("continu") || lower.includes("production")) {
    return "Continuing";
  }
  return undefined;
}

function extractRemoteTrailers(meta) {
  const seen = new Set();
  const out = [];

  const pushYt = (rawId, rawTitle) => {
    const id = String(rawId || "").trim();
    if (!id) return;
    let url = "";
    let key = "";
    if (/^https?:\/\//i.test(id)) {
      url = id;
      key = id.toLowerCase();
    } else if (/^[A-Za-z0-9_-]{6,20}$/.test(id)) {
      url = `https://www.youtube.com/watch?v=${id}`;
      key = id;
    } else {
      return;
    }
    if (seen.has(key) || out.length >= 3) return;
    seen.add(key);
    out.push({
      Name: String(rawTitle || "Trailer").trim() || "Trailer",
      Url: url,
    });
  };

  for (const ts of Array.isArray(meta?.trailerStreams) ? meta.trailerStreams : []) {
    if (ts && typeof ts === "object") pushYt(ts.ytId || ts.source, ts.title || "Trailer");
  }
  for (const tr of Array.isArray(meta?.trailers) ? meta.trailers : []) {
    if (tr && typeof tr === "object") pushYt(tr.source || tr.ytId, tr.type || "Trailer");
  }
  return out;
}

function buildPeopleList(meta, metadataStore) {
  const people = [];
  const seen = new Set();

  const addPerson = ({ name, type, role = "", photo = "" }) => {
    const cleanName = String(name || "").trim();
    if (!cleanName) return;
    const key = `${type}|${cleanName.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);

    const cleanPhoto =
      typeof photo === "string" && /^https?:\/\//i.test(photo.trim()) ? photo.trim() : "";
    const personId =
      metadataStore.rememberPerson(cleanName, type, cleanPhoto) || encodePersonId(cleanName);
    const entry = {
      Id: personId,
      Name: cleanName,
      Type: type,
      Role: String(role || "").trim(),
    };
    if (cleanPhoto && personId) {
      entry.PrimaryImageTag = `p-${personId.slice(0, 12)}`;
    }
    people.push(entry);
  };

  const extraDirectors = Array.isArray(meta?.app_extras?.directors) ? meta.app_extras.directors : [];
  if (extraDirectors.length > 0) {
    for (const d of extraDirectors.slice(0, 3)) {
      if (d && typeof d === "object") {
        addPerson({ name: d.name, type: "Director", role: "Director", photo: d.photo });
      }
    }
  }
  for (const name of parseStringList(meta?.director).slice(0, 3)) {
    addPerson({ name, type: "Director", role: "Director" });
  }

  const extraWriters = Array.isArray(meta?.app_extras?.writers) ? meta.app_extras.writers : [];
  if (extraWriters.length > 0) {
    for (const w of extraWriters.slice(0, 3)) {
      if (w && typeof w === "object") {
        addPerson({ name: w.name, type: "Writer", role: "Writer", photo: w.photo });
      }
    }
  }
  for (const name of parseStringList(meta?.writer).slice(0, 3)) {
    addPerson({ name, type: "Writer", role: "Writer" });
  }

  const extraCast = Array.isArray(meta?.app_extras?.cast) ? meta.app_extras.cast : [];
  if (extraCast.length > 0) {
    for (const c of extraCast.slice(0, 14)) {
      if (c && typeof c === "object") {
        addPerson({ name: c.name, type: "Actor", role: c.character || "", photo: c.photo });
      }
    }
  }
  for (const name of parseStringList(meta?.cast).slice(0, 14)) {
    addPerson({ name, type: "Actor", role: "" });
  }

  return people;
}

function pickSeasonPoster(seriesMeta, seasonNumber) {
  const list = Array.isArray(seriesMeta?.app_extras?.seasonPosters)
    ? seriesMeta.app_extras.seasonPosters
    : [];
  if (list.length === 0) return "";
  const videos = Array.isArray(seriesMeta?.videos) ? seriesMeta.videos : [];
  const regularSeasons = new Set(
    videos.map((v) => Number.parseInt(v?.season, 10)).filter((s) => Number.isFinite(s) && s > 0)
  );
  const maxRegular = regularSeasons.size > 0 ? Math.max(...regularSeasons) : 0;
  const hasSpecials = videos.some((v) => Number.parseInt(v?.season, 10) === 0);

  if (maxRegular > 0 && list.length > maxRegular) {
    return typeof list[seasonNumber] === "string" ? list[seasonNumber] : "";
  }
  if (hasSpecials && seasonNumber === 0) {
    return typeof list[0] === "string" ? list[0] : "";
  }
  if (seasonNumber > 0) {
    return typeof list[seasonNumber - 1] === "string" ? list[seasonNumber - 1] : "";
  }
  return "";
}

function toIsoDate(raw) {
  if (!raw) return undefined;
  const d = new Date(String(raw));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function parseCommunityRating(raw) {
  const n = Number.parseFloat(String(raw ?? ""));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function buildPublicSystemInfo({ serverId, serverName }) {
  return {
    LocalAddress: "",
    ServerName: serverName,
    Version: SERVER_VERSION,
    ProductName: "Jellyfin Server",
    OperatingSystem: "Linux",
    Id: serverId,
    StartupWizardCompleted: true,
  };
}

export function buildSystemInfo({ serverId, serverName }) {
  return {
    ...buildPublicSystemInfo({ serverId, serverName }),
    OperatingSystemDisplayName: "Docker (Self-Hosted)",
    HasPendingRestart: false,
    IsShuttingDown: false,
    SupportsLibraryMonitor: false,
    WebSocketPortNumber: 8096,
    CompletedInstallations: [],
    CanSelfRestart: false,
    CanLaunchWebBrowser: false,
    HasUpdateAvailable: false,
    EncoderLocation: "System",
    SystemArchitecture: "X64",
  };
}

export function buildUserDto({
  userId,
  username,
  serverId,
  isAdmin = false,
  userConfig = {},
  orderedViews = [LIB_MOVIES_ID, LIB_SERIES_ID],
  lastLoginDate = null,
}) {
  const effectiveOrderedViews =
    Array.isArray(userConfig?.OrderedViews) && userConfig.OrderedViews.length > 0
      ? userConfig.OrderedViews
      : orderedViews;
  const activeDate = lastLoginDate || new Date().toISOString();

  return {
    Name: username,
    ServerId: serverId,
    Id: userId,
    HasPassword: true,
    HasConfiguredPassword: true,
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: false,
    LastLoginDate: activeDate,
    LastActivityDate: new Date().toISOString(),
    Configuration: {
      PlayDefaultAudioTrack: true,
      AudioLanguagePreference: "",
      SubtitleLanguagePreference: "",
      DisplayMissingEpisodes: false,
      GroupedFolders: [],
      SubtitleMode: "Default",
      DisplayCollectionsView: false,
      EnableLocalPassword: false,
      LatestItemsExcludes: [],
      MyMediaExcludes: [],
      HidePlayedInLatest: false,
      RememberAudioSelections: true,
      RememberSubtitleSelections: true,
      EnableNextEpisodeAutoPlay: true,
      ...(userConfig && typeof userConfig === "object" ? userConfig : {}),
      OrderedViews: effectiveOrderedViews,
    },
    Policy: {
      IsAdministrator: Boolean(isAdmin),
      IsHidden: false,
      IsDisabled: false,
      BlockedTags: [],
      EnableUserPreferenceAccess: true,
      AccessSchedules: [],
      BlockUnratedItems: [],
      EnableRemoteControlOfOtherUsers: false,
      EnableSharedDeviceControl: false,
      EnableRemoteAccess: true,
      EnableLiveTvManagement: false,
      EnableLiveTvAccess: false,
      EnableMediaPlayback: true,
      EnableAudioPlaybackTranscoding: false,
      EnableVideoPlaybackTranscoding: false,
      EnablePlaybackRemuxing: false,
      ForceRemoteSourceTranscoding: false,
      EnableContentDeletion: false,
      EnableContentDeletionFromFolders: [],
      EnableContentDownloading: true,
      EnableSyncTranscoding: false,
      EnableMediaConversion: false,
      EnabledDevices: [],
      EnableAllDevices: true,
      EnabledChannels: [],
      EnableAllChannels: true,
      EnabledFolders: [],
      EnableAllFolders: true,
      InvalidLoginAttemptCount: 0,
      LoginAttemptsBeforeLockout: -1,
      MaxActiveSessions: 0,
      EnablePublicSharing: false,
      BlockedMediaFolders: [],
      BlockedChannels: [],
      RemoteClientBitrateLimit: 0,
      AuthenticationProviderId: "Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider",
      PasswordResetProviderId: "Jellyfin.Server.Implementations.Users.DefaultPasswordResetProvider",
      SyncPlayAccess: "None",
    },
  };
}

export function buildLibraryViewDto({ id, name, collectionType, serverId }) {
  return {
    Name: name,
    ServerId: serverId,
    Id: id,
    Etag: id,
    DateCreated: "2026-01-01T00:00:00.000Z",
    CanDelete: false,
    CanDownload: false,
    SortName: name.toLowerCase(),
    ExternalUrls: [],
    Path: `/virtual/${collectionType}`,
    EnableMediaSourceDisplay: true,
    ChannelId: null,
    Taglines: [],
    Genres: [],
    PlayAccess: "Full",
    RemoteTrailers: [],
    ProviderIds: {},
    IsFolder: true,
    Type: "CollectionFolder",
    UserData: {
      PlaybackPositionTicks: 0,
      PlayCount: 0,
      IsFavorite: false,
      Played: false,
      Key: id,
      ItemId: id,
    },
    CollectionType: collectionType,
    ImageTags: {},
    BackdropImageTags: [],
    LocationType: "FileSystem",
  };
}

export function buildGenreDto({ id, name, serverId }) {
  const genreId = id || encodeGenreId(name);
  return {
    Name: name,
    ServerId: serverId,
    Id: genreId,
    Etag: genreId,
    SortName: name.toLowerCase(),
    IsFolder: true,
    Type: "Genre",
    LocationType: "Virtual",
    ImageTags: {},
    BackdropImageTags: [],
  };
}

export function buildPersonDto({ id, name, role = "Actor", photo = "", serverId }) {
  const personId = id || encodePersonId(name);
  const hasPhoto = Boolean(photo);
  return {
    Name: name,
    ServerId: serverId,
    Id: personId,
    Etag: personId,
    SortName: name.toLowerCase(),
    IsFolder: true,
    Type: "Person",
    Role: role,
    LocationType: "Virtual",
    ImageTags: hasPhoto && personId ? { Primary: `p-${personId.slice(0, 12)}` } : {},
    BackdropImageTags: [],
  };
}

export function buildYearDto({ year, serverId }) {
  const str = String(year);
  const yearId = `70${str.padStart(30, "0")}`;
  return {
    Name: str,
    ServerId: serverId,
    Id: yearId,
    Etag: yearId,
    SortName: str,
    ProductionYear: Number(year),
    IsFolder: true,
    Type: "Year",
    LocationType: "Virtual",
    ImageTags: {},
    BackdropImageTags: [],
  };
}

export function buildMovieOrSeriesDto({
  meta,
  type,
  serverId,
  metadataStore,
  userId = null,
  mediaSources = null,
  parentId = null,
}) {
  const imdbId = meta?.imdb_id || meta?.imdbId || meta?.id || "";
  const isMovie = type === "movie";
  const id = encodeImdbItemId(isMovie ? "movie" : "series", imdbId);
  if (!id) return null;

  const year = parseYear(meta);
  const officialRating = parseOfficialRating(meta);
  const runtimeTicks = parseRuntimeToTicks(meta?.runtime, isMovie ? 115 : 48);
  const poster = meta?.poster || `https://images.metahub.space/poster/medium/${imdbId}/img`;
  const backdrop =
    meta?.background ||
    meta?.fanart ||
    `https://images.metahub.space/background/medium/${imdbId}/img`;
  const logo = meta?.logo || `https://images.metahub.space/logo/medium/${imdbId}/img`;
  const thumb =
    typeof meta?.landscapePoster === "string" && /^https?:\/\//i.test(meta.landscapePoster)
      ? meta.landscapePoster
      : "";

  metadataStore.rememberImage(id, "primary", poster);
  metadataStore.rememberImage(id, "backdrop", backdrop);
  metadataStore.rememberImage(id, "logo", logo);
  if (thumb) {
    metadataStore.rememberImage(id, "thumb", thumb);
  }

  const genres = Array.isArray(meta?.genres) ? meta.genres.filter((g) => typeof g === "string") : [];
  metadataStore.rememberGenres(genres);

  const people = buildPeopleList(meta, metadataStore);
  const remoteTrailers = extractRemoteTrailers(meta);
  const countries = parseStringList(meta?.country);
  const seriesStatus = isMovie ? undefined : normalizeSeriesStatus(meta?.status);

  const imageTags = {
    Primary: `p-${imdbId}`,
    Logo: `l-${imdbId}`,
  };
  if (thumb) {
    imageTags.Thumb = `t-${imdbId}`;
  }

  const userData = metadataStore.getUserData(id, userId);
  if (!isMovie && Array.isArray(meta?.videos) && meta.videos.length > 0) {
    const stats = metadataStore.getCollectionWatchStats(imdbId, meta.videos, { userId });
    if (stats.totalEpisodes > 0) {
      userData.UnplayedItemCount = stats.unplayedCount;
      userData.PlayedPercentage = stats.playedPercentage;
      userData.Played = stats.allPlayed || userData.Played;
    }
  }

  const dto = {
    Name: String(meta?.name || imdbId),
    OriginalTitle: String(meta?.name || imdbId),
    ServerId: serverId,
    Id: id,
    Etag: id,
    DateCreated: toIsoDate(meta?.released) || "2026-01-01T00:00:00.000Z",
    PremiereDate: toIsoDate(meta?.released),
    ProductionYear: year,
    OfficialRating: officialRating,
    Overview: typeof meta?.description === "string" ? meta.description : "",
    CommunityRating: parseCommunityRating(meta?.imdbRating),
    RunTimeTicks: runtimeTicks,
    Status: seriesStatus,
    ProductionLocations: countries.length > 0 ? countries : undefined,
    Genres: genres,
    GenreItems: genres.map((g) => ({ Name: g, Id: encodeGenreId(g) })),
    People: people,
    Studios: [],
    Taglines: [],
    RemoteTrailers: remoteTrailers,
    ProviderIds: { Imdb: imdbId },
    ExternalUrls: [{ Name: "IMDb", Url: `https://www.imdb.com/title/${imdbId}` }],
    IsFolder: !isMovie,
    ParentId: parentId || (isMovie ? LIB_MOVIES_ID : LIB_SERIES_ID),
    Type: isMovie ? "Movie" : "Series",
    MediaType: isMovie ? "Video" : undefined,
    LocationType: "FileSystem",
    PlayAccess: "Full",
    CanDelete: false,
    CanDownload: isMovie,
    HasSubtitles: isMovie,
    ImageTags: imageTags,
    BackdropImageTags: [`b-${imdbId}`],
    UserData: userData,
  };

  if (isMovie && Array.isArray(mediaSources) && mediaSources.length > 0) {
    dto.MediaSources = mediaSources;
    dto.MediaSourceCount = mediaSources.length;
    dto.EnableMediaSourceDisplay = true;
    dto.MediaStreams = mediaSources[0].MediaStreams;
    dto.Container = mediaSources[0].Container;
  }

  return dto;
}

export function buildSeasonDto({
  seriesMeta,
  seasonNumber,
  episodeCount,
  serverId,
  metadataStore,
  userId = null,
}) {
  const imdbId = seriesMeta?.imdb_id || seriesMeta?.id || "";
  const seriesId = encodeImdbItemId("series", imdbId);
  const seasonId = encodeImdbItemId("season", imdbId, seasonNumber, 0);
  if (!seriesId || !seasonId) return null;

  const seasonPoster =
    pickSeasonPoster(seriesMeta, seasonNumber) ||
    seriesMeta?.poster ||
    `https://images.metahub.space/poster/medium/${imdbId}/img`;
  metadataStore.rememberImage(seasonId, "primary", seasonPoster);

  const seasonUserData = metadataStore.getUserData(seasonId, userId);
  const seasonStats = metadataStore.getCollectionWatchStats(imdbId, seriesMeta?.videos || [], {
    seasonNumber,
    userId,
  });
  if (seasonStats.totalEpisodes > 0) {
    seasonUserData.UnplayedItemCount = seasonStats.unplayedCount;
    seasonUserData.PlayedPercentage = seasonStats.playedPercentage;
    seasonUserData.Played = seasonStats.allPlayed || seasonUserData.Played;
  }

  return {
    Name: seasonNumber === 0 ? "Specials" : `Season ${seasonNumber}`,
    ServerId: serverId,
    Id: seasonId,
    Etag: seasonId,
    SeriesId: seriesId,
    SeriesName: String(seriesMeta?.name || imdbId),
    ParentId: seriesId,
    IndexNumber: seasonNumber,
    ChildCount: episodeCount,
    IsFolder: true,
    Type: "Season",
    LocationType: "FileSystem",
    PlayAccess: "Full",
    ProviderIds: { Imdb: imdbId },
    ImageTags: { Primary: `s-${imdbId}-${seasonNumber}` },
    BackdropImageTags: [],
    UserData: seasonUserData,
  };
}

export function buildEpisodeDto({
  seriesMeta,
  video,
  serverId,
  metadataStore,
  userId = null,
  mediaSources = null,
}) {
  const imdbId = seriesMeta?.imdb_id || seriesMeta?.id || "";
  const seasonNum = Number.parseInt(video?.season, 10);
  const episodeNum = Number.parseInt(video?.episode ?? video?.number, 10);
  if (!Number.isFinite(seasonNum) || !Number.isFinite(episodeNum)) return null;

  const seriesId = encodeImdbItemId("series", imdbId);
  const seasonId = encodeImdbItemId("season", imdbId, seasonNum, 0);
  const episodeId = encodeImdbItemId("episode", imdbId, seasonNum, episodeNum);
  if (!seriesId || !seasonId || !episodeId) return null;

  const thumb =
    video?.thumbnail ||
    seriesMeta?.background ||
    `https://images.metahub.space/background/medium/${imdbId}/img`;
  metadataStore.rememberImage(episodeId, "primary", thumb);
  metadataStore.rememberImage(
    episodeId,
    "backdrop",
    seriesMeta?.background || `https://images.metahub.space/background/medium/${imdbId}/img`
  );

  const runtimeTicks = parseRuntimeToTicks(video?.runtime || seriesMeta?.runtime, 48);

  const dto = {
    Name: String(video?.name || video?.title || `Episode ${episodeNum}`),
    ServerId: serverId,
    Id: episodeId,
    Etag: episodeId,
    SeriesId: seriesId,
    SeriesName: String(seriesMeta?.name || imdbId),
    SeasonId: seasonId,
    SeasonName: seasonNum === 0 ? "Specials" : `Season ${seasonNum}`,
    ParentId: seasonId,
    IndexNumber: episodeNum,
    ParentIndexNumber: seasonNum,
    Overview: typeof video?.overview === "string" ? video.overview : "",
    PremiereDate: toIsoDate(video?.firstAired || video?.released),
    CommunityRating: parseCommunityRating(video?.rating),
    RunTimeTicks: runtimeTicks,
    ProviderIds: { Imdb: imdbId },
    IsFolder: false,
    Type: "Episode",
    MediaType: "Video",
    LocationType: "FileSystem",
    PlayAccess: "Full",
    CanDelete: false,
    CanDownload: true,
    HasSubtitles: true,
    ImageTags: { Primary: `ep-${imdbId}-${seasonNum}-${episodeNum}` },
    SeriesPrimaryImageTag: `p-${imdbId}`,
    ParentBackdropItemId: seriesId,
    ParentBackdropImageTags: [`b-${imdbId}`],
    BackdropImageTags: [],
    UserData: metadataStore.getUserData(episodeId, userId),
  };

  if (Array.isArray(mediaSources) && mediaSources.length > 0) {
    dto.MediaSources = mediaSources;
    dto.MediaSourceCount = mediaSources.length;
    dto.EnableMediaSourceDisplay = true;
    dto.MediaStreams = mediaSources[0].MediaStreams;
    dto.Container = mediaSources[0].Container;
  }

  return dto;
}

function guessDimensions(resKey) {
  if (resKey === "4k") return { width: 3840, height: 2160 };
  if (resKey === "1080p") return { width: 1920, height: 1080 };
  if (resKey === "720p") return { width: 1280, height: 720 };
  return { width: 854, height: 480 };
}

function mapVideoCodec(label) {
  const lower = String(label || "").toLowerCase();
  if (lower.includes("av1")) return "av1";
  if (lower.includes("hevc") || lower.includes("265")) return "hevc";
  return "h264";
}

function mapAudioCodec(label) {
  const lower = String(label || "").toLowerCase();
  if (lower.includes("truehd")) return "truehd";
  if (lower.includes("dts")) return "dts";
  if (lower.includes("dd+") || lower.includes("atmos")) return "eac3";
  if (lower.includes("dd")) return "ac3";
  if (lower.includes("flac")) return "flac";
  if (lower.includes("opus")) return "opus";
  return "aac";
}

function formatAudioCodecLabel(codec, profile = "", fallbackLabel = "") {
  const c = String(codec || "").toLowerCase();
  const p = String(profile || "");
  if (c === "truehd") return /atmos/i.test(p) ? "TrueHD Atmos" : "TrueHD";
  if (c === "eac3") return /atmos/i.test(p) ? "DD+ Atmos" : "DD+";
  if (c === "ac3") return "DD";
  if (c === "dts") return p || "DTS";
  if (c === "aac") return "AAC";
  if (c === "opus") return "Opus";
  if (c === "flac") return "FLAC";
  if (c === "alac") return "ALAC";
  if (c === "mp3") return "MP3";
  if (c === "mp2") return "MP2";
  if (c === "vorbis") return "Vorbis";
  if (c === "pcm") return "PCM";
  return fallbackLabel || (c ? c.toUpperCase() : "AAC");
}

function formatChannelLayoutDisplay(layout, channels) {
  const l = String(layout || channelLayoutFromCount(channels || 2)).toLowerCase();
  if (l === "stereo") return "Stereo";
  if (l === "mono") return "Mono";
  return l;
}

function buildAudioDisplayTitle({
  title = "",
  language = "und",
  codec = "aac",
  profile = "",
  codecFallbackLabel = "",
  channels = 2,
  channelLayout = "",
  isCommentary = false,
}) {
  const parts = [];
  const cleanTitle = String(title || "").trim();
  const langName = getLanguageDisplayName(language);
  const codecLabel = formatAudioCodecLabel(codec, profile, codecFallbackLabel);
  const layoutLabel = formatChannelLayoutDisplay(channelLayout, channels);
  const lowerTitle = cleanTitle.toLowerCase();

  if (cleanTitle) {
    parts.push(cleanTitle);
    // Append language name only if not already obvious in the track title
    if (
      language &&
      language !== "und" &&
      !lowerTitle.includes(langName.toLowerCase()) &&
      !(language === "vie" && /(?:tiếng việt|thuyết minh|lồng tiếng|viet)/i.test(cleanTitle))
    ) {
      parts.push(langName);
    }
  } else {
    parts.push(langName);
  }

  if (codecLabel && !lowerTitle.includes(codecLabel.toLowerCase())) {
    parts.push(codecLabel);
  }
  if (layoutLabel && !lowerTitle.includes(layoutLabel.toLowerCase())) {
    parts.push(layoutLabel);
  }
  if (isCommentary && !/commentary/i.test(cleanTitle)) {
    parts.push("Commentary");
  }

  return parts.filter(Boolean).join(" - ");
}

function buildVideoDisplayTitle({ width, height, videoRangeType, codec, fallbackResLabel, fallbackHdrTags }) {
  const resLabel =
    height >= 2000 || width >= 3600
      ? "4K"
      : height >= 1000 || width >= 1800
        ? "1080p"
        : height >= 680 || width >= 1200
          ? "720p"
          : height >= 440
            ? "480p"
            : fallbackResLabel || "1080p";
  const hdrPart =
    videoRangeType && videoRangeType !== "SDR"
      ? videoRangeType === "DOVI"
        ? "DV"
        : videoRangeType
      : (fallbackHdrTags || []).join(" ");
  return [resLabel, hdrPart, String(codec || "h264").toUpperCase()].filter(Boolean).join(" ");
}

const SUB_ISO_SHORT = {
  vie: "VI",
  eng: "EN",
  spa: "ES",
  fra: "FR",
  deu: "DE",
  jpn: "JP",
  kor: "KR",
  zho: "ZH",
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
};

/**
 * Builds a Jellyfin `MediaSourceInfo` with real probed multi-audio / video `MediaStreams`
 * (or multi-language metadata fallback before probing) plus External monolingual & bilingual
 * SRT subtitles ready for Swiftfin / Streamyfin / Infuse direct play.
 */
export function buildMediaSourceDto({
  itemId,
  msid,
  displayName,
  meta,
  filename,
  runtimeTicks,
  apiKey,
  jfPublicBase,
  subtitles = [],
  probedMedia = null,
  defaultSubtitleIndex = -1,
  defaultAudioIndex = null,
}) {
  const extMatch = /\.([a-z0-9]{2,4})$/i.exec(filename || "");
  const container = (probedMedia?.container || (extMatch ? extMatch[1] : "mkv")).toLowerCase();
  const dims = guessDimensions(meta?.resKey);
  const vCodec = mapVideoCodec(meta?.videoCodec);
  const aCodec = mapAudioCodec(meta?.audio);

  const relativeStreamUrl = `/Videos/${itemId}/stream.${container}?MediaSourceId=${msid}&Static=true&api_key=${encodeURIComponent(apiKey)}`;
  const fullStreamUrl = `${jfPublicBase}${relativeStreamUrl}`;

  const mediaStreams = [];

  // 1. Video stream(s): prefer real probed container tracks, fall back to filename metadata
  if (probedMedia?.videoTracks?.length > 0) {
    for (const vt of probedMedia.videoTracks) {
      const width = vt.width > 0 ? vt.width : dims.width;
      const height = vt.height > 0 ? vt.height : dims.height;
      const metaRangeType = meta?.hdrTags?.includes("DV")
        ? "DOVI"
        : meta?.hdrTags?.length
          ? "HDR10"
          : "SDR";
      const videoRangeType =
        vt.videoRangeType && vt.videoRangeType !== "SDR" ? vt.videoRangeType : metaRangeType;
      const videoRange = videoRangeType === "SDR" ? "SDR" : "HDR";

      const videoDto = {
        Codec: vt.codec || vCodec,
        Type: "Video",
        Index: vt.index,
        IsDefault: Boolean(vt.isDefault),
        IsForced: Boolean(vt.isForced),
        IsExternal: false,
        SupportsExternalStream: false,
        Width: width,
        Height: height,
        DisplayTitle: buildVideoDisplayTitle({
          width,
          height,
          videoRangeType,
          codec: vt.codec || vCodec,
          fallbackResLabel: meta?.resLabel,
          fallbackHdrTags: meta?.hdrTags,
        }),
        VideoRange: videoRange,
        VideoRangeType: videoRangeType,
      };
      if (vt.title) videoDto.Title = vt.title;
      mediaStreams.push(videoDto);
    }
  } else {
    mediaStreams.push({
      Codec: vCodec,
      Type: "Video",
      Index: 0,
      IsDefault: true,
      IsForced: false,
      IsExternal: false,
      SupportsExternalStream: false,
      Width: dims.width,
      Height: dims.height,
      DisplayTitle: [meta?.resLabel || "1080p", (meta?.hdrTags || []).join(" "), vCodec.toUpperCase()]
        .filter(Boolean)
        .join(" "),
      VideoRange: meta?.hdrTags?.length ? "HDR" : "SDR",
      VideoRangeType: meta?.hdrTags?.includes("DV")
        ? "DOVI"
        : meta?.hdrTags?.length
          ? "HDR10"
          : "SDR",
    });
  }

  // 2. Audio stream(s): real container tracks when probed, else multi-language metadata fallback
  let containerDefaultAudioIndex = 1;
  if (probedMedia?.audioTracks?.length > 0) {
    const defTrack =
      probedMedia.audioTracks.find((t) => t.isDefault) || probedMedia.audioTracks[0];
    containerDefaultAudioIndex = defTrack.index;

    for (const at of probedMedia.audioTracks) {
      const channels = at.channels > 0 ? at.channels : 2;
      const channelLayout = at.channelLayout || channelLayoutFromCount(channels);
      const audioDto = {
        Codec: at.codec || aCodec,
        Language: at.language || "und",
        DisplayTitle: buildAudioDisplayTitle({
          title: at.title,
          language: at.language || "und",
          codec: at.codec || aCodec,
          profile: at.profile,
          channels,
          channelLayout,
          isCommentary: at.isCommentary,
        }),
        Type: "Audio",
        Index: at.index,
        IsDefault: Boolean(at.isDefault),
        IsForced: Boolean(at.isForced),
        IsHearingImpaired: Boolean(at.isHearingImpaired),
        IsExternal: false,
        SupportsExternalStream: false,
        Channels: channels,
        ChannelLayout: channelLayout,
        SampleRate: at.sampleRate > 0 ? at.sampleRate : 48000,
      };
      if (at.title) audioDto.Title = at.title;
      if (at.profile) audioDto.Profile = at.profile;
      if (at.bitDepth > 0) audioDto.BitDepth = at.bitDepth;
      mediaStreams.push(audioDto);
    }
  } else {
    const normalizedLangs = [
      ...new Set(
        (Array.isArray(meta?.audioLangs) ? meta.audioLangs : [])
          .map((l) => normalizeLang(l))
          .filter((l) => l && l !== "und")
      ),
    ];
    const effectiveLangs = normalizedLangs.length > 0 ? normalizedLangs : ["eng"];
    const guessedChannels =
      meta?.audio && /atmos|truehd|dts|5\.1|dd/i.test(meta.audio) ? 6 : 2;
    const guessedLayout = channelLayoutFromCount(guessedChannels);
    const guessedProfile =
      meta?.audio && /atmos/i.test(meta.audio)
        ? aCodec === "truehd"
          ? "Dolby TrueHD + Dolby Atmos"
          : "Dolby Digital Plus + Dolby Atmos"
        : meta?.audio && /dts[\s:._-]*(?:hd|x)/i.test(meta.audio)
          ? meta.audio
          : "";

    containerDefaultAudioIndex = 1;
    effectiveLangs.forEach((langIso, idx) => {
      const streamIndex = idx + 1;
      const audioDto = {
        Codec: aCodec,
        Language: langIso,
        DisplayTitle: buildAudioDisplayTitle({
          language: langIso,
          codec: aCodec,
          profile: guessedProfile,
          codecFallbackLabel: meta?.audio || "AAC",
          channels: guessedChannels,
          channelLayout: guessedLayout,
        }),
        Type: "Audio",
        Index: streamIndex,
        IsDefault: idx === 0,
        IsForced: false,
        IsHearingImpaired: false,
        IsExternal: false,
        SupportsExternalStream: false,
        Channels: guessedChannels,
        ChannelLayout: guessedLayout,
        SampleRate: 48000,
      };
      if (guessedProfile) audioDto.Profile = guessedProfile;
      mediaStreams.push(audioDto);
    });
  }

  // 3. External Subtitles: always indexed AFTER all real container tracks (zero index collisions!)
  const maxStreamIndex = mediaStreams.reduce(
    (max, s) => (Number.isInteger(s.Index) && s.Index > max ? s.Index : max),
    0
  );
  const externalSubStartIndex = Math.max(
    probedMedia?.containerTrackCount || 0,
    maxStreamIndex + 1,
    2
  );

  subtitles.forEach((sub, idx) => {
    const streamIndex = externalSubStartIndex + idx;
    // Preserve standard ISO code in `Language` for client auto-selection,
    // while showing clean text order + source in `Title` & `DisplayTitle`!
    const isoLang =
      sub._isoLang && sub._isoLang !== "bi"
        ? sub._isoLang
        : /^[a-z]{3}$/.test(String(sub.lang || ""))
          ? sub.lang
          : "und";

    const shortCode = SUB_ISO_SHORT[sub.lang] || String(sub.lang || "").toUpperCase();
    const readableTitle =
      sub._isBilingual && sub._bilingualOrder
        ? `${sub._bilingualOrder} #${sub._pairIndex || 1} (${sub._sourceLabel || "OpenSub"})`
        : /^[a-z]{3}$/.test(String(sub.lang || ""))
          ? `${shortCode} #1 (${sub._sourceLabel || "OpenSub"})`
          : sub.lang;

    mediaStreams.push({
      Codec: "subrip",
      Language: isoLang,
      Title: readableTitle,
      DisplayTitle: readableTitle,
      Type: "Subtitle",
      Index: streamIndex,
      IsDefault: streamIndex === defaultSubtitleIndex,
      IsForced: false,
      IsExternal: true,
      IsTextSubtitleStream: true,
      SupportsExternalStream: true,
      DeliveryMethod: "External",
      DeliveryUrl: `/Videos/${itemId}/${msid}/Subtitles/${streamIndex}/0/Stream.srt?api_key=${encodeURIComponent(apiKey)}`,
      IsExternalUrl: false,
    });
  });

  const effectiveRuntimeTicks =
    probedMedia?.runtimeTicks > 0 ? probedMedia.runtimeTicks : runtimeTicks;
  const runtimeSec = effectiveRuntimeTicks
    ? Math.max(60, Math.round(effectiveRuntimeTicks / 10_000_000))
    : 5400;
  const estimatedBitrate = meta?.sizeBytes
    ? Math.max(1_000_000, Math.min(120_000_000, Math.round((meta.sizeBytes * 8) / runtimeSec)))
    : meta?.resKey === "4k"
      ? 20_000_000
      : 8_000_000;

  const effectiveDefaultAudioIndex =
    defaultAudioIndex !== null && defaultAudioIndex !== undefined
      ? defaultAudioIndex
      : containerDefaultAudioIndex;

  return {
    Protocol: "Http",
    Id: msid,
    Path: fullStreamUrl,
    DirectStreamUrl: relativeStreamUrl,
    Type: "Default",
    Container: container,
    Size: meta?.sizeBytes || undefined,
    Bitrate: estimatedBitrate,
    Name: displayName,
    IsRemote: true,
    ETag: msid,
    RunTimeTicks: effectiveRuntimeTicks,
    ReadAtNativeFramerate: false,
    IgnoreDts: false,
    IgnoreIndex: false,
    GenPtsInput: false,
    SupportsTranscoding: false,
    SupportsDirectStream: true,
    SupportsDirectPlay: true,
    IsInfiniteStream: false,
    RequiresOpening: false,
    RequiresClosing: false,
    RequiresLooping: false,
    SupportsProbing: false,
    VideoType: "VideoFile",
    MediaStreams: mediaStreams,
    MediaAttachments: [],
    Formats: [],
    RequiredHttpHeaders: {},
    DefaultAudioStreamIndex: effectiveDefaultAudioIndex,
    DefaultSubtitleStreamIndex: defaultSubtitleIndex,
    HasSegments: false,
  };
}
