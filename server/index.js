/**
 * Water on Route — Local Dev Server
 * Purpose: Serve static client files and proxy Overpass + OSM tiles for local development.
 *
 * Endpoints:
 *   GET  /                   → index.html
 *   GET  /app.js             → client script
 *   GET  /styles.css         → styles
 *   GET  /favicon.svg        → favicon (also as .ico)
 *   GET  /health             → health check
 *   POST /api/overpass       → Overpass passthrough (form-urlencoded or JSON { query })
 *   GET  /tiles/:z/:x/:y.png → Tile proxy, only when TILE_URL_TEMPLATE is set
 *
 * Environment variables:
 *   PORT                    → listening port (default 3000)
 *   OVERPASS_URL            → Overpass API base URL
 *   OVERPASS_FALLBACK_URLS  → comma-separated mirrors tried when it is busy ("" for none)
 *   OVERPASS_TIMEOUT_MS     → total time budget for one Overpass request, fallbacks included
 *   OVERPASS_ATTEMPT_TIMEOUT_MS → cap per upstream before moving on to the next
 *   OVERPASS_USER_AGENT     → UA string for Overpass requests
 *   TILE_URL_TEMPLATE       → tile server to proxy, e.g. http://localhost:8080/data/v3/{z}/{x}/{y}.png
 *                             (unset: browsers load OpenStreetMap tiles directly)
 *   TILE_TIMEOUT_MS         → timeout for tile fetches
 *   TILE_USER_AGENT         → UA string for tile requests
 */

// Load environment variables from a local .env if present (no-op if package not installed or on Fly)
try {
  require('dotenv').config(); 
} 
catch (e) {
  console.error('Failed to load .env file:', e);
}

const express = require('express');
const { fetch } = require('undici');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const net = require('net');
const {
  initDatabase,
  listRoutes,
  listRouteIds,
  countRoutes,
  getRouteById,
  getRouteByShareToken,
  deleteRouteById,
  purgeExpiredRoutes,
  DB_PATH
} = require('./db');
// archiver 8 dropped the callable default export in favour of named classes,
// which left `archiver('zip', ...)` throwing "archiver is not a function" and
// the admin "Download all" button returning 500.
const { ZipArchive } = require('archiver');
const crypto = require('crypto');
const zlib = require('zlib');
const { promisify } = require('util');
const compression = require('compression');
const {
  safeEqual,
  validateRoutePayload,
  validateTileCoordinates,
  parseShareToken,
  isAllowedOrigin,
  positiveInteger,
  anonymizeIp,
  validateBbox
} = require('./security');
const { QUERY_KINDS, buildQueryForKind } = require('./overpassQuery');
const { OverpassCache, OverpassDiskCache, cacheKey, isPersistedKind } = require('./overpassCache');
const { DEFAULT_USER_AGENT, RESPONSE_TOO_LARGE, parseFallbackUrls, queryUpstreams } = require('./overpassUpstream');
const { OverpassGate, GATE_BUSY } = require('./overpassGate');
const { OverpassStats } = require('./overpassStats');
const { enrichedGpxForRow } = require('./enrichedGpx');
const { storeUpload, deleteSharedRoute } = require('./routeStorage');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

// Configurable upstreams
const OVERPASS_URL = process.env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter';
// Unset by default: browsers load OpenStreetMap's tiles directly. Proxying them
// sent every tile for every rider through this one machine and IP, with no
// cache, which is slower for anyone far from it and what OSM's tile policy asks
// heavy users not to do. Set it to put a tile server of your own on the map.
const TILE_URL_TEMPLATE = process.env.TILE_URL_TEMPLATE || null;
const OVERPASS_TIMEOUT_MS = positiveInteger(process.env.OVERPASS_TIMEOUT_MS, 60000, 1000, 120000);
// A primary stuck in its queue gives up after this, leaving the rest of
// OVERPASS_TIMEOUT_MS to a fallback (see server/overpassUpstream.js).
const OVERPASS_ATTEMPT_TIMEOUT_MS = positiveInteger(process.env.OVERPASS_ATTEMPT_TIMEOUT_MS, 25000, 1000, 120000);
const OVERPASS_UPSTREAMS = [
  OVERPASS_URL,
  ...parseFallbackUrls(process.env.OVERPASS_FALLBACK_URLS).filter((url) => url !== OVERPASS_URL)
];
const OVERPASS_USER_AGENT = process.env.OVERPASS_USER_AGENT || DEFAULT_USER_AGENT;
const TILE_TIMEOUT_MS = positiveInteger(process.env.TILE_TIMEOUT_MS, 20000, 1000, 60000);
const OVERPASS_MAX_RESPONSE_BYTES = positiveInteger(
  process.env.OVERPASS_MAX_RESPONSE_BYTES,
  8 * 1024 * 1024,
  64 * 1024,
  32 * 1024 * 1024
);
const TILE_MAX_RESPONSE_BYTES = positiveInteger(
  process.env.TILE_MAX_RESPONSE_BYTES,
  2 * 1024 * 1024,
  16 * 1024,
  8 * 1024 * 1024
);

if (process.env.TRUST_PROXY_HOPS) {
  app.set('trust proxy', positiveInteger(process.env.TRUST_PROXY_HOPS, 1, 1, 10));
} else if (process.env.FLY_APP_NAME || process.env.FLY_MACHINE) {
  app.set('trust proxy', 1);
}

app.use((_req, res, next) => {
  res.locals.cspNonce = crypto.randomBytes(16).toString('base64');
  next();
});
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // The page's libraries are served from here (/vendor). The admin page's
      // CDN scripts carry the nonce, which allows them wherever they come from.
      // jsdelivr stays for one thing: fitToGeoJSON.mjs imports fit-file-parser's
      // bundled ESM build from it when a FIT file is opened. That package pulls
      // in the CommonJS 'buffer' module, so it cannot be served from
      // node_modules as it is without a bundling step.
      scriptSrc: [
        "'self'",
        (_req, res) => `'nonce-${res.locals.cspNonce}'`,
        'https://cdn.jsdelivr.net'
      ],
      // jsdelivr: the admin page's datatables stylesheet.
      styleSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
      imgSrc: [
        "'self'",
        'data:',
        'blob:',
        'https://tile.openstreetmap.org',
        'https://*.tile.openstreetmap.org',
        'https://*.tile.opentopomap.org',
        'https://server.arcgisonline.com'
      ],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: IS_PRODUCTION ? [] : null
    }
  },
  crossOriginEmbedderPolicy: false,
  strictTransportSecurity: IS_PRODUCTION
}));
// Gzip or Brotli for everything the server sends, unless it is already encoded:
// Overpass answers are stored gzipped and go out as they are (see
// sendOverpassBody), and the middleware leaves a response with a
// Content-Encoding alone.
app.use(compression());
app.use(express.urlencoded({ extended: false, limit: '128kb' }));
// Bodies are parsed per route, after the rate limit and origin check, so a
// request that is going to be refused is never read. Only a route upload needs
// megabytes; an Overpass request is a bbox and a word.
const ROUTE_UPLOAD_BODY_LIMIT = '24mb';
const routeUploadJson = express.json({ limit: ROUTE_UPLOAD_BODY_LIMIT });
const smallJson = express.json({ limit: '16kb' });

const limiterDefaults = {
  windowMs: 15 * 60 * 1000,
  standardHeaders: 'draft-8',
  legacyHeaders: false
};
const uploadLimiter = rateLimit({
  ...limiterDefaults,
  limit: positiveInteger(process.env.UPLOAD_RATE_LIMIT, 20, 1, 10000),
  message: { error: 'Too many route uploads; try again later' }
});
const proxyLimiter = rateLimit({
  ...limiterDefaults,
  // A route is a request per grid square per search, so a long one with water,
  // refill and coffee can use a hundred or more, cached or not.
  limit: positiveInteger(process.env.PROXY_RATE_LIMIT, 300, 1, 10000),
  message: 'Proxy rate limit exceeded'
});
const tileLimiter = rateLimit({
  ...limiterDefaults,
  limit: positiveInteger(process.env.TILE_RATE_LIMIT, 600, 1, 100000),
  message: 'Tile rate limit exceeded'
});
const adminLimiter = rateLimit({
  ...limiterDefaults,
  limit: positiveInteger(process.env.ADMIN_RATE_LIMIT, 60, 1, 10000),
  message: 'Admin rate limit exceeded'
});

function requireSameOrigin(req, res, next) {
  if (!isAllowedOrigin(req.get('origin'), req.get('host'))) {
    return res.status(403).json({ error: 'Cross-origin request denied' });
  }
  return next();
}

// For state-changing endpoints: the Origin header must be present and match.
// Browsers always send it on non-GET requests, so this only turns away clients
// that are not a browser at all.
function requireSameOriginStrict(req, res, next) {
  if (!isAllowedOrigin(req.get('origin'), req.get('host'), { allowMissing: false })) {
    return res.status(403).json({ error: 'Cross-origin request denied' });
  }
  return next();
}

// serve favicon assets
app.get('/favicon.svg', (req, res) => {
  res.sendFile(path.join(__dirname, '../favicon.svg'));
});
// minimal ico fallback: reuse svg with correct content type if no .ico provided
app.get('/favicon.ico', (req, res) => {
  res.type('image/svg+xml');
  res.sendFile(path.join(__dirname, '../favicon.svg'));
});

// App icons for the manifest and iOS home screens (icons/), a fixed directory.
app.use('/icons', express.static(path.join(__dirname, '../icons'), { index: false }));

// Health
app.get('/health', (_req, res) => res.json({ ok: true }));

// Where Overpass answers come from and how long misses take, for /admin.
// Registered ahead of the proxy route so it sees every response.
const overpassStats = new OverpassStats();
app.use('/api/overpass', overpassStats.middleware());

// serve index.html from ../index.html
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../index.html'));
});

app.get('/config.js', (_req, res) => {
  res.type('application/javascript');
  res.setHeader('Cache-Control', 'no-store');
  const config = { overpassUrl: '/api/overpass' };
  // The "Local Tiles" layer exists only when there is a tile server to proxy.
  if (TILE_URL_TEMPLATE) config.tileUrl = '/tiles/{z}/{x}/{y}.png';
  res.send(`window.WOR_CONFIG = Object.freeze(${JSON.stringify(config)});`);
});

// Client assets, served explicitly so nothing outside this list is reachable.
// .mjs needs an explicit type: not every Express/mime version maps it.
const STATIC_ASSETS = {
  '/app.js': { file: '../app.js', type: 'text/javascript' },
  '/geo.mjs': { file: '../geo.mjs', type: 'text/javascript' },
  '/osmApi.mjs': { file: '../osmApi.mjs', type: 'text/javascript' },
  '/fitToGeoJSON.mjs': { file: '../fitToGeoJSON.mjs', type: 'text/javascript' },
  // Lets phones add the app to the home screen with a name, icon and a
  // "Find water near me" shortcut. No service worker: the app is no use
  // offline, since every answer comes from OpenStreetMap.
  '/manifest.webmanifest': { file: '../manifest.webmanifest', type: 'application/manifest+json' },
  '/styles.css': { file: '../styles.css', type: 'text/css' },
  // built by `npm run build:css`
  '/tailwind.css': { file: '../tailwind.css', type: 'text/css' },
  '/test.html': { file: '../tests/test.html', type: 'text/html' },
  // Third-party libraries, served from node_modules at the versions in
  // package.json rather than from unpkg and jsdelivr: either CDN being down
  // used to mean no map at all, and each was a DNS and TLS handshake more on a
  // phone before anything drew.
  '/vendor/leaflet/leaflet.js': { file: '../node_modules/leaflet/dist/leaflet.js', type: 'text/javascript' },
  '/vendor/leaflet/leaflet.css': { file: '../node_modules/leaflet/dist/leaflet.css', type: 'text/css' },
  '/vendor/togeojson.umd.js': { file: '../node_modules/@tmcw/togeojson/dist/togeojson.umd.js', type: 'text/javascript' },
  '/vendor/togpx.js': { file: '../node_modules/togpx/togpx.js', type: 'text/javascript' }
};

// A missing library is a broken page, so refuse to start rather than serve it.
for (const [route, { file }] of Object.entries(STATIC_ASSETS)) {
  if (!fs.existsSync(path.join(__dirname, file))) {
    throw new Error(`Static asset for ${route} is missing: ${file}. Run npm install.`);
  }
}

for (const [route, { file, type }] of Object.entries(STATIC_ASSETS)) {
  app.get(route, (_req, res) => {
    res.type(type);
    // The client modules are versioned by query string in index.html, but a
    // stale bundle is worse than a revalidation round-trip: browsers were
    // holding an old app.js across deploys because nothing told them not to.
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, file));
  });
}
// leaflet.css loads its control and marker images relative to itself.
app.use('/vendor/leaflet/images', express.static(path.join(__dirname, '../node_modules/leaflet/dist/images'), { index: false }));

// Basic auth middleware for admin endpoints
function requireBasicAuth(req, res, next) {
  const expectedUser = process.env.ADMIN_USER;
  const expectedPass = process.env.ADMIN_PASS;
  if (!expectedUser || !expectedPass) {
    return res.status(503).send('Admin access is not configured');
  }
  const header = req.headers['authorization'] || '';
  if (!header.startsWith('Basic ')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Admin"');
    return res.status(401).send('Auth required');
  }
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx < 0) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Admin"');
    return res.status(401).send('Invalid credentials');
  }
  const user = decoded.slice(0, idx);
  const pass = decoded.slice(idx + 1);
  if (safeEqual(user, expectedUser) && safeEqual(pass, expectedPass)) return next();
  res.setHeader('WWW-Authenticate', 'Basic realm="Admin"');
  return res.status(401).send('Invalid credentials');
}

// Uploads are anonymous by design, so these are what stand between the volume and
// a filler (see server/routeStorage.js). MAX_ROUTE_DB_BYTES stays below the disk,
// which filling would take the whole app down rather than just this endpoint.
const MAX_ROUTE_DB_BYTES = positiveInteger(
  process.env.MAX_ROUTE_DB_BYTES,
  512 * 1024 * 1024,
  1024 * 1024,
  64 * 1024 * 1024 * 1024
);
const UPLOAD_DAILY_BYTES = positiveInteger(
  process.env.UPLOAD_DAILY_BYTES,
  128 * 1024 * 1024,
  1024 * 1024,
  64 * 1024 * 1024 * 1024
);
const ROUTE_RETENTION_DAYS = positiveInteger(process.env.ROUTE_RETENTION_DAYS, 90, 1, 36500);
const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;

async function purgeExpired() {
  try {
    const deleted = await purgeExpiredRoutes();
    if (deleted) console.log('[routes] deleted expired routes', { deleted });
  } catch (e) {
    console.error('[routes] purge failed', e);
  }
}

// API: Save a route (raw GPX plus summary), or with share: true get a link to it
// body: { filename, gpxText, bbox, routeKm, waypointsCount, waterPoints, share }
app.post('/api/routes', uploadLimiter, requireSameOriginStrict, routeUploadJson, async (req, res) => {
  try {
    const validation = validateRoutePayload(req.body);
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }
    const { filename, gpxText, bbox, routeKm, waypointsCount, waterPoints, share } = validation.value;
    // Store only the coarse network, never the full address: a GPX track plus a
    // full IP identifies a person, and this endpoint takes no authentication.
    const clientIp = anonymizeIp(req.ip || req.socket?.remoteAddress || null);
    const result = await storeUpload(
      { filename, gpxText, bbox, routeKm, waypointsCount, waterPoints, clientIp },
      { share, retentionDays: ROUTE_RETENTION_DAYS, dailyBudgetBytes: UPLOAD_DAILY_BYTES, maxBytes: MAX_ROUTE_DB_BYTES }
    );
    if (result.outcome === 'over_budget') {
      return res.status(429).json({ error: 'The server has taken in as many routes as it can today. Try again tomorrow.' });
    }
    if (result.outcome === 'full') {
      return res.status(507).json({ error: 'Route storage is full' });
    }
    // One line per upload rather than three; the details are in the row. Never
    // the tokens: a share link in the logs is a way in to someone's route.
    console.log('[POST /api/routes] saved', { id: result.id, shared: !!result.shareToken, filename, routeKm, waypointsCount });
    return res.json({ ok: true, id: result.id, shareToken: result.shareToken, deleteToken: result.deleteToken });
  } catch (e) {
    console.error('[POST /api/routes] Error:', e);
    return res.status(500).json({ error: 'Failed to save route' });
  }
});

// API: Retrieve shared route by token (public, rate-limited)
app.get('/api/shared-routes/:token', proxyLimiter, async (req, res) => {
  try {
    const token = parseShareToken(req.params.token);
    if (!token) {
      return res.status(400).json({ error: 'Invalid share token' });
    }
    const row = await getRouteByShareToken(token);
    if (!row) {
      return res.status(404).json({ error: 'Route not found' });
    }
    return res.json({
      ok: true,
      filename: row.filename,
      gpxText: row.gpxText,
      bbox: row.bbox,
      routeKm: row.routeKm,
      waypointsCount: row.waypointsCount,
      waterPoints: row.waterPoints,
      shareToken: row.shareToken
    });
  } catch (e) {
    console.error('[GET /api/shared-routes/:token] Error:', e);
    return res.status(500).json({ error: 'Failed to retrieve shared route' });
  }
});

// API: Delete a shared route, for whoever holds the token it was created with.
app.delete('/api/shared-routes/:token', uploadLimiter, requireSameOriginStrict, async (req, res) => {
  try {
    const token = parseShareToken(req.params.token);
    if (!token) {
      return res.status(400).json({ error: 'Invalid share token' });
    }
    const outcome = await deleteSharedRoute(token, req.get('x-delete-token'));
    if (outcome === 'missing') return res.status(404).json({ error: 'Route not found' });
    if (outcome === 'forbidden') return res.status(403).json({ error: 'That is not the delete token for this route' });
    return res.json({ ok: true });
  } catch (e) {
    console.error('[DELETE /api/shared-routes/:token] Error:', e);
    return res.status(500).json({ error: 'Failed to delete shared route' });
  }
});

// API: List routes (protected). Paged: ?limit= (max 1000) &offset=
app.get('/api/routes', adminLimiter, requireBasicAuth, async (req, res) => {
  try {
    const [page, total] = await Promise.all([
      listRoutes({ limit: req.query.limit, offset: req.query.offset }),
      countRoutes()
    ]);
    return res.json({ ok: true, total, ...page });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Failed to list routes' });
  }
});

// API: Delete route (protected)
app.delete('/api/routes/:id', adminLimiter, requireSameOriginStrict, requireBasicAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid id' });
    const result = await deleteRouteById(id);
    if (!result || !result.deletedCount) {
      return res.status(404).json({ error: 'Not found' });
    }
    return res.json({ ok: true, deleted: result.deletedCount });
  } catch (e) {
    console.error('[DELETE /api/routes/:id] error', e);
    return res.status(500).json({ error: 'Failed to delete route' });
  }
});

// Optional GeoIP lookup with caching. Uses ipapi.co (no key) unless GEOIP_URL
// is provided. Off by default: it forwards visitor addresses to a third party,
// so switching it on is an explicit choice the operator has to make.
const GEOIP_ENABLED = process.env.ENABLE_GEOIP === 'true';
const GEOIP_CACHE = new Map();
const GEOIP_TTL_MS = 1000 * 60 * 60; // 1 hour
const PRIVATE_IP_RE = /^(?:127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[0-1])\.\d+\.\d+|::1|fc00:|fe80:)/;

function isPrivateIp(ip) {
  try {
    return PRIVATE_IP_RE.test(String(ip));
  } catch {
    return true;
  }
}

function cacheGet(ip) {
  const item = GEOIP_CACHE.get(ip);
  if (!item) return null;
  if (Date.now() - item.t > GEOIP_TTL_MS) {
    GEOIP_CACHE.delete(ip);
    return null;
  }
  return item.v;
}

function cacheSet(ip, value) {
  GEOIP_CACHE.set(ip, { v: value, t: Date.now() });
}

app.get('/api/geoip/:ip', adminLimiter, requireBasicAuth, async (req, res) => {
  if (!GEOIP_ENABLED) return res.json({ ok: true, location: '' });
  const ip = String(req.params.ip || '').trim();
  if (!net.isIP(ip)) return res.status(400).json({ error: 'valid IP required' });
  if (isPrivateIp(ip)) return res.json({ ok: true, location: '' });
  const cached = cacheGet(ip);
  if (cached !== null && cached !== undefined) {
    return res.json({ ok: true, location: cached });
  }
  try {
    const base = process.env.GEOIP_URL || 'https://ipapi.co/{ip}/json/';
    const url = base.replace('{ip}', encodeURIComponent(ip));
    const controller = new AbortController();
    const timeoutMs = Number(process.env.GEOIP_TIMEOUT_MS || 6000);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const r = await fetch(url, { signal: controller.signal, headers: { 'Accept': 'application/json' } });
      if (!r.ok) throw new Error('geoip upstream ' + r.status);
      const j = await r.json();
      const city = j.city || j.town || '';
      const region = j.region || j.region_code || j.state || '';
      const country = j.country_name || j.country || '';
      const parts = [city, region, country].filter(Boolean);
      const display = parts.join(', ');
      cacheSet(ip, display);
      return res.json({ ok: true, location: display });
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    cacheSet(ip, '');
    return res.json({ ok: true, location: '' });
  }
});

// Download endpoints (protected)
app.get('/api/routes/:id/original.gpx', adminLimiter, requireBasicAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).send('Invalid id');
    const row = await getRouteById(id);
    if (!row || !row.gpxText) return res.status(404).send('Not found');
    const fname = (row.filename && row.filename.replace(/[^a-zA-Z0-9_.-]+/g, '_')) || `route-${id}.gpx`;
    res.setHeader('Content-Type', 'application/gpx+xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    return res.send(row.gpxText);
  } catch (e) {
    console.error(e);
    return res.status(500).send('Failed to download');
  }
});

app.get('/api/routes/:id/enriched.gpx', adminLimiter, requireBasicAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).send('Invalid id');
    const row = await getRouteById(id);
    // Older rows carry a stored copy; newer ones are rebuilt from the original.
    const enriched = enrichedGpxForRow(row);
    if (!enriched) return res.status(404).send('Enriched GPX not found');
    const base = (row.filename && row.filename.replace(/[^a-zA-Z0-9_.-]+/g, '_').replace(/\.gpx$/i, '')) || `route-${id}`;
    const fname = `${base}-enriched.gpx`;
    res.setHeader('Content-Type', 'application/gpx+xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    return res.send(enriched);
  } catch (e) {
    console.error(e);
    return res.status(500).send('Failed to download');
  }
});

// Admin utilities (protected)
app.get('/api/admin/db.sqlite3', adminLimiter, requireBasicAuth, async (_req, res) => {
  try {
    if (process.env.ENABLE_DB_DOWNLOAD !== 'true') {
      return res.status(404).send('Not found');
    }
    if (!DB_PATH || !fs.existsSync(DB_PATH)) {
      return res.status(404).send('DB file not found');
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="routes.sqlite3"');
    const stream = fs.createReadStream(DB_PATH);
    stream.on('error', (e) => {
      console.error('[GET /api/admin/db.sqlite3] stream error', e);
      if (!res.headersSent) res.status(500);
      res.end('Failed to stream DB');
    });
    return stream.pipe(res);
  } catch (e) {
    console.error('[GET /api/admin/db.sqlite3] error', e);
    return res.status(500).send('Failed to download DB');
  }
});

app.get('/api/routes/all.zip', adminLimiter, requireBasicAuth, async (_req, res) => {
  try {
    const ids = await listRouteIds();
    const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
    const fname = `routes-${ts}.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);

    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on('warning', (err) => {
      console.warn('[GET /api/routes/all.zip] warning', err);
    });
    archive.on('error', (err) => {
      console.error('[GET /api/routes/all.zip] error', err);
      if (!res.headersSent) res.status(500);
      res.end('Archive error');
    });
    archive.pipe(res);

    // One route in memory at a time: the ids come from a cheap id-only query
    // and each GPX is appended and released before the next is read.
    for (const id of ids) {
      try {
        const full = await getRouteById(id);
        if (!full) continue;
        const baseSafe = (full.filename && full.filename.replace(/[^a-zA-Z0-9_.-]+/g, '_').replace(/\.gpx$/i, '')) || `route-${full.id}`;
        if (full.gpxText) {
          archive.append(full.gpxText, { name: `${baseSafe}.gpx` });
        }
        const enriched = enrichedGpxForRow(full);
        if (enriched) {
          archive.append(enriched, { name: `${baseSafe}-enriched.gpx` });
        }
      } catch (e) {
        console.warn('[GET /api/routes/all.zip] skipping route due to error', { id, error: e && e.message });
      }
    }

    await archive.finalize();
  } catch (e) {
    console.error('[GET /api/routes/all.zip] fatal error', e);
    return res.status(500).send('Failed to build ZIP');
  }
});

// API: how the Overpass proxy and its caches are doing (protected)
app.get('/api/admin/stats', adminLimiter, requireBasicAuth, async (_req, res) => {
  try {
    return res.json({
      ok: true,
      uptimeS: Math.round(process.uptime()),
      overpass: overpassStats.snapshot(),
      gate: overpassGate.stats(),
      memoryCache: overpassCache.stats(),
      diskCache: await overpassDiskCache.stats()
    });
  } catch (e) {
    console.error('[GET /api/admin/stats] error', e);
    return res.status(500).json({ error: 'Failed to read stats' });
  }
});

// Admin page (protected)
app.get('/admin', adminLimiter, requireBasicAuth, (req, res) => {
  const nonce = res.locals.cspNonce;
  const dbDownloadLink = process.env.ENABLE_DB_DOWNLOAD === 'true'
    ? '<a href="/api/admin/db.sqlite3" class="px-3 py-2 rounded-lg bg-emerald-400 text-slate-900 font-medium hover:bg-emerald-300 transition text-sm inline-flex items-center gap-2">Download DB</a>'
    : '';
  res.type('html');
  res.send(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Routes Admin</title>
    <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/simple-datatables@9.0.3/dist/style.css" integrity="sha384-xnK68E/OAsSGcbvbeWEOyhjix2K7rBxt8Eytj/Ow9zuPG7WwFGGqMPQ8SbexlsL0" crossorigin="anonymous">
    <script nonce="${nonce}" src="https://cdn.tailwindcss.com/3.4.17" integrity="sha384-igm5BeiBt36UU4gqwWS7imYmelpTsZlQ45FZf+XBn9MuJbn4nQr7yx1yFydocC/K" crossorigin="anonymous"></script>
    <style nonce="${nonce}">body{background:#0f172a;color:#e2e8f0;font-family:system-ui, -apple-system, Segoe UI, Roboto, Ubuntu, Cantarell, Noto Sans, Helvetica, Arial, Apple Color Emoji, Segoe UI Emoji, Segoe UI Symbol} .wrap{max-width:1100px;margin:24px auto;padding:0 16px} .card{background:#0b1220;border:1px solid #1e293b;border-radius:12px;padding:16px} h1{font-size:18px;margin:0 0 12px} .table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch} #routesTable{width:100%} #routesTable td.route-cell{max-width:340px;white-space:normal;word-break:break-word;overflow-wrap:anywhere} @media (max-width:720px){ #routesTable td.route-cell{max-width:220px} } #stats{display:grid;grid-template-columns:auto 1fr;gap:4px 16px;margin:0;font-size:14px} #stats dt{color:#64748b} #stats dd{margin:0;font-variant-numeric:tabular-nums}</style>
  </head>
  <body class="bg-slate-950 text-slate-100">
    <div class="wrap">
      <h1 class="m-0 text-lg tracking-wide font-semibold">Saved Routes</h1>
      <div class="card mb-3 flex gap-2 flex-wrap">
        <a href="/api/routes/all.zip" class="px-3 py-2 rounded-lg bg-sky-400 text-slate-900 font-medium hover:bg-sky-300 transition text-sm inline-flex items-center gap-2">Download all</a>
        ${dbDownloadLink}
      </div>
      <div class="card">
        <div class="table-wrap">
        <table id="routesTable" class="display">
          <thead>
            <tr>
              <th>ID</th>
              <th>Filename</th>
              <th>Size (KB)</th>
              <th>Route (km)</th>
              <th>Waypoints</th>
              <th>Uploaded</th>
              <th>IP</th>
              <th>Location</th>
              <th>Downloads</th>
            </tr>
          </thead>
          <tbody></tbody>
        </table>
        </div>
      </div>
      <div class="card mt-3">
        <h2 class="m-0 mb-2 text-sm font-semibold tracking-wide">Overpass and caches</h2>
        <dl id="stats"></dl>
      </div>
    </div>
    <script nonce="${nonce}">
      (async () => {
        const dl = document.getElementById('stats');
        const add = (label, value) => {
          const dt = document.createElement('dt');
          dt.textContent = label;
          const dd = document.createElement('dd');
          dd.textContent = value;
          dl.append(dt, dd);
        };
        try {
          const resp = await fetch('/api/admin/stats', { headers: { 'Accept': 'application/json' } });
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          const s = await resp.json();
          const o = s.overpass;
          const u = o.upstream;
          const pct = (x) => (x == null ? '—' : Math.round(x * 100) + '%');
          const sec = (ms) => (ms == null ? '—' : (ms / 1000).toFixed(1) + ' s');
          const mb = (b) => (b / 1048576).toFixed(1) + ' MB';
          const squares = (n) => n + (n === 1 ? ' square' : ' squares');
          const counts = (obj) => Object.entries(obj).map(([k, v]) => k + ' ' + v).join(', ') || '—';
          add('Since', new Date(o.since).toLocaleString() + ' (' + Math.round(s.uptimeS / 3600) + ' h up)');
          add('Requests', String(o.requests));
          add('From cache', pct(o.cacheHitRate) + ' (' + counts(o.byCache) + ')');
          add('Statuses', counts(o.byStatus));
          add('Overpass wait', u.misses ? 'median ' + sec(u.p50Ms) + ', p95 ' + sec(u.p95Ms) + ', max ' + sec(u.maxMs) + ' over ' + u.misses + (u.misses === 1 ? ' miss' : ' misses') : 'no misses yet');
          add('Queue now', s.gate.active + ' running, ' + s.gate.waiting + ' waiting; ' + s.gate.coalesced + ' shared, ' + s.gate.refused + ' refused');
          add('Memory cache', squares(s.memoryCache.size) + ', ' + mb(s.memoryCache.bytes));
          add('Disk cache', s.diskCache ? squares(s.diskCache.entries) + ', ' + mb(s.diskCache.bytes) : 'off');
        } catch (e) {
          add('Stats', 'unavailable: ' + (e && e.message || e));
        }
      })();
    </script>
    <script nonce="${nonce}" src="https://cdn.jsdelivr.net/npm/simple-datatables@9.0.3/dist/umd/simple-datatables.js" integrity="sha384-qknKzrIWsL9I5CVZxbBKS2IOVnXBRjl0gucgQ7xGPQLH6yN7agkTKPtOyGg2ujCl" crossorigin="anonymous" defer></script>
    <script nonce="${nonce}">
      document.addEventListener('DOMContentLoaded', async () => {
        try {
          const resp = await fetch('/api/routes?limit=1000', { headers: { 'Accept': 'application/json' } });
          const data = await resp.json();
          const routes = (data && data.routes) || [];
          const total = (data && data.total) || routes.length;
          if (total > routes.length) {
            const note = document.createElement('p');
            note.className = 'text-slate-400 text-sm mb-2';
            note.textContent = 'Showing the newest ' + routes.length + ' of ' + total + ' routes.';
            document.querySelector('.card').before(note);
          }
          const tbody = document.querySelector('#routesTable tbody');
          const ipLocCache = new Map();

          async function resolveLocation(ip) {
            if (!ip) return '';
            if (ipLocCache.has(ip)) return ipLocCache.get(ip);
            try {
              const r = await fetch('/api/geoip/' + encodeURIComponent(ip), { headers: { 'Accept': 'application/json' } });
              if (!r.ok) throw new Error('geoip failed');
              const j = await r.json();
              const loc = (j && j.location) || '';
              ipLocCache.set(ip, loc);
              return loc;
            } catch (e) {
              ipLocCache.set(ip, '');
              return '';
            }
          }

          function appendTextCell(row, value, className) {
            const cell = document.createElement('td');
            if (className) cell.className = className;
            cell.textContent = value == null ? '' : String(value);
            row.appendChild(cell);
            return cell;
          }

          routes.forEach(r => {
            const tr = document.createElement('tr');
            const kb = r.fileSize ? Math.round(r.fileSize / 1024) : '';
            appendTextCell(tr, r.id);
            appendTextCell(tr, r.filename, 'route-cell');
            appendTextCell(tr, kb);
            appendTextCell(tr, r.routeKm);
            appendTextCell(tr, r.waypointsCount);
            appendTextCell(tr, r.uploadedAt);
            appendTextCell(tr, r.clientIp, 'route-cell');
            const locTd = appendTextCell(tr, r.clientIp ? '…' : '', 'location-cell');
            const downloads = document.createElement('td');
            const original = document.createElement('a');
            original.href = '/api/routes/' + encodeURIComponent(r.id) + '/original.gpx';
            original.target = '_blank';
            original.rel = 'noopener';
            original.textContent = 'Original';
            downloads.appendChild(original);
            if (r.hasEnriched) {
              downloads.appendChild(document.createTextNode(' | '));
              const enriched = document.createElement('a');
              enriched.href = '/api/routes/' + encodeURIComponent(r.id) + '/enriched.gpx';
              enriched.target = '_blank';
              enriched.rel = 'noopener';
              enriched.textContent = 'Enriched';
              downloads.appendChild(enriched);
            }
            tr.appendChild(downloads);
            tbody.appendChild(tr);

            if (r.clientIp && locTd) {
              resolveLocation(r.clientIp).then(loc => {
                locTd.textContent = loc || '';
              });
            }
          });
          const dt = new simpleDatatables.DataTable('#routesTable', { searchable: true, sortable: true, perPage: 25 });

          // Add Delete column and buttons after table is initialized
          const table = document.querySelector('#routesTable');
          const theadRow = table.querySelector('thead tr');
          const th = document.createElement('th');
          th.textContent = 'Actions';
          theadRow.appendChild(th);

          const rows = table.querySelectorAll('tbody tr');
          rows.forEach((row) => {
            const idCell = row.children[0];
            const id = Number(idCell && idCell.textContent);
            const td = document.createElement('td');
            const btn = document.createElement('button');
            btn.textContent = '🗑️ Delete';
            btn.className = 'px-2 py-1 rounded bg-red-500/90 hover:bg-red-400 text-slate-900 text-sm';
            btn.addEventListener('click', async () => {
              if (!confirm('Delete route #' + id + '? This cannot be undone.')) return;
              try {
                const resp = await fetch('/api/routes/' + id, { method: 'DELETE' });
                if (!resp.ok) {
                  const j = await resp.json().catch(() => ({}));
                  throw new Error(j && j.error || ('HTTP ' + resp.status));
                }
                // remove row from table and redraw
                row.remove();
                dt.refresh();
              } catch (e) {
                alert('Failed to delete: ' + (e && e.message || e));
              }
            });
            td.appendChild(btn);
            row.appendChild(td);
          });
        } catch (e) {
          console.error(e);
          alert('Failed to load routes');
        }
      });
    </script>
  </body>
</html>`);
});

//
//
// Overpass proxy: accepts form-urlencoded with `data` or JSON { query }
async function readUpstreamBody(response, maxBytes) {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw Object.assign(new Error('Upstream response exceeds size limit'), { code: RESPONSE_TOO_LARGE });
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw Object.assign(new Error('Upstream response exceeds size limit'), { code: RESPONSE_TOO_LARGE });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

const overpassCache = new OverpassCache({
  maxEntries: positiveInteger(process.env.OVERPASS_CACHE_MAX_ENTRIES, 200, 1, 100000),
  maxBytes: positiveInteger(process.env.OVERPASS_CACHE_MAX_BYTES, 64 * 1024 * 1024, 0, 2 * 1024 * 1024 * 1024),
  ttlMs: positiveInteger(process.env.OVERPASS_CACHE_TTL_MS, 6 * 60 * 60 * 1000, 0, 7 * 24 * 60 * 60 * 1000)
});

// The machine stops when idle, which empties the memory cache above, so route
// searches are also kept on the volume. In a separate file so it never counts
// against MAX_ROUTE_DB_BYTES, and so it can simply be deleted.
const overpassDiskCache = new OverpassDiskCache({
  path: process.env.OVERPASS_CACHE_DB_PATH || path.join(path.dirname(DB_PATH), 'overpass-cache.sqlite3'),
  maxBytes: positiveInteger(process.env.OVERPASS_DISK_CACHE_MAX_BYTES, 128 * 1024 * 1024, 0, 16 * 1024 * 1024 * 1024),
  ttlMs: positiveInteger(process.env.OVERPASS_DISK_CACHE_TTL_MS, 3 * 24 * 60 * 60 * 1000, 0, 30 * 24 * 60 * 60 * 1000),
  // Kept past freshness for when Overpass cannot answer (see sendStaleOverpass).
  staleMs: positiveInteger(process.env.OVERPASS_DISK_CACHE_STALE_MS, 30 * 24 * 60 * 60 * 1000, 0, 365 * 24 * 60 * 60 * 1000)
});
overpassDiskCache.open();

// Overpass gives each IP a couple of slots, and every rider shares this
// server's IP, so the cap is server-wide (see server/overpassGate.js).
const overpassGate = new OverpassGate({
  maxConcurrent: positiveInteger(process.env.OVERPASS_MAX_CONCURRENT, 2, 1, 32),
  maxQueue: positiveInteger(process.env.OVERPASS_MAX_QUEUE, 100, 0, 10000)
});

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

/**
 * Send an Overpass answer from the caches, which hold every body gzipped.
 *
 * OSM JSON shrinks to a fifth or less, so the caches hold several times as many
 * squares in the same bytes, a rider on a phone downloads a fraction of it, and
 * nothing is compressed again per request. Every browser accepts gzip; for a
 * client that does not, the body is unpacked here.
 */
async function sendOverpassBody(req, res, body) {
  res.setHeader('Vary', 'Accept-Encoding');
  if (req.acceptsEncodings('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    return res.send(body);
  }
  return res.send(await gunzip(body));
}

/**
 * When Overpass cannot answer, an older answer for the same square beats an
 * error: fountains do not move in a week, and an error leaves a hole in the
 * route that reads as "no water here". Only for answers a smaller box cannot
 * fix (busy, down, timed out), and only route kinds, which are the ones kept
 * on disk.
 *
 * @returns {Promise<boolean>} whether a stale answer was sent
 */
async function sendStaleOverpass(req, res, kind, key, reason) {
  if (!isPersistedKind(kind)) return false;
  const stale = await overpassDiskCache.getStale(key);
  if (!stale) return false;
  console.warn('[POST /api/overpass] upstream failed, serving a stale answer', {
    key,
    ageHours: Math.round(stale.ageMs / 3600000),
    reason
  });
  res.setHeader('Content-Type', stale.contentType);
  res.setHeader('X-Cache', 'STALE');
  res.setHeader('Age', String(Math.round(stale.ageMs / 1000)));
  await sendOverpassBody(req, res, stale.body);
  return true;
}

/** 400 and 413 mean the box is too big, which the client fixes by splitting. */
const isUpstreamFailure = (status) => status === 429 || status >= 500;

// Overpass proxy. Takes { bbox, kind } and builds the query here; it never
// forwards client-supplied query text (see server/overpassQuery.js).
app.post('/api/overpass', proxyLimiter, requireSameOriginStrict, smallJson, async (req, res) => {
  const kind = String(req.body?.kind || 'water');
  if (!QUERY_KINDS.includes(kind)) {
    return res.status(400).json({ error: `kind must be one of: ${QUERY_KINDS.join(', ')}` });
  }
  const validation = validateBbox(req.body?.bbox);
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error });
  }

  // OSM data for a bbox moves on the order of days, so a short-lived cache
  // costs nothing in freshness and keeps repeat loads off the public endpoint.
  const key = cacheKey(kind, validation.value);
  const cached = overpassCache.get(key);
  if (cached) {
    res.setHeader('Content-Type', cached.contentType);
    res.setHeader('X-Cache', 'HIT');
    return sendOverpassBody(req, res, cached.body);
  }
  const stored = isPersistedKind(kind) ? await overpassDiskCache.get(key) : null;
  if (stored) {
    overpassCache.set(key, stored.body, stored.contentType);
    res.setHeader('Content-Type', stored.contentType);
    res.setHeader('X-Cache', 'DISK');
    return sendOverpassBody(req, res, stored.body);
  }

  try {
    // Identical requests share one upstream query, and the cache write happens
    // once, in that query.
    const upstream = await overpassGate.run(key, OVERPASS_TIMEOUT_MS, async (remainingMs) => {
      const answer = await queryUpstreams({
        urls: OVERPASS_UPSTREAMS,
        body: 'data=' + encodeURIComponent(buildQueryForKind(kind, validation.value)),
        userAgent: OVERPASS_USER_AGENT,
        attemptTimeoutMs: OVERPASS_ATTEMPT_TIMEOUT_MS,
        totalTimeoutMs: remainingMs,
        fetchImpl: fetch,
        readBody: (response) => readUpstreamBody(response, OVERPASS_MAX_RESPONSE_BYTES),
        log: (message) => console.warn(message)
      });
      // Only successful bodies are worth keeping; an error page cached for six
      // hours would be far worse than re-asking.
      if (!answer.ok) return answer;
      const ct = answer.contentType || 'application/json; charset=utf-8';
      const body = await gzip(answer.body);
      overpassCache.set(key, body, ct);
      if (isPersistedKind(kind)) overpassDiskCache.set(key, body, ct);
      return { ...answer, body, gzipped: true };
    });
    if (isUpstreamFailure(upstream.status) && await sendStaleOverpass(req, res, kind, key, `upstream ${upstream.status}`)) return;
    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.contentType || 'application/json; charset=utf-8');
    res.setHeader('X-Cache', 'MISS');
    if (upstream.gzipped) return sendOverpassBody(req, res, upstream.body);
    return res.send(upstream.body);
  } catch (err) {
    // A 413 tells the client to ask for a smaller box; a 502 would not. A busy
    // gate is a 503, which the client waits out and asks again.
    const status = err.code === RESPONSE_TOO_LARGE ? 413
      : err.code === GATE_BUSY ? 503
      : err.name === 'AbortError' ? 504
      : 502;
    if (status !== 413 && await sendStaleOverpass(req, res, kind, key, err.code || err.name || err.message)) return;
    if (err.code === GATE_BUSY) console.warn('[POST /api/overpass]', err.message, overpassGate.stats());
    else console.error('[POST /api/overpass] error', err);
    return res.status(status).send('Proxy error');
  }
});

// Tile proxy for a tile server of your own (TILE_URL_TEMPLATE)
app.get('/tiles/:z/:x/:y.png', tileLimiter, async (req, res) => {
  if (!TILE_URL_TEMPLATE) return res.status(404).send('No tile server is configured');
  const coordinates = validateTileCoordinates(req.params.z, req.params.x, req.params.y);
  if (!coordinates) return res.status(400).send('Invalid tile coordinates');
  const { z, x, y } = coordinates;
  const upstream = TILE_URL_TEMPLATE.replace('{z}', z).replace('{x}', x).replace('{y}', y);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TILE_TIMEOUT_MS);
    try {
      const upstreamResp = await fetch(upstream, {
        method: 'GET',
        signal: controller.signal,
        headers: {
          'User-Agent': process.env.TILE_USER_AGENT || 'water-on-route/1.0 (+local-proxy)'
        }
      });
      res.status(upstreamResp.status);
      res.setHeader('Content-Type', upstreamResp.headers.get('content-type') || 'image/png');
      if (!upstreamResp.ok) {
        // A 429 or 503 cached for an hour left a hole in the map long after
        // the tile server recovered.
        res.setHeader('Cache-Control', 'no-store');
        return res.send(await readUpstreamBody(upstreamResp, 64 * 1024));
      }
      res.setHeader('Cache-Control', 'public, max-age=3600');
      const buf = await readUpstreamBody(
        upstreamResp,
        TILE_MAX_RESPONSE_BYTES
      );
      res.setHeader('Content-Length', String(buf.length));
      return res.end(buf);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    const status = err.name === 'AbortError' ? 504 : 502;
    return res.status(status).send('Tile proxy error');
  }
});

app.use((err, _req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'Request body is too large' });
  }
  if (err) {
    console.error('[express] unhandled request error', err);
    return res.status(400).json({ error: 'Invalid request' });
  }
  return next();
});

function validateStartupConfiguration() {
  const adminUser = process.env.ADMIN_USER;
  const adminPass = process.env.ADMIN_PASS;
  if (IS_PRODUCTION && (!adminUser || !adminPass)) {
    throw new Error('ADMIN_USER and ADMIN_PASS are required in production');
  }
  if ((adminUser && !adminPass) || (!adminUser && adminPass)) {
    throw new Error('ADMIN_USER and ADMIN_PASS must be configured together');
  }
  if (adminUser && (adminUser.length < 4 || adminPass.length < 16)) {
    throw new Error('ADMIN_USER must be at least 4 characters and ADMIN_PASS at least 16 characters');
  }
}

validateStartupConfiguration();

initDatabase()
  .then(() => {
    // At startup too: the machine stops when idle, and may never see the interval.
    purgeExpired();
    setInterval(purgeExpired, PURGE_INTERVAL_MS).unref();
    app.listen(PORT, () => {
      console.log(`🍎 Local proxy listening on http://localhost:${PORT}`);
      console.log(`🍯 Overpass upstream: ${OVERPASS_UPSTREAMS.join(' → ')}`);
      console.log(`🍯 Tile upstream: ${TILE_URL_TEMPLATE || 'none (browsers load OpenStreetMap tiles directly)'}`);
      console.log(`㏈ - Database initialized at ${DB_PATH}`);
    });
  })
  .catch((err) => {
    console.error('Failed to init DB', err);
    process.exit(1);
  });


