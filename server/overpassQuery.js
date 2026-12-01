/**
 * Overpass QL construction.
 *
 * This lives on the server on purpose. The proxy used to forward whatever
 * query text a client sent, which made it an open relay: anyone could run
 * unrestricted planet-wide Overpass queries under this server's identity and
 * get it banned from the public endpoint. Clients now send only a bounding box
 * and a kind, and the query is built here from a fixed set of templates.
 */

/** Kinds a client may ask for. Anything else is rejected. */
const QUERY_KINDS = Object.freeze(['water', 'coffee', 'refill', 'nearby']);

const COFFEE_CUISINE_RE = 'coffee|cafe|coffee_shop|espresso';

/**
 * Potable water: classic OSM tags plus park fountains, taps and wells.
 *
 * The last selector is what admits a fountain or a well: one tagged
 * drinking_water=yes|compatible matches it whatever else it is, so separate
 * fountain and well lines would only ask the same question twice. A bare
 * fountain or well matches nothing here, which is the point: most are
 * decorative or not fit to drink. drinking_water=no is filtered client-side by
 * isPotableWaterTags.
 */
const WATER_SELECTORS = Object.freeze([
  '["amenity"="drinking_water"]',
  '["natural"="spring"]',
  '["man_made"="water_tap"]',
  '["amenity"="water_point"]',
  '["drinking_water"~"^(yes|compatible)$"]'
]);

/** Cafes, coffee shops, and restaurants tagged with a coffee cuisine. */
const COFFEE_SELECTORS = Object.freeze([
  '["amenity"="cafe"]',
  '["shop"="coffee"]',
  `["amenity"="restaurant"]["cuisine"~"${COFFEE_CUISINE_RE}", i]`
]);

/**
 * Places a rider can top up bottles that are not tagged as drinking water.
 *
 * Outside cities amenity=drinking_water is sparse: on the archived 121 km
 * Windy Butano route the app found 8 water points, and 111 km through the
 * Santa Cruz mountains found 12, against 39 per 10 km for a run through a
 * city park. Riders bridge those gaps at fuel stations, shops, campgrounds
 * and cemetery taps, none of which the water query asks for.
 *
 * Cafes are deliberately absent: the coffee search already covers hospitality,
 * and duplicating it here would put the same pins on two layers.
 */
const REFILL_SELECTORS = Object.freeze([
  '["amenity"="fuel"]',
  '["shop"~"^(convenience|supermarket)$"]',
  '["amenity"="toilets"]',
  '["tourism"~"^(camp_site|picnic_site|wilderness_hut|alpine_hut)$"]',
  // A tap by the gate is standard in much of Europe and often the only
  // water for miles.
  '["amenity"="grave_yard"]',
  '["landuse"="cemetery"]',
  '["amenity"="water_point"]',
  '["waterway"="water_point"]'
]);

/*
 * The three route kinds stay separate queries on purpose. One query per square
 * for all three was tried: on a 0.5° square over Paris water alone was 0.7 MB
 * in 18 s and refill 4 MB in 21 s, but together they ran past Overpass's 25 s
 * limit, so the square had to be split, and the water search everyone runs
 * would have waited on refill and coffee data most riders never ask for.
 */

/**
 * Everything worth riding to from where you stand: potable water, coffee,
 * and the shops and fuel stations that will sell you a bottle.
 *
 * One query rather than water + coffee + refill back to back: the public
 * endpoint gives each client two slots, and on a phone at the roadside three
 * round trips of 10–30 s each is the difference between useful and not.
 * The box is small (a few km around the rider), so the combined query stays
 * cheap. Toilets, campsites and cemeteries from the refill query are left out
 * on purpose: in town they bury the list, and the route search still has them.
 */
const NEARBY_SELECTORS = Object.freeze([
  ...WATER_SELECTORS,
  '["amenity"="cafe"]',
  '["shop"="coffee"]',
  '["shop"="convenience"]',
  '["amenity"="fuel"]'
]);

/** Overpass wants (south,west,north,east); swapping silently returns nothing. */
function bboxPart(b) {
  return `${b.minlat},${b.minlon},${b.maxlat},${b.maxlon}`;
}

/**
 * One union over the bbox. nwr covers nodes, ways and relations in one line,
 * and `out center` gives ways and relations a point to put on the map.
 *
 * @param {readonly string[]} selectors e.g. ['["amenity"="cafe"]']
 */
function unionQuery(selectors, b) {
  const box = bboxPart(b);
  return `
    [out:json][timeout:25];
    (
${selectors.map((selector) => `      nwr${selector}(${box});`).join('\n')}
    );
    out body center qt;
  `;
}

const buildOverpassWaterQuery = (b) => unionQuery(WATER_SELECTORS, b);
const buildOverpassCoffeeQuery = (b) => unionQuery(COFFEE_SELECTORS, b);
const buildOverpassRefillQuery = (b) => unionQuery(REFILL_SELECTORS, b);
const buildOverpassNearbyQuery = (b) => unionQuery(NEARBY_SELECTORS, b);

const BUILDERS = Object.freeze({
  water: buildOverpassWaterQuery,
  coffee: buildOverpassCoffeeQuery,
  refill: buildOverpassRefillQuery,
  nearby: buildOverpassNearbyQuery
});

/**
 * Build the query for a validated bbox and kind.
 * @throws {Error} when the kind is not one of QUERY_KINDS
 */
function buildQueryForKind(kind, bbox) {
  const build = Object.prototype.hasOwnProperty.call(BUILDERS, kind) ? BUILDERS[kind] : null;
  if (!build) throw new Error(`Unsupported query kind: ${kind}`);
  return build(bbox);
}

module.exports = {
  QUERY_KINDS,
  buildOverpassWaterQuery,
  buildOverpassCoffeeQuery,
  buildOverpassRefillQuery,
  buildOverpassNearbyQuery,
  buildQueryForKind
};
