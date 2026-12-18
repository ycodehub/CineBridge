/**
 * HTTP Server implementing the Stremio Addon Protocol middleware (v2.0) for NAS + iOS.
 *
 * Endpoints (all protected behind `/<SECRET_TOKEN>`):
 *   GET  /health                                                                   (Docker healthcheck, no secrets)
 *   GET  /:token(/cfg:...)/configure                                               (Interactive Web Configuration UI)
 *   GET  /:token(/cfg:...)/manifest.json                                           (Stremio addon manifest)
 *   GET  /:token(/cfg:...)/stream/:type/:id(/:extra).json                          (Filtered & sorted HTTPS streams)
 *   GET  /:token(/cfg:...)/subtitles/:type/:id(/:extra).json                       (Clean multi-source vie/eng subtitles)
 *   GET|HEAD /:token/play/:type/:id/:infoHash/:idx(/:filename)                     (Lazy fileIdx resolver + HTTP Range proxy/307)
 *   GET  /:token(/cfg:...)/catalog/:type/:id(/:extra).json                         (Optional, when ENABLE_CATALOG_PROXY=true)
 *   GET  /:token(/cfg:...)/meta/:type/:id.json                                     (Optional, when ENABLE_CATALOG_PROXY=true)
 */

import http from "node:http";
import { pathToFileURL } from "node:url";
import { APP_NAME, APP_VERSION, loadConfig, normalizeAddonBaseUrl } from "./config.js";
import { CINEBRIDGE_LOGO_SVG } from "./brand.js";
import { buildManifest } from "./manifest.js";
import { StremioServerClient } from "./stremioServer.js";
import { UpstreamAggregator } from "./upstream.js";
import { CatalogProxy } from "./catalogProxy.js";
import { JellyfinRouter } from "./jellyfin/router.js";
import {
  getServerSettings,
  loadPersistedDefaults,
  parseConfigSegment,
  savePersistedDefaults,
  validateAndNormalizeServerSettings,
} from "./presets.js";
import { probeCatalogAddons, runSetupDiagnostics } from "./diagnostics.js";
import { renderConfigurePage } from "./configurePage.js";
import {
  INFO_HASH_RE,
  normalizePeerSources,
  redactToken,
  resolveAddonPublicBase,
  verifySecretToken,
} from "./utils.js";

function sendCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Origin, X-Requested-With, Content-Type, Accept, Range, If-Range"
  );
  res.setHeader(
    "Access-Control-Expose-Headers",
    "Content-Length, Content-Range, Accept-Ranges, Content-Disposition"
  );
}

function readJsonBody(req, maxBytes = 65_536) {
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

function sendJson(req, res, statusCode, payload, cacheControl = "no-store") {
  sendCorsHeaders(res);
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": cacheControl,
  });
  if (req.method === "HEAD") {
    res.end();
  } else {
    res.end(body);
  }
}

function sendHtml(req, res, statusCode, html) {
  sendCorsHeaders(res);
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
  });
  if (req.method === "HEAD") {
    res.end();
  } else {
    res.end(html);
  }
}

function sendSrt(req, res, statusCode, srtText) {
  sendCorsHeaders(res);
  const body = Buffer.from(srtText, "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/x-subrip; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "public, max-age=3600",
  });
  if (req.method === "HEAD") {
    res.end();
  } else {
    res.end(body);
  }
}

function sendNotFound(req, res) {
  sendJson(req, res, 404, { error: "Not found" });
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function createBridgeServer(config, deps = {}) {
  const logger = deps.logger || console;
  // Restore any defaults previously saved via `/<SECRET_TOKEN>/configure`
  loadPersistedDefaults(config, logger);
  const stremioClient = deps.stremioClient || new StremioServerClient(config, logger);
  const upstream = deps.upstream || new UpstreamAggregator(config, logger);
  const catalogProxy = deps.catalogProxy || new CatalogProxy(config, logger);
  const jellyfinRouter =
    deps.jellyfinRouter ||
    (config.enableJellyfinApi
      ? new JellyfinRouter(config, { stremioClient, upstream, logger })
      : null);

  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    try {
      sendCorsHeaders(res);

      if (req.method === "OPTIONS") {
        res.writeHead(204, { "Access-Control-Max-Age": "86400" });
        res.end();
        return;
      }

      const parsedUrl = new URL(req.url || "/", "http://localhost");
      const pathname = parsedUrl.pathname;
      const segments = pathname.split("/").filter(Boolean);

      // Built-in Jellyfin 10.10 Virtual Server branch (`/jf/...` or root `/Videos/...` fallback for RFC3986 relative URLs)
      if (
        jellyfinRouter &&
        segments.length >= 1 &&
        (segments[0].toLowerCase() === "jf" ||
          segments[0].toLowerCase() === "videos")
      ) {
        const restSegments =
          segments[0].toLowerCase() === "jf" ? segments.slice(1) : segments;
        await jellyfinRouter.handle(req, res, { parsedUrl, restSegments });
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") {
        sendJson(req, res, 405, { error: "Method not allowed" });
        return;
      }

      // Public brand logo & favicon SVG (for manifest icon & browser UI)
      if (pathname === "/logo.svg" || pathname === "/favicon.svg") {
        sendCorsHeaders(res);
        const body = Buffer.from(CINEBRIDGE_LOGO_SVG, "utf8");
        res.writeHead(200, {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Content-Length": body.length,
          "Cache-Control": "public, max-age=86400",
        });
        if (req.method === "HEAD") res.end();
        else res.end(body);
        return;
      }

      // Public Docker healthcheck (reveals no secret or upstream URLs)
      if (pathname === "/health") {
        const backendAlive = await stremioClient.ping();
        sendJson(req, res, 200, {
          status: "ok",
          brand: APP_NAME,
          version: APP_VERSION,
          backend: config.streamBackend,
          mode: config.streamMode,
          jellyfinApiEnabled: Boolean(jellyfinRouter),
          dataDirConfigured: Boolean(config.jellyfinDataDir),
          backendReachable: backendAlive,
          stremioServerReachable: backendAlive,
        });
        return;
      }

      // Every Stremio addon route MUST begin with /<SECRET_TOKEN>/...
      if (segments.length < 1) {
        sendNotFound(req, res);
        return;
      }

      const providedToken = safeDecode(segments[0]);
      if (!verifySecretToken(providedToken, config.secretToken)) {
        sendNotFound(req, res);
        return;
      }

      // Redirect bare `/<SECRET_TOKEN>` -> `/<SECRET_TOKEN>/configure` for convenience
      if (segments.length === 1) {
        res.writeHead(302, { Location: `/${encodeURIComponent(config.secretToken)}/configure` });
        res.end();
        return;
      }

      // Optional per-URL user configuration segment: `/<SECRET_TOKEN>/cfg:<params>/...`
      let rest = segments.slice(1);
      let configMeta = parseConfigSegment("", config);
      if (rest[0] && safeDecode(rest[0]).startsWith("cfg:")) {
        configMeta = parseConfigSegment(safeDecode(rest[0]), config);
        rest = rest.slice(1);
      }

      const { prefs } = configMeta;

      // 0a. Live-Save Default Config & Server Settings: POST /:token/api/save-defaults
      if (req.method === "POST" && rest.length === 2 && rest[0] === "api" && rest[1] === "save-defaults") {
        const body = await readJsonBody(req);
        const cfgSeg = typeof body?.cfgSegment === "string" ? body.cfgSegment : "";
        if (cfgSeg && !cfgSeg.startsWith("cfg:")) {
          sendJson(req, res, 400, { ok: false, error: "Invalid cfgSegment" });
          return;
        }
        let validatedServer = null;
        if (body?.serverSettings && typeof body.serverSettings === "object") {
          const checked = validateAndNormalizeServerSettings(body.serverSettings, config);
          if (!checked.ok) {
            sendJson(req, res, 400, {
              ok: false,
              error: checked.errors[0] || "Invalid server settings",
              errors: checked.errors,
            });
            return;
          }
          validatedServer = checked.settings;
        }
        if (!cfgSeg && !validatedServer) {
          sendJson(req, res, 400, { ok: false, error: "Missing cfgSegment or serverSettings" });
          return;
        }

        const parsed = cfgSeg
          ? parseConfigSegment(cfgSeg, config)
          : parseConfigSegment("", config);
        const saved = savePersistedDefaults(
          config,
          parsed.prefs,
          cfgSeg || "",
          logger,
          validatedServer
        );
        const flags = saved.changeFlags || {};

        // Invalidate caches so both Stremio and Swiftfin adopt changes immediately with zero restart
        jellyfinRouter?.clearResolvedCaches?.(flags);
        if (flags.catalogChanged) catalogProxy?.clearCache?.();
        if (flags.backendChanged) stremioClient?.clearCaches?.();
        if (flags.addonsChanged || flags.backendChanged) upstream?.clearCaches?.();

        const addonPublicBase = resolveAddonPublicBase(req, config);
        const diagnostics = await runSetupDiagnostics({
          config,
          prefs: parsed.prefs,
          stremioClient,
          addonPublicBase,
          probeNetwork: body?.probeNetwork !== false,
        });

        if (config.logLevel !== "silent") {
          logger.info?.(
            `[config] live defaults updated (disk=${saved.persistedToDisk}, backend=${config.streamBackend}/${config.streamMode}, catalog=${config.jellyfinCatalogUrl}, sort=${parsed.prefs.sortBy})`
          );
        }
        sendJson(req, res, 200, {
          ok: true,
          persistedToDisk: Boolean(saved.persistedToDisk),
          diskError: saved.error || null,
          prefs: parsed.prefs,
          serverSettings: getServerSettings(config),
          diagnostics,
        });
        return;
      }

      // 0b. Live Setup Diagnostics: GET /:token/api/diagnostics
      if (req.method === "GET" && rest.length === 2 && rest[0] === "api" && rest[1] === "diagnostics") {
        const addonPublicBase = resolveAddonPublicBase(req, config);
        const probeNetwork = parsedUrl.searchParams.get("probe") !== "0";
        const diagnostics = await runSetupDiagnostics({
          config,
          prefs,
          stremioClient,
          addonPublicBase,
          probeNetwork,
        });
        sendJson(req, res, 200, {
          ok: true,
          ...diagnostics,
          serverSettings: getServerSettings(config),
        });
        return;
      }

      // 0c. Live Connection Tester (Backend or Catalog) before saving: POST /:token/api/test-backend
      if (req.method === "POST" && rest.length === 2 && rest[0] === "api" && rest[1] === "test-backend") {
        const body = await readJsonBody(req);
        if (body?.target === "catalog") {
          const rawSource =
            body?.catalogUrls !== undefined ? body.catalogUrls : body?.catalogUrl;
          const rawList = Array.isArray(rawSource)
            ? rawSource
            : String(rawSource || "")
                .split(/[\r\n,]+/)
                .map((s) => s.trim())
                .filter(Boolean);
          const urls = [];
          for (const entry of rawList.slice(0, 6)) {
            try {
              urls.push(normalizeAddonBaseUrl(entry));
            } catch {
              sendJson(req, res, 400, { ok: false, error: `Invalid Catalog URL: "${entry}"` });
              return;
            }
          }
          const effectiveUrls =
            urls.length > 0
              ? urls
              : config.jellyfinCatalogUrls || [config.jellyfinCatalogUrl];
          const result = await probeCatalogAddons(effectiveUrls, config.userAgent);
          sendJson(req, res, 200, { ok: result.reachable, result });
          return;
        }

        const checked = validateAndNormalizeServerSettings(body?.serverSettings || {}, config);
        if (!checked.ok) {
          sendJson(req, res, 400, {
            ok: false,
            error: checked.errors[0] || "Invalid backend settings",
            errors: checked.errors,
          });
          return;
        }
        const candidate = checked.settings;
        const authHeader =
          candidate.torrserverUsername || candidate.torrserverPassword
            ? `Basic ${Buffer.from(
                `${candidate.torrserverUsername || ""}:${candidate.torrserverPassword || ""}`,
                "utf8"
              ).toString("base64")}`
            : "";
        const result = await stremioClient.testBackend({
          ...candidate,
          torrserverAuthHeader: authHeader,
        });
        sendJson(req, res, 200, { ok: result.reachable, result });
        return;
      }

      // 0d. Jellyfin Multi-Profile Management API: GET|POST /:token/api/profiles
      if (rest.length === 2 && rest[0] === "api" && rest[1] === "profiles") {
        if (!jellyfinRouter) {
          sendJson(req, res, 404, { ok: false, error: "Jellyfin Virtual Server is disabled" });
          return;
        }
        if (req.method === "GET") {
          sendJson(req, res, 200, {
            ok: true,
            allowAutoProfiles: config.jellyfinAllowAutoProfiles !== false,
            showPublicUsers: Boolean(config.jellyfinShowPublicUsers),
            maxProfiles: Number(config.jellyfinMaxProfiles) || 25,
            profiles: jellyfinRouter.listProfiles(),
          });
          return;
        }
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const action = String(body?.action || "").trim().toLowerCase();
          if (action === "create") {
            const created = jellyfinRouter.createProfileByAdmin(body?.username);
            if (!created.ok) {
              sendJson(req, res, 400, created);
              return;
            }
            sendJson(req, res, 200, { ok: true, profiles: jellyfinRouter.listProfiles() });
            return;
          }
          if (action === "reset-password") {
            const resReset = jellyfinRouter.resetProfilePasswordByAdmin(body?.userId);
            if (!resReset.ok) {
              sendJson(req, res, 400, resReset);
              return;
            }
            sendJson(req, res, 200, { ok: true, profiles: jellyfinRouter.listProfiles() });
            return;
          }
          if (action === "delete") {
            const resDel = jellyfinRouter.deleteProfileByAdmin(body?.userId);
            if (!resDel.ok) {
              sendJson(req, res, 400, resDel);
              return;
            }
            sendJson(req, res, 200, { ok: true, profiles: jellyfinRouter.listProfiles() });
            return;
          }
          sendJson(req, res, 400, { ok: false, error: "Unknown profile action" });
          return;
        }
      }

      if (req.method === "POST") {
        sendJson(req, res, 405, { error: "Method not allowed" });
        return;
      }

      // 0. Interactive Configuration UI: /:token(/cfg:...)/configure
      if (rest.length === 1 && rest[0] === "configure") {
        const addonPublicBase = resolveAddonPublicBase(req, config);
        const initialDiagnostics = await runSetupDiagnostics({
          config,
          prefs,
          stremioClient,
          addonPublicBase,
          probeNetwork: false,
        });
        const html = renderConfigurePage({
          config,
          prefs,
          serverSettings: getServerSettings(config),
          initialDiagnostics,
          addonPublicBase,
          secretToken: config.secretToken,
          upstreamHealth: upstream.getHealthSnapshot(),
          profiles: jellyfinRouter ? jellyfinRouter.listProfiles() : [],
        });
        sendHtml(req, res, 200, html);
        return;
      }

      // 1. Manifest: /:token(/cfg:...)/manifest.json
      if (rest.length === 1 && rest[0] === "manifest.json") {
        const addonPublicBase = resolveAddonPublicBase(req, config);
        const manifest = await buildManifest(config, catalogProxy, {
          ...configMeta,
          addonPublicBase,
        });
        if (config.logLevel !== "silent") {
          const ua = String(req.headers["user-agent"] || "-").slice(0, 60);
          logger.info?.(
            `[manifest] served (custom=${configMeta.hasCustomConfig}, ua="${ua}")`
          );
        }
        sendJson(req, res, 200, manifest, "public, max-age=300");
        return;
      }

      // 2. Stream: /:token(/cfg:...)/stream/:type/:id(/:extra).json
      if (
        (rest.length === 3 || rest.length === 4) &&
        rest[0] === "stream" &&
        rest[rest.length - 1].endsWith(".json")
      ) {
        const type = safeDecode(rest[1]);
        const rawId =
          rest.length === 3
            ? safeDecode(rest[2].slice(0, -".json".length))
            : safeDecode(rest[2]);
        const addonPublicBase = resolveAddonPublicBase(req, config);

        // Run torrent scrapers and subtitle scrapers in parallel with bounded budgets
        // so slow subtitle providers NEVER delay stream delivery.
        const [entries, allSubtitles] = await Promise.all([
          upstream.fetchTorrentStreams(type, rawId, prefs),
          prefs.embedSubtitles
            ? upstream.fetchMergedSubtitles(type, rawId, "", prefs, {
                budgetMs: config.subtitleEmbedBudgetMs,
                addonPublicBase,
              })
            : Promise.resolve([]),
        ]);

        const hasVietsub = allSubtitles.some((s) => s._isoLang === "vie");
        const embeddedSubtitles = upstream.pickEmbeddedSubtitles(allSubtitles, prefs);
        const streams = upstream.transformStreams({
          entries,
          type,
          rawId,
          addonPublicBase,
          stremioClient,
          embeddedSubtitles,
          hasVietsub,
          prefs,
        });

        if (config.logLevel !== "silent") {
          const ua = String(req.headers["user-agent"] || "-").slice(0, 60);
          logger.info?.(
            `[stream] ${type}/${rawId} -> ${streams.length} streams (from ${entries.length} raw), ${embeddedSubtitles.length} embedded subs, sort=${prefs.sortBy} (${Date.now() - startedAt}ms, ua="${ua}")`
          );
        }

        sendJson(req, res, 200, { streams }, "public, max-age=60");
        return;
      }

      // 3. Subtitles: /:token(/cfg:...)/subtitles/:type/:id(/:extra).json
      if (
        (rest.length === 3 || rest.length === 4) &&
        rest[0] === "subtitles" &&
        rest[rest.length - 1].endsWith(".json")
      ) {
        const type = safeDecode(rest[1]);
        const rawId =
          rest.length === 3
            ? safeDecode(rest[2].slice(0, -".json".length))
            : safeDecode(rest[2]);
        const rawExtra =
          rest.length === 4 ? rest[3].slice(0, -".json".length) : "";
        const addonPublicBase = resolveAddonPublicBase(req, config);

        const rawSubs = await upstream.fetchMergedSubtitles(type, rawId, rawExtra, prefs, {
          addonPublicBase,
        });
        const subtitles = upstream.toPublicSubtitles(rawSubs);

        if (config.logLevel !== "silent") {
          logger.info?.(
            `[subtitles] ${type}/${rawId} -> ${subtitles.length} subs (${Date.now() - startedAt}ms)`
          );
        }

        sendJson(req, res, 200, { subtitles }, "public, max-age=300");
        return;
      }

      // 3a. Clean Normalized Single Subtitle Proxy: /:token/sub/:subKey.srt
      if (rest.length === 2 && rest[0] === "sub" && rest[1].endsWith(".srt")) {
        const subKey = safeDecode(rest[1].slice(0, -".srt".length));
        if (!/^[a-f0-9]{16}$/i.test(subKey)) {
          sendNotFound(req, res);
          return;
        }

        const cleanSrt = await upstream.getCleanSingleSrt(subKey);
        if (!cleanSrt) {
          sendNotFound(req, res);
          return;
        }

        if (config.logLevel !== "silent") {
          logger.info?.(
            `[sub-proxy] served ${subKey}.srt (${Buffer.byteLength(cleanSrt, "utf8")} bytes, ${Date.now() - startedAt}ms)`
          );
        }

        sendSrt(req, res, 200, cleanSrt);
        return;
      }

      // 3b. On-demand Bilingual Merged SRT: /:token/bilingual/:mergeKey.srt
      if (rest.length === 2 && rest[0] === "bilingual" && rest[1].endsWith(".srt")) {
        const mergeKey = safeDecode(rest[1].slice(0, -".srt".length));
        if (!/^[a-f0-9]{16}$/i.test(mergeKey)) {
          sendNotFound(req, res);
          return;
        }

        const mergedSrt = await upstream.getMergedBilingualSrt(mergeKey);
        if (!mergedSrt) {
          sendNotFound(req, res);
          return;
        }

        if (config.logLevel !== "silent") {
          logger.info?.(
            `[bilingual] served ${mergeKey}.srt (${Buffer.byteLength(mergedSrt, "utf8")} bytes, ${Date.now() - startedAt}ms)`
          );
        }

        sendSrt(req, res, 200, mergedSrt);
        return;
      }

      // 4. Play / Lazy-Resolve Endpoint:
      //    /:token/play/:type/:id/:infoHash/:idx(/:filename)
      if (rest.length >= 5 && rest[0] === "play") {
        const type = safeDecode(rest[1]);
        const rawId = safeDecode(rest[2]);
        const infoHash = safeDecode(rest[3]).toLowerCase();
        const rawIdx = safeDecode(rest[4]);
        const rawFilename = rest[5] ? safeDecode(rest[5]) : "";

        if (!INFO_HASH_RE.test(infoHash)) {
          sendJson(req, res, 400, { error: "Invalid infoHash" });
          return;
        }

        const queryTrackers = parsedUrl.searchParams.getAll("tr");
        const rememberedTrackers = stremioClient.getRememberedSources(infoHash);
        const combinedTrackers =
          queryTrackers.length > 0 ? queryTrackers : rememberedTrackers;
        const filenameHint = parsedUrl.searchParams.get("fn") || "";
        const normalizedSources = normalizePeerSources(
          infoHash,
          combinedTrackers,
          config.maxTrackersPerStream,
          config.defaultTrackers
        );

        let fileIdx;
        let finalFilename = rawFilename || filenameHint;

        if (rawIdx === "auto" || rawIdx === "-1") {
          if (type === "movie" && !filenameHint && stremioClient.backend === "stremio") {
            fileIdx = -1;
          } else {
            const resolved = await stremioClient.resolveFileIdx({
              infoHash,
              type,
              id: rawId,
              sources: normalizedSources,
              filenameHint,
            });
            fileIdx = resolved.fileIdx;
            finalFilename = resolved.filename || finalFilename;
          }
        } else {
          const parsedIdx = Number.parseInt(rawIdx, 10);
          if (!Number.isInteger(parsedIdx) || parsedIdx < 0) {
            sendJson(req, res, 400, { error: "Invalid fileIdx" });
            return;
          }
          fileIdx = parsedIdx;
        }

        if (config.streamMode === "direct") {
          const directUrl = stremioClient.buildEngineStreamUrl(
            stremioClient.getPublicBaseUrl(),
            infoHash,
            fileIdx,
            normalizedSources,
            finalFilename
          );
          res.writeHead(307, {
            Location: directUrl,
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }

        if (config.logLevel !== "silent") {
          const ua = String(req.headers["user-agent"] || "-").slice(0, 60);
          logger.info?.(
            `[play:${stremioClient.backend}] ${req.method} ${type}/${rawId} ${infoHash}/${fileIdx} range=${req.headers.range || "none"} (ua="${ua}")`
          );
        }

        const internalStreamUrl = stremioClient.buildEngineStreamUrl(
          stremioClient.getInternalBaseUrl(),
          infoHash,
          fileIdx,
          normalizedSources,
          finalFilename
        );

        await stremioClient.proxyStream(req, res, internalStreamUrl, {
          extraHeaders: stremioClient.getBackendAuthHeaders(),
        });
        return;
      }

      // 5. Optional Catalog & Meta Proxy (when ENABLE_CATALOG_PROXY=true)
      if (
        config.enableCatalogProxy &&
        (rest[0] === "catalog" || rest[0] === "meta") &&
        rest[rest.length - 1].endsWith(".json")
      ) {
        const resourcePath = "/" + rest.join("/");
        const payload = await catalogProxy.forwardResource(resourcePath);
        sendJson(req, res, 200, payload, "public, max-age=600");
        return;
      }

      if (config.logLevel !== "silent") {
        const ua = String(req.headers["user-agent"] || "-").slice(0, 60);
        logger.warn?.(`[404] ${req.method} /${rest.join("/")} (ua="${ua}")`);
      }
      sendNotFound(req, res);
    } catch (err) {
      const safePath = redactToken(req.url, config.secretToken);
      const safeMsg = redactToken(err?.message || String(err), config.secretToken);
      logger.error?.(`[error] ${req.method} ${safePath}: ${safeMsg}`);
      if (!res.headersSent) {
        sendJson(req, res, 502, { error: "Upstream or streaming server error" });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  return server;
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  const config = loadConfig();
  const server = createBridgeServer(config);

  server.listen(config.port, config.host, () => {
    console.log(
      `[${APP_NAME}] v${APP_VERSION} listening on http://${config.host}:${config.port} (backend=${config.streamBackend}, mode=${config.streamMode}, jellyfin=${config.enableJellyfinApi})`
    );
    console.log(
      `[${APP_NAME}] Configure UI: /<SECRET_TOKEN>/configure | Stremio: /<SECRET_TOKEN>/manifest.json | Jellyfin (Swiftfin): /jf`
    );
  });

  const shutdown = (signal) => {
    console.log(`[${APP_NAME}] Received ${signal}, shutting down...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
