import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { Hospital, Incident, Unit } from "./types";

interface Props {
  units: Unit[];
  incidents: Incident[];
  hospitals: Hospital[];
  focusId: string | null;
  onMapDispatch: (lat: number, lon: number, injury: string, severity: number) => void;
}

const STATUS_COLOR: Record<string, string> = {
  AVAILABLE: "#22c55e", EN_ROUTE: "#f59e0b", ON_SCENE: "#ef4444", TRANSPORTING: "#38bdf8", AT_HOSPITAL: "#a78bfa",
};

function unitIcon(u: Unit) {
  const c = STATUS_COLOR[u.status] ?? "#94a3b8";
  const busy = u.status !== "AVAILABLE";
  return L.divIcon({
    className: `unit-icon${busy ? " busy" : ""}`,
    html: `<div class="unit" style="--c:${c}"><span>${u.unitId.slice(-2)}</span><b>${u.level}</b></div>`,
    iconSize: [34, 34], iconAnchor: [17, 17],
  });
}

function hospitalIcon(h: Hospital) {
  const tone = h.icuFree === 0 ? "full" : h.icuFree <= 1 ? "low" : "ok";
  return L.divIcon({
    className: "hosp-icon",
    html: `<div class="hosp ${tone}"><i>+</i><span>${h.icuFree}</span></div>`,
    iconSize: [40, 28], iconAnchor: [20, 14],
  });
}

function incidentIcon(i: Incident) {
  const done = i.phase === "HANDED_OVER";
  return L.divIcon({
    className: "inc-icon",
    html: `<div class="inc${done ? " done" : ""}"><div class="ring"></div><div class="dot"></div><label>${i.id}</label></div>`,
    iconSize: [24, 24], iconAnchor: [12, 12],
  });
}

export default function MapView({ units, incidents, hospitals, focusId, onMapDispatch }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layers = useRef<{ units: Map<string, L.Marker>; hosp: Map<string, L.Marker>; inc: L.LayerGroup; routes: L.LayerGroup }>();
  const dispatchRef = useRef(onMapDispatch);
  dispatchRef.current = onMapDispatch;

  useEffect(() => {
    if (!el.current || map.current) return;
    const m = L.map(el.current, { zoomControl: false, attributionControl: true, preferCanvas: true })
      .setView([28.567, 77.36], 13);
    L.control.zoom({ position: "bottomright" }).addTo(m);
    // OpenStreetMap tiles, darkened with a CSS filter (works without any API key).
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap contributors", maxZoom: 19, className: "osm-dark", opacity: 0.9,
    }).addTo(m);
    // Our own OpenStreetMap road graph (the one the routing engine uses) - visible even offline.
    fetch("/noida_roads.json").then((r) => r.json()).then((g: { nodes: [number, number][]; edges: any[] }) => {
      const lines = g.edges.map((e) => [g.nodes[e[0]], ...e[4], g.nodes[e[1]]] as [number, number][]);
      L.polyline(lines, { color: "#f5b301", weight: 1.2, opacity: 0.22, interactive: false }).addTo(m);
    }).catch(() => undefined);
    const routes = L.layerGroup().addTo(m);
    const inc = L.layerGroup().addTo(m);
    layers.current = { units: new Map(), hosp: new Map(), inc, routes };
    m.on("click", (ev: L.LeafletMouseEvent) => {
      const { lat, lng } = ev.latlng;
      const box = L.DomUtil.create("div", "map-pop");
      box.innerHTML = `<div class="pop-title">Dispatch to this point</div>
        <select><option value="trauma">Road trauma</option><option value="cardiac">Cardiac</option>
        <option value="neuro">Head injury / stroke</option><option value="burns">Burns</option>
        <option value="pediatric">Child</option><option value="obstetric">Pregnancy</option></select>
        <select><option value="5">Severity 5 - critical</option><option value="4" selected>Severity 4 - serious</option>
        <option value="3">Severity 3 - urgent</option><option value="2">Severity 2</option></select>
        <button>Dispatch</button>`;
      const [inj, sev] = Array.from(box.querySelectorAll("select"));
      const popup = L.popup({ closeButton: true, className: "dark-pop" }).setLatLng(ev.latlng).setContent(box).openOn(m);
      box.querySelector("button")!.onclick = () => {
        dispatchRef.current(lat, lng, inj.value, Number(sev.value));
        m.closePopup(popup);
      };
    });
    map.current = m;
  }, []);

  // hospitals
  useEffect(() => {
    const L_ = layers.current;
    if (!L_ || !map.current) return;
    for (const h of hospitals) {
      const existing = L_.hosp.get(h.id);
      const tip = `<b>${h.name}</b><br/>${h.area} · Trauma L${h.traumaLevel}<br/>ICU ${h.icuFree}/${h.icuTotal} · ${h.specialties.join(", ")}`;
      if (existing) {
        existing.setIcon(hospitalIcon(h));
        existing.setTooltipContent(tip);
      } else {
        const mk = L.marker([h.lat, h.lon], { icon: hospitalIcon(h), zIndexOffset: 500 })
          .bindTooltip(tip, { className: "dark-tip", direction: "top", offset: [0, -12] }).addTo(map.current);
        L_.hosp.set(h.id, mk);
      }
    }
  }, [hospitals]);

  // units
  useEffect(() => {
    const L_ = layers.current;
    if (!L_ || !map.current) return;
    const seen = new Set<string>();
    for (const u of units) {
      seen.add(u.unitId);
      const tip = `<b>${u.unitId}</b> (${u.level})<br/>${u.status}${u.incidentId ? " · " + u.incidentId : ""}<br/>${u.station}`;
      const mk = L_.units.get(u.unitId);
      if (mk) {
        mk.setLatLng([u.lat, u.lon]);
        mk.setIcon(unitIcon(u));
        mk.setTooltipContent(tip);
      } else {
        L_.units.set(u.unitId, L.marker([u.lat, u.lon], { icon: unitIcon(u), zIndexOffset: 1000 })
          .bindTooltip(tip, { className: "dark-tip", direction: "top", offset: [0, -14] }).addTo(map.current));
      }
    }
    for (const [id, mk] of L_.units) if (!seen.has(id)) { mk.remove(); L_.units.delete(id); }
  }, [units]);

  // incidents + routes
  useEffect(() => {
    const L_ = layers.current;
    if (!L_) return;
    L_.inc.clearLayers();
    L_.routes.clearLayers();
    for (const i of incidents) {
      const active = i.phase !== "HANDED_OVER";
      if (active && i.routeToScene?.length && i.phase === "EN_ROUTE") {
        L.polyline(i.routeToScene, { color: "#f59e0b", weight: 4, opacity: 0.9, dashArray: "2 8", lineCap: "round" }).addTo(L_.routes);
      }
      if (active && i.routeToHospital?.length) {
        L.polyline(i.routeToHospital, {
          color: "#22d3ee", weight: i.phase === "TRANSPORTING" ? 4 : 2.5, opacity: i.phase === "TRANSPORTING" ? 0.95 : 0.45,
        }).addTo(L_.routes);
      }
      L.marker([i.lat, i.lon], { icon: incidentIcon(i), zIndexOffset: active ? 800 : 0, opacity: active ? 1 : 0.45 })
        .bindTooltip(`<b>${i.id}</b> ${i.summary}<br/>${i.phase} · ${i.hospitalName}`, { className: "dark-tip", direction: "top" })
        .addTo(L_.inc);
    }
  }, [incidents]);

  const flown = useRef<string | null>(null);
  useEffect(() => {
    if (!focusId || flown.current === focusId || !map.current) return;
    const i = incidents.find((x) => x.id === focusId);
    if (!i) return; // not in the snapshot yet; try again on the next poll
    flown.current = focusId;
    const pts: L.LatLngExpression[] = [[i.lat, i.lon], [i.hospitalLat, i.hospitalLon], ...(i.routeToScene ?? []).slice(-1)];
    map.current.flyToBounds(L.latLngBounds(pts).pad(0.35), { duration: 0.9, maxZoom: 15 });
  }, [focusId, incidents]);

  return <div ref={el} className="map" />;
}
