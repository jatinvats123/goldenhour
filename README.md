# GoldenHour

**One emergency response across city systems that never talked to each other: Java, C#, Python and Node.js, connected with Graftcode instead of APIs.**

Built for *Build Without APIs – AI Hackathon* (EtriqAI Developers × Graftcode), Noida, 5 December 2026.

> Hackathon demo. The ambulances, hospitals and traffic signals are simulated (on real Noida roads).
> In a real emergency, call 112 or 108.

## Why

- **1,77,175 people died on India's roads in 2024**, about 20 every hour. Uttar Pradesh recorded the most deaths of any state: 24,118. (MoRTH, *Road Accidents in India 2024*, as reported by [PTI/ThePrint](https://theprint.in/economy/road-accidents-in-india-claimed-1-77-lakh-lives-in-2024/2957644/))
- Indian law names the **golden hour**: the hour after a traumatic injury when prompt care is most likely to prevent death (Motor Vehicles (Amendment) Act 2019, s. 2(12A); [PRS summary](https://prsindia.org/billtrack/the-motor-vehicles-amendment-bill-2019)).
- "Doctors point out that at least 50 per cent of the fatality can be averted if the victims are admitted to a hospital within the first one hour." ([Law Commission of India, 201st Report, ch. I](https://www.advocatekhoj.com/library/lawreports/emergencymedicalcare/1.php?STitle=Introductory))

Getting a patient to the right bed inside that hour needs the ambulance service, the hospitals and the traffic signals to act as one. In a real city those are separate systems, built by different teams in different languages, and joining them means months of REST APIs, DTOs and client code. GoldenHour joins four of them with **zero** API code.

## What it does

A call comes in (typed, **spoken in Hindi or English**, from a phone with **GPS**, or from an **AI agent**). In a few seconds:

1. **Gemini** understands the call: where, what kind of emergency, how severe, how many patients, blood group.
2. **108 Dispatch (Java)** proposes free ambulances; **Road Routing (Python)** times each one on real OpenStreetMap roads, and the engine sends the fastest, ALS for critical patients.
3. **Hospital Network (C#/.NET)** finds a hospital with the right specialty and a free **ICU or emergency bed**, reserves it and **pre-alerts** the emergency team.
4. **Traffic Signals (Node.js)** turn the signals on the route **green** just before the ambulance reaches them (green corridor).
5. The golden-hour clock tracks the projected arrival at the hospital. The **caller's phone** and a private **family tracking link** show the ambulance coming live.

It also handles:

- **Festival-night rush**: 20 calls in 20 seconds, more than there are ambulances. Calls queue, and the most severe call gets the next free unit.
- **Hospital → 108 transfers**: the C# hospital system books an ALS transfer by calling the Python engine through its generated NuGet package.
- **3D control-room map**: real Noida streets and buildings in 3D, ambulances that drive along their real routes with lights flashing, and hospitals drawn as buildings. Click an ambulance to follow it to the hospital with a chase camera. The **2D** button switches back to the flat map, and the control room falls back to it by itself if the 3D map cannot load. Phone pages stay flat.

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

Every system is a plain class in its own language: `AmbulanceDispatch` (Java), `HospitalRegistry` (C#), `TrafficSignals` (JavaScript), `RoadRouter` (Python) and `GoldenHour` / `ControlRoom` / `HospitalLink` (Python). Each runs in its own **Graftcode Gateway** container. Each gateway publishes generated packages ("Grafts") of its module to the project's registry. The other systems install those packages and call the class as if it were local.

| Caller → callee | How | Example call |
|---|---|---|
| Python → Java | pip Graft `graft-maven-dispatch108` | `AmbulanceDispatch.find_candidates(lat, lon, "ALS", 6)` |
| Python → C# | pip Graft `graft-nuget-hospitalnetwork` | `HospitalRegistry.reserve_bed(...)` |
| Python → Node.js | pip Graft `graft-npm-traffic-signals` | `TrafficSignals.plan_corridor(...)` |
| Python → Python (road routing) | pip Graft `graft-pypi-goldenhour-routing` | `RoadRouter.drive_times(lat, lon, places_json, True)` |
| C# → Python | NuGet Graft `graft.pypi.goldenhour-command` | `HospitalLink.RequestTransfer(...)` |
| Browser → Python, C#, Node.js | npm Grafts | `ControlRoom.reportVoice(...)`, `HospitalRegistry.boardJson()` |
| AI agents → Python | MCP, generated by the gateway from the docstrings | `report_emergency`, `get_situation` |

There are no REST endpoints, DTO classes, API clients or hand-written MCP schemas anywhere in the repository.

### One program or separate services: one setting

Road routing (`services/routing-python/goldenhour-routing/roadrouter.py`) is its own module. The engine calls it through its generated pip Graft, and **where it runs is configuration only**. Not one line of code differs between the two modes.

| `ROUTING_HOST` | Where road routing runs | What you see |
|---|---|---|
| `ws://routing:80/ws` (default) | Its own service: own gateway, own container (`routing`) | Header badge **Routing · Py · own service**, Vision on port 7502 |
| `inmemory` | Inside the engine's own Python process: one program, no network hop | Badge **in-process**. Stop the `routing` container and dispatch still works |

```powershell
$env:ROUTING_HOST = "inmemory"; docker compose up -d --no-deps command   # one program
docker compose stop routing                                               # routing's own service is not needed now
Remove-Item Env:ROUTING_HOST; docker compose up -d routing command        # back to separate services
```

`ROUTING_HOST` can also go in `.env`. The engine reads it once at start, through the Graft's `GraftConfig.host` (`GraftConfig.module` gives the module's folder for in-process calls). The badge is not just echoing the setting. The engine asks the routing module for its process id and host name and compares them with its own. Restarting the engine starts a new shift.

What we measured on one laptop: both modes produce identical plans (same ambulance, hospital, ETAs and route). A trivial call takes about 0.15 ms in-process against 0.4 ms over WebSocket. A real routing call takes 2–15 ms either way, because the Dijkstra search dominates. So the choice is about deployment, not speed: separate services can be scaled, restarted and owned by different teams, and one program has fewer moving parts.

Only routing switches, because it is the one part written in the same language as the engine. In-process calls into another language need a Hypertube license key (see the issues below), so Java, .NET and Node.js stay separate services.

### Graftcode features used

- **Gateway per module**, one container per language (`gg --modules ...`).
- **Generated Grafts in three ecosystems** (pip, npm, NuGet) from a project registry (`--projectKey`).
- **MCP from docstrings** (`--mcpBaseClass`): an AI agent gets the same Python methods the control room calls. Each docstring tells the agent which tool to use.
- **In-process ↔ remote switching** (`GraftConfig.host` = `inmemory` or `ws://...`): road routing runs inside the engine or as its own service, chosen by one setting (see above).
- **Graftcode Vision** (`/GV`) for every system. The runtime badges in the control room's header link to them.
- **Warm start** (`--initMethod goldenhour.ControlRoom._warm_up`). When the engine starts it has road routing load its road network and brings the Java, .NET and Node.js systems back in step. It waits for their gateways if they are still starting.
- **Stable gateway names** (`--gatewayName goldenhour-command`, ...).
- **Exceptions cross runtimes.** A Java `IllegalStateException` or a .NET `InvalidOperationException` arrives in Python as an ordinary exception with its message, and the live call log shows it.
- **Binary over a Graft.** A spoken call's WAV recording travels from the browser to Python (see the npm note below).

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

### Judges' phones (public link)

```powershell
npm --prefix web run build
docker compose --profile tunnel up -d
```

This starts two containers:

- `web`: a dependency-free static server (`web/serve.mjs`) that serves the built app and forwards exactly one WebSocket, `/gw/command`, to the Python engine.
- `tunnel`: a cloudflared quick tunnel (no account) that gives it a public `https://*.trycloudflare.com` link.

Click **Judges' phones** in the control room to see the link. The phone page asks for location and the microphone; the call appears in the control room live.

The dev server is never exposed (it listens on localhost only). The gateways only serve their own module's classes: asking the Python gateway for `os` returns `Type os not allowed`.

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

Then ask, for example: *"There's a bus accident at Sector 62 metro with 6 injured, one unconscious. Handle it."*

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
services/command-python/     Command Engine: goldenhour.py (Gemini, triage, queue, MCP tools)
services/routing-python/     Road Routing: roadrouter.py (road graph, Dijkstra, driving times and routes)
web/                         React control room, caller page, family tracking page; serve.mjs for phones
data/noida_roads.json        Noida road graph built from OpenStreetMap (tools/build_roads.py)
scripts/                     fetch-grafts.ps1 (and its NuGet helper)
```

## How the simulation works

- **Time** runs 20× faster than real time (`SIM_SPEED`). All minutes shown are real-world minutes.
- **Roads**: a graph of 2,547 junctions in Noida from OpenStreetMap, in the Road Routing module. Travel time is the road's free-flow speed × 1.35 for typical traffic, plus 1 minute turnout. The crew spends 4 minutes stabilising on scene.
- **Ambulances**: 14 units (odd numbers ALS, even BLS) at fictional stations. **Hospitals**: 7 fictional hospitals with ICU and emergency beds, specialties and blood stock.
- **Green corridors** are a model, not a measurement. Each signal within 35 m of the route is assumed to have a 50% chance of being red, with a 45-second average wait, and the saving is capped at 25% of the drive time. The control room labels these minutes "simulated".
- **Call understanding**: Gemini (`gemini-3.5-flash-lite`, then `gemini-3.1-flash-lite`) reads the text or listens to the audio. If it is slow or unavailable, offline keyword rules take over, so dispatch never blocks.

## Graftcode issues found (feedback for the Graftcode team)

| Issue | Workaround here |
|---|---|
| A Java method returning an **empty object array** fails in Gateway 1.5.2 (`Index 0 out of bounds for length 0`). | The engine asks Java for candidates only when its fleet list shows a matching free unit, and treats that error as "none". |
| The **npm SDK has no binary type**: a `Uint8Array` argument is refused (`Unsupported payload item type`). | The browser sends the WAV as base64 text; Python accepts bytes or base64. |
| MCP shows `<unsupported value>` for an **empty .NET array** (the pip Graft receives `[]` correctly). | Methods used by agents return JSON strings. |
| No npm or NuGet Graft is generated for a **Java** module, and the Maven Graft of a .NET module fails with HTTP 500. | Hospital → 108 transfers go C# → Python (NuGet Graft), and Python calls Java. |
| `--mcpBaseClass` does not limit the MCP tools: **every public method** becomes a tool. | Screen-only methods say in their docstring which agent tool to use instead. |
| The gateway runs a Python module's calls **one at a time**. | Slow work (Gemini, the festival rush) runs on background threads; calls return at once with an id to poll. |
| **In-process calls into another language** (`inmemory` from Python into Java, .NET or Node.js) need a Hypertube license key. The project key is not accepted, and we found no documented way to get one. Python → Python in-process needs none. | Only road routing (Python) can run in-process; the other systems stay separate services. |
| Inside a gateway, **in-process calls are refused for types the gateway does not host** (`Type RoadRouter not allowed`), although they work before the gateway finishes starting. `--types` cannot add them. A gateway given two Python modules fails while analysing the second (`Type list not allowed`). | In one-program mode the engine's gateway hosts a single module folder holding both files, `goldenhour.py` and `roadrouter.py`, assembled when the image is built. It publishes nothing in that mode (`--GSMU=0`). |
| A gateway hosts **one runtime**: given a Python and a Node.js module together, it picks Node.js and fails to load the Python one. | One gateway per language. |

## Credits and licences

- Road network © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, available under the Open Database Licence (ODbL). Map tiles © OpenStreetMap, used under the [tile usage policy](https://operations.osmfoundation.org/policies/tiles/).
- 3D map: [MapLibre GL JS](https://maplibre.org) (BSD-3-Clause) with vector tiles from [OpenFreeMap](https://openfreemap.org) (© OpenMapTiles, data © OpenStreetMap contributors); 3D ambulances drawn with [three.js](https://threejs.org) (MIT). Many Noida buildings have no height in OpenStreetMap, so the map gives those an estimated 9–25 m.
- Ambulance 3D model: "Ambulance" by Poly by Google, [CC-BY 3.0](https://creativecommons.org/licenses/by/3.0/), via [Poly Pizza](https://poly.pizza/m/8NOFImgkI5N) (`web/public/models/ambulance.glb`, unmodified).
- Call understanding by Google Gemini. Inter-system calls by [Graftcode](https://graftcode.com).
