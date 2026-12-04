// One palette for every screen and both maps. The same values are CSS variables in styles.css.
// Neutral graphite, one accent (gold: the golden hour), and status colours used only for state.
export const C = {
  accent: "#d9a441",   // brand; an ambulance driving to the scene; the golden-hour clock
  crit: "#d65a4e",     // on scene, critical, failed
  transit: "#6b9bd0",  // patient on the way to hospital
  ok: "#5fa572",       // free, handed over, signal held green, inside the golden hour
  busy: "#a3a29e",     // handing over at the hospital
  idle: "#7d7c79",     // nothing happening (a signal not on any route)
  ink: "#0f0f10",      // the darkest surface, for outlines on the map
};

export const STATUS_COLOR: Record<string, string> = {
  AVAILABLE: C.ok, EN_ROUTE: C.accent, ON_SCENE: C.crit, TRANSPORTING: C.transit, AT_HOSPITAL: C.busy,
};

// The family page shows the incident's phase, not the unit's status.
export const PHASE_COLOR: Record<string, string> = {
  EN_ROUTE: C.accent, ON_SCENE: C.crit, TRANSPORTING: C.transit, HANDED_OVER: C.ok,
};

export const SIGNAL_COLOR: Record<string, string> = { GREEN: C.ok, SCHEDULED: C.crit, CLEARED: C.accent };

/** A basemap colour turned to grey of the same lightness (alpha kept), so the map matches the control room. */
export function neutral(color: string): string {
  const x = document.createElement("canvas").getContext("2d");
  if (!x) return color;
  x.fillStyle = "#000";
  x.fillStyle = color;                         // the browser parses any CSS colour
  const v = String(x.fillStyle);               // "#rrggbb" or "rgba(r, g, b, a)"
  let r: number, g: number, b: number, a = 1;
  if (v.startsWith("#")) {
    [r, g, b] = [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16));
  } else {
    const m = v.match(/[\d.]+/g);
    if (!m) return color;
    [r, g, b] = m.slice(0, 3).map(Number);
    a = m[3] !== undefined ? Number(m[3]) : 1;
  }
  const y = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
  return a < 1 ? `rgba(${y}, ${y}, ${y}, ${a})` : `rgb(${y}, ${y}, ${y})`;
}
