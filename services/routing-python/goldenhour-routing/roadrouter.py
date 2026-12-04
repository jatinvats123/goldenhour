"""GoldenHour road routing (Python): Noida's road network from OpenStreetMap, and shortest driving times on it.

This code used to live inside the command engine. It is now a module of its own, and where it runs is a
deployment setting, not a code change. The command engine calls it through its generated pip Graft:
  * ROUTING_HOST=inmemory      -> loaded inside the engine's own Python process (one program, a monolith)
  * ROUTING_HOST=ws://...      -> hosted by its own Graftcode Gateway in its own container (a microservice)
The engine's calls are identical in both cases. The gateway also publishes these methods as MCP tools.
"""
from __future__ import annotations

import heapq
import json
import math
import os
import platform
import socket
import threading

_ROADS: list = []
_LOAD_LOCK = threading.Lock()


class _Roads:
    """The road graph: junctions (nodes) and one-way road segments (edges) with their free-flow speeds."""

    def __init__(self, path: str):
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        self.nodes = data["nodes"]
        self.edges = data["edges"]
        n = len(self.nodes)
        self.fwd = [[] for _ in range(n)]
        self.rev = [[] for _ in range(n)]
        for i, (u, v, length, speed, _pts, _name) in enumerate(self.edges):
            secs = length / (speed / 3.6)
            self.fwd[u].append((v, secs, i))
            self.rev[v].append((u, secs, i))

    def nearest(self, lat: float, lon: float) -> int:
        best, best_d = 0, 1e18
        k = math.cos(math.radians(lat))
        for i, (y, x) in enumerate(self.nodes):
            d = (y - lat) ** 2 + ((x - lon) * k) ** 2
            if d < best_d:
                best, best_d = i, d
        return best

    def dijkstra(self, src: int, reverse: bool = False, target: int = -1):
        """Shortest driving seconds from src to every junction (to src, with reverse=True). Stops early
        once target is settled."""
        adj = self.rev if reverse else self.fwd
        dist = {src: 0.0}
        prev: dict = {}
        heap = [(0.0, src)]
        while heap:
            d, u = heapq.heappop(heap)
            if d > dist.get(u, 1e18):
                continue
            if u == target:
                break
            for v, w, ei in adj[u]:
                nd = d + w
                if nd < dist.get(v, 1e18):
                    dist[v] = nd
                    prev[v] = (u, ei)
                    heapq.heappush(heap, (nd, v))
        return dist, prev

    def path_coords(self, prev: dict, src: int, dst: int) -> list:
        """Coordinates along the roads from src to dst, from a forward search grown from src."""
        chain = []
        cur = dst
        while cur != src and cur in prev:
            u, ei = prev[cur]
            chain.append(ei)
            cur = u
        if cur != src:
            return []
        chain.reverse()
        coords: list = []
        for ei in chain:
            u, v, _l, _s, pts, _n = self.edges[ei]
            seg = [self.nodes[u]] + pts + [self.nodes[v]]
            if coords and coords[-1] == seg[0]:
                seg = seg[1:]
            coords.extend(seg)
        return coords


def _roads() -> _Roads:
    if not _ROADS:
        with _LOAD_LOCK:  # loaded once, even if two calls arrive together
            if not _ROADS:
                _ROADS.append(_Roads(os.environ.get("ROADS_PATH", "/usr/app/data/noida_roads.json")))
    return _ROADS[0]


def _rounded(coords: list) -> list:
    return [[round(a, 5), round(b, 5)] for a, b in coords]


class RoadRouter:
    """Driving times and routes on Noida's real roads (OpenStreetMap). Times are free-flow: no traffic."""

    @staticmethod
    def warm_up() -> str:
        """Loads the road network into memory (done once, at start-up). Returns its size."""
        r = _roads()
        return f"{len(r.nodes)} junctions, {len(r.edges)} road segments"

    @staticmethod
    def snap(lat: float, lon: float) -> str:
        """The road junction nearest to a point in Noida, as JSON [lat, lon]."""
        r = _roads()
        return json.dumps(r.nodes[r.nearest(float(lat), float(lon))])

    @staticmethod
    def drive_times(lat: float, lon: float, places_json: str, to_point: bool) -> str:
        """Free-flow driving seconds between one point and many places, on real roads. places_json is a JSON
        array of {"id", "lat", "lon"}. to_point true: from each place to the point (ambulances driving to a
        scene); false: from the point to each place (a scene to hospitals). Returns JSON
        {"id": seconds, ...}, with null for a place the roads cannot reach."""
        r = _roads()
        dist, _ = r.dijkstra(r.nearest(float(lat), float(lon)), reverse=bool(to_point))
        return json.dumps({str(p["id"]): dist.get(r.nearest(float(p["lat"]), float(p["lon"])))
                           for p in json.loads(places_json or "[]")})

    @staticmethod
    def route(from_lat: float, from_lon: float, to_lat: float, to_lon: float) -> str:
        """The fastest route on real roads between two points: JSON {"seconds", "route": [[lat, lon], ...]}.
        seconds is null and route empty when the roads do not connect them."""
        r = _roads()
        src, dst = r.nearest(float(from_lat), float(from_lon)), r.nearest(float(to_lat), float(to_lon))
        dist, prev = r.dijkstra(src, target=dst)
        return json.dumps({"seconds": dist.get(dst), "route": _rounded(r.path_coords(prev, src, dst))})

    @staticmethod
    def runtime_info() -> str:
        """Where routing is running: JSON {"python", "host", "pid"}. The command engine compares it with its
        own host and process id to show whether routing runs inside its process or as a separate service."""
        return json.dumps({"python": platform.python_version(), "host": socket.gethostname(), "pid": os.getpid()})
