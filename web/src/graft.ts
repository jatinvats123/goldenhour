// The browser talks to the Python command engine, the .NET hospital network and the Node.js traffic system
// through generated Graft packages. There is no fetch(), no REST route and no hand-written client in this app.
import { ControlRoom, GraftConfig as CommandConfig } from "@graft/pypi-goldenhour-command";
import { HospitalRegistry, GraftConfig as HospitalConfig } from "@graft/nuget-hospitalnetwork";
import { TrafficSignals, GraftConfig as TrafficConfig } from "@graft/npm-traffic-signals";
import type { TraceEntry } from "./types";

// On the control-room laptop the browser connects straight to each gateway. A phone opening the public tunnel
// link reaches them through the page's own origin (Vite forwards /gw/<system> to the gateway's WebSocket).
const host = window.location.hostname || "localhost";
const local = host === "localhost" || host === "127.0.0.1";
const wsOrigin = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}`;
const gateway = (system: string, port: number) => (local ? `ws://${host}:${port}/ws` : `${wsOrigin}/gw/${system}`);
CommandConfig.host = gateway("command", 7301);
HospitalConfig.host = gateway("hospital", 7201);
TrafficConfig.host = gateway("traffic", 7401);

type Listener = (e: TraceEntry) => void;
const listeners = new Set<Listener>();
let seq = 0;

export function onBrowserCall(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

async function traced<T>(to: "python" | "dotnet" | "node", method: string, kind: TraceEntry["kind"], fn: () => Promise<T>,
                         detail = ""): Promise<T> {
  const t0 = performance.now();
  let ok = false;
  try {
    const out = await fn();
    ok = true;
    return out;
  } finally {
    const entry: TraceEntry = {
      id: `b${++seq}`, t: Date.now() / 1000, from: "browser", to, method, ms: +(performance.now() - t0).toFixed(2),
      ok, kind, detail,
    };
    listeners.forEach((l) => l(entry));
  }
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export const command = {
  snapshot: (since: number) =>
    traced("python", "ControlRoom.snapshot", "poll", () => ControlRoom.snapshot(since)),
  report: (text: string) =>
    traced("python", "ControlRoom.reportCall", "action", () => ControlRoom.reportCall(text), text.slice(0, 70)),
  /** A spoken call. The npm Graft carries numbers, text and arrays but has no binary type yet (a Uint8Array is
   * refused), so the WAV recording travels as base64 text; Python turns it back into bytes for Gemini. */
  reportVoice: (wav: Uint8Array, transcript: string, fromPhone = false, lat = 0, lon = 0) =>
    traced("python", "ControlRoom.reportVoice", "action",
      () => ControlRoom.reportVoice(toBase64(wav), "audio/wav", transcript, fromPhone, lat, lon),
      `${(wav.length / 1024).toFixed(0)} KB voice call`),
  reportAt: (text: string, lat: number, lon: number) =>
    traced("python", "ControlRoom.reportCallAt", "action", () => ControlRoom.reportCallAt(text, lat, lon), text.slice(0, 70)),
  /** A photo of the scene from the caller's phone: base64 JPEG (the Graft has no binary type), for Gemini. */
  reportPhoto: (callId: string, jpegBase64: string) =>
    traced("python", "ControlRoom.reportPhoto", "action", () => ControlRoom.reportPhoto(callId, jpegBase64, "image/jpeg"),
      `${Math.round((jpegBase64.length * 3) / 4 / 1024)} KB photo`),
  incidentPhoto: (incidentId: string) =>
    traced("python", "ControlRoom.incidentPhoto", "action", () => ControlRoom.incidentPhoto(incidentId), incidentId),
  callStatus: (callId: string) =>
    traced("python", "ControlRoom.callStatus", "poll", () => ControlRoom.callStatus(callId)),
  track: (token: string) => traced("python", "ControlRoom.track", "poll", () => ControlRoom.track(token)),
  dispatchAt: (lat: number, lon: number, injury: string, severity: number) =>
    traced("python", "ControlRoom.dispatchAt", "action", () => ControlRoom.dispatchAt(lat, lon, injury, severity),
      `${injury} sev ${severity}`),
  festival: (calls: number) =>
    traced("python", "ControlRoom.festivalNight", "action", () => ControlRoom.festivalNight(calls), `${calls} calls`),
  reset: () => traced("python", "ControlRoom.newShift", "action", () => ControlRoom.newShift()),
};

export const hospitals = {
  board: () => traced("dotnet", "HospitalRegistry.boardJson", "poll", () => HospitalRegistry.boardJson()),
  updateIcu: (hospitalId: string, delta: number) =>
    traced("dotnet", "HospitalRegistry.updateIcuBeds", "action", () => HospitalRegistry.updateIcuBeds(hospitalId, delta),
      `${hospitalId} ${delta > 0 ? "+" : ""}${delta} ICU`),
  /** The hospital system books the transfer itself: .NET calls the Python engine through its NuGet Graft. */
  requestTransfer: (hospitalId: string, specialty: string, severity: number, reason: string) =>
    traced("dotnet", "HospitalRegistry.requestTransfer", "action",
      () => HospitalRegistry.requestTransfer(hospitalId, specialty, severity, reason), `${hospitalId} ${specialty} transfer`),
};

export const traffic = {
  all: () => traced("node", "TrafficSignals.signalsJson", "poll", () => TrafficSignals.signalsJson()),
  active: () => traced("node", "TrafficSignals.activeSignalsJson", "poll", () => TrafficSignals.activeSignalsJson()),
  stats: () => traced("node", "TrafficSignals.statsJson", "poll", () => TrafficSignals.statsJson()),
};

// Handy in the browser console during rehearsals (and for automated checks).
if (import.meta.env.DEV) (window as unknown as { gh: unknown }).gh = { command, hospitals, traffic };
