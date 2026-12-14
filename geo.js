// Pure geo helpers — no DOM, no Leaflet. Tested by geo.test.mjs.

// Average of a polygon's outer-ring vertices. ring: [[lng,lat], ...] (GeoJSON order).
// ponytail: vertex-average centroid, not area-weighted — good enough for a nav pin
// on convex-ish scan zones. Swap to area-weighted only if a zone goes very concave.
export function centroid(ring) {
  const pts =
    ring.length > 1 &&
    ring[0][0] === ring[ring.length - 1][0] &&
    ring[0][1] === ring[ring.length - 1][1]
      ? ring.slice(0, -1) // drop closing duplicate vertex
      : ring;
  let lng = 0, lat = 0;
  for (const [x, y] of pts) { lng += x; lat += y; }
  return [lng / pts.length, lat / pts.length];
}

// All polygon outer-rings in a geometry — Polygon, MultiPolygon, or nested
// GeometryCollection. Non-polygon geometries (points/lines) yield none.
export function polygonRings(geom) {
  if (!geom) return [];
  if (geom.type === 'Polygon') return [geom.coordinates[0]];
  if (geom.type === 'MultiPolygon') return geom.coordinates.map((p) => p[0]);
  if (geom.type === 'GeometryCollection') return geom.geometries.flatMap(polygonRings);
  return [];
}

// Geodesic area of a polygon outer-ring in m². ring: [[lng,lat], ...].
// Spherical-excess formula (same one Leaflet/Google use) — well under 1% off at
// drone-zone scale. ponytail: absolute value, so winding direction doesn't matter.
export function polygonArea(ring) {
  if (ring.length < 3) return 0;
  const rad = (d) => (d * Math.PI) / 180, Re = 6378137; // WGS84 equatorial radius, m
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i], [x2, y2] = ring[(i + 1) % ring.length];
    s += rad(x2 - x1) * (2 + Math.sin(rad(y1)) + Math.sin(rad(y2)));
  }
  return Math.abs((s * Re * Re) / 2);
}

const R = 6371; // km
export function haversine(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// Greedy nearest-neighbor visiting order. points: [{id,name,lat,lng}, ...].
// If `origin` is given it's the start depot (excluded from output); else start at points[0].
// ponytail: O(n²) greedy, not optimal TSP. Fine for tens of zones — add a 2-opt
// pass or OR-Tools only if a planner complains the route zig-zags.
export function orderByNearestNeighbor(points, origin) {
  const remaining = points.slice();
  const order = [];
  let cur = origin || remaining.shift();
  if (!origin) order.push(cur);
  while (remaining.length) {
    let best = 0, bestD = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const d = haversine(cur, remaining[i]);
      if (d < bestD) { bestD = d; best = i; }
    }
    cur = remaining.splice(best, 1)[0];
    order.push(cur);
  }
  return order;
}

export const mapsNavUrl = (lat, lng) =>
  `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;

export const wazeNavUrl = (lat, lng) =>
  `https://waze.com/ul?ll=${lat},${lng}&navigate=yes`;

// Escape for HTML/XML text + attributes. Zone names come from an uploaded KML —
// untrusted input — so every interpolation of a name goes through this.
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// A one-polygon KML for a zone — Google Earth Web has no URL param to load geometry,
// so we hand it a file. ring: [[lng,lat], ...] (GeoJSON order); KML wants "lng,lat,0".
export function zoneKml(name, ring) {
  const coords = ring.map(([x, y]) => `${x},${y},0`).join(' ');
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>${esc(name)}</name>` +
    `<Style><LineStyle><color>ffe0e022</color><width>2</width></LineStyle>` +
    `<PolyStyle><color>4de0e022</color></PolyStyle></Style>` +
    `<Polygon><outerBoundaryIs><LinearRing><coordinates>${coords}` +
    `</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark></Document></kml>`;
}

// One Google Maps directions link covering the whole ordered route.
export function mapsRouteUrl(ordered) {
  if (!ordered.length) return '';
  const dest = ordered[ordered.length - 1];
  const wp = ordered.slice(0, -1).map((p) => `${p.lat},${p.lng}`).join('|');
  let u = `https://www.google.com/maps/dir/?api=1&destination=${dest.lat},${dest.lng}`;
  if (wp) u += `&waypoints=${encodeURIComponent(wp)}`;
  return u;
}

// Decode KML/KMZ bytes honoring the file's real encoding so non-ASCII names
// (Hebrew, etc.) survive verbatim: UTF-16 via BOM, else the XML prolog's
// declared encoding (e.g. windows-1255), defaulting to UTF-8.
export function decodeXml(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  const head = new TextDecoder('ascii').decode(bytes.subarray(0, 200));
  const label = (head.match(/encoding=["']([\w-]+)["']/i)?.[1] || 'utf-8').toLowerCase();
  try { return new TextDecoder(label).decode(bytes); }
  catch { return new TextDecoder('utf-8').decode(bytes); } // unknown label -> utf-8
}

// Pick a human label for a feature. togeojson puts the Placemark <name> in
// props.name, but tools auto-name placemarks "Polygon 1"/"Untitled" and the real
// label is the filename (passed as fallback) or an ExtendedData property.
export function featureName(props, fallback) {
  if (!props) return fallback;
  const name = String(props.name ?? '').trim();
  const generic = !name || /^polygon\s*\d+$/i.test(name) || /^untitled/i.test(name);
  if (!generic) return name;                                // a meaningful placemark name
  const strs = Object.entries(props).filter(([k, v]) => k !== 'name' && typeof v === 'string' && v.trim());
  const heb = strs.find(([, v]) => /[֐-׿]/.test(v));      // prefer a Hebrew label
  if (heb) return heb[1].trim();
  const labelish = strs.find(([k]) => /name|title|label/i.test(k)); // else an obvious label field
  if (labelish) return labelish[1].trim();
  return fallback;                                          // generic + nothing better -> filename
}

// ---- GCP ears: a strip stretched from a polygon out to a control point ----
// Everything works in a flat metric frame centred on the point — exact enough at ear scale.
const M_LAT = (Math.PI / 180) * R * 1000; // metres per degree of latitude
const toXY = ([x0, y0]) => {
  const mx = M_LAT * Math.cos((y0 * Math.PI) / 180);
  return { xy: ([x, y]) => [(x - x0) * mx, (y - y0) * M_LAT], ll: ([x, y]) => [x / mx + x0, y / M_LAT + y0] };
};
// closest point to p on segment ab
const closest = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return [a[0] + t * dx, a[1] + t * dy];
};

// Where pt sits relative to a ring: metres to the boundary, nearest boundary point, inside?
export function ringDist(ring, pt) {
  const { xy } = toXY(pt), r = ring.map(xy);
  let d = Infinity, q = null, inside = false;
  for (let i = 0; i < r.length; i++) {
    const a = r[i], b = r[(i + 1) % r.length], c = closest([0, 0], a, b), h = Math.hypot(...c);
    if (h < d) { d = h; q = c; }
    if ((a[1] > 0) !== (b[1] > 0) && a[0] - (a[1] * (b[0] - a[0])) / (b[1] - a[1]) > 0) inside = !inside;
  }
  return { d, q, inside };
}

// Ear ring [[lng,lat], ...] (closed) covering pt with `m` metres on each side and beyond it,
// reaching 5 m into the polygon so the two always merge. null = pt already has that cover.
export function earRing(ring, pt, m) {
  const { d, q, inside } = ringDist(ring, pt);
  if (inside && d >= m) return null;
  const s = inside ? 1 : -1; // unit vector pointing out of the polygon, through pt
  const [ux, uy] = d > 0.01 ? [(s * q[0]) / d, (s * q[1]) / d] : [1, 0];
  const back = inside ? -m : -Math.max(d + 5, m); // full cover on the near side too
  const { ll } = toXY(pt);
  const at = (along, side) => ll([ux * along - uy * side, uy * along + ux * side]);
  return [at(back, -m), at(m, -m), at(m, m), at(back, m), at(back, -m)];
}

// Smallest distance in metres between an ear and a line (a power line); 0 if they cross.
export function ringLineDist(ring, line) {
  const { xy } = toXY(ring[0]), r = ring.map(xy), l = line.map(xy);
  const side = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  let best = Infinity;
  const pd = (p, a, b) => { const c = closest(p, a, b); return Math.hypot(p[0] - c[0], p[1] - c[1]); };
  for (let i = 1; i < r.length; i++) for (let j = 1; j < l.length; j++) {
    const a = r[i - 1], b = r[i], c = l[j - 1], e = l[j];
    if (side(a, b, c) * side(a, b, e) < 0 && side(c, e, a) * side(c, e, b) < 0) return 0;
    best = Math.min(best, pd(a, c, e), pd(b, c, e), pd(c, a, b), pd(e, a, b));
  }
  return best;
}
