import JSZip from 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm';
import { kml } from 'https://cdn.jsdelivr.net/npm/@tmcw/togeojson@5.8.1/+esm';
import maplibregl from 'https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/+esm';
// Hebrew/Arabic labels render mirrored without this bidi plugin (lazy-loaded on first RTL glyph).
maplibregl.setRTLTextPlugin('https://unpkg.com/@mapbox/mapbox-gl-rtl-text@0.2.3/mapbox-gl-rtl-text.min.js', true);
// import geo.js with app.js's own ?v= cache-buster so it never serves stale
const {
  centroid, polygonRings, polygonArea, orderByNearestNeighbor, mapsNavUrl, wazeNavUrl, zoneKml, mapsRouteUrl, decodeXml, featureName, haversine, esc,
} = await import('./geo.js' + new URL(import.meta.url).search);

// ---- config: paste your OAuth client id from Google Cloud (see README) ----
const CLIENT_ID = '462312273267-hcab3itc0093mj9si0f76oaufvecos2t.apps.googleusercontent.com';
// drive.file: our own saved missions. drive.readonly: lets Auto load read the raw
// KML drop folder another app creates ("Agent Misson Planer Kml"/<date>) — restricted
// scope, so Google shows an "unverified app" warning once at consent; Advanced → continue.
const SCOPE = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.readonly';

// ---- state ----
let accessToken = null;
let zones = []; // { id, name, lat, lng, center, feature }
let refs = []; // the mission's non-polygon KML features (control points, power lines) — reference only: drawn, never used
let pins = []; // [{ name, lng, lat }] — points the user collected
let numberMarkers = [];
let focusedId = null; // zone the camera is zoomed to; tapping it again fits back

// ---- map: MapLibre GL (WebGL) — Esri imagery + free DEM for 3D terrain + hillshade ----
// ponytail: DEM is AWS's open Terrain Tiles (terrarium), keyless. If it ever 404s,
// swap the dem source URL — terrain/hillshade just go flat, the map still works.
const DEM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const EXAG = 1.4;
const map = new maplibregl.Map({
  container: 'map', center: [34.78, 32.08], zoom: 7, pitch: 0, maxPitch: 85,
  attributionControl: false, // remove the ⓘ info button in the map corner

  style: {
    version: 8,
    // glyphs are required to render any text label; OpenFreeMap serves fonts + planet vectors keyless.
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      sat: { type: 'raster', tileSize: 256, attribution: 'Esri', maxzoom: 19,
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'] },
      dem: { type: 'raster-dem', tileSize: 256, encoding: 'terrarium', maxzoom: 15, tiles: [DEM] },
      labels: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
    },
    layers: [
      { id: 'sat', type: 'raster', source: 'sat' },
      { id: 'hills', type: 'hillshade', source: 'dem', paint: { 'hillshade-exaggeration': 0.3 } },
      // Hebrew city/town names; fall back to default name where name:he is missing.
      { id: 'city-labels', type: 'symbol', source: 'labels', 'source-layer': 'place',
        filter: ['in', ['get', 'class'], ['literal', ['city', 'town', 'village']]],
        layout: { 'text-field': ['coalesce', ['get', 'name:he'], ['get', 'name']],
          'text-font': ['Noto Sans Regular'], 'text-size': ['interpolate', ['linear'], ['zoom'], 7, 11, 12, 16] },
        paint: { 'text-color': '#fff', 'text-halo-color': '#04222a', 'text-halo-width': 1.6 } },
    ],
    terrain: { source: 'dem', exaggeration: EXAG },
  },
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-left'); // zoom + tilt/compass
const geolocate = new maplibregl.GeolocateControl({                                     // live position dot + follow
  positionOptions: { enableHighAccuracy: true }, trackUserLocation: true, showUserHeading: true,
});
map.addControl(geolocate, 'top-left');

// ---- ROI: when on, framing a zone also fits the user's live location in view ----
// Turning the switch on kicks off live location (same as tapping the geolocate dot).
// ponytail: the checkbox is the source of truth — read .checked, no shadow flag.
let userLoc = null, roiZone = null; // roiZone = target framed by ROI, re-fit as you move
geolocate.on('geolocate', (e) => {
  userLoc = [e.coords.longitude, e.coords.latitude];
  if (document.body.classList.contains('driving')) { if (drumFrozen) return; return driveFrame(false); } // frozen by a map tap → don't follow until the user scrolls
  if (!$('roi').checked) return;
  frameRoi(500); // tracks the ping-or-polygon target; falls back to fit-all when neither
});
// POI (was ROI): the side-menu toggle and the map bar's POI button share this one path.
function applyPoi() {
  if ($('roi').checked) geolocate.trigger(); // make sure we have a live fix
  if (document.body.classList.contains('driving')) { driveFrame(true); roiNote(); return; }
  if ($('roi').checked) { if (userLoc) frameRoi(900); }
  else { map.getSource('roibox')?.setData(EMPTY_FC); hideDist(); } // drop the frame when POI is off
  roiNote();
}
document.getElementById('roi').onchange = applyPoi;
// Drop POI without re-framing: used when the user takes over the camera themselves
// (Fit, or any pan/zoom gesture). Calling applyPoi here would fight them by flying
// somewhere on the way out.
function poiOff() {
  if (!$('roi').checked) return;
  $('roi').checked = false;
  map.getSource('roibox')?.setData(EMPTY_FC);
  hideDist();
  roiNote();
}
// A user gesture on the map means manual control — let go of the POI framing. Our own
// camera moves (fitBounds/flyTo/geolocate) carry no originalEvent, so they don't trip it.
map.on('movestart', (e) => { if (e.originalEvent) poiOff(); });

// ---- mobile: driving mode IS the phone UI — no side menu, no way in or out ----
// The bar's Save/Load/Upload icons drive the desktop menu's own controls, which stay in
// the DOM behind the overlay, so save/load logic is unchanged.
const PHONE = window.matchMedia('(max-width: 640px)').matches;
if (PHONE) {
  document.getElementById('savebtn').onclick = openSaveDialog;
  document.getElementById('loadslot').onclick = openLoadDialog;
  // setDriving runs from enterApp(), not here — it asks for a location fix, and that
  // prompt must not land on top of the sign-in gate.
}
// ponytail: terrain is always on (set in the style below) — no toggle control to turn it off.
map.on('load', () => {
  map.addSource('zones', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'zones-fill', type: 'fill', source: 'zones',
    paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.18 } });
  map.addLayer({ id: 'zones-line', type: 'line', source: 'zones',
    paint: { 'line-color': ['get', 'color'], 'line-width': 2 } });
  // reference layer: lines red, points in their KML pin colour, names once zoomed in.
  // The user's own points sit above it in their own source, so hiding the reference leaves them.
  map.addSource('refs', { type: 'geojson', data: EMPTY_FC });
  map.addSource('pins', { type: 'geojson', data: EMPTY_FC });
  const text = { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 12 };
  const halo = { 'text-color': '#fff', 'text-halo-color': '#000', 'text-halo-width': 1.5 };
  const isLine = ['==', ['geometry-type'], 'LineString'], isPoint = ['==', ['geometry-type'], 'Point'];
  map.addLayer({ id: 'refs-line', type: 'line', source: 'refs', filter: isLine, paint: { 'line-color': '#ff3b3b', 'line-width': 3 } });
  map.addLayer({ id: 'refs-line-label', type: 'symbol', source: 'refs', minzoom: 13, filter: isLine,
    layout: { ...text, 'symbol-placement': 'line' }, paint: halo });
  for (const source of ['refs', 'pins']) {
    map.addLayer({ id: `${source}-point`, type: 'circle', source, filter: isPoint,
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 3, 16, 7],
        'circle-color': ['coalesce', ['get', 'icon-color'], '#ffffff'], 'circle-stroke-color': '#000', 'circle-stroke-width': 1.5 } });
    map.addLayer({ id: `${source}-label`, type: 'symbol', source, minzoom: 13, filter: isPoint,
      layout: { ...text, 'text-anchor': 'left', 'text-offset': [0.9, 0] }, paint: halo });
  }
  showRefs();
  // ROI: dashed line target→you. The distance chip is a DOM marker (see showDist),
  // not a symbol layer — symbols flicker/re-fade on every location update.
  map.addSource('roibox', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'roibox-line', type: 'line', source: 'roibox',
    paint: { 'line-color': '#00e5ff', 'line-width': 2, 'line-dasharray': [3, 2] } });
  drawZones(); // zones may have loaded before the style was ready
});

const $ = (id) => document.getElementById(id);

// iOS Safari only fires CSS :active (our press-glow) when the page has a touch
// listener — this no-op enables it globally, incl. the dynamic .zone boxes.
document.addEventListener('touchstart', () => {}, { passive: true });

// push current zones into the map source
// ponytail: fixed cool-hue palette cycled by index, not random — distinct neighbors,
// same aurora family, and stable colors across reloads.
const ZONE_COLORS = ['#22e0e0', '#5aa0ff', '#37e08a', '#8c8cff', '#1fc7a0', '#4dc3ff'];
function drawZones() {
  const src = map.getSource('zones');
  zones.forEach((z, i) => { z.feature.properties.color = ZONE_COLORS[i % ZONE_COLORS.length]; });
  if (src) src.setData({ type: 'FeatureCollection', features: zones.map((z) => z.feature) });
  map.getSource('refs')?.setData({ type: 'FeatureCollection', features: refs });
  map.getSource('pins')?.setData({ type: 'FeatureCollection', features: pins.map((p) => ({
    type: 'Feature', properties: { name: p.name, 'icon-color': '#ffe600' }, geometry: { type: 'Point', coordinates: [p.lng, p.lat] } })) });
  showBackup();
}

// click a polygon on the map: drum-select while driving, otherwise focus it so the
// Flight-settings button shows this one's box.
map.on('click', 'zones-fill', (e) => {
  const id = e.features[0].properties.id;
  if (document.body.classList.contains('driving'))
    return drumTo(zones.findIndex((z) => z.id === id)); // press polygon → roll drum + zoom
  const z = zones.find((z) => z.id === id);
  if (z) { focusedId = z.id; flyToZone(z); refreshFlight(); }
});
// frame a single zone's polygon (used when its list row is tapped): fly in
// flat and north-up, no tilt or bearing swing. Double-click the compass to reset.
// ponytail: one flyTo, not a fitBounds+timer chain — the timer let the move
// interrupt a half-finished zoom on slower phones, framing the wrong spot.
// essential: true = still animates when the OS has "reduce motion" enabled.
// The ROI target [lng,lat]: a dropped map ping takes priority over the selected polygon.
function roiTarget() {
  if (coordPin) { const p = coordPin.getLngLat(); return [p.lng, p.lat]; }
  if (roiZone) return centroid(roiZone.feature.geometry.coordinates[0]);
  return null;
}
// Draw the dashed line target→you + distance chip, WITHOUT moving the camera
// (so it can update live while a ping is dragged). Clears both if there's no target.
function drawRoiLine() {
  if (!map.getLayer('roibox-line')) return; // a GPS fix can arrive before the map's load handler adds the layer
  const a = roiTarget();
  if (!userLoc || !a) { map.getSource('roibox')?.setData(EMPTY_FC); hideDist(); return; }
  const km = haversine({ lat: a[1], lng: a[0] }, { lat: userLoc[1], lng: userLoc[0] });
  const label = km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
  const color = km <= 1 ? '#ff9800' : '#00e5ff'; // turn orange once you're within 1 km
  map.setPaintProperty('roibox-line', 'line-color', color);
  const mid = [(a[0] + userLoc[0]) / 2, (a[1] + userLoc[1]) / 2];
  map.getSource('roibox')?.setData({ type: 'FeatureCollection', features: [
    { type: 'Feature', geometry: { type: 'LineString', coordinates: [a, userLoc] } },
  ] });
  showDist(mid, label, color);
}
// Padding for every framing call. In driving mode the drum, nav row and tool bar cover
// the bottom of the map, so anything framed into that strip is hidden behind them —
// reserve it instead of padding evenly, making the usable frame full width from the top
// of the map down to the top of the drum. Clamped so top + bottom can never eat the
// whole canvas (which would make fitBounds produce a garbage zoom).
function framePad(base) {
  const pad = { top: base, bottom: base, left: base, right: base };
  if (!document.body.classList.contains('driving')) return pad;
  const m = document.getElementById('map').getBoundingClientRect();
  const drum = document.getElementById('drivepickwrap').getBoundingClientRect();
  const strip = Math.round(m.bottom - drum.top) + 8; // drum top → bottom of the map
  pad.bottom = Math.min(Math.max(base, strip), Math.max(base, m.height - base - 40));
  return pad;
}
// Frame the target + live position in one frame, then draw the line. Re-called on
// each location update while driving (shorter duration) so the frame tracks you.
function frameRoi(duration) {
  if (!userLoc) return;
  const a = roiTarget();
  if (!a) return frameRoiAll(duration); // nothing to point at → fit you + all zones
  const b = new maplibregl.LngLatBounds();
  b.extend(userLoc); b.extend(a);
  // frame the whole polygon (not just its centroid) when pointing at a polygon, not a ping
  if (!coordPin && roiZone) for (const c of roiZone.feature.geometry.coordinates[0]) b.extend(c);
  map.fitBounds(b, { padding: framePad(80), maxZoom: 16, pitch: 0, bearing: 0, duration, essential: true });
  drawRoiLine();
}
// distance chip as a DOM marker: glides with your position (no symbol flicker) and
// carries a solid background so the number stays legible over any map imagery.
let distMarker;
function showDist(lngLat, text, color) {
  if (!distMarker) distMarker = new maplibregl.Marker({ element: Object.assign(document.createElement('div'), { className: 'dist-chip' }) });
  const el = distMarker.getElement();
  el.textContent = text;
  el.style.color = color; // drives text + border via currentColor
  distMarker.setLngLat(lngLat).addTo(map);
}
function hideDist() { distMarker?.remove(); }
// ROI on but no polygon picked yet: fit your live position + every loaded zone, no target line.
function frameRoiAll(duration) {
  if (!userLoc) return;
  const b = new maplibregl.LngLatBounds();
  for (const z of zones) for (const c of z.feature.geometry.coordinates[0]) b.extend(c);
  b.extend(userLoc);
  map.fitBounds(b, { padding: framePad(80), maxZoom: 16, pitch: 0, bearing: 0, duration, essential: true });
  map.getSource('roibox')?.setData(EMPTY_FC);
  hideDist();
}
const EMPTY_FC = { type: 'FeatureCollection', features: [] };
// flash "select a polygon" in the middle of the map for a few seconds, then fade out
let noteTimer;
function roiNote() {
  const n = $('roi-note');
  clearTimeout(noteTimer);
  if (!($('roi').checked && !roiZone && zones.length)) { n.style.display = 'none'; return; } // no zones yet → nothing to select, no nag
  n.style.display = 'block'; n.style.opacity = '1';
  noteTimer = setTimeout(() => {
    n.style.opacity = '0';
    setTimeout(() => { n.style.display = 'none'; }, 400); // wait out the fade
  }, 2500);
}
// frame just the polygon — no live position in the bounds
function framePolygon(z, duration = 900) {
  const b = new maplibregl.LngLatBounds();
  for (const c of z.feature.geometry.coordinates[0]) b.extend(c);
  const cam = map.cameraForBounds(b, { padding: framePad(80), maxZoom: 16 });
  if (!cam) return; // degenerate ring — nothing to frame
  map.flyTo({ center: cam.center, zoom: cam.zoom, pitch: 0, bearing: 0, duration, essential: true });
}
function flyToZone(z) {
  roiZone = z; // remember the target so ROI can re-frame it as the live position moves
  roiNote();
  // ROI on (with a fix): frame the target + your live position, else just the polygon.
  if ($('roi').checked && userLoc) { frameRoi(900); return; }
  framePolygon(z);
}
$('fit').onclick = () => { poiOff(); fitZones(); }; // Fit is a manual framing — POI lets go
function fitZones(opts) {
  if (!zones.length) return;
  const b = new maplibregl.LngLatBounds();
  for (const z of zones) for (const [x, y] of z.feature.geometry.coordinates[0]) b.extend([x, y]);
  map.fitBounds(b, { padding: framePad(40), duration: 600, ...opts });
}

// CAD-style: the NavigationControl compass IS the gimbal indicator (needle tilts
// with pitch). Double-click it to snap the whole view home — north-up, flat,
// framed on the zones (or the default region when there are none).
function resetView() {
  if (zones.length) fitZones({ pitch: 0, bearing: 0 });
  else map.easeTo({ center: [34.78, 32.08], zoom: 7, pitch: 0, bearing: 0, duration: 600 });
}
const compass = map.getContainer().querySelector('.maplibregl-ctrl-compass');
if (compass) {
  compass.title = 'Orientation — double-click to reset the view';
  compass.addEventListener('dblclick', resetView);
}

// ---- long-press to drop a draggable coordinate pin (tap the popup to copy) ----
let coordPin;
function showCoord() {
  const { lng, lat } = coordPin.getLngLat();
  const t = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
  const box = $('coordbox');
  box.innerHTML =
    `<a class="navico" title="Open in Google Maps" href="${mapsNavUrl(lat, lng)}" target="_blank" rel="noopener">${MAPS_ICON}</a>` +
    `<a class="navico" title="Open in Waze" href="${wazeNavUrl(lat, lng)}" target="_blank" rel="noopener">${WAZE_ICON}</a>` +
    `<button class="copybtn" data-c="${t}">Copy</button>` +
    `<button class="copybtn" id="pinsave">Save</button>` +
    `<span class="coordtxt">${t}</span>`; // icons/actions left, coordinates right
  box.style.display = 'flex';
}
function dropPin(lngLat) {
  if (!coordPin) {
    coordPin = new maplibregl.Marker({ color: '#22e0e0', draggable: true });
    // while dragging the ping, keep the top coord box + ROI line in step (no camera move)
    coordPin.on('drag', () => { showCoord(); if ($('roi').checked) drawRoiLine(); });
  }
  coordPin.setLngLat(lngLat).addTo(map);
  showCoord();
  if ($('roi').checked && userLoc) frameRoi(600); // ping takes priority as the ROI target
}
// Press and hold ~500ms with ONE finger to drop the pin (like Google Earth/Maps).
// It never pops up during navigation: a second finger (pinch/tilt/rotate), any
// map pan/zoom, finger movement >8px, or an early release all cancel it.
// Tap the map to clear an existing pin.
let pressTimer, pressPt, justDropped = false;
const cancelPress = () => { clearTimeout(pressTimer); pressTimer = null; };
const startPress = (e) => {
  if (e.originalEvent.touches && e.originalEvent.touches.length > 1) return cancelPress(); // multi-touch = navigation
  if (e.originalEvent.target.closest('.maplibregl-marker')) return;                        // grabbing the pin
  justDropped = false;
  pressPt = e.point;
  pressTimer = setTimeout(() => { dropPin(e.lngLat); justDropped = true; pressTimer = null; }, 500);
};
const movePress = (e) => {
  if (pressTimer && Math.hypot(e.point.x - pressPt.x, e.point.y - pressPt.y) > 8) cancelPress();
};
map.on('mousedown', startPress);
map.on('touchstart', startPress);
map.on('mousemove', movePress);
map.on('touchmove', movePress);
// release, a second finger, or the start of any pan/zoom/rotate/tilt cancels it
for (const ev of ['mouseup', 'touchend', 'touchcancel', 'dragstart', 'zoomstart', 'rotatestart', 'pitchstart']) map.on(ev, cancelPress);
map.on('click', () => {
  if (justDropped) { justDropped = false; return; } // the long-press that just dropped it
  if (coordPin) { coordPin.remove(); coordPin = null; $('coordbox').style.display = 'none'; // tap clears the pin + box
    if ($('roi').checked && userLoc) frameRoi(600); } // ROI line reverts to the selected polygon
});
document.addEventListener('click', (e) => { // Copy button in the coordinate popup
  if (e.target.id === 'pinsave') { const c = coordPin.getLngLat(); return addPin('P', c.lng, c.lat); }
  const btn = e.target.closest('.copybtn');
  if (!btn) return;
  navigator.clipboard?.writeText(btn.dataset.c);
  btn.textContent = 'Copied'; setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
});

// ---- collected points: GCP (where you stand, or the map pin) and the long-press pin's Save ----
// Each one is stored on the device the moment it is added — no name prompt to lose it in, no
// signal needed. One list for the whole device, so switching or reloading a mission never hides
// it. Saving a mission also puts a copy in Drive, used only on a device that has no list yet.
const PINS_KEY = 'pins';
const storePins = () => {
  try { localStorage.setItem(PINS_KEY, JSON.stringify(pins)); }
  finally { backupPins(); } // a full phone must not stop the Drive copy
};
// coordinates first: after a Hebrew name, bidi would display lat/lng swapped
const pinsText = () => pins.map((p) => `${p.lat}, ${p.lng} - ${p.name}`).join('\n');

// Automatic Drive copy: "points <first backup time> <phone|computer>.txt" in the app's folder,
// same text as Export. One file per list, so two devices (or a wiped phone starting over) never
// overwrite each other. Runs on every change and retries every 30 s until Drive has the list.
const BACKUP_KEY = 'pins_backup'; // { file, text, at } — text: what Drive holds
const TOKEN_EXP = 'dmp_token_exp';
const backup = () => JSON.parse(localStorage.getItem(BACKUP_KEY) || '{}');
const isBackedUp = () => !pins.length || backup().text === pinsText();
// checked up front: letting driveFetch hit a 401 here would pop Google's window up mid-work
const tokenValid = () => !!accessToken && Date.now() < +sessionStorage.getItem(TOKEN_EXP);
let backingUp = false;
async function backupPins() {
  showBackup();
  // emptied list: leave the last copy in Drive and start a new file with the next point
  if (!pins.length) return localStorage.removeItem(BACKUP_KEY);
  if (backingUp || isBackedUp() || !tokenValid()) return;
  backingUp = true;
  const text = pinsText();
  try {
    const b = backup();
    b.file ||= `points ${new Date().toLocaleString('sv').replace(/:/g, '-')} ${PHONE ? 'phone' : 'computer'}.txt`;
    localStorage.setItem(BACKUP_KEY, JSON.stringify(b)); // name kept even if the upload's reply is lost
    await driveUpload(b.file, 'text/plain', b64(text));
    if (backup().file === b.file) localStorage.setItem(BACKUP_KEY, JSON.stringify({ file: b.file, text, at: Date.now() }));
  } catch { /* no signal — the ⚠ stays and the timer tries again */ }
  finally { backingUp = false; }
  showBackup();
  if (pins.length && pinsText() !== text) backupPins(); // changed while uploading
}
function showBackup() {
  const ok = isBackedUp();
  $('listbtn').textContent = `List ${pins.length}${pins.length ? (ok ? ' ✓' : ' ⚠') : ''}`;
  $('pinbackup').hidden = !pins.length;
  $('pinbackup').disabled = ok;
  $('pinbackup').textContent = ok
    ? `✓ Backed up to Drive ${new Date(backup().at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`
    : '⚠ Not in Drive yet, only on this device. Tap to back up';
}
setInterval(() => { if (!isBackedUp()) backupPins(); }, 30000);
$('pinbackup').onclick = () => {
  if (tokenValid()) return backupPins();
  tokenClient?.requestAccessToken({ prompt: '' }); // from the tap itself, so the browser allows Google's window
};
function readPins() {
  // earlier versions kept a list per mission ("pins:<mission>") — fold those in once
  const old = Object.keys(localStorage).filter((k) => k.startsWith('pins:'));
  const all = [PINS_KEY, ...old].flatMap((k) => JSON.parse(localStorage.getItem(k) || '[]'));
  pins = [...new Map(all.map((p) => [`${p.name},${p.lng},${p.lat}`, p])).values()];
  if (!old.length) return;
  if (pins.length) storePins();
  old.forEach((k) => localStorage.removeItem(k));
}
function restorePins(saved) {
  if (!saved?.length || localStorage.getItem(PINS_KEY) !== null) return;
  pins = saved; storePins();
}
// Used by Rename. Resolves to the typed name, or '' when cancelled.
// A <dialog>, not prompt(): some embedded browsers have none.
function askName(def) {
  const d = $('namedlg');
  $('nameinput').value = def;
  d.returnValue = ''; // a stale 'save' would turn Esc into a save
  d.showModal();
  $('nameinput').select();
  return new Promise((res) => d.addEventListener('close', () =>
    res(d.returnValue === 'save' ? $('nameinput').value.trim() : ''), { once: true }));
}
function addPin(prefix, lng, lat, how = '') {
  // highest number + 1: a deleted point's number is never handed out again while later ones exist
  const n = Math.max(0, ...pins.map((p) => +(p.name.match(new RegExp(`^${prefix} (\\d+)$`))?.[1] || 0))) + 1;
  const p = { name: `${prefix} ${n}`, lng: +lng.toFixed(7), lat: +lat.toFixed(7) };
  pins.push(p);
  try { storePins(); } catch (e) { alert(`${p.name} was NOT saved on this device: ${e.message}`); }
  navigator.storage?.persist?.(); // ask the browser not to evict the list
  drawZones();
  if (coordPin) clearCoordPin();
  note(`${p.name} saved${how}`);
}
function clearCoordPin() {
  coordPin.remove(); coordPin = null; $('coordbox').style.display = 'none';
  if ($('roi').checked) drawRoiLine(); // the distance line goes back to the polygon
}
// A long-press pin on the map wins over GPS, so a poor fix can be corrected by hand.
async function addGcp() {
  if (coordPin) { const c = coordPin.getLngLat(); return addPin('GCP', c.lng, c.lat, ' · from the map pin'); }
  $('gcpbtn').disabled = $('gcpbar').disabled = true;
  try {
    const { coords } = await new Promise((ok, no) => navigator.geolocation.getCurrentPosition(ok, no,
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 })); // a fresh fix, not the last one drawn
    addPin('GCP', coords.longitude, coords.latitude, ` · ${coords.accuracy > 15 ? '⚠️ ' : ''}GPS ±${Math.round(coords.accuracy)} m`);
  } catch (e) { note('Not saved: no location — press and hold the map to place a pin, then press GCP', 7000); }
  finally { $('gcpbtn').disabled = $('gcpbar').disabled = false; }
}
$('gcpbtn').onclick = $('gcpbar').onclick = addGcp;

// ---- reference layer (the file's own points + lines): show / hide, remembered ----
function showRefs() {
  for (const l of map.getStyle().layers) if (l.source === 'refs')
    map.setLayoutProperty(l.id, 'visibility', $('refson').checked ? 'visible' : 'none');
}
$('refson').checked = localStorage.getItem('refs') !== 'off';
$('refson').onchange = () => { localStorage.setItem('refs', $('refson').checked ? 'on' : 'off'); showRefs(); };

function fillPins() {
  $('pinlist').innerHTML = pins.length ? '' : '<p class="empty">Press GCP where you stand, or press and hold the map, then Save.</p>';
  $('pincopy').disabled = !pins.length;
  $('pintitle').textContent = `Saved points (${pins.length})`;
  for (const p of [...pins].reverse()) { // newest first
    const row = document.createElement('div');
    row.className = 'mission-row';
    row.innerHTML = '<button class="pick"></button><button class="ren" title="Rename point" aria-label="Rename point">✎</button>'
      + '<button class="del" title="Delete point" aria-label="Delete point">🗑</button>';
    // <bdi dir=ltr>: after a Hebrew name, bidi would display lat/lng swapped
    row.querySelector('.pick').innerHTML = `${esc(p.name)}<br><bdi dir="ltr" class="coordtxt">${p.lat}, ${p.lng}</bdi>`;
    row.querySelector('.pick').onclick = () => {
      $('pindlg').close(); poiOff();
      map.flyTo({ center: [p.lng, p.lat], zoom: 17, essential: true });
    };
    row.querySelector('.ren').onclick = async () => {
      const name = await askName(p.name);
      if (name) { p.name = name; storePins(); drawZones(); fillPins(); }
    };
    row.querySelector('.del').onclick = () => {
      if (!confirm(`Delete "${p.name}"?`)) return;
      pins = pins.filter((x) => x !== p);
      storePins(); drawZones(); fillPins();
    };
    $('pinlist').appendChild(row);
  }
}
$('pinsbtn').onclick = $('listbtn').onclick = () => { fillPins(); $('pindlg').showModal(); };
$('pinclose').onclick = () => $('pindlg').close();
// Export: the phone's share sheet (WhatsApp, mail, copy…); plain copy where there is none.
$('pincopy').onclick = async () => {
  const text = pinsText();
  if (PHONE && navigator.share) return navigator.share({ text }).catch(() => {}); // dismissed the sheet
  await navigator.clipboard.writeText(text);
  $('pincopy').textContent = 'Copied'; setTimeout(() => { $('pincopy').textContent = 'Export'; }, 1200);
};

// ---- auth ----
// Google's access tokens die after ~1h; before this, every Drive call in an
// open tab then failed (loads silently, uploads/deletes with a 401 alert).
// One shared callback serves both first sign-in and driveFetch's silent
// mid-session refreshes — it's idempotent, so re-running the sign-in UI
// bits on a refresh is harmless.
let tokenClient, tokenWaiter, refreshing;
// ponytail: cache the ~1h token in sessionStorage (tab-scoped, gone on tab close) so a
// reload inside the hour re-enters silently — no auth flash, no repeat Google popup.
const TOKEN_KEY = 'dmp_token';
// ponytail: on localhost with no cached token, skip OAuth and stub Drive so the UI loads
// with no popup — for map/geo/layout work. Sign in normally the day you need to test Drive.
const DEV = location.hostname === 'localhost';
function enterApp() {
  $('gate').style.display = 'none';
  map.resize(); // container sized after the gate hid
  $('save').disabled = false;
  refreshMissions(); // show the saved missions right away
  backupPins(); // points collected while signed out or offline
  if (PHONE) setDriving(true); // phone has no menu — driving mode is the whole UI
}
function initAuth() {
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID,
    scope: SCOPE,
    callback: (resp) => {
      accessToken = resp.access_token;
      sessionStorage.setItem(TOKEN_KEY, accessToken);
      sessionStorage.setItem(TOKEN_EXP, Date.now() + (resp.expires_in - 60) * 1000);
      enterApp();
      tokenWaiter?.(); tokenWaiter = null;
    },
    // no session/consent to refresh silently — drop the dead token and put the gate
    // back up so the fix is obvious instead of Drive calls failing quietly forever.
    // Not over a loaded mission: in the field that would hide the map and the GCP button.
    error_callback: () => {
      sessionStorage.removeItem(TOKEN_KEY); accessToken = null;
      tokenWaiter?.(); tokenWaiter = null;
      if (zones.length) note('Signed out of Drive: points stay on this device. List → back up', 7000);
      else $('gate').style.display = 'flex';
    },
  });
}
// every Drive call goes through here: on 401 (expired token) refresh silently
// and retry once. 403 (quota/permission) is real — let it surface.
async function driveFetch(url, opts = {}) {
  // ponytail: dev with no token — no real Drive. If the pipeline left today's mission
  // in scripts/done/, serve that one so Auto load is testable end-to-end with no
  // sign-in; otherwise an empty list keeps every caller happy.
  if (DEV && !accessToken) {
    const today = new Date().toLocaleDateString('en-CA');
    const local = `scripts/done/${today}.mission.json`;
    if (url.includes('alt=media')) return fetch(local);
    if (url.includes('folder')) return new Response('{"files":[]}', { status: 200 }); // no fake Drive folders
    if (url.includes('/drive/v3/files?') && (await fetch(local, { method: 'HEAD' })).ok)
      return new Response(JSON.stringify({ files: [{ id: 'dev', name: `${today}.mission.json` }] }), { status: 200 });
    return new Response('{"files":[]}', { status: 200 });
  }
  const call = () => fetch(url, { ...opts, headers: { Authorization: `Bearer ${accessToken}`, ...opts.headers } });
  let r = await call();
  // 403 too: a token cached before the drive.readonly scope was added lacks it — one
  // silent re-mint picks up the wider grant. A real 403 just fails again and surfaces.
  if (r.status === 401 || r.status === 403) {
    // one silent refresh at a time: concurrent 401s share it instead of clobbering
    // tokenWaiter (which orphaned a promise -> hung Drive call -> "load needs a refresh").
    refreshing ??= new Promise((res) => { tokenWaiter = res; tokenClient.requestAccessToken({ prompt: '' }); })
      .finally(() => { refreshing = null; });
    await refreshing;
    r = await call();
  }
  return r;
}
$('signin').onclick = () => {
  if (!tokenClient) initAuth();
  tokenClient.requestAccessToken();
};
// On load: reuse a cached token (silent, no popup); an expired one just 401s on the
// first Drive call and refreshes. No cache -> silent Google reauth; if that fails
// (e.g. third-party cookies blocked) the gate stays up, same as first-time sign-in.
// The GSI library (index.html) loads async, so `google` may not exist yet when this
// module runs — calling initAuth() too early threw and left auth dead until a refresh
// warmed the cache. Wait for it. ponytail: 50ms poll; GSI has no ready event we can
// rely on for both cold + cached loads.
function startAuth() {
  initAuth();
  accessToken = sessionStorage.getItem(TOKEN_KEY);
  if (accessToken) enterApp();
  else if (DEV) enterApp(); // ponytail: dev — straight in, no popup
  else tokenClient.requestAccessToken({ prompt: '' });
}
// queueMicrotask: if GSI is already loaded (cached), calling startAuth synchronously
// here runs enterApp mid-module-evaluation — it touches let-bindings declared further
// down (TDZ throw), which aborts the whole module. Defer one tick past evaluation.
if (window.google?.accounts?.oauth2) queueMicrotask(startAuth);
else {
  const t = setInterval(() => {
    if (window.google?.accounts?.oauth2) { clearInterval(t); startAuth(); }
  }, 50);
}

// ---- KML/KMZ -> GeoJSON ----
async function fileToGeoJSON(file) {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  // Detect KMZ by content, not extension: a zip starts with "PK". Plenty of .kmz
  // files are actually plain KML XML (renamed/exported), and some .kml are zipped.
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  let xmlBytes = bytes;
  if (isZip) {
    const zip = await JSZip.loadAsync(buf);
    const entry = Object.values(zip.files).find((f) => f.name.toLowerCase().endsWith('.kml'));
    if (!entry) throw new Error(`no .kml inside ${file.name}`);
    xmlBytes = await entry.async('uint8array'); // raw bytes so decodeXml can honor the encoding
  }
  const doc = new DOMParser().parseFromString(decodeXml(xmlBytes), 'text/xml');
  if (doc.querySelector('parsererror')) throw new Error('not valid KML/XML');
  return kml(doc);
}

const ringSig = (ring) => ring.map((c) => c.join(',')).join(' ');

function addZonesFromGeoJSON(gj, fileLabel) {
  // collect (base name, ring) for every polygon; base falls back to the filename
  // when the placemark name is generic ("Polygon 1") or missing.
  // Skip rings identical to one already loaded — some files repeat the same
  // polygon twice (and re-uploading a file would otherwise double it).
  const seenSig = new Set(zones.map((z) => ringSig(z.feature.geometry.coordinates[0])));
  const items = [];
  const refSig = (f) => JSON.stringify(f.geometry.coordinates);
  const seenRef = new Set(refs.map(refSig));
  for (const f of gj.features || []) {
    if (/^(Point|LineString)$/.test(f.geometry?.type)) {
      if (!seenRef.has(refSig(f))) { seenRef.add(refSig(f)); refs.push(f); }
      continue;
    }
    const base = featureName(f.properties, fileLabel || `Zone ${zones.length + items.length + 1}`);
    for (const ring of polygonRings(f.geometry)) {
      const sig = ringSig(ring);
      if (seenSig.has(sig)) continue;
      seenSig.add(sig);
      items.push({ base, ring });
    }
  }
  // number duplicates so two "Polygon 1/2" from סכנין.kmz become "סכנין 1", "סכנין 2"
  const total = {}; for (const it of items) total[it.base] = (total[it.base] || 0) + 1;
  const seen = {};
  for (const it of items) {
    seen[it.base] = (seen[it.base] || 0) + 1;
    const name = total[it.base] > 1 ? `${it.base} ${seen[it.base]}` : it.base;
    const [clng, clat] = centroid(it.ring);
    const center = { lat: clat, lng: clng };
    const id = crypto.randomUUID();
    zones.push({
      id, name,
      lat: center.lat, lng: center.lng, center,
      feature: { type: 'Feature', properties: { name, id }, geometry: { type: 'Polygon', coordinates: [it.ring] } },
    });
  }
  drawZones();
  fitZones();
  planRoute(); // route is (re)planned automatically on every upload/load
}

// ---- upload handler: draw + push raw file to Drive ----
$('files').onchange = async (e) => {
  for (const file of e.target.files) {
    try {
      const before = zones.length + refs.length;
      // filename (no extension, no bidi marks) is the label when polygons are generically named
      const label = file.name.replace(/\.(kml|kmz)$/i, '').replace(/[‎‏⁦-⁩]/g, '').trim();
      addZonesFromGeoJSON(await fileToGeoJSON(file), label);
      if (zones.length + refs.length === before) alert(`${file.name}: nothing new to draw`);
      else if (accessToken) await driveUploadBlob(file);
    } catch (err) {
      alert(`${file.name}: ${err.message}`);
    }
  }
  e.target.value = '';
};

// ---- planning ----
function planRoute() {
  if (!zones.length) return;
  zones = orderByNearestNeighbor(zones);
  numberMarkers.forEach((m) => m.remove());
  numberMarkers = zones.map((z, i) => {
    const el = document.createElement('div');
    el.className = 'num-marker';
    const dot = document.createElement('div');
    dot.className = 'num-icon';
    // ponytail: center-anchored like the old circle — pin head floats over the
    // centroid rather than tip-on-point; fine for a label. Add anchor:'bottom' if
    // the tip must land exactly on the zone.
    dot.innerHTML = `<svg width="30" height="40" viewBox="0 0 30 40" aria-hidden="true"><path d="M15 39S28 22 28 14A13 13 0 0 0 2 14C2 22 15 39 15 39Z" fill="#08302f" stroke="#22e0e0" stroke-width="2"/><text x="15" y="19" text-anchor="middle" fill="#22e0e0" font-size="13" font-weight="700" font-family="sans-serif">${i + 1}</text></svg>`;
    const tag = document.createElement('div');
    tag.className = 'area-tag';
    tag.textContent = fmtArea(polygonArea(z.feature.geometry.coordinates[0]));
    el.append(dot, tag);
    el.onclick = () => drumTo(i); // press the pin on the map → roll the drum + zoom to this polygon
    return new maplibregl.Marker({ element: el }).setLngLat([z.lng, z.lat]).addTo(map);
  });
  const link = $('routelink');
  link.href = mapsRouteUrl(zones);
  link.style.display = 'inline';
  render();
}

// ---- flight settings: one editable box for the focused polygon, toggled from the bar ----
// the list/map focus, or — while driving — whatever the drum is centred on
const selectedZone = () => zones.find((z) => z.id === focusedId) ||
  (document.body.classList.contains('driving') ? zones[driveCur] : undefined);
function refreshFlight() {
  if ($('flightctrls').style.display === 'none') return; // only bother while the panel is open
  const z = selectedZone(), box = $('flightset');
  $('flightname').textContent = z ? z.name : 'Select a polygon';
  box.disabled = !z;
  box.value = z ? (localStorage.getItem(flightKey(z)) || '') : '';
}
$('flightbtn').onclick = () => {
  const p = $('flightctrls');
  p.style.display = p.style.display === 'none' ? '' : 'none';
  refreshFlight();
};
$('flightset').oninput = () => {
  const z = selectedZone(); if (!z) return;
  const v = $('flightset').value;
  if (v) localStorage.setItem(flightKey(z), v); else localStorage.removeItem(flightKey(z));
};

// wipe all loaded zones (in-memory only; saved missions & Drive files are untouched)
$('clear').onclick = () => {
  if (!zones.length || !confirm('Clear all zones from the map?')) return;
  numberMarkers.forEach((m) => m.remove());
  zones = []; refs = []; numberMarkers = []; focusedId = null;
  drawZones();
  $('routelink').style.display = 'none';
  $('missions').selectedIndex = 0; // so re-picking the just-cleared mission fires change
  render();
};

$('mname').value = new Date().toLocaleDateString('en-CA'); // today's date, YYYY-MM-DD
readPins();

const MAPS_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#ea4335" d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z"/></svg>';
const WAZE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#33ccff" d="M2 21l21-9L2 3v7l15 2-15 2z"/></svg>';
const EARTH_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#34a853" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>';

// per-polygon "mission complete" marks, persisted in localStorage so they survive
// leaving/closing the app. Keyed by mission name + zone name — no backend, no Drive
// write per tick. ponytail: renaming the mission or a zone orphans its mark; fine.
const markKey = (z) => `mark:${$('mname').value}::${z.name}`;
// per-polygon freeform flight settings, same localStorage pattern as the done-marks.
// ponytail: keyed by mission+zone name, so renaming either orphans the notes; fine.
const flightKey = (z) => `flight:${$('mname').value}::${z.name}`;

// polygon surface area in km². ponytail: 2dp reads "0.00 km²" below ~0.005 km²;
// bump decimals only if sub-hectare scan zones become common.
const fmtArea = (m2) => `${(m2 / 1e6).toFixed(2)} km²`;

function render() {
  $('list').innerHTML = '';
  zones.forEach((z, i) => {
    const div = document.createElement('div');
    div.className = 'zone';
    const done = z.done = localStorage.getItem(markKey(z)) === '1';
    div.classList.toggle('done', done);
    const kml = 'data:application/vnd.google-earth.kml+xml;charset=utf-8,' +
      encodeURIComponent(zoneKml(z.name, z.feature.geometry.coordinates[0]));
    div.innerHTML =
      `<b><input type="checkbox" class="donebox" title="Mark mission complete"${done ? ' checked' : ''}><span class="num">${i + 1}</span> ${esc(z.name)}<span class="area" title="Surface area">${fmtArea(polygonArea(z.feature.geometry.coordinates[0]))}</span></b>` +
      `<a class="navico" title="Open in Google Maps" href="${mapsNavUrl(z.lat, z.lng)}" target="_blank" rel="noopener">${MAPS_ICON}</a>` +
      `<a class="navico" title="Open in Waze" href="${wazeNavUrl(z.lat, z.lng)}" target="_blank" rel="noopener">${WAZE_ICON}</a>` +
      `<a class="navico" title="Download polygon (KML)" href="${kml}" download="${esc(z.name)}.kml">${EARTH_ICON}</a>`;
    div.querySelector('.donebox').onchange = (e) => {
      z.done = e.target.checked;
      if (z.done) localStorage.setItem(markKey(z), '1'); else localStorage.removeItem(markKey(z));
      div.classList.toggle('done', z.done);
    };
    div.addEventListener('click', (e) => { // tap to zoom; tap the same one again to fit back
      if (e.target.closest('a') || e.target.type === 'checkbox') return; // ...except links & the mark
      if (focusedId === z.id) { focusedId = null; fitZones(); }          // second press → back to fit-all
      else { focusedId = z.id; flyToZone(z); }
      refreshFlight(); // keep the flight-settings panel pointed at the focused polygon
    });
    $('list').appendChild(div);
  });
  // phone: driving starts at sign-in, before any zones exist, so the drum rebuilds here.
  // Guarded on .driving so desktop never gets roiZone reassigned behind its back.
  if (document.body.classList.contains('driving')) resetDrum();
}

// ---- Google Drive (drive.file scope) ----
const b64 = (str) => btoa(unescape(encodeURIComponent(str)));
const blobToB64 = (blob) =>
  new Promise((res) => {
    const r = new FileReader();
    r.onload = () => res(r.result.split(',')[1]);
    r.readAsDataURL(blob);
  });

// All app files live in one Drive folder so it's tidy + gives you one shareable link.
// drive.file scope means this search only ever sees folders THIS app created, so it
// reuses the folder from a past session and can't collide with a same-named folder of
// yours. Cached per session; created on first need.
const FOLDER_NAME = 'Drone Mission Planner';
let folderId;
async function getFolderId() {
  if (folderId) return folderId;
  const q = `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const r = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)`);
  if (!r.ok) throw new Error('Drive lookup failed'); // else a hiccup would create a second folder
  const { files = [] } = await r.json();
  if (files[0]) return (folderId = files[0].id);
  const c = await driveFetch('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
  });
  if (!c.ok) throw new Error('Drive folder create failed');
  return (folderId = (await c.json()).id);
}

// Same-name file already saved by this app? Update it in place instead of creating
// a duplicate — one file per name keeps the Drive folder's storage monitorable.
// Scoped to the app's folder: without `in parents` this matched ANY file this app
// ever created, so uploading a common filename silently overwrote an unrelated one.
async function findByName(name) {
  const q = `name='${name.replace(/'/g, "\\'")}' and '${await getFolderId()}' in parents and trashed=false`;
  const r = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)`);
  if (!r.ok) throw new Error('Drive lookup failed'); // else a hiccup would create a duplicate file
  return (await r.json()).files?.[0]?.id;
}
async function driveUpload(name, mimeType, base64) {
  const id = await findByName(name);
  const boundary = 'b' + Date.now();
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    // parents may only be set at creation; updates keep the file where it is
    JSON.stringify(id ? { name, mimeType } : { name, mimeType, parents: [await getFolderId()] }) +
    `\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\nContent-Transfer-Encoding: base64\r\n\r\n` +
    base64 + `\r\n--${boundary}--`;
  const r = await driveFetch(
    `https://www.googleapis.com/upload/drive/v3/files${id ? '/' + id : ''}?uploadType=multipart`,
    { method: id ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
  if (!r.ok) throw new Error('save failed, try again');
  return r.json();
}
const driveUploadBlob = async (file) =>
  driveUpload(file.name, file.type || 'application/octet-stream', await blobToB64(file));

// save: mission = ordered zones as a feature collection + names
$('save').onclick = async () => {
  if (!zones.length) return alert('Nothing to save.');
  const name = ($('mname').value.trim() || 'mission') + '.mission.json';
  // flight settings ride along inside the mission so they sync via Drive to every device,
  // instead of living only in the localStorage of the browser that entered them.
  const doc = { name, zones: zones.map((z, i) => ({ order: i + 1, name: z.name, feature: z.feature, flight: localStorage.getItem(flightKey(z)) || '' })), refs, pins };
  // inline button feedback instead of a blocking alert — no "Drive"/filename chatter
  const btn = $('save'), label = btn.textContent;
  btn.disabled = true; btn.textContent = 'Saving…';
  // LAST_KEY must be set here too, not just in loadMission: save a freshly uploaded KML
  // and there is no "last mission" on record, so a refresh restores nothing.
  try {
    const file = await driveUpload(name, 'application/json', b64(JSON.stringify(doc)));
    if (file?.id) localStorage.setItem(LAST_KEY, file.id);
    btn.textContent = 'Saved ✓';
  }
  catch { btn.textContent = 'Save failed'; } // never fail silently
  setTimeout(() => { btn.textContent = label; btn.disabled = false; }, 1500);
  refreshMissions(); // the new mission shows up in the list
};

// saved-missions dropdown: filled at sign-in and after save/delete, last-modified
// first. First option is a "Load mission…" placeholder, so nothing loads until
// picked; the selected option then shows which mission is on the map.
// ponytail: the .mission.json suffix is the on-disk marker that identifies our
// files among all drive.file files — keep it on disk, just hide it in the list.
async function refreshMissions() {
  const r = await driveFetch(
    // q=trashed=false: Drive v3 lists trashed files by default, so a just-deleted
    // mission would reappear here without this filter.
    'https://www.googleapis.com/drive/v3/files?pageSize=100&orderBy=modifiedTime desc&q=trashed%3Dfalse&fields=files(id,name)');
  if (!r.ok) return alert("Couldn't load your saved missions — try again.");
  const { files = [] } = await r.json();
  // sort by mission date (name is YYYY-MM-DD), newest first — not by modifiedTime,
  // so re-saving an old mission doesn't float it to the top. ponytail: non-date names
  // fall back to plain lexical order, which is fine.
  const missions = files.filter((f) => f.name.endsWith('.mission.json'))
    .sort((a, b) => b.name.localeCompare(a.name));
  const sel = $('missions');
  sel.style.display = $('delmission').style.display = $('autoload').style.display =
    missions.length ? 'inline' : 'none';
  $('loadslot').style.opacity = missions.length ? '' : '.35'; // phone: don't show a dead icon
  sel.innerHTML = '<option value="" disabled selected>Load mission…</option>' +
    missions.map((f) => `<option value="${f.id}">${f.name.replace(/\.mission\.json$/, '')}</option>`).join('');
  autoLoadLast(sel);
}

// reopen whatever was last on the map. Once per session and only onto an empty map,
// so the refresh after a save/delete never clobbers work in progress.
const LAST_KEY = 'dmp_last_mission';
let autoLoaded = false;
async function autoLoadLast(sel) {
  if (autoLoaded || zones.length) return;
  const id = localStorage.getItem(LAST_KEY);
  // prefer the last mission on the map; if that key is gone (cleared storage, new
  // device, deleted mission) fall back to the newest saved one — the list is already
  // ordered by date desc, so the first real option is the most recent.
  const opt = (id && [...sel.options].find((o) => o.value === id))
    || [...sel.options].find((o) => o.value);
  if (!opt) return; // no saved missions at all
  sel.value = opt.value;
  await loadMission(opt.value, opt.textContent);
  // Only stop retrying once it actually worked. Marking this up front meant a first
  // attempt that failed (expired token on a refresh, dropped connection) permanently
  // disabled the restore — the next successful refreshMissions() would skip it.
  autoLoaded = zones.length > 0;
}
$('missions').onchange = () => {
  const sel = $('missions');
  if (sel.value) loadMission(sel.value, sel.selectedOptions[0].textContent);
};

// delete a mission — trash, not permanent: recoverable from Drive trash. One path for
// both the desktop 🗑 and the phone dialog's per-row delete.
async function deleteMission(id, name) {
  if (!confirm(`Delete "${name}"?`)) return;
  const r = await driveFetch(`https://www.googleapis.com/drive/v3/files/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: true }),
  });
  if (!r.ok) return alert("Couldn't delete that mission — try again.");
  if (localStorage.getItem(LAST_KEY) === id) localStorage.removeItem(LAST_KEY);
  await refreshMissions(); // back to the placeholder — nothing auto-loads
  if ($('loaddlg').open) fillMissionList(); // keep the open dialog in step
}
$('delmission').onclick = () => {
  const sel = $('missions');
  // the "Load mission…" placeholder is selected — there's nothing to delete yet
  if (!sel.value) return alert('Pick the mission to delete from the list first.');
  deleteMission(sel.value, sel.options[sel.selectedIndex]?.text);
};

// ---- phone save/load dialogs. Both read from the #missions select the desktop menu
// already maintains, so there's no second source of truth for what's saved. ----
function openSaveDialog() {
  if ($('save').disabled) return; // nothing loaded yet — same no-op as the desktop button
  $('dlgname').value = $('mname').value;
  $('savedlg').returnValue = ''; // stale 'save' from a previous open would re-fire the close handler
  $('savedlg').showModal();
  $('dlgname').select();
}
$('savedlg').addEventListener('close', () => {
  if ($('savedlg').returnValue !== 'save') return;
  const n = $('dlgname').value.trim();
  if (n) $('mname').value = n;
  $('save').click();
});
function fillMissionList() {
  const opts = [...$('missions').options].filter((o) => o.value);
  const list = $('loadlist');
  list.innerHTML = '';
  if (!opts.length) { list.innerHTML = '<p class="empty">No saved missions yet.</p>'; return; }
  for (const o of opts) {
    const row = document.createElement('div');
    row.className = 'mission-row';
    row.innerHTML = '<button class="pick"></button>' +
      '<button class="del" title="Delete mission" aria-label="Delete mission">🗑</button>';
    row.querySelector('.pick').textContent = o.textContent;
    row.querySelector('.pick').onclick = () => {
      $('loaddlg').close();
      $('missions').value = o.value; // keep the desktop select in step
      loadMission(o.value, o.textContent);
    };
    row.querySelector('.del').onclick = () => deleteMission(o.value, o.textContent);
    list.appendChild(row);
  }
}
function openLoadDialog() { fillMissionList(); $('loaddlg').showModal(); }
$('loadclose').onclick = () => $('loaddlg').close();

// Auto load: read the day's raw KML/KMZ drop straight from the Drive folder the
// planning skill fills ("Agent Misson Planer Kml"/<YYYY-MM-DD>) — fully in-app, no
// converter or uploader in between. A "<kml name>.txt" beside a kml is that file's
// flight settings. Desktop: the dropdown; phone: the dialog's Today / Tomorrow.
const SOURCE_FOLDER = 'Agent Misson Planer Kml';
async function autoLoadDay(offset) {
  autoLoaded = true; // an explicit pick — suppress the last-mission restore racing it
  const d = new Date();
  d.setDate(d.getDate() + offset); // setDate, not +24h: DST-safe
  const day = d.toLocaleDateString('en-CA'); // local YYYY-MM-DD
  const list = async (q) => {
    const r = await driveFetch('https://www.googleapis.com/drive/v3/files?pageSize=100'
      + `&q=${encodeURIComponent(q)}&fields=files(id,name,createdTime)`);
    if (!r.ok) throw new Error('Drive listing failed — try signing in again.');
    return (await r.json()).files || [];
  };
  const media = (id) => driveFetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`);
  try {
    const src = await list(`name='${SOURCE_FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    if (!src.length) return alert(`Drive folder "${SOURCE_FOLDER}" not found.`);
    // the skill can leave several folders named <day> (re-runs) — newest wins
    const dayFolders = await list(`name='${day}' and '${src[0].id}' in parents and `
      + "mimeType='application/vnd.google-apps.folder' and trashed=false");
    if (!dayFolders.length) return alert(`No "${day}" folder in Drive yet.`);
    const newest = dayFolders.sort((a, b) => b.createdTime.localeCompare(a.createdTime))[0];
    const files = await list(`'${newest.id}' in parents and trashed=false`);
    const kmls = files.filter((f) => /\.km[lz]$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name));
    if (!kmls.length) return alert(`The "${day}" folder has no KML files.`);
    // start clean, like loading a saved mission
    numberMarkers.forEach((m) => m.remove());
    zones = []; refs = []; numberMarkers = [];
    $('mname').value = day; // flight keys + the Save default follow the day
    // the saved mission may hold the only copy of the points — take it before the auto-save below replaces it
    const saved = await findByName(`${day}.mission.json`);
    const old = saved && await media(saved);
    if (old && !old.ok) throw new Error('could not read the saved points');
    restorePins(old && (await old.json()).pins);
    for (const f of kmls) {
      const r = await media(f.id);
      if (!r.ok) throw new Error(`${f.name}: download failed`);
      const stem = f.name.replace(/\.km[lz]$/i, '');
      const label = stem.replace(/[‎‏⁦-⁩]/g, '').trim();
      const before = new Set(zones.map((z) => z.name));
      addZonesFromGeoJSON(await fileToGeoJSON(new File([await r.blob()], f.name)), label);
      const sidecar = files.find((x) => x.name === `${stem}.txt`);
      if (!sidecar) continue;
      const t = await media(sidecar.id);
      const text = t.ok ? (await t.text()).trim() : '';
      if (text) for (const z of zones) if (!before.has(z.name)) localStorage.setItem(flightKey(z), text);
    }
    if ($('loaddlg').open) $('loaddlg').close();
    refreshFlight();
    if (zones.length) $('save').onclick(); // auto-save the day's mission to Drive
  } catch (err) {
    alert(`Auto load failed: ${err.message}`); // never a silent no-op
  }
}
$('autoload').onchange = () => { autoLoadDay(+$('autoload').value); $('autoload').value = ''; };
$('autoloadtoday').onclick = () => autoLoadDay(0);
$('autoloadtmrw').onclick = () => autoLoadDay(1);

// Drive sync: the day's archive folder is the source of truth for its zones — the
// nightly task and the polygon cutter (cut / merge / vertex edits) both write there.
// When anything in it is newer than the saved mission, rebuild the mission from the
// folder, same as pressing 📅. Runs after a dated mission loads and whenever the app
// comes back to the foreground, so a cut made elsewhere shows up without a tap.
let syncing = false;
async function syncFromArchive() {
  const day = $('mname').value.trim();
  const id = localStorage.getItem(LAST_KEY);
  if (syncing || !accessToken || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !id) return;
  syncing = true;
  try {
    const q = async (query, fields) => {
      const r = await driveFetch('https://www.googleapis.com/drive/v3/files?pageSize=200'
        + `&q=${encodeURIComponent(query)}&fields=${encodeURIComponent(fields)}`);
      return r.ok ? (await r.json()).files || [] : null;
    };
    const meta = await driveFetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=name,modifiedTime`);
    if (!meta.ok) return;
    const m = await meta.json();
    if (m.name !== `${day}.mission.json`) return; // only the day's own mission follows the folder
    const src = await q(`name='${SOURCE_FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`, 'files(id)');
    if (!src?.length) return;
    const dayFolders = await q(`name='${day}' and '${src[0].id}' in parents and `
      + "mimeType='application/vnd.google-apps.folder' and trashed=false", 'files(id,createdTime)');
    if (!dayFolders?.length) return; // pruned after 7 days — keep the saved mission as is
    const folder = dayFolders.sort((a, b) => b.createdTime.localeCompare(a.createdTime))[0];
    const files = await q(`'${folder.id}' in parents and trashed=false`, 'files(name,modifiedTime,createdTime)');
    const newest = (files || []).filter((f) => /\.(km[lz]|txt)$/i.test(f.name))
      .reduce((t, f) => [t, f.createdTime, f.modifiedTime].sort().pop(), '');
    if (!newest || newest <= m.modifiedTime) return;
    const offset = Math.round((new Date(`${day}T12:00`) - new Date(`${new Date().toLocaleDateString('en-CA')}T12:00`)) / 864e5);
    await autoLoadDay(offset); // rebuilds + auto-saves, so the mission is newer again
    note(`${day} updated from Drive`);
  } catch { /* best effort — the saved mission stays on the map */ }
  finally { syncing = false; }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncFromArchive(); });
function note(text, ms = 3500) {
  let el = document.getElementById('syncnote');
  if (!el) {
    el = document.createElement('div'); el.id = 'syncnote';
    el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(16px + env(safe-area-inset-bottom,0px));'
      + 'background:rgba(20,24,28,.92);color:#fff;padding:8px 14px;border-radius:8px;font:14px system-ui;z-index:9999;pointer-events:none';
    document.body.appendChild(el);
  }
  el.textContent = text; el.style.display = 'block';
  clearTimeout(note.t); note.t = setTimeout(() => (el.style.display = 'none'), ms);
}

async function loadMission(id, name) {
  const r = await driveFetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`);
  if (!r.ok) return alert("Couldn't load that mission — try again."); // never a silent no-op
  const doc = await r.json();
  localStorage.setItem(LAST_KEY, id); // reopen this one on the next visit
  if (name) $('mname').value = name; // so Save overwrites the loaded mission by default
  restorePins(doc.pins);
  numberMarkers.forEach((m) => m.remove());
  zones = []; refs = []; numberMarkers = [];
  addZonesFromGeoJSON({ features: [...doc.zones.map((z) => z.feature), ...(doc.refs || [])] }); // plans the route itself
  // restore per-zone flight settings baked into the mission (paired by zone name, so the
  // nearest-neighbor re-order on load can't mismatch them) into localStorage, where the
  // flight-settings box reads them — this is what makes them show on a fresh device.
  const flights = Object.fromEntries((doc.zones || []).filter((z) => z.flight).map((z) => [z.name, z.flight]));
  for (const z of zones) if (flights[z.name]) localStorage.setItem(`flight:${$('mname').value}::${z.name}`, flights[z.name]);
  refreshFlight();
  syncFromArchive(); // the day's Drive folder may have changed since this was saved
}

// ---- driving mode (mobile): frameless overlay, iOS-style drum picker ----
// Picking a zone in the drum sets it as the ROI target; driveFrame() then frames that
// polygon. The live position is never part of the camera bounds — see driveFrame.
let driveCur = 0, driveSettle;
// Two gestures, opposite jobs. Pressing a polygon/pin ON THE MAP (drumTo) rolls the drum
// to it AND zooms to the polygon. Spinning the drum only BROWSES: it selects + hops the
// pin, freezes the camera (drumFrozen) and never zooms — see driveScroll.
let drumFrozen = false, progScroll = false;
function drumTo(i) { // map press: select the zone, roll the drum to it, and zoom to the polygon
  if (!(document.body.classList.contains('driving') && zones[i])) return;
  const p = $('drivepicker'), top = i * 44;
  setDriveCur(i);
  if (Math.round(p.scrollTop) !== top) { progScroll = true; p.scrollTo({ top, behavior: 'smooth' }); } // roll the drum, our scroll not a finger
  driveFrame(true); // zoom to the polygon (clears drumFrozen)
}
// restart the hop animation on zone i's map pin (drum-browse feedback; no-op if the pin isn't drawn)
function hopPin(i) {
  const dot = numberMarkers[i]?.getElement().querySelector('.num-icon');
  if (!dot) return;
  dot.classList.remove('hop'); void dot.offsetWidth; dot.classList.add('hop');
}
// rebuild the drum and centre it on zone `i` — the single path for "zones changed"
function resetDrum(i = 0) {
  buildDrum();
  if (!zones.length) return;
  setDriveCur(i);
  $('drivepicker').scrollTop = i * 44; // 44px per row → centre the current zone
  requestAnimationFrame(drumStyle);
  // Frame it too. On the auto-load path the zones arrive AFTER setDriving() has already
  // run, so without this the camera is never pointed at them and the restored mission
  // looks like it failed to load.
  driveFrame(true);
}
function buildDrum() {
  const p = $('drivepicker');
  p.innerHTML = '<div class="spacer"></div>' + zones.map((z, i) =>
    `<div class="opt" data-i="${i}"><span class="on">${esc(z.name)}</span><span class="oi">${i + 1}</span></div>`).join('') +
    '<div class="spacer"></div>';
  p.onscroll = driveScroll;
  // double-tap a row → jump to that polygon. Manual detection, not ondblclick: on a
  // touch scroll-snap container dblclick doesn't fire — the taps go to the scroller.
  let lastTap = 0, lastI = -1;
  p.onclick = (e) => {
    const o = e.target.closest('.opt'); if (!o) return;
    const i = +o.dataset.i, now = Date.now();
    if (i === lastI && now - lastTap < 400) { lastTap = 0; drumTo(i); }
    else { lastTap = now; lastI = i; }
  };
}
// drum look: fade + tilt each row by its distance from centre; return the centred index
function drumStyle() {
  const p = $('drivepicker'), opts = [...p.querySelectorAll('.opt')];
  const mid = p.getBoundingClientRect().top + p.clientHeight / 2;
  let best = 0, bd = Infinity;
  for (const o of opts) {
    const b = o.getBoundingClientRect(), d = (b.top + b.height / 2) - mid, ad = Math.abs(d);
    o.style.opacity = Math.max(0.25, 1 - ad / 110);
    o.style.transform = `perspective(300px) rotateX(${Math.max(-58, Math.min(58, d / 1.9))}deg) scale(${Math.max(0.8, 1 - ad / 460)})`;
    if (ad < bd) { bd = ad; best = +o.dataset.i; }
  }
  return best;
}
function setDriveCur(i) {
  driveCur = i;
  $('drivepicker').querySelectorAll('.opt').forEach((o) => o.classList.toggle('cur', +o.dataset.i === i));
  const z = zones[i]; if (!z) return;
  roiZone = z; // so a POI toggle frames the right zone
  $('drivemaps').href = mapsNavUrl(z.lat, z.lng);
  $('drivewaze').href = wazeNavUrl(z.lat, z.lng);
  refreshFlight(); // an open flight panel follows the drum
}
function driveScroll() {
  const i = drumStyle();
  if (i !== driveCur) setDriveCur(i);
  clearTimeout(driveSettle);
  driveSettle = setTimeout(() => {
    if (progScroll) { progScroll = false; return; } // our own roll from a map press → zoom already fired
    if (zones[driveCur]) { drumFrozen = true; hopPin(driveCur); } // finger spin → browse: hop the pin, no zoom
  }, 120); // hop once it settles
}
// driving-mode framing.
//   POI on  → frame your live position AND the selected polygon together.
//   POI off → zoom to the polygon alone, no live position in the bounds.
// Both go through framePad, so the frame sits above the drum rather than behind it.
// `force` marks an explicit action (pick a zone, toggle POI, load a mission). On a
// passive GPS tick the frame is only re-fitted while you're still more than 1.5 km out;
// inside that it stops tightening, so the view doesn't creep as you close in.
function driveFrame(force) {
  if (!document.body.classList.contains('driving')) return;
  if (force) drumFrozen = false; // any explicit frame (finger-scroll, POI toggle, load) thaws the tap-freeze
  const z = roiZone; if (!z) return;
  if (!$('roi').checked) { // POI off → the polygon only
    map.getSource('roibox')?.setData(EMPTY_FC); hideDist();
    if (force) framePolygon(z, 500);
    return;
  }
  drawRoiLine(); // no-ops into a clear when there's no fix yet
  if (!userLoc) { if (force) framePolygon(z, 500); return; } // no fix → polygon alone
  const a = roiTarget();
  const km = haversine({ lat: a[1], lng: a[0] }, { lat: userLoc[1], lng: userLoc[0] });
  if (!force && km <= 1.5) return;
  const b = new maplibregl.LngLatBounds();
  b.extend(userLoc); b.extend(a);
  for (const c of z.feature.geometry.coordinates[0]) b.extend(c);
  map.fitBounds(b, { padding: framePad(80), maxZoom: 16, pitch: 0, bearing: 0, duration: 500, essential: true });
}
let driveAnim;
function setDriving(on) {
  document.body.classList.toggle('driving', on);
  // resize + frame only once the map-height transition really ends (transitionend,
  // with a timer fallback) so the camera math uses the final canvas. Exit → re-frame
  // the last driving zone in the smaller map area above the menu.
  const mapEl = document.getElementById('map');
  const done = () => {
    clearTimeout(driveAnim); mapEl.removeEventListener('transitionend', done);
    map.resize();
    if (on) { if (zones[driveCur]) driveFrame(true); }
    else if (zones[driveCur]) flyToZone(zones[driveCur]);
  };
  clearTimeout(driveAnim);
  mapEl.addEventListener('transitionend', done);
  driveAnim = setTimeout(done, 900); // fallback if the transition never fires
  if (!on) return;
  if (!$('roi').checked) $('roi').checked = true; // driving defaults to POI on (zone + live location)
  applyPoi();
  resetDrum(Math.max(0, zones.indexOf(roiZone)));
}
