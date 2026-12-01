import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isPotableWaterTags,
  waterCaution,
  waterWaypointName,
  waterSubtypeLabel,
  isCoffeeTags,
  bboxSpan,
  splitBboxIntoQuads,
  dedupePointsByTypeId,
  coffeeQualityBoost,
  rankCoffeePoints,
  sortPointsByDistance,
  fetchOverpassPointsAdaptive,
  parseOverpassJson,
  parseOverpassWater,
  createLimiter,
  isRefillTags,
  refillConfidence,
  refillLabel,
  refillExpectation,
  rankRefillPoints,
  fetchOSMRefillPointsAdaptive,
  nearbyKind,
  nearbyLabel,
  nearbySpots,
  directionsUrl,
  fetchOSMNearbyPoints
} from '../osmApi.mjs';

const BBOX = { minlat: 37, minlon: -122.4, maxlat: 37.4, maxlon: -122 };

test('isPotableWaterTags accepts the documented potable tags', () => {
  assert.ok(isPotableWaterTags({ amenity: 'drinking_water' }));
  assert.ok(isPotableWaterTags({ natural: 'spring' }));
  assert.ok(isPotableWaterTags({ man_made: 'water_tap' }));
  assert.ok(isPotableWaterTags({ amenity: 'water_point' }));
  assert.ok(isPotableWaterTags({ amenity: 'fountain', drinking_water: 'yes' }));
  assert.ok(isPotableWaterTags({ man_made: 'water_well', drinking_water: 'compatible' }));
  assert.ok(isPotableWaterTags({ drinking_water: 'yes' }));
});

test('isPotableWaterTags rejects non-potable and unmarked features', () => {
  assert.equal(isPotableWaterTags({ amenity: 'fountain' }), false);
  assert.equal(isPotableWaterTags({ man_made: 'water_well' }), false);
  assert.equal(isPotableWaterTags({ amenity: 'cafe' }), false);
  assert.equal(isPotableWaterTags(null), false);
  assert.equal(isPotableWaterTags('nope'), false);
});

test('drinking_water=no always wins, even over an explicit water amenity', () => {
  assert.equal(isPotableWaterTags({ amenity: 'drinking_water', drinking_water: 'no' }), false);
  assert.equal(isPotableWaterTags({ natural: 'spring', drinking_water: 'no' }), false);
});

test('waterSubtypeLabel names each subtype', () => {
  assert.equal(waterSubtypeLabel({ amenity: 'fountain' }), 'fountain');
  assert.equal(waterSubtypeLabel({ amenity: 'water_point' }), 'water point');
  assert.equal(waterSubtypeLabel({ man_made: 'water_tap' }), 'tap');
  assert.equal(waterSubtypeLabel({ man_made: 'water_well' }), 'well');
  assert.equal(waterSubtypeLabel({ natural: 'spring' }), 'spring');
  assert.equal(waterSubtypeLabel({ amenity: 'drinking_water' }), 'drinking water');
  assert.equal(waterSubtypeLabel({ drinking_water: 'yes' }), 'tap');
  assert.equal(waterSubtypeLabel(undefined), 'water');
});

test('isCoffeeTags covers cafes, coffee shops and coffee-cuisine restaurants', () => {
  assert.ok(isCoffeeTags({ amenity: 'cafe' }));
  assert.ok(isCoffeeTags({ shop: 'coffee' }));
  assert.ok(isCoffeeTags({ amenity: 'restaurant', cuisine: 'italian;coffee_shop' }));
  assert.equal(isCoffeeTags({ amenity: 'restaurant', cuisine: 'pizza' }), false);
  assert.equal(isCoffeeTags({ amenity: 'restaurant' }), false);
  assert.equal(isCoffeeTags(null), false);
});

test('bboxSpan reports non-negative extents', () => {
  const span = bboxSpan(BBOX);
  assert.ok(Math.abs(span.lat - 0.4) < 1e-9);
  assert.ok(Math.abs(span.lon - 0.4) < 1e-9);
  // Inverted bounds clamp to zero rather than going negative.
  assert.deepEqual(bboxSpan({ minlat: 5, maxlat: 1, minlon: 5, maxlon: 1 }), { lat: 0, lon: 0 });
});

test('splitBboxIntoQuads tiles the parent exactly', () => {
  const quads = splitBboxIntoQuads(BBOX);
  assert.equal(quads.length, 4);
  assert.equal(Math.min(...quads.map(q => q.minlat)), BBOX.minlat);
  assert.equal(Math.max(...quads.map(q => q.maxlat)), BBOX.maxlat);
  assert.equal(Math.min(...quads.map(q => q.minlon)), BBOX.minlon);
  assert.equal(Math.max(...quads.map(q => q.maxlon)), BBOX.maxlon);
  const area = (b) => (b.maxlat - b.minlat) * (b.maxlon - b.minlon);
  const total = quads.reduce((sum, q) => sum + area(q), 0);
  assert.ok(Math.abs(total - area(BBOX)) < 1e-12);
});

test('dedupePointsByTypeId keys on type and id together', () => {
  const points = [
    { _type: 'node', id: 1 },
    { _type: 'node', id: 1 },
    { _type: 'way', id: 1 },
    { id: 2 }
  ];
  assert.equal(dedupePointsByTypeId(points).length, 3);
  assert.deepEqual(dedupePointsByTypeId([]), []);
  assert.deepEqual(dedupePointsByTypeId(null), []);
});

test('dedupePointsByTypeId keeps the first occurrence', () => {
  const out = dedupePointsByTypeId([
    { _type: 'node', id: 1, tags: { name: 'first' } },
    { _type: 'node', id: 1, tags: { name: 'second' } }
  ]);
  assert.equal(out[0].tags.name, 'first');
});

test('coffeeQualityBoost rewards richer OSM tagging', () => {
  assert.equal(coffeeQualityBoost({ tags: {} }), 0);
  assert.equal(coffeeQualityBoost({ tags: { name: 'Blue Bottle' } }), 30);
  assert.equal(coffeeQualityBoost({
    tags: { name: 'X', cuisine: 'coffee_shop', opening_hours: 'Mo-Fr 07:00-17:00', website: 'https://x.test' }
  }), 75);
  assert.equal(coffeeQualityBoost(null), 0);
});

test('rankCoffeePoints trades tag quality against distance', () => {
  const bare = { id: 'bare', tags: {}, _distanceM: 10 };
  const named = { id: 'named', tags: { name: 'Cafe' }, _distanceM: 35 };
  // named loses 35 to distance but gains 30 for the name: -5 vs -10, so it wins.
  assert.deepEqual(rankCoffeePoints([bare, named]).map(p => p.id), ['named', 'bare']);
});

test('rankCoffeePoints and sortPointsByDistance do not mutate the input array', () => {
  const input = [{ id: 1, _distanceM: 90 }, { id: 2, _distanceM: 10 }];
  assert.deepEqual(sortPointsByDistance(input).map(p => p.id), [2, 1]);
  assert.deepEqual(input.map(p => p.id), [1, 2]);
  rankCoffeePoints(input);
  assert.deepEqual(input.map(p => p.id), [1, 2]);
});

test('sortPointsByDistance puts unmeasured points last', () => {
  const out = sortPointsByDistance([{ id: 1 }, { id: 2, _distanceM: 5 }]);
  assert.deepEqual(out.map(p => p.id), [2, 1]);
});

/** Minimal Response stand-in for the injected fetch. */
function reply(status, body = '') {
  return { ok: status >= 200 && status < 300, status, text: async () => body };
}

test('the client sends only a bbox and a kind, never query text', async () => {
  const sent = [];
  const fetchImpl = async (url, options) => {
    sent.push({ url, contentType: options.headers['Content-Type'], body: JSON.parse(options.body) });
    return reply(200, 'ok');
  };
  await fetchOverpassPointsAdaptive(BBOX, null, { fetchImpl, kind: 'coffee', parse: () => [] });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, '/api/overpass');
  assert.equal(sent[0].contentType, 'application/json');
  assert.deepEqual(Object.keys(sent[0].body).sort(), ['bbox', 'kind']);
  assert.equal(sent[0].body.kind, 'coffee');
  assert.deepEqual(sent[0].body.bbox, BBOX);
});

test('adaptive fetch splits the bbox on 413 and merges the quads', async () => {
  const requested = [];
  const fetchImpl = async (_url, options) => {
    const { bbox } = JSON.parse(options.body);
    const key = `${bbox.minlat},${bbox.minlon},${bbox.maxlat},${bbox.maxlon}`;
    requested.push(key);
    // Only the full-size parent is too big.
    return requested.length === 1 ? reply(413, 'too big') : reply(200, key);
  };

  const points = await fetchOverpassPointsAdaptive(BBOX, null, {
    fetchImpl,
    initialBackoffMs: 0,
    minSpan: 0.01,
    parse: (xml) => [{ _type: 'node', id: xml }]
  });

  assert.equal(requested.length, 5, 'one failed parent plus four quads');
  assert.equal(points.length, 4);
});

test('a 400 from the span cap is treated as splittable', async () => {
  // The proxy rejects oversized boxes with 400; the client must subdivide
  // rather than give up, otherwise long routes stop working entirely.
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return calls === 1 ? reply(400, 'bbox is too large; split it into smaller tiles') : reply(200, 'ok');
  };
  const points = await fetchOverpassPointsAdaptive(BBOX, null, {
    fetchImpl,
    initialBackoffMs: 0,
    minSpan: 0.01,
    parse: () => [{ _type: 'node', id: calls }]
  });
  assert.equal(calls, 5);
  assert.ok(points.length > 0);
});

test('adaptive fetch stops splitting once the bbox reaches minSpan', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return reply(413, 'nope'); };

  await assert.rejects(
    fetchOverpassPointsAdaptive(
      { minlat: 37, minlon: -122, maxlat: 37.005, maxlon: -122 + 0.005 },
      null,
      { fetchImpl, initialBackoffMs: 0, minSpan: 0.01, parse: () => [] }
    ),
    /Overpass error: 413/
  );
  assert.equal(calls, 1, 'a bbox already below minSpan must not be split');
});

test('a busy answer is never split, because a smaller box would not help', async () => {
  // Regression: splitting on these against a full server took a short route past
  // five minutes of requests, each waiting out its own timeout.
  for (const status of [429, 502, 503, 504]) {
    let calls = 0;
    const fetchImpl = async () => { calls++; return reply(status, 'busy'); };
    await assert.rejects(
      fetchOverpassPointsAdaptive(BBOX, null, { fetchImpl, initialBackoffMs: 0, minSpan: 0.01, parse: () => [] }),
      new RegExp(`Overpass error: ${status}`)
    );
    assert.equal(calls, 1, `status ${status}`);
  }
});

test('adaptive fetch does not retry errors that splitting cannot fix', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return reply(500, 'boom'); };

  await assert.rejects(
    fetchOverpassPointsAdaptive(BBOX, null, { fetchImpl, initialBackoffMs: 0, parse: () => [] }),
    /Overpass error: 500/
  );
  assert.equal(calls, 1);
});

test('adaptive fetch dedupes points repeated across quads', async () => {
  let first = true;
  const fetchImpl = async () => {
    if (first) { first = false; return reply(413, 'too big'); }
    return reply(200, 'ok');
  };
  const points = await fetchOverpassPointsAdaptive(BBOX, null, {
    fetchImpl,
    initialBackoffMs: 0,
    minSpan: 0.01,
    parse: () => [{ _type: 'node', id: 42 }] // every quad returns the same node
  });
  assert.equal(points.length, 1);
});

test('adaptive fetch reports progress per completed tile', async () => {
  const progress = [];
  await fetchOverpassPointsAdaptive(BBOX, (done) => progress.push(done), {
    fetchImpl: async () => reply(200, 'ok'),
    parse: () => []
  });
  assert.deepEqual(progress, [1]);
});

test('createLimiter never runs more than the cap at once', async () => {
  const limit = createLimiter(3);
  let active = 0;
  let peak = 0;
  const task = async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(r => setTimeout(r, 5));
    active--;
    return true;
  };
  const results = await Promise.all(Array.from({ length: 20 }, () => limit(task)));
  assert.equal(results.length, 20);
  assert.equal(peak, 3);
  assert.equal(active, 0);
});

test('createLimiter treats a bad cap as one at a time', async () => {
  for (const bad of [0, -4, NaN, undefined]) {
    const limit = createLimiter(bad);
    let active = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 5 }, () => limit(async () => {
      active++; peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 1));
      active--;
    })));
    assert.equal(peak, 1, `cap ${bad} should serialize`);
  }
});

test('createLimiter releases the slot when a task throws', async () => {
  const limit = createLimiter(1);
  await assert.rejects(limit(async () => { throw new Error('boom'); }), /boom/);
  // If the slot leaked, this would hang rather than resolve.
  assert.equal(await limit(async () => 'after'), 'after');
});

test('quads are fetched concurrently but stay under the cap', async () => {
  let inFlight = 0;
  let peak = 0;
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) return reply(413, 'too big');
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 10));
    inFlight--;
    return reply(200, 'ok');
  };

  await fetchOverpassPointsAdaptive(BBOX, null, {
    fetchImpl,
    initialBackoffMs: 0,
    minSpan: 0.01,
    concurrency: 2,
    parse: () => []
  });

  assert.equal(calls, 5, 'one parent plus four quads');
  assert.ok(peak > 1, `quads should overlap, peak was ${peak}`);
  assert.ok(peak <= 2, `peak ${peak} exceeded the cap`);
});

test('deep recursive splitting does not deadlock under a small cap', async () => {
  // Every request above the floor fails, forcing several levels of splitting.
  // A limiter that held a slot while awaiting children would hang here.
  let calls = 0;
  const fetchImpl = async (_url, options) => {
    calls++;
    const { bbox } = JSON.parse(options.body);
    const span = Math.max(bbox.maxlat - bbox.minlat, bbox.maxlon - bbox.minlon);
    return span > 0.05 ? reply(413, 'too big') : reply(200, 'ok');
  };

  const points = await fetchOverpassPointsAdaptive(
    { minlat: 37, minlon: -122.8, maxlat: 37.8, maxlon: -122 },
    null,
    { fetchImpl, initialBackoffMs: 0, minSpan: 0.01, concurrency: 1, parse: () => [{ _type: 'node', id: calls }] }
  );

  assert.ok(calls > 20, `expected deep splitting, got ${calls} calls`);
  assert.ok(points.length > 0);
});

test('isRefillTags accepts the stops a rider can actually use', () => {
  assert.ok(isRefillTags({ amenity: 'fuel' }));
  assert.ok(isRefillTags({ shop: 'convenience' }));
  assert.ok(isRefillTags({ shop: 'supermarket' }));
  assert.ok(isRefillTags({ amenity: 'toilets' }));
  assert.ok(isRefillTags({ tourism: 'camp_site' }));
  assert.ok(isRefillTags({ tourism: 'alpine_hut' }));
  assert.ok(isRefillTags({ amenity: 'grave_yard' }));
  assert.ok(isRefillTags({ landuse: 'cemetery' }));
});

test('isRefillTags leaves cafes to the coffee layer', () => {
  assert.equal(isRefillTags({ amenity: 'cafe' }), false);
  assert.equal(isRefillTags({ amenity: 'restaurant' }), false);
  assert.equal(isRefillTags({ shop: 'coffee' }), false);
});

test('drinking_water=no disqualifies a refill stop outright', () => {
  assert.equal(isRefillTags({ amenity: 'fuel', drinking_water: 'no' }), false);
  assert.equal(isRefillTags({ shop: 'supermarket', drinking_water: 'no' }), false);
  assert.equal(isRefillTags(null), false);
  assert.equal(isRefillTags('fuel'), false);
});

test('confidence separates a tagged tap from an educated guess', () => {
  // Explicit tagging always wins, whatever the feature is.
  assert.equal(refillConfidence({ amenity: 'toilets', drinking_water: 'yes' }), 'certain');
  assert.equal(refillConfidence({ amenity: 'grave_yard', drinking_water: 'compatible' }), 'certain');
  assert.equal(refillConfidence({ amenity: 'water_point' }), 'certain');
  // Staffed places you can walk into and ask.
  assert.equal(refillConfidence({ amenity: 'fuel' }), 'likely');
  assert.equal(refillConfidence({ shop: 'convenience' }), 'likely');
  assert.equal(refillConfidence({ tourism: 'camp_site' }), 'likely');
  // Everything else is a gamble and must say so.
  assert.equal(refillConfidence({ amenity: 'toilets' }), 'maybe');
  assert.equal(refillConfidence({ amenity: 'grave_yard' }), 'maybe');
  assert.equal(refillConfidence({ tourism: 'picnic_site' }), 'maybe');
  assert.equal(refillConfidence(undefined), 'maybe');
});

test('every refill kind has a human label and an expectation', () => {
  const kinds = [
    { amenity: 'fuel' }, { shop: 'convenience' }, { shop: 'supermarket' },
    { amenity: 'toilets' }, { tourism: 'camp_site' }, { tourism: 'picnic_site' },
    { tourism: 'wilderness_hut' }, { tourism: 'alpine_hut' },
    { amenity: 'grave_yard' }, { landuse: 'cemetery' }, { amenity: 'water_point' }
  ];
  for (const tags of kinds) {
    assert.notEqual(refillLabel(tags), 'Refill stop', `unlabelled: ${JSON.stringify(tags)}`);
    assert.ok(refillExpectation(tags).length > 0);
  }
  assert.equal(refillLabel({ amenity: 'something_else' }), 'Refill stop', 'unknown kinds still get a label');
});

test('the expectation line matches the confidence tier', () => {
  assert.match(refillExpectation({ amenity: 'water_point' }), /drinking water/i);
  assert.match(refillExpectation({ amenity: 'fuel' }), /ask inside/i);
  assert.match(refillExpectation({ amenity: 'grave_yard' }), /not guaranteed/i);
});

test('rankRefillPoints puts certainty ahead of proximity', () => {
  // A sure tap 200 m away beats a maybe at 40 m: the detour is cheaper than
  // arriving at a locked cemetery gate.
  const points = [
    { id: 'maybe-close', tags: { amenity: 'grave_yard' }, _distanceM: 40 },
    { id: 'certain-far', tags: { amenity: 'water_point' }, _distanceM: 200 },
    { id: 'likely-mid', tags: { amenity: 'fuel' }, _distanceM: 120 }
  ];
  assert.deepEqual(rankRefillPoints(points).map(p => p.id), ['certain-far', 'likely-mid', 'maybe-close']);
});

test('rankRefillPoints breaks ties by distance and does not mutate', () => {
  const points = [
    { id: 'far', tags: { amenity: 'fuel' }, _distanceM: 300 },
    { id: 'near', tags: { shop: 'convenience' }, _distanceM: 30 }
  ];
  assert.deepEqual(rankRefillPoints(points).map(p => p.id), ['near', 'far']);
  assert.equal(points[0].id, 'far');
});

test('parseOverpassJson reads nodes by position and ways and relations by center', () => {
  const text = JSON.stringify({
    version: 0.6,
    elements: [
      { type: 'node', id: 1, lat: 37.1, lon: -122.1, tags: { amenity: 'drinking_water' } },
      { type: 'node', id: 2, tags: { amenity: 'drinking_water' } },
      { type: 'way', id: 3, center: { lat: 37.3, lon: -122.3 }, tags: { amenity: 'fountain', drinking_water: 'yes' } },
      { type: 'relation', id: 4, tags: { landuse: 'cemetery' } },
      { type: 'area', id: 5, tags: {} },
      { type: 'node', id: 6, lat: 37.6, lon: -122.6 }
    ]
  });
  assert.deepEqual(parseOverpassJson(text), [
    { id: 1, lat: 37.1, lon: -122.1, tags: { amenity: 'drinking_water' }, _type: 'node' },
    { id: 3, tags: { amenity: 'fountain', drinking_water: 'yes' }, _type: 'way', center: { lat: 37.3, lon: -122.3 } },
    { id: 4, tags: { landuse: 'cemetery' }, _type: 'relation' },
    { id: 6, lat: 37.6, lon: -122.6, tags: {}, _type: 'node' }
  ]);
  assert.deepEqual(parseOverpassWater(text).map((p) => p.id), [1, 3]);
  assert.deepEqual(parseOverpassJson('{"elements": []}'), []);
  assert.throws(() => parseOverpassJson('<osm/>'), SyntaxError);
});

/** An Overpass JSON answer holding these nodes. */
const osmJson = (nodes) => JSON.stringify({
  elements: nodes.map(({ id, lat, lon, tags }) => ({ type: 'node', id, lat, lon, tags }))
});

test('the client asks the proxy for the refill kind and keeps only refill stops', async () => {
  const sent = [];
  const nodes = [
    { id: 1, lat: 37.1, lon: -122.1, tags: { amenity: 'fuel', name: 'Gas' } },
    { id: 2, lat: 37.2, lon: -122.2, tags: { amenity: 'cafe' } },
    { id: 3, lat: 37.3, lon: -122.3, tags: { amenity: 'fuel', drinking_water: 'no' } }
  ];
  const fetchImpl = async (_url, options) => { sent.push(JSON.parse(options.body)); return reply(200, osmJson(nodes)); };

  const points = await fetchOSMRefillPointsAdaptive(BBOX, null, { fetchImpl });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'refill');
  assert.deepEqual(sent[0].bbox, BBOX);
  // The cafe belongs to the coffee layer and the explicit no is disqualifying.
  assert.deepEqual(points.map(p => p.id), [1]);
});

test('nearbyKind sorts stops into water, coffee and shops', () => {
  assert.equal(nearbyKind({ amenity: 'drinking_water' }), 'water');
  assert.equal(nearbyKind({ amenity: 'fountain', drinking_water: 'yes' }), 'water');
  assert.equal(nearbyKind({ amenity: 'cafe' }), 'coffee');
  assert.equal(nearbyKind({ shop: 'coffee' }), 'coffee');
  assert.equal(nearbyKind({ shop: 'convenience' }), 'shop');
  assert.equal(nearbyKind({ amenity: 'fuel' }), 'shop');
  // A cafe that also has a tap is still where you would go for coffee.
  assert.equal(nearbyKind({ amenity: 'cafe', drinking_water: 'yes' }), 'coffee');
});

test('nearbyKind drops private taps, non-potable water and everything else', () => {
  assert.equal(nearbyKind({ man_made: 'water_tap', access: 'private' }), null);
  assert.equal(nearbyKind({ amenity: 'drinking_water', drinking_water: 'no' }), null);
  assert.equal(nearbyKind({ amenity: 'fountain' }), null);
  assert.equal(nearbyKind({ amenity: 'toilets' }), null);
  assert.equal(nearbyKind({ natural: 'spring', name: 'Spencer Hot Springs' }), null);
  assert.equal(nearbyKind({ natural: 'spring', temperature: '45' }), null);
  assert.equal(nearbyKind({ natural: 'spring' }), 'water');
  assert.equal(nearbyKind(null), null);
});

test('nearbyLabel names each kind of stop', () => {
  assert.equal(nearbyLabel({ amenity: 'cafe' }), 'Café');
  assert.equal(nearbyLabel({ shop: 'coffee' }), 'Coffee shop');
  assert.equal(nearbyLabel({ amenity: 'fuel' }), 'Fuel station');
  assert.equal(nearbyLabel({ shop: 'convenience' }), 'Convenience store');
  assert.equal(nearbyLabel({ amenity: 'drinking_water' }), 'Drinking water');
  assert.equal(nearbyLabel({ man_made: 'water_tap' }), 'Tap');
});

test('nearbySpots measures from the rider, trims to the circle, and puts the nearest first', () => {
  const origin = { lat: 37.0, lon: -122.0 };
  const spots = nearbySpots(
    [
      { _type: 'node', id: 1, lat: 37.005, lon: -122.0, tags: { amenity: 'cafe' } }, // ~556 m N
      { _type: 'node', id: 2, lat: 37.001, lon: -122.0, tags: { amenity: 'drinking_water' } }, // ~111 m N
      { _type: 'way', id: 3, center: { lat: 37.0, lon: -121.996 }, tags: { amenity: 'fuel' } }, // ~355 m E
      { _type: 'node', id: 4, lat: 37.02, lon: -122.0, tags: { amenity: 'cafe' } }, // ~2.2 km: in the box, outside the circle
      { _type: 'node', id: 5, lat: 37.0005, lon: -122.0, tags: { amenity: 'toilets' } } // not a stop
    ],
    origin,
    1000
  );
  assert.deepEqual(spots.map((s) => s.id), [2, 3, 1]);
  assert.deepEqual(spots.map((s) => s.kind), ['water', 'shop', 'coffee']);
  assert.ok(Math.abs(spots[0]._distanceM - 111) < 2);
  assert.ok(Math.abs(spots[1]._bearingDeg - 90) < 1, 'east of the rider');
  // Ways are placed by their center so the map and the list can use lat/lon directly.
  assert.equal(spots[1].lat, 37.0);
  assert.equal(spots[1].lon, -121.996);
});

test('directionsUrl points Apple devices at Apple Maps and the rest at Google Maps', () => {
  assert.equal(directionsUrl(37.1, -122.2), 'https://www.google.com/maps/dir/?api=1&destination=37.100000,-122.200000');
  assert.equal(directionsUrl(37.1, -122.2, { apple: true }), 'https://maps.apple.com/?daddr=37.100000,-122.200000');
});

test('the client asks the proxy for the nearby kind and keeps only nearby stops', async () => {
  const sent = [];
  const nodes = [
    { id: 1, lat: 37.1, lon: -122.1, tags: { amenity: 'drinking_water' } },
    { id: 2, lat: 37.2, lon: -122.2, tags: { amenity: 'cafe' } },
    { id: 3, lat: 37.3, lon: -122.3, tags: { shop: 'convenience' } },
    { id: 4, lat: 37.4, lon: -122.4, tags: { amenity: 'fountain' } }
  ];
  const fetchImpl = async (_url, options) => { sent.push(JSON.parse(options.body)); return reply(200, osmJson(nodes)); };

  const points = await fetchOSMNearbyPoints(BBOX, null, { fetchImpl });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'nearby');
  assert.deepEqual(sent[0].bbox, BBOX);
  assert.deepEqual(points.map((p) => p.id), [1, 2, 3]);
});

test('the route search rejects what near me rejects', () => {
  // Regression: private taps and hot springs were dropped from near me but still
  // counted as stops, and shortened the dry stretch, on a route.
  const offLimits = [
    { man_made: 'water_tap', access: 'private' },
    { amenity: 'drinking_water', access: 'no' },
    { natural: 'spring', name: 'Spencer Hot Springs' },
    { natural: 'spring', temperature: '45' },
    { natural: 'hot_spring' }
  ];
  for (const tags of offLimits) {
    assert.equal(isPotableWaterTags(tags), false, JSON.stringify(tags));
    assert.equal(nearbyKind(tags), null, JSON.stringify(tags));
  }
  assert.ok(isPotableWaterTags({ man_made: 'water_tap', access: 'yes' }));
});

test('waterCaution flags water nobody has vouched for', () => {
  assert.match(waterCaution({ natural: 'spring' }), /Not confirmed/);
  assert.match(waterCaution({ man_made: 'water_tap' }), /Not confirmed/);
  assert.match(waterCaution({ amenity: 'drinking_water', seasonal: 'summer' }), /Seasonal/);
  assert.match(waterCaution({ natural: 'spring', drinking_water: 'yes', seasonal: 'yes' }), /Seasonal/);
});

test('waterCaution leaves water that is tagged as drinkable alone', () => {
  assert.equal(waterCaution({ amenity: 'drinking_water' }), null);
  assert.equal(waterCaution({ amenity: 'drinking_water', seasonal: 'no' }), null);
  assert.equal(waterCaution({ amenity: 'water_point' }), null);
  assert.equal(waterCaution({ natural: 'spring', drinking_water: 'yes' }), null);
  assert.equal(waterCaution({ man_made: 'water_tap', drinking_water: 'compatible' }), null);
  assert.equal(waterCaution(null), null);
});

test('waterWaypointName carries every pass and any doubt to the head unit', () => {
  assert.equal(
    waterWaypointName({ _alongKm: 10, _passesKm: [10, 90], tags: { amenity: 'drinking_water', name: 'Park Fountain' } }),
    'km 10.0, 90.0 — Park Fountain'
  );
  assert.equal(waterWaypointName({ _alongKm: 12, tags: { natural: 'spring' } }), 'km 12.0 — spring (unconfirmed)');
  assert.equal(waterWaypointName({ tags: { amenity: 'drinking_water', name: 'Park Fountain' } }), 'Park Fountain');
});
