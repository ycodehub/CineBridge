import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { loadConfig } from "../src/config.js";
import { createBridgeServer } from "../src/server.js";
import {
  LIB_MOVIES_ID,
  LIB_SERIES_ID,
  decodeJellyfinId,
  encodeImdbItemId,
} from "../src/jellyfin/ids.js";
import { resolveGenreForCatalog } from "../src/jellyfin/metadata.js";

function listenOnEphemeralPort(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

describe("Jellyfin Virtual Server (/jf) for Swiftfin / Streamyfin / Infuse", () => {
  const SECRET = "jf-secret-token-2026";
  const HASH_MOVIE = "61065ea115b7cc3e8db9fb5ab1f6f327f08bd1c9";
  const HASH_SERIES = "a584351126afcf50d32be068f3c9a62550d41ecc";
  const FAKE_VIDEO = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");

  let mockStremio;
  let mockTorrent;
  let mockSub;
  let mockCinemeta;
  let stremioUrl;
  let torrentUrl;
  let subUrl;
  let cinemetaUrl;
  let ep2StreamHits = 0;

  before(async () => {
    mockStremio = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname === "/stats.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (u.pathname.startsWith(`/${HASH_MOVIE}/`) || u.pathname.startsWith(`/${HASH_SERIES}/`)) {
        const range = req.headers.range;
        if (range) {
          const m = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (m) {
            const start = Number(m[1]);
            const end = m[2] ? Math.min(Number(m[2]), FAKE_VIDEO.length - 1) : FAKE_VIDEO.length - 1;
            const slice = FAKE_VIDEO.subarray(start, end + 1);
            res.writeHead(206, {
              "Content-Type": "video/x-matroska",
              "Accept-Ranges": "bytes",
              "Content-Range": `bytes ${start}-${end}/${FAKE_VIDEO.length}`,
              "Content-Length": slice.length,
            });
            if (req.method === "HEAD") res.end();
            else res.end(slice);
            return;
          }
        }
        res.writeHead(200, {
          "Content-Type": "video/x-matroska",
          "Accept-Ranges": "bytes",
          "Content-Length": FAKE_VIDEO.length,
        });
        if (req.method === "HEAD") res.end();
        else res.end(FAKE_VIDEO);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    mockTorrent = http.createServer((req, res) => {
      if (req.url === "/stream/movie/tt0133093.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            streams: [
              {
                name: "Torrentio\n4k DV",
                title: "The.Matrix.1999.2160p.BluRay.HEVC.Atmos.mkv\n👤 300 💾 18.5 GB ⚙️ RARBG\n🎙️🇯🇵",
                infoHash: HASH_MOVIE,
                fileIdx: 0,
                behaviorHints: { filename: "The.Matrix.1999.2160p.mkv" },
              },
            ],
          })
        );
        return;
      }
      if (req.url === "/stream/series/tt0903747:1:1.json" || req.url === "/stream/series/tt0903747:1:2.json") {
        if (req.url === "/stream/series/tt0903747:1:2.json") ep2StreamHits += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            streams: [
              {
                name: "Torrentio\n1080p",
                title: "Breaking.Bad.S01E01.1080p.WEB-DL.x265.mkv\n👤 120 💾 3.2 GB ⚙️ EZTV",
                infoHash: HASH_SERIES,
                fileIdx: 0,
                behaviorHints: { filename: "Breaking.Bad.S01E01.mkv" },
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    mockSub = http.createServer((req, res) => {
      if (req.url.startsWith("/subtitles/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            subtitles: [
              { id: "vi1", url: `${subUrl}/vi.srt`, lang: "vie" },
              { id: "en1", url: `${subUrl}/en.srt`, lang: "eng" },
            ],
          })
        );
        return;
      }
      if (req.url === "/en.srt") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("1\n00:00:01,000 --> 00:00:03,000\nFollow the white rabbit.\n");
        return;
      }
      if (req.url === "/vi.srt") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("1\n00:00:01,100 --> 00:00:03,050\nHãy đi theo con thỏ trắng.\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    mockCinemeta = http.createServer((req, res) => {
      if (req.url.startsWith("/catalog/movie/top")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            metas: [
              {
                id: "tt0133093",
                imdb_id: "tt0133093",
                type: "movie",
                name: "The Matrix",
                year: "1999",
                runtime: "136 min",
                imdbRating: "8.7",
                description: "A hacker discovers reality is a simulation.",
                genres: ["Action", "Sci-Fi"],
                poster: "https://images.metahub.space/poster/medium/tt0133093/img",
              },
            ],
          })
        );
        return;
      }
      if (req.url.startsWith("/catalog/series/top")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            metas: [
              {
                id: "tt0903747",
                imdb_id: "tt0903747",
                type: "series",
                name: "Breaking Bad",
                year: "2008",
                runtime: "49 min",
                imdbRating: "9.5",
              },
            ],
          })
        );
        return;
      }
      if (req.url === "/meta/movie/tt0133093.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            meta: {
              id: "tt0133093",
              imdb_id: "tt0133093",
              type: "movie",
              name: "The Matrix",
              year: "1999",
              runtime: "136 min",
              imdbRating: "8.7",
              description: "A hacker discovers reality is a simulation.",
              genres: ["Action", "Sci-Fi"],
              director: ["Lana Wachowski"],
              cast: ["Keanu Reeves", "Carrie-Anne Moss"],
            },
          })
        );
        return;
      }
      if (req.url === "/meta/series/tt0903747.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            meta: {
              id: "tt0903747",
              imdb_id: "tt0903747",
              type: "series",
              name: "Breaking Bad",
              year: "2008",
              runtime: "49 min",
              videos: [
                {
                  season: 1,
                  episode: 1,
                  name: "Pilot",
                  overview: "Walter White turns to cooking.",
                  firstAired: "2008-01-20T00:00:00.000Z",
                },
                {
                  season: 1,
                  episode: 2,
                  name: "Cat's in the Bag...",
                  overview: "Aftermath of the first cook.",
                },
              ],
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    stremioUrl = await listenOnEphemeralPort(mockStremio);
    torrentUrl = await listenOnEphemeralPort(mockTorrent);
    subUrl = await listenOnEphemeralPort(mockSub);
    cinemetaUrl = await listenOnEphemeralPort(mockCinemeta);
  });

  after(async () => {
    await Promise.all([
      closeServer(mockStremio),
      closeServer(mockTorrent),
      closeServer(mockSub),
      closeServer(mockCinemeta),
    ]);
  });

  it("round-trips IMDb movie/series/season/episode IDs preserving leading zeros", () => {
    const movieId = encodeImdbItemId("movie", "tt0133093");
    assert.equal(movieId.length, 32);
    assert.deepEqual(decodeJellyfinId(movieId).imdbId, "tt0133093");

    const epId = encodeImdbItemId("episode", "tt0903747", 2, 14);
    const decoded = decodeJellyfinId(epId);
    assert.equal(decoded.kind, "episode");
    assert.equal(decoded.imdbId, "tt0903747");
    assert.equal(decoded.season, 2);
    assert.equal(decoded.episode, 14);
    assert.equal(decoded.stremioId, "tt0903747:2:14");
  });

  it("supports full Swiftfin flow: auth, views, browsing, PlaybackInfo, direct Range play, bilingual SRT & watch progress", async () => {
    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_MODE: "proxy",
      STREMIO_INTERNAL_URL: stremioUrl,
      TORRENT_ADDONS: torrentUrl,
      SUBTITLE_ADDONS: subUrl,
      PREFERRED_SUB_LANGS: "vie,eng",
      BILINGUAL_MODE: "en-vi",
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      ENABLE_SKIP_INTRO: "false",
      ENABLE_JELLYFIN_API: "true",
      JELLYFIN_USERNAME: "admin",
      JELLYFIN_CATALOG_URL: cinemetaUrl,
      JELLYFIN_FALLBACK_CATALOG_URL: cinemetaUrl,
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const baseUrl = await listenOnEphemeralPort(bridge);

    try {
      // 1. Public server discovery
      const pubRes = await fetch(`${baseUrl}/jf/System/Info/Public`);
      assert.equal(pubRes.status, 200);
      const pubInfo = await pubRes.json();
      assert.equal(pubInfo.StartupWizardCompleted, true);
      assert.ok(pubInfo.Id.length === 32);

      // 2. Reject invalid credentials & unauthenticated library access
      const badAuth = await fetch(`${baseUrl}/jf/Users/AuthenticateByName`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ Username: "admin", Pw: "wrong" }),
      });
      assert.equal(badAuth.status, 401);

      const unauthViews = await fetch(`${baseUrl}/jf/Users/any/Views`);
      assert.equal(unauthViews.status, 401);

      // 3. Authenticate with SECRET_TOKEN
      const authRes = await fetch(`${baseUrl}/jf/Users/AuthenticateByName`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ Username: "admin", Pw: SECRET }),
      });
      assert.equal(authRes.status, 200);
      const auth = await authRes.json();
      const token = auth.AccessToken;
      const userId = auth.User.Id;
      assert.ok(token && userId);
      // Default IsAdministrator MUST be false so Swiftfin hides broken Server Admin menus
      assert.equal(auth.User.Policy.IsAdministrator, false);

      const jfHeaders = {
        Authorization: `MediaBrowser Client="Swiftfin iOS", Device="iPhone", DeviceId="test-1", Version="1.2.0", Token="${token}"`,
      };

      // 4. Views (Movies & TV Shows)
      const viewsRes = await fetch(`${baseUrl}/jf/Users/${userId}/Views`, { headers: jfHeaders });
      const views = await viewsRes.json();
      assert.equal(views.Items.length, 2);
      assert.equal(views.Items[0].Id, LIB_MOVIES_ID);
      assert.equal(views.Items[1].Id, LIB_SERIES_ID);

      // 5. Latest items (raw array) + Search
      const latestRes = await fetch(
        `${baseUrl}/jf/Users/${userId}/Items/Latest?ParentId=${LIB_MOVIES_ID}`,
        { headers: jfHeaders }
      );
      const latest = await latestRes.json();
      assert.ok(Array.isArray(latest) && latest.length === 1);
      const movieId = latest[0].Id;
      assert.equal(latest[0].Name, "The Matrix");

      const hintRes = await fetch(`${baseUrl}/jf/Search/Hints?SearchTerm=Matrix`, {
        headers: jfHeaders,
      });
      const hints = await hintRes.json();
      assert.ok(hints.SearchHints.some((h) => h.Name === "The Matrix"));

      // 5b. Swiftfin BitrateTest (called before PlaybackInfo when Bitrate = Auto) & MediaSegments
      const btRes = await fetch(`${baseUrl}/jf/Playback/BitrateTest?Size=65536`, {
        headers: jfHeaders,
      });
      assert.equal(btRes.status, 200);
      assert.equal((await btRes.arrayBuffer()).byteLength, 65536);

      const segRes = await fetch(`${baseUrl}/jf/MediaSegments/${movieId}`, { headers: jfHeaders });
      assert.equal(segRes.status, 200);

      // 6. PlaybackInfo for Movie -> MediaSources + External Monolingual & Bilingual Subtitles
      const pbRes = await fetch(`${baseUrl}/jf/Items/${movieId}/PlaybackInfo`, {
        method: "POST",
        headers: { ...jfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ UserId: userId }),
      });
      assert.equal(pbRes.status, 200);
      const pb = await pbRes.json();
      assert.equal(pb.MediaSources.length, 1);
      const ms = pb.MediaSources[0];
      assert.equal(ms.SupportsDirectPlay, true);
      assert.equal(ms.SupportsTranscoding, false);
      assert.ok(ms.Bitrate > 0);
      assert.ok(ms.Name.includes("4K"));

      // Verify POST /PlaybackInfo respects MediaSourceId passed inside JSON body
      const pbByBody = await (
        await fetch(`${baseUrl}/jf/Items/${movieId}/PlaybackInfo`, {
          method: "POST",
          headers: { ...jfHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: userId, MediaSourceId: ms.Id }),
        })
      ).json();
      assert.equal(pbByBody.MediaSources.length, 1);
      assert.equal(pbByBody.MediaSources[0].Id, ms.Id);

      const subStreams = ms.MediaStreams.filter((s) => s.Type === "Subtitle");
      assert.equal(subStreams.length, 3); // vie, eng, EN+VI #1
      const biStream = subStreams.find((s) => s.DisplayTitle.includes("EN+VI"));
      assert.ok(biStream && biStream.DeliveryMethod === "External");
      // Verify Audio stream Language properly maps JP -> jpn (regression test for hardcoded "eng" bug)
      const audioStream = ms.MediaStreams.find((s) => s.Type === "Audio");
      assert.equal(audioStream.Language, "jpn");

      // 6b. User Configuration persistence + SubtitleLanguagePreference auto-selection in PlaybackInfo
      const saveCfgRes = await fetch(`${baseUrl}/jf/Users/${userId}/Configuration`, {
        method: "POST",
        headers: { ...jfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ SubtitleLanguagePreference: "eng", SubtitleMode: "Default" }),
      });
      assert.equal(saveCfgRes.status, 204);

      const userAfterCfg = await (
        await fetch(`${baseUrl}/jf/Users/Me`, { headers: jfHeaders })
      ).json();
      assert.equal(userAfterCfg.Configuration.SubtitleLanguagePreference, "eng");

      const pbAutoSub = await (
        await fetch(`${baseUrl}/jf/Items/${movieId}/PlaybackInfo`, {
          method: "POST",
          headers: { ...jfHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: userId }),
        })
      ).json();
      const engSubStream = pbAutoSub.MediaSources[0].MediaStreams.find(
        (s) => s.Type === "Subtitle" && s.Language === "eng"
      );
      assert.equal(pbAutoSub.MediaSources[0].DefaultSubtitleStreamIndex, engSubStream.Index);

      // Explicit SubtitleStreamIndex in POST /PlaybackInfo overrides saved preference
      const pbExplicitOff = await (
        await fetch(`${baseUrl}/jf/Items/${movieId}/PlaybackInfo`, {
          method: "POST",
          headers: { ...jfHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: userId, SubtitleStreamIndex: -1 }),
        })
      ).json();
      assert.equal(pbExplicitOff.MediaSources[0].DefaultSubtitleStreamIndex, -1);

      // Verify biAuto=en keeps readable DisplayTitle "EN+VI #1 (...)" while setting Language "eng"
      const pbBiAuto = await (
        await fetch(`${baseUrl}/jf/cfg:bi=en-vi;biAuto=en/Items/${movieId}/PlaybackInfo`, {
          method: "POST",
          headers: { ...jfHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: userId }),
        })
      ).json();
      const biAutoTrack = pbBiAuto.MediaSources[0].MediaStreams.find(
        (s) => s.Type === "Subtitle" && s.DisplayTitle.startsWith("EN+VI")
      );
      assert.ok(biAutoTrack, "Bilingual track must retain EN+VI title even when biAuto=en");
      assert.equal(biAutoTrack.Language, "eng");
      assert.equal(pbBiAuto.MediaSources[0].DefaultSubtitleStreamIndex, biAutoTrack.Index);

      // Verify unified monolingual auto-select (`biAuto=vie`) picks pure VI track (not bilingual)
      const pbMonoVi = await (
        await fetch(`${baseUrl}/jf/cfg:bi=en-vi;biAuto=vie/Items/${movieId}/PlaybackInfo`, {
          method: "POST",
          headers: { ...jfHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: userId }),
        })
      ).json();
      const monoViTrack = pbMonoVi.MediaSources[0].MediaStreams.find(
        (s) => s.Type === "Subtitle" && s.Language === "vie" && !s.DisplayTitle.startsWith("EN+VI")
      );
      assert.ok(monoViTrack);
      assert.equal(pbMonoVi.MediaSources[0].DefaultSubtitleStreamIndex, monoViTrack.Index);

      // 6c. DisplayPreferences persistence, Filters / Filters2 (Swiftfin Codable schema), Genres, Ancestors, Safe Settings
      const dpPost = await fetch(`${baseUrl}/jf/DisplayPreferences/usersettings?client=Swiftfin`, {
        method: "POST",
        headers: { ...jfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ SortBy: "CommunityRating", CustomPrefs: { theme: "dark" } }),
      });
      assert.equal(dpPost.status, 204);
      const dpGet = await (
        await fetch(`${baseUrl}/jf/DisplayPreferences/usersettings?client=Swiftfin`, {
          headers: jfHeaders,
        })
      ).json();
      assert.equal(dpGet.SortBy, "CommunityRating");
      assert.equal(dpGet.CustomPrefs.theme, "dark");

      const filters2 = await (
        await fetch(`${baseUrl}/jf/Items/Filters2`, { headers: jfHeaders })
      ).json();
      assert.ok(Array.isArray(filters2.Genres) && filters2.Genres.every((g) => g.Name && g.Id));
      assert.ok(Array.isArray(filters2.SubtitleLanguages) && filters2.SubtitleLanguages.every((l) => l.Name && l.Value));

      const filtersLegacy = await (
        await fetch(`${baseUrl}/jf/Items/Filters`, { headers: jfHeaders })
      ).json();
      assert.ok(Array.isArray(filtersLegacy.Years) && filtersLegacy.Years.length > 10);
      assert.ok(Array.isArray(filtersLegacy.OfficialRatings));

      const genresRes = await (await fetch(`${baseUrl}/jf/Genres`, { headers: jfHeaders })).json();
      assert.ok(genresRes.Items.some((g) => g.Name === "Action" && g.Type === "Genre"));

      // Safe non-404 responses on optional Settings / Admin / Detail routes
      for (const path of [
        "/Sessions",
        "/Devices",
        "/Users",
        "/Plugins",
        "/ScheduledTasks",
        "/System/Configuration",
        "/System/ActivityLog/Entries",
        `/Items/${movieId}/LocalTrailers`,
        `/Items/${movieId}/Ancestors`,
        `/Users/${userId}/GroupingOptions`,
      ]) {
        const r = await fetch(`${baseUrl}/jf${path}`, { headers: jfHeaders });
        assert.equal(r.status, 200, `Expected 200 for ${path}, got ${r.status}`);
      }

      // 6d. Favorites & Batch Ids lookup
      await fetch(`${baseUrl}/jf/Users/${userId}/FavoriteItems/${movieId}`, {
        method: "POST",
        headers: jfHeaders,
      });
      const favItems = await (
        await fetch(`${baseUrl}/jf/Users/${userId}/Items?Filters=IsFavorite`, { headers: jfHeaders })
      ).json();
      assert.equal(favItems.Items.length, 1);
      assert.equal(favItems.Items[0].Id, movieId);

      const batchItems = await (
        await fetch(`${baseUrl}/jf/Users/${userId}/Items?Ids=${movieId}`, { headers: jfHeaders })
      ).json();
      assert.equal(batchItems.Items.length, 1);
      assert.equal(batchItems.Items[0].Name, "The Matrix");

      // 7. Fetch external bilingual SRT through Jellyfin DeliveryUrl
      const subDlRes = await fetch(`${baseUrl}/jf${biStream.DeliveryUrl}`);
      assert.equal(subDlRes.status, 200);
      const biSrt = await subDlRes.text();
      assert.ok(biSrt.includes("Follow the white rabbit.\nHãy đi theo con thỏ trắng."));

      // 8. Stream video via BOTH `/jf/Videos/...` AND root `/Videos/...` fallback with Range 206
      const range1 = await fetch(`${baseUrl}/jf${ms.DirectStreamUrl}`, {
        headers: { Range: "bytes=10-15" },
      });
      assert.equal(range1.status, 206);
      assert.equal(range1.headers.get("x-accel-buffering"), "no");
      assert.equal(await range1.text(), "ABCDEF");

      const rangeRootFallback = await fetch(`${baseUrl}${ms.DirectStreamUrl}`, {
        headers: { Range: "bytes=0-3" },
      });
      assert.equal(rangeRootFallback.status, 206);
      assert.equal(await rangeRootFallback.text(), "0123");

      // 9. Series -> Seasons -> Episodes -> PlaybackInfo
      const seriesId = encodeImdbItemId("series", "tt0903747");
      const seasons = await (
        await fetch(`${baseUrl}/jf/Shows/${seriesId}/Seasons`, { headers: jfHeaders })
      ).json();
      assert.equal(seasons.Items.length, 1);
      const season1Id = seasons.Items[0].Id;

      // 9a-fix. Exact Swiftfin `EpisodeLibrary` call passes `seasonId` in the `:seriesId` path slot!
      const episodesViaSeasonPath = await (
        await fetch(
          `${baseUrl}/jf/Shows/${season1Id}/Episodes?SeasonId=${season1Id}&isMissing=false`,
          { headers: jfHeaders }
        )
      ).json();
      assert.equal(episodesViaSeasonPath.Items.length, 2);
      assert.equal(episodesViaSeasonPath.Items[0].Name, "Pilot");
      assert.equal(episodesViaSeasonPath.Items[1].Name, "Cat's in the Bag...");

      const episodes = await (
        await fetch(`${baseUrl}/jf/Shows/${seriesId}/Episodes?Season=1`, { headers: jfHeaders })
      ).json();
      assert.equal(episodes.Items.length, 2);
      const ep1Id = episodes.Items[0].Id;
      const ep2Id = episodes.Items[1].Id;

      // Swiftfin `EpisodeMediaPlayerQueue` Next/Prev Episode via `AdjacentTo`
      const adjFromEp1 = await (
        await fetch(`${baseUrl}/jf/Shows/${seriesId}/Episodes?AdjacentTo=${ep1Id}&Limit=3`, {
          headers: jfHeaders,
        })
      ).json();
      assert.deepEqual(
        adjFromEp1.Items.map((e) => e.Id),
        [ep1Id, ep2Id]
      );

      // Swiftfin Series Play Button (`ParentId={seriesId}&IncludeItemTypes=Episode&Recursive=true`)
      const firstAvailEp = await (
        await fetch(
          `${baseUrl}/jf/Users/${userId}/Items?ParentId=${seriesId}&IncludeItemTypes=Episode&Recursive=true&Limit=2`,
          { headers: jfHeaders }
        )
      ).json();
      assert.equal(firstAvailEp.Items.length, 2);
      assert.equal(firstAvailEp.Items[0].Type, "Episode");
      assert.equal(firstAvailEp.Items[0].Id, ep1Id);

      const epPb = await (
        await fetch(`${baseUrl}/jf/Items/${ep1Id}/PlaybackInfo`, {
          method: "POST",
          headers: jfHeaders,
        })
      ).json();
      assert.equal(epPb.MediaSources.length, 1);

      // 9a. Smart Next-Episode Pre-warm: progress >= 80% on Ep 1 silently warms Ep 2 once (no spam on 88%)
      ep2StreamHits = 0;
      const runtimeEp1 = 49 * 600_000_000;
      await fetch(`${baseUrl}/jf/Sessions/Playing/Progress`, {
        method: "POST",
        headers: { ...jfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ ItemId: ep1Id, PositionTicks: Math.round(runtimeEp1 * 0.85) }),
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(ep2StreamHits, 1, "Expected silent background pre-warm of S01E02 at 85%");

      await fetch(`${baseUrl}/jf/Sessions/Playing/Progress`, {
        method: "POST",
        headers: { ...jfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ ItemId: ep1Id, PositionTicks: Math.round(runtimeEp1 * 0.88) }),
      });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(ep2StreamHits, 1, "Pre-warm must deduplicate and not spam repeat calls");

      // 9b. Mark Episode 1 watched -> verify real `/Shows/NextUp` returns Episode 2!
      const playedRes = await fetch(`${baseUrl}/jf/Users/${userId}/PlayedItems/${ep1Id}`, {
        method: "POST",
        headers: jfHeaders,
      });
      assert.equal(playedRes.status, 200);
      const nextUp = await (
        await fetch(`${baseUrl}/jf/Shows/NextUp?SeriesId=${seriesId}`, { headers: jfHeaders })
      ).json();
      assert.equal(nextUp.Items.length, 1);
      assert.equal(nextUp.Items[0].IndexNumber, 2);
      assert.equal(nextUp.Items[0].Name, "Cat's in the Bag...");

      // Verify Episode Ancestors returns [Season, Series, TV Shows Library]
      const epAncestors = await (
        await fetch(`${baseUrl}/jf/Items/${ep1Id}/Ancestors`, { headers: jfHeaders })
      ).json();
      assert.deepEqual(
        epAncestors.map((a) => a.Type),
        ["Season", "Series", "CollectionFolder"]
      );

      // 10. Report watch progress & verify Continue Watching (/Items/Resume)
      const progRes = await fetch(`${baseUrl}/jf/Sessions/Playing/Progress`, {
        method: "POST",
        headers: { ...jfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ ItemId: movieId, PositionTicks: 12_000_000_000 }),
      });
      assert.equal(progRes.status, 204);

      const resume = await (
        await fetch(`${baseUrl}/jf/Users/${userId}/Items/Resume`, { headers: jfHeaders })
      ).json();
      assert.equal(resume.Items.length, 1);
      assert.equal(resume.Items[0].Id, movieId);
      assert.equal(resume.Items[0].UserData.PlaybackPositionTicks, 12_000_000_000);

      // Scoped Resume for a Series must NOT leak a paused Movie!
      const scopedResume = await (
        await fetch(`${baseUrl}/jf/Users/${userId}/Items/Resume?ParentId=${seriesId}`, {
          headers: jfHeaders,
        })
      ).json();
      assert.equal(scopedResume.Items.length, 0);

      // 11. Custom config in Jellyfin URL path (`/jf/cfg:bi=vi-en/...`)
      const viEnPb = await (
        await fetch(`${baseUrl}/jf/cfg:bi=vi-en/Items/${movieId}/PlaybackInfo`, {
          method: "POST",
          headers: jfHeaders,
        })
      ).json();
      const viEnSub = viEnPb.MediaSources[0].MediaStreams.find(
        (s) => s.Type === "Subtitle" && s.DisplayTitle.includes("VI+EN")
      );
      assert.ok(viEnSub);
      const viEnSrt = await (await fetch(`${baseUrl}/jf${viEnSub.DeliveryUrl}`)).text();
      assert.ok(viEnSrt.includes("Hãy đi theo con thỏ trắng.\nFollow the white rabbit."));
    } finally {
      await closeServer(bridge);
    }
  });

  it("auto-discovers dynamic Vietnamese catalogs/search/meta (TMDB Discover+ style) with Cinemeta episode fallback", async () => {
    const mockTmdbVi = http.createServer((req, res) => {
      if (req.url === "/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "tmdb-discover-plus",
            name: "TMDB Discover+",
            resources: ["catalog", "meta"],
            catalogs: [
              { type: "movie", id: "tmdb-now", name: "Now Playing", extra: [{ name: "skip" }] },
              { type: "movie", id: "tmdb-trend-m", name: "Trending", extra: [{ name: "skip" }] },
              { type: "series", id: "tmdb-trend-s", name: "Trending", extra: [{ name: "skip" }] },
              { type: "movie", id: "tmdb-search-movie", name: "TMDB Search", extra: [{ name: "search" }] },
            ],
          })
        );
        return;
      }
      if (req.url === "/catalog/movie/tmdb-now.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            metas: [
              {
                id: "tt0133093",
                imdbId: "tt0133093",
                type: "movie",
                name: "Ma Trận",
                releaseInfo: "1999  R",
                genres: ["Hành Động", "Khoa Học Viễn Tưởng"],
              },
            ],
          })
        );
        return;
      }
      if (req.url.startsWith("/catalog/movie/tmdb-search-movie/search=")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            metas: [{ id: "tt0133093", imdbId: "tt0133093", type: "movie", name: "Ma Trận", releaseInfo: "1999  R" }],
          })
        );
        return;
      }
      if (req.url === "/meta/series/tt0903747.json") {
        // Primary has Vietnamese title/overview but missing `videos` -> must merge videos from Cinemeta fallback!
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            meta: {
              id: "tt0903747",
              imdbId: "tt0903747",
              type: "series",
              name: "Tập làm người xấu",
              description: "Mô tả Tiếng Việt",
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const tmdbViUrl = await listenOnEphemeralPort(mockTmdbVi);
    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_MODE: "proxy",
      STREMIO_INTERNAL_URL: stremioUrl,
      TORRENT_ADDONS: torrentUrl,
      SUBTITLE_ADDONS: subUrl,
      PREFERRED_SUB_LANGS: "vie,eng",
      BILINGUAL_MODE: "en-vi",
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      ENABLE_SKIP_INTRO: "false",
      ENABLE_JELLYFIN_API: "true",
      JELLYFIN_USERNAME: "admin",
      JELLYFIN_CATALOG_URL: `${tmdbViUrl}/manifest.json`,
      JELLYFIN_FALLBACK_CATALOG_URL: cinemetaUrl,
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const baseUrl = await listenOnEphemeralPort(bridge);

    try {
      const auth = await (
        await fetch(`${baseUrl}/jf/Users/AuthenticateByName`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ Username: "admin", Pw: SECRET }),
        })
      ).json();
      const hdr = { Authorization: `MediaBrowser Client="Swiftfin", Token="${auth.AccessToken}"` };

      // 1. Auto-discovered 3 browse views (search-only catalog excluded; duplicate "Trending" disambiguated)
      const views = await (
        await fetch(`${baseUrl}/jf/Users/${auth.User.Id}/Views`, { headers: hdr })
      ).json();
      assert.deepEqual(
        views.Items.map((v) => v.Name),
        ["Now Playing", "Trending (Movies)", "Trending (TV Shows)"]
      );

      // 2. Browsing "Now Playing" returns Vietnamese title + parsed OfficialRating "R"
      const nowPlayingId = views.Items[0].Id;
      const latest = await (
        await fetch(`${baseUrl}/jf/Users/${auth.User.Id}/Items/Latest?ParentId=${nowPlayingId}`, {
          headers: hdr,
        })
      ).json();
      assert.equal(latest[0].Name, "Ma Trận");
      assert.equal(latest[0].OfficialRating, "R");

      // 3. Search uses `tmdb-search-movie` and returns Vietnamese title
      const hints = await (
        await fetch(`${baseUrl}/jf/Search/Hints?SearchTerm=Ma+Tran`, { headers: hdr })
      ).json();
      assert.ok(hints.SearchHints.some((h) => h.Name === "Ma Trận"));

      // 4. Series metadata uses Vietnamese name from primary + episode list merged from Cinemeta fallback!
      const seriesId = encodeImdbItemId("series", "tt0903747");
      const seriesDetail = await (
        await fetch(`${baseUrl}/jf/Users/${auth.User.Id}/Items/${seriesId}`, { headers: hdr })
      ).json();
      assert.equal(seriesDetail.Name, "Tập làm người xấu");
      assert.equal(seriesDetail.Overview, "Mô tả Tiếng Việt");

      const eps = await (
        await fetch(`${baseUrl}/jf/Shows/${seriesId}/Episodes?Season=1`, { headers: hdr })
      ).json();
      assert.equal(eps.Items.length, 2);
      assert.equal(eps.Items[0].SeriesName, "Tập làm người xấu");
    } finally {
      await closeServer(bridge);
      await closeServer(mockTmdbVi);
    }
  });

  it("maps VI<->EN genres, exposes Cast HD photos, Director/Writer strings, Trailers, Thumb, Season Posters, and real Similar items", async () => {
    // 1. Unit-check Vietnamese <-> English TMDB genre mapping
    assert.equal(
      resolveGenreForCatalog("Phim Hành Động", "movie", ["Action", "Horror"]),
      "Action"
    );
    assert.equal(
      resolveGenreForCatalog("Phim Hành Động", "series", ["Action & Adventure", "Crime"]),
      "Action & Adventure"
    );
    assert.equal(
      resolveGenreForCatalog("Phim Khoa Học Viễn Tưởng", "movie", ["Science Fiction", "Drama"]),
      "Science Fiction"
    );

    const mockRichTmdb = http.createServer((req, res) => {
      if (req.url === "/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "tmdb-rich-test",
            name: "TMDB Rich",
            resources: ["catalog", "meta"],
            catalogs: [
              {
                type: "movie",
                id: "tmdb-popular",
                name: "Popular",
                extra: [{ name: "genre", options: ["All", "Action", "Science Fiction", "Horror"] }, { name: "skip" }],
              },
              {
                type: "series",
                id: "tmdb-popular-tv",
                name: "Popular",
                extra: [{ name: "genre", options: ["All", "Action & Adventure", "Crime"] }, { name: "skip" }],
              },
            ],
          })
        );
        return;
      }
      if (req.url === "/catalog/movie/tmdb-popular/genre=Action.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            metas: [
              { id: "tt1375666", imdbId: "tt1375666", type: "movie", name: "Kẻ Đánh Cắp Giấc Mơ", genres: ["Phim Hành Động"] },
              { id: "tt0133093", imdbId: "tt0133093", type: "movie", name: "Ma Trận", genres: ["Phim Hành Động", "Phim Khoa Học Viễn Tưởng"] },
              { id: "tt0468569", imdbId: "tt0468569", type: "movie", name: "Kỵ Sĩ Bóng Đêm", genres: ["Phim Hành Động"] },
            ],
          })
        );
        return;
      }
      if (req.url === "/meta/movie/tt1375666.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            meta: {
              id: "tt1375666",
              imdbId: "tt1375666",
              type: "movie",
              name: "Kẻ Đánh Cắp Giấc Mơ",
              year: "2010",
              runtime: "148 min",
              country: "US, GB",
              director: "Christopher Nolan",
              writer: "Christopher Nolan",
              genres: ["Phim Hành Động", "Phim Khoa Học Viễn Tưởng"],
              landscapePoster: "https://image.tmdb.org/t/p/w1280/inception-thumb.jpg",
              trailers: [{ source: "cdx31ak4KbQ", type: "Trailer" }],
              trailerStreams: [{ title: "Official Trailer", ytId: "cdx31ak4KbQ" }],
              app_extras: {
                certification: "PG-13",
                directors: [{ name: "Christopher Nolan", photo: "https://image.tmdb.org/t/p/w185/nolan.jpg" }],
                cast: [
                  { name: "Leonardo DiCaprio", character: "Dom Cobb", photo: "https://image.tmdb.org/t/p/w276_and_h350_face/leo.jpg" },
                ],
              },
            },
          })
        );
        return;
      }
      if (req.url === "/meta/series/tt0903747.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            meta: {
              id: "tt0903747",
              imdbId: "tt0903747",
              type: "series",
              name: "Tập làm người xấu",
              status: "Ended",
              country: "US",
              genres: ["Phim Hình Sự"],
              app_extras: {
                certification: "TV-MA",
                seasonPosters: [
                  "https://image.tmdb.org/t/p/w780/bb-s1.jpg",
                  "https://image.tmdb.org/t/p/w780/bb-s2.jpg",
                ],
              },
              videos: [
                { season: 1, episode: 1, name: "Pilot" },
                { season: 2, episode: 1, name: "Seven Thirty-Seven" },
              ],
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const richUrl = await listenOnEphemeralPort(mockRichTmdb);
    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_MODE: "proxy",
      STREMIO_INTERNAL_URL: stremioUrl,
      TORRENT_ADDONS: torrentUrl,
      SUBTITLE_ADDONS: subUrl,
      PREFERRED_SUB_LANGS: "vie,eng",
      BILINGUAL_MODE: "en-vi",
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      ENABLE_SKIP_INTRO: "false",
      ENABLE_JELLYFIN_API: "true",
      JELLYFIN_USERNAME: "admin",
      JELLYFIN_CATALOG_URL: `${richUrl}/manifest.json`,
      JELLYFIN_FALLBACK_CATALOG_URL: cinemetaUrl,
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const baseUrl = await listenOnEphemeralPort(bridge);

    try {
      const auth = await (
        await fetch(`${baseUrl}/jf/Users/AuthenticateByName`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ Username: "admin", Pw: SECRET }),
        })
      ).json();
      const hdr = { Authorization: `MediaBrowser Client="Swiftfin", Token="${auth.AccessToken}"` };

      // 2. Movie Detail: Director/Writer strings parsed, Cast HD photos + character Role, RemoteTrailers, Thumb, Certification, Countries
      const inceptionId = encodeImdbItemId("movie", "tt1375666");
      const detail = await (
        await fetch(`${baseUrl}/jf/Users/${auth.User.Id}/Items/${inceptionId}`, { headers: hdr })
      ).json();

      assert.equal(detail.OfficialRating, "PG-13");
      assert.deepEqual(detail.ProductionLocations, ["US", "GB"]);
      assert.ok(detail.ImageTags.Thumb);
      assert.equal(detail.RemoteTrailers.length, 1);
      assert.equal(detail.RemoteTrailers[0].Url, "https://www.youtube.com/watch?v=cdx31ak4KbQ");

      const director = detail.People.find((p) => p.Type === "Director");
      const writer = detail.People.find((p) => p.Type === "Writer");
      const leo = detail.People.find((p) => p.Name === "Leonardo DiCaprio");
      assert.equal(director?.Name, "Christopher Nolan");
      assert.ok(director?.PrimaryImageTag);
      assert.equal(writer?.Name, "Christopher Nolan");
      assert.equal(leo?.Role, "Dom Cobb");
      assert.ok(leo?.PrimaryImageTag);

      // Verify person image redirect + thumb image redirect work cleanly (302)
      const leoImg = await fetch(`${baseUrl}/jf/Items/${leo.Id}/Images/Primary`, { redirect: "manual" });
      assert.equal(leoImg.status, 302);
      assert.equal(leoImg.headers.get("location"), "https://image.tmdb.org/t/p/w276_and_h350_face/leo.jpg");

      const thumbImg = await fetch(`${baseUrl}/jf/Items/${inceptionId}/Images/Thumb`, { redirect: "manual" });
      assert.equal(thumbImg.status, 302);
      assert.equal(thumbImg.headers.get("location"), "https://image.tmdb.org/t/p/w1280/inception-thumb.jpg");

      // 3. Vietnamese genre filter translates `Phim Hành Động` -> `genre=Action` on TMDB Discover+
      const filtered = await (
        await fetch(
          `${baseUrl}/jf/Users/${auth.User.Id}/Items?IncludeItemTypes=Movie&Genres=${encodeURIComponent("Phim Hành Động")}`,
          { headers: hdr }
        )
      ).json();
      assert.equal(filtered.Items.length, 3);
      assert.ok(filtered.Items.some((m) => m.Name === "Ma Trận"));

      // 4. Real `/Items/:id/Similar` returns genre-matched movies, excluding Inception itself & ranking shared genres first
      const similar = await (
        await fetch(`${baseUrl}/jf/Items/${inceptionId}/Similar?Limit=10`, { headers: hdr })
      ).json();
      assert.equal(similar.Items.length, 2);
      assert.ok(similar.Items.every((m) => m.Id !== inceptionId));
      assert.equal(similar.Items[0].Name, "Ma Trận"); // Shares 2 genres (Action + Sci-Fi) -> ranked #1!

      // 5. Series Status, TV-MA certification, and per-season unique posters (`app_extras.seasonPosters`)
      const bbId = encodeImdbItemId("series", "tt0903747");
      const bbDetail = await (
        await fetch(`${baseUrl}/jf/Users/${auth.User.Id}/Items/${bbId}`, { headers: hdr })
      ).json();
      assert.equal(bbDetail.Status, "Ended");
      assert.equal(bbDetail.OfficialRating, "TV-MA");

      const seasons = await (
        await fetch(`${baseUrl}/jf/Shows/${bbId}/Seasons`, { headers: hdr })
      ).json();
      assert.equal(seasons.Items.length, 2);
      const s2Img = await fetch(`${baseUrl}/jf/Items/${seasons.Items[1].Id}/Images/Primary`, {
        redirect: "manual",
      });
      assert.equal(s2Img.status, 302);
      assert.equal(s2Img.headers.get("location"), "https://image.tmdb.org/t/p/w780/bb-s2.jpg");
    } finally {
      await closeServer(bridge);
      await closeServer(mockRichTmdb);
    }
  });

  it("supports Unplayed badges, cascading Mark Season/Series Played, Skip Intro MediaSegments, and gap-free multi-page pagination", async () => {
    // Mock TheIntroDB v2 + Paginated 2-per-page catalog server
    const mockExtra = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname === "/v2/media") {
        const imdb = u.searchParams.get("imdb_id");
        const season = u.searchParams.get("season");
        const episode = u.searchParams.get("episode");
        if (imdb === "tt0903747" && season === "1" && episode === "1") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              type: "tv",
              intro: [{ start_ms: 10000, end_ms: 45000 }],
              credits: [{ start_ms: 2800000, end_ms: null }],
            })
          );
          return;
        }
        if (imdb === "tt0133093") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ type: "movie", intro: [{ start_ms: null, end_ms: 30000 }] }));
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }

      if (u.pathname === "/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "paginated-test",
            name: "Paginated Catalog",
            resources: ["catalog"],
            catalogs: [{ type: "movie", id: "pop", name: "Popular", pageSize: 10, extra: [{ name: "skip" }] }],
          })
        );
        return;
      }

      // Simulate 15 total movies split across skip=0 (10 items) and skip=10 (5 items -> reachedEnd!)
      if (u.pathname === "/catalog/movie/pop.json" || u.pathname === "/catalog/movie/pop/skip=0.json") {
        const metas = Array.from({ length: 10 }, (_, i) => ({
          id: `tt00000${String(i + 1).padStart(2, "0")}`,
          imdbId: `tt00000${String(i + 1).padStart(2, "0")}`,
          type: "movie",
          name: `Movie ${i + 1}`,
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ metas }));
        return;
      }
      if (u.pathname === "/catalog/movie/pop/skip=10.json") {
        const metas = Array.from({ length: 5 }, (_, i) => ({
          id: `tt00000${String(i + 11).padStart(2, "0")}`,
          imdbId: `tt00000${String(i + 11).padStart(2, "0")}`,
          type: "movie",
          name: `Movie ${i + 11}`,
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ metas }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const extraUrl = await listenOnEphemeralPort(mockExtra);
    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_MODE: "proxy",
      STREMIO_INTERNAL_URL: stremioUrl,
      TORRENT_ADDONS: torrentUrl,
      SUBTITLE_ADDONS: subUrl,
      PREFERRED_SUB_LANGS: "vie,eng",
      BILINGUAL_MODE: "en-vi",
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      ENABLE_SKIP_INTRO: "true",
      SKIP_INTRO_BASE_URL: extraUrl,
      ENABLE_JELLYFIN_API: "true",
      JELLYFIN_USERNAME: "admin",
      JELLYFIN_CATALOG_URL: `${extraUrl}/manifest.json`,
      JELLYFIN_FALLBACK_CATALOG_URL: cinemetaUrl,
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const baseUrl = await listenOnEphemeralPort(bridge);

    try {
      const auth = await (
        await fetch(`${baseUrl}/jf/Users/AuthenticateByName`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ Username: "admin", Pw: SECRET }),
        })
      ).json();
      const hdr = { Authorization: `MediaBrowser Client="Swiftfin", Token="${auth.AccessToken}"` };
      const userId = auth.User.Id;

      // 1. Skip Intro / Credits MediaSegments for Episode & Movie (handles null start_ms & null end_ms)
      const ep1Id = encodeImdbItemId("episode", "tt0903747", 1, 1);
      const segEp = await (
        await fetch(`${baseUrl}/jf/MediaSegments/${ep1Id}`, { headers: hdr })
      ).json();
      assert.equal(segEp.Items.length, 2);
      assert.equal(segEp.Items[0].Type, "Intro");
      assert.equal(segEp.Items[0].StartTicks, 100_000_000);
      assert.equal(segEp.Items[0].EndTicks, 450_000_000);
      assert.equal(segEp.Items[1].Type, "Outro");
      assert.ok(segEp.Items[1].EndTicks > segEp.Items[1].StartTicks);

      // IncludeSegmentTypes filter
      const segIntroOnly = await (
        await fetch(`${baseUrl}/jf/MediaSegments/${ep1Id}?IncludeSegmentTypes=Intro`, { headers: hdr })
      ).json();
      assert.equal(segIntroOnly.Items.length, 1);
      assert.equal(segIntroOnly.Items[0].Type, "Intro");

      const movieId = encodeImdbItemId("movie", "tt0133093");
      const segMov = await (
        await fetch(`${baseUrl}/jf/MediaSegments/${movieId}`, { headers: hdr })
      ).json();
      assert.equal(segMov.Items.length, 1);
      assert.equal(segMov.Items[0].StartTicks, 0);
      assert.equal(segMov.Items[0].EndTicks, 300_000_000);

      // 2. UnplayedItemCount badges + Cascading Mark Season as Played
      const seriesId = encodeImdbItemId("series", "tt0903747");
      const season1Id = encodeImdbItemId("season", "tt0903747", 1, 0);

      // Initially 2/2 episodes unplayed
      const seasonsBefore = await (
        await fetch(`${baseUrl}/jf/Shows/${seriesId}/Seasons`, { headers: hdr })
      ).json();
      assert.equal(seasonsBefore.Items[0].UserData.UnplayedItemCount, 2);
      assert.equal(seasonsBefore.Items[0].UserData.Played, false);

      // Mark Season 1 Played -> cascades to BOTH Episode 1 & Episode 2!
      const markS1 = await (
        await fetch(`${baseUrl}/jf/Users/${userId}/PlayedItems/${season1Id}`, {
          method: "POST",
          headers: hdr,
        })
      ).json();
      assert.equal(markS1.UnplayedItemCount, 0);
      assert.equal(markS1.Played, true);
      assert.equal(markS1.PlayedPercentage, 100);

      const epsAfterMark = await (
        await fetch(`${baseUrl}/jf/Shows/${season1Id}/Episodes`, { headers: hdr })
      ).json();
      assert.equal(epsAfterMark.Items[0].UserData.Played, true);
      assert.equal(epsAfterMark.Items[1].UserData.Played, true);

      // Series DTO also reflects 0 unplayed & Played=true
      const seriesAfter = await (
        await fetch(`${baseUrl}/jf/Users/${userId}/Items/${seriesId}`, { headers: hdr })
      ).json();
      assert.equal(seriesAfter.UserData.UnplayedItemCount, 0);
      assert.equal(seriesAfter.UserData.Played, true);

      // Mark Season 1 Unplayed (DELETE) -> cascades back to 2 unplayed!
      const unmarkS1 = await (
        await fetch(`${baseUrl}/jf/Users/${userId}/PlayedItems/${season1Id}`, {
          method: "DELETE",
          headers: hdr,
        })
      ).json();
      assert.equal(unmarkS1.UnplayedItemCount, 2);
      assert.equal(unmarkS1.Played, false);

      // 3. Gap-free Multi-Page Pagination spanning skip=0 and skip=10 with exact end-of-catalog count
      const views = await (await fetch(`${baseUrl}/jf/Users/${userId}/Views`, { headers: hdr })).json();
      const popId = views.Items[0].Id;
      const pageWindow = await (
        await fetch(
          `${baseUrl}/jf/Users/${userId}/Items?ParentId=${popId}&StartIndex=7&Limit=6`,
          { headers: hdr }
        )
      ).json();
      assert.deepEqual(
        pageWindow.Items.map((m) => m.Name),
        ["Movie 8", "Movie 9", "Movie 10", "Movie 11", "Movie 12", "Movie 13"]
      );
      // Real end reached on page 2 (only 5 items < pageSize 10) -> exact TotalRecordCount = 15!
      assert.equal(pageWindow.TotalRecordCount, 15);
    } finally {
      await closeServer(bridge);
      await closeServer(mockExtra);
    }
  });

  it("supports zero-torrent Debrid backend on Swiftfin (/jf) following 302 redirects in proxy mode and 307 in direct mode", async () => {
    const mockDebrid = http.createServer((req, res) => {
      if (req.url === "/stream/movie/tt0133093.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            streams: [
              {
                name: "Torrentio RD+\n4K HDR",
                title: "The.Matrix.1999.2160p.BluRay.HEVC.mkv\n💾 15.2 GB",
                url: `${debridUrl}/rd-redirect/matrix.mkv`,
              },
              {
                // P2P torrent must be ignored in STREAM_BACKEND=debrid mode!
                name: "P2P Ignored",
                title: "Ignored P2P 1080p",
                infoHash: HASH_MOVIE,
                fileIdx: 0,
              },
            ],
          })
        );
        return;
      }
      if (req.url === "/rd-redirect/matrix.mkv") {
        res.writeHead(302, { Location: `${debridUrl}/cdn/matrix.mkv` });
        res.end();
        return;
      }
      if (req.url === "/cdn/matrix.mkv") {
        const slice = FAKE_VIDEO.subarray(4, 10);
        res.writeHead(206, {
          "Content-Type": "video/x-matroska",
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes 4-9/${FAKE_VIDEO.length}`,
          "Content-Length": slice.length,
        });
        res.end(slice);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const debridUrl = await listenOnEphemeralPort(mockDebrid);

    // 1. Proxy mode: follows 302 redirect cleanly and streams Range 206
    const cfgProxy = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_BACKEND: "debrid",
      STREAM_MODE: "proxy",
      TORRENT_ADDONS: debridUrl,
      SUBTITLE_ADDONS: subUrl,
      PREFERRED_SUB_LANGS: "vie,eng",
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      ENABLE_SKIP_INTRO: "false",
      ENABLE_JELLYFIN_API: "true",
      JELLYFIN_CATALOG_URL: cinemetaUrl,
      JELLYFIN_FALLBACK_CATALOG_URL: cinemetaUrl,
      LOG_LEVEL: "silent",
    });
    const bridgeProxy = createBridgeServer(cfgProxy);
    const baseProxy = await listenOnEphemeralPort(bridgeProxy);

    try {
      const health = await (await fetch(`${baseProxy}/health`)).json();
      assert.equal(health.backend, "debrid");
      assert.equal(health.backendReachable, true);

      const auth = await (
        await fetch(`${baseProxy}/jf/Users/AuthenticateByName`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ Username: "admin", Pw: SECRET }),
        })
      ).json();
      const hdr = { Authorization: `MediaBrowser Client="Swiftfin", Token="${auth.AccessToken}"` };
      const movieId = encodeImdbItemId("movie", "tt0133093");

      const pb = await (
        await fetch(`${baseProxy}/jf/Items/${movieId}/PlaybackInfo`, {
          method: "POST",
          headers: { ...hdr, "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: auth.User.Id }),
        })
      ).json();
      // Only the 1 Debrid HTTP stream survives (P2P infoHash excluded in debrid mode!)
      assert.equal(pb.MediaSources.length, 1);
      assert.ok(pb.MediaSources[0].Name.includes("4K"));

      const rangeRes = await fetch(`${baseProxy}/jf${pb.MediaSources[0].DirectStreamUrl}`, {
        headers: { Range: "bytes=4-9" },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(await rangeRes.text(), "456789");
    } finally {
      await closeServer(bridgeProxy);
    }

    // 2. Direct mode: returns 307 redirect straight to Debrid URL
    const cfgDirect = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_BACKEND: "debrid",
      STREAM_MODE: "direct",
      TORRENT_ADDONS: debridUrl,
      SUBTITLE_ADDONS: subUrl,
      PREFERRED_SUB_LANGS: "eng",
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      ENABLE_SKIP_INTRO: "false",
      ENABLE_JELLYFIN_API: "true",
      JELLYFIN_CATALOG_URL: cinemetaUrl,
      JELLYFIN_FALLBACK_CATALOG_URL: cinemetaUrl,
      LOG_LEVEL: "silent",
    });
    const bridgeDirect = createBridgeServer(cfgDirect);
    const baseDirect = await listenOnEphemeralPort(bridgeDirect);

    try {
      const auth = await (
        await fetch(`${baseDirect}/jf/Users/AuthenticateByName`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ Username: "admin", Pw: SECRET }),
        })
      ).json();
      const hdr = { Authorization: `MediaBrowser Client="Swiftfin", Token="${auth.AccessToken}"` };
      const movieId = encodeImdbItemId("movie", "tt0133093");
      const pb = await (
        await fetch(`${baseDirect}/jf/Items/${movieId}/PlaybackInfo`, {
          method: "POST",
          headers: { ...hdr, "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: auth.User.Id }),
        })
      ).json();

      const redir = await fetch(`${baseDirect}/jf${pb.MediaSources[0].DirectStreamUrl}`, {
        redirect: "manual",
      });
      assert.equal(redir.status, 307);
      assert.equal(redir.headers.get("location"), `${debridUrl}/rd-redirect/matrix.mkv`);
    } finally {
      await closeServer(bridgeDirect);
      await closeServer(mockDebrid);
    }
  });
});
