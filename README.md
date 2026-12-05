# GoldenHour

**Four languages. Five systems. One emergency response. Zero API code.**

GoldenHour turns one spoken emergency call into an ambulance on the way, a hospital bed held and the traffic signals turned green, in seconds. The ambulance service runs in **Java**, the hospitals in **C#/.NET**, the traffic signals in **Node.js**, road routing and the AI engine in **Python**. They call each other's methods directly, as if they were written in the same language, and an AI agent drives the same methods through MCP. **[Graftcode](https://graftcode.com) does all of the connecting. We wrote no REST endpoints, no DTOs, no API clients and no MCP schemas.**

Built for *Build Without APIs – AI Hackathon* (EtriqAI Developers × Graftcode), Noida, 5 December 2026.

> Hackathon demo. The ambulances, hospitals and traffic signals are simulated, on real Noida roads.
> In a real emergency, call 112 or 108.

---

## Graftcode: the hero of this project

### The problem it removes

In a real city, the ambulance service, the hospitals and the traffic department are separate systems, built by different teams in different languages. Making them work as one normally means, for **every** connection between two of them:

- a REST controller and routes on one side,
- DTO classes and an OpenAPI spec for the data,
- a hand-written API client in the other language,
- and, for AI agents, an MCP server with a schema for every tool.

GoldenHour has **12 connections** between its systems (see the [architecture](#architecture)). Building all of that by hand would be most of the project. With Graftcode it is none of it.

### What we wrote instead: plain classes

**1. The ambulance service is a normal Java class.** No annotations, no controller.

```java
// services/dispatch-java/src/dispatch108/AmbulanceDispatch.java
public class AmbulanceDispatch {
    /** Available units closest to a point (straight-line), best first. */
    public static Ambulance[] findCandidates(double lat, double lon, String requiredLevel, int maxResults) { ... }
    public static String assignUnit(String unitId, String incidentId, String destination) { ... }
}
```

**2. Python calls it like a Python function.** It installs the package Graftcode generated from the Java class (a *Graft*) with pip, points it at the Java gateway and calls the method.

```python
# services/command-python/goldenhour-command/goldenhour.py (simplified)
from graft_maven_dispatch108.graft_config import GraftConfig
GraftConfig.host = "ws://dispatch:80/ws"                 # where the Java gateway runs
from graft_maven_dispatch108.dispatch108.ambulance_dispatch import AmbulanceDispatch

units = AmbulanceDispatch.find_candidates(lat, lon, "ALS", 6)   # runs in Java, returns to Python
```

**3. The other direction works too.** The C# hospital system calls the Python engine through a NuGet Graft:

```csharp
// services/hospital-dotnet/HospitalNetwork/HospitalRegistry.cs
using GoldenHourEngine = graft.pypi.goldenhour;
var answer = GoldenHourEngine.HospitalLink.RequestTransfer(h.Id, h.Name, h.Lat, h.Lon, specialty, severity, reason);
```

**4. So does the browser.** The React control room installs npm Grafts and calls Python, C# and Node.js directly. No call to any system goes through `fetch()`; the app's only `fetch()` asks the local tunnel for its public link.

```ts
// web/src/graft.ts
import { ControlRoom } from "@graft/pypi-goldenhour-command";
import { HospitalRegistry } from "@graft/nuget-hospitalnetwork";
ControlRoom.reportVoice(wavBase64, "audio/wav", transcript, fromPhone, lat, lon);
```

**5. AI agents get MCP tools from the docstrings.** The gateway turns each public method into an MCP tool and uses its docstring as the tool's description. This docstring *is* the tool definition Claude reads:

```python
def report_emergency(caller_message: str) -> str:
    """Handle a new emergency call. Give the caller's words exactly as spoken (English, Hindi or Hinglish).
    Understands the call, picks the fastest ambulance by real road time (108 Dispatch, Java), reserves an
    ICU bed at the best hospital (Hospital Network, .NET), holds the traffic signals on the route green
    (Traffic system, Node.js), pre-alerts the emergency department and returns the response plan as JSON."""
```

### How it works, step by step

1. Each system is a plain class in its own language, hosted by its own **Graftcode Gateway** (one Docker container per system).
2. The gateway reads the class and publishes generated packages of it, **Grafts**, to our Graftcode project registry: pip, npm and NuGet.
3. Every other system installs the Graft it needs, like any library.
4. When code calls a method on that package, the Graft sends the call over a WebSocket to the gateway that hosts the class.
5. The gateway runs the real method in its own runtime (JVM, .NET, Node.js or Python) and sends the result back. Exceptions come back too, as ordinary exceptions.
6. The same gateway also serves an **MCP endpoint**, so an AI agent can call the same methods as tools.

One emergency call, end to end:

```mermaid
sequenceDiagram
  participant B as Browser (TypeScript)
  participant P as Command Engine (Python)
  participant G as Gemini
  participant J as 108 Dispatch (Java)
  participant R as Road Routing (Python)
  participant N as Hospital Network (C#)
  participant T as Traffic Signals (Node.js)
  B->>P: ControlRoom.reportVoice(...)  [npm Graft]
  P->>G: understand the call
  P->>J: AmbulanceDispatch.find_candidates(...)  [pip Graft]
  P->>R: RoadRouter.drive_times(...)  [pip Graft]
  P->>J: AmbulanceDispatch.assign_unit(...)
  P->>N: HospitalRegistry.find_beds(...) / reserve_bed(...) / pre_alert(...)  [pip Graft]
  P->>T: TrafficSignals.plan_corridor(...)  [pip Graft]
  P-->>B: the plan, live on the map
```

Every one of these calls appears live in the control room's **Live Graftcode calls** log, with the caller's and callee's languages and the time each call took (usually a few milliseconds).

### Every Graftcode feature we use

| Feature | Where in GoldenHour |
|---|---|
| **Gateway per module** (`gg --modules ...`) | One container per system: Java, .NET, Node.js and two Python gateways |
| **Generated Grafts in three ecosystems** (`--projectKey`) | pip Grafts in the Python engine, npm Grafts in the browser, a NuGet Graft in the C# hospital system |
| **MCP from docstrings** (`--mcpBaseClass`) | Claude Desktop and Codex drive the engine. Each docstring tells the agent which tool to use |
| **In-process ↔ remote switching** (`GraftConfig.host` = `inmemory` or `ws://...`) | Road routing runs inside the engine or as its own service, chosen by one setting ([details](#one-program-or-separate-services-one-setting)) |
| **Graftcode Vision** (`/GV`) | Every system has a live dashboard; the runtime badges in the control room's header link to them |
| **Warm start** (`--initMethod`) | On start, the engine loads the road network and brings the Java, .NET and Node.js systems back in step |
| **Stable gateway names** (`--gatewayName`) | `goldenhour-command`, `goldenhour-dispatch108`, `goldenhour-hospitals`, ... |
| **Exceptions across runtimes** | A Java `IllegalStateException` or a .NET `InvalidOperationException` arrives in Python as an ordinary exception, shown in the call log |
| **Binary data over a Graft** | A spoken call's WAV recording travels from the browser to Python |

What this added up to: **0 REST endpoints, 0 DTO classes, 0 API clients, 0 hand-written MCP schemas** in the whole repository.

---

## Why GoldenHour

- **1,77,175 people died on India's roads in 2024**, about 20 every hour. Uttar Pradesh, home to Noida, recorded the most deaths of any state: 24,118. (MoRTH, *Road Accidents in India 2024*, as reported by [PTI/ThePrint](https://theprint.in/economy/road-accidents-in-india-claimed-1-77-lakh-lives-in-2024/2957644/))
- Indian law names the **golden hour**: the hour after a traumatic injury when prompt care is most likely to prevent death (Motor Vehicles (Amendment) Act 2019, s. 2(12A); [PRS summary](https://prsindia.org/billtrack/the-motor-vehicles-amendment-bill-2019)).
- "Doctors point out that at least 50 per cent of the fatality can be averted if the victims are admitted to a hospital within the first one hour." ([Law Commission of India, 201st Report, ch. I](https://www.advocatekhoj.com/library/lawreports/emergencymedicalcare/1.php?STitle=Introductory))

Getting a patient to the right bed inside that hour needs the ambulance service, the hospitals and the traffic signals to act as one. GoldenHour makes them act as one without rebuilding any of them.

## Features

### A call comes in, any way

- **Typed** in the control room, or picked from sample calls (bus crash in Hinglish, shop fire, cardiac, expressway bike crash).
- **Spoken in Hindi or English.** Press Speak: the browser records the caller, **Gemini listens to the recording**, and a live transcript in Hindi or English is shown and used as a fallback.
- **From the caller's phone** (`/report`). It shares the phone's **GPS**, so the ambulance goes to the exact spot. Judges open it by scanning the **QR code** behind the control room's **Judges' phones** button.
- **From an AI agent** (Claude Desktop, Codex) through MCP: *"There's a fire in a sweet shop at Sector 18 market, two workers badly burned. Handle it."* While an agent is working, a banner in the control room says so.

### The response, in seconds

1. **Gemini understands the call**: where, what kind of emergency, how severe (1–5), how many patients, blood group. If Gemini is slow or unavailable, offline keyword rules take over, so dispatch never waits.
2. **108 Dispatch (Java)** proposes free ambulances. **Road Routing (Python)** times each one on real OpenStreetMap roads, and the engine sends the fastest. Critical patients get an **ALS** (advanced life support) unit.
3. **Hospital Network (C#)** finds a hospital with the right specialty (burns, cardiac, neuro, pediatric, ...) and a free **ICU or emergency bed**, **reserves** it, **pre-alerts** the emergency team and sets aside **matching blood**.
4. **Traffic Signals (Node.js)** hold the signals on the route **green** just before the ambulance reaches them: a green corridor.
5. The **golden-hour clock** projects when the patient reaches the hospital, split into *to scene · on scene · to hospital*.

### Following it live

- **Incident cards** that read at a glance: severity, what happened, where the ambulance is, the golden-hour bar, the ambulance, the hospital and the signals held green. Click a card to see **what each system did**, step by step, with timings.
- **3D control-room map**: real Noida streets and buildings in 3D, ambulances driving their real routes with lights flashing, hospitals drawn as buildings. Click an ambulance to follow it with a **chase camera**. If the map cannot load, the control room says why and offers **Reload map**.
- **Caller's phone**: after the call, the phone shows the ambulance coming, its arrival time and the golden-hour bar, on a map.
- **Scene photo**: the caller can send a photo from the phone. **Gemini looks at it**, and what it sees can **raise the priority** (for example a basic unit becomes ALS) or **change the hospital** (a burns case goes to the burns unit, and an ambulance already on its way is diverted). A photo can never lower the priority.
- **Family tracking link** (`/track/<token>`): a private link that shows only the ambulance's position and the hospital, no call details.

### Bigger situations

- **Festival-night rush**: one button plays 20 calls in about 20 seconds, more than there are ambulances. Calls queue, and the most severe call gets the next free unit.
- **Mass-casualty incidents**: an AI agent can coordinate a bus crash or a building fire: one ambulance per critical patient, patients spread across hospitals so no emergency department is overwhelmed.
- **Hospital → 108 transfers**: a hospital books an ALS transfer to a better-suited hospital. The **C# hospital system calls the Python engine** through its NuGet Graft.
- **Hospital bed board**: live ICU and emergency beds for 7 hospitals. The − and + buttons stand in for hospital staff updating their beds; a full hospital is skipped automatically.
- **Click the map to dispatch** an ambulance to an exact spot.

### Seeing Graftcode at work

- **Live Graftcode calls**: every cross-language call as it happens (Python → Java, Python → .NET, Python → Node.js, Browser → Python, .NET → Python, ...), with call counts and average times.
- **How it works** page: the systems, their languages, the Grafts between them and live call counts.
- **Runtime badges** in the header show each system's live runtime version (Java 21, .NET 8, Python 3.12, Node.js 22) and open its Graftcode Vision dashboard.
- **New shift** resets the fleet, the beds and the incidents.

## Architecture

```mermaid
flowchart LR
  subgraph Screens["TypeScript (React)"]
    CR["Control room"]
    PH["Caller's phone<br/>/report"]
    FT["Family link<br/>/track/&lt;token&gt;"]
  end
  subgraph Agents["AI agents"]
    CD["Claude Desktop"]
    CX["Codex"]
  end
  PY["GoldenHour Command Engine<br/>Python 3.12"]
  JV["108 Dispatch<br/>Java 21"]
  NET["Hospital Network<br/>C# / .NET 8"]
  ND["Traffic Signals<br/>Node.js 22"]
  RT["Road Routing<br/>Python 3.12"]
  GM(["Gemini"])

  CR -- "npm Graft" --> PY
  CR -- "npm Graft" --> NET
  CR -- "npm Graft" --> ND
  PH -- "npm Graft" --> PY
  FT -- "npm Graft" --> PY
  CD -- "MCP (generated)" --> PY
  CX -- "MCP (generated)" --> PY
  PY -- "pip Graft" --> JV
  PY -- "pip Graft" --> NET
  PY -- "pip Graft" --> ND
  PY -- "pip Graft<br/>in-process or its own service" --> RT
  NET -- "NuGet Graft<br/>(transfers)" --> PY
  PY --> GM
```

Every system is a plain class in its own language: `AmbulanceDispatch` (Java), `HospitalRegistry` (C#), `TrafficSignals` (JavaScript), `RoadRouter` (Python) and `GoldenHour` / `ControlRoom` / `HospitalLink` (Python).

| Caller → callee | How | Example call |
|---|---|---|
| Python → Java | pip Graft `graft-maven-dispatch108` | `AmbulanceDispatch.find_candidates(lat, lon, "ALS", 6)` |
| Python → C# | pip Graft `graft-nuget-hospitalnetwork` | `HospitalRegistry.reserve_bed(...)` |
| Python → Node.js | pip Graft `graft-npm-traffic-signals` | `TrafficSignals.plan_corridor(...)` |
| Python → Python (road routing) | pip Graft `graft-pypi-goldenhour-routing` | `RoadRouter.drive_times(lat, lon, places_json, True)` |
| C# → Python | NuGet Graft `graft.pypi.goldenhour-command` | `HospitalLink.RequestTransfer(...)` |
| Browser → Python, C#, Node.js | npm Grafts | `ControlRoom.reportVoice(...)`, `HospitalRegistry.boardJson()` |
| AI agents → Python | MCP, generated by the gateway from the docstrings | `report_emergency`, `get_situation`, `coordinate_mass_casualty` |

The engine's classes split by who calls them: `GoldenHour` holds the AI agents' tools, `ControlRoom` the screens' calls, and `HospitalLink` the C# hospital system's calls.

### One program or separate services: one setting

Road routing (`services/routing-python/goldenhour-routing/roadrouter.py`) is its own module. The engine calls it through its generated pip Graft, and **where it runs is configuration only**. Not one line of code differs between the two modes.

| `ROUTING_HOST` | Where road routing runs | What you see |
|---|---|---|
| `ws://routing:80/ws` (default) | Its own service: own gateway, own container (`routing`) | Header badge **Routing · own service**, Vision on port 7502 |
| `inmemory` | Inside the engine's own Python process: one program, no network hop | Badge **in-process**. Stop the `routing` container and dispatch still works |

```powershell
$env:ROUTING_HOST = "inmemory"; docker compose up -d --no-deps command   # one program
docker compose stop routing                                               # routing's own service is not needed now
Remove-Item Env:ROUTING_HOST; docker compose up -d routing command        # back to separate services
```

The badge is not just echoing the setting: the engine asks the routing module for its process id and host name and compares them with its own. Both modes produce identical plans. A trivial call takes about 0.15 ms in-process against 0.4 ms over WebSocket; a real routing call takes 2–15 ms either way, because the road search dominates. So the choice is about deployment, not speed.

Only routing switches, because it is written in the same language as the engine. In-process calls into another language need a Hypertube licence key (see the issues below), so Java, .NET and Node.js stay separate services.

## Run it

Requirements: Docker Desktop, Node.js 22, a [Graftcode](https://portal.graftcode.com) project key and a [Gemini API key](https://aistudio.google.com/apikey) (the free tier is enough).

```powershell
copy .env.example .env        # then fill in GC_PROJECT_KEY, GRAFT_REGISTRY, GEMINI_API_KEY
docker compose up -d --build  # Java, .NET, Node.js and two Python gateways
npm --prefix web install
npm --prefix web run dev      # control room: http://localhost:5173
```

Every port is bound to `127.0.0.1`, so nothing is reachable from a shared Wi-Fi.

| System | Graft (WebSocket) | Vision / MCP |
|---|---|---|
| 108 Dispatch (Java) | `ws://localhost:7101/ws` | http://localhost:7102/GV |
| Hospital Network (.NET) | `ws://localhost:7201/ws` | http://localhost:7202/GV |
| Command Engine (Python) | `ws://localhost:7301/ws` | http://localhost:7302/GV, MCP `http://localhost:7302/mcp` |
| Traffic Signals (Node.js) | `ws://localhost:7401/ws` | http://localhost:7402/GV |
| Road Routing (Python) | `ws://localhost:7501/ws` | http://localhost:7502/GV, MCP `http://localhost:7502/mcp` |

### Public link (judges' phones and the full control room)

```powershell
npm --prefix web run build
docker compose --profile tunnel up -d
```

This starts two more containers:

- `web`: a dependency-free static server (`web/serve.mjs`). It serves the built app and forwards the browser's three Graft connections: `/gw/command` (Python), `/gw/hospital` (.NET) and `/gw/traffic` (Node.js). Nothing else is reachable: not the dev server, the Java gateway or MCP.
- `tunnel`: a cloudflared quick tunnel (no account needed) that gives it a public `https://*.trycloudflare.com` link.

The public link opens the full control room; add `/report` for the caller's phone page. **Judges' phones** in the control room shows the link and its QR code. The gateways only serve their own module's classes: asking the Python gateway for `os` returns `Type os not allowed`.

A quick-tunnel link changes whenever the tunnel restarts. On judging day, `scripts/watch-link.ps1` checks the link every 3 minutes; if it dies, it restarts the tunnel, copies the new link to the clipboard and shows a Windows notification.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\watch-link.ps1
```

### AI agents (MCP)

Claude Desktop, in `claude_desktop_config.json` (on Windows `npx` runs through `cmd /c`):

```json
{ "mcpServers": { "goldenhour": { "command": "cmd", "args": ["/c", "npx", "-y", "mcp-remote", "http://localhost:7302/mcp"] } } }
```

Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.goldenhour]
command = "npx"
args = ["-y", "mcp-remote", "http://localhost:7302/mcp"]
```

Restart Claude Desktop after editing its config (Docker must already be running), then ask, for example: *"Using the GoldenHour tools: there's a bus accident at Sector 62 metro with 6 injured, one unconscious. Handle it."*

### Updating the Grafts

The repository already contains the packages each system uses (`services/command-python/grafts`, `services/hospital-dotnet/HospitalNetwork/grafts`, `web/grafts`). After you change a module's public methods, restart its gateway, then:

```powershell
.\scripts\fetch-grafts.ps1 -Check   # compares the registry's packages with the repository's
.\scripts\fetch-grafts.ps1          # downloads them (then rebuild, and npm --prefix web install)
```

## Repository

```
services/dispatch-java/      108 Dispatch: AmbulanceDispatch.java (fleet of 14, ALS/BLS)
services/hospital-dotnet/    Hospital Network: HospitalRegistry.cs (7 hospitals, ICU/ED beds, blood, transfers)
services/traffic-node/       Traffic Signals: index.js (267 junctions from OpenStreetMap, green corridors)
services/command-python/     Command Engine: goldenhour.py (Gemini, triage, queue, photos, MCP tools)
services/routing-python/     Road Routing: roadrouter.py (road graph, Dijkstra, driving times and routes)
web/                         React control room, caller page, family tracking page; serve.mjs for the public link
data/noida_roads.json        Noida road graph built from OpenStreetMap (tools/build_roads.py)
scripts/                     fetch-grafts.ps1 (and its NuGet helper), watch-link.ps1
```

## How the simulation works

- **Time** runs 20× faster than real time (`SIM_SPEED`). All minutes shown are real-world minutes.
- **Roads**: a graph of 2,547 junctions in Noida from OpenStreetMap, in the Road Routing module. Travel time is the road's free-flow speed × 1.35 for typical traffic, plus 1 minute turnout. The crew spends 4 minutes stabilising on scene.
- **Ambulances**: 14 units (odd numbers ALS, even BLS) at fictional stations. **Hospitals**: 7 fictional hospitals with ICU and emergency beds, specialties and blood stock.
- **Green corridors** are a model, not a measurement. Each signal within 35 m of the route is assumed to have a 50% chance of being red, with a 45-second average wait, and the saving is capped at 25% of the drive time. The control room labels these minutes "simulated".
- **Call understanding**: Gemini (`gemini-3.5-flash-lite`, then `gemini-3.1-flash-lite`) reads the text, listens to the audio or looks at the photo. If it is slow or unavailable, offline keyword rules take over, so dispatch never blocks.

## Graftcode issues found (feedback for the Graftcode team)

| Issue | Workaround here |
|---|---|
| A Java method returning an **empty object array** fails in Gateway 1.5.2 (`Index 0 out of bounds for length 0`). | The engine asks Java for candidates only when its fleet list shows a matching free unit, and treats that error as "none". |
| The **npm SDK has no binary type**: a `Uint8Array` argument is refused (`Unsupported payload item type`). | The browser sends the WAV as base64 text; Python accepts bytes or base64. |
| MCP shows `<unsupported value>` for an **empty .NET array** (the pip Graft receives `[]` correctly). | Methods used by agents return JSON strings. |
| No npm or NuGet Graft is generated for a **Java** module, and the Maven Graft of a .NET module fails with HTTP 500. | Hospital → 108 transfers go C# → Python (NuGet Graft), and Python calls Java. |
| `--mcpBaseClass` does not limit the MCP tools: **every public method** becomes a tool. | Screen-only methods say in their docstring which agent tool to use instead. |
| The gateway runs a Python module's calls **one at a time**. | Slow work (Gemini, the festival rush) runs on background threads; calls return at once with an id to poll. |
| **In-process calls into another language** (`inmemory` from Python into Java, .NET or Node.js) need a Hypertube licence key. The project key is not accepted, and we found no documented way to get one. Python → Python in-process needs none. | Only road routing (Python) can run in-process; the other systems stay separate services. |
| Inside a gateway, **in-process calls are refused for types the gateway does not host** (`Type RoadRouter not allowed`), although they work before the gateway finishes starting. `--types` cannot add them. A gateway given two Python modules fails while analysing the second (`Type list not allowed`). | In one-program mode the engine's gateway hosts a single module folder holding both files, `goldenhour.py` and `roadrouter.py`, assembled when the image is built. It publishes nothing in that mode (`--GSMU=0`). |
| A gateway hosts **one runtime**: given a Python and a Node.js module together, it picks Node.js and fails to load the Python one. | One gateway per language. |

## Credits and licences

- Road network © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, available under the Open Database Licence (ODbL). Map tiles © OpenStreetMap, used under the [tile usage policy](https://operations.osmfoundation.org/policies/tiles/).
- 3D map: [MapLibre GL JS](https://maplibre.org) (BSD-3-Clause) with vector tiles from [OpenFreeMap](https://openfreemap.org) (© OpenMapTiles, data © OpenStreetMap contributors); 3D ambulances drawn with [three.js](https://threejs.org) (MIT). Many Noida buildings have no height in OpenStreetMap, so the map gives those an estimated 9–25 m.
- Ambulance 3D model: "Ambulance" by Poly by Google, [CC-BY 3.0](https://creativecommons.org/licenses/by/3.0/), via [Poly Pizza](https://poly.pizza/m/8NOFImgkI5N) (`web/public/models/ambulance.glb`, unmodified).
- Call understanding by Google Gemini. Inter-system calls by [Graftcode](https://graftcode.com).
