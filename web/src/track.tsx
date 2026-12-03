// What a caller's family sees from the tracking link (/track/<token>), and the status the caller's own phone
// shows after reporting: where the ambulance is, which hospital is ready, how much of the golden hour is
// left. Nothing from the call itself (words, injuries, blood group) ever reaches this page.
import { useEffect, useRef, useState, type ReactNode } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { command } from "./graft";
import type { FamilyView } from "./types";

export function PhoneShell({ sub, children }: { sub: string; children: ReactNode }) {
  return (
    <div className="phone">
      <div className="ph-top">
        <svg viewBox="0 0 32 32" className="logo"><circle cx="16" cy="16" r="13" /><path d="M16 8v8l5 3" /></svg>
        <div>
          <div className="name">GoldenHour</div>
          <div className="tag">{sub}</div>
        </div>
      </div>
      <div className="ph-body">{children}</div>
      <div className="ph-foot">
        Hackathon demo: simulated ambulances on real Noida roads, sped up 20×. In a real emergency, call 112 or 108.
      </div>
    </div>
  );
}

function headline(v: FamilyView): { title: string; detail: string } {
  const left = Math.max(1, Math.round(v.minutesLeftThisLeg || 0));
  const level = v.unitLevel === "ALS" ? "Advanced Life Support" : "Basic Life Support";
  switch (v.phase) {
    case "QUEUED":
      return {
        title: "Waiting for the next free ambulance",
        detail: v.queuedAhead
          ? `Every ambulance is out on a call. ${v.queuedAhead} more serious call${v.queuedAhead === 1 ? " is" : "s are"} ahead of you.`
          : "Every ambulance is out on a call. You are next in line.",
      };
    case "EN_ROUTE":
      return { title: `Ambulance arriving in about ${left} min`, detail: `${v.unitId} · ${level}` };
    case "ON_SCENE":
      return { title: "Paramedics are with the patient", detail: `Leaving for ${v.hospitalName} in about ${left} min` };
    case "TRANSPORTING":
      return { title: `At the hospital in about ${left} min`, detail: `${v.hospitalName} · the emergency team is waiting` };
    case "HANDED_OVER":
      return { title: `Reached ${v.hospitalName}`, detail: `${(v.actualTotalMin ?? v.elapsedMin).toFixed(0)} min after the call` };
    case "FAILED":
      return { title: "No ambulance could be assigned automatically", detail: "The control room has been alerted." };
    default:
      return { title: "Finding the nearest ambulance…", detail: "" };
  }
}

export function FamilyStatus({ v }: { v: FamilyView }) {
  const h = headline(v);
  const used = Math.min(60, v.phase === "HANDED_OVER" ? v.actualTotalMin ?? v.elapsedMin : v.elapsedMin);
  const proj = v.projectedTotalMin ? Math.min(60, v.projectedTotalMin) : used;
  const signals = v.corridor?.signals ?? 0;
  return (
    <div className={`ph-card fam ph-${v.phase.toLowerCase()}`}>
      <div className="fam-title">{h.title}</div>
      {h.detail && <div className="fam-detail">{h.detail}</div>}
      <ul className="ticks">
        <li className={v.unitId ? "on" : ""}>{v.unitId ? `Ambulance ${v.unitId} assigned` : "Ambulance: not yet assigned"}</li>
        <li className={v.bedHeld ? "on" : ""}>{v.bedHeld ? `Bed held at ${v.hospitalName}` : "Hospital bed: not yet held"}</li>
        <li className={v.hospitalAlerted ? "on" : ""}>{v.hospitalAlerted ? "Emergency team alerted and expecting the patient" : "Hospital: not yet alerted"}</li>
        {signals > 0 && <li className="on">{signals} traffic signals turned green ahead of the ambulance</li>}
      </ul>
      <div className="gh">
        <div className="gh-bar"><i className="proj" style={{ width: `${(proj / 60) * 100}%` }} /><i className="used" style={{ width: `${(used / 60) * 100}%` }} /></div>
        <div className="gh-txt">
          <b>{used.toFixed(0)}</b> of the 60 golden-hour minutes used
          {v.projectedTotalMin && v.phase !== "HANDED_OVER" ? ` · at the hospital by minute ${v.projectedTotalMin.toFixed(0)}` : ""}
        </div>
      </div>
    </div>
  );
}

const unitColor: Record<string, string> = { EN_ROUTE: "#f59e0b", ON_SCENE: "#ef4444", TRANSPORTING: "#38bdf8", HANDED_OVER: "#a78bfa" };

/** Live map for one incident: the patient, the ambulance driving its real road route, the hospital. */
export function LiveMap({ v }: { v: FamilyView }) {
  const el = useRef<HTMLDivElement>(null);
  const st = useRef<{
    map: L.Map; routes: L.LayerGroup; hosp?: L.Marker; amb?: L.Marker; routeKey: string; fitKey: string;
  }>();

  useEffect(() => {
    if (!el.current || st.current) return;
    const map = L.map(el.current, { zoomControl: false, attributionControl: true }).setView([v.lat, v.lon], 14);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap contributors", maxZoom: 19, className: "osm-dark",
    }).addTo(map);
    L.marker([v.lat, v.lon], {
      icon: L.divIcon({ className: "inc-icon", html: '<div class="inc"><div class="ring"></div><div class="dot"></div></div>', iconSize: [24, 24], iconAnchor: [12, 12] }),
    }).bindTooltip("Patient", { className: "dark-tip", direction: "top" }).addTo(map);
    st.current = { map, routes: L.layerGroup().addTo(map), routeKey: "", fitKey: "" };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const s = st.current;
    if (!s) return;
    if (v.hospitalLat && v.hospitalLon && !s.hosp) {
      s.hosp = L.marker([v.hospitalLat, v.hospitalLon], {
        icon: L.divIcon({ className: "hosp-icon", html: `<div class="hosp ok centred"><i>+</i><span>${v.hospitalName}</span></div>`, iconSize: [0, 0], iconAnchor: [0, 0] }),
        zIndexOffset: 500,
      }).addTo(s.map);
    }
    if (v.unitPos && v.phase !== "HANDED_OVER") {
      const icon = L.divIcon({
        className: "unit-icon busy",
        html: `<div class="unit" style="--c:${unitColor[v.phase] ?? "#94a3b8"}"><span>${v.unitId.slice(-2)}</span><b>${v.unitLevel}</b></div>`,
        iconSize: [34, 34], iconAnchor: [17, 17],
      });
      if (s.amb) { s.amb.setLatLng(v.unitPos); s.amb.setIcon(icon); }
      else s.amb = L.marker(v.unitPos, { icon, zIndexOffset: 1000 }).addTo(s.map);
    } else if (s.amb && v.phase === "HANDED_OVER") { s.amb.remove(); s.amb = undefined; }

    const routeKey = `${v.phase}:${v.routeToScene?.length ?? 0}:${v.routeToHospital?.length ?? 0}`;
    if (routeKey !== s.routeKey) {
      s.routeKey = routeKey;
      s.routes.clearLayers();
      if (v.phase === "EN_ROUTE" && v.routeToScene?.length) {
        L.polyline(v.routeToScene, { color: "#f59e0b", weight: 5, opacity: 0.95, dashArray: "2 9", lineCap: "round" }).addTo(s.routes);
      }
      if (v.routeToHospital?.length && v.phase !== "HANDED_OVER") {
        const live = v.phase === "TRANSPORTING";
        L.polyline(v.routeToHospital, { color: "#22d3ee", weight: live ? 5 : 3, opacity: live ? 0.95 : 0.5 }).addTo(s.routes);
      }
    }
    // Re-frame when the phase changes: ambulance and patient first, then patient and hospital.
    if (v.phase !== s.fitKey) {
      s.fitKey = v.phase;
      const pts: L.LatLngExpression[] = [[v.lat, v.lon]];
      if (v.phase === "EN_ROUTE" && v.unitPos) pts.push(v.unitPos);
      else if (v.hospitalLat && v.hospitalLon) pts.push([v.hospitalLat, v.hospitalLon]);
      // pixel padding, so the hospital's name label stays on screen on a narrow phone
      if (pts.length > 1) s.map.flyToBounds(L.latLngBounds(pts), { duration: 0.8, maxZoom: 16, paddingTopLeft: [110, 60], paddingBottomRight: [110, 50] });
    }
  }, [v]);

  return <div ref={el} className="ph-map" />;
}

export default function TrackPage({ token }: { token: string }) {
  const [v, setV] = useState<FamilyView | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      let again = true;
      try {
        const r: FamilyView = JSON.parse(await command.track(token));
        if (!alive) return;
        if (r.error) { setError(r.error); again = false; }
        else { setV(r); setError(""); }
      } catch {
        if (alive) setError("Connecting to the 108 control room…");
      }
      if (alive && again) setTimeout(tick, 1000);
    };
    tick();
    return () => { alive = false; };
  }, [token]);

  return (
    <PhoneShell sub="Live ambulance tracking · shared by the caller">
      {!v && <div className="ph-card">{error || "Loading…"}</div>}
      {v && <>
        <FamilyStatus v={v} />
        <LiveMap v={v} />
        {error && <div className="ph-note">{error}</div>}
      </>}
    </PhoneShell>
  );
}
