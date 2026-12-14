// Run: node geo.test.mjs
import assert from 'node:assert/strict';
import { centroid, haversine, orderByNearestNeighbor, mapsRouteUrl, polygonRings, polygonArea, zoneKml, decodeXml } from './geo.js';

// polygonArea: a 0.01°-per-side box near 32°N is ~1.05e6 m² (cos32 ≈ 0.848); winding-agnostic
{
  const box = [[34, 32], [34.01, 32], [34.01, 32.01], [34, 32.01], [34, 32]];
  assert.ok(Math.abs(polygonArea(box) - 1.05e6) < 3e4);
  assert.equal(polygonArea(box), polygonArea([...box].reverse())); // sign-independent
  assert.equal(polygonArea([[0, 0], [1, 1]]), 0); // fewer than 3 vertices
}

// polygonRings: one ring per polygon, ignores non-polygons, recurses collections
assert.equal(polygonRings({ type: 'MultiPolygon', coordinates: [[[[0, 0]]], [[[1, 1]]]] }).length, 2);
assert.equal(polygonRings({ type: 'GeometryCollection', geometries: [
  { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
  { type: 'Point', coordinates: [5, 5] },
] }).length, 1);
assert.equal(polygonRings({ type: 'LineString', coordinates: [[0, 0], [1, 1]] }).length, 0);

// centroid of a unit square (closed ring) is its center
assert.deepEqual(centroid([[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]), [1, 1]);

// haversine: ~111 km per degree of latitude near equator
assert.ok(Math.abs(haversine({ lat: 0, lng: 0 }, { lat: 1, lng: 0 }) - 111.19) < 0.5);

// nearest-neighbor visits the closest next zone, not input order
const pts = [
  { id: 'a', lat: 0, lng: 0 },
  { id: 'c', lat: 0, lng: 5 },
  { id: 'b', lat: 0, lng: 1 },
];
assert.deepEqual(orderByNearestNeighbor(pts).map((p) => p.id), ['a', 'b', 'c']);

// route url has waypoints for the middle stop and destination = last
const url = mapsRouteUrl([
  { lat: 1, lng: 1 }, { lat: 2, lng: 2 }, { lat: 3, lng: 3 },
]);
assert.ok(url.includes('destination=3,3'));
assert.ok(url.includes('waypoints='));

// zoneKml: GeoJSON ring [lng,lat] -> KML "lng,lat,0" coords inside a Polygon
const k = zoneKml('Z1', [[34, 32], [35, 32], [35, 33], [34, 32]]);
assert.ok(k.includes('<name>Z1</name>'));
assert.ok(k.includes('34,32,0 35,32,0 35,33,0 34,32,0'));
assert.ok(k.includes('<Polygon>'));

// decodeXml: Hebrew names survive verbatim regardless of source encoding
const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
// UTF-8 (prolog declares it)
assert.ok(decodeXml(new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8"?><n>שלום</n>')).includes('שלום'));
// windows-1255: ש=0xF9 ל=0xEC ו=0xE5 ם=0xED
assert.ok(decodeXml(concat(
  ascii('<?xml version="1.0" encoding="windows-1255"?><n>'),
  Uint8Array.from([0xf9, 0xec, 0xe5, 0xed]), ascii('</n>'))).includes('שלום'));
// UTF-16LE via BOM
{
  const s = '<?xml version="1.0"?><n>שלום</n>';
  const b = new Uint8Array(2 + s.length * 2); b[0] = 0xff; b[1] = 0xfe;
  for (let i = 0; i < s.length; i++) { b[2 + i * 2] = s.charCodeAt(i) & 0xff; b[3 + i * 2] = s.charCodeAt(i) >> 8; }
  assert.ok(decodeXml(b).includes('שלום'));
}

console.log('ok');

// featureName: real names kept; generic "polygon N" replaced by the Hebrew label
import { featureName } from './geo.js';
assert.equal(featureName({ name: 'גוש 7' }, 'Zone 1'), 'גוש 7');                                  // meaningful name kept
assert.equal(featureName({ name: 'polygon 3', Name: 'שדה צפון' }, 'Zone 1'), 'שדה צפון');         // Hebrew from ExtendedData
assert.equal(featureName({ name: 'Polygon 1', category: 'x', label: 'North' }, 'Zone 1'), 'North'); // label field
assert.equal(featureName({ name: 'Polygon 2' }, 'סכנין'), 'סכנין');                                 // generic -> filename fallback
assert.equal(featureName({ name: 'Untitled Polygon' }, 'עילבון'), 'עילבון');                        // untitled -> filename too
assert.equal(featureName(null, 'Zone 9'), 'Zone 9');                                                // no props -> fallback
console.log('featureName ok');

// esc: zone names come from uploaded KML, so they must never reach HTML/XML raw
import { esc } from './geo.js';
assert.equal(esc('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
assert.equal(esc(`a"b'c&d`), 'a&quot;b&#39;c&amp;d');
assert.ok(zoneKml('<b>&</b>', [[1, 2]]).includes('<name>&lt;b&gt;&amp;&lt;/b&gt;</name>')); // and inside the KML
console.log('esc ok');

// GCP ears: strip reaches from the polygon past the point, and power lines are measured
import { ringDist, earRing, ringLineDist } from './geo.js';
{
  const mLat = 111194.93, lat = 31.86, mLng = mLat * Math.cos((lat * Math.PI) / 180);
  const P = (x, y) => [34.72 + x / mLng, lat + y / mLat]; // metres → lng,lat
  const sq = [P(0, 0), P(40, 0), P(40, 200), P(0, 200), P(0, 0)];
  const near = (a, b) => assert.ok(Math.abs(a - b) < 0.1, `${a} != ${b}`);
  const out = ringDist(sq, P(70, 100)); near(out.d, 30); assert.equal(out.inside, false);
  const inn = ringDist(sq, P(30, 100)); near(inn.d, 10); assert.equal(inn.inside, true);
  assert.equal(earRing(sq, P(20, 100), 15), null);              // already covered
  const ear = earRing(sq, P(70, 100), 15);
  near(Math.max(...ear.map((c) => (c[0] - 34.72) * mLng)), 85); // 15 m past the point
  near(Math.min(...ear.map((c) => (c[0] - 34.72) * mLng)), 35); // 5 m inside the polygon
  near(Math.max(...earRing(sq, P(30, 100), 15).map((c) => (c[0] - 34.72) * mLng)), 45); // inside, near the edge
  near(ringLineDist(ear, [P(100, 0), P(100, 300)]), 15);
  assert.equal(ringLineDist(ear, [P(60, 0), P(60, 300)]), 0);   // line crosses the ear
}
console.log('ears ok');
