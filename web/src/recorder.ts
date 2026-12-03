// Records the caller as 16 kHz mono WAV (a format Gemini accepts from every browser, including iPhones whose
// MediaRecorder only makes MP4), and runs the browser's own speech recognition alongside for a live transcript.

export interface Recording {
  wav: Uint8Array;
  seconds: number;
  transcript: string;
}

export interface Recorder {
  stop: () => Promise<Recording>;
  cancel: () => void;
  level: () => number;
}

const TARGET_RATE = 16000;

/**
 * Starts recording at once. `lang` is the language of the browser's live transcript (hi-IN or en-IN); pass
 * null to skip it: phones often cannot run speech recognition and a recording on the same microphone.
 */
export async function startRecording(lang: string | null, onTranscript: (text: string) => void): Promise<Recorder> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("the microphone needs an https:// page");
  // Created inside the tap, before any await, so phones (iOS Safari in particular) let the audio run.
  const ctx = new AudioContext();
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
  } catch (e) {
    ctx.close();
    throw e;
  }
  if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);
  const src = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  let peak = 0;
  proc.onaudioprocess = (e) => {
    const data = e.inputBuffer.getChannelData(0);
    chunks.push(new Float32Array(data));
    let p = 0;
    for (let i = 0; i < data.length; i += 16) p = Math.max(p, Math.abs(data[i]));
    peak = p;
  };
  src.connect(proc);
  proc.connect(ctx.destination);
  const started = performance.now();
  const speech = lang ? startTranscript(lang, onTranscript) : () => "";

  const release = () => {
    proc.disconnect();
    src.disconnect();
    stream.getTracks().forEach((t) => t.stop());
  };
  return {
    level: () => peak,
    cancel: () => { speech(); release(); ctx.close(); },
    stop: async () => {
      const transcript = speech();
      release();
      const rate = ctx.sampleRate;
      await ctx.close();
      const samples = downsample(concat(chunks), rate, TARGET_RATE);
      return { wav: encodeWav(samples, TARGET_RATE), seconds: (performance.now() - started) / 1000, transcript };
    },
  };
}

/** Browser speech recognition (Chrome, Edge, Safari). Returns a stop function that gives the final text. */
function startTranscript(lang: string, onText: (t: string) => void): () => string {
  const w = window as unknown as { SpeechRecognition?: new () => any; webkitSpeechRecognition?: new () => any };
  const SR = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  if (!SR) return () => "";
  const rec = new SR();
  rec.lang = lang;
  rec.continuous = true;
  rec.interimResults = true;
  let finalText = "";
  let interim = "";
  rec.onresult = (e: any) => {
    interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finalText += r[0].transcript + " ";
      else interim += r[0].transcript;
    }
    onText((finalText + interim).trim());
  };
  rec.onerror = () => undefined;
  try { rec.start(); } catch { /* already running or not allowed */ }
  return () => {
    try { rec.stop(); } catch { /* ignore */ }
    return (finalText + interim).trim();
  };
}

function concat(chunks: Float32Array[]): Float32Array {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

function downsample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return input;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}

function encodeWav(samples: Float32Array, rate: number): Uint8Array {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const text = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  text(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); text(8, "WAVE");
  text(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  text(36, "data"); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buf);
}
