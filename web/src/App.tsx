import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import MapView from "./MapView";
import { command, hospitals as hospitalApi, onBrowserCall } from "./graft";
import type { Hospital, Incident, Snapshot, TraceEntry } from "./types";

const SAMPLES: { label: string; text: string }[] = [
  { label: "Bus crash · Hinglish", text: "Bhaiya jaldi aao! Sector 62 metro ke paas bus palat gayi hai, 6 log ghayal hain, ek aadmi behosh hai aur sar se bahut khoon beh raha hai." },
  { label: "Shop fire · burns", text: "Fire in a sweet shop at Sector 18 market, two workers badly burned on arms and face. One of them says he is B positive." },
  { label: "Cardiac · 62 yr old", text: "My father is 62, he collapsed with severe chest pain and sweating near Botanical Garden metro station. Please hurry." },
  { label: "Expressway bike", text: "Bike skidded on the Noida-Greater Noida expressway near Sector 137 metro, rider not wearing helmet, unconscious with head injury." },
];

const RUNTIME: Record<string, { label: string; cls: string }> = {
  browser: { label: "Browser · TS", cls: "rt-ts" },
  python: { label: "Python", cls: "rt-py" },
  java: { label: "Java", cls: "rt-java" },
  dotnet: { label: ".NET", cls: "rt-net" },
  gemini: { label: "Gemini", cls: "rt-gem" },
  agent: { label: "AI agent · MCP", cls: "rt-agent" },
};

const PHASE_LABEL: Record<string, string> = {
  EN_ROUTE: "Ambulance en route", ON_SCENE: "Stabilising on scene", TRANSPORTING: "Transporting to hospital",
  HANDED_OVER: "Handed over", PLANNING: "Planning",
};

function Badge({ rt }: { rt: string }) {
  const r = RUNTIME[rt] ?? { label: rt, cls: "" };
  return <span className={`rt ${r.cls}`}>{r.label}</span>;
}

function Clock({ inc }: { inc: Incident }) {
  const total = 60;
  const used = Math.min(total, inc.elapsedMin);
  const proj = Math.min(total, inc.projectedTotalMin);
  const R = 26, C = 2 * Math.PI * R;
  const done = inc.phase === "HANDED_OVER";
  return (
    <div className="clock" title="Golden hour: minutes since the call (real-world time)">
      <svg viewBox="0 0 64 64">
        <circle cx="32" cy="32" r={R} className="clock-bg" />
        <circle cx="32" cy="32" r={R} className="clock-proj" strokeDasharray={`${(proj / total) * C} ${C}`} />
        <circle cx="32" cy="32" r={R} className={`clock-used${done ? " done" : ""}`} strokeDasharray={`${(used / total) * C} ${C}`} />
      </svg>
      <div className="clock-txt"><b>{(done ? inc.actualTotalMin ?? inc.elapsedMin : inc.elapsedMin).toFixed(0)}</b><span>/60 min</span></div>
    </div>
  );
}

function IncidentCard({ inc, focused, onFocus }: { inc: Incident; focused: boolean; onFocus: () => void }) {
  return (
    <div className={`card inc-card ${inc.phase.toLowerCase()}${focused ? " focused" : ""}`} onClick={onFocus}>
      <div className="inc-head">
        <Clock inc={inc} />
        <div className="inc-main">
          <div className="inc-title">
            <span className="inc-id">{inc.id}</span>
            <span className={`sev sev${inc.severity}`}>SEV {inc.severity}</span>
            {inc.source === "agent" && <span className="rt rt-agent">via AI agent</span>}
          </div>
          <div className="inc-sum">{inc.summary || inc.category}</div>
          <div className="inc-loc">{inc.landmark || inc.locationText}</div>
          <div className={`phase ph-${inc.phase.toLowerCase()}`}>{PHASE_LABEL[inc.phase] ?? inc.phase}</div>
        </div>
      </div>
      <div className="inc-route">
        <div><span className="k">Ambulance</span><b>{inc.unitId}</b> <em>{inc.unitLevel}</em> · ETA {inc.etaSceneMin.toFixed(0)}′</div>
        <div><span className="k">Hospital</span><b>{inc.hospitalName}</b> · {inc.etaHospitalMin.toFixed(0)}′ drive</div>
        <div><span className="k">At hospital</span><b className={inc.withinGoldenHour ? "ok" : "bad"}>{inc.projectedTotalMin.toFixed(0)} min</b> after call {inc.withinGoldenHour ? "· inside golden hour" : "· OUTSIDE golden hour"}</div>
      </div>
      {focused && (
        <ol className="steps">
          <li><Badge rt="gemini" /> Understood call <i>({inc.parser})</i>: {inc.category}, {inc.casualties} casualt{inc.casualties === 1 ? "y" : "ies"}, blood {inc.bloodGroup}</li>
          {inc.steps.map((s, k) => (
            <li key={k}><Badge rt={s.runtime} /> {s.label} <span className="ms">{s.ms.toFixed(0)} ms</span><div className="detail">{s.detail}</div></li>
          ))}
          {inc.alternatives?.length > 0 && <li className="alts">Also considered: {inc.alternatives.map((a) => `${a.name} (${a.eta.toFixed(0)}′, ${a.icu} ICU)`).join(" · ")}</li>}
        </ol>
      )}
    </div>
  );
}

function HospitalBoard({ list, onIcu }: { list: Hospital[]; onIcu: (id: string, d: number) => void }) {
  return (
    <div className="board">
      {list.map((h) => (
        <div className="card hosp-card" key={h.id}>
          <div className="hosp-top">
            <div>
              <div className="hosp-name">{h.name}</div>
              <div className="hosp-meta">{h.area} · Trauma L{h.traumaLevel} · {h.specialties.join(" · ")}</div>
            </div>
            <div className="icu">
              <button onClick={() => onIcu(h.id, -1)} title="Bed occupied (hospital staff update)">−</button>
              <div className={`icu-n ${h.icuFree === 0 ? "full" : h.icuFree <= 1 ? "low" : ""}`}>{h.icuFree}<span>/{h.icuTotal} ICU</span></div>
              <button onClick={() => onIcu(h.id, +1)} title="Bed freed (hospital staff update)">+</button>
            </div>
          </div>
          {h.inbound.filter((r) => r.status !== "ADMITTED").slice(0, 2).map((r) => (
            <div className="inbound" key={r.id}>
              <span className="pulse" /> <b>{r.incidentId}</b> inbound · ETA {r.eta}′ · {r.summary}{r.blood ? ` · ${r.blood}` : ""}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function TracePanel({ trace, stats, showPolls, setShowPolls }: {
  trace: TraceEntry[]; stats: Snapshot["stats"]; showPolls: boolean; setShowPolls: (v: boolean) => void;
}) {
  const rows = trace.filter((t) => showPolls || t.kind === "action").slice(-40).reverse();
  const pairs = Object.entries(stats).filter(([k]) => !k.startsWith("agent") && !k.startsWith("browser->"));
  return (
    <div className="trace">
      <div className="trace-head">
        <div className="panel-title">Live Graftcode calls <span className="sub">every arrow below crosses a language boundary · no REST, no DTOs, no API clients</span></div>
        <div className="pairs">
          {pairs.map(([k, v]) => {
            const [a, b] = k.split("->");
            return <span key={k} className="pair"><Badge rt={a} />→<Badge rt={b} /> <b>{v.calls}</b> calls · {v.avgMs.toFixed(1)} ms avg</span>;
          })}
          <label className="toggle"><input type="checkbox" checked={showPolls} onChange={(e) => setShowPolls(e.target.checked)} /> show polling + GPS</label>
        </div>
      </div>
      <div className="trace-rows">
        {rows.map((t) => (
          <div className={`trow${t.ok ? "" : " fail"}${t.from === "agent" ? " agent" : ""}`} key={String(t.id)}>
            <span className="tt">{new Date(t.t * 1000).toLocaleTimeString([], { hour12: false })}</span>
            <Badge rt={t.from} /><span className="arrow">→</span><Badge rt={t.to} />
            <span className="tm">{t.method}</span>
            <span className="td">{t.detail}</span>
            <span className="tms">{t.ms > 0 ? `${t.ms.toFixed(1)} ms` : ""}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function App() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [board, setBoard] = useState<Hospital[]>([]);
  const [trace, setTrace] = useState<TraceEntry[]>([]);
  const [text, setText] = useState(SAMPLES[0].text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [focusId, setFocusId] = useState<string | null>(null);
  const [showPolls, setShowPolls] = useState(false);
  const [connected, setConnected] = useState(false);
  const lastTrace = useRef(0);

  const pushTrace = useCallback((entries: TraceEntry[]) => {
    if (!entries.length) return;
    setTrace((prev) => [...prev, ...entries].slice(-300));
  }, []);

  useEffect(() => onBrowserCall((e) => pushTrace([e])), [pushTrace]);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const s: Snapshot = JSON.parse(await command.snapshot(lastTrace.current));
        if (!alive) return;
        const fresh = s.trace.filter((t) => !(t.from === "browser" && t.to === "python"));
        if (s.trace.length) lastTrace.current = Number(s.trace[s.trace.length - 1].id);
        pushTrace(fresh);
        setSnap(s);
        setConnected(true);
      } catch {
        setConnected(false);
      }
      if (alive) setTimeout(tick, 350);
    };
    tick();
    return () => { alive = false; };
  }, [pushTrace]);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const b: Hospital[] = JSON.parse(await hospitalApi.board());
        if (alive) setBoard(b);
      } catch { /* hospital system offline */ }
      if (alive) setTimeout(tick, 1500);
    };
    tick();
    return () => { alive = false; };
  }, []);

  const submit = async () => {
    if (!text.trim()) return;
    setBusy(true);
    setError("");
    try {
      const inc = JSON.parse(await command.report(text));
      setFocusId(inc.id);
    } catch (e) {
      setError(String((e as Error)?.message ?? e).slice(0, 200));
    } finally {
      setBusy(false);
    }
  };

  const mapDispatch = async (lat: number, lon: number, injury: string, severity: number) => {
    try {
      const inc = JSON.parse(await command.dispatchAt(lat, lon, injury, severity));
      setFocusId(inc.id);
    } catch (e) {
      setError(String((e as Error)?.message ?? e).slice(0, 200));
    }
  };

  const onIcu = async (id: string, d: number) => {
    await hospitalApi.updateIcu(id, d);
    setBoard(JSON.parse(await hospitalApi.board()));
  };

  const incidents = snap?.incidents ?? [];
  const sorted = useMemo(() => [...incidents].sort((a, b) =>
    Number(a.phase === "HANDED_OVER") - Number(b.phase === "HANDED_OVER") || b.createdAt - a.createdAt), [incidents]);
  const agentActive = trace.some((t) => t.from === "agent" && Date.now() / 1000 - t.t < 12);
  const freeUnits = snap?.units.filter((u) => u.status === "AVAILABLE").length ?? 0;
  const icuFree = board.reduce((s, h) => s + h.icuFree, 0);
  const active = incidents.filter((i) => i.phase !== "HANDED_OVER").length;

  return (
    <div className="app">
      <header>
        <div className="brand">
          <svg viewBox="0 0 32 32" className="logo"><circle cx="16" cy="16" r="13" /><path d="M16 8v8l5 3" /></svg>
          <div>
            <div className="name">GoldenHour</div>
            <div className="tag">Noida emergency command · one response across systems that never talked</div>
          </div>
        </div>
        <div className="kpis">
          <div><b>{active}</b><span>active incidents</span></div>
          <div><b>{freeUnits}/{snap?.units.length ?? 0}</b><span>ambulances free</span></div>
          <div><b>{icuFree}</b><span>ICU beds free</span></div>
        </div>
        <div className="runtimes">
          <span className={`conn ${connected ? "on" : "off"}`}>{connected ? "LIVE" : "OFFLINE"}</span>
          {snap && <>
            <Badge rt="java" /><small>{snap.runtimes.java.split(" (")[0]}</small>
            <Badge rt="dotnet" /><small>{snap.runtimes.dotnet.split(" on ")[0]}</small>
            <Badge rt="python" /><small>{snap.runtimes.python}</small>
            <Badge rt="browser" />
          </>}
        </div>
        <div className="zero">
          <div><b>0</b> REST endpoints</div><div><b>0</b> DTO classes</div><div><b>0</b> API clients</div><div><b>0</b> MCP schemas</div>
        </div>
      </header>

      <div className={`agent-banner${agentActive ? " show" : ""}`}>
        {agentActive && <><span className="pulse" /> An AI agent is operating the command system through MCP: same Python methods, zero glue code</>}
      </div>

      <main>
        <aside className="left">
          <div className="panel-title">Emergency call <span className="sub">caller's words, any language</span></div>
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={5} placeholder="Type or paste what the caller said…" />
          <div className="samples">
            {SAMPLES.map((s) => <button key={s.label} onClick={() => setText(s.text)}>{s.label}</button>)}
          </div>
          <div className="actions">
            <button className="primary" disabled={busy} onClick={submit}>{busy ? "Coordinating…" : "Dispatch"}</button>
            <button className="ghost" onClick={() => { command.reset(); setTrace([]); lastTrace.current = 0; setFocusId(null); }}>New shift</button>
          </div>
          {error && <div className="error">{error}</div>}
          {snap?.parser?.last === "rules" && <div className="hint">Call understanding: offline keyword rules{snap.parser.error ? ` (${snap.parser.error.slice(0, 60)})` : ""}</div>}
          <div className="panel-title">Incidents <span className="sub">click a card for the cross-system timeline</span></div>
          <div className="incidents">
            {sorted.length === 0 && <div className="empty">No incidents. Submit a call, click the map, or ask an AI agent.</div>}
            {sorted.map((i) => <IncidentCard key={i.id} inc={i} focused={focusId === i.id} onFocus={() => setFocusId(i.id)} />)}
          </div>
        </aside>
        <section className="center">
          <MapView units={snap?.units ?? []} incidents={incidents} hospitals={board} focusId={focusId} onMapDispatch={mapDispatch} />
          <div className="legend">
            <span><i className="lg av" />free</span><span><i className="lg er" />to scene</span><span><i className="lg os" />on scene</span>
            <span><i className="lg tr" />to hospital</span><span className="simspeed">sim speed {snap?.simSpeed ?? 20}×</span>
          </div>
        </section>
        <aside className="right">
          <div className="panel-title">Hospital bed board <span className="sub">browser → .NET directly</span></div>
          <HospitalBoard list={board} onIcu={onIcu} />
        </aside>
      </main>
      <TracePanel trace={trace} stats={snap?.stats ?? {}} showPolls={showPolls} setShowPolls={setShowPolls} />
    </div>
  );
}
