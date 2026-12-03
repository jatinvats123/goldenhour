"""GoldenHour Command Engine (Python).

Coordinates a road emergency across systems that were never built to talk to each other:
  * 108 Emergency Dispatch  - Java   (ambulance fleet)       -> called through a generated Python Graft
  * District Hospital Network - C#/.NET (ICU beds, blood)   -> called through a generated Python Graft
  * Gemini                  - understands the caller's message (English / Hindi / Hinglish)

Graftcode Gateway hosts this module. Every public static method of GoldenHour is therefore:
  * callable from the browser through a typed npm Graft (no REST endpoint), and
  * an MCP tool that any AI agent can use (no MCP server code, the docstring is the tool description).
"""
from __future__ import annotations

import heapq
import json
import math
import os
import platform
import re
import threading
import time
from collections import deque

SIM_SPEED = float(os.environ.get("SIM_SPEED", "20"))  # simulated seconds per wall-clock second
SCENE_MINUTES = 4.0  # on-scene stabilisation time (real-world minutes)
TRAFFIC_FACTOR = 1.35  # free-flow road speeds -> typical Noida traffic
TURNOUT_MINUTES = 1.0  # crew gets moving
GOLDEN_HOUR_MIN = 60.0

_LOCK = threading.RLock()

# ----------------------------------------------------------------------------------------------
# Live call trace: every call that crosses a runtime boundary is recorded for the control room.
# ----------------------------------------------------------------------------------------------
_TRACE: deque = deque(maxlen=400)
_TRACE_SEQ = [0]
_PAIR_STATS: dict = {}


def _record(src: str, dst: str, method: str, ms: float, ok: bool, kind: str = "action", detail: str = "") -> None:
    _TRACE_SEQ[0] += 1
    _TRACE.append({"id": _TRACE_SEQ[0], "t": time.time(), "from": src, "to": dst, "method": method,
                   "ms": round(ms, 2), "ok": ok, "kind": kind, "detail": detail[:140]})
    key = f"{src}->{dst}"
    s = _PAIR_STATS.setdefault(key, {"calls": 0, "ms": 0.0})
    s["calls"] += 1
    s["ms"] += ms


def _call(dst: str, method: str, fn, *args, kind: str = "action", detail: str = ""):
    t0 = time.perf_counter()
    ok = False
    try:
        out = fn(*args)
        ok = True
        return out
    finally:
        _record("python", dst, method, (time.perf_counter() - t0) * 1000, ok, kind, detail)


def _inbound(source: str, method: str, kind: str = "action", detail: str = "") -> None:
    _record(source, "python", method, 0.0, True, kind, detail)


# ----------------------------------------------------------------------------------------------
# Grafts: the Java and .NET systems, imported like local libraries.
# ----------------------------------------------------------------------------------------------
_GRAFTS: dict = {}


def _dispatch():
    if "dispatch" not in _GRAFTS:
        from graft_maven_dispatch108.graft_config import GraftConfig

        GraftConfig.host = os.environ.get("DISPATCH_HOST", "ws://localhost:7101/ws")
        from graft_maven_dispatch108.dispatch108.ambulance_dispatch import AmbulanceDispatch

        _GRAFTS["dispatch"] = AmbulanceDispatch
    return _GRAFTS["dispatch"]


def _hospitals():
    if "hospital" not in _GRAFTS:
        from graft_nuget_hospitalnetwork.graft_config import GraftConfig

        GraftConfig.host = os.environ.get("HOSPITAL_HOST", "ws://localhost:7201/ws")
        from graft_nuget_hospitalnetwork.hospital_network.hospital_registry import HospitalRegistry

        _GRAFTS["hospital"] = HospitalRegistry
    return _GRAFTS["hospital"]


# ----------------------------------------------------------------------------------------------
# Road network (OpenStreetMap, Noida main roads) + Dijkstra.
# ----------------------------------------------------------------------------------------------
class _Roads:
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

    def dijkstra(self, src: int, reverse: bool = False):
        adj = self.rev if reverse else self.fwd
        dist = {src: 0.0}
        prev: dict = {}
        heap = [(0.0, src)]
        while heap:
            d, u = heapq.heappop(heap)
            if d > dist.get(u, 1e18):
                continue
            for v, w, ei in adj[u]:
                nd = d + w
                if nd < dist.get(v, 1e18):
                    dist[v] = nd
                    prev[v] = (u, ei)
                    heapq.heappush(heap, (nd, v))
        return dist, prev

    def path_coords(self, prev: dict, src: int, dst: int, reverse: bool = False) -> list:
        """Coordinates from src to dst. With reverse=True the tree was grown backwards from src."""
        chain = []
        cur = dst
        while cur != src and cur in prev:
            u, ei = prev[cur]
            chain.append(ei)
            cur = u
        if cur != src:
            return []
        if not reverse:
            chain.reverse()
        coords: list = []
        for ei in chain:
            u, v, _l, _s, pts, _n = self.edges[ei]
            seg = [self.nodes[u]] + pts + [self.nodes[v]]
            if coords and coords[-1] == seg[0]:
                seg = seg[1:]
            coords.extend(seg)
        return coords


_ROADS: list = []


def _roads() -> _Roads:
    if not _ROADS:
        _ROADS.append(_Roads(os.environ.get("ROADS_PATH", "/usr/app/data/noida_roads.json")))
    return _ROADS[0]


def _haversine_km(a, b) -> float:
    (lat1, lon1), (lat2, lon2) = a, b
    p = math.pi / 180
    h = (math.sin((lat2 - lat1) * p / 2) ** 2
         + math.cos(lat1 * p) * math.cos(lat2 * p) * math.sin((lon2 - lon1) * p / 2) ** 2)
    return 12742 * math.asin(math.sqrt(h))


def _cumulative(coords: list) -> list:
    out = [0.0]
    for i in range(1, len(coords)):
        out.append(out[-1] + _haversine_km(coords[i - 1], coords[i]))
    return out


def _point_along(coords: list, cum: list, frac: float):
    if not coords:
        return None
    if frac <= 0:
        return coords[0]
    if frac >= 1 or cum[-1] == 0:
        return coords[-1]
    target = frac * cum[-1]
    lo, hi = 0, len(cum) - 1
    while lo < hi:
        mid = (lo + hi) // 2
        if cum[mid] < target:
            lo = mid + 1
        else:
            hi = mid
    i = max(1, lo)
    seg = cum[i] - cum[i - 1] or 1e-9
    t = (target - cum[i - 1]) / seg
    a, b = coords[i - 1], coords[i]
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]


# ----------------------------------------------------------------------------------------------
# Understanding the call: Gemini first, keyword rules as an offline fallback.
# ----------------------------------------------------------------------------------------------
_LANDMARKS = {
    "Sector 15 Metro": (28.5850, 77.3115), "Sector 16 Metro": (28.5781, 77.3177),
    "Sector 18 Market": (28.5703, 77.3260), "Great India Place (Sector 38A)": (28.5675, 77.3255),
    "Botanical Garden Metro": (28.5641, 77.3343), "Golf Course Metro": (28.5672, 77.3462),
    "Noida City Centre Metro": (28.5747, 77.3560), "Film City (Sector 16A)": (28.5750, 77.3175),
    "DND Flyway (Noida end)": (28.5780, 77.3060), "Mahamaya Flyover": (28.5470, 77.3360),
    "Kalindi Kunj Bridge": (28.5430, 77.3090), "Okhla Bird Sanctuary": (28.5530, 77.3150),
    "Sector 27": (28.5760, 77.3380), "Sector 30": (28.5790, 77.3440), "Sector 34 Metro": (28.5810, 77.3630),
    "Sector 44": (28.5560, 77.3460), "Sector 50": (28.5700, 77.3640), "Sector 52 Metro": (28.5852, 77.3680),
    "Sector 59": (28.6030, 77.3730), "Sector 61": (28.5975, 77.3720), "Sector 62 Metro": (28.6275, 77.3757),
    "Sector 63": (28.6250, 77.3850), "Sector 71": (28.5875, 77.3800), "Sector 76 Metro": (28.5650, 77.3830),
    "Sector 93": (28.5300, 77.3800), "Sector 101 Metro": (28.5410, 77.3830), "Sector 104": (28.5390, 77.3700),
    "Sector 121": (28.5950, 77.3990), "Sector 128": (28.5235, 77.3720), "Sector 137 Metro": (28.5105, 77.4080),
    "Sector 142 Metro": (28.5000, 77.4160), "Noida-Greater Noida Expressway (Sector 135)": (28.4940, 77.4000),
}
_CENTER = (28.5700, 77.3500)
_BBOX = (28.47, 28.64, 77.29, 77.46)

_CATEGORIES = ("trauma", "burns", "cardiac", "neuro", "pediatric", "obstetric", "general")
_NUMBER_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
                 "nine": 9, "ten": 10, "ek": 1, "do": 2, "teen": 3, "char": 4, "chaar": 4, "paanch": 5,
                 "panch": 5, "chhe": 6, "che": 6, "saat": 7, "aath": 8, "nau": 9, "das": 10}
_PARSER_STATUS = {"last": "", "error": ""}


def _in_bbox(lat, lon) -> bool:
    return _BBOX[0] <= lat <= _BBOX[1] and _BBOX[2] <= lon <= _BBOX[3]


def _match_landmark(text: str):
    t = text.lower()
    m = re.search(r"sector[\s-]*(\d{1,3})", t)
    best = None
    for name in _LANDMARKS:
        n = name.lower()
        core = n.replace(" metro", "").split(" (")[0]
        if core in t or n in t:
            if best is None or len(core) > len(best[1]):
                best = (name, core)
    if best:
        return best[0]
    if m:
        num = int(m.group(1))
        sectors = [(abs(int(re.search(r"(\d+)", k).group(1)) - num), k) for k in _LANDMARKS
                   if re.search(r"Sector (\d+)", k)]
        if sectors:
            return min(sectors)[1]
    return None


def _rules_parse(text: str) -> dict:
    t = text.lower()
    if re.search(r"\b(fire|burn|burns|burned|burnt|aag|jal gay\w*|jal rah\w*|blast|cylinder)\b", t):
        cat, kind = "burns", "fire"
    elif re.search(r"(accident|crash|collid|takkar|palat|overturn|hit by)", t):
        cat, kind = "trauma", "road_accident"
    elif re.search(r"(chest pain|heart|cardiac|dil|collapsed|breathless)", t):
        cat, kind = "cardiac", "cardiac"
    elif re.search(r"(stroke|paraly|seizure|fit aa|behosh|unconscious|head injur|sar )", t):
        cat, kind = "neuro", "medical"
    elif re.search(r"(pregnan|labou?r|delivery)", t):
        cat, kind = "obstetric", "medical"
    elif re.search(r"(child|baby|bachch|kid)", t):
        cat, kind = "pediatric", "medical"
    else:
        cat, kind = "trauma", "road_accident" if re.search(r"(accident|crash|collid|bus|truck|car|bike|takkar|palat)",
                                                            t) else "other"
    casualties = 1
    m = re.search(r"(\d+)\s*(?:-\s*\d+\s*)?(people|persons|log|injured|ghayal|passengers|victims)", t)
    if m:
        casualties = int(m.group(1))
    else:
        for w, n in _NUMBER_WORDS.items():
            if re.search(rf"\b{w}\b\s*(people|persons|log|injured|ghayal|passengers)", t):
                casualties = n
                break
    severity = 3
    if re.search(r"(unconscious|behosh|not breathing|bleeding heavily|khoon|critical|serious|trapped)", t):
        severity = 5 if casualties > 1 else 4
    elif casualties >= 3:
        severity = 4
    bg = re.search(r"\b(a|b|o|ab)\s*(\+|-|positive|negative)", t)
    blood = "unknown"
    if bg:
        blood = bg.group(1).upper() + ("+" if bg.group(2) in ("+", "positive") else "-")
    lm = _match_landmark(text)
    lat, lon = _LANDMARKS.get(lm, _CENTER)
    summary = f"{kind.replace('_', ' ')}, {casualties} casualt{'y' if casualties == 1 else 'ies'}"
    return {"location_text": lm or "unknown (needs callback)", "landmark": lm or "", "lat": lat, "lon": lon,
            "incident_type": kind, "category": cat, "severity": severity, "casualties": casualties,
            "blood_group": blood, "needs_als": severity >= 4 or cat in ("cardiac", "neuro", "burns"),
            "summary": summary, "language": "unknown", "parser": "rules"}


def _gemini_parse(text: str) -> dict:
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not key:
        raise RuntimeError("GEMINI_API_KEY not set")
    from google import genai
    from google.genai import types

    model = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash")
    landmarks = "\n".join(f"- {k} ({v[0]:.4f}, {v[1]:.4f})" for k, v in _LANDMARKS.items())
    prompt = f"""You are the call-taker assistant in the Noida (Uttar Pradesh, India) 108 emergency control room.
Extract structured data from the caller's message. The caller may speak English, Hindi or Hinglish.
Return ONLY a JSON object with exactly these keys:
  location_text: string, where the emergency is, in the caller's words translated to English
  landmark: string, the closest entry from KNOWN LANDMARKS (exact name) or "" if none is close
  lat, lon: numbers, your best estimate of the scene inside Noida
  incident_type: one of road_accident, fire, cardiac, stroke, fall, assault, medical, other
  category: one of trauma, burns, cardiac, neuro, pediatric, obstetric, general (main hospital specialty needed)
  severity: integer 1-5 (5 = immediately life-threatening)
  casualties: integer >= 1
  blood_group: one of A+, A-, B+, B-, O+, O-, AB+, AB-, unknown
  needs_als: boolean, true if an advanced life support ambulance is needed
  summary: string, max 12 words, English, for the hospital emergency department
  language: string, language of the call
KNOWN LANDMARKS (name and lat, lon):
{landmarks}

CALLER: \"\"\"{text}\"\"\""""
    client = genai.Client(api_key=key, http_options=types.HttpOptions(timeout=20000))
    resp = client.models.generate_content(
        model=model, contents=prompt,
        config=types.GenerateContentConfig(temperature=0.1, response_mime_type="application/json"))
    data = json.loads(resp.text)
    if isinstance(data, list):
        data = data[0]
    lm = data.get("landmark") or ""
    if lm in _LANDMARKS:
        data["lat"], data["lon"] = _LANDMARKS[lm]
    try:
        lat, lon = float(data.get("lat")), float(data.get("lon"))
    except (TypeError, ValueError):
        lat, lon = _CENTER
    if not _in_bbox(lat, lon):
        lat, lon = _LANDMARKS.get(_match_landmark(text) or "", _CENTER)
    data["lat"], data["lon"] = lat, lon
    data["category"] = data.get("category") if data.get("category") in _CATEGORIES else "trauma"
    data["severity"] = max(1, min(5, int(data.get("severity") or 3)))
    data["casualties"] = max(1, int(data.get("casualties") or 1))
    data["blood_group"] = data.get("blood_group") or "unknown"
    data["parser"] = f"gemini ({model})"
    return data


def _understand(text: str) -> dict:
    t0 = time.perf_counter()
    try:
        data = _gemini_parse(text)
        _PARSER_STATUS.update(last="gemini", error="")
        _record("python", "gemini", "generate_content", (time.perf_counter() - t0) * 1000, True,
                detail=data.get("summary", ""))
    except Exception as e:  # noqa: BLE001 - any failure falls back to rules so dispatch never blocks
        data = _rules_parse(text)
        _PARSER_STATUS.update(last="rules", error=str(e)[:200])
        _record("python", "gemini", "generate_content", (time.perf_counter() - t0) * 1000, False,
                detail=f"fallback to rules: {str(e)[:80]}")
    return data


def _resolve_location(location: str):
    lm = _match_landmark(location)
    if lm:
        return lm, _LANDMARKS[lm]
    m = re.search(r"(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)", location)
    if m and _in_bbox(float(m.group(1)), float(m.group(2))):
        return location, (float(m.group(1)), float(m.group(2)))
    try:
        d = _gemini_parse(f"Emergency at {location}")
        return d.get("landmark") or location, (d["lat"], d["lon"])
    except Exception:  # noqa: BLE001
        return "Noida (approximate)", _CENTER


# ----------------------------------------------------------------------------------------------
# Incidents and the simulation clock.
# ----------------------------------------------------------------------------------------------
_INCIDENTS: dict = {}
_INC_SEQ = [0]
_CACHE: dict = {"fleet": [], "fleet_t": 0.0, "runtimes": {}}


def _real_minutes(secs_wall: float) -> float:
    return secs_wall * SIM_SPEED / 60.0


def _wall_seconds(real_minutes: float) -> float:
    return real_minutes * 60.0 / SIM_SPEED


def _new_incident_id() -> str:
    _INC_SEQ[0] += 1
    return f"GH-{_INC_SEQ[0]:03d}"


def _step(inc: dict, label: str, runtime: str, ms: float, detail: str) -> None:
    inc["steps"].append({"label": label, "runtime": runtime, "ms": round(ms, 1), "detail": detail})


def _timed(fn, *args):
    t0 = time.perf_counter()
    out = fn(*args)
    return out, (time.perf_counter() - t0) * 1000


def _plan_and_dispatch(info: dict, source: str, raw_text: str = "") -> dict:
    """The whole golden-hour pipeline for one patient. Caller holds _LOCK."""
    roads = _roads()
    D = _dispatch()
    H = _hospitals()
    inc_id = _new_incident_id()
    scene = (float(info["lat"]), float(info["lon"]))
    scene_node = roads.nearest(*scene)
    scene_pt = roads.nodes[scene_node]
    category = info.get("category", "trauma")
    severity = int(info.get("severity", 3))
    needs_als = bool(info.get("needs_als")) or severity >= 4
    inc = {"id": inc_id, "source": source, "callText": raw_text, "createdAt": time.time(),
           "category": category, "severity": severity, "casualties": int(info.get("casualties", 1)),
           "incidentType": info.get("incident_type", "other"), "summary": info.get("summary", ""),
           "locationText": info.get("location_text", ""), "landmark": info.get("landmark", ""),
           "bloodGroup": info.get("blood_group", "unknown"), "parser": info.get("parser", "structured"),
           "lat": scene_pt[0], "lon": scene_pt[1], "phase": "PLANNING", "steps": [], "routeToScene": [],
           "routeToHospital": []}

    # 1. Ambulance: Java dispatch system proposes units, Python ranks them by real road time.
    t0 = time.perf_counter()
    level = "ALS" if needs_als else "ANY"
    units = _call("java", "AmbulanceDispatch.find_candidates", D.find_candidates, scene_pt[0], scene_pt[1], level, 6,
                  detail=f"{level} near {inc['landmark'] or 'scene'}")
    if not units and level == "ALS":
        level = "ANY"
        units = _call("java", "AmbulanceDispatch.find_candidates", D.find_candidates, scene_pt[0], scene_pt[1],
                      level, 6, detail="no ALS free, widening to any unit")
    if not units:
        raise RuntimeError("No ambulance available in the district")
    cand = [{"unitId": u.get_unit_id(), "lat": u.get_lat(), "lon": u.get_lon(), "level": u.get_level()}
            for u in units]
    rev_dist, rev_prev = roads.dijkstra(scene_node, reverse=True)
    best = None
    for c in cand:
        node = roads.nearest(c["lat"], c["lon"])
        secs = rev_dist.get(node)
        if secs is None:
            continue
        eta = TURNOUT_MINUTES + secs * TRAFFIC_FACTOR / 60.0
        if best is None or eta < best[1]:
            best = (c, eta, node)
    if best is None:
        raise RuntimeError("No ambulance can reach the scene by road")
    unit, eta_scene, unit_node = best
    route_scene = roads.path_coords(rev_prev, scene_node, unit_node, reverse=True)
    _step(inc, f"Ambulance {unit['unitId']} ({unit['level']}) chosen, ETA {eta_scene:.0f} min", "java",
          (time.perf_counter() - t0) * 1000, f"{len(cand)} candidates from 108 Dispatch, ranked by road time")

    # 2. Hospital: .NET hospital network offers beds, Python ranks by transport time and capability.
    t0 = time.perf_counter()
    offers = _call("dotnet", "HospitalRegistry.find_beds", H.find_beds, category, inc["bloodGroup"], 1,
                   detail=f"{category} ICU, blood {inc['bloodGroup']}")
    if not offers:
        offers = _call("dotnet", "HospitalRegistry.find_beds", H.find_beds, "trauma", inc["bloodGroup"], 1,
                       detail="no specialty bed, widening to trauma")
    if not offers:
        offers = _call("dotnet", "HospitalRegistry.find_beds", H.find_beds, "any", inc["bloodGroup"], 0,
                       detail="widening to any bed")
    if not offers:
        raise RuntimeError("No hospital bed free in the district")
    hosp = [{"id": o.hospital_id, "name": o.hospital_name, "lat": o.lat, "lon": o.lon, "icu": o.icu_free,
             "blood": o.blood_units, "level": o.trauma_level} for o in offers]
    fwd_dist, fwd_prev = roads.dijkstra(scene_node)
    # Patients already heading to each emergency department. Every one adds minutes to that hospital's
    # score (fewer for critical patients), so a surge spreads out instead of swamping the nearest ED.
    load: dict = {}
    for other in _INCIDENTS.values():
        if other.get("phase") != "HANDED_OVER":
            load[other["hospitalId"]] = load.get(other["hospitalId"], 0) + 1
    ranked = []
    for h in hosp:
        node = roads.nearest(h["lat"], h["lon"])
        secs = fwd_dist.get(node)
        if secs is None:
            continue
        eta = secs * TRAFFIC_FACTOR / 60.0
        score = eta + (h["level"] - 1) * (4 if severity >= 4 else 1.5)
        score += load.get(h["id"], 0) * (4 if severity >= 4 else 6)
        if inc["bloodGroup"] != "unknown" and h["blood"] < 2:
            score += 5
        ranked.append((score, eta, node, h))
    if not ranked:
        raise RuntimeError("No hospital reachable by road")
    ranked.sort(key=lambda r: r[0])
    _score, eta_hosp, hosp_node, h = ranked[0]
    route_hosp = roads.path_coords(fwd_prev, scene_node, hosp_node)
    alternatives = [{"name": r[3]["name"], "eta": round(r[1], 1), "icu": r[3]["icu"]} for r in ranked[1:4]]
    _step(inc, f"{h['name']} selected, transport {eta_hosp:.0f} min", "dotnet",
          (time.perf_counter() - t0) * 1000,
          f"{len(hosp)} hospitals with {category} capacity; trauma level {h['level']}, ICU free {h['icu']}"
          + (f", {load[h['id']]} already inbound" if load.get(h["id"]) else ""))

    # 3. Commit: Java assigns the unit, .NET holds the bed and alerts the emergency department.
    patient = f"{inc['summary'] or category} (sev {severity})"
    ticket, ms = _timed(lambda: _call("java", "AmbulanceDispatch.assign_unit", D.assign_unit, unit["unitId"], inc_id,
                                      h["name"], detail=f"{unit['unitId']} -> {inc_id}"))
    _step(inc, f"Dispatch ticket {ticket} issued", "java", ms, "108 Dispatch marked the unit EN_ROUTE")
    rsv, ms = _timed(lambda: _call("dotnet", "HospitalRegistry.reserve_bed", H.reserve_bed, h["id"], inc_id,
                                   category, patient, detail=f"{h['name']} ICU"))
    _step(inc, f"ICU bed {rsv} held", "dotnet", ms, h["name"])
    total = eta_scene + SCENE_MINUTES + eta_hosp
    units_needed = 2 if severity >= 4 and inc["bloodGroup"] != "unknown" else (2 if severity >= 4 else 0)
    alert, ms = _timed(lambda: _call("dotnet", "HospitalRegistry.pre_alert", H.pre_alert, rsv, int(round(total)),
                                     inc["bloodGroup"] if inc["bloodGroup"] != "unknown" else "O-", units_needed,
                                     detail=f"ETA {total:.0f} min"))
    _step(inc, "Emergency department pre-alerted", "dotnet", ms, alert)

    now = time.time()
    inc.update({
        "phase": "EN_ROUTE", "unitId": unit["unitId"], "unitLevel": unit["level"], "ticket": ticket,
        "hospitalId": h["id"], "hospitalName": h["name"], "hospitalLat": h["lat"], "hospitalLon": h["lon"],
        "reservation": rsv, "alert": alert, "alternatives": alternatives,
        "etaSceneMin": round(eta_scene, 1), "etaHospitalMin": round(eta_hosp, 1), "projectedTotalMin": round(total, 1),
        "withinGoldenHour": total <= GOLDEN_HOUR_MIN,
        "routeToScene": route_scene, "routeToHospital": route_hosp,
        "_cumScene": _cumulative(route_scene), "_cumHosp": _cumulative(route_hosp),
        "legStart": now, "legEnd": now + _wall_seconds(eta_scene), "lastGps": now,
    })
    _INCIDENTS[inc_id] = inc
    return inc


def _unit_position(inc: dict, now: float):
    phase = inc.get("phase")
    if phase == "EN_ROUTE":
        frac = (now - inc["legStart"]) / max(0.1, inc["legEnd"] - inc["legStart"])
        return _point_along(inc["routeToScene"], inc["_cumScene"], frac)
    if phase == "ON_SCENE":
        return [inc["lat"], inc["lon"]]
    if phase == "TRANSPORTING":
        frac = (now - inc["legStart"]) / max(0.1, inc["legEnd"] - inc["legStart"])
        return _point_along(inc["routeToHospital"], inc["_cumHosp"], frac)
    if phase == "HANDED_OVER":
        return [inc["hospitalLat"], inc["hospitalLon"]]
    return None


def _advance() -> None:
    """Moves the simulation forward to 'now'. Pushes status and GPS to the Java dispatch system."""
    now = time.time()
    D = None
    for inc in list(_INCIDENTS.values()):
        phase = inc.get("phase")
        if phase in ("HANDED_OVER", "PLANNING", "FAILED"):
            continue
        D = D or _dispatch()
        if phase == "EN_ROUTE" and now >= inc["legEnd"]:
            inc.update(phase="ON_SCENE", legStart=inc["legEnd"], legEnd=inc["legEnd"] + _wall_seconds(SCENE_MINUTES))
            inc["arrivedSceneAt"] = inc["legStart"]
            _call("java", "AmbulanceDispatch.update_unit", D.update_unit, inc["unitId"], inc["lat"], inc["lon"],
                  "ON_SCENE", detail=f"{inc['unitId']} on scene")
            phase = "ON_SCENE"
        if phase == "ON_SCENE" and now >= inc["legEnd"]:
            inc.update(phase="TRANSPORTING", legStart=inc["legEnd"],
                       legEnd=inc["legEnd"] + _wall_seconds(inc["etaHospitalMin"]))
            _call("java", "AmbulanceDispatch.update_unit", D.update_unit, inc["unitId"], inc["lat"], inc["lon"],
                  "TRANSPORTING", detail=f"{inc['unitId']} leaving scene")
            phase = "TRANSPORTING"
        if phase == "TRANSPORTING" and now >= inc["legEnd"]:
            inc.update(phase="HANDED_OVER", arrivedHospitalAt=inc["legEnd"])
            inc["actualTotalMin"] = round(_real_minutes(inc["legEnd"] - inc["createdAt"]), 1)
            H = _hospitals()
            _call("dotnet", "HospitalRegistry.admit_patient", H.admit_patient, inc["reservation"],
                  detail=f"{inc['id']} admitted at {inc['hospitalName']}")
            _call("java", "AmbulanceDispatch.update_unit", D.update_unit, inc["unitId"], inc["hospitalLat"],
                  inc["hospitalLon"], "AT_HOSPITAL", detail=f"{inc['unitId']} at hospital")
            _call("java", "AmbulanceDispatch.release_unit", D.release_unit, inc["unitId"],
                  detail=f"{inc['unitId']} back in service")
            continue
        if phase in ("EN_ROUTE", "TRANSPORTING") and now - inc["lastGps"] >= 3.0:
            pos = _unit_position(inc, now)
            if pos:
                inc["lastGps"] = now
                _call("java", "AmbulanceDispatch.update_unit", D.update_unit, inc["unitId"], pos[0], pos[1], phase,
                      kind="gps", detail=f"{inc['unitId']} GPS")


def _public_incident(inc: dict, now: float, with_routes: bool = True) -> dict:
    out = {k: v for k, v in inc.items() if not k.startswith("_")}
    if not with_routes:
        out.pop("routeToScene", None)
        out.pop("routeToHospital", None)
    out["unitPos"] = _unit_position(inc, now)
    end = inc.get("arrivedHospitalAt") or now
    out["elapsedMin"] = round(_real_minutes(end - inc["createdAt"]), 1)
    out["goldenHourLeftMin"] = round(max(0.0, GOLDEN_HOUR_MIN - out["elapsedMin"]), 1)
    return out


def _fleet(force: bool = False) -> list:
    now = time.time()
    if force or now - _CACHE["fleet_t"] > 1.0:
        raw = _call("java", "AmbulanceDispatch.fleet_json", _dispatch().fleet_json, kind="poll")
        _CACHE["fleet"] = json.loads(raw)
        _CACHE["fleet_t"] = now
    return _CACHE["fleet"]


def _runtimes() -> dict:
    if not _CACHE["runtimes"]:
        _CACHE["runtimes"] = {
            "python": f"Python {platform.python_version()}",
            "java": _call("java", "AmbulanceDispatch.runtime_info", _dispatch().runtime_info, kind="poll"),
            "dotnet": _call("dotnet", "HospitalRegistry.runtime_info", _hospitals().runtime_info, kind="poll"),
        }
    return _CACHE["runtimes"]


def _brief(inc: dict) -> str:
    return (f"{inc['id']}: {inc['summary'] or inc['category']} at {inc['landmark'] or inc['locationText']}. "
            f"Ambulance {inc['unitId']} ({inc['unitLevel']}, ticket {inc['ticket']}) ETA {inc['etaSceneMin']} min; "
            f"patient to {inc['hospitalName']} (bed {inc['reservation']}), transport {inc['etaHospitalMin']} min; "
            f"projected arrival at hospital {inc['projectedTotalMin']} min after the call "
            f"({'inside' if inc['withinGoldenHour'] else 'OUTSIDE'} the golden hour).")


def _reset() -> str:
    _INCIDENTS.clear()
    _INC_SEQ[0] = 0
    _call("java", "AmbulanceDispatch.reset_fleet", _dispatch().reset_fleet)
    _call("dotnet", "HospitalRegistry.reset_network", _hospitals().reset_network)
    _CACHE["fleet_t"] = 0.0
    return json.dumps({"ok": True, "message": "New shift started: fleet and hospital beds reset."})


class GoldenHour:
    """GoldenHour command engine for AI agents. The gateway publishes this class as MCP tools
    (--mcpBaseClass goldenhour.GoldenHour); every docstring below becomes the tool's description."""

    @staticmethod
    def report_emergency(caller_message: str) -> str:
        """Handle a new emergency call. Give the caller's words exactly as spoken (English, Hindi or Hinglish).
        Understands the call, picks the fastest ambulance by real road time (108 Dispatch, Java), reserves an
        ICU bed at the best hospital (Hospital Network, .NET), pre-alerts the emergency department and returns
        the response plan as JSON."""
        with _LOCK:
            _inbound("agent", "report_emergency", detail=caller_message[:80])
            _advance()
            info = _understand(caller_message)
            inc = _plan_and_dispatch(info, "agent", caller_message)
            return json.dumps({"incident": inc["id"], "plan": _brief(inc), "understood": {
                k: info.get(k) for k in ("location_text", "category", "severity", "casualties", "blood_group",
                                          "parser")}})

    @staticmethod
    def dispatch_ambulance(lat: float, lon: float, injury_type: str, severity: int, description: str) -> str:
        """Dispatch an ambulance to exact coordinates in Noida. injury_type: trauma, burns, cardiac, neuro,
        pediatric, obstetric or general. severity: 1 (minor) to 5 (life-threatening). Returns the plan."""
        with _LOCK:
            _inbound("agent", "dispatch_ambulance", detail=description[:80])
            _advance()
            info = {"lat": lat, "lon": lon, "category": injury_type if injury_type in _CATEGORIES else "trauma",
                    "severity": max(1, min(5, int(severity))), "casualties": 1, "summary": description[:80],
                    "location_text": f"{lat:.4f}, {lon:.4f}", "landmark": "", "blood_group": "unknown",
                    "parser": "structured"}
            inc = _plan_and_dispatch(info, "agent", description)
            return json.dumps({"incident": inc["id"], "plan": _brief(inc)})

    @staticmethod
    def coordinate_mass_casualty(location: str, casualties: int, injury_type: str) -> str:
        """Coordinate a mass-casualty incident (bus crash, building fire, stampede). Sends one ambulance per
        critical patient and spreads patients across hospitals so no single emergency department is
        overwhelmed. location: a Noida place name (e.g. 'Sector 62 Metro'). casualties: number of patients
        (max 8 handled automatically). injury_type: trauma, burns, cardiac, neuro or general."""
        with _LOCK:
            _inbound("agent", "coordinate_mass_casualty", detail=f"{casualties} x {injury_type} at {location}")
            _advance()
            name, (lat, lon) = _resolve_location(location)
            n = max(1, min(8, int(casualties)))
            cat = injury_type if injury_type in _CATEGORIES else "trauma"
            plans, failures = [], []
            for i in range(n):
                sev = 5 if i < max(1, n // 3) else (4 if i < max(2, (2 * n) // 3) else 3)
                info = {"lat": lat, "lon": lon, "category": cat, "severity": sev, "casualties": 1,
                        "summary": f"MCI patient {i + 1}/{n}, {cat}, severity {sev}", "location_text": location,
                        "landmark": name, "blood_group": "unknown", "needs_als": sev >= 4, "parser": "structured"}
                try:
                    inc = _plan_and_dispatch(info, "agent", f"Mass casualty at {location}")
                    plans.append(_brief(inc))
                except Exception as e:  # noqa: BLE001
                    failures.append(f"patient {i + 1}: {e}")
            by_hosp: dict = {}
            for inc in _INCIDENTS.values():
                if inc.get("landmark") == name and inc.get("phase") != "HANDED_OVER":
                    by_hosp[inc["hospitalName"]] = by_hosp.get(inc["hospitalName"], 0) + 1
            return json.dumps({"location": name, "patients_dispatched": len(plans), "distribution": by_hosp,
                               "plans": plans, "unserved": failures})

    @staticmethod
    def find_hospitals(location: str, injury_type: str) -> str:
        """Rank hospitals for a patient at a Noida location by road transport time, with free ICU beds and
        trauma level. Read-only, reserves nothing."""
        with _LOCK:
            _inbound("agent", "find_hospitals", detail=f"{injury_type} near {location}")
            name, (lat, lon) = _resolve_location(location)
            roads = _roads()
            node = roads.nearest(lat, lon)
            dist, _ = roads.dijkstra(node)
            offers = _call("dotnet", "HospitalRegistry.find_beds", _hospitals().find_beds, injury_type, "unknown", 0)
            rows = []
            for o in offers:
                secs = dist.get(roads.nearest(o.lat, o.lon))
                if secs is not None:
                    rows.append({"hospital": o.hospital_name, "transport_min": round(secs * TRAFFIC_FACTOR / 60, 1),
                                 "icu_free": o.icu_free, "trauma_level": o.trauma_level})
            rows.sort(key=lambda r: r["transport_min"])
            return json.dumps({"location": name, "injury_type": injury_type, "hospitals": rows})

    @staticmethod
    def get_situation() -> str:
        """Current situation in the district: active incidents, ambulances free/busy, ICU beds free."""
        with _LOCK:
            _inbound("agent", "get_situation")
            _advance()
            fleet = _fleet(force=True)
            now = time.time()
            active = [i for i in _INCIDENTS.values() if i.get("phase") != "HANDED_OVER"]
            icu = _call("dotnet", "HospitalRegistry.total_icu_free", _hospitals().total_icu_free)
            return json.dumps({
                "active_incidents": [{"id": i["id"], "phase": i["phase"], "summary": i["summary"],
                                      "unit": i["unitId"], "hospital": i["hospitalName"],
                                      "minutes_since_call": _public_incident(i, now, False)["elapsedMin"]}
                                     for i in active],
                "ambulances_available": sum(1 for u in fleet if u["status"] == "AVAILABLE"),
                "ambulances_total": len(fleet), "icu_beds_free": icu,
                "completed_incidents": len(_INCIDENTS) - len(active)})

    @staticmethod
    def get_incident(incident_id: str) -> str:
        """Full status of one incident (e.g. GH-003): phase, ambulance, hospital, timings."""
        with _LOCK:
            _inbound("agent", "get_incident", detail=incident_id)
            _advance()
            inc = _INCIDENTS.get(incident_id.strip().upper())
            if not inc:
                return json.dumps({"error": f"no incident {incident_id}"})
            return json.dumps(_public_incident(inc, time.time(), with_routes=False))

    @staticmethod
    def reset_simulation() -> str:
        """Start a fresh shift: clears incidents, resets the ambulance fleet and hospital beds."""
        with _LOCK:
            _inbound("agent", "reset_simulation")
            return _reset()


class ControlRoom:
    """Calls made by the React control room through its npm Graft. The gateway also lists these as MCP
    tools, so each description tells an AI agent which GoldenHour tool to use instead."""

    @staticmethod
    def report_call(caller_message: str) -> str:
        """Control-room screen only: a human call-taker typing a call. AI agents use report_emergency."""
        with _LOCK:
            _inbound("browser", "ControlRoom.report_call", detail=caller_message[:80])
            _advance()
            info = _understand(caller_message)
            inc = _plan_and_dispatch(info, "ui", caller_message)
            return json.dumps(_public_incident(inc, time.time(), with_routes=False))

    @staticmethod
    def dispatch_at(lat: float, lon: float, injury_type: str, severity: int) -> str:
        """Control-room screen only: a dispatcher clicking the map. AI agents use dispatch_ambulance."""
        with _LOCK:
            _inbound("browser", "ControlRoom.dispatch_at", detail=f"{injury_type} sev {severity}")
            _advance()
            info = {"lat": lat, "lon": lon, "category": injury_type if injury_type in _CATEGORIES else "trauma",
                    "severity": max(1, min(5, int(severity))), "casualties": 1,
                    "summary": f"{injury_type} emergency (map pin)", "location_text": f"{lat:.4f}, {lon:.4f}",
                    "landmark": "", "blood_group": "unknown", "parser": "map"}
            inc = _plan_and_dispatch(info, "ui", "")
            return json.dumps(_public_incident(inc, time.time(), with_routes=False))

    @staticmethod
    def snapshot(since_trace_id: int) -> str:
        """Control-room screen only: the map's refresh poll (large output). AI agents use get_situation or
        get_incident."""
        with _LOCK:
            _advance()
            now = time.time()
            fleet = [dict(u) for u in _fleet()]
            live = {i["unitId"]: i for i in _INCIDENTS.values() if i.get("phase") in ("EN_ROUTE", "ON_SCENE",
                                                                                      "TRANSPORTING")}
            for u in fleet:
                inc = live.get(u["unitId"])
                if inc:
                    pos = _unit_position(inc, now)
                    if pos:
                        u["lat"], u["lon"] = pos
                    u["status"] = inc["phase"]
            trace = [t for t in _TRACE if t["id"] > int(since_trace_id)]
            stats = {k: {"calls": v["calls"], "avgMs": round(v["ms"] / max(1, v["calls"]), 2)}
                     for k, v in _PAIR_STATS.items()}
            return json.dumps({
                "now": now, "simSpeed": SIM_SPEED, "incidents": [_public_incident(i, now) for i in _INCIDENTS.values()],
                "units": fleet, "trace": trace[-120:], "stats": stats, "runtimes": _runtimes(),
                "parser": _PARSER_STATUS})

    @staticmethod
    def new_shift() -> str:
        """Control-room screen only: the New shift button. AI agents use reset_simulation, and only when
        the user asks for a new shift."""
        with _LOCK:
            _inbound("browser", "ControlRoom.new_shift")
            return _reset()
