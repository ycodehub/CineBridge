/**
 * Minimalist CineBridge brand SVG served at `/logo.svg` & `/favicon.svg`
 * and referenced in Stremio `/manifest.json`.
 */

export const CINEBRIDGE_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128" role="img" aria-label="CineBridge">
  <defs>
    <linearGradient id="cb-bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#171e31" />
      <stop offset="100%" stop-color="#0b0f19" />
    </linearGradient>
    <linearGradient id="cb-accent" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#6c7bff" />
      <stop offset="100%" stop-color="#38d9e9" />
    </linearGradient>
  </defs>
  <rect x="4" y="4" width="120" height="120" rx="28" fill="url(#cb-bg)" stroke="url(#cb-accent)" stroke-width="3" />
  <path d="M22 86 C34 46, 94 46, 106 86" fill="none" stroke="url(#cb-accent)" stroke-width="7" stroke-linecap="round" />
  <line x1="20" y1="86" x2="108" y2="86" stroke="#38d9e9" stroke-opacity="0.45" stroke-width="3" stroke-linecap="round" />
  <polygon points="56,56 56,80 78,68" fill="url(#cb-accent)" />
  <circle cx="24" cy="86" r="5" fill="#6c7bff" />
  <circle cx="104" cy="86" r="5" fill="#38d9e9" />
</svg>`;
