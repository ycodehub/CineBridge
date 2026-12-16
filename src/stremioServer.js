/**
 * Pluggable Media Backend Client & transparent HTTP Range/HEAD proxy for CineBridge.
 *
 * Supports 3 streaming backends via `STREAM_BACKEND`:
 * 1. `stremio`    (Default) — self-hosted `stremio/server` (EngineFS)
 *    - `POST /:infoHash/create` -> `{ files, guessedFileIdx }`
 *    - `GET|HEAD /:infoHash/:idx/:filename?tr=tracker:...&tr=dht:...`
 * 2. `torrserver` — self-hosted `TorrServer MatriX` (`ghcr.io/yourok/torrserver`)
 *    - `GET /echo` (healthcheck)
 *    - `GET /stream/stat?link=<magnet>&stat` -> `{ file_stats: [{ id (1-based), path, length }] }`
 *    - `GET|HEAD /stream/:filename?link=<magnet>&index=<1-based>&play`
 * 3. `debrid`     — zero-torrent-engine HTTP Direct / Debrid streams (Real-Debrid, TorBox, etc.)
 *    - Transparently follows 301/302/307/308 redirects with Range (206) & HEAD support.
 */

import http from "node:http";
import https from "node:https";
import {
  INFO_HASH_RE,
  SingleFlightCache,
  matchBestFileIdx,
  normalizePeerSources,
  parseContentId,
  sanitizeStreamFilename,
} from "./utils.js";

const FORWARD_REQUEST_HEADERS = [
  "range",
  "if-range",
  "if-modified-since",
  "if-none-match",
  "accept",
  "user-agent",
  "enginefs-prio",
];

const FORWARD_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "content-disposition",
  "cache-control",
  "etag",
  "last-modified",
  "transfermode.dlna.org",
  "contentfeatures.dlna.org",
];

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function buildMagnetUri(infoHash, normalizedSources = []) {
  const hash = String(infoHash || "").toLowerCase();
  const params = [`xt=urn:btih:${hash}`];
  for (const src of Array.isArray(normalizedSources) ? normalizedSources : []) {
    if (typeof src !== "string") continue;
    const trimmed = src.trim();
    if (trimmed.startsWith("tracker:")) {
      const tr = trimmed.slice("tracker:".length).trim();
      if (tr) params.push(`tr=${encodeURIComponent(tr)}`);
    } else if (/^(udp|https?|wss?):\/\//i.test(trimmed)) {
      params.push(`tr=${encodeURIComponent(trimmed)}`);
    }
  }
  return `magnet:?${params.join("&")}`;
}

export class StremioServerClient {
  constructor(config, logger = console) {
    this.config = config;
    this.logger = logger;
    this.fileIdxCache = new SingleFlightCache(config.fileIdxCacheTtlMs, 1000);
    // Stores normalized peerSearch sources by infoHash so proxy URLs stay clean & short
    this.trackerCache = new SingleFlightCache(config.trackerCacheTtlMs || 21600000, 5000);
  }

  get backend() {
    return this.config.streamBackend || "stremio";
  }

  rememberSources(infoHash, sources) {
    const hash = String(infoHash || "").toLowerCase();
    if (!INFO_HASH_RE.test(hash)) return;
    const normalized = normalizePeerSources(
      hash,
      sources,
      this.config.maxTrackersPerStream,
      this.config.defaultTrackers
    );
    this.trackerCache.set(hash, normalized);
  }

  getRememberedSources(infoHash) {
    const hash = String(infoHash || "").toLowerCase();
    return this.trackerCache.get(hash) || [];
  }

  /**
   * Builds the upstream stream URL for the active backend (`stremio` or `torrserver`).
   * `fileIdx` is always 0-based (or `-1` for auto/largest file).
   */
  buildEngineStreamUrl(baseUrl, infoHash, fileIdx, sources = [], filename = "") {
    const hash = String(infoHash).toLowerCase();
    const idx = Number.isInteger(fileIdx) ? fileIdx : -1;
    const safeName = sanitizeStreamFilename(filename);
    const normalizedSources = normalizePeerSources(
      hash,
      sources,
      this.config.maxTrackersPerStream,
      this.config.defaultTrackers
    );

    if (this.backend === "torrserver") {
      const targetBase = (baseUrl || this.config.torrserverUrl).replace(/\/+$/, "");
      const magnet = buildMagnetUri(hash, normalizedSources);
      const url = new URL(`${targetBase}/stream/${encodeURIComponent(safeName)}`);
      url.searchParams.set("link", magnet);
      // TorrServer uses 1-based file index (`index=1` corresponds to 0-based `fileIdx=0`)
      url.searchParams.set("index", String(idx >= 0 ? idx + 1 : 1));
      url.searchParams.set("play", "");
      return url.toString();
    }

    const targetBase = (baseUrl || this.config.stremioInternalUrl).replace(/\/+$/, "");
    const url = new URL(`${targetBase}/${hash}/${idx}/${encodeURIComponent(safeName)}`);
    for (const src of normalizedSources) {
      url.searchParams.append("tr", src);
    }
    return url.toString();
  }

  getInternalBaseUrl() {
    return this.backend === "torrserver"
      ? this.config.torrserverUrl
      : this.config.stremioInternalUrl;
  }

  getPublicBaseUrl() {
    return this.backend === "torrserver"
      ? this.config.torrserverPublicUrl
      : this.config.stremioPublicUrl;
  }

  getBackendAuthHeaders() {
    if (this.backend === "torrserver" && this.config.torrserverAuthHeader) {
      return { authorization: this.config.torrserverAuthHeader };
    }
    return {};
  }

  /**
   * Lazily resolves the exact 0-based `fileIdx` and filename inside a torrent (especially season packs)
   * using either Stremio EngineFS (`POST /:hash/create`) or TorrServer (`GET /stream/stat?link=...&stat`).
   */
  async resolveFileIdx({ infoHash, type, id, sources = [], filenameHint = "" }) {
    const hash = String(infoHash || "").toLowerCase();
    if (!INFO_HASH_RE.test(hash)) {
      throw new Error(`Invalid infoHash: ${infoHash}`);
    }

    const parsed = parseContentId(type, id);
    const cacheKey = `${this.backend}|${hash}|${type}|${parsed.rawId}|${filenameHint}`;

    return this.fileIdxCache.getOrLoad(cacheKey, async () => {
      const peerSources = normalizePeerSources(
        hash,
        sources,
        this.config.maxTrackersPerStream,
        this.config.defaultTrackers
      );

      if (this.backend === "torrserver") {
        const magnet = buildMagnetUri(hash, peerSources);
        const statUrl = new URL(`${this.config.torrserverUrl}/stream/stat`);
        statUrl.searchParams.set("link", magnet);
        statUrl.searchParams.set("stat", "");

        const response = await fetch(statUrl.toString(), {
          method: "GET",
          headers: {
            accept: "application/json",
            ...this.getBackendAuthHeaders(),
          },
          signal: AbortSignal.timeout(this.config.createTimeoutMs),
        });

        if (!response.ok) {
          throw new Error(`TorrServer /stream?stat failed with HTTP ${response.status}`);
        }

        const data = await response.json();
        const stats = Array.isArray(data?.file_stats) ? data.file_stats : [];
        const files = stats.map((f) => {
          const p = String(f?.path || "");
          return {
            id: Number(f?.id),
            name: p.split(/[\\/]/).pop() || p,
            path: p,
            length: Number(f?.length || 0),
          };
        });

        let matchedIdx = matchBestFileIdx(files, {
          season: parsed.season,
          episode: parsed.episode,
          filenameHint,
        });
        if (matchedIdx < 0) matchedIdx = 0;

        const chosen = files[matchedIdx];
        // Convert TorrServer 1-based `file_stats[].id` back to 0-based `fileIdx`
        const zeroBasedIdx =
          Number.isInteger(chosen?.id) && chosen.id >= 1 ? chosen.id - 1 : matchedIdx;

        return {
          fileIdx: zeroBasedIdx,
          filename: chosen?.name || filenameHint || "stream.mkv",
          length: chosen?.length || null,
        };
      }

      // Default backend: Stremio Server (`POST /:hash/create`)
      const body = {
        peerSearch: {
          min: 40,
          max: 200,
          sources: peerSources,
        },
        guessFileIdx:
          parsed.season !== null && parsed.episode !== null
            ? { season: parsed.season, episode: parsed.episode }
            : {},
      };

      if (filenameHint) {
        const escaped = filenameHint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        body.fileMustInclude = [escaped];
      }

      const createUrl = `${this.config.stremioInternalUrl}/${hash}/create`;
      const response = await fetch(createUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.createTimeoutMs),
      });

      if (!response.ok) {
        throw new Error(`stremio-server /create failed with HTTP ${response.status}`);
      }

      const data = await response.json();
      const files = Array.isArray(data?.files) ? data.files : [];

      let resolvedIdx = Number.isInteger(data?.guessedFileIdx) ? data.guessedFileIdx : -1;

      if (resolvedIdx < 0 || resolvedIdx >= files.length) {
        resolvedIdx = matchBestFileIdx(files, {
          season: parsed.season,
          episode: parsed.episode,
          filenameHint,
        });
      } else if (parsed.season !== null && parsed.episode !== null && files.length > 1) {
        const pickedPath = String(files[resolvedIdx]?.path || files[resolvedIdx]?.name || "");
        const epRegex = new RegExp(
          `(?:s0?${parsed.season}[\\s._-]*e0?${parsed.episode}|0?${parsed.season}x0?${parsed.episode})(?![0-9])`,
          "i"
        );
        if (!epRegex.test(pickedPath)) {
          const betterIdx = matchBestFileIdx(files, {
            season: parsed.season,
            episode: parsed.episode,
            filenameHint,
          });
          if (betterIdx >= 0) resolvedIdx = betterIdx;
        }
      }

      if (resolvedIdx < 0) resolvedIdx = 0;

      const resolvedFile = files[resolvedIdx];
      const resolvedName = resolvedFile?.name || filenameHint || "stream.mkv";

      return {
        fileIdx: resolvedIdx,
        filename: resolvedName,
        length: resolvedFile?.length || null,
      };
    });
  }

  /**
   * Transparently proxies HTTP GET/HEAD + Range (206) streams from Stremio Server,
   * TorrServer, or Debrid HTTPS URLs (following up to 5 redirects) with instant abort cleanup.
   *
   * Optionally accepts `onInitialBytes(buffer, totalSize)` to passively sniff the first
   * `sniffBytes` when the stream begins at byte 0 (zero latency / zero extra upstream requests).
   */
  proxyStream(
    req,
    res,
    targetUrl,
    { extraHeaders = {}, maxRedirects = 5, onInitialBytes = null, sniffBytes = 262_144 } = {}
  ) {
    return new Promise((resolve, reject) => {
      let currentReq = null;
      let settled = false;

      const finish = (err = null) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      const cleanup = () => {
        if (currentReq && !currentReq.destroyed) {
          currentReq.destroy();
        }
        finish();
      };

      req.once("aborted", cleanup);
      res.once("close", () => {
        if (!res.writableEnded) cleanup();
      });

      const doRequest = (urlStr, redirectsLeft, sendExtraHeaders) => {
        const parsedTarget = new URL(urlStr);
        const client = parsedTarget.protocol === "https:" ? https : http;

        const headers = sendExtraHeaders ? { ...extraHeaders } : {};
        for (const name of FORWARD_REQUEST_HEADERS) {
          if (req.headers[name] !== undefined) {
            headers[name] = req.headers[name];
          }
        }

        currentReq = client.request(
          {
            protocol: parsedTarget.protocol,
            hostname: parsedTarget.hostname,
            port: parsedTarget.port || (parsedTarget.protocol === "https:" ? 443 : 80),
            path: `${parsedTarget.pathname}${parsedTarget.search}`,
            method: req.method === "HEAD" ? "HEAD" : "GET",
            headers,
          },
          (upstreamRes) => {
            const status = upstreamRes.statusCode || 200;

            // Follow upstream redirects cleanly (essential for Debrid / CDN stream URLs)
            if (
              REDIRECT_STATUSES.has(status) &&
              upstreamRes.headers.location &&
              redirectsLeft > 0
            ) {
              upstreamRes.resume();
              try {
                const nextUrl = new URL(upstreamRes.headers.location, parsedTarget).toString();
                const sameOrigin = new URL(nextUrl).origin === parsedTarget.origin;
                doRequest(nextUrl, redirectsLeft - 1, sameOrigin && sendExtraHeaders);
              } catch (err) {
                finish(err);
              }
              return;
            }

            const outHeaders = {
              "access-control-allow-origin": "*",
              "access-control-expose-headers":
                "Content-Length, Content-Range, Accept-Ranges, Content-Disposition",
              // Disable Reverse Proxy buffering (Nginx / Synology DSM / Caddy) for zero-delay seeking
              "x-accel-buffering": "no",
            };

            for (const name of FORWARD_RESPONSE_HEADERS) {
              if (upstreamRes.headers[name] !== undefined) {
                outHeaders[name] = upstreamRes.headers[name];
              }
            }

            if (!outHeaders["accept-ranges"]) {
              outHeaders["accept-ranges"] = "bytes";
            }

            res.writeHead(status, outHeaders);

            if (req.method === "HEAD") {
              upstreamRes.resume();
              res.end();
              finish();
              return;
            }

            // Passive non-blocking sniff of initial container header bytes when starting at byte 0
            if (typeof onInitialBytes === "function") {
              const contentRange = String(upstreamRes.headers["content-range"] || "");
              const startsAtZero =
                status === 200 || (status === 206 && /^bytes\s+0-/i.test(contentRange));
              if (startsAtZero) {
                const totalMatch = /bytes\s+\d+-\d+\/(\d+)/i.exec(contentRange);
                const totalSize = totalMatch
                  ? Number.parseInt(totalMatch[1], 10)
                  : Number.parseInt(upstreamRes.headers["content-length"] || "", 10) || null;
                const sniffChunks = [];
                let sniffCollected = 0;
                let sniffDone = false;

                const emitSniff = () => {
                  if (sniffDone) return;
                  sniffDone = true;
                  if (sniffCollected >= 12) {
                    try {
                      onInitialBytes(Buffer.concat(sniffChunks, sniffCollected), totalSize);
                    } catch {
                      // Passive sniff must never disrupt active video playback
                    }
                  }
                  sniffChunks.length = 0;
                };

                upstreamRes.on("data", (chunk) => {
                  if (sniffDone) return;
                  const need = sniffBytes - sniffCollected;
                  if (need <= 0) {
                    emitSniff();
                    return;
                  }
                  if (chunk.length >= need) {
                    sniffChunks.push(Buffer.from(chunk.subarray(0, need)));
                    sniffCollected += need;
                    emitSniff();
                  } else {
                    sniffChunks.push(Buffer.from(chunk));
                    sniffCollected += chunk.length;
                  }
                });
                upstreamRes.once("end", emitSniff);
              }
            }

            upstreamRes.on("error", (err) => {
              if (!res.writableEnded) res.destroy(err);
              finish();
            });

            upstreamRes.pipe(res);
            res.once("finish", () => finish());
          }
        );

        currentReq.on("error", (err) => {
          if (req.aborted || res.destroyed) {
            finish();
            return;
          }
          finish(err);
        });

        currentReq.end();
      };

      doRequest(targetUrl, maxRedirects, true);
    });
  }

  clearCaches() {
    this.fileIdxCache.store.clear();
  }

  /**
   * Detailed backend connectivity test supporting either the active live config
   * or an unsaved candidate override from `/configure`.
   */
  async testBackend(override = null) {
    const cfg = override && typeof override === "object" ? { ...this.config, ...override } : this.config;
    const backend = cfg.streamBackend || "stremio";
    const startedAt = Date.now();

    if (backend === "debrid") {
      const addons = Array.isArray(cfg.torrentAddons) ? cfg.torrentAddons : [];
      if (addons.length === 0) {
        return {
          type: "debrid",
          reachable: false,
          status: 0,
          latencyMs: 0,
          detail: "",
          error: "No Debrid addon URL configured",
        };
      }
      const firstBase = String(addons[0]).replace(/\/+$/, "");
      try {
        const res = await fetch(`${firstBase}/manifest.json`, {
          headers: { accept: "application/json", "user-agent": cfg.userAgent || "CineBridge" },
          signal: AbortSignal.timeout(4000),
        });
        const latencyMs = Date.now() - startedAt;
        if (!res.ok) {
          return {
            type: "debrid",
            reachable: false,
            status: res.status,
            latencyMs,
            detail: "",
            error: `HTTP ${res.status}`,
          };
        }
        const manifest = await res.json().catch(() => ({}));
        return {
          type: "debrid",
          reachable: true,
          status: res.status,
          latencyMs,
          detail: `${manifest?.name || "Debrid Addon"} (${addons.length} addon${addons.length > 1 ? "s" : ""})`,
          error: null,
        };
      } catch (err) {
        return {
          type: "debrid",
          reachable: false,
          status: 0,
          latencyMs: Date.now() - startedAt,
          detail: "",
          error: err?.message || "Connection failed",
        };
      }
    }

    if (backend === "torrserver") {
      const base = String(cfg.torrserverUrl || "http://torrserver:8090").replace(/\/+$/, "");
      const headers = {};
      if (cfg.torrserverAuthHeader) {
        headers.authorization = cfg.torrserverAuthHeader;
      } else if (cfg.torrserverUsername || cfg.torrserverPassword) {
        headers.authorization = `Basic ${Buffer.from(
          `${cfg.torrserverUsername || ""}:${cfg.torrserverPassword || ""}`,
          "utf8"
        ).toString("base64")}`;
      }
      try {
        const res = await fetch(`${base}/echo`, {
          headers,
          signal: AbortSignal.timeout(3500),
        });
        const latencyMs = Date.now() - startedAt;
        if (!res.ok) {
          return {
            type: "torrserver",
            reachable: false,
            status: res.status,
            latencyMs,
            detail: "",
            error: `HTTP ${res.status}`,
          };
        }
        const txt = (await res.text().catch(() => "")).trim().slice(0, 64);
        return {
          type: "torrserver",
          reachable: true,
          status: res.status,
          latencyMs,
          detail: txt || "TorrServer",
          error: null,
        };
      } catch (err) {
        return {
          type: "torrserver",
          reachable: false,
          status: 0,
          latencyMs: Date.now() - startedAt,
          detail: "",
          error: err?.message || "Connection failed",
        };
      }
    }

    // Default: Stremio Server (`GET /stats.json`)
    const base = String(cfg.stremioInternalUrl || "http://stremio-server:11470").replace(/\/+$/, "");
    try {
      const res = await fetch(`${base}/stats.json`, {
        signal: AbortSignal.timeout(3500),
      });
      const latencyMs = Date.now() - startedAt;
      if (!res.ok) {
        return {
          type: "stremio",
          reachable: false,
          status: res.status,
          latencyMs,
          detail: "",
          error: `HTTP ${res.status}`,
        };
      }
      const data = await res.json().catch(() => ({}));
      return {
        type: "stremio",
        reachable: true,
        status: res.status,
        latencyMs,
        detail: data?.serverVersion ? `EngineFS ${data.serverVersion}` : "Stremio Server",
        error: null,
      };
    } catch (err) {
      return {
        type: "stremio",
        reachable: false,
        status: 0,
        latencyMs: Date.now() - startedAt,
        detail: "",
        error: err?.message || "Connection failed",
      };
    }
  }

  /**
   * Lightweight health check against the configured backend.
   */
  async ping() {
    if (this.backend === "debrid") return true;
    try {
      const url =
        this.backend === "torrserver"
          ? `${this.config.torrserverUrl}/echo`
          : `${this.config.stremioInternalUrl}/stats.json`;
      const res = await fetch(url, {
        headers: this.getBackendAuthHeaders(),
        signal: AbortSignal.timeout(3000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

export { StremioServerClient as MediaBackendClient };
