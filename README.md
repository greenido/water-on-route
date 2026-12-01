# GPX Water Mapper

Find potable water sources along a GPX or Garmin FIT route. Upload a route file, visualize it on a map, automatically fetch nearby water points from OpenStreetMap via Overpass, and download an enriched GPX with waypoints added.

> Built with Leaflet on the frontend and a small Express proxy for Overpass queries and tile fetching. Optional Docker services provide a local Overpass instance and a raster tile server for fully offline-friendly workflows.

---

## Features

- **Find water near me** (built for phones): one tap, no route needed. The app asks for
  your location and lists the closest drinking water, cafés, convenience stores and fuel
  stations, nearest first, with distance, direction, hours and a "Go" button that opens
  directions (Apple Maps on iPhone, Google Maps elsewhere). It searches 1.5 km around you,
  widens to 5 km when there is little nearby, and "Search wider" goes to 15 km. Open
  `/?near` to start straight into a search
- Add to home screen: a web app manifest gives phones a name, icons and a "Find water near me"
  shortcut. There is no service worker on purpose: every answer comes from OpenStreetMap, so the
  app needs a connection anyway
- Upload or drag-and-drop a `.gpx` or Garmin `.fit` file
- Interactive map with your route, water markers, and optional coffee markers
- Broader potable-water OSM coverage (fountains, water points, taps) plus coffee search ranked by distance and OSM signals
- Searches the grid squares the route passes through, not its whole bounding box, with split-and-retry
  when a square is too big or the server is busy. If part of a route can't be checked it says so, keeps
  the rest, and offers to try again
- Refill stops: fuel stations, shops, campgrounds, public toilets and cemetery taps,
  graded by how sure you can be of getting water, for the rural routes where
  `amenity=drinking_water` is thin on the ground
- Water points reported by position along the route (km 47), not just how far off it they sit
- Longest dry stretch called out, including the run-in from the start and run-out to the finish.
  It counts every pass of a stop, so out-and-backs and laps read correctly, and only water you can
  rely on: springs, untagged taps and seasonal taps are marked "unconfirmed" and shown as a separate line
- Elevation strip under the map with a tick per water point and the dry stretch shaded
- One-click download of an enriched `.gpx` whose waypoints are named `km 47.0 — Fountain`
- Local proxy for Overpass to avoid CORS and respect its usage policy; map tiles load straight from
  OpenStreetMap unless you point the app at a tile server of your own
- Optional Docker stack to run Overpass and a local raster tile server
- Optionally save uploaded routes to SQLite and review them in an admin table

---

## Quick Start

You can run against public services or spin up everything locally.

### Option A: Use public Overpass and OSM tiles (fastest to try)

```bash
npm install
npm start
# Open http://localhost:3000
```

Configure admin credentials (passwords must be at least 16 characters):

```bash
ADMIN_USER=your-user ADMIN_PASS='replace-with-a-long-random-password' npm start
```

Admin endpoints are disabled when credentials are absent in development, and
the server refuses to start without them in production.

This uses the public services:

- Overpass: `https://overpass-api.de/api/interpreter` through the server's proxy, with the maps.mail.ru mirror
  as a fallback
- Tiles: `https://tile.openstreetmap.org/{z}/{x}/{y}.png`, loaded by the browser directly

Please respect the public usage policies when testing this option.

### Option B: Run your own Overpass and tile server

For heavy experimenting, run Overpass and a raster tile server locally and point the app at them. The repo
no longer ships a compose file; these are the containers it used to define:

```bash
docker run -d --name overpass -p 127.0.0.1:12345:80 -v overpass-db:/db \
  -e OVERPASS_MODE=init -e OVERPASS_DIFFS=yes -e OVERPASS_META=yes \
  -e OVERPASS_PLANET_URL=https://download.geofabrik.de/north-america/us/california-latest.osm.pbf \
  wimmel/overpass:latest

docker run -d --name tileserver -p 127.0.0.1:8080:8080 -v tiles-data:/data \
  maptiler/tileserver-gl:latest --raster --port 8080
```

```bash
npm install
OVERPASS_URL=http://localhost:12345/api/interpreter \
OVERPASS_FALLBACK_URLS= \
TILE_URL_TEMPLATE=http://localhost:8080/data/v3/{z}/{x}/{y}.png \
npm start

# Open http://localhost:3000
```

Notes:

- The first Overpass import can take hours for a large extract. Change `OVERPASS_PLANET_URL` to another
  Geofabrik region, or the full planet.
- An empty `OVERPASS_FALLBACK_URLS` keeps queries on your own Overpass instead of falling back to a public mirror.

---

## How it works

- Frontend (`index.html`, `app.js`, `osmApi.mjs`)
  - Renders a Leaflet map and your GPX route
  - Works out which fixed grid squares (0.5°, about 50 km across) the route and the widest search
    radius pass through, and asks for those. The same squares for everyone means overlapping routes
    share the server's cache
  - Queries Overpass for potable water: `amenity=drinking_water`, `natural=spring`, `man_made=water_tap`, `amenity=water_point`, potable `amenity=fountain` / `man_made=water_well`, and `drinking_water=yes|compatible` (excludes `drinking_water=no`)
  - Optional coffee search: `amenity=cafe`, `shop=coffee`, restaurants with coffee-related cuisine; ranked by corridor distance plus OSM signals (name/brand, cuisine, hours, website)
  - Optional refill search: `amenity=fuel`, `shop=convenience|supermarket`, `amenity=toilets`,
    `tourism=camp_site|picnic_site|wilderness_hut|alpine_hut`, cemeteries and water points.
    Each is graded `certain` (tagged as drinking water), `likely` (staffed, ask inside) or
    `maybe`, and ranked by that grade before distance
  - Splits a square only when it is too big (400/413), asks twice more when the server is busy (429/502/503/504),
    and dedupes by OSM type+id. A square that still fails leaves a visible warning rather than failing the whole
    search, and a search stops after 3 minutes, however busy the servers are
  - Results appear as each square comes back. The busy overlay lifts at the first one, or after 15 s, and the
    search carries on behind a small progress pill so the page stays usable
  - Squares are fetched concurrently behind a shared cap (2 in flight by default) so one route load cannot flood Overpass
  - Lets you download an enriched GPX that includes the discovered water points as waypoints
  - Near me: takes one position fix, sends a box around it (padded out to a ~500 m grid so
    riders close together share the server cache), and asks for the `nearby` kind, which is
    water, coffee, convenience stores and fuel in a single Overpass query. Results are trimmed
    back to the circle and sorted by distance. Private taps (`access=private|no`) are dropped

- Backend (`server/index.js`)
  - Serves static frontend files
  - Proxies POST `/api/overpass` to the configured Overpass endpoint, falling back to a
    mirror when it is busy (see `server/overpassUpstream.js`)
  - Proxies GET `/tiles/{z}/{x}/{y}.png` to `TILE_URL_TEMPLATE`, when one is set. Without it, browsers load
    OpenStreetMap's tiles directly
  - Adds timeouts and simple headers; avoids browser CORS issues

- Optional local services (see Option B)
  - Your own Overpass API, set with `OVERPASS_URL`
  - Your own raster tile server, set with `TILE_URL_TEMPLATE`

---

## Project structure

```text
water-on-route/
├─ index.html              # The page; loads /config.js, /vendor libraries and app.js
├─ app.js                  # Map, route loading, searches, summary, export, near me
├─ osmApi.mjs              # Overpass client: grid-square fetching, splitting, retries, tag rules
├─ geo.mjs                 # Route geometry: distances, route index, grid squares, dry stretch
├─ fitToGeoJSON.mjs        # Garmin FIT to GeoJSON
├─ styles.css, tailwind.css (built from tailwind.input.css), favicon.svg
├─ manifest.webmanifest    # Add to home screen: name, icons, "Near me" shortcut
├─ icons/                  # PNG app icons, rendered from favicon.svg and icon-maskable.svg
├─ routes/                 # Example route
├─ scripts/
│  └─ reclaim-enriched.js  # npm run db:reclaim
├─ server/
│  ├─ index.js             # Express app: static files, proxies, routes API, admin
│  ├─ overpassQuery.js     # Overpass QL, built server-side from a bbox and a kind
│  ├─ overpassUpstream.js  # Primary and fallback Overpass servers
│  ├─ overpassGate.js      # Server-wide cap on Overpass queries, shared identical requests
│  ├─ overpassCache.js     # Memory and disk caches for Overpass answers
│  ├─ overpassStats.js     # Cache and timing counters for /admin
│  ├─ db.js, routeStorage.js, enrichedGpx.js, pagination.js  # Saved and shared routes
│  └─ security.js          # Validation, origin checks, IP coarsening
├─ tests/                  # node --test suite
├─ .github/workflows/ci.yml
├─ Dockerfile, fly.toml
└─ package.json
```

---

## Running locally

### Prerequisites

- Node.js 22.19 or newer (`engines` in `package.json`; undici needs it). The Docker image and CI use Node 24
- Docker, only for a local Overpass or tile server

### Install and start

```bash
npm install
npm start
# Open http://localhost:3000
```

### Configure upstreams (optional)

You can point the proxy to different upstreams via environment variables when starting the server:

```bash
OVERPASS_URL=http://localhost:12345/api/interpreter \
TILE_URL_TEMPLATE=http://localhost:8080/data/v3/{z}/{x}/{y}.png \
PORT=3000 \
OVERPASS_TIMEOUT_MS=60000 \
TILE_TIMEOUT_MS=20000 \
TILE_USER_AGENT="water-on-route/1.0 (+local-proxy)" \
ADMIN_USER=your-user \
ADMIN_PASS="replace-with-a-long-random-password" \
npm start
```

If you leave variables unset, sane defaults will be used:

- `OVERPASS_URL`: `https://overpass-api.de/api/interpreter`
- `OVERPASS_FALLBACK_URLS`: comma-separated mirrors asked in turn when the primary answers
  429/502/503/504, fails, or is still queued after `OVERPASS_ATTEMPT_TIMEOUT_MS`. Unset means
  `https://maps.mail.ru/osm/tools/overpass/api/interpreter`; set it to an empty string to turn
  fallbacks off (for example with a local Overpass). Other answers, such as a 400, are final
- `OVERPASS_TIMEOUT_MS`: total time for one Overpass request, fallbacks included (default
  `60000`). The browser waits 65 s, so keep this below that
- `OVERPASS_ATTEMPT_TIMEOUT_MS`: how long any upstream but the last may take before the next is
  asked (default `25000`)
- `OVERPASS_MAX_CONCURRENT`: upstream Overpass queries in flight at once, across all riders (default `2`).
  Overpass gives each IP address a couple of slots and every rider shares the server's, so this is
  server-wide. Identical requests share one query, and time spent waiting counts against
  `OVERPASS_TIMEOUT_MS`
- `OVERPASS_MAX_QUEUE`: queries allowed to wait for a slot (default `100`); past it the proxy answers `503`,
  which the browser retries
- `OVERPASS_USER_AGENT`: sent to every Overpass upstream (default
  `water-on-route/1.0 (+https://github.com/greenido/water-on-route)`). overpass-api.de answers
  generic agents such as `node` or `curl` with `406 Not Acceptable`
- `TILE_URL_TEMPLATE`: a tile server to proxy at `/tiles`, shown as the "Local Tiles" layer. Unset by default:
  browsers then load `https://tile.openstreetmap.org/{z}/{x}/{y}.png` directly, which is faster for riders far
  from the server and keeps one server IP from carrying everyone's tiles. Set it only for a tile server of your
  own; pointing it at the public OSM servers puts all that traffic back through the proxy
- `PORT`: `3000`
- `ROUTES_DB_PATH`: path to SQLite file (default `/data/routes.sqlite3` if available)
- `TRUST_PROXY_HOPS`: trusted reverse-proxy hop count (Fly.io uses `1`);
  leave unset when clients connect directly
- `UPLOAD_RATE_LIMIT`: route uploads per client per 15 minutes (default `20`)
- `PROXY_RATE_LIMIT`: Overpass requests per client per 15 minutes (default `300`)
- `TILE_RATE_LIMIT`: tile requests per client per 15 minutes (default `600`)
- `ADMIN_RATE_LIMIT`: admin requests per client per 15 minutes (default `60`)
- `ENABLE_DB_DOWNLOAD`: opt in to raw SQLite download (default `false`)
- `ENABLE_GEOIP`: opt in to third-party city lookup for stored IPs (default `false`)
- `MAX_ROUTE_DB_BYTES`: cap on the routes database's live data (default `536870912`). At the cap the oldest
  routes that were only saved make way; uploads stop with `507` if nothing is left that can go
- `UPLOAD_DAILY_BYTES`: new route data accepted per rolling 24 hours, across all clients (default 128 MB)
- `ROUTE_RETENTION_DAYS`: how long a route that was only saved stays (default `90`)
- `OVERPASS_CACHE_TTL_MS`: how long a cached Overpass response stays fresh (default 6 h)
- `OVERPASS_CACHE_MAX_ENTRIES` / `OVERPASS_CACHE_MAX_BYTES`: cache bounds (default `200` / 64 MB)
- `OVERPASS_CACHE_DB_PATH`: on-disk cache file for route searches (default `overpass-cache.sqlite3`
  next to the routes database). Safe to delete at any time
- `OVERPASS_DISK_CACHE_MAX_BYTES` / `OVERPASS_DISK_CACHE_TTL_MS`: its bounds (default 128 MB / 3 days);
  `0` bytes turns it off
- `OVERPASS_DISK_CACHE_STALE_MS`: how long an answer past its TTL is kept anyway (default 30 days). Past the TTL
  the proxy asks Overpass again, but if Overpass is busy or down it serves the older answer with `X-Cache: STALE`
  and an `Age` header instead of an error
- `DEBUG_DB`: per-operation SQLite tracing (default `false`)

Copy `.env.example` to `.env` for the complete configuration template. Never
commit `.env` or real credentials.

The server writes the frontend's configuration as `/config.js`, which `index.html` loads first:

```js
window.WOR_CONFIG = Object.freeze({
  overpassUrl: '/api/overpass',
  // only when TILE_URL_TEMPLATE is set
  tileUrl: '/tiles/{z}/{x}/{y}.png'
});
```

---

## Using the app

1. Open `http://localhost:3000`.
2. Click “Select GPX / FIT” or drag-and-drop a `.gpx` or `.fit` file.
3. The route is parsed and displayed. The app works out which grid squares the route passes through and asks
   Overpass about each, drawing water points as each square comes back.
4. Water markers are added to the map. Hover/tap to see basic details.
5. Click “Download enriched GPX” to save a new `.gpx` that includes the water waypoints along with your original track(s). FIT uploads are converted to the same enriched GPX download.

Implementation notes:

- GPX parsing is handled by `@tmcw/togeojson` in the browser.
- GPX export is handled by `togpx` by combining route features with water waypoints.
- Map rendering uses Leaflet.

---

## API (local proxy)

The Express server exposes a few endpoints:

- `GET /` – serves `index.html`
- `GET /app.js`, `GET /styles.css`, `GET /osmApi.mjs`, `GET /test.html` – static assets
- `GET /health` – simple health check
- `POST /api/overpass` – Overpass proxy
  - Body (JSON): `{ bbox: { minlat, minlon, maxlat, maxlon }, kind: "water" | "coffee" | "refill" | "nearby" }`
  - The Overpass QL is built server-side from these two inputs; client-supplied
    query text is never forwarded, so the endpoint cannot be used as an open relay
  - Same-origin requests only; a bbox spanning more than 12° on a side is rejected
    with `400`, which the client treats as a signal to split and retry
  - Overpass is asked for JSON. Successful answers are gzipped once and kept that way: in the caches, and on the
    wire to any client that accepts gzip (others get them unpacked). Everything else the server sends is
    compressed on the fly
  - Successful responses are cached in memory (LRU, bounded by count, bytes and age). Route kinds
    are also cached on disk, so they survive a restart; `nearby` never is. The reply carries `X-Cache: HIT`,
    `DISK`, `MISS`, or `STALE` when Overpass failed and an older answer from disk stood in
  - A 200 whose body is an Overpass runtime error, or is not OSM data at all, moves on to the next upstream and is
    never cached. An answer over the size limit, or a runtime error from every upstream, comes back as `413`, which
    the client treats as a signal to split. A busy upstream comes back as its own status, which the client retries
  - Returns the Overpass response as text, passing through the content-type when available
- `GET /tiles/{z}/{x}/{y}.png` – tile proxy, only when `TILE_URL_TEMPLATE` is set (`404` otherwise)
  - Fetches the tile from `TILE_URL_TEMPLATE` and forwards it; only successful tiles are cacheable

### Routes persistence API

- `POST /api/routes` – Save an uploaded route
  - Body (JSON): `{ filename, gpxText, bbox, routeKm, waypointsCount, waterPoints, share }`
  - Uploading a file the server already holds adds nothing. With `share: true` the reply also carries
    `shareToken` and `deleteToken`; without it, the route has no link and expires
  - The enriched GPX is not uploaded or stored: it is rebuilt from the original
    plus the water points whenever it is downloaded
  - Same-origin requests only; GPX content and metadata are validated
  - Original GPX is limited to 8 MB and enriched GPX to 12 MB
  - Returns: `{ ok: true, id }`, `429` past the daily budget, or `507` when storage is full
- `GET /api/shared-routes/:token` – Open a shared route
- `DELETE /api/shared-routes/:token` – Delete a shared route
  - Needs the `X-Delete-Token` header holding the `deleteToken` it was created with
- `GET /api/routes` – List saved routes (protected)
  - Basic Auth required (see below)
  - Returns: `{ ok: true, routes: [...] }`
- `GET /admin` – Admin UI: sortable/filterable table of routes, and how the Overpass proxy is doing (protected)
- `GET /api/admin/stats` – The numbers behind that panel (protected): Overpass answers by source
  (`X-Cache`) and status, the cache hit rate, how long misses waited (median, p95, max over the last 500),
  the query queue, and the size of both caches. Counted in memory since the last restart; no boxes,
  kinds or addresses are recorded

### Security controls

- Helmet sets CSP, clickjacking, MIME-sniffing, referrer, and HTTPS headers.
- Route uploads, upstream proxies, tiles, and admin endpoints are rate-limited.
- Overpass queries are built server-side from a validated bbox and a fixed set of
  kinds; arbitrary query text is never proxied.
- State-changing requests must carry a matching `Origin` header, so they cannot be
  replayed by a plain HTTP client.
- Uploads are anonymous and the `Origin` check only stops browsers, so storage has its own limits: a daily
  budget across all clients, and a cap that first drops the oldest routes nobody shared and only then
  answers `507`. An anonymous endpoint cannot fill the volume and take the app down.
- Admin credentials use timing-safe comparisons and are mandatory in production.
- Raw database download is disabled unless `ENABLE_DB_DOWNLOAD=true`.
- Upstream response sizes and tile coordinate ranges are bounded.
- Leaflet, togeojson and togpx are npm dependencies at exact versions, served from `/vendor`. The one
  third-party script left on the map page is fit-file-parser, imported from jsdelivr at a pinned version
  when a FIT file is opened. The admin page's CDN assets are pinned with Subresource Integrity hashes.

### Privacy

- Saving a route is off unless the rider ticks it in the sidebar; the choice is
  remembered per device. With it off, nothing but anonymous OpenStreetMap
  queries leaves the browser, and the map and enriched download still work.
- Saved routes are deleted after `ROUTE_RETENTION_DAYS`. Routes stored before this
  policy existed have no expiry date and are kept until an admin removes them.
- Sharing stores the route until the link is deleted, by the device that created it
  or by an admin. Links created before delete tokens existed can only be removed by an admin.
- The page asks for your location only when you tap "Find water near me". If you have allowed
  it before, the map also starts where you are; otherwise it starts on a world view.
- "Find water near me" uses your location only in the browser. The server sees a box a few
  kilometres across, rounded to a ~500 m grid, and keeps OpenStreetMap's answer for that box
  in its in-memory cache. The box is never written to the database or tied to a route.
- Stored addresses are reduced to a coarse network before they are written:
  IPv4 keeps the `/24`, IPv6 keeps the `/48`. Full addresses are never persisted.
- The city lookup that sends addresses to `ipapi.co` is opt-in via
  `ENABLE_GEOIP=true`. It is off by default.
- A route search asks about fixed map squares about 50 km across, and the server keeps the answers
  on disk for up to a month (fresh for a few days, then only as a stand-in when OpenStreetMap's servers
  are down). Nothing ties a square to a person or a route, and turning off "Save my
  route" does not change this.

---

## Deploying to Fly.io

Persistent storage is required for the SQLite database. This repo's `fly.toml` mounts a volume at `/data`.

Create and attach a volume named `wor_data` (adjust size/region as needed):

```bash
fly volumes create wor_data --size 1 --region sjc
fly deploy
```

Ensure your service listens on port 3000 (already configured) and the volume mount is present under `[[mounts]]` with `destination = "/data"`.

---

## Troubleshooting

- Overpass container not ready / long startup
  - The first import is slow. Check container logs and wait until the API responds at `http://localhost:12345/api/interpreter`.

- 429/504 or partial results from Overpass
  - The proxy falls back to `OVERPASS_FALLBACK_URLS` when the primary is busy, and logs
    `[overpass] … trying …` when it does. The frontend retries a few seconds apart, and what still fails is
    flagged with a "Try again" button; sections that came back are answered from the cache. Try waiting longer or
    running a local Overpass instance.
  - Increase `OVERPASS_TIMEOUT_MS` on the proxy if needed, up to about 60 s: the browser stops waiting at 65 s.

- Tiles are slow or rate-limited
  - Public OSM tiles load straight from the browser, under OSM's tile usage policy. For heavy use, run the local
    tile server in Docker and set `TILE_URL_TEMPLATE`, with a clear `TILE_USER_AGENT`.

- Map does not render or markers missing
  - Check browser console for errors.
  - Ensure `window.WOR_CONFIG` points to the running proxy and that the proxy has correct upstreams.

---

## Notes on data and usage

- Always respect OpenStreetMap and Overpass usage policies when using public services.
- Consider running the included Docker stack for local development and heavy experimentation.
- Attribution for map data: © OpenStreetMap contributors.

---

## Browser support

Modern Chromium, Firefox, and Safari. The app relies on ES modules and the Fetch API.

---

## Scripts

- `npm start` – Start the Express proxy and serve the app on `http://localhost:3000`
- `npm run dev` – Start with Node's built-in watch mode
- `npm test` – Run the test suite. CI (`.github/workflows/ci.yml`) runs it on every pull request and push to
  `master`, along with `npm audit --omit=dev --audit-level=high`
- `npm run build:css` – Rebuild `tailwind.css` after changing classes in the markup
- `npm run db:reclaim` – Report the space held by stored enriched GPX copies;
  pass `-- --apply` to clear the regenerable ones and compact the database

---

## License

`package.json` declares the MIT license, but the repository has no `LICENSE` file with its text yet. Add one
before distributing the project.

---

## Acknowledgements

- OpenStreetMap and Overpass communities
- Leaflet, `@tmcw/togeojson`, `togpx`, `fit-file-parser`, Express, and Undici
