# GoldenHour: demo script (2:45) and backup plan

## 15 minutes before

1. Laptop on power, Do Not Disturb on, browser zoom 100%, projector at 1920×1080 if possible.
2. `docker compose up -d`, wait about 30 s. The command engine's log shows `[warm start] ... in step`:
   `docker logs goldenhour-command-1 2>&1 | Select-String "warm start"`
3. `npm --prefix web run dev` and open http://localhost:5173. Check that **LIVE** and all four runtime badges (Java, .NET, Python, Node.js) show version numbers, and **Routing · Py** says `own service`.
4. Phones: `npm --prefix web run build`, then `docker compose --profile tunnel up -d`. Click **Judges' phones**, open the link on your own phone, and send one test call.
5. Claude Desktop: open a new chat and check that the **goldenhour** tools are listed (ask it *"What's the current situation?"*).
6. Click **● Speak** once so the browser asks for the microphone, and allow it.
7. Open the opening slides (https://claude.ai/artifact/PKYkBMbqYH1P3xmDGbuxqX) and start **Present**. The evening before, download a PDF copy from the deck's **Share › Export** menu, in case the Wi-Fi drops.
8. Click **New shift**. Close every tab except the slides and the control room.

## The run (aim for 2:45)

| Time | Show | Say (short) |
|---|---|---|
| 0:00 | Slide 1 (1,77,175) | "In 2024, 1,77,175 people died on India's roads: about 20 every hour. Uttar Pradesh, where we are, recorded the most." |
| 0:10 | Slide 2 (the golden hour) | "The Law Commission of India reports doctors saying at least half of accident deaths can be averted if the victim reaches a hospital within the first hour. That hour is lost between systems that don't talk." |
| 0:20 | Slide 3 (systems) | "108 dispatch runs on Java, hospitals on .NET, traffic signals on Node.js, our AI engine on Python. Normally: months of REST APIs. GoldenHour joins them with Graftcode, and we wrote zero." |
| 0:35 | Control room, **● Speak**, say in Hindi: *"Bhaiya jaldi aao, Sector 62 metro ke paas bus palat gayi hai, chhe log ghayal hain, ek aadmi behosh hai"*, then **■ Send** | "Gemini is listening to the actual recording." |
| 0:50 | The incident card + map + call log | "Java picked the fastest ALS ambulance by real road time. .NET reserved an ICU bed and alerted the trauma team. Node.js is turning the signals green ahead of it. Every row in this log is a direct call across languages, in milliseconds." |
| 1:15 | **Judges' phones** panel | "Your turn: open this, allow location and mic, and report an emergency in Hindi or English." (While they do it, continue.) |
| 1:30 | Claude Desktop: *"There's a fire in a sweet shop at Sector 18 market, two workers badly burned. Handle it."* | "An AI agent runs the same Python methods through MCP that Graftcode generated from the docstrings. No MCP schema written." Pink banner appears in the control room. |
| 1:55 | Judges' calls appear (pink "caller's phone · GPS" cards) | "Your call, placed by your phone's GPS. Share the family link: they see the ambulance, not the call details." |
| 2:10 | **Festival night ✦ 20 calls** | "Diwali night: 20 calls in 20 seconds, more than we have ambulances. The queue serves the most severe first, and patients are spread across hospitals." |
| 2:30 | Hospital card, **Transfer a patient out → Book ALS transfer** | "And the hospital's own C# system books a transfer by calling the Python engine directly. Four languages, one response, zero APIs." |

If time is short, skip the transfer. If a judge asks how it works, open a badge's Vision page (http://localhost:7302/GV).

## Q&A: "monolith or microservices?" (about 1 minute, rehearse it once)

Road routing runs either inside the engine's process or as its own service. One setting picks which, with zero code change.

1. Point at **Routing · Py · own service** in the header. In the call log, *Python → Routing* rows are calls to another container.
2. In a terminal (takes about 20 s; it starts a new shift):
   ```powershell
   $env:ROUTING_HOST = "inmemory"; docker compose up -d --no-deps command
   docker compose stop routing
   ```
3. The badge now says **in-process**. Click **Cardiac · 62 yr old** → **Dispatch**: same ambulance and route logic, with routing's own container stopped.
4. Say: "Same code, same calls. Graftcode decides at start whether the call stays in this process or goes over the network. We keep it separate in production so routing can scale on its own."
5. Back to normal:
   ```powershell
   Remove-Item Env:ROUTING_HOST; docker compose up -d routing command
   ```

## If something fails

| Problem | Do this |
|---|---|
| Slides do not load | Open the PDF copy. |
| Gemini slow or down | Nothing: offline keyword rules take over (the card says `rules`). Or click a sample call and **Dispatch**. |
| Microphone does not work | Click **Bus crash · Hinglish**, then **Dispatch**. |
| Venue Wi-Fi down | Use a phone hotspot. Without internet the phones, Gemini and map tiles stop; typed calls still work (rules), and the road overlay still draws. |
| Tunnel link does not open | `docker compose --profile tunnel restart tunnel` (gives a new link; reopen the panel). Otherwise skip the phones part. |
| Claude Desktop tools missing | Restart Claude Desktop; check `http://localhost:7302/mcp` is up. Otherwise skip the agent part. |
| A system shows `offline` | `docker compose restart <dispatch/hospital/traffic/routing/command>`; the engine re-syncs the others on start. |
| Everything fails | Play the backup recording (below). |

## Backup recording

Record the full run once the evening before, at 1920×1080, with your voice:

- Windows: **Win + Alt + R** (Xbox Game Bar) or the Snipping Tool's video mode.
- Save it locally (not only in the cloud), and open it in a player before the demo so it is one click away.
- Also keep screenshots of the control room mid-demo, a phone tracking page and the Vision page, for the slides or Q&A.
