"""GoldenHour Command Engine (Python).

Coordinates a road emergency across systems that were never built to talk to each other:
  * 108 Emergency Dispatch    - Java     (ambulance fleet)          -> called through a generated Python Graft
  * District Hospital Network - C#/.NET  (ICU beds, blood, transfers) -> called through a generated Python Graft,
                                          and it calls back into this module through its own NuGet Graft
  * Traffic signal controller - Node.js  (green corridors)          -> called through a generated Python Graft
  * Road routing              - Python   (OpenStreetMap roads)      -> called through a generated Python Graft,
                                          in this process or as its own service (ROUTING_HOST, no code change)
  * Gemini                    - understands the caller's words or voice (English / Hindi / Hinglish)

Graftcode Gateway hosts this module. Every public static method is therefore:
  * callable from the browser and the phone pages through a typed npm Graft (no REST endpoint), and
  * an MCP tool that any AI agent can use (no MCP server code, the docstring is the tool description).
"""
from __future__ import annotations

import base64
import json
import math
import os
import platform
import random
import re
import secrets
import socket
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout

SIM_SPEED = float(os.environ.get("SIM_SPEED", "20"))  # simulated seconds per wall-clock second
SCENE_MINUTES = 4.0  # on-scene stabilisation time (real-world minutes)
TRAFFIC_FACTOR = 1.35  # free-flow road speeds -> typical Noida traffic
TURNOUT_MINUTES = 1.0  # crew gets moving
GOLDEN_HOUR_MIN = 60.0
CORRIDOR_LEAD_SIM_SEC = 90.0  # a signal turns green this long (real-world seconds) before the ambulance arrives

_LOCK = threading.RLock()

# ----------------------------------------------------------------------------------------------
# Live call trace: every call that crosses a runtime boundary is recorded for the control room.
# ----------------------------------------------------------------------------------------------
_TRACE: deque = deque(maxlen=400)
_TRACE_SEQ = [0]
_PAIR_STATS: dict = {}


def _record(src: str, dst: str, method: str, ms: float, ok: bool, kind: str = "action", detail: str = "") -> None:
    with _LOCK:  # also called from threads that run outside the main lock (slow Gemini calls)
        _TRACE_SEQ[0] += 1
        _TRACE.append({"id": _TRACE_SEQ[0], "t": time.time(), "from": src, "to": dst, "method": method,
                       "ms": round(ms, 2), "ok": ok, "kind": kind, "detail": detail[:140]})
        key = f"{src}->{dst}"
        s = _PAIR_STATS.setdefault(key, {"calls": 0, "ms": 0.0})
        s["calls"] += 1
        s["ms"] += ms


def _call(dst: str, method: str, fn, *args, kind: str = "action", detail: str = ""):
    t0 = time.perf_counter()
    try:
        out = fn(*args)
    except Exception as e:
        # A Java, .NET or Node.js exception arrives here as an ordinary Python exception with the original
        # message (e.g. Java's IllegalStateException "UP16-108-03 is busy"); the call log shows it.
        msg = (str(e).strip().splitlines() or [type(e).__name__])[0][:110]
        _record("python", dst, method, (time.perf_counter() - t0) * 1000, False, kind, f"{detail} ✗ {msg}".strip())
        raise
    _record("python", dst, method, (time.perf_counter() - t0) * 1000, True, kind, detail)
    return out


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


def _traffic():
    """The traffic signal controller, written in Node.js, imported like the other two."""
    if "traffic" not in _GRAFTS:
        from graft_npm_traffic_signals.graft_config import GraftConfig

        GraftConfig.host = os.environ.get("TRAFFIC_HOST", "ws://localhost:7401/ws")
        from graft_npm_traffic_signals.traffic_signals import TrafficSignals

        _GRAFTS["traffic"] = TrafficSignals
    return _GRAFTS["traffic"]


# ----------------------------------------------------------------------------------------------
# Road routing (OpenStreetMap roads, shortest driving times): its own Python module, services/routing-python.
# Where it runs is one setting, ROUTING_HOST, read by its Graft. "inmemory" loads it inside this process, so
# the engine and routing are one program (a monolith); a ws:// URL calls its own gateway, a separate service.
# Every call below is the same in both cases.
# ----------------------------------------------------------------------------------------------
ROUTING_HOST = os.environ.get("ROUTING_HOST", "ws://localhost:7501/ws").strip()


def _router():
    if "routing" not in _GRAFTS:
        from graft_pypi_goldenhour_routing.graft_config import GraftConfig

        GraftConfig.host = ROUTING_HOST
        GraftConfig.module = os.environ.get("ROUTING_MODULE", "/usr/app/goldenhour-routing")  # used only in-process
        from graft_pypi_goldenhour_routing.roadrouter import RoadRouter

        _GRAFTS["routing"] = RoadRouter
    return _GRAFTS["routing"]


def _snap(lat: float, lon: float) -> list:
    """The road junction nearest to a point, [lat, lon]."""
    return json.loads(_call("routing", "RoadRouter.snap", _router().snap, float(lat), float(lon),
                            detail="scene to the nearest road junction"))


def _drive_seconds(lat: float, lon: float, places: list, to_point: bool, why: str) -> dict:
    """Free-flow driving seconds between a point and each place ({id, lat, lon}); None if unreachable."""
    return json.loads(_call("routing", "RoadRouter.drive_times", _router().drive_times, float(lat), float(lon),
                            json.dumps(places), to_point, detail=why))


def _road_route(a, b, why: str) -> list:
    """The fastest route on the roads from a to b, as [[lat, lon], ...]."""
    return json.loads(_call("routing", "RoadRouter.route", _router().route, float(a[0]), float(a[1]),
                            float(b[0]), float(b[1]), detail=why))["route"]


def _routing_where() -> dict:
    """Whether routing really runs inside this process: its host name and process id against ours."""
    info = json.loads(_call("routing", "RoadRouter.runtime_info", _router().runtime_info, kind="poll"))
    inside = info.get("host") == socket.gethostname() and info.get("pid") == os.getpid()
    return {"mode": "in-process" if inside else "service", "python": info.get("python", ""),
            "pid": info.get("pid"), "host": "inmemory" if ROUTING_HOST.lower() == "inmemory" else ROUTING_HOST}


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


# Free-tier Gemini answers in 0.5-15 s and is sometimes overloaded. The models share one time budget; when
# it runs out the rule-based parser takes over, so a call is never held up for long on stage.
GEMINI_MODELS = [m.strip() for m in os.environ.get(
    "GEMINI_MODEL", "gemini-3.5-flash-lite,gemini-3.1-flash-lite").split(",") if m.strip()]
GEMINI_BUDGET_MS = int(os.environ.get("GEMINI_BUDGET_MS", "7000"))
_GENAI: dict = {}
# The API refuses request deadlines under 10 s, so the budget is enforced here: the request runs on a worker
# thread and we stop waiting for it when the budget is spent (a late answer is simply dropped).
_GEMINI_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="gemini")


def _genai_client():
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not key:
        raise RuntimeError("GEMINI_API_KEY not set")
    if "client" not in _GENAI:
        from google import genai
        from google.genai import types

        _GENAI["client"] = genai.Client(api_key=key, http_options=types.HttpOptions(timeout=15000))
    return _GENAI["client"]


def _gemini_generate(contents, budget_ms: int = GEMINI_BUDGET_MS) -> tuple[str, str]:
    """Ask each configured model in turn for JSON within one time budget; returns (text, model)."""
    from google.genai import types

    client, last, t0 = _genai_client(), None, time.perf_counter()
    config = types.GenerateContentConfig(temperature=0.1, response_mime_type="application/json")
    # Overloaded models answer 503 within a second or two, so there is time to go round the list again.
    for round_no in range(3):
        for model in GEMINI_MODELS:
            left = budget_ms / 1000 - (time.perf_counter() - t0)
            if left < 1.5:
                raise last or TimeoutError("Gemini time budget used up")
            job = _GEMINI_POOL.submit(client.models.generate_content, model=model, contents=contents, config=config)
            try:
                return job.result(timeout=left).text, model
            except FutureTimeout:
                raise TimeoutError(f"{model} gave no answer within {budget_ms / 1000:.0f} s") from None
            except Exception as e:  # noqa: BLE001 - overloaded or unavailable: try the next model
                last = e
        time.sleep(0.4 * (round_no + 1))
    raise last or TimeoutError("Gemini time budget used up")


_CALL_KEYS = """  location_text: string, where the emergency is, in the caller's words translated to English
  landmark: string, the closest entry from KNOWN LANDMARKS (exact name) or "" if none is close
  lat, lon: numbers, your best estimate of the scene inside Noida
  incident_type: one of road_accident, fire, cardiac, stroke, fall, assault, medical, other
  category: one of trauma, burns, cardiac, neuro, pediatric, obstetric, general (main hospital specialty needed)
  severity: integer 1-5 (5 = immediately life-threatening)
  casualties: integer >= 1
  blood_group: one of A+, A-, B+, B-, O+, O-, AB+, AB-, unknown
  needs_als: boolean, true if an advanced life support ambulance is needed
  summary: string, max 12 words, English, for the hospital emergency department
  language: string, language of the call"""


def _call_prompt(task: str, extra_keys: str = "") -> str:
    landmarks = "\n".join(f"- {k} ({v[0]:.4f}, {v[1]:.4f})" for k, v in _LANDMARKS.items())
    return f"""You are the call-taker assistant in the Noida (Uttar Pradesh, India) 108 emergency control room.
{task} The caller may speak English, Hindi or Hinglish.
Return ONLY a JSON object with exactly these keys:
{_CALL_KEYS}{extra_keys}
KNOWN LANDMARKS (name and lat, lon):
{landmarks}"""


def _normalize_call(data, words: str, model: str) -> dict:
    """Gemini's JSON made safe: a known landmark wins, the scene stays inside Noida, fields are in range."""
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
        lat, lon = _LANDMARKS.get(_match_landmark(words) or "", _CENTER)
    data["lat"], data["lon"] = lat, lon
    data["category"] = data.get("category") if data.get("category") in _CATEGORIES else "trauma"
    data["severity"] = max(1, min(5, int(data.get("severity") or 3)))
    data["casualties"] = max(1, int(data.get("casualties") or 1))
    data["blood_group"] = data.get("blood_group") or "unknown"
    data["parser"] = f"gemini ({model})"
    return data


def _gemini_parse(text: str) -> dict:
    prompt = _call_prompt("Extract structured data from the caller's message.") + f'\n\nCALLER: """{text}"""'
    raw, model = _gemini_generate(prompt)
    return _normalize_call(json.loads(raw), text, model)


# Listening to a recording takes Gemini longer than reading text.
GEMINI_AUDIO_BUDGET_MS = int(os.environ.get("GEMINI_AUDIO_BUDGET_MS", "12000"))


def _gemini_parse_audio(audio: bytes, mime_type: str) -> dict:
    from google.genai import types

    prompt = _call_prompt(
        "The attached audio is a recorded emergency call. Listen to it and extract structured data.",
        "\n  transcript: string, what the caller said, word for word; write Hindi words in Latin letters"
        "\n  transcript_en: string, the same call translated to English")
    raw, model = _gemini_generate([types.Part.from_bytes(data=audio, mime_type=mime_type), prompt],
                                  budget_ms=GEMINI_AUDIO_BUDGET_MS)
    data = json.loads(raw)
    data = data[0] if isinstance(data, list) else data
    return _normalize_call(data, str(data.get("transcript") or ""), model)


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


def _understand_voice(audio: bytes, mime_type: str, browser_transcript: str) -> dict:
    """Gemini listens to the recording itself. If it cannot, the browser's own live transcript is parsed
    by the offline rules, so a spoken call still gets an ambulance."""
    t0 = time.perf_counter()
    size = f"{len(audio) / 1024:.0f} KB {mime_type.split(';')[0]}"
    try:
        if len(audio) < 2000:
            raise ValueError("recording too short")
        data = _gemini_parse_audio(audio, mime_type)
        _PARSER_STATUS.update(last="gemini", error="")
        _record("python", "gemini", "generate_content (voice)", (time.perf_counter() - t0) * 1000, True,
                detail=f"{size}: {str(data.get('transcript', ''))[:100]}")
    except Exception as e:  # noqa: BLE001
        if not browser_transcript.strip():
            _record("python", "gemini", "generate_content (voice)", (time.perf_counter() - t0) * 1000, False,
                    detail=f"{size} not understood: {str(e)[:80]}")
            raise RuntimeError(f"Could not understand the recording ({str(e)[:80]})") from e
        data = _rules_parse(browser_transcript)
        data["transcript"] = browser_transcript
        _PARSER_STATUS.update(last="rules", error=str(e)[:200])
        _record("python", "gemini", "generate_content (voice)", (time.perf_counter() - t0) * 1000, False,
                detail=f"fallback to the browser transcript: {str(e)[:70]}")
    data["voice"] = True
    return data


def _as_bytes(audio) -> bytes:
    """Audio as the Graft delivers it: bytes, a list of byte values, or base64 text."""
    if isinstance(audio, (bytes, bytearray, memoryview)):
        return bytes(audio)
    if isinstance(audio, str):
        return base64.b64decode(audio)
    return bytes(audio)


# ----------------------------------------------------------------------------------------------
# A photo from the scene. The caller's phone sends it; Gemini looks at it. What it sees can raise the
# patient's priority, or send the ambulance to a hospital that treats that injury (a burns unit, say).
# ----------------------------------------------------------------------------------------------
GEMINI_PHOTO_BUDGET_MS = int(os.environ.get("GEMINI_PHOTO_BUDGET_MS", "12000"))
MAX_PHOTO_BYTES = 4 * 1024 * 1024
_PHOTOS: dict = {}  # call id -> what happened to the caller's latest photo, for the caller's phone
_SEVERITY_WORD = {5: "critical", 4: "serious", 3: "moderate", 2: "minor", 1: "low"}
_CARE_WORDS = {"burns": "burns", "cardiac": "heart problems", "neuro": "head and brain injuries",
               "trauma": "serious injuries", "pediatric": "sick children", "obstetric": "pregnancy emergencies",
               "general": "emergencies"}

_PHOTO_KEYS = """  relevant: boolean, true only if the photo shows the emergency: a patient, an injury or the scene
  injuries: string, max 15 words, English, what the ambulance crew and hospital need to know from the photo
  hazards: string, max 10 words, dangers at the scene (fire, smoke, traffic, live wires), or ""
  category: one of trauma, burns, cardiac, neuro, pediatric, obstetric, general (main hospital specialty needed)
  severity: integer 1-5 (5 = immediately life-threatening), judged from what the photo shows
  casualties: integer, injured people visible in the photo (0 if none)
  confidence: one of low, medium, high"""


def _gemini_look(image: bytes, mime_type: str, call: dict) -> tuple:
    """Gemini looks at the caller's photo, knowing what the caller already said; returns (what it saw, model)."""
    from google.genai import types

    prompt = f"""You are the call-taker assistant in the Noida (Uttar Pradesh, India) 108 emergency control room.
A caller has sent this photo from the scene. The call so far: "{call['summary'] or call['category']}"
(hospital specialty {call['category']}, severity {call['severity']} of 5, {call['casualties']} casualties).
Judge only what is visible. A photo that shows no emergency (an empty room, a street with nothing wrong, a selfie
without injury) is not relevant. If the photo is of a printed or on-screen picture, judge what that picture shows.
Return ONLY a JSON object with exactly these keys:
{_PHOTO_KEYS}"""
    raw, model = _gemini_generate([types.Part.from_bytes(data=image, mime_type=mime_type), prompt],
                                  budget_ms=GEMINI_PHOTO_BUDGET_MS)
    data = json.loads(raw)
    data = data[0] if isinstance(data, list) else data

    def number(key: str, low: int, high: int, default: int) -> int:
        try:
            return max(low, min(high, int(data.get(key))))
        except (TypeError, ValueError):
            return default

    conf = str(data.get("confidence") or "low").lower()
    return {"relevant": bool(data.get("relevant")), "injuries": str(data.get("injuries") or "").strip()[:140],
            "hazards": str(data.get("hazards") or "").strip()[:90],
            "category": data.get("category") if data.get("category") in _CATEGORIES else "",
            "severity": number("severity", 1, 5, 1), "casualties": number("casualties", 0, 50, 0),
            "confidence": conf if conf in ("low", "medium", "high") else "low"}, model


def _photo_worker(cid: str, n: int, image: bytes, mime_type: str, shift: int) -> None:
    """Waits for the call to become an incident (Gemini may still be reading the call itself), lets Gemini
    look at the photo, then applies what it saw. Runs on its own thread: Gemini takes seconds."""
    def latest() -> bool:  # the caller's phone shows only its newest photo
        return _SHIFT[0] == shift and _PHOTOS.get(cid, {}).get("n") == n

    def give_up(error: str) -> None:
        with _LOCK:
            if latest():
                _PHOTOS[cid].update(status="failed", error=error)

    inc_id, deadline = None, time.time() + 40
    while time.time() < deadline:
        with _LOCK:
            c = _CALLS.get(cid)
            if _SHIFT[0] != shift or not c:
                return
            if c["status"] == "failed":
                return give_up("The call itself could not be placed.")
            inc_id = c.get("incident")
        if inc_id:
            break
        time.sleep(0.3)
    if not inc_id:
        return give_up("The call was not placed in time.")
    with _LOCK:
        inc = _INCIDENTS.get(inc_id)
        if not inc:
            return
        call = {k: inc[k] for k in ("summary", "category", "severity", "casualties")}
        inc["_photo"] = {"mime": mime_type, "b64": base64.b64encode(image).decode()}  # for the control room's card
    size = f"{len(image) / 1024:.0f} KB photo"
    t0 = time.perf_counter()
    try:
        seen, model = _gemini_look(image, mime_type, call)
    except Exception as e:  # noqa: BLE001 - the ambulance is coming anyway; the photo is a bonus
        _record("python", "gemini", "generate_content (photo)", (time.perf_counter() - t0) * 1000, False,
                detail=f"{size} not understood: {str(e)[:80]}")
        return give_up("Gemini could not look at the photo just now. The ambulance is still coming.")
    ms = (time.perf_counter() - t0) * 1000
    _record("python", "gemini", "generate_content (photo)", ms, True,
            detail=f"{size}: {seen['injuries'] if seen['relevant'] else 'no emergency visible'}")
    with _LOCK:
        inc = _INCIDENTS.get(inc_id)
        if _SHIFT[0] != shift or not inc:
            return
        _advance()
        outcome = _apply_photo(inc, seen, ms, model)
        if latest():
            _PHOTOS[cid].update(status="done", injuries=seen["injuries"] if seen["relevant"] else "", outcome=outcome)


def _apply_photo(inc: dict, seen: dict, ms: float, model: str) -> str:
    """Applies what Gemini saw and returns, in plain words, what changed. A photo can raise the priority but
    never lower it: when the photo shows less than the caller described, the caller's words stand.
    Caller holds _LOCK."""
    before_sev, before_cat = inc["severity"], inc["category"]
    sure = seen["relevant"] and seen["confidence"] != "low"
    severity = max(before_sev, seen["severity"]) if sure else before_sev
    category = seen["category"] if sure and seen["category"] not in ("", "general") else before_cat
    changes = ([f"severity {before_sev} to {severity}"] if severity != before_sev else []) \
        + ([f"{before_cat} to {category}"] if category != before_cat else [])
    what = seen["injuries"] if seen["relevant"] and seen["injuries"] else "no emergency visible"
    inc["photo"] = {"injuries": seen["injuries"] if seen["relevant"] else "", "hazards": seen["hazards"],
                    "relevant": seen["relevant"], "confidence": seen["confidence"], "severityBefore": before_sev,
                    "categoryBefore": before_cat, "changed": bool(changes), "outcome": "", "at": time.time()}
    _step(inc, f"Gemini looked at the caller's photo: {what}", "gemini", ms,
          f"{model}, confidence {seen['confidence']}" + (f"; hazards: {seen['hazards']}" if seen["hazards"] else "")
          + (f"; {', '.join(changes)}" if changes else "; no change to the plan"))
    if sure and seen["casualties"] > inc["casualties"]:
        inc["casualties"] = seen["casualties"]

    if not changes:
        outcome = ("Thank you. The photo has gone to the ambulance crew and the hospital." if seen["relevant"]
                   else "The photo does not show an injury or emergency, so nothing changed.")
    else:
        inc.update(severity=severity, category=category)
        inc["_needsAls"] = inc["_needsAls"] or severity >= 4 or category in ("cardiac", "neuro", "burns")
        word = _SEVERITY_WORD[severity]
        if inc["phase"] in ("QUEUED", "PLANNING"):
            _QUEUE_STATE["dirty"] = True
            _step(inc, f"Priority raised from the photo: now {word}", "python", 0.0,
                  "the most severe waiting call gets the next free ambulance")
            outcome = f"Your case is now marked {word}, so it moves up for the next free ambulance."
        elif inc["phase"] in ("EN_ROUTE", "ON_SCENE", "TRANSPORTING"):
            outcome = _switch_hospital(inc, f"photo shows {what}")
        else:
            outcome = f"Your case is now marked {word}. The photo has gone to {inc['hospitalName']}."
    inc["photo"]["outcome"] = outcome
    return outcome


def _switch_hospital(inc: dict, why: str) -> str:
    """New facts about the patient: choose the hospital again. If another one is better, a bed is held there
    first, then the old one is released, and the hospital leg gets a new route and green corridor. When the
    patient is already in the ambulance, the new route starts from where the ambulance is now (a diversion).
    Returns what changed in plain words. Caller holds _LOCK."""
    H = _hospitals()
    t0 = time.perf_counter()
    inc_id, severity, category = inc["id"], inc["severity"], inc["category"]
    word, care = _SEVERITY_WORD[severity], _CARE_WORDS.get(category, category)
    scene_pt = (inc["lat"], inc["lon"])
    moving = inc["phase"] == "TRANSPORTING"
    origin = tuple(_unit_position(inc, time.time()) or scene_pt) if moving else scene_pt
    needs_icu = severity >= 4
    try:
        ranked, offered, _load = _rank_hospitals(inc, H, origin)
    except Exception as e:  # noqa: BLE001 - keep the current booking
        _step(inc, "Could not look for a better hospital", "dotnet", (time.perf_counter() - t0) * 1000, str(e)[:120])
        return f"Your case is now marked {word}. {inc['hospitalName']} has been told."
    _score, eta_hosp, h = ranked[0]
    same = h["id"] == inc["hospitalId"]
    if same and (not needs_icu or inc["reservation"].startswith("ICU") or h["icu"] <= 0):
        _step(inc, f"{h['name']} can treat this: the booking stays", "dotnet", (time.perf_counter() - t0) * 1000,
              f"{offered} hospitals checked for {category} care; {why}")
        return f"Your case is now marked {word}. {h['name']} can treat this and has been told."

    old_name, old_rsv = inc["hospitalName"], inc["reservation"]
    patient = f"{inc['summary'] or category} (sev {severity})"
    icu = needs_icu and h["icu"] > 0
    try:
        rsv = _call("dotnet", "HospitalRegistry.reserve_bed", H.reserve_bed, h["id"], inc_id, category, patient, icu,
                    detail=f"{h['name']} {'ICU' if icu else 'emergency'} bed")
    except Exception as e:  # noqa: BLE001 - keep the current booking
        _step(inc, f"No bed could be held at {h['name']}", "dotnet", (time.perf_counter() - t0) * 1000, str(e)[:120])
        return f"Your case is now marked {word}. {old_name} has been told."
    try:
        _call("dotnet", "HospitalRegistry.cancel_reservation", H.cancel_reservation, old_rsv,
              detail=f"{old_rsv} at {old_name} released")
    except Exception:  # noqa: BLE001 - the old bed frees itself at the end of the shift
        pass

    route_hosp = inc["routeToHospital"] if same else _road_route(
        origin, (h["lat"], h["lon"]), f"{'ambulance' if moving else 'scene'} to {h['name']}")
    if moving and not same:  # roads start at the nearest junction: begin exactly where the ambulance is
        route_hosp = [list(origin)] + route_hosp
    corridor = dict(inc.get("corridor") or {"signals": 0, "savedMin": 0.0, "note": ""})
    if not same:
        # A new plan for the same incident: the traffic system keeps a scene leg that is already running.
        try:
            raw = _call("node", "TrafficSignals.plan_corridor", _traffic().plan_corridor, inc["unitId"], inc_id,
                        json.dumps(inc["routeToScene"]), json.dumps(route_hosp), 0, round(eta_hosp * 60),
                        detail=f"{inc['unitId']} new hospital leg")
            plan = json.loads(raw)
            eta_hosp -= plan["hospital"]["savedSec"] / 60.0
            saved_sec = plan["scene"]["savedSec"] + plan["hospital"]["savedSec"]
            corridor.update(signals=plan["scene"]["count"] + plan["hospital"]["count"],
                            savedMin=int(saved_sec / 6 + 0.5) / 10, note=plan.get("assumptions", corridor["note"]),
                            sceneSignals=plan["scene"]["count"], hospitalSignals=plan["hospital"]["count"],
                            sceneSavedSec=plan["scene"]["savedSec"], hospitalSavedSec=plan["hospital"]["savedSec"])
        except Exception:  # noqa: BLE001 - the corridor is a bonus, never a blocker
            pass
    now = time.time()
    if moving and not same:  # the rest of the trip starts here, from where the ambulance is
        inc.update(legStart=now, legEnd=now + _wall_seconds(eta_hosp))
        transport = _real_minutes(now - inc.get("leftSceneAt", now)) + eta_hosp
    elif moving:
        transport = inc["etaHospitalMin"]
    else:
        transport = eta_hosp
    # legEnd is the end of the current leg: arrival at the hospital once moving, else the scene or scene time.
    total = _real_minutes(inc["legEnd"] - inc["createdAt"]) \
        + (0.0 if moving else eta_hosp + (SCENE_MINUTES if inc["phase"] == "EN_ROUTE" else 0.0))
    to_go = max(0.0, total - _real_minutes(now - inc["createdAt"]))
    try:
        alert = _call("dotnet", "HospitalRegistry.pre_alert", H.pre_alert, rsv, int(round(to_go)),
                      inc["bloodGroup"] if inc["bloodGroup"] != "unknown" else "O-", 2 if severity >= 4 else 0,
                      detail=f"ETA {to_go:.0f} min")
    except Exception as e:  # noqa: BLE001
        alert = f"pre-alert failed: {str(e)[:80]}"
    inc.update({
        "hospitalId": h["id"], "hospitalName": h["name"], "hospitalLat": h["lat"], "hospitalLon": h["lon"],
        "reservation": rsv, "alert": alert, "routeToHospital": route_hosp, "_cumHosp": _cumulative(route_hosp),
        "etaHospitalMin": round(transport, 1), "projectedTotalMin": round(total, 1),
        "withinGoldenHour": total <= GOLDEN_HOUR_MIN, "corridor": corridor,
        "alternatives": [{"name": r[2]["name"], "eta": round(r[1], 1), "icu": r[2]["icu"]} for r in ranked[1:4]],
    })
    if moving and not same:
        _start_corridor_leg(inc, "hospital")
    label = f"ICU bed {rsv} held at {h['name']}" if same \
        else f"{'Diverted' if moving else 'Switched'} to {h['name']} for {care}"
    _step(inc, label, "dotnet", (time.perf_counter() - t0) * 1000,
          f"{why}; {'emergency bed' if same else old_name} {old_rsv} released, {rsv} held, team pre-alerted")
    if same:
        return f"Your case is now marked {word}. An ICU bed is held at {h['name']}."
    if moving:
        return (f"Your case is now marked {word}. The ambulance is changing course to {h['name']}, "
                f"which is better equipped for {care}.")
    return f"Your case is now marked {word}. The ambulance will take the patient to {h['name']}, which is better equipped for {care}."


def _nearest_landmark(lat: float, lon: float, max_km: float = 1.5) -> str:
    name, (llat, llon) = min(_LANDMARKS.items(), key=lambda kv: _haversine_km((lat, lon), kv[1]))
    return name if _haversine_km((lat, lon), (llat, llon)) <= max_km else ""


def _apply_gps(info: dict, lat: float, lon: float) -> dict:
    """A caller reporting from the phone page shares GPS: that beats any place named in the words."""
    if lat and lon and _in_bbox(float(lat), float(lon)):
        near = _nearest_landmark(float(lat), float(lon))
        info.update(lat=float(lat), lon=float(lon), gps=True, landmark=near,
                    location_text=f"caller's phone GPS{f', near {near}' if near else ''}")
    return info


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

# Calls from the control room are understood and dispatched on a background thread. The gateway runs this
# module's calls one at a time, so a call that waited on Gemini inside the gateway would pause the live map.
_CALLS: dict = {}
_CALL_SEQ = [0]
_SHIFT = [0]  # bumped by every new shift, so background work from the old shift stops


def _start_call(text: str, source: str, understand, voice: bool = False, **plan_kw) -> str:
    """Register a call and handle it in the background; returns its id (CALL-001) at once."""
    with _LOCK:
        _CALL_SEQ[0] += 1
        cid = f"CALL-{_CALL_SEQ[0]:03d}"
        _CALLS[cid] = {"id": cid, "text": text[:200], "source": source, "status": "understanding",
                       "startedAt": time.time(), "incident": None, "error": "", "parser": "", "voice": voice}
    threading.Thread(target=_finish_call, args=(cid, text, source, understand, plan_kw), daemon=True,
                     name=cid).start()
    return cid


def _finish_call(cid: str, text: str, source: str, understand, plan_kw: dict) -> None:
    try:
        info = understand()
        words = str(info.get("transcript") or text)
        with _LOCK:
            if cid not in _CALLS:  # a new shift started meanwhile
                return
            _CALLS[cid]["text"] = words[:200]
            _advance()
            inc = _plan_and_dispatch(info, source, words, **plan_kw)
            _CALLS[cid].update(status="dispatched", incident=inc["id"], parser=info.get("parser", ""))
    except Exception as e:  # noqa: BLE001 - shown on the control room's call card
        with _LOCK:
            if cid in _CALLS:
                _CALLS[cid].update(status="failed", error=str(e)[:200])


def _recent_calls(now: float) -> list:
    return [c for c in _CALLS.values() if c["status"] == "understanding" or now - c["startedAt"] < 45]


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


def _new_incident(info: dict, source: str, raw_text: str) -> dict:
    scene_pt = _snap(info["lat"], info["lon"])
    severity = max(1, min(5, int(info.get("severity", 3))))
    return {"id": _new_incident_id(), "source": source, "callText": raw_text, "createdAt": time.time(),
            "category": info.get("category", "trauma"), "severity": severity,
            "casualties": int(info.get("casualties", 1)), "incidentType": info.get("incident_type", "other"),
            "summary": info.get("summary", ""), "locationText": info.get("location_text", ""),
            "landmark": info.get("landmark", ""), "bloodGroup": info.get("blood_group", "unknown"),
            "parser": info.get("parser", "structured"), "voice": bool(info.get("voice")),
            "gps": bool(info.get("gps")), "transferFrom": info.get("transfer_from", ""),
            "lat": scene_pt[0], "lon": scene_pt[1], "phase": "PLANNING", "steps": [], "routeToScene": [],
            "routeToHospital": [], "unitId": "", "unitLevel": "", "ticket": "", "hospitalId": "",
            "hospitalName": "", "trackToken": secrets.token_urlsafe(6),
            "_needsAls": bool(info.get("needs_als")) or severity >= 4}


def _plan_and_dispatch(info: dict, source: str, raw_text: str = "", exclude_hospital: str = "") -> dict:
    """The whole golden-hour pipeline for one patient. Caller holds _LOCK. When every ambulance is busy the
    call is queued instead, and _advance dispatches it (most severe first) as soon as a unit is free."""
    inc = _new_incident(info, source, raw_text)
    inc["_exclude"] = exclude_hospital
    return _plan(inc)


def _candidates(D, scene_pt, level: str, why: str) -> list:
    """Free units from 108 Dispatch, nearest first. Graftcode Gateway 1.5.2 fails when a Java method returns
    an empty object array ("Index 0 out of bounds for length 0"), so Java is only asked when its own fleet
    list shows a matching free unit."""
    if not any(u["status"] == "AVAILABLE" and level in ("ANY", u["level"]) for u in _fleet(force=True)):
        return []
    try:
        return _call("java", "AmbulanceDispatch.find_candidates", D.find_candidates, scene_pt[0], scene_pt[1],
                     level, 6, detail=why)
    except Exception as e:  # noqa: BLE001
        if "out of bounds for length 0" in str(e):  # the same gateway bug, if a unit went busy in between
            return []
        raise


def _rank_hospitals(inc: dict, H, scene_pt) -> tuple:
    """Hospitals that can take this patient, best first, as (score, transport minutes, hospital); also how
    many hospitals offered a bed and how many patients are already heading to each."""
    category, severity = inc["category"], inc["severity"]
    needs_icu = severity >= 4
    icu_min = 1 if needs_icu else 0
    offers: list = []
    for cat, min_icu, why in ((category, icu_min, f"{category} {'ICU' if needs_icu else 'bed'}, blood {inc['bloodGroup']}"),
                              ("trauma", icu_min, "no specialty bed, widening to trauma"),
                              ("any", 0, "widening to any bed")):
        offers = [o for o in _call("dotnet", "HospitalRegistry.find_beds", H.find_beds, cat, inc["bloodGroup"],
                                   min_icu, detail=why) if o.hospital_id != inc.get("_exclude")]
        if offers:
            break
    if not offers:
        raise RuntimeError("No hospital bed free in the district")
    hosp = [{"id": o.hospital_id, "name": o.hospital_name, "lat": o.lat, "lon": o.lon, "icu": o.icu_free,
             "blood": o.blood_units, "level": o.trauma_level} for o in offers]
    from_scene = _drive_seconds(scene_pt[0], scene_pt[1],
                                [{"id": h["id"], "lat": h["lat"], "lon": h["lon"]} for h in hosp], False,
                                f"road time from the scene to {len(hosp)} hospitals")
    # Patients already heading to each emergency department. Every one adds minutes to that hospital's
    # score (fewer for critical patients), so a surge spreads out instead of swamping the nearest ED.
    # A patient being re-planned does not count against its own hospital.
    load: dict = {}
    for other in _INCIDENTS.values():
        if other is not inc and other.get("phase") != "HANDED_OVER" and other.get("hospitalId"):
            load[other["hospitalId"]] = load.get(other["hospitalId"], 0) + 1
    ranked = []
    for h in hosp:
        secs = from_scene.get(h["id"])
        if secs is None:
            continue
        eta = secs * TRAFFIC_FACTOR / 60.0
        score = eta + (h["level"] - 1) * (4 if severity >= 4 else 1.5)
        score += load.get(h["id"], 0) * (4 if severity >= 4 else 6)
        if inc["bloodGroup"] != "unknown" and h["blood"] < 2:
            score += 5
        ranked.append((score, eta, h))
    if not ranked:
        raise RuntimeError("No hospital reachable by road")
    ranked.sort(key=lambda r: r[0])
    return ranked, len(hosp), load


def _plan(inc: dict) -> dict:
    D = _dispatch()
    H = _hospitals()
    inc_id = inc["id"]
    scene_pt = (inc["lat"], inc["lon"])
    category = inc["category"]
    severity = inc["severity"]

    # 1. Ambulance: Java dispatch system proposes units, Python ranks them by real road time.
    t0 = time.perf_counter()
    level = "ALS" if inc["_needsAls"] else "ANY"
    units = _candidates(D, scene_pt, level, f"{level} near {inc['landmark'] or 'scene'}")
    if not units and level == "ALS":
        level = "ANY"
        units = _candidates(D, scene_pt, level, "no ALS free, widening to any unit")
    if not units:
        if inc["phase"] != "QUEUED":
            waiting = sum(1 for i in _INCIDENTS.values() if i.get("phase") == "QUEUED")
            inc.update(phase="QUEUED", queuedAt=time.time())
            _step(inc, "All ambulances busy: call queued", "java", (time.perf_counter() - t0) * 1000,
                  f"{waiting} other call(s) waiting; the most severe goes first when a unit is free")
            _INCIDENTS[inc_id] = inc
        return inc
    if inc["phase"] == "QUEUED":
        _step(inc, f"Unit free after {_real_minutes(time.time() - inc['queuedAt']):.0f} min in the queue", "java",
              0.0, "the most severe waiting call is dispatched first")
    cand = [{"unitId": u.get_unit_id(), "lat": u.get_lat(), "lon": u.get_lon(), "level": u.get_level()}
            for u in units]
    to_scene = _drive_seconds(scene_pt[0], scene_pt[1],
                              [{"id": c["unitId"], "lat": c["lat"], "lon": c["lon"]} for c in cand], True,
                              f"road time from {len(cand)} units to the scene")
    best = None
    for c in cand:
        secs = to_scene.get(c["unitId"])
        if secs is None:
            continue
        eta = TURNOUT_MINUTES + secs * TRAFFIC_FACTOR / 60.0
        if best is None or eta < best[1]:
            best = (c, eta)
    if best is None:
        raise RuntimeError("No ambulance can reach the scene by road")
    unit, eta_scene = best
    route_scene = _road_route((unit["lat"], unit["lon"]), scene_pt, f"{unit['unitId']} to the scene")
    _step(inc, f"Ambulance {unit['unitId']} ({unit['level']}) chosen, ETA {eta_scene:.0f} min", "java",
          (time.perf_counter() - t0) * 1000, f"{len(cand)} candidates from 108 Dispatch, ranked by road time")

    # 2. Hospital: .NET hospital network offers beds, Python ranks by transport time and capability.
    #    Critical patients (severity 4-5) need ICU; the rest an emergency-department bed.
    #    A transfer never goes back to the hospital that asked for it.
    t0 = time.perf_counter()
    needs_icu = severity >= 4
    ranked, offered, load = _rank_hospitals(inc, H, scene_pt)
    _score, eta_hosp, h = ranked[0]
    route_hosp = _road_route(scene_pt, (h["lat"], h["lon"]), f"scene to {h['name']}")
    alternatives = [{"name": r[2]["name"], "eta": round(r[1], 1), "icu": r[2]["icu"]} for r in ranked[1:4]]
    _step(inc, f"{h['name']} selected, transport {eta_hosp:.0f} min", "dotnet",
          (time.perf_counter() - t0) * 1000,
          f"{offered} hospitals with {category} capacity; trauma level {h['level']}, ICU free {h['icu']}"
          + (f", {load[h['id']]} already inbound" if load.get(h["id"]) else ""))

    # 3. Commit: Java assigns the unit, .NET holds the bed and alerts the emergency department.
    patient = f"{inc['summary'] or category} (sev {severity})"
    ticket, ms = _timed(lambda: _call("java", "AmbulanceDispatch.assign_unit", D.assign_unit, unit["unitId"], inc_id,
                                      h["name"], detail=f"{unit['unitId']} -> {inc_id}"))
    _step(inc, f"Dispatch ticket {ticket} issued", "java", ms, "108 Dispatch marked the unit EN_ROUTE")
    icu = needs_icu and h["icu"] > 0  # ICU full everywhere: the emergency department takes them
    rsv, ms = _timed(lambda: _call("dotnet", "HospitalRegistry.reserve_bed", H.reserve_bed, h["id"], inc_id,
                                   category, patient, icu, detail=f"{h['name']} {'ICU' if icu else 'emergency'} bed"))
    _step(inc, f"{'ICU' if rsv.startswith('ICU') else 'Emergency'} bed {rsv} held", "dotnet", ms,
          h["name"] + ("" if icu or not needs_icu else " (no ICU bed free in the district)"))

    # 4. Green corridor: the Node.js traffic system holds the signals on both legs green. Dispatch never
    #    depends on it: if the traffic system is down, the ambulance simply goes without a corridor.
    corridor = {"signals": 0, "savedMin": 0.0, "note": ""}
    try:
        T = _traffic()
        raw, ms = _timed(lambda: _call(
            "node", "TrafficSignals.plan_corridor", T.plan_corridor, unit["unitId"], inc_id,
            json.dumps(route_scene), json.dumps(route_hosp), round(max(0.0, eta_scene - TURNOUT_MINUTES) * 60),
            round(eta_hosp * 60), detail=f"{unit['unitId']} scene + hospital legs"))
        plan = json.loads(raw)
        eta_scene -= plan["scene"]["savedSec"] / 60.0
        eta_hosp -= plan["hospital"]["savedSec"] / 60.0
        n = plan["scene"]["count"] + plan["hospital"]["count"]
        saved_sec = plan["scene"]["savedSec"] + plan["hospital"]["savedSec"]
        saved = int(saved_sec / 6 + 0.5) / 10  # minutes, rounded half-up like the traffic system's own totals
        corridor = {"signals": n, "savedMin": saved, "note": plan.get("assumptions", ""),
                    "sceneSignals": plan["scene"]["count"], "hospitalSignals": plan["hospital"]["count"],
                    "sceneSavedSec": plan["scene"]["savedSec"], "hospitalSavedSec": plan["hospital"]["savedSec"]}
        _step(inc, f"Green corridor: {n} signals held green, {saved:.1f} min saved", "node", ms,
              f"Traffic system (Node.js); assumes {plan.get('assumptions', '')}")
    except Exception as e:  # noqa: BLE001
        _step(inc, "Green corridor unavailable, driving without it", "node", 0.0, str(e)[:120])
    now = time.time()
    to_go = eta_scene + SCENE_MINUTES + eta_hosp
    total = _real_minutes(now - inc["createdAt"]) + to_go  # the golden hour counts from the call, queue included
    units_needed = 2 if severity >= 4 else 0
    alert, ms = _timed(lambda: _call("dotnet", "HospitalRegistry.pre_alert", H.pre_alert, rsv, int(round(to_go)),
                                     inc["bloodGroup"] if inc["bloodGroup"] != "unknown" else "O-", units_needed,
                                     detail=f"ETA {to_go:.0f} min"))
    _step(inc, "Emergency department pre-alerted", "dotnet", ms, alert)

    inc.update({
        "phase": "EN_ROUTE", "unitId": unit["unitId"], "unitLevel": unit["level"], "ticket": ticket,
        "hospitalId": h["id"], "hospitalName": h["name"], "hospitalLat": h["lat"], "hospitalLon": h["lon"],
        "reservation": rsv, "alert": alert, "alternatives": alternatives,
        "etaSceneMin": round(eta_scene, 1), "etaHospitalMin": round(eta_hosp, 1), "projectedTotalMin": round(total, 1),
        "withinGoldenHour": total <= GOLDEN_HOUR_MIN,
        "routeToScene": route_scene, "routeToHospital": route_hosp,
        "_cumScene": _cumulative(route_scene), "_cumHosp": _cumulative(route_hosp),
        "legStart": now, "legEnd": now + _wall_seconds(eta_scene), "lastGps": now, "corridor": corridor,
    })
    _INCIDENTS[inc_id] = inc
    _start_corridor_leg(inc, "scene")
    return inc


def _start_corridor_leg(inc: dict, leg: str) -> None:
    if not inc.get("corridor", {}).get("signals"):
        return
    try:
        T = _traffic()
        _call("node", "TrafficSignals.start_leg", T.start_leg, inc["unitId"], leg, inc["legStart"], inc["legEnd"],
              CORRIDOR_LEAD_SIM_SEC / SIM_SPEED, detail=f"{inc['unitId']} green wave, {leg} leg")
    except Exception:  # noqa: BLE001 - the corridor is a bonus, never a blocker
        pass


def _end_corridor(inc: dict) -> None:
    if not inc.get("corridor", {}).get("signals"):
        return
    try:
        _call("node", "TrafficSignals.end_corridor", _traffic().end_corridor, inc["unitId"],
              detail=f"{inc['unitId']} signals back to normal")
    except Exception:  # noqa: BLE001
        pass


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
            inc.update(phase="TRANSPORTING", legStart=inc["legEnd"], leftSceneAt=inc["legEnd"],
                       legEnd=inc["legEnd"] + _wall_seconds(inc["etaHospitalMin"]))
            _call("java", "AmbulanceDispatch.update_unit", D.update_unit, inc["unitId"], inc["lat"], inc["lon"],
                  "TRANSPORTING", detail=f"{inc['unitId']} leaving scene")
            _start_corridor_leg(inc, "hospital")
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
            _end_corridor(inc)
            _QUEUE_STATE["dirty"] = True  # a unit is free: the queue gets it first
            continue
        if phase in ("EN_ROUTE", "TRANSPORTING") and now - inc["lastGps"] >= 3.0:
            pos = _unit_position(inc, now)
            if pos:
                inc["lastGps"] = now
                _call("java", "AmbulanceDispatch.update_unit", D.update_unit, inc["unitId"], pos[0], pos[1], phase,
                      kind="gps", detail=f"{inc['unitId']} GPS")
    _drain_queue(now)


_QUEUE_STATE = {"dirty": False, "next_try": 0.0}


def _drain_queue(now: float) -> None:
    """Queued calls get the next free ambulance, most severe first. Checked when a unit is released, and
    every few seconds in case one was freed some other way."""
    queued = [i for i in _INCIDENTS.values() if i.get("phase") == "QUEUED"]
    if not queued or (not _QUEUE_STATE["dirty"] and now < _QUEUE_STATE["next_try"]):
        return
    _QUEUE_STATE.update(dirty=False, next_try=now + 3.0)
    for inc in sorted(queued, key=lambda i: (-i["severity"], i["createdAt"])):
        try:
            _plan(inc)
        except Exception as e:  # noqa: BLE001 - e.g. no bed anywhere: shown on the incident card
            inc["phase"] = "FAILED"
            _step(inc, "Could not be dispatched", "python", 0.0, str(e)[:120])
            continue
        if inc["phase"] == "QUEUED":
            break  # still no unit free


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
        try:
            _CACHE["runtimes"]["node"] = _call("node", "TrafficSignals.runtime_info", _traffic().runtime_info,
                                               kind="poll")
        except Exception:  # noqa: BLE001 - traffic system offline
            _CACHE["runtimes"]["node"] = "offline"
    rt = _CACHE["runtimes"]
    if rt.get("routing", {}).get("mode", "offline") == "offline" and time.time() - _CACHE.get("routing_t", 0) > 5:
        _CACHE["routing_t"] = time.time()  # offline: look again every few seconds, not on every refresh
        try:
            rt["routing"] = _routing_where()
        except Exception:  # noqa: BLE001 - its own service is down
            rt["routing"] = {"mode": "offline", "host": ROUTING_HOST}
    return rt


def _brief(inc: dict) -> str:
    if inc.get("phase") == "QUEUED":
        return (f"{inc['id']}: {inc['summary'] or inc['category']} at {inc['landmark'] or inc['locationText']}. "
                f"All ambulances are busy: the call is queued and gets the next free unit (most severe first).")
    if inc.get("phase") == "FAILED":
        return f"{inc['id']}: could not be dispatched ({inc['steps'][-1]['detail'] if inc['steps'] else 'unknown'})."
    corridor = inc.get("corridor") or {}
    green = (f" Green corridor: {corridor['signals']} traffic signals held green, about {corridor['savedMin']} min "
             f"saved." if corridor.get("signals") else "")
    return (f"{inc['id']}: {inc['summary'] or inc['category']} at {inc['landmark'] or inc['locationText']}. "
            f"Ambulance {inc['unitId']} ({inc['unitLevel']}, ticket {inc['ticket']}) ETA {inc['etaSceneMin']} min; "
            f"patient to {inc['hospitalName']} (bed {inc['reservation']}), transport {inc['etaHospitalMin']} min; "
            f"projected arrival at hospital {inc['projectedTotalMin']} min after the call "
            f"({'inside' if inc['withinGoldenHour'] else 'OUTSIDE'} the golden hour).{green}")


def _warm_start() -> None:
    """Runs once when the gateway starts (--initMethod): has road routing load its road network and brings
    the other three systems in step with this fresh engine (no ambulance, bed or signal held for an incident
    it never saw), retrying while their gateways are still starting."""
    t0 = time.perf_counter()
    for attempt in range(1, 41):
        try:
            roads = _call("routing", "RoadRouter.warm_up", _router().warm_up, kind="poll")
            with _LOCK:
                _reset()
                _CACHE["runtimes"] = {}
                where = _runtimes()["routing"]
                _fleet(force=True)
            print(f"[warm start] road routing {where['mode']} ({where['host']}): {roads}; Java, .NET and "
                  f"Node.js systems in step after {time.perf_counter() - t0:.1f} s (attempt {attempt})", flush=True)
            return
        except Exception as e:  # noqa: BLE001 - another gateway is not up yet
            _CACHE["runtimes"] = {}
            if attempt in (1, 10, 25):
                print(f"[warm start] waiting for the other systems: {str(e).splitlines()[0][:120]}", flush=True)
            time.sleep(1.5)
    print("[warm start] gave up waiting; the first call will connect instead", flush=True)


def _reset() -> str:
    _SHIFT[0] += 1
    _TRACE.clear()  # a clean call log for the new shift; ids keep counting, so screens polling it carry on
    _PAIR_STATS.clear()
    _INCIDENTS.clear()
    _CALLS.clear()
    _PHOTOS.clear()
    _TRACK_OPENED.clear()
    _FESTIVAL_STATE["running"] = False
    _QUEUE_STATE.update(dirty=False, next_try=0.0)
    _INC_SEQ[0] = 0
    _CALL_SEQ[0] = 0
    _call("java", "AmbulanceDispatch.reset_fleet", _dispatch().reset_fleet)
    _call("dotnet", "HospitalRegistry.reset_network", _hospitals().reset_network)
    try:
        _call("node", "TrafficSignals.reset_signals", _traffic().reset_signals)
    except Exception:  # noqa: BLE001 - traffic system offline
        pass
    _CACHE["fleet_t"] = 0.0
    return json.dumps({"ok": True, "message": "New shift started: fleet, hospital beds and traffic signals reset."})


# ----------------------------------------------------------------------------------------------
# Festival night: a scripted rush of calls, more than there are ambulances. Structured data, no Gemini,
# and the same evening every time so the demo can be rehearsed.
# ----------------------------------------------------------------------------------------------
_FESTIVAL = [  # what the caller reported, where, incident type, specialty, severity, casualties, needs ALS
    ("Firecracker burst in a boy's hand outside the market", "Sector 18 Market", "fire", "burns", 4, 1, True),
    ("Car hit two people watching fireworks", "Great India Place (Sector 38A)", "road_accident", "trauma", 5, 2, True),
    ("Gas cylinder blast in a sweet shop kitchen", "Sector 27", "fire", "burns", 5, 3, True),
    ("Man collapsed with chest pain at a Diwali party", "Sector 44", "cardiac", "cardiac", 5, 1, True),
    ("Biker hit the divider on the DND Flyway", "DND Flyway (Noida end)", "road_accident", "trauma", 4, 1, True),
    ("Diya set the curtains on fire, woman burned", "Sector 30", "fire", "burns", 4, 1, True),
    ("Old man breathless in the firecracker smoke", "Sector 50", "medical", "general", 3, 1, False),
    ("Child swallowed part of a firecracker, choking", "Sector 121", "medical", "pediatric", 4, 1, True),
    ("Rocket hit a scooter rider in the face", "Botanical Garden Metro", "road_accident", "trauma", 3, 1, False),
    ("Fight outside a party, man stabbed", "Sector 104", "assault", "trauma", 4, 1, True),
    ("Pregnant woman in labour stuck in festival traffic", "Sector 76 Metro", "medical", "obstetric", 4, 1, False),
    ("Car crash on the flyover, driver trapped", "Mahamaya Flyover", "road_accident", "trauma", 5, 1, True),
    ("Elderly woman fell down the stairs during puja", "Sector 93", "fall", "neuro", 3, 1, False),
    ("Firecracker stall caught fire, two vendors burned", "Sector 15 Metro", "fire", "burns", 4, 2, True),
    ("Head-on collision on the expressway", "Noida-Greater Noida Expressway (Sector 135)", "road_accident", "trauma",
     5, 2, True),
    ("Teenager with an asthma attack in heavy smoke", "Sector 62 Metro", "medical", "pediatric", 3, 1, False),
    ("Man cannot speak, one side of his face drooping", "Sector 128", "stroke", "neuro", 4, 1, True),
    ("Balcony fire, family trapped on the fourth floor", "Sector 34 Metro", "fire", "burns", 5, 3, True),
    ("Scooter skidded on burnt firecracker paper", "Sector 61", "road_accident", "trauma", 3, 1, False),
    ("Bystander hit in the eye by a falling rocket stick", "Sector 52 Metro", "other", "general", 2, 1, False),
]
_FESTIVAL_STATE = {"running": False}


def _festival_worker(n: int, shift: int) -> None:
    rnd = random.Random(2026)
    try:
        for k in range(n):
            text, lm, kind, cat, sev, cas, als = _FESTIVAL[k % len(_FESTIVAL)]
            lat, lon = _LANDMARKS[lm]
            info = {"lat": lat + rnd.uniform(-0.004, 0.004), "lon": lon + rnd.uniform(-0.004, 0.004),
                    "category": cat, "severity": sev, "casualties": cas, "incident_type": kind, "summary": text,
                    "location_text": lm, "landmark": lm, "blood_group": "unknown", "needs_als": als,
                    "parser": "festival script"}
            with _LOCK:
                if _SHIFT[0] != shift:
                    return
                _inbound("festival", "festival call", detail=f"{text} ({lm})")
                try:
                    _advance()
                    _plan_and_dispatch(info, "festival", text)
                except Exception as e:  # noqa: BLE001 - e.g. no bed left anywhere
                    _record("python", "python", "festival call", 0.0, False, detail=str(e)[:120])
            time.sleep(rnd.uniform(0.6, 1.3))
    finally:
        if _SHIFT[0] == shift:
            _FESTIVAL_STATE["running"] = False


# ----------------------------------------------------------------------------------------------
# What the caller's phone and the family's tracking link may see: no call text, no other incidents.
# ----------------------------------------------------------------------------------------------
_TRACK_OPENED: set = set()


def _leg_minutes_left(inc: dict, now: float) -> float:
    if inc.get("phase") in ("EN_ROUTE", "ON_SCENE", "TRANSPORTING"):
        return round(_real_minutes(max(0.0, inc["legEnd"] - now)), 1)
    return 0.0


def _family_view(inc: dict, now: float) -> dict:
    pub = _public_incident(inc, now, with_routes=inc.get("phase") != "HANDED_OVER")
    keep = ("id", "phase", "category", "severity", "unitId", "unitLevel", "hospitalName", "hospitalLat",
            "hospitalLon", "lat", "lon", "unitPos", "routeToScene", "routeToHospital", "etaSceneMin",
            "etaHospitalMin", "projectedTotalMin", "withinGoldenHour", "actualTotalMin", "elapsedMin",
            "goldenHourLeftMin", "corridor", "createdAt")
    out = {k: pub.get(k) for k in keep}
    out.update(now=now, simSpeed=SIM_SPEED, minutesLeftThisLeg=_leg_minutes_left(inc, now),
               bedHeld=bool(inc.get("reservation")), hospitalAlerted=bool(inc.get("alert")),
               queuedAhead=sum(1 for i in _INCIDENTS.values() if i.get("phase") == "QUEUED"
                               and (-i["severity"], i["createdAt"]) < (-inc["severity"], inc["createdAt"])))
    return out


class GoldenHour:
    """GoldenHour command engine for AI agents. The gateway publishes this class as MCP tools
    (--mcpBaseClass goldenhour.GoldenHour); every docstring below becomes the tool's description."""

    @staticmethod
    def report_emergency(caller_message: str) -> str:
        """Handle a new emergency call. Give the caller's words exactly as spoken (English, Hindi or Hinglish).
        Understands the call, picks the fastest ambulance by real road time (108 Dispatch, Java), reserves an
        ICU bed at the best hospital (Hospital Network, .NET), holds the traffic signals on the route green
        (Traffic system, Node.js), pre-alerts the emergency department and returns the response plan as JSON."""
        _inbound("agent", "report_emergency", detail=caller_message[:80])
        info = _understand(caller_message)  # network call to Gemini: outside the lock so the map keeps moving
        with _LOCK:
            _advance()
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
        _inbound("agent", "coordinate_mass_casualty", detail=f"{casualties} x {injury_type} at {location}")
        name, (lat, lon) = _resolve_location(location)  # may ask Gemini: outside the lock
        with _LOCK:
            _advance()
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
            waiting = 0
            for inc in _INCIDENTS.values():
                if inc.get("landmark") == name and inc.get("phase") != "HANDED_OVER":
                    if inc.get("hospitalName"):
                        by_hosp[inc["hospitalName"]] = by_hosp.get(inc["hospitalName"], 0) + 1
                    elif inc.get("phase") == "QUEUED":
                        waiting += 1
            return json.dumps({"location": name, "patients_dispatched": len(plans) - waiting,
                               "patients_queued_for_next_free_ambulance": waiting, "distribution": by_hosp,
                               "plans": plans, "unserved": failures})

    @staticmethod
    def find_hospitals(location: str, injury_type: str) -> str:
        """Rank hospitals for a patient at a Noida location by road transport time, with free ICU beds and
        trauma level. Read-only, reserves nothing."""
        _inbound("agent", "find_hospitals", detail=f"{injury_type} near {location}")
        name, (lat, lon) = _resolve_location(location)  # may ask Gemini: outside the lock
        with _LOCK:
            offers = _call("dotnet", "HospitalRegistry.find_beds", _hospitals().find_beds, injury_type, "unknown", 0)
            dist = _drive_seconds(lat, lon, [{"id": o.hospital_id, "lat": o.lat, "lon": o.lon} for o in offers],
                                  False, f"road time from {name} to {len(offers)} hospitals") if offers else {}
            rows = []
            for o in offers:
                secs = dist.get(o.hospital_id)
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
            try:
                corridors = json.loads(_call("node", "TrafficSignals.stats_json", _traffic().stats_json))
            except Exception:  # noqa: BLE001 - traffic system offline
                corridors = {"status": "traffic system offline"}
            return json.dumps({
                "active_incidents": [{"id": i["id"], "phase": i["phase"], "summary": i["summary"],
                                      "unit": i["unitId"], "hospital": i["hospitalName"],
                                      "minutes_since_call": _public_incident(i, now, False)["elapsedMin"]}
                                     for i in active],
                "ambulances_available": sum(1 for u in fleet if u["status"] == "AVAILABLE"),
                "ambulances_total": len(fleet), "icu_beds_free": icu,
                "calls_waiting_for_ambulance": sum(1 for i in active if i.get("phase") == "QUEUED"),
                "completed_incidents": len(_INCIDENTS) - len(active), "green_corridors": corridors})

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
        _inbound("browser", "ControlRoom.report_call", detail=caller_message[:80])
        cid = _start_call(caller_message, "ui", lambda: _understand(caller_message))
        return json.dumps({"call": cid})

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
                "now": now, "simSpeed": SIM_SPEED,
                "incidents": [_public_incident(i, now, with_routes=i.get("phase") != "HANDED_OVER")
                              for i in _INCIDENTS.values()],
                "units": fleet, "trace": trace[-120:], "stats": stats, "runtimes": _runtimes(),
                "parser": _PARSER_STATUS, "calls": _recent_calls(now), "festival": _FESTIVAL_STATE["running"]})

    @staticmethod
    def report_voice(audio: bytes, mime_type: str, browser_transcript: str, from_phone: bool, lat: float,
                     lon: float) -> str:
        """Control-room and caller screens only: a recorded spoken call (audio bytes). Gemini listens to the
        recording; the browser's live transcript is the fallback. lat/lon is the phone's GPS (0 if unknown).
        AI agents use report_emergency with the caller's words."""
        source = "phone" if from_phone else "ui"
        data = _as_bytes(audio)
        _inbound("phone" if from_phone else "browser", "ControlRoom.report_voice",
                 detail=f"{len(data) / 1024:.0f} KB voice call" + (" (base64)" if isinstance(audio, str) else "")
                 + (" + GPS" if lat and lon else ""))
        preview = browser_transcript.strip() or "(voice call)"
        cid = _start_call(preview, source,
                          lambda: _apply_gps(_understand_voice(data, mime_type, browser_transcript), lat, lon),
                          voice=True)
        return json.dumps({"call": cid})

    @staticmethod
    def report_call_at(caller_message: str, lat: float, lon: float) -> str:
        """Caller's phone screen only: typed words plus the phone's GPS (0 if unknown). AI agents use
        report_emergency."""
        _inbound("phone", "ControlRoom.report_call_at", detail=caller_message[:70] + (" + GPS" if lat and lon else ""))
        cid = _start_call(caller_message, "phone", lambda: _apply_gps(_understand(caller_message), lat, lon))
        return json.dumps({"call": cid})

    @staticmethod
    def call_status(call_id: str) -> str:
        """Caller's phone screen only: progress of the caller's own call (e.g. CALL-004). AI agents use
        get_incident."""
        with _LOCK:
            _advance()
            c = _CALLS.get(call_id.strip().upper())
            if not c:
                return json.dumps({"error": "Unknown call"})
            out = {"call": {k: c[k] for k in ("id", "status", "error", "text")}}
            p = _PHOTOS.get(c["id"])
            if p:
                out["photo"] = {k: p[k] for k in ("status", "error", "injuries", "outcome", "n")}
            inc = _INCIDENTS.get(c.get("incident") or "")
            if inc:  # the caller's phone shows the same live map as the family's link
                out["incident"] = dict(_family_view(inc, time.time()), trackToken=inc["trackToken"],
                                       summary=inc["summary"])
            return json.dumps(out)

    @staticmethod
    def report_photo(call_id: str, image_base64: str, mime_type: str) -> str:
        """Caller's phone screen only: a photo of the scene for the caller's own call (e.g. CALL-004), as
        base64 JPEG or PNG. Gemini looks at it; what it sees can raise the patient's priority or change the
        hospital. AI agents never use this."""
        cid = call_id.strip().upper()
        try:
            image = base64.b64decode(image_base64)
        except Exception:  # noqa: BLE001
            return json.dumps({"error": "That photo could not be read."})
        if len(image) < 500:
            return json.dumps({"error": "That photo could not be read."})
        if len(image) > MAX_PHOTO_BYTES:
            return json.dumps({"error": "That photo is too large."})
        mime = mime_type if mime_type in ("image/jpeg", "image/png", "image/webp") else "image/jpeg"
        with _LOCK:
            if cid not in _CALLS:
                return json.dumps({"error": "Unknown call"})
            _inbound("phone", "ControlRoom.report_photo", detail=f"{len(image) / 1024:.0f} KB photo for {cid}")
            n = _PHOTOS.get(cid, {}).get("n", 0) + 1
            _PHOTOS[cid] = {"status": "looking", "error": "", "injuries": "", "outcome": "", "n": n}
            shift = _SHIFT[0]
        threading.Thread(target=_photo_worker, args=(cid, n, image, mime, shift), daemon=True,
                         name=f"photo-{cid}-{n}").start()
        return json.dumps({"ok": True, "n": n})

    @staticmethod
    def incident_photo(incident_id: str) -> str:
        """Control-room screen only: the photo a caller sent for one incident, as base64, for its card.
        AI agents use get_incident, which includes what Gemini saw in the photo."""
        with _LOCK:
            inc = _INCIDENTS.get(incident_id.strip().upper())
            p = inc.get("_photo") if inc else None
            if not p:
                return json.dumps({"error": "No photo for this incident"})
            _inbound("browser", "ControlRoom.incident_photo", detail=f"{inc['id']} photo")
            return json.dumps({"mime": p["mime"], "data": p["b64"]})

    @staticmethod
    def track(token: str) -> str:
        """Family tracking page only: live position and hospital for one incident, found by the private token
        in the tracking link. Shows no call details. AI agents use get_incident."""
        with _LOCK:
            token = token.strip()
            inc = next((i for i in _INCIDENTS.values() if i.get("trackToken") == token), None)
            if token not in _TRACK_OPENED:
                _TRACK_OPENED.add(token)
                _inbound("phone", "ControlRoom.track",
                         detail=f"family opened the tracking link for {inc['id']}" if inc else "unknown link")
            if not inc:
                return json.dumps({"error": "This tracking link is not valid any more."})
            _advance()
            return json.dumps(_family_view(inc, time.time()))

    @staticmethod
    def festival_night(calls: int) -> str:
        """Control-room screen only: the festival-night button. Plays a scripted rush of emergency calls,
        more than there are ambulances, to show the queue and hospital load-spreading. AI agents never use
        this."""
        n = max(1, min(40, int(calls)))
        with _LOCK:
            _inbound("browser", "ControlRoom.festival_night", detail=f"{n} calls")
            if _FESTIVAL_STATE["running"]:
                return json.dumps({"started": 0, "message": "Festival night is already running"})
            _FESTIVAL_STATE["running"] = True
            shift = _SHIFT[0]
        threading.Thread(target=_festival_worker, args=(n, shift), daemon=True, name="festival").start()
        return json.dumps({"started": n})

    @staticmethod
    def _warm_up() -> str:
        """Called by the gateway at start-up (--initMethod goldenhour.ControlRoom._warm_up), not by clients."""
        threading.Thread(target=_warm_start, daemon=True, name="warm-start").start()
        return "warming up"

    @staticmethod
    def new_shift() -> str:
        """Control-room screen only: the New shift button. AI agents use reset_simulation, and only when
        the user asks for a new shift."""
        with _LOCK:
            _inbound("browser", "ControlRoom.new_shift")
            return _reset()


class HospitalLink:
    """Called by the District Hospital Network (C#/.NET) through its generated NuGet Graft of this module:
    a hospital asks 108 to move a patient to a hospital that can treat them."""

    @staticmethod
    def request_transfer(hospital_id: str, hospital_name: str, lat: float, lon: float, specialty: str,
                         severity: int, reason: str) -> str:
        """Hospital system only: book an ALS ambulance to take a patient from hospital_id to the best other
        hospital with a free bed for specialty. Returns {"call": id} at once; the transfer is planned in the
        background. AI agents use dispatch_ambulance."""
        _inbound("dotnet", "HospitalLink.request_transfer", detail=f"{hospital_name}: {specialty} transfer")
        cat = specialty if specialty in _CATEGORIES else "general"
        info = {"lat": lat, "lon": lon, "category": cat, "severity": max(1, min(5, int(severity))),
                "casualties": 1, "incident_type": "transfer", "needs_als": True, "blood_group": "unknown",
                "summary": (reason.strip() or f"Transfer for {cat} care")[:90], "location_text": hospital_name,
                "landmark": hospital_name, "transfer_from": hospital_name, "parser": "hospital system"}
        cid = _start_call(f"{hospital_name} requests a {cat} transfer: {reason}"[:200], "hospital", lambda: info,
                          exclude_hospital=hospital_id)
        return json.dumps({"call": cid})
