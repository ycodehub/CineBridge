/**
 * Optional Catalog + Meta proxy (e.g. Cinemeta https://v3-cinemeta.strem.io)
 * so users who want a single all-in-one manifest URL in Reelo/Vidi can load
 * rich movie/series catalogs alongside streams and subtitles.
 */

import { SingleFlightCache } from "./utils.js";

export class CatalogProxy {
  constructor(config, logger = console) {
    this.config = config;
    this.logger = logger;
    this.manifestCache = new SingleFlightCache(3600000, 10);
  }

  async getUpstreamCatalogs() {
    if (!this.config.enableCatalogProxy) return [];
    return this.manifestCache.getOrLoad(this.config.catalogProxyUrl, async () => {
      try {
        const res = await fetch(`${this.config.catalogProxyUrl}/manifest.json`, {
          headers: {
            accept: "application/json",
            "user-agent": this.config.userAgent,
          },
          signal: AbortSignal.timeout(this.config.upstreamTimeoutMs),
        });
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data?.catalogs) ? data.catalogs : [];
      } catch (err) {
        this.logger.warn?.(`[catalog] failed to fetch upstream manifest: ${err.message}`);
        return [];
      }
    });
  }

  async forwardResource(resourcePath) {
    const targetUrl = `${this.config.catalogProxyUrl}${resourcePath}`;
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
}
