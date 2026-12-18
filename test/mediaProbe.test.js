import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { loadConfig } from "../src/config.js";
import { createBridgeServer } from "../src/server.js";
import { encodeImdbItemId } from "../src/jellyfin/ids.js";
import {
  parseMediaBuffer,
  parseMkvBuffer,
  parseMp4Buffer,
  probeMediaUrl,
} from "../src/mediaProbe.js";
import { analyzeStreamMetadata } from "../src/formatter.js";

// =============================================================================
// Spec-Compliant Binary Builders for Synthetic Real-Format MKV & MP4 Fixtures
// =============================================================================

function encodeEbmlSize(size) {
  if (size < 0x7f) return Buffer.from([0x80 | size]);
  if (size < 0x3fff) return Buffer.from([0x40 | (size >> 8), size & 0xff]);
  if (size < 0x1fffff) {
    return Buffer.from([0x20 | (size >> 16), (size >> 8) & 0xff, size & 0xff]);
  }
  return Buffer.from([
    0x10 | (size >> 24),
    (size >> 16) & 0xff,
    (size >> 8) & 0xff,
    size & 0xff,
  ]);
}

function ebmlElem(idBytes, payload) {
  const idBuf = Buffer.from(idBytes);
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([idBuf, encodeEbmlSize(body.length), body]);
}

function ebmlUint(idBytes, value) {
  const bytes = [];
  let v = BigInt(value);
  if (v === 0n) bytes.push(0);
  else {
    while (v > 0n) {
      bytes.unshift(Number(v & 0xffn));
      v >>= 8n;
    }
  }
  return ebmlElem(idBytes, Buffer.from(bytes));
}

function ebmlFloat64(idBytes, value) {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(value, 0);
  return ebmlElem(idBytes, b);
}

function ebmlStr(idBytes, str) {
  return ebmlElem(idBytes, Buffer.from(str, "utf8"));
}

/**
 * Builds a valid Matroska `.mkv` binary with video + multiple audio tracks + embedded subtitles,
 * optionally placing `Tracks` at the tail after a large `Cluster` via `SeekHead`.
 */
function buildSyntheticMkv({
  tracksAtEnd = false,
  durationMs = 7_800_000, // 130 min
  tracks = [],
} = {}) {
  const ebmlHeader = ebmlElem(
    [0x1a, 0x45, 0xdf, 0xa3],
    Buffer.concat([
      ebmlUint([0x42, 0x86], 1),
      ebmlStr([0x42, 0x82], "matroska"),
      ebmlUint([0x42, 0x87], 4),
    ])
  );

  const infoElem = ebmlElem(
    [0x15, 0x49, 0xa9, 0x66],
    Buffer.concat([
      ebmlUint([0x2a, 0xd7, 0xb1], 1_000_000),
      ebmlFloat64([0x44, 0x89], durationMs),
    ])
  );

  const trackEntries = tracks.map((t, idx) => {
    const parts = [
      ebmlUint([0xd7], idx + 1),
      ebmlUint([0x83], t.type), // 1=video, 2=audio, 17=subtitle
      ebmlStr([0x86], t.codecId),
    ];
    if (t.flagDefault !== undefined) parts.push(ebmlUint([0x88], t.flagDefault ? 1 : 0));
    if (t.flagForced) parts.push(ebmlUint([0x55, 0xaa], 1));
    if (t.flagCommentary) parts.push(ebmlUint([0x55, 0xbc], 1));
    if (t.name) parts.push(ebmlStr([0x53, 0x6e], t.name));
    if (t.language) parts.push(ebmlStr([0x22, 0xb5, 0x9c], t.language));
    if (t.languageBcp47) parts.push(ebmlStr([0x22, 0xb5, 0x9d], t.languageBcp47));
    if (t.type === 1) {
      const vParts = [
        ebmlUint([0xb0], t.width || 3840),
        ebmlUint([0xba], t.height || 2160),
      ];
      if (t.transferChar) {
        vParts.push(ebmlElem([0x55, 0xb0], ebmlUint([0x55, 0xba], t.transferChar)));
      }
      parts.push(ebmlElem([0xe0], Buffer.concat(vParts)));
      if (t.dolbyVision) {
        parts.push(
          ebmlElem([0x41, 0xe4], ebmlUint([0x41, 0xe7], 0x64766343))
        );
      }
    } else if (t.type === 2) {
      const aParts = [
        ebmlFloat64([0xb5], t.sampleRate || 48000),
        ebmlUint([0x9f], t.channels || 2),
      ];
      if (t.bitDepth) aParts.push(ebmlUint([0x62, 0x64], t.bitDepth));
      parts.push(ebmlElem([0xe1], Buffer.concat(aParts)));
    }
    return ebmlElem([0xae], Buffer.concat(parts));
  });

  const tracksElem = ebmlElem([0x16, 0x54, 0xae, 0x6b], Buffer.concat(trackEntries));

  if (!tracksAtEnd) {
    const cluster = ebmlElem([0x1f, 0x43, 0xb6, 0x75], Buffer.alloc(64, 0xaa));
    const segBody = Buffer.concat([infoElem, tracksElem, cluster]);
    const segment = Buffer.concat([
      Buffer.from([0x18, 0x53, 0x80, 0x67]),
      // Unknown-size 8-byte VINT (common in real muxers)
      Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
      segBody,
    ]);
    return Buffer.concat([ebmlHeader, segment]);
  }

  // Place a 300 KB Cluster BEFORE Tracks so initial 256 KB read must follow SeekHead!
  const bigCluster = ebmlElem([0x1f, 0x43, 0xb6, 0x75], Buffer.alloc(300_000, 0xbb));
  // Compute SeekHead size iteratively so SeekPosition is exact relative to Segment payload start
  const makeSeekHead = (tracksRelOffset) =>
    ebmlElem(
      [0x11, 0x4d, 0x9b, 0x74],
      ebmlElem(
        [0x4d, 0xbb],
        Buffer.concat([
          ebmlElem([0x53, 0xab], Buffer.from([0x16, 0x54, 0xae, 0x6b])),
          ebmlUint([0x53, 0xac], tracksRelOffset),
        ])
      )
    );

  let sh = makeSeekHead(0);
  let tracksOffset = sh.length + infoElem.length + bigCluster.length;
  sh = makeSeekHead(tracksOffset);
  tracksOffset = sh.length + infoElem.length + bigCluster.length;
  sh = makeSeekHead(tracksOffset);

  const segBody = Buffer.concat([sh, infoElem, bigCluster, tracksElem]);
  const segment = ebmlElem([0x18, 0x53, 0x80, 0x67], segBody);
  return Buffer.concat([ebmlHeader, segment]);
}

function mp4Box(type, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const hdr = Buffer.alloc(8);
  hdr.writeUInt32BE(8 + body.length, 0);
  hdr.write(type, 4, 4, "latin1");
  return Buffer.concat([hdr, body]);
}

function packMp4Lang(iso3) {
  const s = (iso3 || "und").toLowerCase();
  const c1 = (s.charCodeAt(0) - 0x60) & 0x1f;
  const c2 = (s.charCodeAt(1) - 0x60) & 0x1f;
  const c3 = (s.charCodeAt(2) - 0x60) & 0x1f;
  return (c1 << 10) | (c2 << 5) | c3;
}

/**
 * Builds a valid ISOBMFF `.mp4` binary with video + multi-audio tracks (including `dec3` Atmos 5.1,
 * `dac3` AC-3 5.1, `esds` AAC 5.1/2.0), optionally placing `moov` AFTER a 300 KB `mdat` box.
 */
function buildSyntheticMp4({ moovAtEnd = false, durationSec = 5400, audioTracks = [] } = {}) {
  const ftyp = mp4Box("ftyp", Buffer.from("isom\x00\x00\x02\x00isommp41", "latin1"));

  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload.writeUInt32BE(1000, 12); // timescale
  mvhdPayload.writeUInt32BE(durationSec * 1000, 16); // duration
  const mvhd = mp4Box("mvhd", mvhdPayload);

  const buildVideoTrak = () => {
    const tkhdPayload = Buffer.alloc(84);
    tkhdPayload[3] = 0x03; // enabled
    tkhdPayload.writeUInt32BE(1, 12);
    tkhdPayload.writeUInt16BE(1920, 76);
    tkhdPayload.writeUInt16BE(1080, 80);

    const mdhdPayload = Buffer.alloc(24);
    mdhdPayload.writeUInt16BE(packMp4Lang("und"), 20);

    const hdlrPayload = Buffer.concat([
      Buffer.alloc(8),
      Buffer.from("vide", "latin1"),
      Buffer.alloc(12),
      Buffer.from("VideoHandler\0", "utf8"),
    ]);

    const avcPayload = Buffer.alloc(78);
    avcPayload.writeUInt16BE(1920, 24);
    avcPayload.writeUInt16BE(1080, 26);
    const stsdPayload = Buffer.concat([
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]),
      mp4Box("avc1", avcPayload),
    ]);

    return mp4Box(
      "trak",
      Buffer.concat([
        mp4Box("tkhd", tkhdPayload),
        mp4Box(
          "mdia",
          Buffer.concat([
            mp4Box("mdhd", mdhdPayload),
            mp4Box("hdlr", hdlrPayload),
            mp4Box("minf", mp4Box("stbl", mp4Box("stsd", stsdPayload))),
          ])
        ),
      ])
    );
  };

  const buildAudioTrak = (t, idx) => {
    const tkhdPayload = Buffer.alloc(84);
    tkhdPayload[3] = t.enabled ? 0x01 : 0x00;
    tkhdPayload.writeUInt32BE(idx + 2, 12);

    const mdhdPayload = Buffer.alloc(24);
    mdhdPayload.writeUInt16BE(packMp4Lang(t.language || "eng"), 20);

    const hdlrPayload = Buffer.concat([
      Buffer.alloc(8),
      Buffer.from("soun", "latin1"),
      Buffer.alloc(12),
      Buffer.from(`${t.title || "SoundHandler"}\0`, "utf8"),
    ]);

    const samplePayload = Buffer.alloc(28);
    samplePayload.writeUInt16BE(t.sampleEntryChannels ?? 2, 16);
    samplePayload.writeUInt16BE(16, 18);
    samplePayload.writeUInt16BE(t.sampleRate || 48000, 24);

    const childBoxes = [];
    if (t.dec3Atmos51) {
      // num_ind_sub=0, acmod=7 (5ch) + lfeon=1 -> 6ch, num_dep_sub=0, + flag_ec3_extension_type_a=1 (Atmos JOC)
      const dec3 = Buffer.from([0x00, 0x00, 0x00, 0x0f, 0x00, 0x01, 0x00]);
      childBoxes.push(mp4Box("dec3", dec3));
    } else if (t.dac351) {
      // acmod=7 (bits 13..11), lfeon=1 (bit 10) -> (7<<11)|(1<<10) = 0x3C00
      const val = (7 << 11) | (1 << 10);
      const dac3 = Buffer.from([(val >> 16) & 0xff, (val >> 8) & 0xff, val & 0xff]);
      childBoxes.push(mp4Box("dac3", dac3));
    } else if (t.esdsAac51) {
      // ES_Descriptor(0x03) -> DecoderConfig(0x04) -> DecoderSpecificInfo(0x05): AAC-LC 48kHz 5.1 (0x11, 0xB0)
      const dsi = Buffer.from([0x05, 0x02, 0x11, 0xb0]);
      const dcd = Buffer.concat([Buffer.from([0x04, 13 + dsi.length]), Buffer.alloc(13), dsi]);
      const esd = Buffer.concat([Buffer.from([0x03, 3 + dcd.length, 0x00, 0x01, 0x00]), dcd]);
      childBoxes.push(mp4Box("esds", Buffer.concat([Buffer.alloc(4), esd])));
    }

    const sampleEntry = mp4Box(t.fourcc || "mp4a", Buffer.concat([samplePayload, ...childBoxes]));
    const stsdPayload = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), sampleEntry]);

    return mp4Box(
      "trak",
      Buffer.concat([
        mp4Box("tkhd", tkhdPayload),
        mp4Box(
          "mdia",
          Buffer.concat([
            mp4Box("mdhd", mdhdPayload),
            mp4Box("hdlr", hdlrPayload),
            mp4Box("minf", mp4Box("stbl", mp4Box("stsd", stsdPayload))),
          ])
        ),
      ])
    );
  };

  const moov = mp4Box(
    "moov",
    Buffer.concat([mvhd, buildVideoTrak(), ...audioTracks.map(buildAudioTrak)])
  );

  if (!moovAtEnd) {
    const mdat = mp4Box("mdat", Buffer.alloc(64, 0x44));
    return Buffer.concat([ftyp, moov, mdat]);
  }

  // Non-faststart MP4: 300 KB mdat before moov -> forces Range seek to mdat end!
  const mdat = mp4Box("mdat", Buffer.alloc(300_000, 0x55));
  return Buffer.concat([ftyp, mdat, moov]);
}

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

function serveBufferWithRange(buf, contentType) {
  return http.createServer((req, res) => {
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
        if (start >= buf.length) {
          res.writeHead(416, { "Content-Range": `bytes */${buf.length}` });
          res.end();
          return;
        }
        const slice = buf.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Type": contentType,
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${buf.length}`,
          "Content-Length": slice.length,
        });
        if (req.method === "HEAD") res.end();
        else res.end(slice);
        return;
      }
    }
    res.writeHead(200, {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Content-Length": buf.length,
    });
    if (req.method === "HEAD") res.end();
    else res.end(buf);
  });
}

describe("Multi-Audio Container Prober (MKV/EBML & MP4/ISOBMFF) & Jellyfin Multi-Audio Flow", () => {
  it("parses multi-audio MKV buffer with exact container indices, codecs, channels, languages, commentary & Dolby Vision", () => {
    const mkv = buildSyntheticMkv({
      durationMs: 8_160_000, // 136 min
      tracks: [
        { type: 1, codecId: "V_MPEGH/ISO/HEVC", width: 3840, height: 2160, dolbyVision: true },
        {
          type: 2,
          codecId: "A_TRUEHD",
          name: "English Dolby Atmos 7.1",
          language: "eng",
          channels: 8,
          sampleRate: 48000,
          bitDepth: 24,
          flagDefault: true,
        },
        {
          type: 2,
          codecId: "A_AAC",
          // Simulate Vietnamese ripper leaving MKV language header at default `eng` while naming track Thuyết Minh!
          name: "Thuyết Minh (Hà Nội)",
          language: "eng",
          channels: 2,
          sampleRate: 48000,
          flagDefault: false,
        },
        {
          type: 2,
          codecId: "A_DTS/LOSSLESS",
          name: "Original Japanese",
          languageBcp47: "ja-JP",
          channels: 6,
          sampleRate: 48000,
          flagDefault: false,
        },
        { type: 17, codecId: "S_TEXT/UTF8", language: "eng" },
        {
          type: 2,
          codecId: "A_AC3",
          name: "Director's Commentary",
          language: "eng",
          channels: 2,
          sampleRate: 48000,
          flagDefault: false,
          flagCommentary: true,
        },
      ],
    });

    const parsed = parseMkvBuffer(mkv);
    assert.ok(parsed);
    assert.equal(parsed.container, "mkv");
    assert.equal(parsed.containerTrackCount, 6);
    assert.equal(parsed.subtitleTrackCount, 1);
    assert.equal(parsed.runtimeTicks, 8_160_000 * 10_000);

    assert.equal(parsed.videoTracks.length, 1);
    assert.equal(parsed.videoTracks[0].index, 0);
    assert.equal(parsed.videoTracks[0].codec, "hevc");
    assert.equal(parsed.videoTracks[0].videoRangeType, "DOVI");

    assert.equal(parsed.audioTracks.length, 4);
    assert.deepEqual(
      parsed.audioTracks.map((a) => a.index),
      [1, 2, 3, 5] // Preserves exact container gap around embedded subtitle at Index 4!
    );
    assert.equal(parsed.audioTracks[0].codec, "truehd");
    assert.equal(parsed.audioTracks[0].profile, "Dolby TrueHD + Dolby Atmos");
    assert.equal(parsed.audioTracks[0].channels, 8);
    assert.equal(parsed.audioTracks[0].channelLayout, "7.1");
    assert.equal(parsed.audioTracks[0].isDefault, true);

    assert.equal(parsed.audioTracks[1].language, "vie");
    assert.equal(parsed.audioTracks[1].title, "Thuyết Minh (Hà Nội)");
    assert.equal(parsed.audioTracks[1].isDefault, false);

    assert.equal(parsed.audioTracks[2].language, "jpn");
    assert.equal(parsed.audioTracks[2].codec, "dts");
    assert.equal(parsed.audioTracks[2].profile, "DTS-HD MA");
    assert.equal(parsed.audioTracks[2].channels, 6);

    assert.equal(parsed.audioTracks[3].index, 5);
    assert.equal(parsed.audioTracks[3].isCommentary, true);
  });

  it("follows MKV SeekHead via follow-up HTTP Range when Tracks element lives after a 300 KB Cluster", async () => {
    const mkvTail = buildSyntheticMkv({
      tracksAtEnd: true,
      tracks: [
        { type: 1, codecId: "V_MPEG4/ISO/AVC", width: 1920, height: 1080 },
        { type: 2, codecId: "A_EAC3", language: "eng", channels: 6, flagDefault: true },
        { type: 2, codecId: "A_OPUS", language: "vie", name: "Lồng Tiếng", channels: 2, flagDefault: false },
      ],
    });
    const srv = serveBufferWithRange(mkvTail, "video/x-matroska");
    const url = await listenOnEphemeralPort(srv);
    try {
      const probed = await probeMediaUrl(`${url}/movie.mkv`, { timeoutMs: 2500 });
      assert.ok(probed);
      assert.equal(probed.audioTracks.length, 2);
      assert.equal(probed.audioTracks[0].language, "eng");
      assert.equal(probed.audioTracks[0].codec, "eac3");
      assert.equal(probed.audioTracks[1].language, "vie");
      assert.equal(probed.audioTracks[1].codec, "opus");
    } finally {
      await closeServer(srv);
    }
  });

  it("parses faststart & non-faststart (moov-at-end) MP4 with dec3 Atmos 5.1, dac3 5.1 & esds AAC 5.1", async () => {
    const audioDefs = [
      { fourcc: "ec-3", language: "eng", enabled: true, sampleEntryChannels: 2, dec3Atmos51: true },
      { fourcc: "ac-3", language: "vie", title: "Vietnamese Dub", enabled: false, sampleEntryChannels: 2, dac351: true },
      { fourcc: "mp4a", language: "jpn", title: "Japanese 5.1", enabled: false, sampleEntryChannels: 2, esdsAac51: true },
    ];

    // 1. Faststart direct buffer parse
    const fastMp4 = buildSyntheticMp4({ moovAtEnd: false, durationSec: 6000, audioTracks: audioDefs });
    const fastParsed = parseMp4Buffer(fastMp4);
    assert.ok(fastParsed);
    assert.equal(fastParsed.container, "mp4");
    assert.equal(fastParsed.runtimeTicks, 6000 * 10_000_000);
    assert.equal(fastParsed.audioTracks.length, 3);
    assert.equal(fastParsed.audioTracks[0].codec, "eac3");
    assert.equal(fastParsed.audioTracks[0].channels, 6);
    assert.equal(fastParsed.audioTracks[0].profile, "Dolby Digital Plus + Dolby Atmos");
    assert.equal(fastParsed.audioTracks[0].isDefault, true);
    assert.equal(fastParsed.audioTracks[1].codec, "ac3");
    assert.equal(fastParsed.audioTracks[1].language, "vie");
    assert.equal(fastParsed.audioTracks[1].channels, 6);
    assert.equal(fastParsed.audioTracks[1].isDefault, false);
    assert.equal(fastParsed.audioTracks[2].codec, "aac");
    assert.equal(fastParsed.audioTracks[2].language, "jpn");
    assert.equal(fastParsed.audioTracks[2].channels, 6);

    // 2. Non-faststart MP4 (`moov` after 300 KB `mdat`) over HTTP Range
    const tailMp4 = buildSyntheticMp4({ moovAtEnd: true, durationSec: 6000, audioTracks: audioDefs });
    const srv = serveBufferWithRange(tailMp4, "video/mp4");
    const url = await listenOnEphemeralPort(srv);
    try {
      const probed = await probeMediaUrl(`${url}/movie.mp4`, { timeoutMs: 2500 });
      assert.ok(probed);
      assert.equal(probed.audioTracks.length, 3);
      assert.deepEqual(
        probed.audioTracks.map((a) => `${a.language}:${a.codec}:${a.channels}`),
        ["eng:eac3:6", "vie:ac3:6", "jpn:aac:6"]
      );
    } finally {
      await closeServer(srv);
    }
  });

  it("extracts multi-language & Vietnamese dubbing hints cleanly in formatter without misclassifying Vietsub", () => {
    const dub = analyzeStreamMetadata({
      rawName: "Torrentio\n1080p",
      rawTitle: "Movie.2025.1080p.WEB-DL.DDP5.1.Thuyet.Minh.Dual.Audio.mkv\n👤 80 💾 4.2 GB\n🎙️🇬🇧",
    });
    assert.deepEqual(dub.audioLangs, ["EN", "VI"]);
    assert.equal(dub.hasVietnameseDub, true);
    assert.equal(dub.isMultiAudio, true);

    const subOnly = analyzeStreamMetadata({
      rawName: "Torrentio\n1080p",
      rawTitle: "Movie.2025.1080p.WEB-DL.Vietsub.mkv\n👤 80 💾 4.2 GB\n🎙️🇬🇧",
    });
    assert.deepEqual(subOnly.audioLangs, ["EN"]);
    assert.equal(subOnly.hasVietnameseDub, false);
  });

  it("supports end-to-end Jellyfin multi-audio probing, track switching, preferred audio language, series audio memory, shifted external subtitles & passive sniffing", async () => {
    const SECRET = "multi-audio-secret-2026";
    const HASH_EP1 = "1111111111111111111111111111111111111111";
    const HASH_EP2 = "2222222222222222222222222222222222222222";

    const mkvEp1 = buildSyntheticMkv({
      durationMs: 2_940_000,
      tracks: [
        { type: 1, codecId: "V_MPEGH/ISO/HEVC", width: 3840, height: 2160, transferChar: 16 },
        { type: 2, codecId: "A_EAC3", language: "eng", name: "English 5.1", channels: 6, flagDefault: true },
        { type: 2, codecId: "A_AAC", language: "vie", name: "Thuyết Minh", channels: 2, flagDefault: false },
        { type: 2, codecId: "A_DTS", language: "jpn", name: "Japanese 5.1", channels: 6, flagDefault: false },
        { type: 17, codecId: "S_TEXT/UTF8", language: "eng" }, // embedded sub at container index 4!
      ],
    });

    // Episode 2 has Vietnamese at a DIFFERENT container index (index 3 instead of 2)!
    const mkvEp2 = buildSyntheticMkv({
      durationMs: 3_000_000,
      tracks: [
        { type: 1, codecId: "V_MPEGH/ISO/HEVC", width: 3840, height: 2160 },
        { type: 2, codecId: "A_EAC3", language: "eng", channels: 6, flagDefault: true },
        { type: 2, codecId: "A_AC3", language: "eng", name: "Director Commentary", channels: 2, flagDefault: false, flagCommentary: true },
        { type: 2, codecId: "A_AAC", language: "vie", name: "Lồng Tiếng", channels: 2, flagDefault: false },
      ],
    });

    let blockEp2ProbeOnce = false;

    const mockStremio = http.createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname === "/stats.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      const isEp1 = u.pathname.startsWith(`/${HASH_EP1}/`);
      const isEp2 = u.pathname.startsWith(`/${HASH_EP2}/`);
      if (isEp1 || isEp2) {
        if (isEp2 && blockEp2ProbeOnce) {
          blockEp2ProbeOnce = false;
          res.writeHead(503);
          res.end();
          return;
        }
        const buf = isEp1 ? mkvEp1 : mkvEp2;
        const range = req.headers.range;
        if (range) {
          const m = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (m) {
            const start = Number(m[1]);
            const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
            const slice = buf.subarray(start, end + 1);
            res.writeHead(206, {
              "Content-Type": "video/x-matroska",
              "Accept-Ranges": "bytes",
              "Content-Range": `bytes ${start}-${end}/${buf.length}`,
              "Content-Length": slice.length,
            });
            res.end(req.method === "HEAD" ? undefined : slice);
            return;
          }
        }
        res.writeHead(200, {
          "Content-Type": "video/x-matroska",
          "Accept-Ranges": "bytes",
          "Content-Length": buf.length,
        });
        res.end(req.method === "HEAD" ? undefined : buf);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const mockTorrent = http.createServer((req, res) => {
      if (req.url === "/stream/series/tt0903747:1:1.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            streams: [
              {
                name: "Torrentio\n4k",
                title: "Show.S01E01.2160p.WEB-DL.DDP5.1.mkv\n👤 200 💾 6.0 GB\n🎙️🇬🇧 🇻🇳",
                infoHash: HASH_EP1,
                fileIdx: 0,
                behaviorHints: { filename: "Show.S01E01.mkv" },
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
                name: "Torrentio\n4k",
                title: "Show.S01E02.2160p.WEB-DL.DDP5.1.mkv\n👤 180 💾 5.8 GB",
                infoHash: HASH_EP2,
                fileIdx: 0,
                behaviorHints: { filename: "Show.S01E02.mkv" },
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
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
      if (req.url === "/vi.srt") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("1\n00:00:01,000 --> 00:00:03,000\nXin chào.\n");
        return;
      }
      if (req.url === "/en.srt") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("1\n00:00:01,000 --> 00:00:03,000\nHello.\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const mockCinemeta = http.createServer((req, res) => {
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

    const [stremioUrl, torrentUrl, subUrl, cinemetaUrl] = await Promise.all([
      listenOnEphemeralPort(mockStremio),
      listenOnEphemeralPort(mockTorrent),
      listenOnEphemeralPort(mockSub),
      listenOnEphemeralPort(mockCinemeta),
    ]);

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
      ENABLE_MEDIA_PROBE: "true",
      JELLYFIN_CATALOG_URL: cinemetaUrl,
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
      const userId = auth.User.Id;
      const jfHeaders = {
        Authorization: `MediaBrowser Client="Swiftfin iOS", Device="iPhone", DeviceId="multi-1", Version="1.2.0", Token="${auth.AccessToken}"`,
      };

      const ep1Id = encodeImdbItemId("episode", "tt0903747", 1, 1);
      const ep2Id = encodeImdbItemId("episode", "tt0903747", 1, 2);

      // 1. Detail page BEFORE P2P probing: exposes multi-language metadata fallback (EN + VI from flags!)
      const detailBefore = await (
        await fetch(`${baseUrl}/jf/Users/${userId}/Items/${ep1Id}`, { headers: jfHeaders })
      ).json();
      const preAudio = detailBefore.MediaSources[0].MediaStreams.filter((s) => s.Type === "Audio");
      assert.equal(preAudio.length, 2);
      assert.deepEqual(
        preAudio.map((a) => a.Language),
        ["eng", "vie"]
      );
      const preSubDeliveryUrl = detailBefore.MediaSources[0].MediaStreams.find(
        (s) => s.Type === "Subtitle"
      ).DeliveryUrl;

      // 2. PlaybackInfo probes real MKV container -> discovers ALL 3 real audio tracks (eng, vie, jpn)
      //    and shifts external subtitles past container track 4 (starting at index 5)!
      const pb1 = await (
        await fetch(`${baseUrl}/jf/Items/${ep1Id}/PlaybackInfo`, {
          method: "POST",
          headers: { ...jfHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: userId }),
        })
      ).json();
      const ms1 = pb1.MediaSources[0];
      const audio1 = ms1.MediaStreams.filter((s) => s.Type === "Audio");
      const subs1 = ms1.MediaStreams.filter((s) => s.Type === "Subtitle");
      assert.equal(audio1.length, 3);
      assert.deepEqual(
        audio1.map((a) => `${a.Index}:${a.Language}:${a.Codec}:${a.Channels}`),
        ["1:eng:eac3:6", "2:vie:aac:2", "3:jpn:dts:6"]
      );
      assert.equal(ms1.DefaultAudioStreamIndex, 1);
      assert.equal(subs1[0].Index, 5, "External subs must start AFTER embedded container tracks");

      // Both NEW probed subtitle DeliveryUrl (index 5) AND OLD pre-probe DeliveryUrl (index 3) resolve 200!
      const newSubRes = await fetch(`${baseUrl}/jf${subs1[0].DeliveryUrl}`);
      assert.equal(newSubRes.status, 200);
      assert.ok((await newSubRes.text()).includes("Xin chào."));
      const oldSubRes = await fetch(`${baseUrl}/jf${preSubDeliveryUrl}`);
      assert.equal(oldSubRes.status, 200);

      // 3. Per-URL `cfg:audioLang=jpn` selects Japanese track (Index 3) automatically
      const pbJpn = await (
        await fetch(`${baseUrl}/jf/cfg:audioLang=jpn/Items/${ep1Id}/PlaybackInfo`, {
          method: "POST",
          headers: { ...jfHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: userId }),
        })
      ).json();
      assert.equal(pbJpn.MediaSources[0].DefaultAudioStreamIndex, 3);
      assert.equal(
        pbJpn.MediaSources[0].MediaStreams.find((s) => s.Index === 3).IsDefault,
        true
      );
      assert.equal(
        pbJpn.MediaSources[0].MediaStreams.find((s) => s.Index === 1).IsDefault,
        false
      );

      // 4. User switches audio to Vietnamese (AudioStreamIndex: 2) on Episode 1
      const pbSwitchVie = await (
        await fetch(`${baseUrl}/jf/Items/${ep1Id}/PlaybackInfo`, {
          method: "POST",
          headers: { ...jfHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({
            UserId: userId,
            MediaSourceId: ms1.Id,
            AudioStreamIndex: 2,
          }),
        })
      ).json();
      assert.equal(pbSwitchVie.MediaSources[0].DefaultAudioStreamIndex, 2);

      // 5. Next episode (Ep 2) inherits remembered series audio language ("vie") -> automatically picks Index 3!
      //    First simulate a transient probe failure on Ep 2, then verify passive sniffing during Play recovers real tracks!
      blockEp2ProbeOnce = true;
      const pbEp2Fallback = await (
        await fetch(`${baseUrl}/jf/Items/${ep2Id}/PlaybackInfo`, {
          method: "POST",
          headers: { ...jfHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: userId }),
        })
      ).json();
      // Fallback returned 1 metadata audio stream because probe got 503
      assert.equal(
        pbEp2Fallback.MediaSources[0].MediaStreams.filter((s) => s.Type === "Audio").length,
        1
      );

      // Play Ep 2 stream starting at byte 0 -> passive sniff reads MKV header transparently with 0 extra fetches!
      const playRes = await fetch(`${baseUrl}/jf${pbEp2Fallback.MediaSources[0].DirectStreamUrl}`, {
        headers: { Range: "bytes=0-1023" },
      });
      assert.equal(playRes.status, 206);
      await playRes.arrayBuffer();

      // Next PlaybackInfo on Ep 2 immediately serves ALL 3 real probed tracks AND auto-selects Vietnamese at Index 3!
      const pbEp2Sniffed = await (
        await fetch(`${baseUrl}/jf/Items/${ep2Id}/PlaybackInfo`, {
          method: "POST",
          headers: { ...jfHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: userId }),
        })
      ).json();
      const ep2Audio = pbEp2Sniffed.MediaSources[0].MediaStreams.filter((s) => s.Type === "Audio");
      assert.equal(ep2Audio.length, 3);
      assert.equal(
        pbEp2Sniffed.MediaSources[0].DefaultAudioStreamIndex,
        3,
        "Ep 2 must inherit series remembered Vietnamese audio at Index 3"
      );

      // 6. User.Configuration AudioLanguagePreference (when PlayDefaultAudioTrack=false & RememberAudioSelections=false)
      //    skips commentary track and picks main English track (Index 1) on Ep 2!
      const saveUserCfg = await fetch(`${baseUrl}/jf/Users/${userId}/Configuration`, {
        method: "POST",
        headers: { ...jfHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          PlayDefaultAudioTrack: false,
          RememberAudioSelections: false,
          AudioLanguagePreference: "eng",
        }),
      });
      assert.equal(saveUserCfg.status, 204);

      const pbPrefEng = await (
        await fetch(`${baseUrl}/jf/Items/${ep2Id}/PlaybackInfo`, {
          method: "POST",
          headers: { ...jfHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ UserId: userId }),
        })
      ).json();
      assert.equal(pbPrefEng.MediaSources[0].DefaultAudioStreamIndex, 1);

      // 7. Live-save audioLang & enableMediaProbe via Zero-Restart Control Hub API
      const saveHub = await (
        await fetch(`${baseUrl}/${SECRET}/api/save-defaults`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            cfgSegment: "cfg:langs=vie,eng;audioLang=vie",
            serverSettings: { enableMediaProbe: false },
            probeNetwork: false,
          }),
        })
      ).json();
      assert.equal(saveHub.ok, true);
      assert.equal(saveHub.prefs.preferredAudioLang, "vie");
      assert.equal(saveHub.serverSettings.enableMediaProbe, false);
    } finally {
      await closeServer(bridge);
      await Promise.all([
        closeServer(mockStremio),
        closeServer(mockTorrent),
        closeServer(mockSub),
        closeServer(mockCinemeta),
      ]);
    }
  });

  it("handles Anime MKV with large embedded Attachments before Tracks (without SeekHead), Range-ignoring 200 OK servers, and Debrid 302 Detail-page auto-probing", async () => {
    // 1. Anime MKV with 300 KB Attachments (fonts) before Tracks & NO SeekHead
    const ebmlHeader = ebmlElem(
      [0x1a, 0x45, 0xdf, 0xa3],
      Buffer.concat([ebmlStr([0x42, 0x82], "matroska")])
    );
    const bigAttachments = ebmlElem([0x19, 0x41, 0xa4, 0x69], Buffer.alloc(300_000, 0x77));
    const tracksElem = ebmlElem(
      [0x16, 0x54, 0xae, 0x6b],
      Buffer.concat([
        ebmlElem(
          [0xae],
          Buffer.concat([
            ebmlUint([0xd7], 1),
            ebmlUint([0x83], 1),
            ebmlStr([0x86], "V_MPEGH/ISO/HEVC"),
          ])
        ),
        ebmlElem(
          [0xae],
          Buffer.concat([
            ebmlUint([0xd7], 2),
            ebmlUint([0x83], 2),
            ebmlStr([0x86], "A_FLAC"),
            ebmlStr([0x22, 0xb5, 0x9c], "jpn"),
            ebmlElem([0xe1], Buffer.concat([ebmlUint([0x9f], 2), ebmlFloat64([0xb5], 48000)])),
          ])
        ),
        ebmlElem(
          [0xae],
          Buffer.concat([
            ebmlUint([0xd7], 3),
            ebmlUint([0x83], 2),
            ebmlStr([0x86], "A_AAC"),
            ebmlStr([0x22, 0xb5, 0x9c], "eng"),
            ebmlUint([0x88], 0),
            ebmlElem([0xe1], Buffer.concat([ebmlUint([0x9f], 2), ebmlFloat64([0xb5], 48000)])),
          ])
        ),
      ])
    );
    const animeMkv = Buffer.concat([
      ebmlHeader,
      ebmlElem([0x18, 0x53, 0x80, 0x67], Buffer.concat([bigAttachments, tracksElem])),
    ]);

    const animeSrv = serveBufferWithRange(animeMkv, "video/x-matroska");
    const animeUrl = await listenOnEphemeralPort(animeSrv);

    // 2. Server that IGNORES Range header and tries to stream 50 MB via 200 OK
    const mkvHeaderPrefix = buildSyntheticMkv({
      tracks: [
        { type: 1, codecId: "V_MPEG4/ISO/AVC", width: 1920, height: 1080 },
        { type: 2, codecId: "A_EAC3", language: "eng", channels: 6, flagDefault: true },
        { type: 2, codecId: "A_AAC", language: "vie", channels: 2, flagDefault: false },
      ],
    });
    const declaredHugeLen = 50 * 1024 * 1024;
    const fillerChunk = Buffer.alloc(65_536, 0x00);
    let bytesWrittenOn200 = 0;
    let sawServerCloseOn200 = false;
    const noRangeSrv = http.createServer((req, res) => {
      res.writeHead(200, {
        "Content-Type": "video/x-matroska",
        "Content-Length": declaredHugeLen,
      });
      let closed = false;
      let timer = null;
      const stop = () => {
        closed = true;
        sawServerCloseOn200 = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      req.once("close", stop);
      res.once("close", stop);

      // Write MKV header first, then pace 64 KB chunks so Linux/macOS loopback TCP buffers
      // cannot swallow the entire 50 MB payload before the client aborts at 256 KB.
      let offset = 0;
      const push = () => {
        if (closed || res.destroyed || offset >= declaredHugeLen) {
          if (!closed && !res.writableEnded) res.end();
          return;
        }
        const chunk =
          offset === 0
            ? mkvHeaderPrefix
            : fillerChunk.subarray(0, Math.min(fillerChunk.length, declaredHugeLen - offset));
        offset += chunk.length;
        bytesWrittenOn200 += chunk.length;
        res.write(chunk);
        timer = setTimeout(push, 2);
        timer.unref?.();
      };
      push();
    });
    const noRangeUrl = await listenOnEphemeralPort(noRangeSrv);

    // 3. Debrid 302 redirect -> multi-audio MKV probed automatically right on Detail page!
    const debridCdn = serveBufferWithRange(
      buildSyntheticMkv({
        tracks: [
          { type: 1, codecId: "V_MPEGH/ISO/HEVC", width: 3840, height: 2160 },
          { type: 2, codecId: "A_TRUEHD", language: "eng", channels: 8, flagDefault: true },
          { type: 2, codecId: "A_EAC3", language: "vie", name: "Thuyết Minh 5.1", channels: 6, flagDefault: false },
        ],
      }),
      "video/x-matroska"
    );
    const cdnUrl = await listenOnEphemeralPort(debridCdn);

    const debridRedirect = http.createServer((req, res) => {
      if (req.url === "/stream/movie/tt0133093.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            streams: [
              {
                name: "Comet [RD+]\n4K",
                title: "The.Matrix.1999.2160p.Remux.mkv\n💾 52 GB",
                url: `${debridUrl}/resolve/matrix`,
              },
            ],
          })
        );
        return;
      }
      if (req.url === "/resolve/matrix") {
        res.writeHead(302, { Location: `${cdnUrl}/The.Matrix.1999.mkv` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const debridUrl = await listenOnEphemeralPort(debridRedirect);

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
      res.writeHead(404);
      res.end();
    });
    const cinemetaUrl = await listenOnEphemeralPort(mockCinemeta);

    const bridge = createBridgeServer(
      loadConfig({
        SECRET_TOKEN: "debrid-multi-secret-2026",
        STREAM_BACKEND: "debrid",
        STREAM_MODE: "proxy",
        TORRENT_ADDONS: debridUrl,
        SUBTITLE_ADDONS: debridUrl,
        ENABLE_OPENSUBTITLES_DIRECT: "false",
        ENABLE_SKIP_INTRO: "false",
        ENABLE_MEDIA_PROBE: "true",
        PREFERRED_AUDIO_LANG: "vie",
        JELLYFIN_CATALOG_URL: cinemetaUrl,
        JELLYFIN_FALLBACK_CATALOG_URL: cinemetaUrl,
        LOG_LEVEL: "silent",
      })
    );
    const bridgeUrl = await listenOnEphemeralPort(bridge);

    try {
      // Verify Anime MKV skipping 300 KB Attachments without SeekHead
      const animeProbed = await probeMediaUrl(`${animeUrl}/anime.mkv`, { timeoutMs: 2500 });
      assert.ok(animeProbed);
      assert.equal(animeProbed.audioTracks.length, 2);
      assert.deepEqual(
        animeProbed.audioTracks.map((a) => `${a.language}:${a.codec}`),
        ["jpn:flac", "eng:aac"]
      );

      // Verify 200 OK Range-ignoring server aborts cleanly without downloading full 50 MB
      const noRangeProbed = await probeMediaUrl(`${noRangeUrl}/norangemkv.mkv`, {
        timeoutMs: 2500,
        initialBytes: 262_144,
      });
      assert.ok(noRangeProbed);
      assert.equal(noRangeProbed.audioTracks.length, 2);
      assert.ok(
        bytesWrittenOn200 < 5 * 1024 * 1024,
        `Expected early abort well below 50 MB, wrote ${bytesWrittenOn200} bytes (closed=${sawServerCloseOn200})`
      );

      // Verify Debrid Detail page immediately returns real multi-audio tracks AND selects PREFERRED_AUDIO_LANG=vie!
      const auth = await (
        await fetch(`${bridgeUrl}/jf/Users/AuthenticateByName`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ Username: "admin", Pw: "debrid-multi-secret-2026" }),
        })
      ).json();
      const movieId = encodeImdbItemId("movie", "tt0133093");
      const detail = await (
        await fetch(`${bridgeUrl}/jf/Users/${auth.User.Id}/Items/${movieId}`, {
          headers: { Authorization: `MediaBrowser Token="${auth.AccessToken}"` },
        })
      ).json();

      const detailAudio = detail.MediaSources[0].MediaStreams.filter((s) => s.Type === "Audio");
      assert.equal(detailAudio.length, 2);
      assert.deepEqual(
        detailAudio.map((a) => `${a.Index}:${a.Language}:${a.Codec}:${a.Channels}`),
        ["1:eng:truehd:8", "2:vie:eac3:6"]
      );
      assert.equal(detail.MediaSources[0].DefaultAudioStreamIndex, 2);
    } finally {
      await Promise.all([
        closeServer(bridge),
        closeServer(animeSrv),
        closeServer(noRangeSrv),
        closeServer(debridCdn),
        closeServer(debridRedirect),
        closeServer(mockCinemeta),
      ]);
    }
  });
});
