"""One-off: build a compact Noida main-road graph from an OpenStreetMap extract.

Usage (inside Docker, see tools/build_roads.sh):
    osmium extract -b 77.29,28.47,77.46,28.64 central-zone-latest.osm.pbf -o noida.osm.pbf
    osmium tags-filter noida.osm.pbf w/highway=motorway,motorway_link,trunk,trunk_link,primary,primary_link,\
secondary,secondary_link,tertiary,tertiary_link -o noida_roads.osm
    python tools/build_roads.py noida_roads.osm data/noida_roads.json

Data (c) OpenStreetMap contributors, ODbL.
"""
import json
import sys

import osmnx as ox

SPEED_KMH = {"motorway": 70, "trunk": 55, "primary": 45, "secondary": 38, "tertiary": 32}
KEEP = set(SPEED_KMH) | {k + "_link" for k in SPEED_KMH}


def first(v):
    return v[0] if isinstance(v, list) else v


def speed_for(hw) -> float:
    return SPEED_KMH.get(str(first(hw)).replace("_link", ""), 30)


def main(osm_path: str, out_path: str) -> None:
    g = ox.graph_from_xml(osm_path, simplify=True, retain_all=False)
    drop = [(u, v, k) for u, v, k, d in g.edges(keys=True, data=True) if str(first(d.get("highway"))) not in KEEP]
    g.remove_edges_from(drop)
    g = ox.truncate.largest_component(g, strongly=True)
    ids = {n: i for i, n in enumerate(g.nodes)}
    nodes = [[round(d["y"], 6), round(d["x"], 6)] for _, d in g.nodes(data=True)]
    edges = []
    for u, v, d in g.edges(data=True):
        geom = d.get("geometry")
        pts = [[round(y, 6), round(x, 6)] for x, y in geom.coords][1:-1] if geom is not None else []
        name = first(d.get("name")) if d.get("name") else ""
        edges.append([ids[u], ids[v], round(float(d.get("length", 0.0)), 1), speed_for(d.get("highway")), pts,
                      str(name)])
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump({"attribution": "(c) OpenStreetMap contributors, ODbL", "nodes": nodes, "edges": edges}, f,
                  separators=(",", ":"))
    print(f"nodes={len(nodes)} edges={len(edges)} -> {out_path}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
