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
import { normalizeLang } from "../utils.js";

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
}) {
  const effectiveOrderedViews =
    Array.isArray(userConfig?.OrderedViews) && userConfig.OrderedViews.length > 0
      ? userConfig.OrderedViews
      : orderedViews;

  return {
    Name: username,
    ServerId: serverId,
    Id: userId,
    HasPassword: true,
    HasConfiguredPassword: true,
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: false,
    LastLoginDate: new Date().toISOString(),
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

  const userData = metadataStore.getUserData(id);
  if (!isMovie && Array.isArray(meta?.videos) && meta.videos.length > 0) {
    const stats = metadataStore.getCollectionWatchStats(imdbId, meta.videos);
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

export function buildSeasonDto({ seriesMeta, seasonNumber, episodeCount, serverId, metadataStore }) {
  const imdbId = seriesMeta?.imdb_id || seriesMeta?.id || "";
  const seriesId = encodeImdbItemId("series", imdbId);
  const seasonId = encodeImdbItemId("season", imdbId, seasonNumber, 0);
  if (!seriesId || !seasonId) return null;

  const seasonPoster =
    pickSeasonPoster(seriesMeta, seasonNumber) ||
    seriesMeta?.poster ||
    `https://images.metahub.space/poster/medium/${imdbId}/img`;
  metadataStore.rememberImage(seasonId, "primary", seasonPoster);

  const seasonUserData = metadataStore.getUserData(seasonId);
  const seasonStats = metadataStore.getCollectionWatchStats(imdbId, seriesMeta?.videos || [], {
    seasonNumber,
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
    UserData: metadataStore.getUserData(episodeId),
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
  if (lower.includes("opus")) return "opus";
  return "aac";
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
 * Builds a Jellyfin `MediaSourceInfo` with full External `MediaStreams` (including clean
 * monolingual & bilingual SRT subtitles) ready for Swiftfin / Streamyfin / Infuse direct play.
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
  defaultSubtitleIndex = -1,
  defaultAudioIndex = 1,
}) {
  const extMatch = /\.([a-z0-9]{2,4})$/i.exec(filename || "");
  const container = (extMatch ? extMatch[1] : "mkv").toLowerCase();
  const dims = guessDimensions(meta?.resKey);
  const vCodec = mapVideoCodec(meta?.videoCodec);
  const aCodec = mapAudioCodec(meta?.audio);
  const audioLangIso = normalizeLang(meta?.audioLangs?.[0] || "eng");

  const relativeStreamUrl = `/Videos/${itemId}/stream.${container}?MediaSourceId=${msid}&Static=true&api_key=${encodeURIComponent(apiKey)}`;
  const fullStreamUrl = `${jfPublicBase}${relativeStreamUrl}`;

  const mediaStreams = [
    {
      Codec: vCodec,
      Type: "Video",
      Index: 0,
      IsDefault: true,
      IsForced: false,
      IsExternal: false,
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
    },
    {
      Codec: aCodec,
      Language: audioLangIso === "und" ? "eng" : audioLangIso,
      Type: "Audio",
      Index: 1,
      IsDefault: true,
      IsForced: false,
      IsExternal: false,
      Channels: meta?.audio && /atmos|truehd|dts|5\.1|dd/i.test(meta.audio) ? 6 : 2,
      DisplayTitle: [meta?.audio || "AAC", meta?.audioLangs?.join("/") || "EN"]
        .filter(Boolean)
        .join(" · "),
    },
  ];

  subtitles.forEach((sub, idx) => {
    const streamIndex = idx + 2;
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

  const runtimeSec = runtimeTicks ? Math.max(60, Math.round(runtimeTicks / 10_000_000)) : 5400;
  const estimatedBitrate = meta?.sizeBytes
    ? Math.max(1_000_000, Math.min(120_000_000, Math.round((meta.sizeBytes * 8) / runtimeSec)))
    : meta?.resKey === "4k"
      ? 20_000_000
      : 8_000_000;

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
    RunTimeTicks: runtimeTicks,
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
    DefaultAudioStreamIndex: defaultAudioIndex,
    DefaultSubtitleStreamIndex: defaultSubtitleIndex,
    HasSegments: false,
  };
}
