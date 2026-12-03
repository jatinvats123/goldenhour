"""Place traffic signals at the major junctions of the Noida road graph.

Usage: python tools/build_signals.py data/noida_roads.json services/traffic-node/traffic-signals/signals.json

A junction gets a signal when at least three road segments meet there and two of them are main roads
(primary, trunk or secondary, i.e. speed >= 38 km/h in our graph). Junctions closer than 150 m to an
already chosen one are merged, the way one signal controller runs a whole intersection.
These are simulated signal positions derived from OpenStreetMap roads, not an official signal register.
"""
import json
import math
import sys
from collections import defaultdict

MAIN_ROAD_KMH = 38
MERGE_M = 150


def dist_m(a, b):
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * 6371000 * math.asin(math.sqrt(h))


def main(src, dst):
    g = json.load(open(src, encoding="utf-8"))
    nodes, edges = g["nodes"], g["edges"]
    degree = defaultdict(set)      # node -> neighbour nodes (any road)
    main_deg = defaultdict(set)    # node -> neighbour nodes over main roads
    names = defaultdict(set)
    for u, v, _length, speed, _pts, name in edges:
        for a, b in ((u, v), (v, u)):
            degree[a].add(b)
            if speed >= MAIN_ROAD_KMH:
                main_deg[a].add(b)
            if name:
                names[a].add(name.split(";")[0].strip())
    candidates = [n for n in degree if len(degree[n]) >= 3 and len(main_deg[n]) >= 2]
    # busiest junctions first, so merging keeps the most important node of each cluster
    candidates.sort(key=lambda n: (-len(main_deg[n]), -len(degree[n])))
    chosen = []
    for n in candidates:
        p = nodes[n]
        if all(dist_m(p, nodes[c]) > MERGE_M for c in chosen):
            chosen.append(n)
    signals = []
    for i, n in enumerate(sorted(chosen, key=lambda n: (-nodes[n][0], nodes[n][1])), start=1):
        road_names = sorted(names[n])[:2]
        label = " × ".join(road_names) if road_names else "Junction"
        signals.append({"id": f"SIG-{i:03d}", "name": label, "node": n,
                        "lat": round(nodes[n][0], 6), "lon": round(nodes[n][1], 6)})
    out = {"attribution": "Junctions derived from OpenStreetMap roads (c) OpenStreetMap contributors, ODbL. "
                          "Simulated signal positions.", "signals": signals}
    with open(dst, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    print(f"{len(signals)} signals from {len(candidates)} candidate junctions -> {dst}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
