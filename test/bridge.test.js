import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { createBridgeServer } from "../src/server.js";
import { parseSubtitleText, mergeCueTracksToSrt } from "../src/bilingual.js";
import {
  UpstreamAggregator,
  extractReleaseProfile,
  computeReleaseMatchBonus,
} from "../src/upstream.js";
import { SingleFlightCache } from "../src/utils.js";
import { encodeImdbItemId } from "../src/jellyfin/ids.js";

function listenOnEphemeralPort(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

describe("CineBridge end-to-end", () => {
  const SAMPLE_HASH_1 = "61065ea115b7cc3e8db9fb5ab1f6f327f08bd1c9";
  const SAMPLE_HASH_2 = "a584351126afcf50d32be068f3c9a62550d41ecc";
  const SECRET = "super-secret-token-2026";
  const FAKE_VIDEO_BYTES = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz");

  let mockStremioServer;
  let mockTorrentAddon;
  let mockSubtitleAddon;
  let mockCatalogAddon;

  let stremioUrl;
  let torrentAddonUrl;
  let subtitleAddonUrl;
  let catalogAddonUrl;

  let createCallCount = 0;
  let lastCreateBody = null;
  let lastStreamRequest = null;

  before(async () => {
    // 1. Mock stremio/server (EngineFS)
    mockStremioServer = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");

      if (u.pathname === "/stats.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ serverVersion: "mock-4.22", activeTorrents: 1 }));
        return;
      }

      if (u.pathname.endsWith("/create")) {
        createCallCount += 1;
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          lastCreateBody = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          const files = [
            { name: "Show.S01E01.1080p.mkv", path: "Season 1/Show.S01E01.1080p.mkv", length: 500_000_000 },
            { name: "Show.S01E02.1080p.mkv", path: "Season 1/Show.S01E02.1080p.mkv", length: 520_000_000 },
            { name: "Show.S01E03.1080p.mkv", path: "Season 1/Show.S01E03.1080p.mkv", length: 510_000_000 },
          ];
          // Simulate EngineFS returning guessedFileIdx when season/episode provided
          const ep = lastCreateBody?.guessFileIdx?.episode;
          const guessedFileIdx = ep === 2 ? 1 : -1;
          // Small artificial delay so parallel single-flight test exercises concurrency
          setTimeout(() => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                infoHash: SAMPLE_HASH_2,
                files,
                guessedFileIdx,
              })
            );
          }, 40);
        });
        return;
      }

      // Stream route: /:infoHash/:idx/:filename?tr=...
      const parts = u.pathname.split("/").filter(Boolean);
      if (parts.length >= 2 && parts[0].length === 40) {
        lastStreamRequest = {
          method: req.method,
          pathname: u.pathname,
          trackers: u.searchParams.getAll("tr"),
          range: req.headers.range || null,
        };

        const rangeHeader = req.headers.range;
        if (rangeHeader) {
          const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
          if (m) {
            const start = Number.parseInt(m[1], 10);
            const end = m[2] ? Math.min(Number.parseInt(m[2], 10), FAKE_VIDEO_BYTES.length - 1) : FAKE_VIDEO_BYTES.length - 1;
            if (start >= FAKE_VIDEO_BYTES.length) {
              res.writeHead(416, { "Content-Range": `bytes */${FAKE_VIDEO_BYTES.length}` });
              res.end();
              return;
            }
            const slice = FAKE_VIDEO_BYTES.subarray(start, end + 1);
            res.writeHead(206, {
              "Content-Type": "video/x-matroska",
              "Accept-Ranges": "bytes",
              "Content-Range": `bytes ${start}-${end}/${FAKE_VIDEO_BYTES.length}`,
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
          "Content-Length": FAKE_VIDEO_BYTES.length,
        });
        if (req.method === "HEAD") res.end();
        else res.end(FAKE_VIDEO_BYTES);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    // 2. Mock Torrent Addon (simulates Torrentio output)
    mockTorrentAddon = http.createServer((req, res) => {
      if (req.url === "/stream/movie/tt0133093.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            streams: [
              {
                name: "Torrentio\n4K HDR",
                title: "The.Matrix.1999.2160p.mkv\n👤 300 💾 18 GB",
                infoHash: SAMPLE_HASH_1,
                fileIdx: 0,
                behaviorHints: { filename: "The.Matrix.1999.2160p.mkv", notWebReady: true },
                sources: [
                  "tracker:udp://tracker.opentrackr.org:1337/announce",
                  "http://raw-tracker.example/announce", // test normalization adding tracker:
                  `dht:${SAMPLE_HASH_1}`,
                ],
              },
              {
                // Duplicate hash+idx with an extra tracker -> should merge trackers & dedupe
                name: "Duplicate",
                title: "Duplicate",
                infoHash: SAMPLE_HASH_1,
                fileIdx: 0,
                sources: ["tracker:udp://open.stealth.si:80/announce"],
              },
            ],
          })
        );
        return;
      }

      if (req.url === "/stream/series/tt0903747:1:2.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            streams: [
              {
                name: "Torrentio\n1080p Pack",
                title: "Show Season 1 Complete Pack",
                infoHash: SAMPLE_HASH_2,
                // Intentionally missing fileIdx to test lazy /play -> POST /create resolution
                sources: ["tracker:udp://tracker.opentrackr.org:1337/announce"],
              },
            ],
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    // 3. Mock Subtitle Addon
    mockSubtitleAddon = http.createServer((req, res) => {
      if (req.url.startsWith("/subtitles/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            subtitles: [
              { id: "de1", url: "https://subs.example/de.srt", lang: "deu" },
              { id: "junk1", url: "https://subs.example/archive.zip", lang: "vie" },
              { id: "en1", url: `${subtitleAddonUrl}/raw/en1.srt`, lang: "en" },
              { id: "vi1", url: `${subtitleAddonUrl}/raw/file/1960187836`, lang: "Vietnamese" },
              { id: "vi-same-fileid", url: "https://dl.opensubtitles.org/en/download/src-api/vrf-abc/file/1960187836.srt", lang: "vie" },
              { id: "vi2", url: `${subtitleAddonUrl}/raw/vi2.srt`, lang: "vie" },
            ],
          })
        );
        return;
      }
      if (req.url === "/raw/en1.srt") {
        res.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8" });
        // WebVTT format to verify Clean Subtitle Proxy normalizes VTT -> clean UTF-8 SRT
        res.end(
          "WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\n<i>Wake up, Neo.</i>\n\n2\n00:00:05.000 --> 00:00:08.000\nThe Matrix has you.\n"
        );
        return;
      }
      if (req.url === "/raw/file/1960187836") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        // Slightly offset timestamps (200ms) to verify Smart Snap merges cleanly without flicker
        res.end(
          "1\n00:00:01,200 --> 00:00:04,150\n{\\an8}Tỉnh dậy đi, Neo.\n\n2\n00:00:05,100 --> 00:00:08,100\nMa Trận đang nắm giữ anh.\n"
        );
        return;
      }
      if (req.url === "/raw/vi2.srt") {
        // Simulate mislabeled Aegisub ASS script served as SRT — proxy must detect & auto-fallback to valid VI track!
        res.writeHead(200, { "Content-Type": "application/x-subrip; charset=utf-8" });
        res.end("[Script Info]\n; Script generated by Aegisub 3.0.2\nTitle: Broken ASS\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // 4. Mock Catalog Addon (Cinemeta-like)
    mockCatalogAddon = http.createServer((req, res) => {
      if (req.url === "/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            catalogs: [{ type: "movie", id: "top", name: "Popular" }],
          })
        );
        return;
      }
      if (req.url === "/catalog/movie/top.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ metas: [{ id: "tt0133093", type: "movie", name: "The Matrix" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    stremioUrl = await listenOnEphemeralPort(mockStremioServer);
    torrentAddonUrl = await listenOnEphemeralPort(mockTorrentAddon);
    subtitleAddonUrl = await listenOnEphemeralPort(mockSubtitleAddon);
    catalogAddonUrl = await listenOnEphemeralPort(mockCatalogAddon);
  });

  after(async () => {
    await Promise.all([
      closeServer(mockStremioServer),
      closeServer(mockTorrentAddon),
      closeServer(mockSubtitleAddon),
      closeServer(mockCatalogAddon),
    ]);
  });

  it("enforces secret token protection, CORS headers, and valid manifest", async () => {
    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_MODE: "proxy",
      STREMIO_INTERNAL_URL: stremioUrl,
      TORRENT_ADDONS: `${torrentAddonUrl}/manifest.json`,
      SUBTITLE_ADDONS: subtitleAddonUrl,
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const bridgeUrl = await listenOnEphemeralPort(bridge);

    try {
      // Wrong token -> 404 (no info leak)
      const wrongRes = await fetch(`${bridgeUrl}/wrong-token/manifest.json`);
      assert.equal(wrongRes.status, 404);

      // OPTIONS preflight
      const optRes = await fetch(`${bridgeUrl}/${SECRET}/manifest.json`, { method: "OPTIONS" });
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get("access-control-allow-origin"), "*");

      // Valid manifest
      const res = await fetch(`${bridgeUrl}/${SECRET}/manifest.json`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("access-control-allow-origin"), "*");
      const manifest = await res.json();
      assert.deepEqual(manifest.resources, ["stream", "subtitles"]);
      assert.equal(manifest.behaviorHints.p2p, false);

      // Health endpoint works without exposing secret
      const healthRes = await fetch(`${bridgeUrl}/health`);
      const health = await healthRes.json();
      assert.equal(health.status, "ok");
      assert.equal(health.brand, "CineBridge");
      assert.equal(health.backend, "stremio");
      assert.equal(health.backendReachable, true);
      assert.equal(health.stremioServerReachable, true);

      // Manifest includes SVG brand logo and /logo.svg serves valid SVG
      assert.ok(manifest.logo && manifest.logo.endsWith("/logo.svg"));
      const logoRes = await fetch(manifest.logo);
      assert.equal(logoRes.status, 200);
      assert.ok(logoRes.headers.get("content-type").includes("image/svg+xml"));
    } finally {
      await closeServer(bridge);
    }
  });

  it("merges torrents, embeds prioritized vie/eng subtitles, and proxies HTTP HEAD & Range 206", async () => {
    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_MODE: "proxy",
      STREMIO_INTERNAL_URL: stremioUrl,
      TORRENT_ADDONS: torrentAddonUrl,
      SUBTITLE_ADDONS: subtitleAddonUrl,
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      PREFERRED_SUB_LANGS: "vie,eng",
      ONLY_PREFERRED_SUB_LANGS: "true",
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const bridgeUrl = await listenOnEphemeralPort(bridge);

    try {
      const res = await fetch(`${bridgeUrl}/${SECRET}/stream/movie/tt0133093.json`);
      assert.equal(res.status, 200);
      const data = await res.json();

      // Deduplicated 2 identical hash:idx streams into 1
      assert.equal(data.streams.length, 1);
      const stream = data.streams[0];
      assert.equal(stream.infoHash, undefined);
      // Default `[CB]` stream prefix
      assert.equal(stream.name, "[CB] 4K\nHDR");
      assert.ok(stream.title.includes("💾 18 GB"));
      assert.ok(stream.title.includes("👤 300"));
      assert.ok(stream.title.includes("VI Sub"));
      assert.ok(!/[\u{1F1E6}-\u{1F1FF}]/u.test(stream.title), "Stream title should not contain flag emojis");
      assert.equal(stream.behaviorHints.notWebReady, undefined);
      assert.equal(stream.behaviorHints.filename, "The.Matrix.1999.2160p.mkv");

      // In proxy mode, client-facing URL stays clean & short (no `?tr=tracker:...` clutter)
      const parsedPlayUrl = new URL(stream.url);
      assert.equal(parsedPlayUrl.searchParams.getAll("tr").length, 0);
      assert.ok(!/[()[\]]/.test(stream.url));

      // Default `hybrid` mode + `en-vi` bilingual:
      // #1 of each language stays pure ISO (`vie`, `eng`) so App auto-select works;
      // #2+ and bilingual tracks use clean text labels (no flag emojis).
      assert.equal(stream.subtitles.length, 4);
      assert.deepEqual(
        stream.subtitles.map((s) => s.lang),
        ["vie", "VI #2 (Web)", "eng", "EN+VI #1 (Web)"]
      );
      for (const s of stream.subtitles) {
        assert.ok(!/[\u{1F1E6}-\u{1F1FF}]/u.test(s.lang), `Unexpected flag emoji in subtitle lang: ${s.lang}`);
      }

      // Test HEAD request on proxied stream URL (critical for iOS players)
      const headRes = await fetch(stream.url, { method: "HEAD" });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get("accept-ranges"), "bytes");
      assert.equal(headRes.headers.get("x-accel-buffering"), "no");
      assert.equal(headRes.headers.get("content-length"), String(FAKE_VIDEO_BYTES.length));
      assert.equal((await headRes.text()).length, 0);

      // Verify server-side trackerCache forwarded ALL merged trackers + dht to stremio-server
      assert.ok(lastStreamRequest.trackers.includes("tracker:udp://tracker.opentrackr.org:1337/announce"));
      assert.ok(lastStreamRequest.trackers.includes("tracker:udp://open.stealth.si:80/announce"));
      assert.ok(lastStreamRequest.trackers.includes("tracker:http://raw-tracker.example/announce"));
      assert.ok(lastStreamRequest.trackers.includes(`dht:${SAMPLE_HASH_1}`));

      // Test HTTP Range 206 Partial Content
      const rangeRes = await fetch(stream.url, { headers: { Range: "bytes=10-19" } });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get("x-accel-buffering"), "no");
      assert.equal(
        rangeRes.headers.get("content-range"),
        `bytes 10-19/${FAKE_VIDEO_BYTES.length}`
      );
      assert.equal(await rangeRes.text(), "ABCDEFGHIJ");
      assert.equal(lastStreamRequest.range, "bytes=10-19");

      // Test HTTP Range 416 Unsatisfiable
      const oobRes = await fetch(stream.url, { headers: { Range: "bytes=999999-" } });
      assert.equal(oobRes.status, 416);
      assert.equal(oobRes.headers.get("content-range"), `bytes */${FAKE_VIDEO_BYTES.length}`);

      // Test standalone /subtitles endpoint with :extra segment (hybrid default)
      const subRes = await fetch(
        `${bridgeUrl}/${SECRET}/subtitles/movie/tt0133093/filename=The.Matrix.mkv&videoSize=12345.json`
      );
      assert.equal(subRes.status, 200);
      const subData = await subRes.json();
      assert.equal(subData.subtitles.length, 4);
      assert.deepEqual(
        subData.subtitles.map((s) => s.lang),
        ["vie", "VI #2 (Web)", "eng", "EN+VI #1 (Web)"]
      );

      // Test clean single subtitle proxy:
      // 1) WebVTT EN track normalized to clean SRT UTF-8
      const enSub = subData.subtitles.find((s) => s.lang === "eng");
      assert.ok(enSub.url.includes("/sub/") && enSub.url.endsWith(".srt"));
      const enSrtRes = await fetch(enSub.url);
      assert.equal(enSrtRes.status, 200);
      assert.ok(enSrtRes.headers.get("content-type").includes("application/x-subrip"));
      const enSrtText = await enSrtRes.text();
      assert.ok(!enSrtText.includes("WEBVTT") && enSrtText.includes("00:00:01,000 --> 00:00:04,000"));
      assert.ok(enSrtText.includes("Wake up, Neo.") && !enSrtText.includes("<i>"));

      // 2) Mislabeled Aegisub ASS track (`VI #2 (Web)`) automatically falls back to valid VI SRT
      const vi2Sub = subData.subtitles.find((s) => s.lang === "VI #2 (Web)");
      assert.ok(vi2Sub.url.includes("/sub/"));
      const vi2SrtRes = await fetch(vi2Sub.url);
      assert.equal(vi2SrtRes.status, 200);
      const vi2SrtText = await vi2SrtRes.text();
      assert.ok(!vi2SrtText.includes("[Script Info]"));
      assert.ok(vi2SrtText.includes("Tỉnh dậy đi, Neo."));

      // Test fetching the on-demand EN+VI merged SRT file (English top, Vietnamese bottom, Smart Snapped)
      const biSub = subData.subtitles.find((s) => s.lang.startsWith("EN+VI"));
      assert.ok(biSub && biSub.url.endsWith(".srt"));
      const srtRes = await fetch(biSub.url);
      assert.equal(srtRes.status, 200);
      assert.ok(srtRes.headers.get("content-type").includes("application/x-subrip"));
      const srtText = await srtRes.text();
      assert.ok(srtText.includes("Wake up, Neo.\nTỉnh dậy đi, Neo."));
      assert.ok(srtText.includes("The Matrix has you.\nMa Trận đang nắm giữ anh."));
      assert.ok(!srtText.includes("<i>") && !srtText.includes("{\\an8}"));

      // Test reverse bilingual order (VI top, EN bottom) + biAuto=en (claims ISO `eng` for auto-select!)
      const viEnRes = await fetch(
        `${bridgeUrl}/${SECRET}/cfg:bi=vi-en;biAuto=en/subtitles/movie/tt0133093.json`
      );
      const viEnData = await viEnRes.json();
      assert.equal(viEnData.subtitles[0].lang, "eng");
      assert.ok(viEnData.subtitles[0].url.includes("/bilingual/"));
      // Monolingual EN #1 must yield ISO `eng` to bilingual so app auto-selects bilingual
      assert.ok(viEnData.subtitles.some((s) => s.lang === "EN #1 (Web)"));

      const viEnSrt = await (await fetch(viEnData.subtitles[0].url)).text();
      assert.ok(viEnSrt.includes("Tỉnh dậy đi, Neo.\nWake up, Neo."));

      // Test ISO subtitle mode with bilingual off
      const isoSubRes = await fetch(
        `${bridgeUrl}/${SECRET}/cfg:subMode=iso;bi=off/subtitles/movie/tt0133093.json`
      );
      assert.equal(isoSubRes.status, 200);
      const isoSubData = await isoSubRes.json();
      assert.deepEqual(
        isoSubData.subtitles.map((s) => s.lang),
        ["vie", "vie", "eng"]
      );
    } finally {
      await closeServer(bridge);
    }
  });

  it("lazily resolves missing fileIdx for season packs via POST /create with single-flight dedupe & direct 307 redirect", async () => {
    createCallCount = 0;
    lastCreateBody = null;

    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_MODE: "direct",
      STREMIO_INTERNAL_URL: stremioUrl,
      STREMIO_PUBLIC_URL: "https://stremio.nas.example",
      TORRENT_ADDONS: torrentAddonUrl,
      SUBTITLE_ADDONS: subtitleAddonUrl,
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const bridgeUrl = await listenOnEphemeralPort(bridge);

    try {
      // Step 1: listing streams MUST NOT call /create (prevents NAS overload & iOS timeout)
      const listRes = await fetch(`${bridgeUrl}/${SECRET}/stream/series/tt0903747:1:2.json`);
      assert.equal(listRes.status, 200);
      assert.equal(createCallCount, 0);

      const listData = await listRes.json();
      assert.equal(listData.streams.length, 1);
      const lazyPlayUrl = listData.streams[0].url;
      assert.ok(lazyPlayUrl.includes(`/${SECRET}/play/series/tt0903747:1:2/${SAMPLE_HASH_2}/auto/`));

      // Step 2: Simulate iOS player firing 3 parallel requests (HEAD + 2 Range GETs) at once
      const [r1, r2, r3] = await Promise.all([
        fetch(lazyPlayUrl, { method: "HEAD", redirect: "manual" }),
        fetch(lazyPlayUrl, { headers: { Range: "bytes=0-1" }, redirect: "manual" }),
        fetch(lazyPlayUrl, { headers: { Range: "bytes=0-100" }, redirect: "manual" }),
      ]);

      // Single-flight deduplication ensures POST /create was called EXACTLY ONCE
      assert.equal(createCallCount, 1);
      assert.deepEqual(lastCreateBody.guessFileIdx, { season: 1, episode: 2 });
      assert.ok(lastCreateBody.peerSearch.sources.includes(`dht:${SAMPLE_HASH_2}`));

      for (const r of [r1, r2, r3]) {
        assert.equal(r.status, 307);
        const loc = r.headers.get("location");
        assert.ok(
          loc.startsWith(`https://stremio.nas.example/${SAMPLE_HASH_2}/1/Show.S01E02.1080p.mkv`),
          `Unexpected redirect location: ${loc}`
        );
        const locUrl = new URL(loc);
        assert.ok(locUrl.searchParams.getAll("tr").includes(`dht:${SAMPLE_HASH_2}`));
      }
    } finally {
      await closeServer(bridge);
    }
  });

  it("falls back to smart SxxExx matcher when EngineFS returns guessedFileIdx=-1 and injects default trackers when omitted", async () => {
    createCallCount = 0;

    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_MODE: "proxy",
      STREMIO_INTERNAL_URL: stremioUrl,
      TORRENT_ADDONS: torrentAddonUrl,
      SUBTITLE_ADDONS: subtitleAddonUrl,
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const bridgeUrl = await listenOnEphemeralPort(bridge);

    try {
      // Request episode 3 (mock returns guessedFileIdx=-1, so matchBestFileIdx must pick index 2: Show.S01E03.1080p.mkv)
      const res = await fetch(
        `${bridgeUrl}/${SECRET}/play/series/tt0903747:1:3/${SAMPLE_HASH_2}/auto/stream.mkv`,
        { method: "HEAD" }
      );
      assert.equal(res.status, 200);
      assert.equal(createCallCount, 1);
      assert.ok(lastStreamRequest.pathname.startsWith(`/${SAMPLE_HASH_2}/2/Show.S01E03.1080p.mkv`));
      // When no ?tr= was passed, default public trackers + dht:<hash> must be injected
      assert.ok(lastStreamRequest.trackers.some((t) => t.startsWith("tracker:udp://")));
      assert.ok(lastStreamRequest.trackers.includes(`dht:${SAMPLE_HASH_2}`));
    } finally {
      await closeServer(bridge);
    }
  });

  it("serves protected Configure UI and supports per-URL filtering, sorting, defensive config & fallback", async () => {
    const multiTorrentMock = http.createServer((req, res) => {
      if (req.url === "/stream/movie/tt9999999.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            streams: [
              {
                name: "Src 4K AV1",
                title: "Movie 2160p BluRay AV1\n👤 50 💾 12.0 GB ⚙️ 1337x",
                infoHash: "1111111111111111111111111111111111111111",
                fileIdx: 0,
              },
              {
                name: "Src 4K Heavy",
                title: "Movie 2160p Remux HEVC Atmos\n👤 40 💾 55.0 GB ⚙️ RARBG",
                infoHash: "2222222222222222222222222222222222222222",
                fileIdx: 0,
              },
              {
                name: "Src 1080p Fast",
                title: "Movie 1080p WEB-DL x265\n👤 420 💾 4.2 GB ⚙️ YTS",
                infoHash: "3333333333333333333333333333333333333333",
                fileIdx: 0,
              },
              {
                name: "Src 720p Tiny",
                title: "Movie 720p WEB-DL x264\n👤 120 💾 1.4 GB ⚙️ YTS",
                infoHash: "4444444444444444444444444444444444444444",
                fileIdx: 0,
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const multiUrl = await listenOnEphemeralPort(multiTorrentMock);
    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_MODE: "proxy",
      STREMIO_INTERNAL_URL: stremioUrl,
      TORRENT_ADDONS: multiUrl,
      SUBTITLE_ADDONS: subtitleAddonUrl,
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const bridgeUrl = await listenOnEphemeralPort(bridge);

    try {
      // Configure UI requires valid secret token
      assert.equal((await fetch(`${bridgeUrl}/bad-token/configure`)).status, 404);
      const uiRes = await fetch(`${bridgeUrl}/${SECRET}/configure`);
      assert.equal(uiRes.status, 200);
      const html = await uiRes.text();
      assert.ok(html.includes("manifestUrlBox"));

      // Custom config: 4k+1080p only, maxGb=20, noAv1=1, sort=speed, plus unknown garbage key
      const cfgSeg = "cfg:res=4k,1080p;maxGb=20;noAv1=1;sort=speed;unknownKey=abc";
      const mRes = await fetch(`${bridgeUrl}/${SECRET}/${cfgSeg}/manifest.json`);
      const manifest = await mRes.json();
      assert.equal(manifest.behaviorHints.configurable, true);
      assert.ok(manifest.name.includes("4K/1080P"));
      assert.ok(manifest.name.includes("≤20GB"));

      const sRes = await fetch(`${bridgeUrl}/${SECRET}/${cfgSeg}/stream/movie/tt9999999.json`);
      const sData = await sRes.json();
      // Only 1080p Fast survives (4K AV1 excluded by noAv1, 4K Heavy excluded by maxGb=20, 720p excluded by res)
      assert.equal(sData.streams.length, 1);
      assert.ok(sData.streams[0].title.includes("👤 420"));

      // Fallback safety: asking for only `cam` with fb=1 must NOT return empty when valid streams exist
      const fbRes = await fetch(
        `${bridgeUrl}/${SECRET}/cfg:res=cam;fb=1;sort=speed/stream/movie/tt9999999.json`
      );
      const fbData = await fbRes.json();
      assert.equal(fbData.streams.length, 4);
      assert.ok(fbData.streams[0].title.includes("👤 420"));
    } finally {
      await closeServer(bridge);
      await closeServer(multiTorrentMock);
    }
  });

  it("enforces soft-deadline and circuit breaker so hanging/failing providers never stall responses", async () => {
    let brokenHits = 0;
    const hangingServer = http.createServer((req, res) => {
      // Intentionally stalls 5 seconds
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ streams: [] }));
        }
      }, 5000);
      req.on("close", () => clearTimeout(t));
    });
    const brokenServer = http.createServer((req, res) => {
      brokenHits += 1;
      res.writeHead(500);
      res.end("boom");
    });

    const hangUrl = await listenOnEphemeralPort(hangingServer);
    const brokenUrl = await listenOnEphemeralPort(brokenServer);

    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_MODE: "proxy",
      STREMIO_INTERNAL_URL: stremioUrl,
      TORRENT_ADDONS: `${torrentAddonUrl},${hangUrl},${brokenUrl}`,
      SUBTITLE_ADDONS: subtitleAddonUrl,
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      STREAM_GRACE_MS: "200",
      UPSTREAM_TIMEOUT_MS: "2000",
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const bridgeUrl = await listenOnEphemeralPort(bridge);

    try {
      const t0 = Date.now();
      const res1 = await fetch(`${bridgeUrl}/${SECRET}/stream/movie/tt0133093.json`);
      const elapsed = Date.now() - t0;
      assert.equal(res1.status, 200);
      const data1 = await res1.json();
      assert.equal(data1.streams.length, 1);
      // Soft-deadline must resolve rapidly (~200ms), nowhere near the 5000ms hanging provider
      assert.ok(elapsed < 1200, `Expected fast soft-deadline return, took ${elapsed}ms`);

      // Trigger 2 more calls so brokenServer reaches failureThreshold=3 and opens circuit breaker
      await fetch(`${bridgeUrl}/${SECRET}/stream/movie/tt0133093.json`);
      await fetch(`${bridgeUrl}/${SECRET}/stream/movie/tt0133093.json`);
      const hitsBeforeCooldown = brokenHits;
      assert.equal(hitsBeforeCooldown, 3);

      // 4th call must skip brokenServer completely due to open circuit breaker
      await fetch(`${bridgeUrl}/${SECRET}/stream/movie/tt0133093.json`);
      assert.equal(brokenHits, hitsBeforeCooldown);
    } finally {
      await closeServer(bridge);
      await closeServer(hangingServer);
      await closeServer(brokenServer);
    }
  });

  it("optionally proxies catalog and meta when ENABLE_CATALOG_PROXY=true", async () => {
    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_MODE: "proxy",
      STREMIO_INTERNAL_URL: stremioUrl,
      TORRENT_ADDONS: torrentAddonUrl,
      SUBTITLE_ADDONS: subtitleAddonUrl,
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      ENABLE_CATALOG_PROXY: "true",
      CATALOG_PROXY_URL: catalogAddonUrl,
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const bridgeUrl = await listenOnEphemeralPort(bridge);

    try {
      const mRes = await fetch(`${bridgeUrl}/${SECRET}/manifest.json`);
      const manifest = await mRes.json();
      assert.deepEqual(manifest.resources, ["catalog", "meta", "stream", "subtitles"]);
      assert.equal(manifest.catalogs.length, 1);

      const cRes = await fetch(`${bridgeUrl}/${SECRET}/catalog/movie/top.json`);
      assert.equal(cRes.status, 200);
      const cat = await cRes.json();
      assert.equal(cat.metas[0].name, "The Matrix");
    } finally {
      await closeServer(bridge);
    }
  });

  it("handles whitespace-only SRT blank lines and filters Forced/Bad/CAM OpenSubtitles releases properly", async () => {
    // 1. Whitespace-only separator line (`\n   \n`) must split cues cleanly
    const messySrt =
      "1\n00:00:01,000 --> 00:00:03,000\n- Hello\n- World\n   \n2\n00:00:04,000 --> 00:00:06,000\nSecond cue\n";
    const singleCues = parseSubtitleText(messySrt, { preserveLineBreaks: true });
    assert.equal(singleCues.length, 2);
    assert.equal(singleCues[0].text, "- Hello\n- World");
    assert.equal(singleCues[1].text, "Second cue");

    // Bilingual merger flattens inner newlines per language so Top=L1, Bottom=L2 cleanly
    const biCues = mergeCueTracksToSrt(singleCues, [
      { start: 1050, end: 3000, text: "Xin chào\nThế giới" },
    ]);
    assert.ok(biCues.includes("- Hello - World\nXin chào Thế giới"));

    // 2. OpenSubtitles Direct ranking: exclude SubBad=1 & SubForeignPartsOnly=1, rank downloads > UTF-8 encoding
    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_MODE: "proxy",
      STREMIO_INTERNAL_URL: stremioUrl,
      ENABLE_OPENSUBTITLES_DIRECT: "true",
      LOG_LEVEL: "silent",
    });
    const agg = new UpstreamAggregator(config, { warn() {} });
    agg.fetchJson = async () => [
      {
        IDSubtitleFile: "1001",
        SubFormat: "srt",
        SubLanguageID: "eng",
        SubEncoding: "UTF-8",
        SubDownloadsCnt: "900000",
        SubBad: "1",
        SubForeignPartsOnly: "0",
        SubHearingImpaired: "0",
        SubFileName: "Movie.1080p.BluRay.srt",
      },
      {
        IDSubtitleFile: "1002",
        SubFormat: "srt",
        SubLanguageID: "eng",
        SubEncoding: "UTF-8",
        SubDownloadsCnt: "500000",
        SubBad: "0",
        SubForeignPartsOnly: "1", // Forced only -> must be excluded!
        SubHearingImpaired: "0",
        SubFileName: "Movie.Forced.srt",
      },
      {
        IDSubtitleFile: "1003",
        SubFormat: "srt",
        SubLanguageID: "eng",
        SubEncoding: "UTF-8",
        SubDownloadsCnt: "1200",
        SubBad: "0",
        SubForeignPartsOnly: "0",
        SubHearingImpaired: "0",
        SubFileName: "Movie.2010.CAM.srt", // CAM -> penalized
      },
      {
        IDSubtitleFile: "1004",
        SubFormat: "srt",
        SubLanguageID: "eng",
        SubEncoding: "UTF-8",
        SubDownloadsCnt: "300", // Sparse UTF-8 upload
        SubBad: "0",
        SubForeignPartsOnly: "0",
        SubHearingImpaired: "0",
        SubFileName: "Movie.Sparse.srt",
      },
      {
        IDSubtitleFile: "1005",
        SubFormat: "srt",
        SubLanguageID: "eng",
        SubEncoding: "ASCII", // subs5.strem.io converts to UTF-8, so 406k downloads MUST rank #1!
        SubDownloadsCnt: "406000",
        SubBad: "0",
        SubForeignPartsOnly: "0",
        SubHearingImpaired: "0",
        SubFileName: "Movie.1080p.BluRay.CtrlHD.srt",
      },
    ];

    const results = await agg.fetchOpenSubtitlesDirect("movie", "tt1375666", ["eng"], 5, null);
    assert.deepEqual(
      results.map((r) => r.id),
      ["1005", "1004", "1003"]
    );
    assert.ok(results[0]._score > results[1]._score);
  });

  it("supports true LRU eviction and Stale-While-Revalidate background refresh in SingleFlightCache", async () => {
    // 1. LRU eviction: accessing key A refreshes it so cold key B gets evicted instead of A
    const lru = new SingleFlightCache(10_000, 2);
    lru.set("A", 1);
    lru.set("B", 2);
    assert.equal(lru.get("A"), 1); // Touch A -> B is now oldest
    lru.set("C", 3);
    assert.equal(lru.get("A"), 1);
    assert.equal(lru.get("B"), undefined);
    assert.equal(lru.get("C"), 3);

    // 2. SWR: after fresh TTL expires (within staleTtlMs), returns stale value immediately (~0ms)
    //    and refreshes quietly in the background
    const swr = new SingleFlightCache(40, 10);
    let version = 0;
    const loader = async () => {
      await new Promise((r) => setTimeout(r, 25));
      version += 1;
      return `v${version}`;
    };

    const first = await swr.getOrLoad("home", loader, { staleTtlMs: 500 });
    assert.equal(first, "v1");

    await new Promise((r) => setTimeout(r, 55)); // Past 40ms fresh TTL, still inside 500ms stale window
    const t0 = Date.now();
    const staleHit = await swr.getOrLoad("home", loader, { staleTtlMs: 500 });
    const elapsed = Date.now() - t0;
    assert.equal(staleHit, "v1");
    assert.ok(elapsed < 15, `Expected instant SWR stale hit, took ${elapsed}ms`);

    // Wait for background refresh to complete -> next call receives fresh v2
    await new Promise((r) => setTimeout(r, 50));
    const refreshed = await swr.getOrLoad("home", loader, { staleTtlMs: 500 });
    assert.equal(refreshed, "v2");
  });

  it("supports bilingual subtitle styling, release-matched subtitle ranking, and live-saved persisted defaults", async () => {
    // 1. Bilingual styles (`italic`, `gold`, `gold-italic`)
    const top = [{ start: 1000, end: 3000, text: "Hello there." }];
    const bot = [{ start: 1050, end: 3050, text: "Xin chào." }];
    assert.ok(mergeCueTracksToSrt(top, bot, { style: "italic" }).includes("Hello there.\n<i>Xin chào.</i>"));
    assert.ok(
      mergeCueTracksToSrt(top, bot, { style: "gold" }).includes(
        'Hello there.\n<font color="#FFE082">Xin chào.</font>'
      )
    );
    assert.ok(
      mergeCueTracksToSrt(top, bot, { style: "gold-italic" }).includes(
        'Hello there.\n<font color="#FFE082"><i>Xin chào.</i></font>'
      )
    );

    // 2. Release profile matching bonus (`WEB-DL FLUX` beats `BluRay` when video is `WEB-DL FLUX`)
    const videoProf = extractReleaseProfile("Movie.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX.mkv");
    const fluxSub = extractReleaseProfile("Movie.2024.1080p.WEB-DL.FLUX.srt");
    const bluraySub = extractReleaseProfile("Movie.2024.1080p.BluRay.CtrlHD.srt");
    assert.equal(computeReleaseMatchBonus(fluxSub, videoProf), 270); // 90 (webdl) + 180 (flux)
    assert.equal(computeReleaseMatchBonus(bluraySub, videoProf), 0);

    // 3. Live-save defaults (`POST /:token/api/save-defaults`) persists to disk and reloads across server restart
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cinebridge-prefs-"));
    try {
      const config1 = loadConfig({
        SECRET_TOKEN: SECRET,
        STREAM_MODE: "proxy",
        STREMIO_INTERNAL_URL: stremioUrl,
        TORRENT_ADDONS: torrentAddonUrl,
        SUBTITLE_ADDONS: subtitleAddonUrl,
        ENABLE_OPENSUBTITLES_DIRECT: "false",
        ENABLE_SKIP_INTRO: "false",
        JELLYFIN_DATA_DIR: tmpDir,
        LOG_LEVEL: "silent",
      });
      const bridge1 = createBridgeServer(config1);
      const url1 = await listenOnEphemeralPort(bridge1);

      try {
        // Unauthorized token rejected
        const badSave = await fetch(`${url1}/wrong/api/save-defaults`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cfgSegment: "cfg:bi=vi-en;biStyle=gold" }),
        });
        assert.equal(badSave.status, 404);

        // Authorized save updates runtime immediately & writes bridge-prefs.json
        const saveRes = await fetch(`${url1}/${SECRET}/api/save-defaults`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cfgSegment: "cfg:bi=vi-en;biStyle=gold;sort=speed" }),
        });
        assert.equal(saveRes.status, 200);
        const saveJson = await saveRes.json();
        assert.equal(saveJson.ok, true);
        assert.equal(saveJson.persistedToDisk, true);
        assert.equal(saveJson.diskError, null);

        // Base `/subtitles` immediately uses newly saved `vi-en` + `gold` without cfg: in URL!
        const subData = await (
          await fetch(`${url1}/${SECRET}/subtitles/movie/tt0133093.json`)
        ).json();
        const bi = subData.subtitles.find((s) => s.lang.startsWith("VI+EN"));
        assert.ok(bi, "Live-saved default bi=vi-en must apply immediately");
        const biText = await (await fetch(bi.url)).text();
        assert.ok(biText.includes('Tỉnh dậy đi, Neo.\n<font color="#FFE082">Wake up, Neo.</font>'));
      } finally {
        await closeServer(bridge1);
      }

      // Fresh server instance pointing at same JELLYFIN_DATA_DIR restores persisted defaults!
      const config2 = loadConfig({
        SECRET_TOKEN: SECRET,
        STREAM_MODE: "proxy",
        STREMIO_INTERNAL_URL: stremioUrl,
        TORRENT_ADDONS: torrentAddonUrl,
        SUBTITLE_ADDONS: subtitleAddonUrl,
        ENABLE_OPENSUBTITLES_DIRECT: "false",
        ENABLE_SKIP_INTRO: "false",
        JELLYFIN_DATA_DIR: tmpDir,
        LOG_LEVEL: "silent",
      });
      const bridge2 = createBridgeServer(config2);
      try {
        assert.equal(config2.bilingualMode, "vi-en");
        assert.equal(config2.bilingualStyle, "gold");
        assert.equal(config2.defaultSortBy, "speed");
      } finally {
        await closeServer(bridge2);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports TorrServer MatriX backend (1-based index, /echo health, stat pack resolution, Basic Auth) & global bilingual pairs (EN+ES)", async () => {
    let lastTorrAuth = "";
    let lastTorrIndex = "";
    const mockTorrServer = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      lastTorrAuth = req.headers.authorization || "";
      if (u.pathname === "/echo") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("MatriX.135");
        return;
      }
      if (u.pathname.startsWith("/stream/") && u.searchParams.has("stat")) {
        const link = u.searchParams.get("link") || "";
        res.writeHead(200, { "Content-Type": "application/json" });
        if (link.includes(SAMPLE_HASH_1)) {
          // TorrServer sorts `file_stats` alphabetically: Cover.jpg=1, README.txt=2, Movie.mkv=3
          // even though Torrentio reported raw `.torrent` `fileIdx: 0`!
          res.end(
            JSON.stringify({
              file_stats: [
                { id: 1, path: "Matrix/Cover.jpg", length: 50_000 },
                { id: 2, path: "Matrix/README.txt", length: 1_000 },
                { id: 3, path: "Matrix/The.Matrix.1999.2160p.REMUX.mkv", length: 2_500_000_000 },
              ],
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            file_stats: [
              { id: 1, path: "Show/Show.S01E01.mkv", length: 500_000_000 },
              { id: 2, path: "Show/Show.S01E02.mkv", length: 520_000_000 },
            ],
          })
        );
        return;
      }
      if (u.pathname.startsWith("/stream/") && u.searchParams.has("play")) {
        lastTorrIndex = u.searchParams.get("index") || "";
        const slice = FAKE_VIDEO_BYTES.subarray(0, 10);
        res.writeHead(206, {
          "Content-Type": "video/x-matroska",
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes 0-9/${FAKE_VIDEO_BYTES.length}`,
          "Content-Length": slice.length,
        });
        res.end(slice);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const mockEsSub = http.createServer((req, res) => {
      if (req.url.startsWith("/subtitles/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            subtitles: [
              { id: "es1", url: `${esSubUrl}/es.srt`, lang: "spa" },
              { id: "en1", url: `${esSubUrl}/en.srt`, lang: "eng" },
            ],
          })
        );
        return;
      }
      if (req.url === "/en.srt") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("1\n00:00:01,000 --> 00:00:03,000\nGood morning.\n");
        return;
      }
      if (req.url === "/es.srt") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("1\n00:00:01,100 --> 00:00:03,000\nBuenos días.\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const torrUrl = await listenOnEphemeralPort(mockTorrServer);
    const esSubUrl = await listenOnEphemeralPort(mockEsSub);

    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_BACKEND: "torrserver",
      STREAM_MODE: "proxy",
      TORRSERVER_URL: torrUrl,
      TORRSERVER_USERNAME: "tsuser",
      TORRSERVER_PASSWORD: "tspass",
      TORRENT_ADDONS: torrentAddonUrl,
      SUBTITLE_ADDONS: esSubUrl,
      PREFERRED_SUB_LANGS: "spa,eng",
      BILINGUAL_MODE: "l2-l1",
      ENABLE_JELLYFIN_API: "true",
      JELLYFIN_CATALOG_URL: catalogAddonUrl,
      JELLYFIN_FALLBACK_CATALOG_URL: catalogAddonUrl,
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      ENABLE_SKIP_INTRO: "false",
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const bridgeUrl = await listenOnEphemeralPort(bridge);

    try {
      const health = await (await fetch(`${bridgeUrl}/health`)).json();
      assert.equal(health.backend, "torrserver");
      assert.equal(health.backendReachable, true);

      // 1. Season pack missing fileIdx -> resolved via TorrServer `/stream/stat` -> 1-based index=2!
      const sData = await (
        await fetch(`${bridgeUrl}/${SECRET}/stream/series/tt0903747:1:2.json`)
      ).json();
      const rangeRes = await fetch(sData.streams[0].url, { headers: { Range: "bytes=0-9" } });
      assert.equal(rangeRes.status, 206);
      assert.equal(await rangeRes.text(), "0123456789");
      assert.equal(lastTorrIndex, "2"); // Episode 2 -> TorrServer 1-based index=2!
      assert.ok(lastTorrAuth.startsWith("Basic "));

      // 1b. Movie where Torrentio gave raw `fileIdx: 0` while TorrServer alphabetically put
      // Cover.jpg at id=1, README.txt at id=2, Movie.mkv at id=3 -> MUST resolve to index=3!
      const mData = await (
        await fetch(`${bridgeUrl}/${SECRET}/stream/movie/tt0133093.json`)
      ).json();
      assert.ok(mData.streams[0].url.includes("/auto/"));
      const movieRangeRes = await fetch(mData.streams[0].url, { headers: { Range: "bytes=0-9" } });
      assert.equal(movieRangeRes.status, 206);
      assert.equal(lastTorrIndex, "3"); // Must NOT stream Cover.jpg (index=1)!

      // 1c. Same check via Swiftfin Jellyfin `/jf` PlaybackInfo -> /Videos/:id/stream!
      const authRes = await (
        await fetch(`${bridgeUrl}/jf/Users/AuthenticateByName`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ Username: "admin", Pw: SECRET }),
        })
      ).json();
      const jfHeaders = { "X-Emby-Token": authRes.AccessToken };
      const jfMovieId = encodeImdbItemId("movie", "tt0133093");
      const pbInfo = await (
        await fetch(`${bridgeUrl}/jf/Items/${jfMovieId}/PlaybackInfo`, {
          method: "POST",
          headers: { ...jfHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({}),
        })
      ).json();
      const msId = pbInfo.MediaSources[0].Id;
      lastTorrIndex = "";
      const jfStreamRes = await fetch(
        `${bridgeUrl}/jf/Videos/${jfMovieId}/stream?static=true&MediaSourceId=${msId}`,
        { headers: { ...jfHeaders, Range: "bytes=0-9" } }
      );
      assert.equal(jfStreamRes.status, 206);
      assert.equal(lastTorrIndex, "3"); // Swiftfin also plays Movie.mkv (index=3), NOT Cover.jpg!

      // 2. Global bilingual subtitle pair: Spanish + English (`EN+ES`)!
      const subData = await (
        await fetch(`${bridgeUrl}/${SECRET}/subtitles/movie/tt0133093.json`)
      ).json();
      const enEs = subData.subtitles.find((s) => s.lang.startsWith("EN+ES"));
      assert.ok(enEs, `Expected EN+ES bilingual track, got ${subData.subtitles.map((s) => s.lang)}`);
      const srt = await (await fetch(enEs.url)).text();
      assert.ok(srt.includes("Good morning.\nBuenos días."));
    } finally {
      await closeServer(bridge);
      await closeServer(mockTorrServer);
      await closeServer(mockEsSub);
    }
  });

  it("supports Zero-Restart Control Hub: live backend/catalog switch, connection testing, validation, persistence & smart diagnostics", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cinebridge-live-hub-"));

    // Mock Catalog A (English) and Catalog B (Vietnamese)
    const mockCatalogA = http.createServer((req, res) => {
      if (req.url === "/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mock.catalog.en",
            name: "English Catalog",
            catalogs: [{ type: "movie", id: "en-top", name: "English Movies" }],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const mockCatalogB = http.createServer((req, res) => {
      if (req.url === "/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mock.catalog.vi",
            name: "TMDB Vietnamese",
            catalogs: [
              { type: "movie", id: "vi-popular", name: "Phim Lẻ Thịnh Hành" },
              { type: "series", id: "vi-series", name: "Phim Bộ Hay" },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const mockTorrLive = http.createServer((req, res) => {
      if (req.url === "/echo") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("MatriX.140");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const catAUrl = await listenOnEphemeralPort(mockCatalogA);
    const catBUrl = await listenOnEphemeralPort(mockCatalogB);
    const torrLiveUrl = await listenOnEphemeralPort(mockTorrLive);

    const cfg1 = loadConfig({
      SECRET_TOKEN: SECRET,
      STREAM_BACKEND: "stremio",
      STREAM_MODE: "proxy",
      STREMIO_INTERNAL_URL: stremioUrl,
      TORRENT_ADDONS: torrentAddonUrl,
      SUBTITLE_ADDONS: subtitleAddonUrl,
      PREFERRED_SUB_LANGS: "eng",
      BILINGUAL_MODE: "l2-l1",
      ENABLE_JELLYFIN_API: "true",
      JELLYFIN_CATALOG_URL: catAUrl,
      JELLYFIN_FALLBACK_CATALOG_URL: catAUrl,
      DATA_DIR: tmpDir,
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      ENABLE_SKIP_INTRO: "false",
      LOG_LEVEL: "silent",
    });

    const bridge1 = createBridgeServer(cfg1);
    const url1 = await listenOnEphemeralPort(bridge1);

    try {
      // 1. Live Diagnostics API checks backend, catalog, storage & warns about 1-lang bilingual
      const diag1 = await (await fetch(`${url1}/${SECRET}/api/diagnostics`)).json();
      assert.equal(diag1.ok, true);
      assert.equal(diag1.status.backend.reachable, true);
      assert.equal(diag1.status.catalog.name, "English Catalog");
      assert.equal(diag1.status.storage.writable, true);
      assert.ok(
        diag1.issues.some((i) => i.id === "bilingual_single_lang"),
        "Expected bilingual_single_lang warning when 1 language is selected"
      );

      // 2. Test unsaved TorrServer & unsaved Vietnamese Catalog BEFORE saving
      const testTorr = await (
        await fetch(`${url1}/${SECRET}/api/test-backend`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            target: "backend",
            serverSettings: { streamBackend: "torrserver", torrserverUrl: torrLiveUrl },
          }),
        })
      ).json();
      assert.equal(testTorr.ok, true);
      assert.equal(testTorr.result.detail, "MatriX.140");

      const testCat = await (
        await fetch(`${url1}/${SECRET}/api/test-backend`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ target: "catalog", catalogUrl: `${catBUrl}/manifest.json` }),
        })
      ).json();
      assert.equal(testCat.ok, true);
      assert.equal(testCat.result.name, "TMDB Vietnamese");
      assert.equal(testCat.result.catalogCount, 2);

      // 3. Guardrail: invalid protocol or Direct mode without public URL returns HTTP 400
      const badRes = await fetch(`${url1}/${SECRET}/api/save-defaults`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serverSettings: {
            streamBackend: "torrserver",
            streamMode: "direct",
            torrserverUrl: "ftp://invalid.local",
            torrserverPublicUrl: "",
          },
        }),
      });
      assert.equal(badRes.status, 400);
      assert.equal(cfg1.streamBackend, "stremio"); // Live config untouched!

      // Authenticate Swiftfin & warm Catalog A views before switching
      const auth = await (
        await fetch(`${url1}/jf/Users/AuthenticateByName`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ Username: "admin", Pw: SECRET }),
        })
      ).json();
      const jfHeaders = { "X-Emby-Token": auth.AccessToken };
      const viewsBefore = await (
        await fetch(`${url1}/jf/Users/${auth.User.Id}/Views`, { headers: jfHeaders })
      ).json();
      assert.ok(viewsBefore.Items.some((v) => v.Name.includes("English Movies")));

      // 4. Live-save switch to TorrServer + Vietnamese Catalog B + Catalog Proxy + Server Name (NO RESTART!)
      const saveRes = await (
        await fetch(`${url1}/${SECRET}/api/save-defaults`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            cfgSegment: "cfg:langs=vie,eng;bi=l2-l1;biStyle=gold",
            serverSettings: {
              streamBackend: "torrserver",
              streamMode: "proxy",
              torrserverUrl: torrLiveUrl,
              torrserverUsername: "nasadmin",
              torrserverPassword: "top-secret-password",
              jellyfinCatalogUrl: `${catBUrl}/manifest.json`,
              enableCatalogProxy: true,
              jellyfinServerName: "My Home Cinema",
              enableSkipIntro: true,
            },
          }),
        })
      ).json();

      assert.equal(saveRes.ok, true);
      assert.equal(saveRes.persistedToDisk, true);
      assert.equal(saveRes.serverSettings.torrserverPassword, undefined); // Never echoed back!
      assert.equal(saveRes.serverSettings.hasTorrserverPassword, true);

      // Verify ZERO-RESTART live effect across /health, /jf, and /manifest.json!
      const healthAfter = await (await fetch(`${url1}/health`)).json();
      assert.equal(healthAfter.backend, "torrserver");
      assert.equal(healthAfter.backendReachable, true);

      const sysPublic = await (await fetch(`${url1}/jf/System/Info/Public`)).json();
      assert.equal(sysPublic.ServerName, "My Home Cinema");

      const viewsAfter = await (
        await fetch(`${url1}/jf/Users/${auth.User.Id}/Views`, { headers: jfHeaders })
      ).json();
      assert.ok(
        viewsAfter.Items.some((v) => v.Name.includes("Phim Lẻ Thịnh Hành")),
        `Expected Vietnamese views immediately after live switch, got ${viewsAfter.Items.map((v) => v.Name)}`
      );

      const manifestAfter = await (await fetch(`${url1}/${SECRET}/manifest.json`)).json();
      assert.ok(manifestAfter.resources.includes("catalog"));
      assert.ok(manifestAfter.resources.includes("meta"));
      assert.equal(manifestAfter.catalogs.length, 2);

      // 5. Smart Diagnostics detects missing Debrid addon URL immediately
      await fetch(`${url1}/${SECRET}/api/save-defaults`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serverSettings: { streamBackend: "debrid", torrentAddons: [] },
        }),
      });
      const diagDebrid = await (await fetch(`${url1}/${SECRET}/api/diagnostics`)).json();
      assert.equal(diagDebrid.ok, false);
      assert.ok(
        diagDebrid.issues.some((i) => i.id === "debrid_missing_addon" && i.level === "error")
      );

      // Restore TorrServer before simulating restart
      await fetch(`${url1}/${SECRET}/api/save-defaults`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serverSettings: { streamBackend: "torrserver", torrserverUrl: torrLiveUrl },
        }),
      });

      // 6. Simulate fresh container restart pointing at the same DATA_DIR -> all settings restored!
      const cfg2 = loadConfig({
        SECRET_TOKEN: SECRET,
        STREAM_BACKEND: "stremio", // env still says stremio, persisted bridge-prefs.json wins!
        STREMIO_INTERNAL_URL: stremioUrl,
        JELLYFIN_CATALOG_URL: catAUrl,
        DATA_DIR: tmpDir,
        ENABLE_OPENSUBTITLES_DIRECT: "false",
        LOG_LEVEL: "silent",
      });
      const bridge2 = createBridgeServer(cfg2);
      const url2 = await listenOnEphemeralPort(bridge2);
      try {
        const health2 = await (await fetch(`${url2}/health`)).json();
        assert.equal(health2.backend, "torrserver");
        assert.equal(cfg2.jellyfinCatalogUrl, catBUrl);
        assert.equal(cfg2.enableCatalogProxy, true);
        assert.equal(cfg2.jellyfinServerName, "My Home Cinema");
        assert.ok(cfg2.torrserverAuthHeader.startsWith("Basic "));
      } finally {
        await closeServer(bridge2);
      }
    } finally {
      await closeServer(bridge1);
      await closeServer(mockCatalogA);
      await closeServer(mockCatalogB);
      await closeServer(mockTorrLive);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("merges multiple Catalog Addons simultaneously (fair-share views, duplicate disambiguation, parallel search, meta priority & Stremio proxy routing)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cinebridge-multicat-"));

    const mockCat1 = http.createServer((req, res) => {
      if (req.url === "/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mock.tmdb.vi",
            name: "TMDB VI",
            resources: ["catalog", "meta"],
            catalogs: [
              { type: "movie", id: "vi-trend", name: "Phim Lẻ Thịnh Hành", extra: [{ name: "search" }] },
              { type: "series", id: "vi-series", name: "Phim Bộ Hay" },
              { type: "movie", id: "popular", name: "Popular" },
              { type: "movie", id: "now-playing", name: "Đang Chiếu" },
            ],
          })
        );
        return;
      }
      if (req.url.startsWith("/catalog/movie/vi-trend")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            metas: [{ id: "tt0133093", type: "movie", name: "Ma Trận (VI)", year: 1999 }],
          })
        );
        return;
      }
      if (req.url === "/meta/movie/tt0133093.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            meta: { id: "tt0133093", type: "movie", name: "Ma Trận (Tiếng Việt)", releaseInfo: "1999" },
          })
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ metas: [] }));
    });

    const mockCat2 = http.createServer((req, res) => {
      if (req.url === "/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mock.streaming",
            name: "Streaming",
            resources: ["catalog"],
            catalogs: [
              { type: "movie", id: "netflix-top", name: "Netflix Top 10", extra: [{ name: "search" }] },
              { type: "movie", id: "apple-tv", name: "Apple TV+" },
              { type: "movie", id: "popular", name: "Popular" },
            ],
          })
        );
        return;
      }
      if (req.url.startsWith("/catalog/movie/netflix-top")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            metas: [{ id: "tt1375666", type: "movie", name: "Inception (Netflix)", year: 2010 }],
          })
        );
        return;
      }
      if (req.url.startsWith("/catalog/movie/popular")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            metas: [{ id: "tt0816692", type: "movie", name: "Interstellar (Streaming)", year: 2014 }],
          })
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ metas: [] }));
    });

    const cat1Url = await listenOnEphemeralPort(mockCat1);
    const cat2Url = await listenOnEphemeralPort(mockCat2);

    const cfg = loadConfig({
      SECRET_TOKEN: SECRET,
      STREMIO_INTERNAL_URL: stremioUrl,
      TORRENT_ADDONS: torrentAddonUrl,
      SUBTITLE_ADDONS: subtitleAddonUrl,
      ENABLE_JELLYFIN_API: "true",
      DATA_DIR: tmpDir,
      ENABLE_OPENSUBTITLES_DIRECT: "false",
      ENABLE_SKIP_INTRO: "false",
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(cfg);
    const bridgeUrl = await listenOnEphemeralPort(bridge);

    try {
      // 1. Test probing both catalogs in parallel before saving
      const probeRes = await (
        await fetch(`${bridgeUrl}/${SECRET}/api/test-backend`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ target: "catalog", catalogUrls: [cat1Url, cat2Url] }),
        })
      ).json();
      assert.equal(probeRes.ok, true);
      assert.equal(probeRes.result.totalAddons, 2);
      assert.equal(probeRes.result.allReachable, true);
      assert.equal(probeRes.result.catalogCount, 7);

      // 2. Save BOTH catalog addons live with jellyfinMaxViews=6 + enableCatalogProxy=true
      const saveRes = await (
        await fetch(`${bridgeUrl}/${SECRET}/api/save-defaults`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            serverSettings: {
              jellyfinCatalogUrls: [cat1Url, cat2Url],
              jellyfinMaxViews: 6,
              enableCatalogProxy: true,
            },
          }),
        })
      ).json();
      assert.equal(saveRes.ok, true);
      assert.deepEqual(saveRes.serverSettings.jellyfinCatalogUrls, [cat1Url, cat2Url]);

      // 3. Verify Swiftfin /jf Views merges BOTH addons with fair-share quota (3 from each = 6) & disambiguated "Popular"
      const auth = await (
        await fetch(`${bridgeUrl}/jf/Users/AuthenticateByName`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ Username: "admin", Pw: SECRET }),
        })
      ).json();
      const jfHeaders = { "X-Emby-Token": auth.AccessToken };

      const views = await (
        await fetch(`${bridgeUrl}/jf/Users/${auth.User.Id}/Views`, { headers: jfHeaders })
      ).json();
      assert.equal(views.Items.length, 6);
      const viewNames = views.Items.map((v) => v.Name);
      assert.ok(viewNames.some((n) => n.includes("Phim Lẻ Thịnh Hành")), `Missing addon #1 shelf: ${viewNames}`);
      assert.ok(viewNames.some((n) => n.includes("Netflix Top 10")), `Missing addon #2 shelf: ${viewNames}`);
      assert.ok(
        viewNames.some((n) => n.includes("Popular") && n.includes("TMDB VI")) &&
          viewNames.some((n) => n.includes("Popular") && n.includes("Streaming")),
        `Expected disambiguated Popular shelves, got: ${viewNames}`
      );

      // 4. Browsing Addon #2's Netflix shelf returns Addon #2 items; Meta prefers Addon #1 (Vietnamese)
      const netflixView = views.Items.find((v) => v.Name.includes("Netflix Top 10"));
      const netflixItems = await (
        await fetch(`${bridgeUrl}/jf/Users/${auth.User.Id}/Items?ParentId=${netflixView.Id}`, {
          headers: jfHeaders,
        })
      ).json();
      assert.ok(netflixItems.Items.some((it) => it.Name.includes("Inception")));

      const matrixId = encodeImdbItemId("movie", "tt0133093");
      const matrixItem = await (
        await fetch(`${bridgeUrl}/jf/Users/${auth.User.Id}/Items/${matrixId}`, {
          headers: jfHeaders,
        })
      ).json();
      assert.equal(matrixItem.Name, "Ma Trận (Tiếng Việt)");

      // 5. Parallel search merges results from BOTH catalog addons
      const searchRes = await (
        await fetch(`${bridgeUrl}/jf/Users/${auth.User.Id}/Items?SearchTerm=matrix&Recursive=true`, {
          headers: jfHeaders,
        })
      ).json();
      const searchNames = searchRes.Items.map((it) => it.Name);
      assert.ok(searchNames.some((n) => n.includes("Ma Trận")));
      assert.ok(searchNames.some((n) => n.includes("Inception")));

      // 6. Stremio Single-URL Catalog Proxy merges all 7 catalogs and routes colliding `cb1_popular` to Addon #2!
      const manifest = await (await fetch(`${bridgeUrl}/${SECRET}/manifest.json`)).json();
      assert.equal(manifest.catalogs.length, 7);
      const collidingCat = manifest.catalogs.find((c) => c.id === "cb1_popular");
      assert.ok(collidingCat, "Expected colliding catalog id to be namespaced as cb1_popular");
      const proxiedPop = await (
        await fetch(`${bridgeUrl}/${SECRET}/catalog/movie/cb1_popular.json`)
      ).json();
      assert.equal(proxiedPop.metas[0].name, "Interstellar (Streaming)");

      // 7. Persistence across simulated restart preserves multi-catalog array & maxViews
      const cfgReloaded = loadConfig({
        SECRET_TOKEN: SECRET,
        STREMIO_INTERNAL_URL: stremioUrl,
        DATA_DIR: tmpDir,
        ENABLE_OPENSUBTITLES_DIRECT: "false",
        LOG_LEVEL: "silent",
      });
      const bridgeReloaded = createBridgeServer(cfgReloaded);
      try {
        assert.deepEqual(cfgReloaded.jellyfinCatalogUrls, [cat1Url, cat2Url]);
        assert.equal(cfgReloaded.jellyfinMaxViews, 6);
      } finally {
        await closeServer(bridgeReloaded);
      }
    } finally {
      await closeServer(bridge);
      await closeServer(mockCat1);
      await closeServer(mockCat2);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
