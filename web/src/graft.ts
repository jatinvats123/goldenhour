// The browser talks to the Python command engine and the .NET hospital network through generated
// Graft packages. There is no fetch(), no REST route and no hand-written client in this app.
import { ControlRoom, GraftConfig as CommandConfig } from "@graft/pypi-goldenhour-command";
import { HospitalRegistry, GraftConfig as HospitalConfig } from "@graft/nuget-hospitalnetwork";
import type { TraceEntry } from "./types";

const host = window.location.hostname || "localhost";
CommandConfig.host = `ws://${host}:7301/ws`;
HospitalConfig.host = `ws://${host}:7201/ws`;

type Listener = (e: TraceEntry) => void;
const listeners = new Set<Listener>();
let seq = 0;

export function onBrowserCall(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

async function traced<T>(to: "python" | "dotnet", method: string, kind: TraceEntry["kind"], fn: () => Promise<T>,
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

export const command = {
  snapshot: (since: number) =>
    traced("python", "ControlRoom.snapshot", "poll", () => ControlRoom.snapshot(since)),
  report: (text: string) =>
    traced("python", "ControlRoom.reportCall", "action", () => ControlRoom.reportCall(text), text.slice(0, 70)),
  dispatchAt: (lat: number, lon: number, injury: string, severity: number) =>
    traced("python", "ControlRoom.dispatchAt", "action", () => ControlRoom.dispatchAt(lat, lon, injury, severity),
      `${injury} sev ${severity}`),
  reset: () => traced("python", "ControlRoom.newShift", "action", () => ControlRoom.newShift()),
};

export const hospitals = {
  board: () => traced("dotnet", "HospitalRegistry.boardJson", "poll", () => HospitalRegistry.boardJson()),
  updateIcu: (hospitalId: string, delta: number) =>
    traced("dotnet", "HospitalRegistry.updateIcuBeds", "action", () => HospitalRegistry.updateIcuBeds(hospitalId, delta),
      `${hospitalId} ${delta > 0 ? "+" : ""}${delta} ICU`),
};
