"use strict";
/**
 * Noida traffic signal controller, written in Node.js.
 *
 * In a real city the signals belong to a separate traffic-management system, run by another department and
 * vendor. This is a small simulation of one: the GoldenHour command engine (Python) asks it for a "green
 * corridor" along an ambulance's route, and the control room (browser) reads the signal states for its map.
 * Graftcode Gateway hosts this file and both callers use generated Grafts, so there is no HTTP API here.
 */
const fs = require("fs");
const path = require("path");

const SIGNALS = JSON.parse(fs.readFileSync(path.join(__dirname, "signals.json"), "utf8")).signals;
const ON_ROUTE_M = 35; // a signal within 35 m of the route controls the ambulance's path
// Assumptions behind "minutes saved" (shown in the control room):
const AVG_RED_WAIT_SEC = 45; // average wait at a red light at a Noida junction at peak hour
const RED_CHANCE = 0.5; // chance of meeting a red light when the signal is not pre-empted
const MAX_SAVING_SHARE = 0.25; // never claim more than 25% of a leg's driving time

const corridors = new Map(); // unitId -> { unitId, incidentId, legs: { scene, hospital } }
const totals = { corridors: 0, signalsPreempted: 0, secondsSaved: 0 };

function toXY(lat, lon, lat0) {
  const k = Math.PI / 180;
  return [lon * k * 6371000 * Math.cos(lat0 * k), lat * k * 6371000];
}

/** Signals within ON_ROUTE_M of the polyline, ordered by how far along the route they are (0..1). */
function signalsOnRoute(route) {
  if (!Array.isArray(route) || route.length < 2) return [];
  const lat0 = route[0][0];
  const pts = route.map(([la, lo]) => toXY(la, lo, lat0));
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  const total = cum[cum.length - 1] || 1;
  const found = [];
  for (const s of SIGNALS) {
    const [px, py] = toXY(s.lat, s.lon, lat0);
    let best = Infinity;
    let along = 0;
    for (let i = 1; i < pts.length; i++) {
      const [ax, ay] = pts[i - 1];
      const [bx, by] = pts[i];
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy || 1e-9;
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
      const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (d < best) {
        best = d;
        along = cum[i - 1] + t * Math.sqrt(len2);
      }
    }
    if (best <= ON_ROUTE_M) found.push({ id: s.id, name: s.name, frac: along / total });
  }
  return found.sort((a, b) => a.frac - b.frac);
}

function planLeg(route, driveSec) {
  const signals = signalsOnRoute(route);
  const saved = Math.min(signals.length * RED_CHANCE * AVG_RED_WAIT_SEC, Math.max(0, driveSec) * MAX_SAVING_SHARE);
  return { signals, savedSec: Math.round(saved), start: 0, end: 0, lead: 0, active: false };
}

class TrafficSignals {
  /**
   * Plan a green corridor for an ambulance. sceneRouteJson and hospitalRouteJson are JSON arrays of
   * [lat, lon] along the roads; driveSceneSec and driveHospitalSec are each leg's driving time without help.
   * Returns JSON with the signals on each leg and the seconds saved by holding them green.
   */
  static planCorridor(unitId, incidentId, sceneRouteJson, hospitalRouteJson, driveSceneSec, driveHospitalSec) {
    // Planning again for the same incident (the patient now needs a different hospital) replaces only the
    // hospital leg: the scene leg, which may already be running, is kept and not counted twice. A hospital
    // leg already running (the ambulance is being diverted) gives back its count; the new leg counts instead.
    const old = corridors.get(String(unitId));
    const replan = old && old.incidentId === String(incidentId);
    if (replan && old.legs.hospital.active) {
      totals.signalsPreempted -= old.legs.hospital.signals.length;
      totals.secondsSaved -= old.legs.hospital.savedSec;
    }
    const legs = {
      scene: replan ? old.legs.scene : planLeg(JSON.parse(sceneRouteJson || "[]"), Number(driveSceneSec)),
      hospital: planLeg(JSON.parse(hospitalRouteJson || "[]"), Number(driveHospitalSec)),
    };
    corridors.set(String(unitId), { unitId: String(unitId), incidentId: String(incidentId), legs });
    if (!replan) totals.corridors += 1;
    const view = (l) => ({ signals: l.signals.map((s) => s.name), count: l.signals.length, savedSec: l.savedSec });
    return JSON.stringify({
      unitId, incidentId, scene: view(legs.scene), hospital: view(legs.hospital),
      assumptions: `${Math.round(RED_CHANCE * 100)}% chance of a red light, ${AVG_RED_WAIT_SEC} s average wait`,
    });
  }

  /**
   * Start the green wave for one leg ("scene" or "hospital"). startEpoch and endEpoch are the wall-clock
   * seconds when the ambulance starts and finishes the leg; each signal turns green leadSec before the
   * ambulance reaches it. Returns how many signals the wave covers.
   */
  static startLeg(unitId, leg, startEpoch, endEpoch, leadSec) {
    const c = corridors.get(String(unitId));
    const l = c && c.legs[leg];
    if (!l) return 0;
    Object.assign(l, { start: Number(startEpoch), end: Number(endEpoch), lead: Number(leadSec), active: true });
    totals.signalsPreempted += l.signals.length;
    totals.secondsSaved += l.savedSec;
    return l.signals.length;
  }

  /** The ambulance has finished: its signals go back to their normal cycle. */
  static endCorridor(unitId) {
    return corridors.delete(String(unitId));
  }

  /** Every signal for the map, with state NORMAL, SCHEDULED (green wave coming), GREEN or CLEARED. */
  static signalsJson() {
    return JSON.stringify(currentStates(false));
  }

  /** Only the signals that are part of a green corridor right now (the map's frequent poll). */
  static activeSignalsJson() {
    return JSON.stringify(currentStates(true));
  }

  /** Totals for the control room: corridors run, signals pre-empted and minutes saved this shift. */
  static statsJson() {
    return JSON.stringify({
      corridors: totals.corridors, signalsPreempted: totals.signalsPreempted,
      minutesSaved: Math.round(totals.secondsSaved / 6) / 10, activeCorridors: corridors.size,
      assumptions: `${Math.round(RED_CHANCE * 100)}% chance of a red light, ${AVG_RED_WAIT_SEC} s average wait`,
    });
  }

  /** Runtime version, for the control room's header. */
  static runtimeInfo() {
    return `Node.js ${process.version} on ${process.platform}`;
  }

  /** New shift: all signals back to their normal cycle and totals cleared. */
  static resetSignals() {
    corridors.clear();
    Object.assign(totals, { corridors: 0, signalsPreempted: 0, secondsSaved: 0 });
    return true;
  }
}

function currentStates(activeOnly) {
    const now = Date.now() / 1000;
    const state = new Map();
    for (const c of corridors.values()) {
      for (const leg of Object.values(c.legs)) {
        if (!leg.active) continue;
        for (const s of leg.signals) {
          const at = leg.start + s.frac * (leg.end - leg.start);
          const st = now > at + 1 ? "CLEARED" : now >= at - leg.lead ? "GREEN" : "SCHEDULED";
          const rank = { GREEN: 3, SCHEDULED: 2, CLEARED: 1 }[st];
          const prev = state.get(s.id);
          if (!prev || rank > prev.rank) state.set(s.id, { st, rank, unitId: c.unitId });
        }
      }
    }
    const list = activeOnly ? SIGNALS.filter((s) => state.has(s.id)) : SIGNALS;
    return list.map((s) => {
      const x = state.get(s.id);
      return { id: s.id, name: s.name, lat: s.lat, lon: s.lon, state: x ? x.st : "NORMAL", unitId: x ? x.unitId : "" };
    });
}

module.exports = { TrafficSignals };
