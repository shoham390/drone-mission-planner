# /// script
# requires-python = ">=3.10"
# dependencies = ["shapely"]
# ///
"""
Stretch mission polygons out to collected control points ("ears"), all in one go.

    uv run scripts/ears.py points.txt out_dir a.kmz [b.kmz ...] [--cover 15]

points.txt is the app's List → Export text, one "lat, lng - name" per line. Every point
belongs to its nearest polygon; a strip runs from that polygon to --cover metres past the
point, with --cover metres on each side. Writes one "<polygon> + GCP.kmz" per polygon.
"""
import argparse
import math
import pathlib
import re
import sys
import zipfile
from xml.sax.saxutils import escape

from shapely import affinity
from shapely.geometry import LineString, Point, Polygon
from shapely.ops import nearest_points, unary_union

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import kml2mission  # noqa: E402

LINE = re.compile(r"(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)(?:\s*-\s*(.*))?")


def read_points(text):
    """[(name, lng, lat)]; a non-empty line that isn't a point is an error, never skipped."""
    out = []
    for raw in filter(None, (ln.strip() for ln in text.splitlines())):
        m = LINE.search(raw)
        if not m:
            raise ValueError(f"not a point: {raw!r}")
        out.append(((m[3] or f"P{len(out) + 1}").strip(), float(m[2]), float(m[1])))
    return out


def add_ears(polys, points, cover):
    """polys {name: ring[(lng,lat)]} → ({name: ring}, report lines). Works in local metres."""
    lng0, lat0 = next(iter(polys.values()))[0]
    ky = math.pi / 180 * 6371000
    kx = ky * math.cos(math.radians(lat0))
    flat = {n: Polygon([((x - lng0) * kx, (y - lat0) * ky) for x, y in r]) for n, r in polys.items()}
    parts, report = {n: [p] for n, p in flat.items()}, []
    for name, lng, lat in points:
        p = Point((lng - lng0) * kx, (lat - lat0) * ky)
        zone = min(flat, key=lambda n: flat[n].distance(p))
        poly = flat[zone]
        gap = poly.distance(p)
        if poly.contains(p) and poly.exterior.distance(p) >= cover:
            report.append(f"{name}: already covered by {zone}")
            continue
        q = nearest_points(poly.exterior, p)[0]
        ang = math.atan2(p.y - q.y, p.x - q.x) if q.distance(p) > 0.01 else 0.0
        # a strip along +x ending at the point, turned into place; 5 m overlap guarantees a join
        strip = LineString([(-max(gap + 5 - cover, 0.01), 0), (0, 0)]).buffer(cover, cap_style="square")
        strip = affinity.translate(affinity.rotate(strip, ang, origin=(0, 0), use_radians=True), p.x, p.y)
        parts[zone].append(strip)
        report.append(f"{name}: {zone}, {gap:.0f} m outside" if gap else f"{name}: {zone}, inside near the edge")
    out = {}
    for n, ps in parts.items():
        u = unary_union(ps)
        if u.geom_type != "Polygon":
            raise ValueError(f"{n}: ears did not join into one polygon")
        out[n] = [(x / kx + lng0, y / ky + lat0) for x, y in u.exterior.coords]
    return out, report


def write_kmz(path, name, ring):
    coords = " ".join(f"{x:.8f},{y:.8f},0" for x, y in ring)
    kml = ('<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document>'
           f"<name>{escape(name)}</name><Placemark><name>{escape(name)}</name><Polygon><outerBoundaryIs><LinearRing>"
           f"<coordinates>{coords}</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark></Document></kml>")
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("doc.kml", kml)


def selftest():
    pts = read_points("31.8789971, 34.7238521 - GCP 1\n\n31.5, 34.7 - ליד השער\n")
    assert pts == [("GCP 1", 34.7238521, 31.8789971), ("ליד השער", 34.7, 31.5)], pts
    try:
        read_points("hello")
        raise AssertionError("garbage must be rejected")
    except ValueError:
        pass
    ky = math.pi / 180 * 6371000
    kx = ky * math.cos(math.radians(31.86))
    at = lambda x, y: (34.72 + x / kx, 31.86 + y / ky)  # noqa: E731
    sq = {"A": [at(0, 0), at(40, 0), at(40, 400), at(0, 400), at(0, 0)]}
    metres = lambda r: Polygon([((x - 34.72) * kx, (y - 31.86) * ky) for x, y in r])  # noqa: E731
    for x, y, east in ((70, 100, 85), (39, 200, 54), (300, 300, 315), (41, 50, 56)):
        ring, _ = add_ears(sq, [("g", *at(x, y))], 15)
        m = metres(ring["A"])
        assert abs(m.bounds[2] - east) < 0.1, (x, m.bounds)
        assert m.exterior.distance(Point(x, y)) > 14.9 and m.contains(Point(x, y))
    same, rep = add_ears(sq, [("g", *at(20, 100))], 15)
    assert abs(metres(same["A"]).area - 16000) < 1 and "already" in rep[0]
    print("selftest ok")


if __name__ == "__main__":
    if sys.argv[1:] == ["--selftest"]:
        selftest()
        sys.exit()
    ap = argparse.ArgumentParser()
    ap.add_argument("points", type=pathlib.Path)
    ap.add_argument("out", type=pathlib.Path)
    ap.add_argument("files", nargs="+", type=pathlib.Path)
    ap.add_argument("--cover", type=float, default=15)
    a = ap.parse_args()
    polys = {}
    for f in a.files:
        for props, rings in kml2mission.parse_placemarks(kml2mission.kml_text(f.read_bytes())):
            for ring in rings:
                base = kml2mission.feature_name(props, f.stem)
                polys[base if base not in polys else f"{base} ({f.stem})"] = [tuple(c[:2]) for c in ring]
    rings, report = add_ears(polys, read_points(a.points.read_text()), a.cover)
    print("\n".join(report))
    a.out.mkdir(parents=True, exist_ok=True)
    for n, ring in rings.items():
        path = a.out / f"{n} + GCP.kmz"
        if path.exists():
            sys.exit(f"{path} already exists — not overwriting")
        write_kmz(path, n, ring)
        print(f"wrote {path} ({len(ring)} points)")
