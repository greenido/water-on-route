/**
 * Water on Route — Client App
 * Purpose: Leaflet-based GPX/FIT viewer that finds near-route water points via Overpass
 *          and exports an enriched GPX with waypoints.
 *
 * Dependencies provided by HTML (globals), served from /vendor at the versions in package.json:
 *   - Leaflet (L)
 *   - toGeoJSON
 *   - togpx
 *
 * ESM imports:
 *   - fetchOSMWaterPointsAdaptive from ./osmApi.mjs
 *   - parseFitToGeoJSON from ./fitToGeoJSON.mjs
 *   - geometry helpers from ./geo.mjs
 *
 * Each loaded file is persisted at most once (see saveRoute); rendering is a
 * pure view concern and must stay free of side effects.
 *
 * UX features:
 *   - Drag & drop or file picker for GPX / FIT
 *   - Base layer switcher and animated water markers
 *   - Keyboard: '?' help, 'N' new, 'L' load, 'D' download, 'F' refill, 'C' coffee, 'W' waypoints, 'M' near me
 *   - Near me: no route needed; lists the closest water, cafés, shops and fuel
 *     around the rider's location (also opened by ?near in the URL)
 */

import {
  fetchRoutePoints,
  dedupePointsByTypeId,
  waterSubtypeLabel,
  rankCoffeePoints,
  rankRefillPoints,
  refillLabel,
  refillConfidence,
  refillExpectation,
  fetchOSMNearbyPoints,
  nearbySpots,
  nearbyLabel,
  directionsUrl,
  waterCaution,
  waterWaypointName,
} from './osmApi.mjs';
import { parseFitToGeoJSON } from './fitToGeoJSON.mjs';
import {
  computeBBoxFromGeoJSON,
  routeTiles,
  computeRouteLengthKm,
  filterPointsNearRoute,
  buildRouteIndex,
  sortPointsAlongRoute,
  longestDryStretch,
  elevationProfile,
  formatKm,
  bboxAroundPoint,
  compassPoint,
  formatMeters,
  formatPassesKm,
  ridePasses,
} from './geo.mjs';

// Basic UI elements
const fileInput = document.getElementById('gpxFile');
const dropZone = document.getElementById('dropZone');
const statusEl = document.getElementById('status');
const errorEl = document.getElementById('error');
const loadingEl = document.getElementById('loading');
const loadingTextEl = document.getElementById('loadingText');
const loadingElapsedEl = document.getElementById('loadingElapsed');
const loadingQuoteEl = document.getElementById('loadingQuote');
const loadingQuoteTextEl = document.getElementById('loadingQuoteText');
const loadingQuoteByEl = document.getElementById('loadingQuoteBy');
let busyCount = 0;
let busyStartedAt = 0;
let busyTimer = null;
const downloadBtn = document.getElementById('downloadBtn');
const shareBtn = document.getElementById('shareBtn');
const unshareBtn = document.getElementById('unshareBtn');
const radiusSelect = document.getElementById('radiusSelect');
const saveRouteToggle = document.getElementById('saveRouteToggle');
const summaryEl = document.getElementById('summary');
const summaryDistanceEl = document.getElementById('summaryDistance');
const summaryCountEl = document.getElementById('summaryCount');
const dryStretchEl = document.getElementById('dryStretch');
const dryStretchValueEl = document.getElementById('dryStretchValue');
const refillEffectEl = document.getElementById('refillEffect');
const unconfirmedEffectEl = document.getElementById('unconfirmedEffect');
const waterListEl = document.getElementById('waterList');
const profilePanel = document.getElementById('profilePanel');
const profileSvg = document.getElementById('profile');
const profileHint = document.getElementById('profileHint');
let selectedRadiusMeters = Number(radiusSelect?.value) || 150;

// Whether the user lets us keep their route server-side. Remembered per device;
// the checkbox in the HTML carries the default for a first-time visitor.
const SAVE_ROUTE_PREF_KEY = 'wor.saveRoute';
function readSaveRoutePreference() {
  try {
    const stored = localStorage.getItem(SAVE_ROUTE_PREF_KEY);
    if (stored === 'true' || stored === 'false') return stored === 'true';
  } catch (_) { /* private mode: fall through to the markup default */ }
  return saveRouteToggle ? saveRouteToggle.checked : true;
}
let saveRouteEnabled = readSaveRoutePreference();
if (saveRouteToggle) {
  saveRouteToggle.checked = saveRouteEnabled;
  saveRouteToggle.addEventListener('change', () => {
    saveRouteEnabled = saveRouteToggle.checked;
    try { localStorage.setItem(SAVE_ROUTE_PREF_KEY, String(saveRouteEnabled)); } catch (_) {}
    showToast(saveRouteEnabled ? 'Routes will be saved on the server.' : 'Routes stay in your browser.');
  });
}
// Waypoints that came inside the route file (turn cues and the like). Remembered
// per device, like the save preference; shown by default.
const routeWaypointsControl = document.getElementById('routeWaypointsControl');
const routeWaypointsToggle = document.getElementById('routeWaypointsToggle');
const routeWaypointsCount = document.getElementById('routeWaypointsCount');
const SHOW_WAYPOINTS_PREF_KEY = 'wor.showRouteWaypoints';
let showRouteWaypoints = true;
try { showRouteWaypoints = localStorage.getItem(SHOW_WAYPOINTS_PREF_KEY) !== 'false'; } catch (_) {}
if (routeWaypointsToggle) {
  routeWaypointsToggle.checked = showRouteWaypoints;
  routeWaypointsToggle.addEventListener('change', () => setRouteWaypointsVisible(routeWaypointsToggle.checked));
}
// Top nav + help modal elements
const navNewBtn = document.getElementById('navNewBtn');
const navHelpBtn = document.getElementById('navHelpBtn');
const navCoffeeBtn = document.getElementById('navCoffeeBtn');
const navRefillBtn = document.getElementById('navRefillBtn');
const nearMeBtn = document.getElementById('nearMeBtn');
const nearbyPanel = document.getElementById('nearbyPanel');
const nearbyRadiusEl = document.getElementById('nearbyRadius');
const nearbyFiltersEl = document.getElementById('nearbyFilters');
const nearbyListEl = document.getElementById('nearbyList');
const nearbyEmptyEl = document.getElementById('nearbyEmpty');
const nearbyRefreshBtn = document.getElementById('nearbyRefreshBtn');
const nearbyWiderBtn = document.getElementById('nearbyWiderBtn');
const helpModal = document.getElementById('helpModal');
const helpOverlay = document.getElementById('helpOverlay');
const helpPanel = document.getElementById('helpPanel');
const helpCloseBtn = document.getElementById('helpCloseBtn');
const helpOkBtn = document.getElementById('helpOkBtn');

// Map setup
const map = L.map('map', { zoomControl: true, zoomAnimation: true });
const baseTileOptions = {
  // Allow overscaling beyond native zoom to avoid gaps when zooming in
  maxZoom: 22,
  maxNativeZoom: 19,
  attribution: '© OpenStreetMap contributors',
  // Keep nearby tiles around to reduce holes during fast pan/zoom
  keepBuffer: 6,
  // Request tiles when the map is idle to avoid flooding during animation
  updateWhenIdle: true,
  // Ensure CORS works with the proxy and CDN
  crossOrigin: true,
  // The page sends no Referer at all (helmet's default), and OpenStreetMap's
  // tile servers turn away requests without one. The origin is enough.
  referrerPolicy: 'strict-origin-when-cross-origin'
};

// Define popular base layers
// The a/b/c subdomains are deprecated: over HTTP/2 one host is faster.
const osmStandard = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  ...baseTileOptions,
  attribution: '© OpenStreetMap contributors'
});
const openTopo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
  ...baseTileOptions,
  maxNativeZoom: 17,
  attribution: 'Map data: © OpenStreetMap contributors, SRTM | Map style: © OpenTopoMap (CC-BY-SA)'
});
const esriWorldImagery = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
  ...baseTileOptions,
  maxNativeZoom: 19,
  attribution: 'Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community'
});
const localTiles = (window.WOR_CONFIG && window.WOR_CONFIG.tileUrl)
  ? L.tileLayer(window.WOR_CONFIG.tileUrl, {
      ...baseTileOptions,
      attribution: 'Local tiles | © OpenStreetMap contributors'
    })
  : null;

const baseLayers = {
  'OSM Standard': osmStandard,
  'OpenTopoMap (Terrain)': openTopo,
  'Esri WorldImagery (Satellite)': esriWorldImagery,
  ...(localTiles ? { 'Local Tiles': localTiles } : {})
};

(localTiles || osmStandard).addTo(map);

// Helper to attach robust retry handlers to any base layer
function attachTileRetryHandlers(layer) {
  if (!layer) return;
  layer.on('tileerror', (e) => {
    const img = e.tile;
    if (!img) return;
    const tries = Number(img.getAttribute('data-retry') || '0');
    if (tries >= 3) return;
    const src = img.getAttribute('src') || '';
    try {
      const url = new URL(src, window.location.href);
      url.searchParams.set('retry', String(tries + 1));
      url.searchParams.set('_t', String(Date.now()));
      img.setAttribute('data-retry', String(tries + 1));
      const delay = (tries + 1) * 400;
      setTimeout(() => { img.src = url.toString(); }, delay);
    } catch (_) {
      const sep = src.includes('?') ? '&' : '?';
      const next = src + sep + 'retry=' + (tries + 1) + '&_t=' + Date.now();
      img.setAttribute('data-retry', String(tries + 1));
      const delay = (tries + 1) * 400;
      setTimeout(() => { img.src = next; }, delay);
    }
  });
  layer.on('tileload', (e) => {
    if (e && e.tile) e.tile.removeAttribute('data-retry');
  });
}

// Attach retry handlers to all defined base layers
attachTileRetryHandlers(osmStandard);
attachTileRetryHandlers(openTopo);
attachTileRetryHandlers(esriWorldImagery);
attachTileRetryHandlers(localTiles);

// The layers control can hide route waypoints too; keep the sidebar box honest.
map.on('overlayadd overlayremove', (e) => {
  if (e.layer === routeWaypointLayer) setRouteWaypointsVisible(e.type === 'overlayadd');
});

// Center on user's current location at startup
/**
 * Only if they already let this site see their location (by using "Find water
 * near me", say).
 *
 * This used to ask on every page load, before the rider had done anything, so
 * the first thing a new visitor met was a permission prompt for a reason the
 * page had not given. Now the prompt only comes from "Find water near me",
 * which says what it is for. Everyone else starts on the world view.
 */
function centerMapOnUser() {
  const worldView = () => map.setView([20, 0], 2);
  worldView();
  if (!('geolocation' in navigator) || !navigator.permissions?.query) return;
  navigator.permissions.query({ name: 'geolocation' }).then((permission) => {
    if (permission.state !== 'granted') return;
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        // A route or a near-me search that got there first decides the view.
        if (routeLayer || nearby.origin) return;
        map.setView([coords.latitude, coords.longitude], 13);
      },
      () => {},
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 5 * 60 * 1000 }
    );
  }, () => {});
}
centerMapOnUser();

let routeLayer = null;
let routeWaypointLayer = null;
let currentRouteGeoJSON = null;
// Leaflet stacks markers by latitude, so a route pin just south of a fountain
// covers it. Lift everything we found above the file's own waypoints.
const POI_Z_OFFSET = 1000;
let waterLayer = L.layerGroup().addTo(map);
const baseWaterIcon = (tags) => L.divIcon({
  className: waterCaution(tags) ? 'water-marker water-unconfirmed' : 'water-marker',
  html: '💧',
  iconSize: [24, 24],
  iconAnchor: [12, 12]
});
let refillLayer = L.layerGroup().addTo(map);
// Distinct glyphs per tier: a guaranteed tap and a "worth a try" cemetery
// should not look identical on the map.
const REFILL_ICONS = { certain: '🚰', likely: '⛽', maybe: '🚻' };
const refillIcon = (confidence) => L.divIcon({
  className: `water-marker refill-${confidence}`,
  html: REFILL_ICONS[confidence] || REFILL_ICONS.maybe,
  iconSize: [24, 24],
  iconAnchor: [12, 12]
});
let coffeeLayer = L.layerGroup().addTo(map);
const baseCoffeeIcon = () => L.divIcon({ className: 'water-marker', html: '☕', iconSize: [24, 24], iconAnchor: [12, 12] });
// Near me draws on its own layer so a route search and a roadside search can
// share the map without clearing each other.
let nearbyLayer = L.layerGroup().addTo(map);
let originalGpxText = '';
let foundWaterPoints = [];
let foundCoffeePoints = [];
let foundRefillPoints = [];
let nearRefillPoints = [];
// The near-route water points currently drawn, so a refill search arriving
// later can redraw the summary without re-filtering water.
let lastNearWaterPoints = [];
let layersControl = null;
// Name of the file currently loaded, and whether it has already been persisted.
// Guards against re-uploading the same route on every radius change.
let currentRouteFilename = 'route.gpx';
let savedRouteForFile = false;
let currentShareToken = null;
// Route projected once per file; radius changes and exports reuse it.
let currentRouteIndex = null;
let currentRouteKm = 0;

// Layers control: allow switching base maps and toggling overlays
layersControl = L.control.layers(baseLayers, { 'Water Points': waterLayer, 'Refill Stops': refillLayer, 'Coffee': coffeeLayer, 'Near me': nearbyLayer }, { collapsed: true }).addTo(map);

// Helpers
function setStatus(msg) {
  statusEl.textContent = msg || '';
  renderSearchPill();
  // While busy, the overlay hides the sidebar, so it carries the same message.
  if (busyCount > 0 && msg && loadingTextEl) loadingTextEl.textContent = msg;
}

// What the rider is waiting for, in their words rather than the API's.
const MSG_WATER = 'Finding water along your route …';
const MSG_REFILL = 'Looking for places to refill: shops, fuel stations, campsites …';
const MSG_COFFEE = 'Looking for coffee stops along your route …';

/**
 * Status callback for the Overpass fetches, which report how many boxes have
 * come back. A single box is not worth mentioning.
 */
function overpassProgress(base) {
  return (done) => setStatus(done > 1 ? `${base} ${done} map sections checked` : base);
}

// Search out to the widest radius on offer, so changing the radius later can
// re-filter what is already here without asking again.
const WIDEST_RADIUS_M = Math.max(2000, ...Array.from(radiusSelect?.options || [], (o) => Number(o.value) || 0));

const COVERAGE_LABELS = { water: 'water', refill: 'refill stops', coffee: 'coffee' };
// Kinds whose last search left holes, as { failedTiles, totalTiles }.
const coverageGaps = {};

/** Tell the rider which searches came back incomplete, and what that means. */
function renderCoverageWarning() {
  const el = document.getElementById('coverageWarning');
  if (!el) return;
  const kinds = Object.keys(coverageGaps);
  el.hidden = kinds.length === 0;
  if (!kinds.length) return;
  const nothingBack = kinds.every((kind) => coverageGaps[kind].failedTiles === coverageGaps[kind].totalTiles);
  const parts = kinds.map((kind) => `${COVERAGE_LABELS[kind]} (${coverageGaps[kind].failedTiles} of ${coverageGaps[kind].totalTiles} map sections)`);
  document.getElementById('coverageText').textContent = nothingBack
    ? `OpenStreetMap's servers are too busy right now to check this route for ${kinds.map((kind) => COVERAGE_LABELS[kind]).join(', ')}. ` +
      'That says nothing about whether there are stops on it. Try again in a minute.'
    : `OpenStreetMap's server could not check part of this route for ${parts.join(', ')}. ` +
      'Stops there are missing, so the real dry stretch may be shorter than shown.';
}

function clearCoverageGaps() {
  for (const kind of Object.keys(coverageGaps)) delete coverageGaps[kind];
  renderCoverageWarning();
}

// Route searches running now, by kind. They run behind the page, so the rider can
// start something else meanwhile, and a new route has to be able to stop them.
const routeSearches = new Map();

// The overlay is for a short wait. On a busy day a search can take minutes, and
// the route is already on the map to look at while it runs.
const OVERLAY_MAX_MS = 15000;

function cancelRouteSearches() {
  for (const controller of routeSearches.values()) controller.abort();
  routeSearches.clear();
  renderSearchPill();
}

/** Progress for a search the overlay has stepped away from. */
function renderSearchPill() {
  const pill = document.getElementById('searchPill');
  if (!pill) return;
  pill.hidden = routeSearches.size === 0 || busyCount > 0;
  document.getElementById('searchPillText').textContent = statusEl.textContent;
}

/**
 * Search the grid squares around a route, drawing results as each one arrives.
 *
 * What is already known stays while the search runs and when part of it fails:
 * the sections that came back last time on "Try again", or a shared route's saved
 * water points. A search that finishes in full replaces it.
 *
 * @param {'water'|'refill'|'coffee'} kind
 * @param {object} route
 * @param {string} message status line
 * @param {Array<object>} known
 * @param {(points: Array<object>) => void} draw called with partial results
 * @returns {Promise<Array<object>|null>} the points to show, or null when there is
 *   nothing to show: the search was cancelled, or nothing came back and nothing
 *   was known, which the coverage warning explains
 */
async function searchRoute(kind, route, message, known, draw) {
  routeSearches.get(kind)?.abort();
  const controller = new AbortController();
  routeSearches.set(kind, controller);
  delete coverageGaps[kind];
  renderCoverageWarning();

  let overlayUp = true;
  const liftOverlay = () => {
    if (!overlayUp) return;
    overlayUp = false;
    clearTimeout(overlayTimer);
    showLoading(false);
  };
  const overlayTimer = setTimeout(liftOverlay, OVERLAY_MAX_MS);
  // Before the first status, which must find the overlay up to land on it.
  showLoading(true);
  setStatus(message);
  const withKnown = (points) => dedupePointsByTypeId([...points, ...known]);

  try {
    const { points, failedTiles, totalTiles, lastError } = await fetchRoutePoints(
      kind,
      routeTiles(route, WIDEST_RADIUS_M),
      ({ points: soFar, doneTiles, failedTiles: failedSoFar, totalTiles: total }) => {
        setStatus(total > 1 ? `${message} ${doneTiles} of ${total} map sections checked` : message);
        if (doneTiles > failedSoFar && doneTiles < total) {
          liftOverlay();
          draw(withKnown(soFar));
        }
      },
      { signal: controller.signal, initialBackoffMs: 500, maxBackoffMs: 4000 }
    );
    if (!failedTiles) return points;

    console.warn(`[searchRoute] ${kind}: ${failedTiles} of ${totalTiles} sections failed`, lastError);
    coverageGaps[kind] = { failedTiles, totalTiles };
    renderCoverageWarning();
    const best = withKnown(points);
    if (failedTiles === totalTiles && !best.length) {
      setStatus('');
      return null;
    }
    return best;
  } catch (err) {
    if (controller.signal.aborted) return null;
    throw err;
  } finally {
    if (routeSearches.get(kind) === controller) routeSearches.delete(kind);
    liftOverlay();
    renderSearchPill();
  }
}

// Seconds after which the overlay explains the wait. Public Overpass
// regularly takes a minute or more on a long route.
const SLOW_AFTER_S = 20;

// Shown one at a time while the overlay is up. Attributions are to sources
// that are well documented; popular cycling quotes are often misattributed.
const LOADING_QUOTES = [
  { text: 'Life is like riding a bicycle. To keep your balance, you must keep moving.', by: 'Albert Einstein' },
  { text: 'Get a bicycle. You will not regret it, if you live.', by: 'Mark Twain, “Taming the Bicycle”' },
  { text: 'It never gets easier, you just go faster.', by: 'Greg LeMond' },
  { text: 'Ride lots.', by: 'Eddy Merckx, asked how to get better' },
  { text: 'Shut up, legs!', by: 'Jens Voigt' },
  { text: 'I think it has done more to emancipate women than anything else in the world.', by: 'Susan B. Anthony, on the bicycle (1896)' },
  { text: 'Thousands have lived without love, not one without water.', by: 'W. H. Auden' },
  { text: 'Those who think they have no time for bodily exercise will sooner or later have to find time for illness.', by: 'Edward Stanley, Earl of Derby (1873)' },
  { text: 'Drink before you are thirsty. By the time you feel it, you are already behind.', by: 'Ride tip' },
  { text: 'Fill both bottles at the last tap before the longest dry stretch, even if they are half full.', by: 'Ride tip' },
  { text: 'Fuel stations and corner shops almost always have water. Ask politely; most will fill a bottle.', by: 'Ride tip' },
  { text: 'In the heat, plan on roughly one bottle an hour, more on long climbs.', by: 'Ride tip' },
  { text: 'A café stop is not a break from training. It is part of it.', by: 'Ride tip' },
  { text: 'Every water point on this map was added by an OpenStreetMap volunteer. Spotted a missing one? You can add it.', by: 'Did you know' },
];
const QUOTE_EVERY_S = 7;
let quoteIndex = Math.floor(Math.random() * LOADING_QUOTES.length);

function showNextQuote() {
  if (!loadingQuoteEl) return;
  quoteIndex = (quoteIndex + 1) % LOADING_QUOTES.length;
  const { text, by } = LOADING_QUOTES[quoteIndex];
  loadingQuoteEl.classList.remove('quote-in');
  loadingQuoteTextEl.textContent = text;
  loadingQuoteByEl.textContent = by;
  // Reflow so re-adding the class restarts the fade.
  void loadingQuoteEl.offsetWidth;
  loadingQuoteEl.classList.add('quote-in');
}
function setError(msg) {
  if (!msg) { errorEl.hidden = true; errorEl.textContent = ''; return; }
  errorEl.hidden = false; errorEl.textContent = msg;
}
let toastEl = null;
let toastTimer = null;
function showToast(message, durationMs = 2000) {
  try {
    if (!toastEl) {
      const div = document.createElement('div');
      div.id = 'toast';
      div.className = 'rounded-lg border bg-slate-800 border-slate-700 text-slate-100 shadow-lg px-3 py-2 text-sm';
      div.style.position = 'fixed';
      div.style.left = '50%';
      div.style.transform = 'translateX(-50%)';
      div.style.bottom = '20px';
      div.style.opacity = '0';
      div.style.pointerEvents = 'none';
      div.style.transition = 'opacity 150ms ease';
      div.style.zIndex = '3000';
      document.body.appendChild(div);
      toastEl = div;
    }
    toastEl.textContent = message;
    toastEl.style.opacity = '1';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.style.opacity = '0';
    }, Number.isFinite(durationMs) ? durationMs : 2000);
  } catch (_) {}
}
/**
 * Busy overlay. Counted rather than a flag: a keyboard shortcut can start a
 * coffee search while the water query is still running, and the first one to
 * finish must not hide the overlay for the other.
 */
function showLoading(show) {
  if (!loadingEl) return;
  busyCount = Math.max(0, busyCount + (show ? 1 : -1));
  const busy = busyCount > 0;
  if (busy && !busyStartedAt) {
    busyStartedAt = Date.now();
    if (loadingTextEl) loadingTextEl.textContent = statusEl.textContent || 'Working …';
    if (loadingElapsedEl) loadingElapsedEl.textContent = '';
    showNextQuote();
    busyTimer = setInterval(() => {
      const secs = Math.round((Date.now() - busyStartedAt) / 1000);
      if (loadingElapsedEl) {
        loadingElapsedEl.textContent = secs >= SLOW_AFTER_S
          ? `${secs} s · OpenStreetMap's server is busy. Long routes can take a minute or two.`
          : `${secs} s`;
      }
      if (secs > 0 && secs % QUOTE_EVERY_S === 0) showNextQuote();
    }, 1000);
  } else if (!busy && busyStartedAt) {
    busyStartedAt = 0;
    clearInterval(busyTimer);
  }
  loadingEl.hidden = !busy;
  loadingEl.classList.toggle('show', busy);
  renderSearchPill();
}

function fitMapToGeoJSON(geojson) {
  const bounds = [];
  function add([lon, lat]) { bounds.push([lat, lon]); }
  function walk(coords) {
    if (typeof coords[0] === 'number') add(coords);
    else for (const c of coords) walk(c);
  }
  if (geojson.type === 'FeatureCollection') {
    for (const f of geojson.features) {
      const g = f.geometry; if (g) walk(g.coordinates);
    }
  } else if (geojson.type && geojson.coordinates) { walk(geojson.coordinates); }
  if (bounds.length) map.fitBounds(bounds);
}

/** Drop a route-owned layer from both the map and the layers control. */
function removeRouteOverlay(layer) {
  if (!layer) return;
  // Control first: once it lets go, removing from the map fires no overlayremove.
  try { if (layersControl) layersControl.removeLayer(layer); } catch (_) {}
  map.removeLayer(layer);
}

function setRouteWaypointsVisible(visible) {
  showRouteWaypoints = !!visible;
  try { localStorage.setItem(SHOW_WAYPOINTS_PREF_KEY, String(showRouteWaypoints)); } catch (_) {}
  if (routeWaypointsToggle) routeWaypointsToggle.checked = showRouteWaypoints;
  if (!routeWaypointLayer) return;
  if (showRouteWaypoints && !map.hasLayer(routeWaypointLayer)) routeWaypointLayer.addTo(map);
  if (!showRouteWaypoints && map.hasLayer(routeWaypointLayer)) map.removeLayer(routeWaypointLayer);
}

function renderRoute(geojson) {
  removeRouteOverlay(routeLayer);
  removeRouteOverlay(routeWaypointLayer);
  routeLayer = null;
  routeWaypointLayer = null;

  // The line and the file's own waypoints are separate layers so the
  // waypoints can be hidden without losing the route.
  const features = geojson.type === 'FeatureCollection' ? geojson.features : [geojson];
  const isPoint = (f) => /Point$/.test(f?.geometry?.type || '');
  const lines = features.filter((f) => !isPoint(f));
  const points = features.filter(isPoint);

  routeLayer = L.geoJSON({ type: 'FeatureCollection', features: lines }, { style: { color: '#3aa7ff', weight: 4 } });
  routeLayer.addTo(map);
  try { if (layersControl) layersControl.addOverlay(routeLayer, 'Route'); } catch (_) {}

  if (points.length) {
    routeWaypointLayer = L.geoJSON({ type: 'FeatureCollection', features: points });
    if (showRouteWaypoints) routeWaypointLayer.addTo(map);
    try { if (layersControl) layersControl.addOverlay(routeWaypointLayer, 'Route waypoints'); } catch (_) {}
  }
  if (routeWaypointsCount) routeWaypointsCount.textContent = `(${points.length})`;
  if (routeWaypointsControl) routeWaypointsControl.hidden = points.length === 0;

  fitMapToGeoJSON(geojson);
}

/**
 * The GPX exporter, loaded by index.html from /vendor.
 *
 * This used to fall back to injecting togpx 0.5.6 from jsdelivr and then to
 * importing it from esm.sh. Neither could ever run: index.html always defines
 * window.togpx first, the injected copy was a different version than the
 * pinned one, and esm.sh is not in the page's script-src, so the import was
 * blocked by CSP. A missing exporter is a broken deployment, so say that.
 *
 * @returns {Function} togpx
 */
function requireToGpx() {
  const toGpx = typeof window !== 'undefined' ? window.togpx : undefined;
  if (typeof toGpx !== 'function') {
    throw new Error('GPX exporter failed to load. Check your connection and reload the page.');
  }
  return toGpx;
}

/**
 * The displayed route as a FeatureCollection, preferring the Leaflet layer so
 * exports match exactly what the user sees.
 */
function currentRouteAsFeatureCollection() {
  const routeGeo = (routeLayer && typeof routeLayer.toGeoJSON === 'function')
    ? routeLayer.toGeoJSON()
    : currentRouteGeoJSON;
  if (!routeGeo) return { type: 'FeatureCollection', features: [] };
  const features = routeGeo.type === 'FeatureCollection' ? routeGeo.features : [routeGeo];
  // Hiding the file's waypoints is a view choice; the export still carries them.
  const waypoints = routeWaypointLayer ? routeWaypointLayer.toGeoJSON().features : [];
  return { type: 'FeatureCollection', features: [...features, ...waypoints] };
}

/**
 * Colour the dry-stretch callout by how much trouble it represents.
 * Thresholds are deliberately conservative: 25 km is roughly an hour of
 * riding, which is about as long as one bottle lasts in the heat.
 */
function dryStretchSeverity(gapKm) {
  if (gapKm >= 40) return { tone: 'border-red-500/50 bg-red-500/10 text-red-200', note: 'carry extra' };
  if (gapKm >= 25) return { tone: 'border-amber-500/50 bg-amber-500/10 text-amber-200', note: 'top up before it' };
  return { tone: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200', note: 'comfortable' };
}

/** Water the headline dry stretch may rely on. */
const confirmedWater = (points) => points.filter((p) => !waterCaution(p.tags));

/**
 * A line under the dry stretch: how far the gap shrinks once some less certain
 * stops are counted. Hidden when there are none of them.
 */
function renderDryEffect(el, confirmedDry, confirmed, extra, singular, plural) {
  if (!el) return;
  if (!extra.length) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const combined = longestDryStretch(currentRouteKm, [...confirmed, ...extra]);
  const saved = confirmedDry.gapKm - combined.gapKm;
  const noun = extra.length === 1 ? singular : plural;
  el.textContent = saved > 0.05
    ? `With ${extra.length} ${noun}: ${formatKm(combined.gapKm)} km (km ${formatKm(combined.startKm)} to ${formatKm(combined.endKm)})`
    : `${extra.length} ${noun} found, but none inside the dry stretch`;
}

/** Sidebar summary: distance, count, worst gap, and the stops in ride order. */
function renderSummary(points) {
  if (!summaryEl) return;
  if (!currentRouteIndex || currentRouteIndex.isEmpty) {
    summaryEl.hidden = true;
    return;
  }
  summaryEl.hidden = false;
  summaryDistanceEl.textContent = `${formatKm(currentRouteKm)} km`;
  const confirmed = confirmedWater(points);
  const unconfirmed = points.length - confirmed.length;
  summaryCountEl.textContent = unconfirmed ? `${confirmed.length} + ${unconfirmed} unconfirmed` : String(points.length);

  const dry = longestDryStretch(currentRouteKm, confirmed);
  // Mid-search the gap can only shrink, so it should not look like a verdict.
  const checking = routeSearches.has('water');
  const severity = checking
    ? { tone: 'border-slate-700 bg-slate-800 text-slate-200', note: 'still checking' }
    : dryStretchSeverity(dry.gapKm);
  dryStretchEl.className = `rounded-md border px-3 py-2 text-sm ${severity.tone}`;
  if (confirmed.length) {
    dryStretchValueEl.textContent = `${formatKm(dry.gapKm)} km — km ${formatKm(dry.startKm)} to ${formatKm(dry.endKm)} (${severity.note})`;
  } else if (checking) {
    dryStretchValueEl.textContent = 'Still checking the route for water';
  } else {
    dryStretchValueEl.textContent = `${formatKm(dry.gapKm)} km — no ${unconfirmed ? 'confirmed ' : ''}water found on this route`;
  }

  // Show what the less certain stops do to the worst gap. Kept as separate
  // lines rather than folded into the headline number, because neither an
  // untested spring nor a fuel station is the same promise as a tagged tap.
  renderDryEffect(unconfirmedEffectEl, dry, confirmed, points.filter((p) => waterCaution(p.tags)), 'unconfirmed source', 'unconfirmed sources');
  renderDryEffect(refillEffectEl, dry, confirmed, nearRefillPoints, 'refill stop', 'refill stops');

  waterListEl.replaceChildren();
  // One row per pass: an out-and-back meets its fountains again on the way home.
  for (const p of ridePasses(points)) {
    const li = document.createElement('li');
    li.className = 'flex items-baseline gap-2 text-slate-300';
    const km = document.createElement('span');
    km.className = 'tabular-nums text-slate-400 w-16 shrink-0';
    km.textContent = `km ${formatKm(p._alongKm)}`;
    const label = document.createElement('span');
    label.className = 'truncate';
    const name = (p.tags && (p.tags.name || p.tags.description)) || waterSubtypeLabel(p.tags);
    label.textContent = waterCaution(p.tags) ? `${name} (unconfirmed)` : name;
    li.append(km, label);
    waterListEl.appendChild(li);
  }
}

/**
 * Compact elevation strip with a tick for every water point.
 *
 * Drawn as inline SVG in a fixed 1000x100 viewBox and stretched to the panel
 * width, so there is no canvas sizing to keep in sync with layout.
 */
function renderProfile(points) {
  if (!profilePanel || !profileSvg) return;
  const samples = currentRouteIndex ? elevationProfile(currentRouteIndex) : [];
  const totalKm = currentRouteKm;
  if (!totalKm || samples.length < 2) {
    profilePanel.hidden = true;
    return;
  }
  profilePanel.hidden = false;

  const W = 1000, H = 100, PAD = 6;
  const eles = samples.map(s => s.ele);
  const minEle = Math.min(...eles);
  const maxEle = Math.max(...eles);
  const span = maxEle - minEle || 1;
  const xAt = (km) => Math.max(0, Math.min(W, (km / totalKm) * W));
  const yAt = (ele) => H - PAD - ((ele - minEle) / span) * (H - PAD * 2);

  profileSvg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const ns = 'http://www.w3.org/2000/svg';
  const parts = [];

  const area = document.createElementNS(ns, 'path');
  const line = samples.map((s, i) => `${i ? 'L' : 'M'}${xAt(s.km).toFixed(1)},${yAt(s.ele).toFixed(1)}`).join('');
  area.setAttribute('d', `${line}L${W},${H}L0,${H}Z`);
  area.setAttribute('fill', 'rgba(56,189,248,0.15)');
  parts.push(area);

  const stroke = document.createElementNS(ns, 'path');
  stroke.setAttribute('d', line);
  stroke.setAttribute('fill', 'none');
  stroke.setAttribute('stroke', '#38bdf8');
  stroke.setAttribute('stroke-width', '1.5');
  stroke.setAttribute('vector-effect', 'non-scaling-stroke');
  parts.push(stroke);

  // Shade the worst gap so it reads at a glance.
  const confirmed = confirmedWater(points);
  const dry = longestDryStretch(totalKm, confirmed);
  if (dry.gapKm > 0 && confirmed.length) {
    const band = document.createElementNS(ns, 'rect');
    band.setAttribute('x', String(xAt(dry.startKm)));
    band.setAttribute('y', '0');
    band.setAttribute('width', String(Math.max(1, xAt(dry.endKm) - xAt(dry.startKm))));
    band.setAttribute('height', String(H));
    band.setAttribute('fill', dry.gapKm >= 25 ? 'rgba(248,113,113,0.16)' : 'rgba(148,163,184,0.10)');
    parts.unshift(band);
  }

  for (const p of ridePasses(points)) {
    const x = xAt(p._alongKm);
    const tick = document.createElementNS(ns, 'line');
    const unconfirmed = !!waterCaution(p.tags);
    tick.setAttribute('x1', String(x));
    tick.setAttribute('x2', String(x));
    tick.setAttribute('y1', '0');
    tick.setAttribute('y2', String(H));
    tick.setAttribute('stroke', unconfirmed ? '#fbbf24' : '#22d3ee');
    if (unconfirmed) tick.setAttribute('stroke-dasharray', '4 4');
    tick.setAttribute('stroke-width', '1');
    tick.setAttribute('vector-effect', 'non-scaling-stroke');
    tick.setAttribute('opacity', '0.85');
    const title = document.createElementNS(ns, 'title');
    title.textContent = `km ${formatKm(p._alongKm)} — ${(p.tags && p.tags.name) || waterSubtypeLabel(p.tags)}`;
    tick.appendChild(title);
    parts.push(tick);
  }

  profileSvg.replaceChildren(...parts);
  profileHint.textContent = `${Math.round(minEle)}–${Math.round(maxEle)} m · ${formatKm(totalKm)} km`;
}

function renderWaterMarkers(points, animate = false) {
  waterLayer.clearLayers();
  points.forEach((p, idx) => {
    const name = p.tags && (p.tags.name || p.tags.description) || 'Water';
    const subtype = waterSubtypeLabel(p.tags);
    const lat = p.lat || p.center?.lat;
    const lon = p.lon || p.center?.lon;
    if (typeof lat !== 'number' || typeof lon !== 'number') return;
    const popup = document.createElement('div');
    const title = document.createElement('b');
    title.textContent = name;
    popup.appendChild(title);
    const subtypeLine = document.createElement('div');
    subtypeLine.textContent = subtype;
    popup.appendChild(subtypeLine);
    const caution = waterCaution(p.tags);
    if (caution) {
      const cautionLine = document.createElement('div');
      cautionLine.textContent = caution;
      popup.appendChild(cautionLine);
    }
    // Where it sits along the ride matters more than how far off-route it is.
    const positionLine = document.createElement('div');
    positionLine.textContent = [
      formatPassesKm(p),
      Number.isFinite(p._distanceM) ? `${Math.round(p._distanceM)} m off route` : null
    ].filter(Boolean).join(' · ');
    if (positionLine.textContent) popup.appendChild(positionLine);
    const mapsLink = document.createElement('a');
    mapsLink.href = `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(5)},${lon.toFixed(5)}`;
    mapsLink.target = '_blank';
    mapsLink.rel = 'noopener';
    mapsLink.textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    popup.appendChild(mapsLink);
    const marker = L.marker([lat, lon], { title: name, icon: baseWaterIcon(p.tags), zIndexOffset: POI_Z_OFFSET })
      .bindPopup(popup)
      .addTo(waterLayer);
    if (animate) {
      marker.on('add', () => {
        requestAnimationFrame(() => {
          const el = marker.getElement();
          if (el) {
            el.classList.add('drop-anim');
            el.style.animationDelay = `${Math.min(idx * 15, 600)}ms`;
          }
        });
      });
    }
  });

}

/**
 * Persist the loaded route once.
 *
 * This deliberately lives outside renderWaterMarkers: rendering happens again
 * on every radius change, and saving from there uploaded the whole GPX each
 * time, filling the database with duplicates of the same route.
 *
 * @param {Array<object>} points near-route water points at the current radius
 */
async function saveRoute(points) {
  if (!saveRouteEnabled) return;
  if (savedRouteForFile) return;
  if (!currentRouteGeoJSON || !Array.isArray(points) || points.length === 0) return;
  if (!originalGpxText) return;

  savedRouteForFile = true;
  try {
    // The enriched GPX is not uploaded: the server rebuilds it from the
    // original plus these water points, which halves both the request and the
    // stored row for a file that is entirely derivable.
    const payload = {
      filename: currentRouteFilename,
      gpxText: originalGpxText,
      bbox: computeBBoxFromGeoJSON(currentRouteGeoJSON),
      routeKm: Number(computeRouteLengthKm(currentRouteGeoJSON).toFixed(2)),
      waypointsCount: points.length,
      waterPoints: points
    };
    const resp = await fetch('/api/routes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  } catch (err) {
    // Saving is best-effort telemetry; never block the user's map on it.
    savedRouteForFile = false;
    console.warn('[saveRoute] failed to save route', err);
  }
}

// Proof that this device created a share link, so it can delete it later.
// Held per device: losing it only means the link has to be removed by the admin.
const SHARE_DELETE_TOKENS_KEY = 'wor.shareDeleteTokens';
let shareDeleteTokens = {};
try { shareDeleteTokens = JSON.parse(localStorage.getItem(SHARE_DELETE_TOKENS_KEY)) || {}; } catch (_) {}

function persistShareDeleteTokens() {
  try { localStorage.setItem(SHARE_DELETE_TOKENS_KEY, JSON.stringify(shareDeleteTokens)); } catch (_) {}
}

function setShareToken(token) {
  currentShareToken = token;
  if (unshareBtn) unshareBtn.hidden = !(token && shareDeleteTokens[token]);
}

/**
 * Asks the server for a link to the current route, storing it if need be. Only
 * ever called when the user clicks Share, whatever the save setting says.
 */
async function ensureRouteSaved() {
  if (currentShareToken) return currentShareToken;
  if (!currentRouteGeoJSON || !originalGpxText) return null;
  const points = lastNearWaterPoints || [];
  const payload = {
    filename: currentRouteFilename,
    gpxText: originalGpxText,
    bbox: computeBBoxFromGeoJSON(currentRouteGeoJSON),
    routeKm: Number(computeRouteLengthKm(currentRouteGeoJSON).toFixed(2)),
    waypointsCount: points.length,
    waterPoints: points,
    share: true
  };
  const resp = await fetch('/api/routes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!resp.ok) {
    const failure = await resp.json().catch(() => null);
    throw new Error(failure?.error || `HTTP ${resp.status}`);
  }
  const data = await resp.json();
  if (data && data.shareToken) {
    if (data.deleteToken) {
      shareDeleteTokens[data.shareToken] = data.deleteToken;
      persistShareDeleteTokens();
    }
    setShareToken(data.shareToken);
    savedRouteForFile = true;
    return currentShareToken;
  }
  return null;
}

/** Take the current route's share link down, for the device that created it. */
async function deleteShareLink() {
  const token = currentShareToken;
  const deleteToken = token && shareDeleteTokens[token];
  if (!deleteToken) return;
  if (!confirm('Delete this share link? Anyone who has it will no longer be able to open the route. This cannot be undone.')) return;
  setError('');
  try {
    const resp = await fetch(`/api/shared-routes/${encodeURIComponent(token)}`, {
      method: 'DELETE',
      headers: { 'X-Delete-Token': deleteToken }
    });
    // A 404 means it is already gone, which is what was asked for.
    if (!resp.ok && resp.status !== 404) {
      const failure = await resp.json().catch(() => null);
      throw new Error(failure?.error || `HTTP ${resp.status}`);
    }
    delete shareDeleteTokens[token];
    persistShareDeleteTokens();
    setShareToken(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('route');
    window.history.replaceState({}, '', url);
    showToast('Share link deleted.');
  } catch (err) {
    console.error('[deleteShareLink] failed', err);
    setError('Failed to delete the share link: ' + (err.message || String(err)));
  }
}

/**
 * Share the active route by copying or opening the native share sheet.
 */
async function shareRoute() {
  try {
    if (!routeLayer || !currentRouteGeoJSON) {
      setError('Please load a GPX route first.');
      return;
    }
    setError('');
    setStatus('Preparing share link …');
    // Only the save waits on the server; the share sheet must not sit under the overlay.
    let token;
    showLoading(true);
    try {
      token = await ensureRouteSaved();
    } finally {
      showLoading(false);
    }
    if (!token) {
      setError('Could not generate share link.');
      setStatus('');
      return;
    }
    const shareUrl = new URL('/', window.location.origin);
    shareUrl.searchParams.set('route', token);
    const urlStr = shareUrl.toString();

    try {
      window.history.replaceState({}, '', urlStr);
    } catch (_) {}

    if (navigator.share) {
      try {
        await navigator.share({
          title: `GPX Water Mapper — ${currentRouteFilename}`,
          text: `Check out this route on GPX Water Mapper (${currentRouteKm.toFixed(1)} km, ${lastNearWaterPoints.length} water stops)`,
          url: urlStr
        });
        setStatus('Route shared!');
        showToast('Route link shared!');
        return;
      } catch (shareErr) {
        if (shareErr && shareErr.name === 'AbortError') {
          setStatus('');
          return;
        }
      }
    }

    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(urlStr);
      showToast('Share link copied to clipboard!');
      setStatus('Share link copied to clipboard.');
    } else {
      prompt('Copy share link:', urlStr);
      setStatus('Share link ready.');
    }
  } catch (err) {
    console.error('[shareRoute] failed', err);
    setError('Failed to share route: ' + (err.message || String(err)));
    setStatus('');
  }
}

/**
 * Refill stops, drawn per confidence tier.
 *
 * Each popup leads with what to expect on arrival, because the whole point of
 * the tier is that you plan differently for a tagged tap than for a cemetery.
 */
function renderRefillMarkers(points, animate = false) {
  refillLayer.clearLayers();
  points.forEach((p, idx) => {
    const lat = p.lat ?? p.center?.lat;
    const lon = p.lon ?? p.center?.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

    const tags = p.tags || {};
    const kind = refillLabel(tags);
    const confidence = refillConfidence(tags);

    const popup = document.createElement('div');
    const title = document.createElement('b');
    title.textContent = tags.name || kind;
    popup.appendChild(title);

    const addLine = (text, className) => {
      if (!text) return;
      const line = document.createElement('div');
      if (className) line.className = className;
      line.textContent = text;
      popup.appendChild(line);
    };
    if (tags.name) addLine(kind);
    addLine(refillExpectation(tags));
    addLine([
      formatPassesKm(p),
      Number.isFinite(p._distanceM) ? `${Math.round(p._distanceM)} m off route` : null
    ].filter(Boolean).join(' · '));
    addLine(tags.opening_hours ? `Hours: ${tags.opening_hours}` : null);

    const mapsLink = document.createElement('a');
    mapsLink.href = `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(5)},${lon.toFixed(5)}`;
    mapsLink.target = '_blank';
    mapsLink.rel = 'noopener';
    mapsLink.textContent = 'Open in Google Maps';
    popup.appendChild(mapsLink);

    const marker = L.marker([lat, lon], { title: `${tags.name || kind} — ${refillExpectation(tags)}`, icon: refillIcon(confidence), zIndexOffset: POI_Z_OFFSET })
      .bindPopup(popup)
      .addTo(refillLayer);
    if (animate) {
      marker.on('add', () => {
        requestAnimationFrame(() => {
          const el = marker.getElement();
          if (el) {
            el.classList.add('drop-anim');
            el.style.animationDelay = `${Math.min(idx * 15, 600)}ms`;
          }
        });
      });
    }
  });
}

async function renderCoffeeMarkers(points, animate = false) {
  coffeeLayer.clearLayers();
  points.forEach((p, idx) => {
    const name = p.tags && (p.tags.name || p.tags.brand || p.tags.operator || p.tags.description) || 'Coffee';
    const lat = p.lat || p.center?.lat;
    const lon = p.lon || p.center?.lon;
    if (typeof lat !== 'number' || typeof lon !== 'number') return;
    // Build address and details
    const tags = p.tags || {};
    const addrParts = [
      tags['addr:housenumber'],
      tags['addr:street'],
    ].filter(Boolean);
    const cityParts = [
      tags['addr:city'] || tags['addr:town'] || tags['addr:village'],
      tags['addr:state'] || tags['addr:province'],
      tags['addr:postcode'],
    ].filter(Boolean);
    const addressLine = addrParts.length ? addrParts.join(' ') : '';
    const cityLine = cityParts.length ? cityParts.join(', ') : '';
    const fullAddress = [addressLine, cityLine].filter(Boolean).join(', ');

    const hours = tags['opening_hours'];
    const phone = tags['phone'] || tags['contact:phone'];
    const website = tags['website'] || tags['contact:website'];
    const operator = tags['operator'];
    const brand = tags['brand'];
    const cuisine = tags['cuisine'];

    const mapsUrl = `https://www.google.com/maps/search/${encodeURIComponent(name)}/@${lat.toFixed(5)},${lon.toFixed(5)},17z`;
    const popup = document.createElement('div');
    const title = document.createElement('b');
    title.textContent = name;
    popup.appendChild(title);

    const addDetail = (label, value) => {
      if (!value) return;
      const line = document.createElement('div');
      line.textContent = label ? `${label}: ${value}` : String(value);
      popup.appendChild(line);
    };
    addDetail('', fullAddress);
    addDetail('Hours', hours);
    if (phone && /^[+0-9().\s-]{3,30}$/.test(phone)) {
      const phoneLine = document.createElement('div');
      phoneLine.append('Phone: ');
      const phoneLink = document.createElement('a');
      phoneLink.href = `tel:${phone}`;
      phoneLink.textContent = phone;
      phoneLine.appendChild(phoneLink);
      popup.appendChild(phoneLine);
    }
    if (website) {
      try {
        const candidate = /^[a-z][a-z0-9+.-]*:/i.test(website) ? website : `https://${website}`;
        const websiteUrl = new URL(candidate);
        if (websiteUrl.protocol === 'http:' || websiteUrl.protocol === 'https:') {
          const websiteLine = document.createElement('div');
          const websiteLink = document.createElement('a');
          websiteLink.href = websiteUrl.href;
          websiteLink.target = '_blank';
          websiteLink.rel = 'noopener';
          websiteLink.textContent = 'Website';
          websiteLine.appendChild(websiteLink);
          popup.appendChild(websiteLine);
        }
      } catch (_) {}
    }
    addDetail('Operator', operator);
    addDetail('Brand', brand);
    addDetail('Cuisine', cuisine);
    const mapsLink = document.createElement('a');
    mapsLink.href = mapsUrl;
    mapsLink.target = '_blank';
    mapsLink.rel = 'noopener';
    mapsLink.textContent = 'Open in Google Maps';
    popup.appendChild(mapsLink);

    const marker = L.marker([lat, lon], { title: name, icon: baseCoffeeIcon(), zIndexOffset: POI_Z_OFFSET })
      .bindPopup(popup)
      .addTo(coffeeLayer);
    if (animate) {
      marker.on('add', () => {
        requestAnimationFrame(() => {
          const el = marker.getElement();
          if (el) {
            el.classList.add('drop-anim');
            el.style.animationDelay = `${Math.min(idx * 15, 600)}ms`;
          }
        });
      });
    }
  });
}

/**
 * Forget everything found for the current route. Every result belongs to one
 * route: a refill stop's km means nothing on the next file, and leaving it in
 * place put the old route's stops into the new route's dry stretch.
 */
function clearRouteResults() {
  waterLayer.clearLayers();
  refillLayer.clearLayers();
  coffeeLayer.clearLayers();
  foundWaterPoints = [];
  foundCoffeePoints = [];
  foundRefillPoints = [];
  nearRefillPoints = [];
  lastNearWaterPoints = [];
  // Off until this route's search succeeds, or a failed search would still
  // offer an "enriched" download with no water in it.
  downloadBtn.disabled = true;
  if (shareBtn) shareBtn.disabled = true;
  if (summaryEl) summaryEl.hidden = true;
  if (waterListEl) waterListEl.replaceChildren();
  if (refillEffectEl) { refillEffectEl.hidden = true; refillEffectEl.textContent = ''; }
  if (unconfirmedEffectEl) { unconfirmedEffectEl.hidden = true; unconfirmedEffectEl.textContent = ''; }
  if (profilePanel) profilePanel.hidden = true;
  if (profileSvg) profileSvg.replaceChildren();
}

// Reset app state and UI
function resetApp() {
  try {
    setError('');
    // Remove layers
    removeRouteOverlay(routeLayer);
    removeRouteOverlay(routeWaypointLayer);
    routeLayer = null;
    routeWaypointLayer = null;
    if (routeWaypointsControl) routeWaypointsControl.hidden = true;
    cancelRouteSearches();
    clearRouteResults();
    clearNearby();
    // Reset state
    currentRouteGeoJSON = null;
    originalGpxText = '';
    currentRouteFilename = 'route.gpx';
    savedRouteForFile = false;
    setShareToken(null);
    currentRouteIndex = null;
    currentRouteKm = 0;
    // Clear route query param from URL if present
    try {
      const currentUrl = new URL(window.location.href);
      if (currentUrl.searchParams.has('route')) {
        currentUrl.searchParams.delete('route');
        const newSearch = currentUrl.searchParams.toString();
        const newUrl = currentUrl.pathname + (newSearch ? `?${newSearch}` : '') + currentUrl.hash;
        window.history.replaceState({}, '', newUrl);
      }
    } catch (_) {}
    // Clear inputs and status
    if (fileInput) fileInput.value = '';
    if (dropZone && dropZone.classList) dropZone.classList.remove('dragover');
    clearCoverageGaps();
    setStatus('Load a GPX or FIT file to begin.');
    // Re-center view
    centerMapOnUser();
    // Notify user
    showToast('Map cleaned.');
  } catch (_) {}
}

// Help modal controls
function showHelpModal(show) {
  if (!helpModal) return;
  const isShow = !!show;
  const focusableSelectors = 'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])';
  const focusTrap = () => {
    if (!isShow) return;
    const focusables = helpModal.querySelectorAll(focusableSelectors);
    if (focusables.length) {
      const first = helpPanel || focusables[0];
      if (first && typeof first.focus === 'function') first.focus();
    }
  };
  if (isShow) {
    helpModal.classList.remove('hidden');
    helpModal.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    if (helpOverlay) helpOverlay.classList.add('opacity-100');
    if (helpPanel) {
      helpPanel.classList.remove('opacity-0', 'translate-y-4', 'scale-95');
    }
    setTimeout(focusTrap, 0);
  } else {
    helpModal.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
    if (helpOverlay) helpOverlay.classList.remove('opacity-100');
    if (helpPanel) {
      helpPanel.classList.add('opacity-0', 'translate-y-4', 'scale-95');
    }
    // Wait for fade before hiding
    setTimeout(() => { helpModal.classList.add('hidden'); }, 180);
  }
}

function routeFileKind(file) {
  const name = (file?.name || '').toLowerCase();
  if (name.endsWith('.fit')) return 'fit';
  if (name.endsWith('.gpx')) return 'gpx';
  // Fallback by MIME when extension is missing
  const type = (file?.type || '').toLowerCase();
  if (type.includes('gpx') || type.includes('xml')) return 'gpx';
  return null;
}

const MAX_ROUTE_FILE_BYTES = 8 * 1024 * 1024;

async function parseGpxFile(file) {
  const text = await file.text();
  const parser = new DOMParser();
  const xml = parser.parseFromString(text, 'application/xml');
  const geojson = toGeoJSON.gpx(xml);
  if (!geojson || !geojson.features || geojson.features.length === 0) {
    throw new Error('No features found in GPX.');
  }
  // Only once it parses: a bad file must not replace the route still on screen.
  originalGpxText = text;
  return geojson;
}

async function parseFitFile(file) {
  const buffer = await file.arrayBuffer();
  const geojson = await parseFitToGeoJSON(buffer);
  // Persist a GPX representation so admin/original downloads still work
  originalGpxText = requireToGpx()(geojson, { creator: 'GPX Water Mapper (from FIT)' });
  return geojson;
}

async function parseRouteFile(file) {
  if (file?.size > MAX_ROUTE_FILE_BYTES) {
    throw new Error('File is too large. Please upload a .gpx or .fit file up to 8 MB.');
  }
  const kind = routeFileKind(file);
  if (kind === 'fit') return parseFitFile(file);
  if (kind === 'gpx') return parseGpxFile(file);
  throw new Error('Unsupported file type. Please upload a .gpx or .fit file.');
}

function combineToEnrichedGpx(geojsonRoute, waterPoints, radiusMeters, routeIndex = currentRouteIndex) {
  // Only include water points close to the route per selected radius
  const nearPoints = filterPointsNearRoute(geojsonRoute, waterPoints, radiusMeters, routeIndex);
  const waypointFeatures = nearPoints
    .filter(p => typeof (p.lat ?? p.center?.lat) === 'number' && typeof (p.lon ?? p.center?.lon) === 'number')
    .map(p => {
      const lat = p.lat ?? p.center.lat;
      const lon = p.lon ?? p.center.lon;
      const type = waterSubtypeLabel(p.tags) || p._type || 'water';
      // The ride position makes the waypoints useful on a head unit, where they
      // otherwise arrive as a row of identically named dots.
      return {
        type: 'Feature',
        properties: { name: waterWaypointName(p), type },
        geometry: { type: 'Point', coordinates: [lon, lat] }
      };
    });
  const combined = {
    type: 'FeatureCollection',
    features: [...geojsonRoute.features, ...waypointFeatures]
  };
  return requireToGpx()(combined, { creator: 'GPX Water Mapper' });
}

function download(filename, text) {
  const blob = new Blob([text], { type: 'application/gpx+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

/** Storage name for an upload; FIT routes are persisted as their GPX rendering. */
function storageFilenameFor(file) {
  const name = (file?.name || 'route.gpx').trim() || 'route.gpx';
  return /\.fit$/i.test(name) ? name.replace(/\.fit$/i, '.gpx') : name;
}

/** Mirrors server/security.parseShareToken — keep the two in sync. */
function parseShareToken(token) {
  if (typeof token !== 'string') return null;
  let value = token.trim().replace(/[\u200B-\u200D\uFEFF]/g, '');
  if (!value) return null;
  value = value.split(/[?#&/]/)[0];
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  }
  value = value.replace(/^<+/, '').replace(/[>)"'\],.]+$/, '');
  return /^[A-Za-z0-9_-]{6,64}$/.test(value) ? value : null;
}

async function loadSharedRoute(token) {
  const parsed = parseShareToken(token);
  if (!parsed) {
    setError('This share link is not valid. Ask the sender to share the route again.');
    setStatus('Load a GPX or FIT file to begin.');
    return;
  }
  setError('');
  setStatus('Loading shared route …');
  showLoading(true);
  let geojson;
  let savedPoints;
  try {
    const resp = await fetch(`/api/shared-routes/${encodeURIComponent(parsed)}`);
    if (!resp.ok) {
      const payload = await resp.json().catch(() => null);
      if (resp.status === 404) {
        throw new Error(payload?.error || 'Shared route not found or link has expired.');
      }
      throw new Error(payload?.error || `Failed to load shared route (HTTP ${resp.status})`);
    }
    const data = await resp.json();
    if (!data || !data.gpxText) {
      throw new Error('Shared route data is invalid.');
    }

    currentRouteFilename = data.filename || 'shared-route.gpx';
    originalGpxText = data.gpxText;
    setShareToken(data.shareToken || parsed);
    savedRouteForFile = true;

    // Parse GPX to GeoJSON
    const parser = new DOMParser();
    const xml = parser.parseFromString(data.gpxText, 'application/xml');
    geojson = toGeoJSON.gpx(xml);
    if (!geojson || !geojson.features || geojson.features.length === 0) {
      throw new Error('No features found in shared GPX.');
    }

    currentRouteGeoJSON = geojson;
    renderRoute(geojson);
    currentRouteIndex = buildRouteIndex(geojson);
    currentRouteKm = currentRouteIndex.totalM / 1000;
    savedPoints = Array.isArray(data.waterPoints) ? data.waterPoints : [];
  } catch (e) {
    console.error(e);
    setError(e.message || String(e));
    setStatus('Load a GPX or FIT file to begin.');
    return;
  } finally {
    showLoading(false);
  }

  // The saved points show straight away, and stand in if the live search fails.
  const near = await findWaterOnRoute(geojson, savedPoints);
  if (near) setStatus(`Loaded shared route: ${currentRouteFilename} (${near.length} near-route water points).`);
}

async function handleRouteFile(file) {
  setError('');
  setStatus(`Parsing ${file.name} …`);
  const geojson = await parseRouteFile(file);
  cancelRouteSearches();
  clearRouteResults();
  renderRoute(geojson);
  currentRouteGeoJSON = geojson;
  // A new file is a new route: allow exactly one save for it.
  currentRouteFilename = storageFilenameFor(file);
  savedRouteForFile = false;
  setShareToken(null);
  // Project the route once; every later radius change and export reuses this.
  currentRouteIndex = buildRouteIndex(geojson);
  currentRouteKm = currentRouteIndex.totalM / 1000;
  clearCoverageGaps();
  await findWaterOnRoute(geojson);
}

/** Put water results on the map and in the summary, as far as they have got. */
function drawWater(geojson, points) {
  const animate = foundWaterPoints.length === 0;
  const changed = points.length !== foundWaterPoints.length;
  foundWaterPoints = points;
  // Ride order, not proximity order: this is the sequence you meet them in.
  const near = sortPointsAlongRoute(filterPointsNearRoute(geojson, points, selectedRadiusMeters, currentRouteIndex));
  // Redrawing would close any popup the rider has opened meanwhile.
  if (changed) renderWaterMarkers(near, animate);
  lastNearWaterPoints = near;
  renderSummary(near);
  renderProfile(near);
  return near;
}

/**
 * The water search for the loaded route, and everything drawn from it.
 *
 * @param {object} geojson
 * @param {Array<object>} [known] points to keep showing until there is better
 * @returns {Promise<Array<object>|null>} near-route points, or null with nothing to show
 */
async function findWaterOnRoute(geojson, known = foundWaterPoints) {
  try {
    // Started first, so that drawing the known points already reads as "checking".
    const search = searchRoute('water', geojson, MSG_WATER, known, (points) => drawWater(geojson, points));
    if (known.length) drawWater(geojson, known);
    const results = await search;
    if (!results) return null;
    const near = drawWater(geojson, results);
    setStatus(`Found ${near.length} near-route water points (${results.length} total).`);
    downloadBtn.disabled = false;
    if (shareBtn) shareBtn.disabled = false;
    // Save once, after the route is on screen, and never block rendering on it.
    // Not while part of the search is missing: the stored points would be short,
    // and "Try again" comes back through here.
    if (!coverageGaps.water) saveRoute(near);
    return near;
  } catch (e) {
    console.error(e);
    setError(e.message || String(e));
    setStatus('');
    return null;
  }
}

// Events
fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  if (f) handleRouteFile(f).catch(err => setError(err.message || String(err)));
});

dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault(); dropZone.classList.remove('dragover');
  const f = e.dataTransfer?.files?.[0];
  if (f) handleRouteFile(f).catch(err => setError(err.message || String(err)));
});

downloadBtn.addEventListener('click', () => {
  try {
    if (!routeLayer) return;
    const gpx = combineToEnrichedGpx(currentRouteAsFeatureCollection(), foundWaterPoints, selectedRadiusMeters);
    download('enriched.gpx', gpx);
  } catch (e) {
    setError(e.message || String(e));
  }
});

if (shareBtn) {
  shareBtn.addEventListener('click', () => {
    shareRoute().catch(err => setError(err.message || String(err)));
  });
}

if (unshareBtn) {
  unshareBtn.addEventListener('click', () => { deleteShareLink(); });
}

setStatus('Load a GPX or FIT file to begin.');
// Ensure loading overlay is hidden on initial load until a file is processed

console.log('-- Ensuring loading overlay is hidden on initial load until a file is processed');
showLoading(false);

// React to radius changes: re-filter and animate markers
if (radiusSelect) {
  radiusSelect.addEventListener('change', () => {
    const val = Number(radiusSelect.value);
    selectedRadiusMeters = Number.isFinite(val) ? val : selectedRadiusMeters;
    if (!routeLayer) return;
    setStatus(`Updating results for ${selectedRadiusMeters} m …`);
    showLoading(true);
    try {
      const routeFC = currentRouteAsFeatureCollection();
      const msgs = [];
      if (foundWaterPoints.length) {
        const nearW = sortPointsAlongRoute(filterPointsNearRoute(routeFC, foundWaterPoints, selectedRadiusMeters, currentRouteIndex));
        renderWaterMarkers(nearW, true);
        lastNearWaterPoints = nearW;
        renderSummary(nearW);
        renderProfile(nearW);
        msgs.push(`water ${nearW.length}/${foundWaterPoints.length}`);
      }
      if (foundRefillPoints.length) {
        nearRefillPoints = rankRefillPoints(filterPointsNearRoute(routeFC, foundRefillPoints, selectedRadiusMeters, currentRouteIndex));
        renderRefillMarkers(nearRefillPoints, true);
        msgs.push(`refill ${nearRefillPoints.length}/${foundRefillPoints.length}`);
      }
      if (foundCoffeePoints.length) {
        const nearC = rankCoffeePoints(filterPointsNearRoute(routeFC, foundCoffeePoints, selectedRadiusMeters, currentRouteIndex));
        renderCoffeeMarkers(nearC, true);
        msgs.push(`coffee ${nearC.length}/${foundCoffeePoints.length}`);
      }
      if (msgs.length) setStatus(`Updated results for ${selectedRadiusMeters} m — ${msgs.join(', ')}`);
    } catch (e) {
      console.error(e);
      setError(e.message || String(e));
    } finally {
      showLoading(false);
    }
  });
}

// Wire top nav and help modal events
if (navNewBtn) {
  navNewBtn.addEventListener('click', (e) => {
    e.preventDefault();
    resetApp();
  });
}

if (navRefillBtn) {
  navRefillBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    try {
      setError('');
      if (!routeLayer) { setError('Please load a GPX route first.'); return; }
      if (routeSearches.has('refill')) return;
      const routeFC = currentRouteAsFeatureCollection();
      const draw = (points) => {
        const animate = foundRefillPoints.length === 0;
        const changed = points.length !== foundRefillPoints.length;
        foundRefillPoints = points;
        nearRefillPoints = rankRefillPoints(filterPointsNearRoute(routeFC, points, selectedRadiusMeters, currentRouteIndex));
        if (changed) renderRefillMarkers(nearRefillPoints, animate);
        renderSummary(lastNearWaterPoints);
      };
      const results = await searchRoute('refill', routeFC, MSG_REFILL, foundRefillPoints, draw);
      if (!results) return;
      draw(results);
      setStatus(`Found ${nearRefillPoints.length} near-route refill stops (${foundRefillPoints.length} total).`);
    } catch (err) {
      console.error(err);
      setError(err.message || String(err));
      setStatus('');
    }
  });
}

if (navCoffeeBtn) {
  navCoffeeBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    try {
      setError('');
      if (!routeLayer) { setError('Please load a GPX route first.'); return; }
      if (routeSearches.has('coffee')) return;
      const routeFC = currentRouteAsFeatureCollection();
      const draw = (points) => {
        const animate = foundCoffeePoints.length === 0;
        const changed = points.length !== foundCoffeePoints.length;
        foundCoffeePoints = points;
        const near = rankCoffeePoints(filterPointsNearRoute(routeFC, points, selectedRadiusMeters, currentRouteIndex));
        if (changed) renderCoffeeMarkers(near, animate);
        return near;
      };
      const results = await searchRoute('coffee', routeFC, MSG_COFFEE, foundCoffeePoints, draw);
      if (!results) return;
      const near = draw(results);
      setStatus(`Found ${near.length} near-route coffee places (${foundCoffeePoints.length} total).`);
    } catch (err) {
      console.error(err);
      setError(err.message || String(err));
      setStatus('');
    }
  });
}

// Asking again costs little: squares that came back are answered from the cache.
const coverageRetryBtn = document.getElementById('coverageRetryBtn');
if (coverageRetryBtn) {
  coverageRetryBtn.addEventListener('click', () => {
    if (coverageGaps.water && currentRouteGeoJSON) findWaterOnRoute(currentRouteGeoJSON);
    if (coverageGaps.refill && navRefillBtn) navRefillBtn.click();
    if (coverageGaps.coffee && navCoffeeBtn) navCoffeeBtn.click();
  });
}

// ---------------------------------------------------------------------------
// Near me: the closest water, coffee and shops to wherever the rider is.
// ---------------------------------------------------------------------------

// 1.5 km is a few minutes on the bike; 5 km catches the next village. The
// search widens on its own only that far: 15 km is one tap away, because in a
// town it is thousands of cafés and a slow answer.
const NEARBY_RADII_M = [1500, 5000, 15000];
const NEARBY_AUTO_WIDEN_UP_TO = 1;
// Fewer than this and the first ring is not worth stopping at.
const NEARBY_ENOUGH = 5;
// Past this many there is no point offering an even wider search.
const NEARBY_PLENTY = 100;
// The map frames the rider and this many of the closest stops, not the whole ring.
const NEARBY_FIT_COUNT = 8;
const NEARBY_ICONS = { water: '💧', coffee: '☕', shop: '🏪' };
const nearbyIconHtml = (p) => (p.kind === 'shop' && p.tags?.amenity === 'fuel' ? '⛽' : NEARBY_ICONS[p.kind]);
// iPhones open Apple Maps from a plain link; iPadOS reports itself as a Mac with touch.
const IS_APPLE_MOBILE = /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const MSG_LOCATING = 'Finding where you are …';
const msgNearby = (radiusM) => `Looking for water within ${formatMeters(radiusM)} of you …`;

let nearby = { origin: null, radiusIndex: 0, spots: [] };
const nearbyHidden = new Set();
// Each search takes a ticket; a slower, older one finishing late is ignored.
let nearbyRun = 0;
const nearbyMarkers = new Map();

/**
 * The rider's position as a promise, with errors worded for the roadside
 * rather than the Geolocation spec.
 */
function locateRider() {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(new Error("This browser can't share your location, so it can't look around you."));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => resolve({ lat: coords.latitude, lon: coords.longitude, accuracyM: coords.accuracy }),
      (err) => {
        const messages = {
          1: 'Location is blocked for this site. Allow it in your browser settings, then tap "Find water near me" again.',
          2: "Couldn't get a location fix. Try again somewhere with a clearer view of the sky.",
          3: 'Finding your location took too long. Try again.'
        };
        reject(new Error(messages[err && err.code] || "Couldn't get your location."));
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
    );
  });
}

// The public Overpass server turns queries away when it is full. A near-me box
// is too small to gain anything from splitting, so wait a moment and ask once more.
// A 413 is here because that same box has to do: it means Overpass gave up on it.
const OVERPASS_BUSY = new Set([413, 429, 502, 503, 504]);
const MSG_OVERPASS_BUSY = "OpenStreetMap's server is busy right now. Try again in a minute.";
async function fetchNearbyOnce(bbox, onProgress) {
  const options = { minSpan: 1, initialBackoffMs: 0 };
  try {
    return await fetchOSMNearbyPoints(bbox, onProgress, options);
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(MSG_OVERPASS_BUSY);
    if (!OVERPASS_BUSY.has(err.status)) throw err;
    await new Promise((r) => setTimeout(r, 3000));
    try {
      return await fetchOSMNearbyPoints(bbox, onProgress, options);
    } catch (retryErr) {
      if (retryErr.name === 'AbortError' || OVERPASS_BUSY.has(retryErr.status)) throw new Error(MSG_OVERPASS_BUSY);
      throw retryErr;
    }
  }
}

/**
 * Locate the rider and search outward until something turns up.
 *
 * @param {object} [options]
 * @param {number} [options.startIndex] first radius to try (Search wider skips ahead)
 * @param {boolean} [options.relocate] ask for a fresh position (Search wider reuses the last one)
 */
async function findNearby({ startIndex = 0, relocate = true } = {}) {
  const run = ++nearbyRun;
  setError('');
  setStatus(MSG_LOCATING);
  showLoading(true);
  try {
    const here = relocate || !nearby.origin ? await locateRider() : nearby.origin;
    if (run !== nearbyRun) return;

    let index = startIndex;
    let spots = [];
    for (;;) {
      const radiusM = NEARBY_RADII_M[index];
      const message = msgNearby(radiusM);
      setStatus(message);
      const points = await fetchNearbyOnce(bboxAroundPoint(here.lat, here.lon, radiusM), overpassProgress(message));
      if (run !== nearbyRun) return;
      spots = nearbySpots(points, here, radiusM);
      const canWiden = index < Math.max(startIndex, NEARBY_AUTO_WIDEN_UP_TO) && index < NEARBY_RADII_M.length - 1;
      if (spots.length >= NEARBY_ENOUGH || !canWiden) break;
      index++;
    }

    nearby = { origin: here, radiusIndex: index, spots };
    renderNearby(true);
    setStatus(spots.length
      ? `Found ${spots.length} stops within ${formatMeters(NEARBY_RADII_M[index])} of you.`
      : `Nothing found within ${formatMeters(NEARBY_RADII_M[index])} of you.`);
  } catch (err) {
    if (run !== nearbyRun) return;
    console.error(err);
    setError(err.message || String(err));
    setStatus('');
  } finally {
    showLoading(false);
  }
}

function clearNearby() {
  nearbyRun++;
  nearby = { origin: null, radiusIndex: 0, spots: [] };
  nearbyLayer.clearLayers();
  nearbyMarkers.clear();
  if (nearbyPanel) nearbyPanel.hidden = true;
  if (nearbyListEl) nearbyListEl.replaceChildren();
}

const nearbyKey = (p) => `${p._type || 'node'}:${p.id}`;
const nearbyDistanceText = (p) => `${formatMeters(p._distanceM)} ${compassPoint(p._bearingDeg)}`.trim();
const nearbyDirections = (p) => directionsUrl(p.lat, p.lon, { apple: IS_APPLE_MOBILE });

function nearbyPopup(p) {
  const tags = p.tags || {};
  const label = nearbyLabel(tags);
  const popup = document.createElement('div');
  const title = document.createElement('b');
  title.textContent = tags.name || tags.brand || label;
  popup.appendChild(title);
  const addLine = (text) => {
    if (!text) return;
    const line = document.createElement('div');
    line.textContent = text;
    popup.appendChild(line);
  };
  if (tags.name || tags.brand) addLine(label);
  if (p.kind === 'water') addLine(waterCaution(tags));
  addLine(`${nearbyDistanceText(p)} from you`);
  addLine(tags.opening_hours ? `Hours: ${tags.opening_hours}` : null);
  const link = document.createElement('a');
  link.href = nearbyDirections(p);
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = 'Directions';
  popup.appendChild(link);
  return popup;
}

/** Pan to a stop and open its popup; on a phone, bring the map (below the list) into view. */
function focusNearbySpot(p) {
  const marker = nearbyMarkers.get(nearbyKey(p));
  if (!marker) return;
  map.setView([p.lat, p.lon], Math.max(map.getZoom(), 17));
  marker.openPopup();
  if (window.matchMedia('(max-width: 767px)').matches) {
    document.getElementById('map')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

function renderNearby(animate = false) {
  if (!nearbyPanel || !nearby.origin) return;
  const { origin, spots, radiusIndex } = nearby;
  const shown = spots.filter((p) => !nearbyHidden.has(p.kind));
  nearbyPanel.hidden = false;

  const radiusM = NEARBY_RADII_M[radiusIndex];
  nearbyRadiusEl.textContent = `within ${formatMeters(radiusM)}`;
  for (const chip of nearbyFiltersEl.querySelectorAll('[data-kind]')) {
    const kind = chip.dataset.kind;
    chip.setAttribute('aria-pressed', String(!nearbyHidden.has(kind)));
    chip.querySelector('span').textContent = String(spots.filter((p) => p.kind === kind).length);
  }

  // List: nearest first, the name opens it on the map, Go hands off to a maps app.
  const rows = shown.map((p) => {
    const tags = p.tags || {};
    const label = nearbyLabel(tags);
    const li = document.createElement('li');
    li.className = 'flex items-center gap-2 py-1.5';

    const show = document.createElement('button');
    show.type = 'button';
    show.className = 'flex-1 min-w-0 flex items-center gap-2 text-left rounded-md px-1 py-1 hover:bg-slate-800/60';
    const icon = document.createElement('span');
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = nearbyIconHtml(p);
    const text = document.createElement('span');
    text.className = 'min-w-0';
    const name = document.createElement('span');
    name.className = 'block truncate text-slate-100';
    name.textContent = tags.name || tags.brand || label;
    const detail = document.createElement('span');
    detail.className = 'block truncate text-xs text-slate-400';
    detail.textContent = [
      tags.name || tags.brand ? label : null,
      p.kind === 'water' && waterCaution(tags) ? 'unconfirmed' : null,
      tags.opening_hours
    ].filter(Boolean).join(' · ');
    text.append(name, detail);
    show.append(icon, text);
    show.addEventListener('click', () => focusNearbySpot(p));

    const distance = document.createElement('span');
    distance.className = 'shrink-0 text-xs text-slate-300 tabular-nums';
    distance.textContent = nearbyDistanceText(p);

    const go = document.createElement('a');
    go.href = nearbyDirections(p);
    go.target = '_blank';
    go.rel = 'noopener';
    go.className = 'shrink-0 px-3 py-1.5 rounded-md bg-sky-400 text-slate-900 text-xs font-semibold hover:bg-sky-300';
    go.textContent = 'Go';
    go.setAttribute('aria-label', `Directions to ${name.textContent}, ${distance.textContent}`);

    li.append(show, distance, go);
    return li;
  });
  nearbyListEl.replaceChildren(...rows);

  nearbyEmptyEl.hidden = shown.length > 0;
  nearbyEmptyEl.textContent = spots.length
    ? 'Everything here is filtered out. Turn a filter back on.'
    : `OpenStreetMap has nothing within ${formatMeters(radiusM)} of you.`;
  const canWiden = radiusIndex < NEARBY_RADII_M.length - 1 && spots.length < NEARBY_PLENTY;
  nearbyWiderBtn.hidden = !canWiden;
  if (canWiden) nearbyWiderBtn.textContent = `Search within ${formatMeters(NEARBY_RADII_M[radiusIndex + 1])}`;

  // Map: the rider, how sure the phone is of that, and the stops.
  nearbyLayer.clearLayers();
  nearbyMarkers.clear();
  if (origin.accuracyM > 0 && origin.accuracyM < 2000) {
    L.circle([origin.lat, origin.lon], {
      radius: origin.accuracyM, color: '#38bdf8', weight: 1, opacity: 0.6, fillOpacity: 0.08, interactive: false
    }).addTo(nearbyLayer);
  }
  L.circleMarker([origin.lat, origin.lon], {
    radius: 8, color: '#ffffff', weight: 3, fillColor: '#0ea5e9', fillOpacity: 1
  }).bindTooltip('You are here').addTo(nearbyLayer);

  shown.forEach((p, idx) => {
    const tags = p.tags || {};
    const marker = L.marker([p.lat, p.lon], {
      title: tags.name || tags.brand || nearbyLabel(tags),
      icon: L.divIcon({ className: 'water-marker', html: nearbyIconHtml(p), iconSize: [24, 24], iconAnchor: [12, 12] }),
      zIndexOffset: POI_Z_OFFSET
    }).bindPopup(nearbyPopup(p)).addTo(nearbyLayer);
    nearbyMarkers.set(nearbyKey(p), marker);
    if (animate) {
      marker.on('add', () => {
        requestAnimationFrame(() => {
          const el = marker.getElement();
          if (el) {
            el.classList.add('drop-anim');
            el.style.animationDelay = `${Math.min(idx * 15, 600)}ms`;
          }
        });
      });
    }
  });

  if (animate) {
    const framed = [[origin.lat, origin.lon], ...shown.slice(0, NEARBY_FIT_COUNT).map((p) => [p.lat, p.lon])];
    if (framed.length > 1) map.fitBounds(L.latLngBounds(framed), { padding: [32, 32], maxZoom: 17 });
    else map.setView([origin.lat, origin.lon], 15);
  }
}

if (nearMeBtn) nearMeBtn.addEventListener('click', () => findNearby());
if (nearbyRefreshBtn) nearbyRefreshBtn.addEventListener('click', () => findNearby());
if (nearbyWiderBtn) {
  nearbyWiderBtn.addEventListener('click', () => {
    findNearby({ startIndex: Math.min(nearby.radiusIndex + 1, NEARBY_RADII_M.length - 1), relocate: false });
  });
}
if (nearbyFiltersEl) {
  nearbyFiltersEl.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-kind]');
    if (!chip) return;
    const kind = chip.dataset.kind;
    if (nearbyHidden.has(kind)) nearbyHidden.delete(kind);
    else nearbyHidden.add(kind);
    renderNearby(false);
  });
}

function bindHideHelp() {
  showHelpModal(false);
}

if (navHelpBtn) {
  navHelpBtn.addEventListener('click', (e) => {
    e.preventDefault();
    showHelpModal(true);
  });
}
if (helpOverlay) helpOverlay.addEventListener('click', bindHideHelp);
if (helpCloseBtn) helpCloseBtn.addEventListener('click', bindHideHelp);
if (helpOkBtn) helpOkBtn.addEventListener('click', bindHideHelp);

// ESC to close, trap focus within the modal
document.addEventListener('keydown', (e) => {
  // Global shortcuts (only when not typing in input fields)
  const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
  const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable);
  // ⌘F, Ctrl+C, ⌘L and the like belong to the browser. Taking them blocked Find
  // and started a coffee search whenever someone copied text from a popup.
  const ownsKey = !isTyping && !(e.metaKey || e.ctrlKey || e.altKey);

  // '?' opens Help (Shift+/ is '?')
  if (ownsKey && (e.key === '?' || (e.key === '/' && e.shiftKey))) {
    e.preventDefault();
    showHelpModal(true);
    return;
  }
  // 'N' opens New (reset)
  if (ownsKey && (e.key === 'N' || e.key === 'n')) {
    e.preventDefault();
    resetApp();
    return;
  }
  // 'M' finds water near me
  if (ownsKey && (e.key === 'M' || e.key === 'm')) {
    e.preventDefault();
    findNearby();
    return;
  }
  // 'L' opens file chooser
  if (ownsKey && (e.key === 'L' || e.key === 'l')) {
    e.preventDefault();
    if (fileInput) fileInput.click();
    return;
  }
  // 'D' downloads enriched GPX
  if (ownsKey && (e.key === 'D' || e.key === 'd')) {
    if (downloadBtn && !downloadBtn.disabled) {
      e.preventDefault();
      downloadBtn.click();
      return;
    }
  }

  // 'S' shares route link
  if (ownsKey && (e.key === 'S' || e.key === 's')) {
    if (shareBtn && !shareBtn.disabled) {
      e.preventDefault();
      shareBtn.click();
      return;
    }
  }

  // 'F' triggers the refill-stop search
  if (ownsKey && (e.key === 'F' || e.key === 'f')) {
    if (navRefillBtn) {
      e.preventDefault();
      navRefillBtn.click();
      return;
    }
  }

  // 'C' triggers coffee search
  if (ownsKey && (e.key === 'C' || e.key === 'c')) {
    if (navCoffeeBtn) {
      e.preventDefault();
      navCoffeeBtn.click();
      return;
    }
  }

  // 'W' shows / hides the route file's own waypoints
  if (ownsKey && (e.key === 'W' || e.key === 'w')) {
    if (routeWaypointLayer) {
      e.preventDefault();
      setRouteWaypointsVisible(!showRouteWaypoints);
      return;
    }
  }

  // Modal-only keys
  const modalOpen = helpModal && !helpModal.classList.contains('hidden');
  if (!modalOpen) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    showHelpModal(false);
    return;
  }
  if (e.key === 'Tab') {
    const focusableSelectors = 'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])';
    const focusables = helpModal.querySelectorAll(focusableSelectors);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }
});

// Load shared route if ?route= token is present in URL
try {
  const initialRouteToken = new URLSearchParams(window.location.search).get('route');
  if (initialRouteToken) {
    loadSharedRoute(initialRouteToken).catch((err) => {
      console.error('[initialRouteToken] failed to load shared route', err);
    });
  }
} catch (_) {}

// ?near opens straight into a near-me search: a home-screen bookmark for the roadside.
try {
  if (new URLSearchParams(window.location.search).has('near')) findNearby();
} catch (_) {}
