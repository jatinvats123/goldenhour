import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import MapView from "./MapView";
import { command, hospitals as hospitalApi, onBrowserCall, traffic } from "./graft";
import { renderSVG } from "uqr";
import { startRecording, type Recorder } from "./recorder";
import type { Hospital, Incident, Signal, Snapshot, TraceEntry, TrafficStats } from "./types";
import HowItWorks from "./HowItWorks";
import { VISION_PORT, routingPlace, shortVersion, version, visionUrl } from "./systems";

// The 3D map loads only in the control room (the phone pages never download it).
const MapView3D = lazy(() => import("./MapView3D"));

// If the 3D map throws while drawing, fall back to the flat map instead of a blank screen.
class MapGuard extends Component<{ onFail: (why: string) => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(err: unknown) { this.props.onFail(err instanceof Error ? err.message : "the 3D map stopped"); }
  render() { return this.state.failed ? null : this.props.children; }
}

const SAMPLES: { label: string; text: string }[] = [
  { label: "Bus crash · Hinglish", text: "Bhaiya jaldi aao! Sector 62 metro ke paas bus palat gayi hai, 6 log ghayal hain, ek aadmi behosh hai aur sar se bahut khoon beh raha hai." },
  { label: "Shop fire · burns", text: "Fire in a sweet shop at Sector 18 market, two workers badly burned on arms and face. One of them says he is B positive." },
  { label: "Cardiac · 62 yr old", text: "My father is 62, he collapsed with severe chest pain and sweating near Botanical Garden metro station. Please hurry." },
  { label: "Expressway bike", text: "Bike skidded on the Noida-Greater Noida expressway near Sector 137 metro, rider not wearing helmet, unconscious with head injury." },
];

const RUNTIME: Record<string, { label: string; cls: string }> = {
  browser: { label: "Browser · TS", cls: "rt-ts" },
  phone: { label: "Phone · TS", cls: "rt-phone" },
  python: { label: "Python", cls: "rt-py" },
  java: { label: "Java", cls: "rt-java" },
  dotnet: { label: ".NET", cls: "rt-net" },
  gemini: { label: "Gemini", cls: "rt-gem" },
  node: { label: "Node.js", cls: "rt-node" },
  routing: { label: "Routing · Py", cls: "rt-route" },
  agent: { label: "AI agent · MCP", cls: "rt-agent" },
  festival: { label: "Festival calls", cls: "rt-fest" },
};

const TRANSFER_REASON: Record<string, string> = {
  neuro: "Head injury, needs a neurosurgeon", burns: "Burns over 30% of the body, needs a burns unit",
  cardiac: "Heart attack, needs a cath lab", trauma: "Multiple fractures, needs a trauma surgeon",
  pediatric: "Very sick child, needs a paediatric ICU", obstetric: "Complicated labour, needs an obstetrics team",
};

const SPEECH_LANGS = [{ code: "hi-IN", label: "हिन्दी" }, { code: "en-IN", label: "English" }];
const MAX_RECORDING_S = 30;

function Badge({ rt }: { rt: string }) {
  const r = RUNTIME[rt] ?? { label: rt, cls: "" };
  return <span className={`rt ${r.cls}`}>{r.label}</span>;
}

/** Every system in one strip: language, version, and where road routing runs. Each cell opens its Graftcode Vision page. */
function SystemsStrip({ snap, connected }: { snap: Snapshot | null; connected: boolean }) {
  const rt = snap?.runtimes;
  const place = routingPlace(rt?.routing);
  const cells = [
    { name: "Java", what: "108 Dispatch", info: rt?.java, parts: 1, port: VISION_PORT.java },
    { name: ".NET", what: "Hospital Network", info: rt?.dotnet, parts: 1, port: VISION_PORT.dotnet },
    { name: "Python", what: "Command Engine", info: rt?.python, parts: 2, port: VISION_PORT.python },
    { name: "Node.js", what: "Traffic Signals", info: rt?.node, parts: 1, port: VISION_PORT.node },
  ];
  return (
    <div className="systems" role="group" aria-label="Systems">
      <span className={`live${connected ? "" : " off"}`}><b>{connected ? "Live" : "Offline"}</b></span>
      {cells.map((c) => {
        const v = snap ? shortVersion(c.info, c.parts) : "...";
        return (
          <a key={c.name} href={visionUrl(c.port)} target="_blank" rel="noreferrer"
            title={`${c.what} (${c.name} ${version(c.info)}): open its Graftcode Vision page`}>
            <b>{c.name}</b><small className={v === "offline" ? "offline" : ""}>{v}</small>
          </a>
        );
      })}
      <a href={place.vision} target="_blank" rel="noreferrer"
        title={place.mode === "in-process"
          ? "Road routing runs inside the engine's own Python process (ROUTING_HOST=inmemory). Same code, same calls."
          : place.mode === "service"
            ? `Road routing runs as its own service (ROUTING_HOST=${rt?.routing?.host}). Same code, same calls.`
            : "Road routing is not answering"}>
        <b>Routing</b><small className={place.mode}>{snap ? place.label : "..."}</small>
      </a>
    </div>
  );
}

const SEVERITY: Record<number, string> = { 5: "Critical", 4: "Serious", 3: "Moderate", 2: "Minor", 1: "Low" };
const UNIT_LEVEL: Record<string, string> = { ALS: "advanced (ALS)", BLS: "basic (BLS)" };
const GOLDEN_HOUR = 60;

/** When each stage of the patient's journey happened or is expected, in minutes after the call. */
interface Journey { dispatch: number; scene: number; leave: number; hosp: number; now: number; legLeft: number }

function journey(inc: Incident, now: number, simSpeed: number): Journey {
  const m = (t?: number) => (t === undefined ? NaN : ((t - inc.createdAt) * simSpeed) / 60);
  let dispatch = NaN, scene = NaN, leave = NaN, hosp = NaN;
  switch (inc.phase) {
    case "EN_ROUTE":
      dispatch = m(inc.legStart); scene = m(inc.legEnd); hosp = inc.projectedTotalMin; leave = hosp - inc.etaHospitalMin;
      break;
    case "ON_SCENE":
      scene = m(inc.arrivedSceneAt ?? inc.legStart); leave = m(inc.legEnd); hosp = leave + inc.etaHospitalMin;
      break;
    case "TRANSPORTING":
      // After a diversion the leg restarts from where the ambulance was, so leftSceneAt is when it really left.
      scene = m(inc.arrivedSceneAt); leave = m(inc.leftSceneAt ?? inc.legStart); hosp = m(inc.legEnd);
      break;
    case "HANDED_OVER":
      hosp = inc.actualTotalMin ?? m(inc.arrivedHospitalAt); scene = m(inc.arrivedSceneAt);
      leave = inc.leftSceneAt ? m(inc.leftSceneAt) : hosp - inc.etaHospitalMin;
      break;
  }
  if (Number.isNaN(scene)) scene = leave - 4;
  if (Number.isNaN(dispatch)) dispatch = Math.max(0, scene - inc.etaSceneMin);
  return {
    dispatch, scene, leave, hosp,
    now: inc.phase === "HANDED_OVER" ? hosp : inc.elapsedMin,
    legLeft: inc.legEnd ? Math.max(0, ((inc.legEnd - now) * simSpeed) / 60) : 0,
  };
}

/** The whole journey on the 60-minute golden-hour scale: waiting, driving to the scene, on scene, driving to
 *  hospital. The part still to come is drawn faint. */
function JourneyBar({ inc, j, thin }: { inc: Incident; j: Journey; thin?: boolean }) {
  const queued = inc.phase === "QUEUED";
  const end = queued ? j.now : j.hosp;
  const scale = Math.max(GOLDEN_HOUR, end || 0, j.now || 0);
  const pct = (v: number) => `${(Math.max(0, v) / scale) * 100}%`;
  const parts: [string, number, number][] = [];
  const add = (cls: string, a: number, b: number) => { if (Number.isFinite(a) && Number.isFinite(b) && b - a > 0.05) parts.push([cls, a, b]); };
  if (queued) add("j-wait", 0, j.now);
  else { add("j-wait", 0, j.dispatch); add("j-scene", j.dispatch, j.scene); add("j-on", j.scene, j.leave); add("j-hosp", j.leave, j.hosp); }
  return (
    <div className={`journey${thin ? " thin" : ""}`} aria-hidden="true">
      {parts.flatMap(([cls, a, b]) => [
        j.now > a && <i key={cls} className={cls} style={{ left: pct(a), width: pct(Math.min(b, j.now) - a) }} />,
        b > j.now && <i key={`${cls}-plan`} className={`${cls} plan`} style={{ left: pct(Math.max(a, j.now)), width: pct(b - Math.max(a, j.now)) }} />,
      ])}
      {scale > GOLDEN_HOUR && <b className="gh-mark" style={{ left: pct(GOLDEN_HOUR) }} />}
    </div>
  );
}

/** "19 waiting · 17 to scene · 4 on scene · 4 to hospital", coloured like the bar. Rounded at the boundaries,
 *  so the parts add up to the total. */
function JourneyLegend({ j }: { j: Journey }) {
  const r = [0, j.dispatch, j.scene, j.leave, j.hosp].map((v) => Math.round(v));
  const parts = [["j-wait", "waiting"], ["j-scene", "to scene"], ["j-on", "on scene"], ["j-hosp", "to hospital"]]
    .map(([cls, label], k) => ({ cls, label, min: r[k + 1] - r[k] }))
    .filter((p, k) => k > 0 || p.min > 0);
  return (
    <span className="j-legend">
      {parts.map((p, k) => <span key={p.cls}>{k > 0 && " · "}<b className={p.cls}>{p.min}</b> {p.label}</span>)}
    </span>
  );
}

function SourceTags({ inc }: { inc: Incident }) {
  return (
    <>
      {inc.source === "agent" && <span className="rt rt-agent">via AI agent</span>}
      {inc.source === "phone" && <span className="rt rt-phone">caller's phone{inc.gps ? " · GPS" : ""}</span>}
      {inc.source === "festival" && <span className="rt rt-fest">festival night</span>}
      {inc.source === "hospital" && <span className="rt rt-net">hospital transfer</span>}
      {inc.voice && <span className="rt rt-gem">voice</span>}
      {inc.photo && <span className="rt rt-gem">photo</span>}
    </>
  );
}

// Callers' photos, fetched once when a card is opened (keyed by the photo's time, so a new photo is fetched).
const PHOTOS = new Map<string, string>();

/** What Gemini saw in the caller's photo; the photo itself when the card is open. */
function PhotoLine({ inc, open }: { inc: Incident; open: boolean }) {
  const p = inc.photo;
  const key = p ? `${inc.id}:${p.at}` : "";
  const [src, setSrc] = useState(() => PHOTOS.get(key) ?? "");
  useEffect(() => {
    setSrc(PHOTOS.get(key) ?? "");
    if (!open || !key || PHOTOS.has(key)) return;
    let alive = true;
    command.incidentPhoto(inc.id).then((raw) => {
      const r = JSON.parse(raw);
      if (!r.data) return;
      PHOTOS.set(key, `data:${r.mime};base64,${r.data}`);
      if (alive) setSrc(PHOTOS.get(key)!);
    }).catch(() => { /* the card simply shows no picture */ });
    return () => { alive = false; };
  }, [open, key, inc.id]);
  if (!p) return null;
  return (
    <>
      <div><span className="k">Photo</span><span>{p.relevant && p.injuries ? p.injuries : "no emergency visible"}
        {p.hazards && <> · <span className="bad">{p.hazards}</span></>}
        {p.changed && <> · <b className="accent">changed the plan</b></>}</span></div>
      {open && src && <img className="inc-photo" src={src} alt={`The caller's photo for ${inc.id}`} />}
    </>
  );
}

/** One line, in plain words: what is happening to this patient right now. */
function statusLine(inc: Incident, j: Journey, queuePos: number, now: number, simSpeed: number) {
  const left = Math.max(1, Math.round(j.legLeft));
  switch (inc.phase) {
    case "PLANNING": return "Finding the nearest ambulance and a hospital bed…";
    case "QUEUED": {
      const waited = Math.max(0, Math.round(((now - (inc.queuedAt ?? now)) * simSpeed) / 60));
      return `Waiting for a free ambulance · ${queuePos === 1 ? "next in line" : `#${queuePos} in line`} · ${waited} min so far`;
    }
    case "EN_ROUTE": return `Ambulance on the way · arrives in ${left} min`;
    case "ON_SCENE": return `Crew is treating the patient on scene · leaves in ${left} min`;
    case "TRANSPORTING": return `Taking the patient to ${inc.hospitalName} · ${left} min away`;
    case "HANDED_OVER": return `Reached ${inc.hospitalName} · ${Math.round(j.hosp)} min after the call`;
    case "FAILED": return "Could not send help";
    default: return inc.phase;
  }
}

function IncidentCard({ inc, focused, onFocus, now, simSpeed, fleet, queuePos }: {
  inc: Incident; focused: boolean; onFocus: () => void; now: number; simSpeed: number; fleet: number; queuePos: number;
}) {
  const phase = inc.phase.toLowerCase();
  const j = journey(inc, now, simSpeed);
  const status = statusLine(inc, j, queuePos, now, simSpeed);
  const done = inc.phase === "HANDED_OVER";
  const moving = ["EN_ROUTE", "ON_SCENE", "TRANSPORTING"].includes(inc.phase);
  const inTime = (done ? j.hosp : inc.projectedTotalMin) <= GOLDEN_HOUR;
  const sev = <span className={`sev s${inc.severity}`} title={`Severity ${inc.severity} of 5`}>{SEVERITY[inc.severity] ?? `SEV ${inc.severity}`}</span>;

  // A finished patient folds to three short lines; click it to see everything again.
  if (done && !focused) {
    return (
      <div className={`card inc-card compact ${phase}`} onClick={onFocus}>
        <div className="inc-top"><span className="inc-id">{inc.id}</span>{sev}<span className="inc-sum">{inc.summary || inc.category}</span></div>
        <div className={`inc-now st-${phase}${inTime ? "" : " late"}`}>{status}</div>
        <JourneyBar inc={inc} j={j} thin />
      </div>
    );
  }

  return (
    <div className={`card inc-card ${phase}${focused ? " focused" : ""}`} onClick={onFocus}>
      <div className="inc-top"><span className="inc-id">{inc.id}</span>{sev}<span className="inc-tags"><SourceTags inc={inc} /></span></div>
      <div className="inc-sum full">{inc.summary || inc.category}</div>
      <div className="inc-loc">{inc.transferFrom ? `Transfer from ${inc.transferFrom}` : inc.landmark || inc.locationText}</div>

      <div className={`inc-now st-${phase}${done && !inTime ? " late" : ""}`}>{status}</div>
      {inc.phase === "FAILED" && <div className="inc-note">{inc.steps[inc.steps.length - 1]?.detail}</div>}
      {inc.phase === "QUEUED" && (
        <>
          <JourneyBar inc={inc} j={j} />
          <div className="inc-note">All {fleet} ambulances are busy. The most serious call gets the next free one.</div>
          {inc.photo && <div className="inc-facts"><PhotoLine inc={inc} open={focused} /></div>}
        </>
      )}
      {(moving || done) && (
        <>
          <div className="j-row">
            <JourneyBar inc={inc} j={j} />
            <span className={`j-total ${inTime ? "ok" : "bad"}`}
              title={done ? "Minutes from the call to the hospital, out of the 60-minute golden hour"
                : "Expected minutes from the call to the hospital, out of the 60-minute golden hour"}>
              {done ? "" : "~"}{Math.round(done ? j.hosp : inc.projectedTotalMin)}/60 min
            </span>
          </div>
          <div className="j-meta"><JourneyLegend j={j} /></div>
          <div className="inc-facts">
            <div><span className="k">Ambulance</span><span><b>{inc.unitId}</b> · {UNIT_LEVEL[inc.unitLevel] ?? inc.unitLevel}</span></div>
            {(inc.phase === "EN_ROUTE" || inc.phase === "ON_SCENE") && (
              <div><span className="k">Hospital</span><span><b>{inc.hospitalName}</b> · bed held, team alerted</span></div>
            )}
            {inc.corridor && inc.corridor.signals > 0 && (
              <div title={`Simulated: ${inc.corridor.note}`}><span className="k">Signals</span><span><b className="green">{inc.corridor.signals} held green</b> · {inc.corridor.savedMin.toFixed(1)} min saved</span></div>
            )}
            <PhotoLine inc={inc} open={focused} />
            <div className="card-links">
              <a href={`/track/${inc.trackToken}`} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>Family tracking link ↗</a>
            </div>
          </div>
        </>
      )}
      {focused && (
        <ol className="steps">
          <li className="steps-title">What each system did</li>
          {inc.source !== "festival" && inc.source !== "hospital" && (
            <li><Badge rt="gemini" /> Understood {inc.voice ? "spoken call" : "call"} <i>({inc.parser})</i>: {inc.category}, {inc.casualties} casualt{inc.casualties === 1 ? "y" : "ies"}, blood {inc.bloodGroup}
              {inc.callText && <div className="detail">“{inc.callText.slice(0, 220)}”</div>}</li>
          )}
          {inc.steps.map((s, k) => (
            <li key={k}><Badge rt={s.runtime} /> {s.label} <span className="ms">{s.ms.toFixed(0)} ms</span><div className="detail">{s.detail}</div></li>
          ))}
          {inc.alternatives?.length > 0 && <li className="alts">Also considered: {inc.alternatives.map((a) => `${a.name} (${a.eta.toFixed(0)} min, ${a.icu} ICU)`).join(" · ")}</li>}
        </ol>
      )}
    </div>
  );
}

function HospitalBoard({ list, onIcu, onTransfer }: {
  list: Hospital[]; onIcu: (id: string, d: number) => void; onTransfer: (id: string, specialty: string) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [spec, setSpec] = useState("neuro");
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
          <div className="hosp-actions">
            <span className="ed">{h.generalFree} emergency beds</span>
            <button className="link" onClick={() => setOpen(open === h.id ? null : h.id)}>Transfer a patient out ↗</button>
          </div>
          {open === h.id && (
            <div className="transfer-form">
              <select value={spec} onChange={(e) => setSpec(e.target.value)}>
                {Object.keys(TRANSFER_REASON).filter((s) => s !== "trauma" || !h.specialties.includes("trauma")).map((s) =>
                  <option key={s} value={s}>{TRANSFER_REASON[s]}</option>)}
              </select>
              <button onClick={() => { onTransfer(h.id, spec); setOpen(null); }}>Book ALS transfer</button>
            </div>
          )}
          {(h.transfers ?? []).slice(0, 1).map((t) => (
            <div className="transfer-out" key={t.callId}>↗ {t.callId}: {t.specialty} transfer booked by this hospital's system (.NET → Python)</div>
          ))}
          {h.inbound.filter((r) => r.status !== "ADMITTED").slice(0, 2).map((r) => (
            <div className="inbound" key={r.id}>
              <span className="pulse" /> <b>{r.incidentId}</b> inbound · ETA {r.eta}′ · {r.kind === "ED" ? "ED bed" : "ICU"} · {r.summary}{r.blood ? ` · ${r.blood}` : ""}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function TracePanel({ trace, stats, showPolls, setShowPolls, open, onToggle }: {
  trace: TraceEntry[]; stats: Snapshot["stats"]; showPolls: boolean; setShowPolls: (v: boolean) => void;
  open: boolean; onToggle: () => void;
}) {
  const rows = trace.filter((t) => showPolls || t.kind === "action").slice(open ? -200 : -40).reverse();
  const pairs = Object.entries(stats).filter(([k]) => !k.startsWith("agent") && !k.startsWith("browser->")
    && !k.startsWith("festival") && !k.endsWith("->python"));
  const inbound = Object.entries(stats).filter(([k]) => k === "dotnet->python" || k === "phone->python");
  return (
    <div className="trace">
      <div className="trace-head">
        <div className="panel-title">Live Graftcode calls <span className="sub">each row is a direct method call into another system, most across languages. No REST, no DTOs, no API clients.</span></div>
        <div className="pairs">
          {[...pairs, ...inbound].map(([k, v]) => {
            const [a, b] = k.split("->");
            return <span key={k} className="pair"><Badge rt={a} />→<Badge rt={b} /> <b>{v.calls}</b> calls{v.avgMs > 0 ? ` · ${v.avgMs.toFixed(1)} ms avg` : ""}</span>;
          })}
          <label className="toggle"><input type="checkbox" checked={showPolls} onChange={(e) => setShowPolls(e.target.checked)} /> show polling + GPS</label>
          <button className="expand" onClick={onToggle} aria-expanded={open}>{open ? "Shrink" : "Expand"}</button>
        </div>
      </div>
      <div className="trace-rows">
        {rows.map((t) => (
          <div className={`trow${t.ok ? "" : " fail"}${t.from === "agent" ? " agent" : ""}${t.from === "phone" ? " phone" : ""}`} key={String(t.id)}>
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

/** The public link judges open on their phones (cloudflared quick tunnel, see docker-compose.yml). */
function PhonesPanel({ onClose }: { onClose: () => void }) {
  const [host, setHost] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // Asks the local cloudflared for its random public name (through the dev server's /tunnel-info proxy).
    // Only a quick-tunnel name is accepted, so nothing else ends up in the QR code.
    fetch("/tunnel-info").then((r) => r.json())
      .then((j) => /^[a-z0-9-]+\.trycloudflare\.com$/.test(j.hostname ?? "") ? setHost(j.hostname) : setFailed(true))
      .catch(() => setFailed(true));
  }, []);
  const url = host ? `https://${host}/report` : "";
  const qr = useMemo(() => (url ? renderSVG(url, { border: 2 }) : ""), [url]);
  return (
    <div className="overlay" onClick={onClose}>
      <div className="phones" onClick={(e) => e.stopPropagation()}>
        <button className="close" onClick={onClose} aria-label="Close">×</button>
        <div className="phones-title">Report an emergency from your phone</div>
        {url ? <>
          <div className="phones-qr" role="img" aria-label={`QR code for ${url}`} dangerouslySetInnerHTML={{ __html: qr }} />
          <div className="phones-url">{url.replace("https://", "")}</div>
          <ol className="phones-steps">
            <li>Open the link and allow location and the microphone</li>
            <li>Tap and speak, in Hindi or English (or type)</li>
            <li>Watch your ambulance come, here and on your phone</li>
          </ol>
        </> : !failed && <div className="hint">Asking cloudflared for the public link…</div>}
        {failed && <div className="error">The tunnel is not running. Build the app and start it:<br />
          <code>npm --prefix web run build</code><br /><code>docker compose --profile tunnel up -d</code></div>}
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
  const [mapMode, setMapMode] = useState<"3d" | "2d">(() => (localStorage.getItem("gh-map") === "2d" ? "2d" : "3d"));
  const [map3dError, setMap3dError] = useState("");
  const chooseMap = (m: "3d" | "2d") => { setMapMode(m); localStorage.setItem("gh-map", m); if (m === "3d") setMap3dError(""); };
  const on3dFail = useCallback((why: string) => { setMap3dError(why); setMapMode("2d"); }, []);
  const [showPolls, setShowPolls] = useState(false);
  const [connected, setConnected] = useState(false);
  const [phones, setPhones] = useState(false);
  const [view, setView] = useState<"room" | "how">("room");
  const [logOpen, setLogOpen] = useState(false);
  const lastTrace = useRef(0);

  const pushTrace = useCallback((entries: TraceEntry[]) => {
    if (!entries.length) return;
    // Polls and GPS arrive several times a second: cap them separately so real actions stay on screen.
    setTrace((prev) => {
      const all = [...prev, ...entries];
      const out: TraceEntry[] = [];
      let actions = 0, polls = 0;
      for (let k = all.length - 1; k >= 0; k--) {
        if (all[k].kind === "action" ? ++actions <= 200 : ++polls <= 120) out.push(all[k]);
      }
      return out.reverse();
    });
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

  const refreshBoard = useCallback(async () => {
    try { setBoard(JSON.parse(await hospitalApi.board())); } catch { /* hospital system offline */ }
  }, []);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      await refreshBoard();
      if (alive) setTimeout(tick, 1500);
    };
    tick();
    return () => { alive = false; };
  }, [refreshBoard]);

  // Traffic system (Node.js): every signal once, then the corridor signals and totals on a fast poll.
  const [signals, setSignals] = useState<Signal[]>([]);
  const [activeSignals, setActiveSignals] = useState<Signal[]>([]);
  const [greenStats, setGreenStats] = useState<TrafficStats | null>(null);
  useEffect(() => {
    let alive = true;
    let n = 0;
    let haveAll = false;
    const tick = async () => {
      try {
        if (!haveAll) {
          setSignals(JSON.parse(await traffic.all()));
          haveAll = true;
        }
        const act: Signal[] = JSON.parse(await traffic.active());
        if (alive) setActiveSignals(act);
        if (n++ % 4 === 0) {
          const st: TrafficStats = JSON.parse(await traffic.stats());
          if (alive) setGreenStats(st);
        }
      } catch { /* traffic system offline: the map simply shows no corridors */ }
      if (alive) setTimeout(tick, 700);
    };
    tick();
    return () => { alive = false; };
  }, []);

  // The engine answers at once with a call id and dispatches in the background; once that call has an
  // incident, the map flies to it.
  const [awaitCall, setAwaitCall] = useState<string | null>(null);
  useEffect(() => {
    if (!awaitCall || !snap) return;
    const c = snap.calls?.find((x) => x.id === awaitCall);
    if (c?.incident) { setFocusId(c.incident); setAwaitCall(null); }
    else if (c?.status === "failed") { setError(c.error); setAwaitCall(null); }
  }, [snap, awaitCall]);

  const submit = async () => {
    if (!text.trim()) return;
    setBusy(true);
    setError("");
    try {
      const r = JSON.parse(await command.report(text));
      setAwaitCall(r.call);
    } catch (e) {
      setError(String((e as Error)?.message ?? e).slice(0, 200));
    } finally {
      setBusy(false);
    }
  };

  // Spoken call: the browser shows a live transcript while recording; the WAV goes to Python, where Gemini
  // listens to the recording itself.
  const [recorder, setRecorder] = useState<Recorder | null>(null);
  const [recSecs, setRecSecs] = useState(0);
  const [level, setLevel] = useState(0);
  const [lang, setLang] = useState("hi-IN");
  const recTimer = useRef<number>();
  const stopVoice = useCallback(async (r: Recorder) => {
    window.clearInterval(recTimer.current);
    setRecorder(null);
    setBusy(true);
    try {
      const out = await r.stop();
      if (out.transcript) setText(out.transcript);
      const res = JSON.parse(await command.reportVoice(out.wav, out.transcript));
      setAwaitCall(res.call);
    } catch (e) {
      setError(String((e as Error)?.message ?? e).slice(0, 200));
    } finally {
      setBusy(false);
      setRecSecs(0);
      setLevel(0);
    }
  }, []);
  const startVoice = async () => {
    setError("");
    try {
      setText("");
      const r = await startRecording(lang, (t) => setText(t));
      setRecorder(r);
      const t0 = Date.now();
      recTimer.current = window.setInterval(() => {
        const secs = (Date.now() - t0) / 1000;
        setRecSecs(secs);
        setLevel(r.level());
        if (secs >= MAX_RECORDING_S) stopVoice(r);
      }, 100);
    } catch (e) {
      setError(`Microphone not available: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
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
    refreshBoard();
  };

  const onTransfer = async (id: string, specialty: string) => {
    setError("");
    try {
      const r = JSON.parse(await hospitalApi.requestTransfer(id, specialty, 4, TRANSFER_REASON[specialty]));
      setAwaitCall(r.call);
      refreshBoard();
    } catch (e) {
      setError(String((e as Error)?.message ?? e).slice(0, 200));
    }
  };

  const newShift = async () => {
    setFocusId(null);
    setAwaitCall(null);
    setError("");
    try { await command.reset(); } catch { /* the header shows OFFLINE */ }
    setTrace([]);
    lastTrace.current = 0;
  };

  const incidents = snap?.incidents ?? [];
  // The queue in the order the engine serves it: most severe first, then the earliest call.
  const queue = useMemo(() => incidents.filter((i) => i.phase === "QUEUED")
    .sort((a, b) => b.severity - a.severity || a.createdAt - b.createdAt).map((i) => i.id), [incidents]);
  const sorted = useMemo(() => [...incidents].sort((a, b) =>
    Number(a.phase === "HANDED_OVER") - Number(b.phase === "HANDED_OVER")
    || Number(b.phase === "QUEUED") - Number(a.phase === "QUEUED")
    || (a.phase === "QUEUED" && b.phase === "QUEUED" ? queue.indexOf(a.id) - queue.indexOf(b.id) : b.createdAt - a.createdAt)),
  [incidents, queue]);
  const agentActive = trace.some((t) => t.from === "agent" && Date.now() / 1000 - t.t < 12);
  const freeUnits = snap?.units.filter((u) => u.status === "AVAILABLE").length ?? 0;
  const icuFree = board.reduce((s, h) => s + h.icuFree, 0);
  const active = incidents.filter((i) => i.phase !== "HANDED_OVER").length;
  const waiting = incidents.filter((i) => i.phase === "QUEUED").length;
  const pendingCalls = (snap?.calls ?? []).filter((c) => c.status !== "dispatched");

  return (
    <div className={`app${logOpen ? " log-open" : ""}`}>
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
          <div className={waiting ? "kpi-wait" : ""}><b>{freeUnits}/{snap?.units.length ?? 0}</b><span>{waiting ? `${waiting} calls waiting` : "ambulances free"}</span></div>
          <div><b>{icuFree}</b><span>ICU beds free</span></div>
          <div className="kpi-green" title={greenStats ? `Simulated: ${greenStats.signalsPreempted} signals held green; assumes ${greenStats.assumptions}` : "Traffic system offline"}>
            <b>{greenStats ? greenStats.minutesSaved.toFixed(1) : "-"}</b><span>min saved by green corridors</span>
          </div>
        </div>
        <div className="head-right">
          <SystemsStrip snap={snap} connected={connected} />
          <button className={`head-btn${view === "how" ? " on" : ""}`} onClick={() => setView(view === "how" ? "room" : "how")}
            aria-pressed={view === "how"}>{view === "how" ? "Back to map" : "How it works"}</button>
          <button className="head-btn" onClick={() => setPhones(true)} title="Public link for judges' phones">Judges' phones</button>
        </div>
      </header>
      {phones && <PhonesPanel onClose={() => setPhones(false)} />}

      <div className={`agent-banner${agentActive ? " show" : ""}`}>
        {agentActive && <><span className="pulse" /> An AI agent is operating the command system through MCP: same Python methods, zero glue code</>}
      </div>

      <main>
        <aside className="left">
          <div className="panel-title">Emergency call <span className="sub">type it, or speak it in Hindi or English</span></div>
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={5} readOnly={!!recorder}
            className={recorder ? "listening" : ""} placeholder={recorder ? "Listening…" : "Type or paste what the caller said…"} />
          <div className="samples">
            {SAMPLES.map((s) => <button key={s.label} disabled={!!recorder} onClick={() => setText(s.text)}>{s.label}</button>)}
          </div>
          <div className="actions">
            <button className="primary" disabled={busy || !!recorder} onClick={submit}>{busy ? "Coordinating…" : "Dispatch"}</button>
            <button className={`mic${recorder ? " on" : ""}`} disabled={busy && !recorder}
              onClick={() => (recorder ? stopVoice(recorder) : startVoice())}
              title="Record the caller's voice; Gemini listens to the recording">
              {recorder ? <>■ Send · {recSecs.toFixed(0)}s</> : <>● Speak</>}
            </button>
            <button className="ghost" onClick={newShift}>New shift</button>
          </div>
          <div className="voice-row">
            {recorder
              ? <><span className="rec-dot" /> Recording <span className="meter"><i style={{ width: `${Math.min(100, level * 160)}%` }} /></span></>
              : <>Live transcript in {SPEECH_LANGS.map((l) => (
                <button key={l.code} className={lang === l.code ? "on" : ""} onClick={() => setLang(l.code)}>{l.label}</button>))}</>}
            <button className="festival" disabled={!!snap?.festival} onClick={() => command.festival(20)}
              title="A scripted Diwali-night rush: 20 calls in about 20 seconds, more than there are ambulances">
              {snap?.festival ? "Festival rush running…" : "Festival night: 20 calls"}
            </button>
          </div>
          {error && <div className="error">{error}</div>}
          {snap?.parser?.last === "rules" && <div className="hint">Call understanding: offline keyword rules{snap.parser.error ? ` (${snap.parser.error.slice(0, 60)})` : ""}</div>}
          <div className="panel-title">Incidents <span className="sub">click a card to see what each system did</span></div>
          <div className="incidents">
            {pendingCalls.map((c) => (
              <div key={c.id} className={`call-card ${c.status}`}>
                {c.status === "understanding"
                  ? <><span className="spinner" /><b>{c.id}</b> {c.source === "hospital" ? "Planning the hospital's transfer…"
                    : c.voice ? "Gemini is listening to the call…" : "Gemini is reading the call…"} <i>{Math.max(0, Math.round((snap!.now - c.startedAt)))} s</i></>
                  : <><b>{c.id}</b> could not be dispatched: {c.error}</>}
                <div className="call-text">“{c.text}”</div>
              </div>
            ))}
            {sorted.length === 0 && pendingCalls.length === 0 &&
              <div className="empty">No incidents. Type or speak a call, click the map, or ask an AI agent.</div>}
            {sorted.map((i) => <IncidentCard key={i.id} inc={i} now={snap?.now ?? 0} simSpeed={snap?.simSpeed ?? 20}
              fleet={snap?.units.length ?? 0} queuePos={queue.indexOf(i.id) + 1}
              focused={focusId === i.id} onFocus={() => setFocusId(i.id)} />)}
          </div>
        </aside>
        <section className="center">
          {mapMode === "3d"
            ? <MapGuard onFail={on3dFail}><Suspense fallback={<div className="map" />}>
                <MapView3D units={snap?.units ?? []} incidents={incidents} hospitals={board} focusId={focusId}
                  signals={signals} activeSignals={activeSignals} onMapDispatch={mapDispatch} onFail={on3dFail} />
              </Suspense></MapGuard>
            : <MapView units={snap?.units ?? []} incidents={incidents} hospitals={board} focusId={focusId}
                signals={signals} activeSignals={activeSignals} onMapDispatch={mapDispatch} />}
          <div className="map-mode" role="group" aria-label="Map view">
            <button className={mapMode === "2d" ? "on" : ""} onClick={() => chooseMap("2d")}>2D</button>
            <button className={mapMode === "3d" ? "on" : ""} onClick={() => chooseMap("3d")}>3D</button>
          </div>
          {map3dError && mapMode === "2d" && <div className="map-note">3D map unavailable ({map3dError}). Showing the flat map.</div>}
          <div className="legend">
            <span><i className="lg av" />free</span><span><i className="lg er" />to scene</span><span><i className="lg os" />on scene</span>
            <span><i className="lg tr" />to hospital</span><span><i className="lg sg" />signal held green</span>
            <span className="simspeed">sim speed {snap?.simSpeed ?? 20}×</span>
          </div>
        </section>
        <aside className="right">
          <div className="panel-title">Hospital bed board <span className="sub">browser → .NET directly</span></div>
          <HospitalBoard list={board} onIcu={onIcu} onTransfer={onTransfer} />
        </aside>
      </main>
      <TracePanel trace={trace} stats={snap?.stats ?? {}} showPolls={showPolls} setShowPolls={setShowPolls}
        open={logOpen} onToggle={() => setLogOpen((o) => !o)} />
      {view === "how" && <HowItWorks snap={snap} />}
    </div>
  );
}
