// How it works: every system as a box, every Graftcode call path as an arrow, with live call counts from the
// engine. An arrow lights up while calls cross it. Road routing is drawn where it really runs right now.
import { useRef, type ReactNode } from "react";
import type { Snapshot } from "./types";
import { VISION_PORT, routingPlace, shortVersion, visionUrl } from "./systems";

// The diagram's own coordinate space; the boxes and arrows scale with the page.
const W = 1200, H = 560;

interface Box { x: number; y: number; w: number; hh: number }
const BOX: Record<string, Box> = {
  browser: { x: 140, y: 95, w: 220, hh: 40 },
  phone: { x: 140, y: 265, w: 220, hh: 40 },
  agent: { x: 140, y: 435, w: 220, hh: 40 },
  gemini: { x: 570, y: 55, w: 220, hh: 32 },
  engine: { x: 570, y: 285, w: 280, hh: 62 },
  java: { x: 1050, y: 70, w: 240, hh: 40 },
  dotnet: { x: 1050, y: 205, w: 240, hh: 40 },
  node: { x: 1050, y: 340, w: 240, hh: 40 },
  routing: { x: 1050, y: 475, w: 240, hh: 40 },
};

interface Edge { key: string; from: string; to: string; via: string; ext?: boolean; off?: number; inbound?: boolean }
const EDGES: Edge[] = [
  { key: "browser->python", from: "browser", to: "engine", via: "npm Graft", inbound: true },
  { key: "phone->python", from: "phone", to: "engine", via: "npm Graft", inbound: true },
  { key: "agent->python", from: "agent", to: "engine", via: "MCP", inbound: true },
  { key: "python->gemini", from: "engine", to: "gemini", via: "Gemini API", ext: true },
  { key: "python->java", from: "engine", to: "java", via: "pip Graft" },
  { key: "python->dotnet", from: "engine", to: "dotnet", via: "pip Graft", off: 9 },
  { key: "dotnet->python", from: "dotnet", to: "engine", via: "NuGet Graft, transfers", off: 9, inbound: true },
  { key: "python->node", from: "engine", to: "node", via: "pip Graft" },
  { key: "python->routing", from: "engine", to: "routing", via: "pip Graft" },
];

const pct = (v: number, of: number) => `${(v / of) * 100}%`;

/** Where a line from a to b leaves box a (or enters box b): its side for mostly-horizontal lines, else top/bottom. */
function rim(b: Box, dx: number, dy: number) {
  const half = b.w / 2;
  const tx = dx === 0 ? Infinity : half / Math.abs(dx);
  const ty = dy === 0 ? Infinity : b.hh / Math.abs(dy);
  return Math.min(tx, ty);
}

// The four services on the right fan out from the engine. Their arrows start bunched together, so their
// arrowheads and labels sit nearer the service, where the arrows are apart.
const FAN = new Set(["java", "dotnet", "node", "routing"]);

function geometry(e: Edge) {
  const a = BOX[e.from], b = BOX[e.to];
  let x1 = a.x, y1 = a.y, x2 = b.x, y2 = b.y;
  const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
  if (e.off) { const nx = -dy / len, ny = dx / len; x1 += nx * e.off; y1 += ny * e.off; x2 += nx * e.off; y2 += ny * e.off; }
  // The visible stretch between the two boxes: the arrowhead sits on it, the label just beside it.
  const at = FAN.has(e.to) ? 0.6 : FAN.has(e.from) ? 0.4 : 0.5;
  const t0 = rim(a, dx, dy), t1 = 1 - rim(b, dx, dy), tm = t0 + (t1 - t0) * at;
  const sx = x1 + dx * t0, sy = y1 + dy * t0, ex = x1 + dx * t1, ey = y1 + dy * t1;
  const mx = x1 + dx * tm, my = y1 + dy * tm;
  const vertical = Math.abs(dy) > Math.abs(dx);
  // Labels go on the outer side of the fan (below an arrow that heads down), so no label sits between two arrows.
  const side = e.off ? Math.sign(e.off * (dx >= 0 ? 1 : -1)) || 1 : FAN.has(e.to) && dy > 0 ? 1 : -1;
  const lx = vertical ? mx + 62 : mx, ly = vertical ? my : my + side * 17;
  return { d: `M ${sx} ${sy} L ${mx} ${my} L ${ex} ${ey}`, lx, ly };
}

function NodeBox({ id, title, lang, role, vision, ext, extra, cls = "", off }: {
  id: string; title: string; lang: string; role: string; vision?: string; ext?: boolean; extra?: ReactNode; cls?: string; off?: boolean;
}) {
  const b = BOX[id];
  return (
    <div className={`node${ext ? " ext" : ""} ${cls}`} style={{ left: pct(b.x, W), top: pct(b.y, H), width: pct(b.w, W) }}>
      <span className="n-title">{title}</span>
      <span className={`n-lang${off ? " off" : ""}`}>{lang}</span>
      <span className="n-role">{role}</span>
      {extra}
      {vision && <a href={vision} target="_blank" rel="noreferrer">Graftcode Vision</a>}
    </div>
  );
}

export default function HowItWorks({ snap }: { snap: Snapshot | null }) {
  const stats = snap?.stats ?? {};
  const rt = snap?.runtimes;
  const place = routingPlace(rt?.routing);
  const inProcess = place.mode === "in-process";

  // An arrow is "hot" for a few seconds after its call count goes up.
  const seen = useRef<Record<string, { calls: number; t: number }>>({});
  const now = Date.now();
  const hot = (key: string) => {
    const calls = stats[key]?.calls ?? 0;
    const s = seen.current[key];
    if (!s) seen.current[key] = { calls, t: 0 };
    else if (calls > s.calls) seen.current[key] = { calls, t: now };
    else if (calls < s.calls) seen.current[key] = { calls, t: 0 };   // a new shift reset the counters
    return now - (seen.current[key]?.t ?? 0) < 2500;
  };
  const count = (e: Edge) => {
    const s = stats[e.key];
    if (!s?.calls) return "no calls yet";
    return e.inbound || !s.avgMs ? `${s.calls} calls` : `${s.calls} calls, ${s.avgMs.toFixed(1)} ms avg`;
  };
  const lang = (name: string, info: string | undefined, parts: number) => {
    const v = shortVersion(info, parts);
    return v === "offline" ? "offline" : `${name} ${v}`;
  };
  const edges = EDGES.filter((e) => !(inProcess && e.key === "python->routing"));
  const routingStats = stats["python->routing"];
  const routingHot = hot("python->routing");

  return (
    <section className="how" aria-label="How GoldenHour works">
      <div className="how-head">
        <div>
          <h1>How GoldenHour works</h1>
          <p>Five programs in four languages handle one emergency together. None of them has a REST API: each calls the
            others' methods directly, through packages Graftcode generates from the other program's own code. The numbers are live.</p>
        </div>
      </div>

      <div className="diagram">
        <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
          <defs>
            <marker id="ah" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="9" markerHeight="9" orient="auto">
              <path d="M1 1 L9 5 L1 9 z" className="arrowhead" />
            </marker>
            <marker id="ah-hot" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="9" markerHeight="9" orient="auto">
              <path d="M1 1 L9 5 L1 9 z" className="arrowhead hot" />
            </marker>
          </defs>
          {edges.map((e) => {
            const g = geometry(e), h = hot(e.key);
            return <path key={e.key} d={g.d} className={`edge${e.ext ? " ext" : ""}${h ? " hot" : ""}`} markerMid={`url(#${h ? "ah-hot" : "ah"})`} />;
          })}
        </svg>

        {edges.map((e) => {
          const g = geometry(e);
          return (
            <div key={e.key} className={`elabel${hot(e.key) ? " hot" : ""}`} style={{ left: pct(g.lx, W), top: pct(g.ly, H) }}>
              {e.via}<small>{count(e)}</small>
            </div>
          );
        })}

        <NodeBox id="browser" title="Control room" lang="TypeScript, browser"
          role="Calls typed or spoken, the live map. Also reads the bed board and signals directly." />
        <NodeBox id="phone" title="Caller's phone" lang="TypeScript, browser" role="Reports an emergency with GPS and voice" />
        <NodeBox id="agent" title="AI agents" lang="Claude, Codex" role="The same engine methods, as MCP tools" />
        <NodeBox id="gemini" title="Gemini" lang="Google, over the internet" role="Reads or listens to the call" ext />
        <NodeBox id="engine" cls="engine" title="Command Engine" lang={lang("Python", rt?.python, 2)} off={!rt?.python}
          role="Understands the call, picks the ambulance and hospital, runs the golden-hour clock"
          vision={visionUrl(VISION_PORT.python)}
          extra={inProcess && (
            <div className={`inner${routingHot ? " hot" : ""}`}>
              <span className="n-title">Road Routing</span>
              <span className="n-lang">Python, in this process</span>
              <span className="n-role">{routingStats?.calls ? `${routingStats.calls} calls, ${routingStats.avgMs.toFixed(1)} ms avg, no network` : "no calls yet"}</span>
            </div>
          )} />
        <NodeBox id="java" title="108 Dispatch" lang={lang("Java", rt?.java, 1)} off={version0(rt?.java)}
          role="Proposes free ambulances, issues dispatch tickets" vision={visionUrl(VISION_PORT.java)} />
        <NodeBox id="dotnet" title="Hospital Network" lang={lang(".NET", rt?.dotnet, 1)} off={version0(rt?.dotnet)}
          role="Finds and holds ICU and emergency beds, books transfers" vision={visionUrl(VISION_PORT.dotnet)} />
        <NodeBox id="node" title="Traffic Signals" lang={lang("Node.js", rt?.node, 1)} off={version0(rt?.node)}
          role="Holds the signals green ahead of the ambulance" vision={visionUrl(VISION_PORT.node)} />
        {inProcess
          ? <NodeBox id="routing" cls="ghost" title="Road Routing, own service" lang="not used now"
              role="Routing runs inside the engine. Same code, one setting." />
          : <NodeBox id="routing" title="Road Routing" lang={place.mode === "offline" ? "offline" : "Python, own service"}
              off={place.mode === "offline"} role="Noida roads from OpenStreetMap, driving times and routes" vision={place.vision} />}
      </div>

      <aside className="how-side">
        <div>
          <h2>What we did not write</h2>
          <div className="zero-grid">
            <div><b>0</b><span>REST endpoints</span></div>
            <div><b>0</b><span>DTO classes</span></div>
            <div><b>0</b><span>API clients</span></div>
            <div><b>0</b><span>MCP schemas</span></div>
          </div>
        </div>
        <div>
          <h2>Where road routing runs</h2>
          <span className={`mode-now ${place.mode}`}>
            {inProcess ? "Inside the engine's process" : place.mode === "service" ? "As its own service" : "Not answering"}
          </span>
          <p>One setting decides, with no code change. <code>ROUTING_HOST=inmemory</code> runs routing inside the engine,
            like one program. A <code>ws://</code> address runs it as a separate service with its own container.</p>
        </div>
        <div>
          <h2>Reading the diagram</h2>
          <p>Each box is a separate program. Each arrow is a direct method call through a Graft, a package generated from
            the other program's code. An arrow lights up while calls cross it. Each Vision link shows the live API a program publishes.</p>
        </div>
      </aside>
    </section>
  );
}

function version0(info?: string) {
  return shortVersion(info, 1) === "offline";
}
