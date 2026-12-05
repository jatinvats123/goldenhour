// The control room's 3D map: real Noida streets and buildings (OpenStreetMap, via OpenFreeMap), 3D ambulances
// that drive along their real routes, hospitals drawn as buildings, and a chase camera when an ambulance is tapped.
// It is the control room's only map; if it cannot load, the control room shows why and a reload button.
import { useEffect, useRef, useState } from "react";
import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { Hospital, Incident, LatLon, Signal, Unit } from "./types";
import { C, SIGNAL_COLOR, STATUS_COLOR, neutral } from "./palette";

maplibregl.setWorkerUrl(workerUrl);

interface Props {
  units: Unit[];
  incidents: Incident[];
  hospitals: Hospital[];
  focusId: string | null;
  signals: Signal[];
  activeSignals: Signal[];
  onMapDispatch: (lat: number, lon: number, injury: string, severity: number) => void;
  onFail: (why: string) => void;
}

type Pt = [number, number]; // [lng, lat], MapLibre's order (the engine sends [lat, lon])

const STYLE = "https://tiles.openfreemap.org/styles/dark";
const HOME = { center: [77.36, 28.567] as Pt, zoom: 13.3, pitch: 55, bearing: -18 };
const LAT0 = 28.57, KX = 111320 * Math.cos((LAT0 * Math.PI) / 180), KY = 110540;
const MOVE_MS = 380;            // the snapshot arrives every ~350 ms: glide between positions over that time
const AMB_LEN = 6.8;            // metres
const STATUS_TEXT: Record<string, string> = {
  AVAILABLE: "free at its station", EN_ROUTE: "driving to the scene", ON_SCENE: "on scene, stabilising the patient",
  TRANSPORTING: "taking the patient to hospital", AT_HOSPITAL: "handing over at the hospital",
};
const SIREN = new Set(["EN_ROUTE", "ON_SCENE", "TRANSPORTING"]);
const PHASE_TEXT: Record<string, string> = {
  QUEUED: "waiting for a free ambulance", EN_ROUTE: "ambulance en route", ON_SCENE: "on scene",
  TRANSPORTING: "to hospital", HANDED_OVER: "handed over", FAILED: "could not be dispatched",
};

const rad = (d: number) => (d * Math.PI) / 180;
const ll = (p: LatLon): Pt => [p[1], p[0]];
const meters = (a: Pt, b: Pt) => Math.hypot((b[0] - a[0]) * KX, (b[1] - a[1]) * KY);
function bearing(a: Pt, b: Pt) {
  return ((Math.atan2((b[0] - a[0]) * KX, (b[1] - a[1]) * KY) * 180) / Math.PI + 360) % 360;
}
function rect(c: Pt, w: number, h: number): Pt[] {
  const dx = w / 2 / KX, dy = h / 2 / KY;
  return [[c[0] - dx, c[1] - dy], [c[0] + dx, c[1] - dy], [c[0] + dx, c[1] + dy], [c[0] - dx, c[1] + dy], [c[0] - dx, c[1] - dy]];
}

// A route as a track: points plus the distance along it, so an ambulance can glide along the road between snapshots.
interface Track { pts: Pt[]; cum: number[]; len: number }
function makeTrack(route: LatLon[]): Track {
  const pts = route.map(ll), cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + meters(pts[i - 1], pts[i]));
  return { pts, cum, len: cum[cum.length - 1] ?? 0 };
}
function project(t: Track, p: Pt): { d: number; off: number } {
  let best = { d: 0, off: Infinity };
  for (let i = 1; i < t.pts.length; i++) {
    const a = t.pts[i - 1], b = t.pts[i];
    const ax = (b[0] - a[0]) * KX, ay = (b[1] - a[1]) * KY, px = (p[0] - a[0]) * KX, py = (p[1] - a[1]) * KY;
    const L2 = ax * ax + ay * ay, f = L2 > 0 ? Math.max(0, Math.min(1, (px * ax + py * ay) / L2)) : 0;
    const off = Math.hypot(px - ax * f, py - ay * f);
    if (off < best.off) best = { d: t.cum[i - 1] + f * (t.cum[i] - t.cum[i - 1]), off };
  }
  return best;
}
function pointAt(t: Track, d: number): Pt {
  d = Math.max(0, Math.min(t.len, d));
  let i = 1;
  while (i < t.cum.length - 1 && t.cum[i] < d) i++;
  const a = t.pts[i - 1], b = t.pts[i] ?? a, seg = t.cum[i] - t.cum[i - 1], f = seg > 0 ? (d - t.cum[i - 1]) / seg : 0;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}

/** A style paint value with every colour in it greyed (plain values and the colours inside expressions). */
function greyed(v: unknown): unknown {
  if (typeof v === "string") return /^(#[0-9a-f]{3,8}$|rgba?\(|hsla?\()/i.test(v.trim()) ? neutral(v) : v;
  if (Array.isArray(v)) return v.map(greyed);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, greyed(x)]));
  return v;
}

// Building walls: dark panels with a few lit windows, drawn in code.
function windowPattern(): ImageData {
  const S = 64, c = document.createElement("canvas");
  c.width = c.height = S;
  const x = c.getContext("2d")!;
  x.fillStyle = "#2b2b2d"; x.fillRect(0, 0, S, S);
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) {
    const v = rnd();
    x.fillStyle = v < 0.13 ? "#e0c48c" : v < 0.19 ? "#b5b6b8" : "#1f1f21";
    x.fillRect(5 + k * 16, 6 + r * 16, 6, 5);
  }
  return x.getImageData(0, 0, S, S);
}

// The ambulance model ("Ambulance" by Poly by Google, CC-BY 3.0, via Poly Pizza), loaded once.
let modelPromise: Promise<{ unit: any; topZ: number }> | null = null;
function loadModel() {
  modelPromise ??= new Promise((resolve, reject) => {
    new GLTFLoader().load("/models/ambulance.glb", (gltf: any) => {
      const raw = gltf.scene;
      raw.rotation.x = Math.PI / 2;                                   // glTF is Y-up, the map is Z-up
      const holder = new THREE.Group(); holder.add(raw); holder.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(holder), size = box.getSize(new THREE.Vector3()), c = box.getCenter(new THREE.Vector3());
      raw.position.set(-c.x, -c.y, -box.min.z);
      const k = AMB_LEN / Math.max(size.x, size.y);
      holder.scale.setScalar(k);
      holder.rotation.z = (size.x >= size.y ? Math.PI / 2 : 0) + Math.PI; // length along +Y (north), cab first
      const unit = new THREE.Group(); unit.add(holder);
      resolve({ unit, topZ: size.z * k });
    }, undefined, reject);
  });
  return modelPromise;
}

interface Amb {
  id: string; level: string; status: string; incidentId: string;
  from: Pt; to: Pt; t0: number; pos: Pt; hdg: number; tgtHdg: number;
  track: Track | null; dFrom: number; dTo: number;
  tag: maplibregl.Marker; tagEl: HTMLDivElement;
  obj?: any; red?: any; blue?: any; halo?: any;
}
interface FollowCard { id: string; level: string; status: string; inc?: Incident; kmLeft: number | null; etaMin: number | null; greenAhead: number }

export default function MapView3D(props: Props) {
  const { units, incidents, hospitals, focusId, signals, activeSignals } = props;
  const el = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [ready, setReady] = useState(false);
  const [card, setCard] = useState<FollowCard | null>(null);
  const ambs = useRef(new Map<string, Amb>());
  const three = useRef<{ scene: any; attach: (a: Amb) => void } | null>(null);
  const incRef = useRef(incidents); incRef.current = incidents;
  const sigRef = useRef(activeSignals); sigRef.current = activeSignals;
  const dispatchRef = useRef(props.onMapDispatch); dispatchRef.current = props.onMapDispatch;
  const failRef = useRef(props.onFail); failRef.current = props.onFail;
  const follow = useRef<{ id: string; start: { center: Pt; zoom: number; pitch: number; bearing: number }; t: number; hdg: number } | null>(null);
  const tracks = useRef(new Map<string, Track>());
  const hospMarkers = useRef(new Map<string, { mk: maplibregl.Marker; el: HTMLDivElement }>());
  const incMarkers = useRef(new Map<string, { mk: maplibregl.Marker; el: HTMLDivElement }>());
  const routeSig = useRef("");

  function trackFor(status: string, incidentId: string): Track | null {
    const inc = incRef.current.find((i) => i.id === incidentId);
    const route = !inc ? null : status === "EN_ROUTE" ? inc.routeToScene : status === "TRANSPORTING" ? inc.routeToHospital : null;
    if (!inc || !route || route.length < 2) return null;
    const key = `${inc.id}:${status}:${route.length}`;
    let t = tracks.current.get(key);
    if (!t) { t = makeTrack(route); tracks.current.set(key, t); }
    return t;
  }

  function startFollow(id: string) {
    const m = mapRef.current, a = ambs.current.get(id);
    if (!m || !a) return;
    follow.current = { id, start: { center: m.getCenter().toArray() as Pt, zoom: m.getZoom(), pitch: m.getPitch(), bearing: m.getBearing() }, t: 0, hdg: a.hdg };
    setCard(cardFor(id));
  }
  function stopFollow() {
    if (!follow.current) return;
    follow.current = null;
    setCard(null);
    mapRef.current?.flyTo({ ...HOME, padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: 1300 });
  }
  function cardFor(id: string): FollowCard | null {
    const a = ambs.current.get(id);
    if (!a) return null;
    const inc = incRef.current.find((i) => i.id === a.incidentId);
    let kmLeft: number | null = null, etaMin: number | null = null;
    if (a.track && inc) {
      const left = Math.max(0, a.track.len - project(a.track, a.pos).d);
      kmLeft = left / 1000;
      const legMin = a.status === "EN_ROUTE" ? inc.etaSceneMin : inc.etaHospitalMin;
      if (legMin && a.track.len > 0) etaMin = Math.max(0, Math.round(legMin * (left / a.track.len)));
    }
    const greenAhead = sigRef.current.filter((s) => s.unitId === id && s.state !== "CLEARED").length;
    return { id, level: a.level, status: a.status, inc, kmLeft, etaMin, greenAhead };
  }

  // ---------- the map ----------
  useEffect(() => {
    if (!el.current) return;
    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container: el.current, style: STYLE, ...HOME, maxPitch: 80,
        attributionControl: { compact: true, customAttribution: "Ambulance model: Poly by Google, CC-BY 3.0" },
        canvasContextAttributes: { antialias: true },
      });
    } catch {
      failRef.current("this browser cannot draw the 3D map (WebGL)");
      return;
    }
    mapRef.current = map;
    const failTimer = window.setTimeout(() => { if (!map.isStyleLoaded()) failRef.current("the 3D map data did not load"); }, 12000);
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "bottom-right");
    let raf = 0, last = performance.now(), cardTick = 0;

    map.on("load", () => {
      window.clearTimeout(failTimer);
      // The basemap in greys of the same lightness, so the map matches the control room's palette.
      for (const layer of map.getStyle().layers) {
        if (layer.id.startsWith("gh-")) continue;
        for (const [prop, value] of Object.entries((layer as { paint?: Record<string, unknown> }).paint ?? {})) {
          if (!prop.endsWith("color")) continue;
          try { map.setPaintProperty(layer.id, prop as any, greyed(value)); } catch { /* a value MapLibre will not take back: leave it */ }
        }
      }
      try { map.setSky({ "sky-color": "#0f0f10", "horizon-color": "#262628", "fog-color": "#121213", "sky-horizon-blend": 0.6, "horizon-fog-blend": 0.6, "fog-ground-blend": 0.4 }); } catch { /* older style spec */ }
      map.setLight({ anchor: "map", color: "#f1efe9", intensity: 0.45, position: [1.3, 210, 40] });
      if (map.getLayer("building")) map.setLayoutProperty("building", "visibility", "none");
      map.addImage("gh-windows", windowPattern());
      const firstLabel = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
      // Many Noida buildings have no height in OpenStreetMap: give those a plausible 9-25 m so the city reads as a city.
      const H: any = ["coalesce", ["get", "render_height"], 0];
      map.addLayer({
        id: "gh-buildings", type: "fill-extrusion", source: "openmaptiles", "source-layer": "building", minzoom: 12.5,
        paint: {
          "fill-extrusion-pattern": "gh-windows",
          "fill-extrusion-height": ["case", [">", H, 7], H, ["+", 9, ["*", 4, ["%", ["to-number", ["id"], 0], 5]]]],
          "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
          "fill-extrusion-opacity": 0.96,
        },
      }, firstLabel);
      const empty = { type: "FeatureCollection", features: [] } as GeoJSON.FeatureCollection;
      map.addSource("gh-hosp", { type: "geojson", data: empty });
      map.addLayer({ id: "gh-hosp", type: "fill-extrusion", source: "gh-hosp", paint: {
        "fill-extrusion-color": ["get", "c"], "fill-extrusion-height": ["get", "h"], "fill-extrusion-base": ["get", "b"], "fill-extrusion-opacity": 1,
      } }, firstLabel);
      map.addSource("gh-sig", { type: "geojson", data: empty });
      map.addLayer({ id: "gh-sig", type: "circle", source: "gh-sig", minzoom: 12.5, paint: {
        "circle-radius": 2.6, "circle-color": C.idle, "circle-stroke-color": C.ink, "circle-stroke-width": 1,
      } });
      map.addSource("gh-routes", { type: "geojson", data: empty });
      map.addLayer({ id: "gh-route-glow", type: "line", source: "gh-routes", filter: ["==", ["get", "kind"], "hosp"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": C.ink, "line-width": ["case", ["get", "strong"], 8, 5], "line-opacity": 0.55 } });
      map.addLayer({ id: "gh-route-hosp", type: "line", source: "gh-routes", filter: ["==", ["get", "kind"], "hosp"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": C.transit, "line-width": ["case", ["get", "strong"], 4.5, 2.5], "line-opacity": ["case", ["get", "strong"], 0.95, 0.5] } });
      map.addLayer({ id: "gh-route-scene", type: "line", source: "gh-routes", filter: ["==", ["get", "kind"], "scene"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": C.accent, "line-width": 4.5, "line-dasharray": [0.6, 2.2] } });
      map.addSource("gh-sig-active", { type: "geojson", data: empty });
      map.addLayer({ id: "gh-sig-glow", type: "circle", source: "gh-sig-active", paint: {
        "circle-radius": 9, "circle-color": ["get", "c"], "circle-opacity": 0.2 } });
      map.addLayer({ id: "gh-sig-active", type: "circle", source: "gh-sig-active", paint: {
        "circle-radius": 5.5, "circle-color": ["get", "c"], "circle-stroke-color": C.ink, "circle-stroke-width": 2 } });
      map.addLayer(ambulanceLayer());
      setReady(true);
      raf = requestAnimationFrame(frame);
    });

    // Tap an ambulance to follow it; tap anywhere else to dispatch an ambulance to that point.
    map.on("click", (ev) => {
      let best: string | null = null, bestD = 42;
      for (const a of ambs.current.values()) {
        const p = map.project(a.pos), dd = Math.hypot(p.x - ev.point.x, p.y - ev.point.y);
        if (dd < bestD) { bestD = dd; best = a.id; }
      }
      if (best) { startFollow(best); return; }
      if (follow.current) return;
      const { lat, lng } = ev.lngLat;
      const box = document.createElement("div");
      box.className = "map-pop";
      box.innerHTML = `<div class="pop-title">Dispatch to this point</div>
        <select><option value="trauma">Road trauma</option><option value="cardiac">Cardiac</option>
        <option value="neuro">Head injury / stroke</option><option value="burns">Burns</option>
        <option value="pediatric">Child</option><option value="obstetric">Pregnancy</option></select>
        <select><option value="5">Severity 5 - critical</option><option value="4" selected>Severity 4 - serious</option>
        <option value="3">Severity 3 - urgent</option><option value="2">Severity 2</option></select>
        <button>Dispatch</button>`;
      const [inj, sev] = Array.from(box.querySelectorAll("select"));
      const popup = new maplibregl.Popup({ className: "gh-pop", maxWidth: "260px" }).setLngLat(ev.lngLat).setDOMContent(box).addTo(map);
      box.querySelector("button")!.onclick = () => { dispatchRef.current(lat, lng, inj.value, Number(sev.value)); popup.remove(); };
    });
    // Dragging the map hands the camera back to the operator.
    map.on("dragstart", () => { if (follow.current) { follow.current = null; setCard(null); map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 }); } });
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") stopFollow(); };
    window.addEventListener("keydown", onKey);

    function frame(now: number) {
      const dt = Math.min(0.1, (now - last) / 1000); last = now;
      const z = map.getZoom(), mpp = (40075016.686 * Math.cos(rad(LAT0))) / (512 * 2 ** z);
      const lift = -Math.max(40, Math.min(200, (3.4 / mpp) * Math.sin(rad(90 - map.getPitch() * 0.6)) + 30));
      for (const a of ambs.current.values()) {
        const f = Math.min(1, (now - a.t0) / MOVE_MS);
        if (a.track) {
          const d = a.dFrom + (a.dTo - a.dFrom) * f;
          a.pos = pointAt(a.track, d);
          const hb = pointAt(a.track, d - 3), ha = pointAt(a.track, d + 9);
          if (meters(hb, ha) > 1) a.tgtHdg = bearing(hb, ha);
        } else {
          a.pos = [a.from[0] + (a.to[0] - a.from[0]) * f, a.from[1] + (a.to[1] - a.from[1]) * f];
          if (meters(a.from, a.to) > 2) a.tgtHdg = bearing(a.from, a.to);
        }
        const diff = ((a.tgtHdg - a.hdg + 540) % 360) - 180;
        a.hdg = (a.hdg + diff * Math.min(1, dt * 7) + 360) % 360;
        a.tag.setLngLat(a.pos);
        a.tag.setOffset([0, lift]);
      }
      const fw = follow.current, a = fw ? ambs.current.get(fw.id) : undefined;
      if (fw && a) {
        fw.t = Math.min(1, fw.t + dt / 1.6);
        const diff = ((a.hdg - fw.hdg + 540) % 360) - 180;
        fw.hdg = (fw.hdg + diff * Math.min(1, dt * 2.5) + 360) % 360;
        const e = fw.t * fw.t * (3 - 2 * fw.t), lerp = (x: number, y: number) => x + (y - x) * e;
        const bd = ((fw.hdg - fw.start.bearing + 540) % 360) - 180;
        map.jumpTo({
          center: [lerp(fw.start.center[0], a.pos[0]), lerp(fw.start.center[1], a.pos[1])],
          zoom: lerp(fw.start.zoom, 18.4), pitch: lerp(fw.start.pitch, 70), bearing: fw.start.bearing + bd * e,
          padding: { top: Math.round(lerp(0, 0.4 * map.getContainer().clientHeight)), bottom: 0, left: 0, right: 0 },
        });
        if ((cardTick += dt) > 0.5) { cardTick = 0; setCard(cardFor(fw.id)); }
      } else if (fw && !a) { follow.current = null; setCard(null); }
      raf = requestAnimationFrame(frame);
    }

    function ambulanceLayer(): maplibregl.CustomLayerInterface {
      let renderer: any, camera: any, scene: any, origin: maplibregl.MercatorCoordinate, s = 1, model: { unit: any; topZ: number } | null = null;
      const attach = (a: Amb) => {
        if (!model || !scene || a.obj) return;
        a.obj = model.unit.clone(true);
        const lamp = (c: number) => new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.35, 0.25), new THREE.MeshBasicMaterial({ color: c }));
        a.red = lamp(0xff2020); a.blue = lamp(0x2060ff);
        a.red.position.set(-0.45, 0.9, model.topZ + 0.12); a.blue.position.set(0.45, 0.9, model.topZ + 0.12);
        a.halo = new THREE.Mesh(new THREE.CircleGeometry(5, 40), new THREE.MeshBasicMaterial({ color: 0xff2020, transparent: true, opacity: 0.18, depthWrite: false }));
        a.halo.position.z = 0.15;
        a.obj.add(a.red, a.blue, a.halo);
        scene.add(a.obj);
      };
      return {
        id: "gh-ambulances", type: "custom", renderingMode: "3d",
        onAdd(m, gl) {
          camera = new THREE.Camera();
          scene = new THREE.Scene();
          scene.add(new THREE.AmbientLight(0xffffff, 1.6));
          const sun = new THREE.DirectionalLight(0xffffff, 2.2); sun.position.set(30, -40, 80); scene.add(sun);
          origin = maplibregl.MercatorCoordinate.fromLngLat(HOME.center, 0);
          s = origin.meterInMercatorCoordinateUnits();
          renderer = new THREE.WebGLRenderer({ canvas: m.getCanvas(), context: gl, antialias: true });
          renderer.autoClear = false;
          three.current = { scene, attach };
          loadModel().then((mdl) => { model = mdl; for (const a of ambs.current.values()) attach(a); })
            .catch(() => failRef.current("the ambulance model did not load"));
        },
        render(_gl, args) {
          const z = map.getZoom(), mpp = (40075016.686 * Math.cos(rad(LAT0))) / (512 * 2 ** z);
          const grow = Math.min(30, Math.max(1, (mpp * 46) / AMB_LEN));  // visible from afar, real size up close
          const flash = Math.floor(performance.now() / 260) % 2 === 0;
          for (const a of ambs.current.values()) {
            if (!a.obj) continue;
            const mc = maplibregl.MercatorCoordinate.fromLngLat(a.pos, 0);
            a.obj.position.set((mc.x - origin.x) / s, -(mc.y - origin.y) / s, 0);
            a.obj.rotation.z = -rad(a.hdg);
            a.obj.scale.setScalar(follow.current?.id === a.id ? grow * 1.5 : grow);   // the followed one reads better a bit larger
            const siren = SIREN.has(a.status);
            a.red.material.color.setHex(siren ? (flash ? 0xff2020 : 0x330000) : 0x552222);
            a.blue.material.color.setHex(siren ? (flash ? 0x001040 : 0x2a6bff) : 0x222255);
            a.halo.visible = siren;
            a.halo.material.color.setHex(flash ? 0xff2020 : 0x2a6bff);
          }
          const l = new THREE.Matrix4().makeTranslation(origin.x, origin.y, origin.z).scale(new THREE.Vector3(s, -s, s));
          camera.projectionMatrix = new THREE.Matrix4().fromArray(args.defaultProjectionData.mainMatrix).multiply(l);
          renderer.resetState();
          renderer.render(scene, camera);
          map.triggerRepaint();
        },
      };
    }

    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(failTimer);
      window.removeEventListener("keydown", onKey);
      three.current = null;
      for (const a of ambs.current.values()) a.tag.remove();
      ambs.current.clear();
      hospMarkers.current.clear();
      incMarkers.current.clear();
      routeSig.current = "";
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // ---------- ambulances (Java 108 dispatch) ----------
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const now = performance.now(), seen = new Set<string>();
    for (const u of units) {
      seen.add(u.unitId);
      const to: Pt = [u.lon, u.lat];
      let a = ambs.current.get(u.unitId);
      if (!a) {
        const tagEl = document.createElement("div");
        tagEl.className = "tag3d";
        tagEl.onclick = (e) => { e.stopPropagation(); startFollow(u.unitId); };
        const tag = new maplibregl.Marker({ element: tagEl }).setLngLat(to).addTo(map);
        a = { id: u.unitId, level: u.level, status: u.status, incidentId: u.incidentId, from: to, to, t0: now, pos: to,
          hdg: 0, tgtHdg: 0, track: null, dFrom: 0, dTo: 0, tag, tagEl };
        ambs.current.set(u.unitId, a);
        three.current?.attach(a);
      } else if (to[0] !== a.to[0] || to[1] !== a.to[1] || u.status !== a.status) {
        const jump = meters(a.pos, to) > 1500;                       // a new shift or a reset: no gliding
        a.from = jump ? to : a.pos; a.to = to; a.t0 = now;
        const t = trackFor(u.status, u.incidentId);
        a.track = null;
        if (t && !jump) {
          const p0 = project(t, a.from), p1 = project(t, to);
          if (p0.off < 40 && p1.off < 40 && p1.d >= p0.d - 2 && p1.d - p0.d < 800) { a.track = t; a.dFrom = p0.d; a.dTo = p1.d; }
        }
      }
      a.status = u.status; a.incidentId = u.incidentId; a.level = u.level;
      a.tagEl.textContent = `${u.unitId.slice(-2)} ${u.level}`;
      a.tagEl.style.borderColor = STATUS_COLOR[u.status] ?? C.busy;
      a.tagEl.title = `${u.unitId} (${u.level}) · ${STATUS_TEXT[u.status] ?? u.status}${u.incidentId ? " · " + u.incidentId : ""} · ${u.station}\nClick to follow`;
    }
    for (const [id, a] of ambs.current) if (!seen.has(id)) {
      a.tag.remove();
      if (a.obj) three.current?.scene.remove(a.obj);
      ambs.current.delete(id);
    }
  }, [ready, units]);

  // ---------- hospitals (.NET hospital network): white buildings, a red cross on the roof ----------
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !hospitals.length) return;
    const feats: GeoJSON.Feature[] = [];
    const poly = (ring: Pt[], h: number, b: number, c: string): GeoJSON.Feature =>
      ({ type: "Feature", properties: { h, b, c }, geometry: { type: "Polygon", coordinates: [ring] } });
    for (const h of hospitals) {
      const c: Pt = [h.lon, h.lat];
      feats.push(poly(rect(c, 78, 46), 34, 0, "#e9eef3"));
      feats.push(poly(rect([c[0], c[1] - 30 / KY], 30, 10), 5, 0, "#d11a2a"));                 // emergency entrance canopy
      feats.push(poly(rect([c[0] - 33 / KX, c[1]], 6, 40), 30, 4, "#a9b2ba"));                 // glass stair tower
      feats.push(poly(rect([c[0], c[1] + 8 / KY], 34, 9), 34.8, 34, "#e11d2e"));               // red cross on the roof
      feats.push(poly(rect([c[0], c[1] + 8 / KY], 9, 30), 34.8, 34, "#e11d2e"));
      const tone = h.icuFree === 0 ? "full" : h.icuFree <= 1 ? "low" : "ok";
      const text = `<b>+</b>${h.name}<i class="${tone}">ICU ${h.icuFree}</i>`;
      const tip = `${h.name}\n${h.area} · Trauma L${h.traumaLevel}\nICU ${h.icuFree}/${h.icuTotal} · ${h.specialties.join(", ")}`;
      const cur = hospMarkers.current.get(h.id);
      if (cur) { if (cur.el.innerHTML !== text) cur.el.innerHTML = text; cur.el.title = tip; }
      else {
        const e = document.createElement("div"); e.className = "hosp3d"; e.innerHTML = text; e.title = tip;
        hospMarkers.current.set(h.id, { mk: new maplibregl.Marker({ element: e, offset: [0, -58] }).setLngLat(c).addTo(map), el: e });
      }
    }
    (map.getSource("gh-hosp") as maplibregl.GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: feats });
  }, [ready, hospitals]);

  // ---------- incidents and routes ----------
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const seen = new Set<string>();
    for (const i of incidents) {
      seen.add(i.id);
      const active = i.phase !== "HANDED_OVER";
      const cls = i.phase === "HANDED_OVER" ? " done" : i.phase === "QUEUED" ? " queued" : i.phase === "FAILED" ? " failed" : "";
      const html = `<div class="inc${cls}"><div class="ring"></div><div class="dot"></div><label>${i.id}</label></div>`;
      const tip = `${i.id} ${i.summary}\n${PHASE_TEXT[i.phase] ?? i.phase}${i.hospitalName ? ` · ${i.hospitalName}` : ""}`;
      let cur = incMarkers.current.get(i.id);
      if (!cur) {
        const e = document.createElement("div"); e.className = "inc3d";
        cur = { mk: new maplibregl.Marker({ element: e }).setLngLat([i.lon, i.lat]).addTo(map), el: e };
        incMarkers.current.set(i.id, cur);
      }
      if (cur.el.innerHTML !== html) cur.el.innerHTML = html;
      cur.el.title = tip;
      cur.el.style.opacity = active ? "1" : "0.45";
    }
    for (const [id, m] of incMarkers.current) if (!seen.has(id)) { m.mk.remove(); incMarkers.current.delete(id); }
    const sig = incidents.map((i) => `${i.id}:${i.phase}:${i.routeToScene?.length ?? 0}:${i.routeToHospital?.length ?? 0}`).join("|");
    if (sig !== routeSig.current) {
      routeSig.current = sig;
      const feats: GeoJSON.Feature[] = [];
      for (const i of incidents) {
        if (i.phase === "HANDED_OVER") continue;
        if (i.phase === "EN_ROUTE" && i.routeToScene && i.routeToScene.length > 1)
          feats.push({ type: "Feature", properties: { kind: "scene", strong: true }, geometry: { type: "LineString", coordinates: i.routeToScene.map(ll) } });
        if (i.routeToHospital && i.routeToHospital.length > 1)
          feats.push({ type: "Feature", properties: { kind: "hosp", strong: i.phase === "TRANSPORTING" }, geometry: { type: "LineString", coordinates: i.routeToHospital.map(ll) } });
      }
      (map.getSource("gh-routes") as maplibregl.GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: feats });
    }
  }, [ready, incidents]);

  // ---------- traffic signals (Node.js): every junction faintly, the corridor ones in colour ----------
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !signals.length) return;
    (map.getSource("gh-sig") as maplibregl.GeoJSONSource | undefined)?.setData({ type: "FeatureCollection",
      features: signals.map((s) => ({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [s.lon, s.lat] } })) });
    if (el.current) el.current.dataset.signals = String(signals.length);
  }, [ready, signals]);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    (map.getSource("gh-sig-active") as maplibregl.GeoJSONSource | undefined)?.setData({ type: "FeatureCollection",
      features: activeSignals.map((s) => ({ type: "Feature", properties: { c: SIGNAL_COLOR[s.state] ?? C.idle }, geometry: { type: "Point", coordinates: [s.lon, s.lat] } })) });
  }, [ready, activeSignals]);

  // ---------- fly to the incident the operator picked ----------
  const flown = useRef<string | null>(null);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !focusId || flown.current === focusId) return;
    const i = incidents.find((x) => x.id === focusId);
    if (!i) return;
    flown.current = focusId;
    if (follow.current) { follow.current = null; setCard(null); }
    const b = new maplibregl.LngLatBounds([i.lon, i.lat], [i.lon, i.lat]);
    if (i.routeToScene?.length) b.extend(ll(i.routeToScene[0]));
    if (i.hospitalLat && i.hospitalLon) b.extend([i.hospitalLon, i.hospitalLat]);
    map.fitBounds(b, { padding: { top: 90, bottom: 90, left: 90, right: 90 }, maxZoom: 15.6, pitch: 55, bearing: map.getBearing(), duration: 1000 });
  }, [ready, focusId, incidents]);

  return (
    <>
      <div ref={el} className="map map3d" />
      {card && (
        <div className="follow-card" style={{ borderLeftColor: STATUS_COLOR[card.status] ?? C.transit }}>
          <div className="fc-title">Following {card.id} <span>{card.level}</span></div>
          <div>{STATUS_TEXT[card.status] ?? card.status}{card.inc ? ` · ${card.inc.id}` : ""}</div>
          {card.inc?.hospitalName && card.status !== "AVAILABLE" &&
            <div>→ {card.inc.hospitalName}{card.inc.reservation ? " · ICU bed held" : ""}</div>}
          {card.kmLeft !== null && <div className="fc-muted">{card.kmLeft.toFixed(1)} km to go{card.etaMin !== null ? (card.etaMin < 1 ? " · arriving" : ` · about ${card.etaMin} min`) : ""}</div>}
          {card.greenAhead > 0 && <div className="fc-green">{card.greenAhead} signal{card.greenAhead === 1 ? "" : "s"} held green ahead</div>}
          <button onClick={stopFollow}>Exit follow</button>
        </div>
      )}
      {!card && ready && <div className="map3d-hint">Click an ambulance to follow it · right-drag to tilt and turn</div>}
    </>
  );
}
