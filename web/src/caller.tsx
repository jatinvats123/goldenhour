// The caller's phone (/report): share GPS, speak or type what happened, then watch the ambulance come.
// The phone talks to the same Python engine as the control room, through the same generated Graft package.
import { useCallback, useEffect, useRef, useState } from "react";
import { command } from "./graft";
import { startRecording, type Recorder } from "./recorder";
import { FamilyStatus, LiveMap, PhoneShell } from "./track";
import type { CallStatus } from "./types";

// The area the demo's road network covers (Noida). GPS outside it is ignored by the engine.
const inNoida = (lat: number, lon: number) => lat >= 28.47 && lat <= 28.64 && lon >= 77.29 && lon <= 77.46;
const MAX_RECORDING_S = 30;
// Phones often cannot run the browser's speech recognition and a recording on one microphone at once;
// there the recording alone goes to Gemini.
const touch = window.matchMedia?.("(pointer: coarse)")?.matches ?? false;

type Gps = { lat: number; lon: number; acc: number };

export default function CallerPage() {
  const [gps, setGps] = useState<Gps | null>(null);
  const [gpsState, setGpsState] = useState<"asking" | "ok" | "denied" | "none">("asking");
  const [lang, setLang] = useState("hi-IN");
  const [text, setText] = useState("");
  const [rec, setRec] = useState<Recorder | null>(null);
  const [secs, setSecs] = useState(0);
  const [level, setLevel] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [callId, setCallId] = useState<string | null>(() => sessionStorage.getItem("gh-call"));
  const [status, setStatus] = useState<CallStatus | null>(null);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>();

  useEffect(() => {
    if (!navigator.geolocation) { setGpsState("none"); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => { setGps({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }); setGpsState("ok"); },
      () => setGpsState("denied"),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 },
    );
  }, []);

  // Follow the call: Gemini understanding it, then the ambulance and hospital.
  useEffect(() => {
    if (!callId) return;
    sessionStorage.setItem("gh-call", callId);
    let alive = true;
    const tick = async () => {
      try {
        const s: CallStatus = JSON.parse(await command.callStatus(callId));
        if (!alive) return;
        if (s.error) { // a new shift started in the control room
          sessionStorage.removeItem("gh-call");
          setCallId(null);
          setStatus(null);
          return;
        }
        setStatus(s);
      } catch { /* reconnecting */ }
      if (alive) setTimeout(tick, 1000);
    };
    tick();
    return () => { alive = false; };
  }, [callId]);

  const lat = gps && inNoida(gps.lat, gps.lon) ? gps.lat : 0;
  const lon = gps && inNoida(gps.lat, gps.lon) ? gps.lon : 0;

  const send = useCallback(async (r: Recorder) => {
    window.clearInterval(timer.current);
    setRec(null);
    setBusy(true);
    try {
      const out = await r.stop();
      if (out.seconds < 1.2) throw new Error("That was too short. Tap, speak, then tap again to send.");
      const res = JSON.parse(await command.reportVoice(out.wav, out.transcript, true, lat, lon));
      setCallId(res.call);
    } catch (e) {
      setError(String((e as Error)?.message ?? e).slice(0, 160));
    } finally {
      setBusy(false);
      setSecs(0);
      setLevel(0);
    }
  }, [lat, lon]);

  const speak = async () => {
    setError("");
    try {
      const r = await startRecording(touch ? null : lang, (t) => setText(t));
      setRec(r);
      const t0 = Date.now();
      timer.current = window.setInterval(() => {
        const s = (Date.now() - t0) / 1000;
        setSecs(s);
        setLevel(r.level());
        if (s >= MAX_RECORDING_S) send(r);
      }, 100);
    } catch (e) {
      setError(`Microphone not available (${String((e as Error)?.message ?? e).slice(0, 80)}). Type what happened instead.`);
    }
  };

  const sendText = async () => {
    if (!text.trim()) return;
    setError("");
    setBusy(true);
    try {
      const res = JSON.parse(await command.reportAt(text.trim(), lat, lon));
      setCallId(res.call);
    } catch (e) {
      setError(String((e as Error)?.message ?? e).slice(0, 160));
    } finally {
      setBusy(false);
    }
  };

  const restart = () => {
    sessionStorage.removeItem("gh-call");
    setCallId(null);
    setStatus(null);
    setText("");
    setError("");
  };

  const inc = status?.incident;
  const link = inc?.trackToken ? `${window.location.origin}/track/${inc.trackToken}` : "";
  const share = async () => {
    const nav = navigator as Navigator & { share?: (d: ShareData) => Promise<void> };
    if (nav.share) {
      try { await nav.share({ title: "Ambulance on the way", text: "Follow the ambulance live:", url: link }); return; }
      catch { /* cancelled: fall back to copying */ }
    }
    try { await navigator.clipboard.writeText(link); setCopied(true); } catch { setCopied(false); }
  };

  // ---------- after the call: live status ----------
  if (callId) {
    const c = status?.call;
    return (
      <PhoneShell sub="108 emergency · your call">
        {(!c || c.status === "understanding") && (
          <div className="ph-card listening">
            <span className="spinner" /> <b>{callId}</b> received. Gemini is understanding your call…
            {c?.text && !c.text.startsWith("(") && <div className="ph-quote">“{c.text}”</div>}
          </div>
        )}
        {c?.status === "failed" && (
          <div className="ph-card bad-card">
            <b>We could not place this call automatically.</b>
            <div className="ph-quote">{c.error}</div>
            <button className="ph-btn" onClick={restart}>Try again</button>
          </div>
        )}
        {inc && <>
          {c?.text && <div className="ph-quote heard">You said: “{c.text}”</div>}
          <FamilyStatus v={inc} />
          <LiveMap v={inc} />
          <div className="ph-card share">
            <div><b>Tell your family.</b> They can follow the ambulance with this private link (no call details).</div>
            <button className="ph-btn gold" onClick={share}>{copied ? "Link copied ✓" : "Share tracking link"}</button>
            <a className="ph-link" href={link} target="_blank" rel="noreferrer">{link.replace(/^https?:\/\//, "")}</a>
          </div>
          <button className="ph-btn ghost" onClick={restart}>Report another emergency</button>
        </>}
      </PhoneShell>
    );
  }

  // ---------- reporting ----------
  const gpsText = gpsState === "asking" ? "Finding your location…"
    : gpsState === "ok" && gps ? (inNoida(gps.lat, gps.lon)
      ? `Location found (±${Math.round(gps.acc)} m). The ambulance comes here.`
      : "You are outside the Noida demo area: say a Noida sector or landmark in your call.")
    : "Location not shared: say the sector or a landmark in your call.";
  return (
    <PhoneShell sub="108 emergency · Noida">
      <div className={`ph-card gps ${gpsState === "ok" && gps && inNoida(gps.lat, gps.lon) ? "ok" : ""}`}>
        <span className="gps-dot" /> {gpsText}
      </div>
      <div className="ph-card speak-card">
        <div className="ph-ask">What happened? Speak in Hindi or English.</div>
        <button className={`talk${rec ? " on" : ""}`} disabled={busy} onClick={() => (rec ? send(rec) : speak())}
          style={rec ? { boxShadow: `0 0 0 ${6 + Math.min(1, level * 2) * 22}px rgb(214 90 78 / .2)` } : undefined}>
          {busy ? "Sending…" : rec ? <>Tap to send<small>{secs.toFixed(0)} s</small></> : <>Tap and speak<small>tap again to send</small></>}
        </button>
        {!touch && !rec && (
          <div className="ph-lang">Live transcript:
            {[["hi-IN", "हिन्दी"], ["en-IN", "English"]].map(([code, label]) =>
              <button key={code} className={lang === code ? "on" : ""} onClick={() => setLang(code)}>{label}</button>)}
          </div>
        )}
      </div>
      <div className="ph-card">
        <div className="ph-ask">Or type it</div>
        <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} readOnly={!!rec}
          placeholder="e.g. Sector 18 market ke paas accident, ek aadmi behosh hai" />
        <button className="ph-btn gold" disabled={busy || !!rec || !text.trim()} onClick={sendText}>Send to 108</button>
      </div>
      {error && <div className="ph-card bad-card">{error}</div>}
    </PhoneShell>
  );
}
