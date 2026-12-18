import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { createBridgeServer } from "../src/server.js";
import { encodeImdbItemId } from "../src/jellyfin/ids.js";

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

describe("Swiftfin Multi-User Profiles (Zero-Admin Auto-Provisioning, Isolation & Persistence)", () => {
  it("supports auto-creating profiles on first login, strict per-user isolation, token safety, anti-IDOR, personal passwords, public user toggle, and v1->v2 persistence across restarts", async () => {
    const SECRET = "multi-profile-secret-2026";
    const HASH_MOVIE = "71065ea115b7cc3e8db9fb5ab1f6f327f08bd1c9";
    const HASH_SERIES = "b584351126afcf50d32be068f3c9a62550d41ecc";
    const FAKE_VIDEO = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");

    const movieId = encodeImdbItemId("movie", "tt0133093");
    const seriesId = encodeImdbItemId("series", "tt0903747");
    const ep1Id = encodeImdbItemId("episode", "tt0903747", 1, 1);

    // Pre-seed a temp DATA_DIR with legacy v1 watch-state.json & user-settings.json
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cinebridge-profiles-"));
    fs.writeFileSync(
      path.join(tmpDir, "watch-state.json"),
      JSON.stringify({
        [movieId]: {
          positionTicks: 9_000_000_000,
          playCount: 0,
          played: false,
          isFavorite: true,
          lastPlayedDate: "2026-12-01T10:00:00.000Z",
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpDir, "user-settings.json"),
      JSON.stringify({
        userConfig: { SubtitleLanguagePreference: "vie", HidePlayedInLatest: true },
        displayPrefs: { usersettings: { SortBy: "DateCreated", CustomPrefs: { theme: "oled" } } },
        audioSelections: {},
      }),
      "utf8"
    );

    let subUrl = "";
    const mockStremio = http.createServer((req, res) => {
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
            res.end(req.method === "HEAD" ? undefined : slice);
            return;
          }
        }
        res.writeHead(200, { "Content-Type": "video/x-matroska", "Content-Length": FAKE_VIDEO.length });
        res.end(req.method === "HEAD" ? undefined : FAKE_VIDEO);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const mockTorrent = http.createServer((req, res) => {
      if (req.url === "/stream/movie/tt0133093.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            streams: [
              {
                name: "Torrentio\n1080p",
                title: "The.Matrix.1999.1080p.BluRay.mkv\n👤 200 💾 4.5 GB\n🎙️🇬🇧 🇻🇳",
                infoHash: HASH_MOVIE,
                fileIdx: 0,
                behaviorHints: { filename: "The.Matrix.1999.1080p.mkv" },
              },
            ],
          })
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ streams: [] }));
    });

    const mockSub = http.createServer((req, res) => {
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
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("1\n00:00:01,000 --> 00:00:03,000\nHello multi-profile.\n");
    });

    const mockCinemeta = http.createServer((req, res) => {
      if (req.url === "/meta/movie/tt0133093.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            meta: { id: "tt0133093", imdb_id: "tt0133093", type: "movie", name: "The Matrix", year: "1999", runtime: "136 min" },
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
                { season: 1, episode: 1, name: "Pilot" },
                { season: 1, episode: 2, name: "Episode 2" },
              ],
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const [stremioUrl, torrentUrl, sUrl, cinemetaUrl] = await Promise.all([
      listenOnEphemeralPort(mockStremio),
      listenOnEphemeralPort(mockTorrent),
      listenOnEphemeralPort(mockSub),
      listenOnEphemeralPort(mockCinemeta),
    ]);
    subUrl = sUrl;

    const makeBridge = () =>
      createBridgeServer(
        loadConfig({
          SECRET_TOKEN: SECRET,
          STREAM_MODE: "proxy",
          STREMIO_INTERNAL_URL: stremioUrl,
          TORRENT_ADDONS: torrentUrl,
          SUBTITLE_ADDONS: subUrl,
          PREFERRED_SUB_LANGS: "vie,eng",
          BILINGUAL_MODE: "off",
          ENABLE_OPENSUBTITLES_DIRECT: "false",
          ENABLE_SKIP_INTRO: "false",
          ENABLE_MEDIA_PROBE: "false",
          ENABLE_JELLYFIN_API: "true",
          JELLYFIN_CATALOG_URL: cinemetaUrl,
          JELLYFIN_FALLBACK_CATALOG_URL: cinemetaUrl,
          DATA_DIR: tmpDir,
          LOG_LEVEL: "silent",
        })
      );

    let bridge1 = makeBridge();
    let baseUrl = await listenOnEphemeralPort(bridge1);

    const login = async (url, username, pw) => {
      const res = await fetch(`${url}/jf/Users/AuthenticateByName`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ Username: username, Pw: pw }),
      });
      return { status: res.status, data: await res.json() };
    };
    const authHdr = (token) => ({
      Authorization: `MediaBrowser Client="Swiftfin", Device="iPhone", DeviceId="dev-1", Version="1.2.0", Token="${token}"`,
    });

    try {
      // 1. Default `/Users/Public` stays private (`[]`) unless opted in
      const pubInit = await (await fetch(`${baseUrl}/jf/Users/Public`)).json();
      assert.deepEqual(pubInit, []);

      // 2. Wrong password NEVER auto-creates a profile
      const badNew = await login(baseUrl, "Stranger", "wrong-password");
      assert.equal(badNew.status, 401);
      const profsAfterBad = await (await fetch(`${baseUrl}/${SECRET}/api/profiles`)).json();
      assert.equal(profsAfterBad.profiles.length, 1);

      // 3. Primary `admin` inherits legacy v1 watch-state & user-settings seamlessly!
      const adminAuth = await login(baseUrl, "admin", SECRET);
      assert.equal(adminAuth.status, 200);
      const adminResume = await (
        await fetch(`${baseUrl}/jf/Users/${adminAuth.data.User.Id}/Items/Resume`, {
          headers: authHdr(adminAuth.data.AccessToken),
        })
      ).json();
      assert.equal(adminResume.Items.length, 1);
      assert.equal(adminResume.Items[0].UserData.PlaybackPositionTicks, 9_000_000_000);
      assert.equal(adminResume.Items[0].UserData.IsFavorite, true);
      assert.equal(adminAuth.data.User.Configuration.SubtitleLanguagePreference, "vie");
      assert.equal(adminAuth.data.User.Configuration.HidePlayedInLatest, true);

      // 4. Auto-provision new profiles directly from Swiftfin Sign-In (including Vietnamese Unicode!)
      const minhAuth = await login(baseUrl, "Bé Na", SECRET);
      assert.equal(minhAuth.status, 200);
      assert.equal(minhAuth.data.User.Name, "Bé Na");
      assert.notEqual(minhAuth.data.User.Id, adminAuth.data.User.Id);
      assert.ok(minhAuth.data.AccessToken.startsWith("cb1_"));

      // Case-insensitive login (`bé na`) maps to the EXACT same profile ID & preserves display name
      const minhAgain = await login(baseUrl, "  bé   na ", SECRET);
      assert.equal(minhAgain.status, 200);
      assert.equal(minhAgain.data.User.Id, minhAuth.data.User.Id);
      assert.equal(minhAgain.data.User.Name, "Bé Na");

      const linhAuth = await login(baseUrl, "Linh", SECRET);
      assert.equal(linhAuth.status, 200);
      assert.notEqual(linhAuth.data.User.Id, minhAuth.data.User.Id);

      // 5. Strict Per-User Data Isolation:
      //    Bé Na has 0 resume/favorites (does NOT see admin's v1 data!)
      const naResumeInit = await (
        await fetch(`${baseUrl}/jf/Users/${minhAuth.data.User.Id}/Items/Resume`, {
          headers: authHdr(minhAuth.data.AccessToken),
        })
      ).json();
      assert.equal(naResumeInit.Items.length, 0);

      // Bé Na marks Ep1 played, sets movie progress to 5B ticks, favorites movie, sets English subs & light theme
      await fetch(`${baseUrl}/jf/Users/${minhAuth.data.User.Id}/PlayedItems/${ep1Id}`, {
        method: "POST",
        headers: authHdr(minhAuth.data.AccessToken),
      });
      await fetch(`${baseUrl}/jf/Sessions/Playing/Progress`, {
        method: "POST",
        headers: { ...authHdr(minhAuth.data.AccessToken), "Content-Type": "application/json" },
        body: JSON.stringify({ ItemId: movieId, PositionTicks: 5_000_000_000 }),
      });
      await fetch(`${baseUrl}/jf/Users/${minhAuth.data.User.Id}/FavoriteItems/${movieId}`, {
        method: "POST",
        headers: authHdr(minhAuth.data.AccessToken),
      });
      await fetch(`${baseUrl}/jf/Users/${minhAuth.data.User.Id}/Configuration`, {
        method: "POST",
        headers: { ...authHdr(minhAuth.data.AccessToken), "Content-Type": "application/json" },
        body: JSON.stringify({ SubtitleLanguagePreference: "eng", AudioLanguagePreference: "vie", PlayDefaultAudioTrack: false }),
      });
      await fetch(`${baseUrl}/jf/DisplayPreferences/usersettings?client=Swiftfin`, {
        method: "POST",
        headers: { ...authHdr(minhAuth.data.AccessToken), "Content-Type": "application/json" },
        body: JSON.stringify({ CustomPrefs: { theme: "kids-light" } }),
      });

      // Verify Bé Na sees Ep2 in NextUp, movie at 5B ticks, English default sub & Vietnamese default audio
      const naNextUp = await (
        await fetch(`${baseUrl}/jf/Shows/NextUp?SeriesId=${seriesId}`, {
          headers: authHdr(minhAuth.data.AccessToken),
        })
      ).json();
      assert.equal(naNextUp.Items.length, 1);
      assert.equal(naNextUp.Items[0].IndexNumber, 2);

      const naPb = await (
        await fetch(`${baseUrl}/jf/Items/${movieId}/PlaybackInfo`, {
          method: "POST",
          headers: { ...authHdr(minhAuth.data.AccessToken), "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: minhAuth.data.User.Id }),
        })
      ).json();
      const naMs = naPb.MediaSources[0];
      // Verify zero cross-user token leakage: stream & subtitle URLs carry Bé Na's OWN token!
      assert.ok(naMs.DirectStreamUrl.includes(minhAuth.data.AccessToken));
      assert.ok(!naMs.DirectStreamUrl.includes(adminAuth.data.AccessToken));
      assert.equal(naMs.DefaultAudioStreamIndex, 2); // vie audio preference!
      const naEngSub = naMs.MediaStreams.find((s) => s.Type === "Subtitle" && s.Language === "eng");
      assert.equal(naMs.DefaultSubtitleStreamIndex, naEngSub.Index);
      assert.ok(naEngSub.DeliveryUrl.includes(minhAuth.data.AccessToken));

      // Verify Bé Na's token works directly on video Range & subtitle delivery URLs
      const naRangeRes = await fetch(`${baseUrl}/jf${naMs.DirectStreamUrl}`, {
        headers: { Range: "bytes=0-4" },
      });
      assert.equal(naRangeRes.status, 206);
      assert.equal(await naRangeRes.text(), "01234");
      const naSubRes = await fetch(`${baseUrl}/jf${naEngSub.DeliveryUrl}`);
      assert.equal(naSubRes.status, 200);

      // Verify Linh sees ZERO of Bé Na's or admin's state, and gets Linh's OWN token in PlaybackInfo!
      const linhNextUp = await (
        await fetch(`${baseUrl}/jf/Shows/NextUp?SeriesId=${seriesId}`, {
          headers: authHdr(linhAuth.data.AccessToken),
        })
      ).json();
      assert.equal(linhNextUp.Items.length, 0);

      const linhResume = await (
        await fetch(`${baseUrl}/jf/Users/${linhAuth.data.User.Id}/Items/Resume`, {
          headers: authHdr(linhAuth.data.AccessToken),
        })
      ).json();
      assert.equal(linhResume.Items.length, 0);

      const linhDp = await (
        await fetch(`${baseUrl}/jf/DisplayPreferences/usersettings?client=Swiftfin`, {
          headers: authHdr(linhAuth.data.AccessToken),
        })
      ).json();
      assert.notEqual(linhDp.CustomPrefs?.theme, "kids-light");

      const linhPb = await (
        await fetch(`${baseUrl}/jf/Items/${movieId}/PlaybackInfo`, {
          method: "POST",
          headers: { ...authHdr(linhAuth.data.AccessToken), "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: linhAuth.data.User.Id }),
        })
      ).json();
      assert.ok(linhPb.MediaSources[0].DirectStreamUrl.includes(linhAuth.data.AccessToken));
      assert.ok(!linhPb.MediaSources[0].DirectStreamUrl.includes(minhAuth.data.AccessToken));
      assert.equal(linhPb.MediaSources[0].DefaultAudioStreamIndex, 1); // Linh kept default English audio

      // 6. Anti-IDOR checks: Linh CANNOT read/modify Bé Na's profile, config, password, or favorites!
      for (const [method, endpoint, body] of [
        ["GET", `/jf/Users/${minhAuth.data.User.Id}`, null],
        ["POST", `/jf/Users/${minhAuth.data.User.Id}/Configuration`, { SubtitleMode: "None" }],
        ["POST", `/jf/Users/${minhAuth.data.User.Id}/Password`, { CurrentPw: SECRET, NewPw: "hacked" }],
        ["POST", `/jf/Users/${minhAuth.data.User.Id}/PlayedItems/${movieId}`, null],
        ["DELETE", `/jf/Users/${minhAuth.data.User.Id}/FavoriteItems/${movieId}`, null],
      ]) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method,
          headers: {
            ...authHdr(linhAuth.data.AccessToken),
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        assert.equal(res.status, 403, `Expected 403 IDOR block on ${method} ${endpoint}, got ${res.status}`);
      }

      // 7. Self-Service Personal Password inside Swiftfin (`POST /Users/:id/Password`)
      const pwWrong = await fetch(`${baseUrl}/jf/Users/${linhAuth.data.User.Id}/Password`, {
        method: "POST",
        headers: { ...authHdr(linhAuth.data.AccessToken), "Content-Type": "application/json" },
        body: JSON.stringify({ CurrentPw: "wrong", NewPw: "linh-private-2026" }),
      });
      assert.equal(pwWrong.status, 401);

      const pwOk = await fetch(`${baseUrl}/jf/Users/${linhAuth.data.User.Id}/Password`, {
        method: "POST",
        headers: { ...authHdr(linhAuth.data.AccessToken), "Content-Type": "application/json" },
        body: JSON.stringify({ CurrentPw: SECRET, NewPw: "linh-private-2026" }),
      });
      assert.equal(pwOk.status, 204);

      // Linh's existing session stays alive (does not abruptly kick user out of Swiftfin)
      const linhMeAfterPw = await fetch(`${baseUrl}/jf/Users/Me`, {
        headers: authHdr(linhAuth.data.AccessToken),
      });
      assert.equal(linhMeAfterPw.status, 200);

      // Shared server password NO LONGER unlocks Linh's profile; personal password DOES!
      assert.equal((await login(baseUrl, "Linh", SECRET)).status, 401);
      assert.equal((await login(baseUrl, "Linh", "linh-private-2026")).status, 200);

      // 8. Toggle `/Users/Public` and `allowAutoProfiles: false` live via Control Hub
      const saveToggle = await (
        await fetch(`${baseUrl}/${SECRET}/api/save-defaults`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            serverSettings: {
              jellyfinShowPublicUsers: true,
              jellyfinAllowAutoProfiles: false,
            },
            probeNetwork: false,
          }),
        })
      ).json();
      assert.equal(saveToggle.ok, true);

      const pubAfter = await (await fetch(`${baseUrl}/jf/Users/Public`)).json();
      assert.deepEqual(
        pubAfter.map((u) => u.Name),
        ["admin", "Bé Na", "Linh"]
      );

      // Brand-new profile is now blocked when auto-profiles is turned off
      assert.equal((await login(baseUrl, "NewGuest", SECRET)).status, 401);

      // Wait briefly for debounced watch-state & user-settings disk flush before restart test
      await new Promise((r) => setTimeout(r, 1150));

      // 9. Restart CineBridge against the same DATA_DIR -> verify full persistence!
      await closeServer(bridge1);
      bridge1 = null;

      const bridge2 = makeBridge();
      const baseUrl2 = await listenOnEphemeralPort(bridge2);
      try {
        // Existing Bé Na token remains valid immediately after restart without re-login!
        const naResume2 = await (
          await fetch(`${baseUrl2}/jf/Users/${minhAuth.data.User.Id}/Items/Resume`, {
            headers: authHdr(minhAuth.data.AccessToken),
          })
        ).json();
        assert.equal(naResume2.Items.length, 1);
        assert.equal(naResume2.Items[0].UserData.PlaybackPositionTicks, 5_000_000_000);

        // Linh's custom scrypt password survived restart!
        assert.equal((await login(baseUrl2, "Linh", SECRET)).status, 401);
        assert.equal((await login(baseUrl2, "Linh", "linh-private-2026")).status, 200);

        // Admin reset of Linh's password via Control Hub revokes Linh's old token & restores shared password
        const resetRes = await (
          await fetch(`${baseUrl2}/${SECRET}/api/profiles`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "reset-password", userId: linhAuth.data.User.Id }),
          })
        ).json();
        assert.equal(resetRes.ok, true);
        const linhRevoked = await fetch(`${baseUrl2}/jf/Users/Me`, {
          headers: authHdr(linhAuth.data.AccessToken),
        });
        assert.equal(linhRevoked.status, 401);
        assert.equal((await login(baseUrl2, "Linh", SECRET)).status, 200);

        // Deleting Linh via Control Hub works; deleting primary admin is blocked (400)
        const delAdmin = await fetch(`${baseUrl2}/${SECRET}/api/profiles`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "delete", userId: adminAuth.data.User.Id }),
        });
        assert.equal(delAdmin.status, 400);

        const delLinh = await (
          await fetch(`${baseUrl2}/${SECRET}/api/profiles`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "delete", userId: linhAuth.data.User.Id }),
          })
        ).json();
        assert.equal(delLinh.ok, true);
        assert.ok(!delLinh.profiles.some((p) => p.username === "Linh"));
      } finally {
        await closeServer(bridge2);
      }
    } finally {
      if (bridge1) await closeServer(bridge1);
      await Promise.all([
        closeServer(mockStremio),
        closeServer(mockTorrent),
        closeServer(mockSub),
        closeServer(mockCinemeta),
      ]);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
