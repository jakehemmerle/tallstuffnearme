// Warms the browser's HTTP cache with the basemap resources the initial map
// view needs, while the page's scripts are still downloading. MapLibre only
// asks for the style's sprite and tiles once the map exists, which is after
// every script has loaded and run.
//
// Everything is read from the live style, so a new Carto release changes the
// requested URLs with it. Carto serves these with long-lived Cache-Control, so
// MapLibre's own later requests are served from the cache (or wait for the
// in-flight response) instead of downloading again.
//
// The function is serialized into an inline <script>: it must stay
// self-contained, with no imports or outer references.
export function prefetchBasemap(styleUrl: string, center: [number, number], zoom: number) {
  // Mirrors MapLibre: vector tiles default to 512 px and the map container
  // fills the viewport.
  const TILE_SIZE = 512;
  const MAX_TILES = 16;
  const get = (url: string) =>
    fetch(url).then((r) => r.arrayBuffer()).catch(() => undefined);

  fetch(styleUrl)
    .then((r) => r.json())
    .then((style) => {
      if (typeof style.sprite === "string") {
        const suffix = window.devicePixelRatio > 1 ? "@2x" : "";
        get(`${style.sprite}${suffix}.json`);
        get(`${style.sprite}${suffix}.png`);
      }

      const width = window.innerWidth;
      const height = window.innerHeight;
      const worldSize = TILE_SIZE * 2 ** zoom;
      const lng = center[0];
      const lat = center[1];
      const cx = ((lng + 180) / 360) * worldSize;
      const sin = Math.sin((lat * Math.PI) / 180);
      const cy = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * worldSize;

      for (const source of Object.values(style.sources ?? {}) as Array<Record<string, unknown>>) {
        const templates = source.tiles;
        if (source.type !== "vector" || !Array.isArray(templates) || templates.length === 0) continue;
        if (source.tileSize != null && source.tileSize !== TILE_SIZE) continue;
        const z = Math.min(Math.max(Math.floor(zoom), Number(source.minzoom ?? 0)), Number(source.maxzoom ?? 22));
        const count = 2 ** z;
        const span = worldSize / count;
        const x0 = Math.floor((cx - width / 2) / span);
        const x1 = Math.floor((cx + width / 2) / span);
        const y0 = Math.max(0, Math.floor((cy - height / 2) / span));
        const y1 = Math.min(count - 1, Math.floor((cy + height / 2) / span));
        if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_TILES) continue;
        for (let x = x0; x <= x1; x++) {
          for (let y = y0; y <= y1; y++) {
            const wrapped = ((x % count) + count) % count;
            get(String(templates[0]).replace("{z}", String(z)).replace("{x}", String(wrapped)).replace("{y}", String(y)));
          }
        }
      }
    })
    .catch(() => undefined);
}
