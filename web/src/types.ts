export type LatLon = [number, number];

export interface Step {
  label: string;
  runtime: "java" | "dotnet" | "python" | "gemini";
  ms: number;
  detail: string;
}

export interface Incident {
  id: string;
  source: "ui" | "agent";
  callText: string;
  createdAt: number;
  category: string;
  severity: number;
  casualties: number;
  incidentType: string;
  summary: string;
  locationText: string;
  landmark: string;
  bloodGroup: string;
  parser: string;
  lat: number;
  lon: number;
  phase: "PLANNING" | "EN_ROUTE" | "ON_SCENE" | "TRANSPORTING" | "HANDED_OVER" | "FAILED";
  steps: Step[];
  routeToScene?: LatLon[];
  routeToHospital?: LatLon[];
  unitId: string;
  unitLevel: string;
  ticket: string;
  hospitalId: string;
  hospitalName: string;
  hospitalLat: number;
  hospitalLon: number;
  reservation: string;
  alert: string;
  alternatives: { name: string; eta: number; icu: number }[];
  etaSceneMin: number;
  etaHospitalMin: number;
  projectedTotalMin: number;
  withinGoldenHour: boolean;
  actualTotalMin?: number;
  unitPos: LatLon | null;
  elapsedMin: number;
  goldenHourLeftMin: number;
}

export interface Unit {
  unitId: string;
  level: string;
  station: string;
  lat: number;
  lon: number;
  status: string;
  incidentId: string;
  crew: string;
}

export interface TraceEntry {
  id: number | string;
  t: number;
  from: string;
  to: string;
  method: string;
  ms: number;
  ok: boolean;
  kind: "action" | "poll" | "gps";
  detail: string;
}

export interface Snapshot {
  now: number;
  simSpeed: number;
  incidents: Incident[];
  units: Unit[];
  trace: TraceEntry[];
  stats: Record<string, { calls: number; avgMs: number }>;
  runtimes: { python: string; java: string; dotnet: string };
  parser: { last: string; error: string };
}

export interface Hospital {
  id: string;
  name: string;
  area: string;
  lat: number;
  lon: number;
  traumaLevel: number;
  icuFree: number;
  icuTotal: number;
  generalFree: number;
  specialties: string[];
  blood: Record<string, number>;
  inbound: { id: string; incidentId: string; status: string; eta: number; summary: string; blood: string }[];
}
