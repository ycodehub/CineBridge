/**
 * Builds the Stremio Addon Protocol manifest (`/manifest.json` or `/cfg:.../manifest.json`).
 */

import { APP_VERSION } from "./config.js";
import { VALID_RESOLUTIONS } from "./presets.js";

function buildDynamicAddonName(baseName, prefs, hasCustomConfig) {
  if (!hasCustomConfig || !prefs) return baseName;

  const tags = [];
  const defaultResCount = VALID_RESOLUTIONS.length - 1; // 4k, 1080p, 720p, 480p
  if (prefs.resolutions.length > 0 && prefs.resolutions.length < defaultResCount) {
    tags.push(prefs.resolutions.map((r) => r.toUpperCase()).join("/"));
  }
  if (prefs.maxSizeGb > 0) {
    tags.push(`≤${prefs.maxSizeGb}GB`);
  }
  if (prefs.sortBy === "speed") tags.push("Fast");
  else if (prefs.sortBy === "quality") tags.push("HQ");
  else if (prefs.sortBy === "size") tags.push("Lite");

  return tags.length > 0 ? `${baseName} (${tags.join(" · ")})` : baseName;
}

export async function buildManifest(
  config,
  catalogProxy = null,
  { prefs = null, hasCustomConfig = false, normalizedSegment = "", addonPublicBase = "" } = {}
) {
  const resources = ["stream", "subtitles"];
  let catalogs = [];

  if (config.enableCatalogProxy && catalogProxy) {
    catalogs = await catalogProxy.getUpstreamCatalogs();
    if (catalogs.length > 0) {
      resources.unshift("catalog", "meta");
    }
  }

  // Distinct addon ID per custom config allows installing multiple profiles side-by-side
  // (e.g. "Wi-Fi 4K" + "4G ≤5GB") inside Stremio/Reelo!
  const idSuffix =
    hasCustomConfig && normalizedSegment
      ? "." +
        normalizedSegment
          .slice("cfg:".length)
          .replace(/[^a-z0-9]/gi, "")
          .slice(0, 24)
          .toLowerCase()
      : "";

  const manifest = {
    id: `${config.addonId}${idSuffix}`,
    version: APP_VERSION,
    name: buildDynamicAddonName(config.addonName, prefs, hasCustomConfig),
    description: config.addonDescription,
    types: ["movie", "series", "anime"],
    idPrefixes: ["tt", "kitsu"],
    resources,
    catalogs,
    behaviorHints: {
      adult: false,
      p2p: false,
      configurable: true,
      configurationRequired: false,
    },
  };
  if (addonPublicBase) {
    manifest.logo = `${addonPublicBase}/logo.svg`;
  }
  return manifest;
}
