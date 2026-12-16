/**
 * Optional Multi-Catalog + Meta proxy (e.g. Cinemeta + TMDB Discover+ + Streaming Catalogs)
 * so users who want a single all-in-one manifest URL in Reelo/Vidi can aggregate
 * catalogs from 1 or multiple Stremio catalog addons alongside streams and subtitles.
 */

import { SingleFlightCache } from "./utils.js";

export class CatalogProxy {
  constructor(config, logger = console) {
    this.config = config;
    this.logger = logger;
    this.manifestCache = new SingleFlightCache(3600000, 10);
    this.catalogRouteMap = new Map();
  }

  getBaseUrls() {
    if (this.config.catalogProxyUrl) {
      return [this.config.catalogProxyUrl.replace(/\/+$/, "")];
    }
    const list =
      Array.isArray(this.config.jellyfinCatalogUrls) && this.config.jellyfinCatalogUrls.length > 0
        ? this.config.jellyfinCatalogUrls
        : [this.config.jellyfinCatalogUrl || "https://v3-cinemeta.strem.io"];
    const clean = [...new Set(list.map((u) => String(u || "").trim().replace(/\/+$/, "")).filter(Boolean))];
    return clean.length > 0 ? clean : ["https://v3-cinemeta.strem.io"];
  }

  clearCache() {
    this.manifestCache.store.clear();
    this.catalogRouteMap.clear();
  }

  async getUpstreamCatalogs() {
    if (!this.config.enableCatalogProxy) return [];
    const baseUrls = this.getBaseUrls();
    const cacheKey = baseUrls.join("|");

    return this.manifestCache.getOrLoad(cacheKey, async () => {
      const results = await Promise.all(
        baseUrls.map(async (baseUrl, addonIdx) => {
          try {
            const res = await fetch(`${baseUrl}/manifest.json`, {
              headers: {
                accept: "application/json",
                "user-agent": this.config.userAgent,
              },
              signal: AbortSignal.timeout(this.config.upstreamTimeoutMs),
            });
            if (!res.ok) return { baseUrl, addonIdx, catalogs: [] };
            const data = await res.json();
            return {
              baseUrl,
              addonIdx,
              catalogs: Array.isArray(data?.catalogs) ? data.catalogs : [],
            };
          } catch (err) {
            this.logger.warn?.(`[catalog] failed to fetch upstream manifest (${baseUrl}): ${err.message}`);
            return { baseUrl, addonIdx, catalogs: [] };
          }
        })
      );

      this.catalogRouteMap.clear();
      const merged = [];
      const usedKeys = new Set();

      for (const { baseUrl, addonIdx, catalogs } of results) {
        for (const cat of catalogs) {
          if (!cat || !cat.type || !cat.id) continue;
          const origId = String(cat.id);
          let exposedId = origId;
          let routeKey = `${cat.type}|${exposedId}`;
          if (usedKeys.has(routeKey)) {
            exposedId = `cb${addonIdx}_${origId}`;
            routeKey = `${cat.type}|${exposedId}`;
          }
          usedKeys.add(routeKey);
          this.catalogRouteMap.set(routeKey, { baseUrl, origId });
          merged.push(exposedId === origId ? cat : { ...cat, id: exposedId });
        }
      }

      return merged;
    });
  }

  async forwardResource(resourcePath) {
    const baseUrls = this.getBaseUrls();

    // Route `/catalog/:type/:id...` to the exact upstream addon that owns that catalog
    const catMatch = /^\/catalog\/([^/]+)\/([^/.]+)(.*)$/.exec(resourcePath);
    if (catMatch) {
      if (this.catalogRouteMap.size === 0) {
        await this.getUpstreamCatalogs();
      }
      const type = decodeURIComponent(catMatch[1]);
      const exposedId = decodeURIComponent(catMatch[2]);
      const tail = catMatch[3] || "";
      const route = this.catalogRouteMap.get(`${type}|${exposedId}`);
      const targetBase = route?.baseUrl || baseUrls[0];
      const targetId = route?.origId || exposedId;
      const targetUrl = `${targetBase}/catalog/${encodeURIComponent(type)}/${encodeURIComponent(targetId)}${tail}`;
      const res = await fetch(targetUrl, {
        headers: {
          accept: "application/json",
          "user-agent": this.config.userAgent,
        },
        signal: AbortSignal.timeout(this.config.upstreamTimeoutMs),
      });
      if (!res.ok) {
        throw new Error(`Catalog upstream HTTP ${res.status}`);
      }
      return res.json();
    }

    // For `/meta/:type/:id.json`, try configured addons in priority order
    let lastError = null;
    for (const baseUrl of baseUrls) {
      try {
        const res = await fetch(`${baseUrl}${resourcePath}`, {
          headers: {
            accept: "application/json",
            "user-agent": this.config.userAgent,
          },
          signal: AbortSignal.timeout(this.config.upstreamTimeoutMs),
        });
        if (!res.ok) {
          lastError = new Error(`Catalog upstream HTTP ${res.status}`);
          continue;
        }
        return await res.json();
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error("Catalog upstream failed");
  }
}
