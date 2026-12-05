export type LatLon = [number, number];

export interface Step {
  label: string;
  runtime: "java" | "dotnet" | "python" | "gemini" | "node";
  ms: number;
  detail: string;
}

export interface Incident {
  id: string;
  source: "ui" | "agent" | "phone" | "festival" | "hospital";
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
  phase: "PLANNING" | "QUEUED" | "EN_ROUTE" | "ON_SCENE" | "TRANSPORTING" | "HANDED_OVER" | "FAILED";
  voice?: boolean;
  gps?: boolean;
  transferFrom?: string;
  trackToken: string;
  queuedAt?: number;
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
  corridor?: Corridor;
  unitPos: LatLon | null;
  elapsedMin: number;
  goldenHourLeftMin: number;
  // Engine clock times (unix seconds) of the current leg and of each arrival, used to draw the journey.
  legStart?: number;
  legEnd?: number;
  arrivedSceneAt?: number;
  arrivedHospitalAt?: number;
  leftSceneAt?: number;
  photo?: PhotoFinding;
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

/** The green corridor the Node.js traffic system planned for one ambulance. */
export interface Corridor {
  signals: number;
  savedMin: number;
  note: string;
  sceneSignals?: number;
  hospitalSignals?: number;
}

/** One traffic signal on the map. GREEN: held green for an ambulance; SCHEDULED: green wave coming. */
export interface Signal {
  id: string;
  name: string;
  lat: number;
  lon: number;
  state: "NORMAL" | "SCHEDULED" | "GREEN" | "CLEARED";
  unitId: string;
}

export interface TrafficStats {
  corridors: number;
  signalsPreempted: number;
  minutesSaved: number;
  activeCorridors: number;
  assumptions: string;
}

/** A call the engine is still understanding (Gemini) or has just turned into an incident. */
export interface CallState {
  id: string;
  text: string;
  source: string;
  status: "understanding" | "dispatched" | "failed";
  startedAt: number;
  incident: string | null;
  error: string;
  parser: string;
  voice?: boolean;
}

/** Where road routing runs: inside the engine's own process, or as its own service (ROUTING_HOST). */
export interface RoutingWhere {
  mode: "in-process" | "service" | "offline";
  host: string;
  python?: string;
  pid?: number;
}

export interface Snapshot {
  now: number;
  simSpeed: number;
  incidents: Incident[];
  units: Unit[];
  trace: TraceEntry[];
  stats: Record<string, { calls: number; avgMs: number }>;
  runtimes: { python: string; java: string; dotnet: string; node?: string; routing?: RoutingWhere };
  parser: { last: string; error: string };
  calls: CallState[];
  festival?: boolean;
}

/** What the family's tracking link (and the caller's phone) may see about one incident. */
export interface FamilyView {
  id: string;
  phase: Incident["phase"];
  category: string;
  severity: number;
  unitId: string;
  unitLevel: string;
  hospitalName: string;
  hospitalLat: number;
  hospitalLon: number;
  lat: number;
  lon: number;
  unitPos: LatLon | null;
  routeToScene?: LatLon[];
  routeToHospital?: LatLon[];
  etaSceneMin: number;
  etaHospitalMin: number;
  projectedTotalMin: number;
  withinGoldenHour: boolean;
  actualTotalMin?: number;
  elapsedMin: number;
  goldenHourLeftMin: number;
  corridor?: Corridor;
  minutesLeftThisLeg: number;
  bedHeld: boolean;
  hospitalAlerted: boolean;
  queuedAhead: number;
  now: number;
  simSpeed: number;
  trackToken?: string;
  summary?: string;
  error?: string;
}

/** What happened to the photo the caller sent: Gemini looking, then what it saw and what that changed. */
export interface PhotoStatus { status: "looking" | "done" | "failed"; error: string; injuries: string; outcome: string; n: number }

/** On the incident: what Gemini saw in the caller's photo. */
export interface PhotoFinding {
  injuries: string; hazards: string; relevant: boolean; confidence: string;
  severityBefore: number; categoryBefore: string; changed: boolean; outcome: string; at: number;
}

export interface CallStatus {
  call?: { id: string; status: CallState["status"]; error: string; text: string };
  photo?: PhotoStatus;
  incident?: FamilyView;
  error?: string;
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
  inbound: { id: string; incidentId: string; status: string; eta: number; summary: string; blood: string; kind?: string }[];
  transfers?: { callId: string; specialty: string; reason: string }[];
}
