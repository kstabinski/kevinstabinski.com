/* Waverunner synth engine (AudioWorklet).
   8 voices. Each voice runs six wavetable oscillators with up to 8 unison voices each,
   then a drive + state-variable filter (12 or 24 dB), an amp envelope, a mod envelope,
   and four free-running LFOs. Tables arrive from waverunner-tables.js already band-limited.

   Analog: every oscillator and unison voice gets its own small fixed tuning error per note
   and a slow random pitch drift, and each voice's filter cutoff is off by a little, the way
   no two voices of a hardware synth are quite the same. Glide slides each new note from
   the last note played. */

const SIZE = 2048, LEVELS = 9, MAX_UNI = 8, MAX_VOICES = 8, FADE_SEC = 0.03;
const DESTS = ["none", "pos", "cutoff", "res", "pitch", "vol", "pan"];

class Voice {
  constructor() {
    this.note = -1; this.vel = 0; this.gate = false; this.active = false; this.age = 0;
    this.e1 = { stage: 0, level: 0 }; this.e2 = { stage: 0, level: 0 };
    this.f = new Float64Array(8);  // filter state: 2 channels x 2 stages x 2 integrators
    this.ph = Array.from({ length: 6 }, () => new Float64Array(MAX_UNI));
    this.slop = new Float64Array(6 * MAX_UNI);     // fixed tuning error per note, -1..1
    this.drift = new Float64Array(6 * MAX_UNI);    // slow wander, -1..1
    this.driftTo = new Float64Array(6 * MAX_UNI);
    this.cutSlop = 0; this.slide = 0; this.cut = 0; this.res = 0;
  }
}

function envStep(e, p, gate, sr) {
  // stage 0 off, 1 attack, 2 decay, 3 sustain, 4 release
  switch (e.stage) {
    case 1: e.level += 1 / Math.max(1, p.a * sr); if (e.level >= 1) { e.level = 1; e.stage = 2; } break;
    case 2: e.level = p.s + (e.level - p.s) * Math.exp(-4.6 / Math.max(1, p.d * sr)); if (Math.abs(e.level - p.s) < 1e-4) { e.level = p.s; e.stage = 3; } break;
    case 3: e.level = p.s; break;
    case 4: e.level *= Math.exp(-4.6 / Math.max(1, p.r * sr)); if (e.level < 1e-4) { e.level = 0; e.stage = 0; } break;
  }
  if (!gate && e.stage > 0 && e.stage < 4) e.stage = 4;
  return e.level;
}

function lfoValue(shape, ph, sh) {
  switch (shape) {
    case "tri": return 1 - 4 * Math.abs(ph - 0.5);
    case "saw": return 2 * ph - 1;
    case "square": return ph < 0.5 ? 1 : -1;
    case "sh": return sh;
    default: return Math.sin(2 * Math.PI * ph);
  }
}

class WaverunnerSynth extends AudioWorkletProcessor {
  constructor() {
    super();
    this.p = null;
    this.tables = new Array(6).fill(null);   // { levels, gain, frames }
    this.old = new Array(6).fill(null);
    this.fade = new Float64Array(6);
    this.voices = Array.from({ length: MAX_VOICES }, () => new Voice());
    this.lfoPh = new Float64Array(8); this.lfoSH = new Float64Array(8); this.lastNote = -1;
    this.pos = 0.35; this.bend = 0; this.wheel = 0; this.clock = 0; this.lastPost = 0;
    this.bufL = new Float64Array(128); this.bufR = new Float64Array(128);
    this.port.onmessage = ({ data }) => this.onMessage(data);
  }

  // An oscillator's wave used as an LFO shape: Bend/Heading/Hills at the current position
  // (brought to full level), Longitude/Elevation/Latitude as their whole-run cycle.
  waveValue(k, ph) {
    const tab = this.tables[k];
    if (!tab) return 0;
    const l = 3, sz = SIZE >> l, t = tab.levels[l];
    const fp = Math.min(1, Math.max(0, this.pos)) * (tab.frames - 1);
    const f0 = Math.min(Math.floor(fp), Math.max(0, tab.frames - 2)), ff = tab.frames > 1 ? fp - f0 : 0, f1 = tab.frames > 1 ? f0 + 1 : f0;
    const x = ph * sz, a = Math.floor(x) % sz, fr = x - Math.floor(x), c = (a + 1) % sz;
    const s0 = t[f0 * sz + a] + fr * (t[f0 * sz + c] - t[f0 * sz + a]);
    const s1 = t[f1 * sz + a] + fr * (t[f1 * sz + c] - t[f1 * sz + a]);
    const g = k < 3 ? tab.gain[f0] + ff * (tab.gain[f1] - tab.gain[f0]) : 1;
    return Math.max(-1, Math.min(1, (s0 + ff * (s1 - s0)) * g));
  }

  onMessage(m) {
    if (m.type === "params") { this.p = m.p; if (this.pos == null) this.pos = m.p.pos; }
    else if (m.type === "tables") {
      m.oscs.forEach((t, k) => { this.old[k] = this.tables[k]; this.tables[k] = t; this.fade[k] = this.old[k] ? 1 : 0; });
    } else if (m.type === "noteOn") this.noteOn(m.note, m.vel);
    else if (m.type === "noteOff") this.noteOff(m.note);
    else if (m.type === "allOff") this.voices.forEach((v) => { v.gate = false; });
    else if (m.type === "bend") this.bend = m.value;
    else if (m.type === "wheel") this.wheel = m.value;
  }

  noteOn(note, vel) {
    let v = this.voices.find((x) => x.active && x.note === note);
    if (!v) v = this.voices.find((x) => !x.active);
    if (!v) v = this.voices.reduce((a, b) => (a.age < b.age ? a : b));
    const fresh = !v.active;
    // Glide starts from wherever the most recent note is sounding right now (mid-slide included).
    const glide = this.p ? this.p.glide : 0;
    let from = this.lastNote, newest = null;
    for (const x of this.voices) if (x.active && x.gate && (!newest || x.age > newest.age)) newest = x;
    if (newest) from = newest.note + newest.slide;
    v.slide = glide > 0 && from >= 0 ? from - note : 0;
    this.lastNote = note;
    v.note = note; v.vel = vel; v.gate = true; v.active = true; v.age = this.clock++;
    for (let i = 0; i < v.slop.length; i++) { v.slop[i] = Math.random() * 2 - 1; v.drift[i] = v.driftTo[i] = Math.random() * 2 - 1; }
    v.cutSlop = Math.random() * 2 - 1;
    v.e1.stage = 1; v.e2.stage = 1;
    if (fresh) {
      v.e1.level = 0; v.e2.level = 0; v.f.fill(0);
      for (let k = 0; k < 6; k++) for (let u = 0; u < MAX_UNI; u++) v.ph[k][u] = k < 3 ? Math.random() : 0;
    }
  }

  noteOff(note) { for (const v of this.voices) if (v.active && v.note === note) v.gate = false; }

  process(inputs, outputs) {
    const out = outputs[0], L = out[0], R = out[1] || out[0], N = L.length, p = this.p;
    if (!p) return true;
    const blockSec = N / sampleRate;

    // Global LFOs (control rate, once per block).
    const globalMod = { pos: this.wheel * 0.5, cutoff: 0, res: 0, pitch: 0, vol: 0, pan: 0 };
    p.lfo.forEach((P, i) => {
      const prev = this.lfoPh[i];
      this.lfoPh[i] = (prev + P.rate * blockSec) % 1;
      if (this.lfoPh[i] < prev) this.lfoSH[i] = Math.random() * 2 - 1;
      if (P.dest !== "none" && P.amt) {
        const k = P.shape.length === 2 && P.shape[0] === "w" ? +P.shape[1] : -1;
        globalMod[P.dest] += P.amt * (k >= 0 ? this.waveValue(k, this.lfoPh[i]) : lfoValue(P.shape, this.lfoPh[i], this.lfoSH[i]));
      }
    });
    // Velocity sensitivity: amp (0..1) and cutoff (0..1: the softest note is up to 4 octaves darker).
    const velAmp = p.vel ? p.vel.amp : 0.75, velCut = p.vel ? p.vel.cut : 0;
    const analog = p.analog || 0, driftK = 1 - Math.exp(-blockSec / 0.35), retarget = blockSec / 0.6;
    const glideK = p.glide > 0 ? Math.exp(-blockSec / (p.glide / 4.6)) : 0;

    // Smooth the position knob (about 20 ms) so turning it doesn't zipper.
    this.pos += (p.pos - this.pos) * (1 - Math.exp(-blockSec / 0.02));
    for (let k = 0; k < 6; k++) if (this.fade[k] > 0) this.fade[k] = Math.max(0, this.fade[k] - blockSec / FADE_SEC);

    let shownPos = Math.min(1, Math.max(0, this.pos + globalMod.pos)), newest = -1, newestV = null;

    for (const v of this.voices) {
      if (!v.active) continue;
      const bl = this.bufL, br = this.bufR;
      bl.fill(0); br.fill(0);

      // Mod envelope (per voice, sampled at block rate).
      let e2 = 0;
      for (let i = 0; i < N; i += 16) e2 = envStep(v.e2, p.env2, v.gate, sampleRate / 16);
      const mod = { ...globalMod };
      if (p.env2.dest !== "none") mod[p.env2.dest] += p.env2.amt * e2;

      const pos = Math.min(1, Math.max(0, this.pos + mod.pos));
      if (v.age > newest) { newest = v.age; shownPos = pos; newestV = v; }
      v.slide *= glideK;
      if (analog > 0) for (let i = 0; i < v.drift.length; i++) {
        if (Math.random() < retarget) v.driftTo[i] = Math.random() * 2 - 1;
        v.drift[i] += (v.driftTo[i] - v.drift[i]) * driftK;
      }
      const baseSemi = v.note + v.slide - 69 + this.bend + mod.pitch * 12;

      for (let k = 0; k < 6; k++) {
        const o = p.osc[k], tab = this.tables[k];
        if (!o.on || !tab || o.level <= 0) continue;
        const U = Math.max(1, Math.min(MAX_UNI, o.uni | 0));
        const fp = pos * (tab.frames - 1), f0 = Math.min(Math.floor(fp), Math.max(0, tab.frames - 2)), ff = tab.frames > 1 ? fp - f0 : 0;
        const f1 = tab.frames > 1 ? f0 + 1 : f0;
        // Ingredient frames are always brought to full level, so every stretch of road plays as loud.
        const g = (k < 3 ? tab.gain[f0] + ff * (tab.gain[f1] - tab.gain[f0]) : 1) * o.level / Math.sqrt(U);
        const phaseOff = k >= 3 ? pos : 0;       // route oscillators: position sets the phase
        const old = this.fade[k] > 0 ? this.old[k] : null, fade = this.fade[k];
        const uniPhases = v.ph[k];
        for (let u = 0; u < U; u++) {
          const spreadPos = U > 1 ? (2 * u) / (U - 1) - 1 : 0;
          const j = k * MAX_UNI + u;
          // Analog: up to ±6 cents fixed per note and ±10 cents of slow drift at 100%.
          const semis = baseSemi + o.oct * 12 + o.semi + o.fine / 100 + spreadPos * o.detune * 0.5 + analog * (v.slop[j] * 0.06 + v.drift[j] * 0.1);
          const freq = 440 * Math.pow(2, semis / 12), inc = freq / sampleRate;
          // Pick the biggest band-limited table whose top harmonic stays under Nyquist.
          const l = Math.min(LEVELS - 1, Math.max(0, Math.ceil(Math.log2(Math.max(1e-9, (1024 * freq) / (sampleRate / 2))))));
          const sz = SIZE >> l, t = tab.levels[l], b0 = f0 * sz, b1 = f1 * sz;
          const ot = old ? old.levels[l] : null, ofp = old ? pos * (old.frames - 1) : 0;
          const of0 = old ? Math.min(Math.floor(ofp), Math.max(0, old.frames - 2)) : 0, off = old && old.frames > 1 ? ofp - of0 : 0;
          const ob0 = of0 * sz, ob1 = (old && old.frames > 1 ? of0 + 1 : of0) * sz;
          const pan = Math.min(1, Math.max(-1, o.pan + spreadPos * o.spread + mod.pan));
          const gl = g * Math.cos((pan + 1) * Math.PI / 4), gr = g * Math.sin((pan + 1) * Math.PI / 4);
          let ph = uniPhases[u], fd = fade;
          const fdStep = blockSec / FADE_SEC / N;
          for (let i = 0; i < N; i++) {
            let x = ph + phaseOff; x -= Math.floor(x); x *= sz;
            const a = x | 0, fr = x - a, c = a + 1 === sz ? 0 : a + 1;
            const s0 = t[b0 + a] + fr * (t[b0 + c] - t[b0 + a]);
            let s = s0;
            if (b1 !== b0) { const s1 = t[b1 + a] + fr * (t[b1 + c] - t[b1 + a]); s = s0 + ff * (s1 - s0); }
            if (ot && fd > 0) {
              const o0 = ot[ob0 + a] + fr * (ot[ob0 + c] - ot[ob0 + a]);
              const o1 = ot[ob1 + a] + fr * (ot[ob1 + c] - ot[ob1 + a]);
              s = s * (1 - fd) + (o0 + off * (o1 - o0)) * fd;
              fd -= fdStep;
            }
            bl[i] += s * gl; br[i] += s * gr;
            ph += inc; if (ph >= 1) ph -= 1;
          }
          uniPhases[u] = ph;
        }
      }

      // Filter: drive, then a TPT state-variable filter (two in series for 24 dB).
      const F = p.filter;
      if (F.type !== "off") {
        // Analog: each voice's cutoff is off by up to a third of an octave at 100%.
        const cutoff = Math.min(sampleRate * 0.45, Math.max(20, F.cutoff * Math.pow(2, (F.keytrack * (v.note - 60)) / 12 + mod.cutoff * 6 + analog * v.cutSlop / 3 + velCut * 4 * (v.vel - 1))));
        const res = Math.min(0.98, Math.max(0, F.res + mod.res));
        v.cut = cutoff; v.res = Math.min(1, res);
        const gg = Math.tan(Math.PI * cutoff / sampleRate), kk = 2 - 2 * res * 0.98;
        const a1 = 1 / (1 + gg * (gg + kk)), a2 = gg * a1, a3 = gg * a2;
        const drive = 1 + F.drive * 8, stages = F.type === "lp24" ? 2 : 1;
        const st = v.f;
        for (let ch = 0; ch < 2; ch++) {
          const buf = ch ? br : bl;
          for (let i = 0; i < N; i++) {
            let x = F.drive > 0 ? Math.tanh(buf[i] * drive) / Math.tanh(drive) : buf[i];
            for (let sIdx = 0; sIdx < stages; sIdx++) {
              const j = ch * 4 + sIdx * 2;
              const v3 = x - st[j + 1], v1 = a1 * st[j] + a2 * v3, v2 = st[j + 1] + a2 * st[j] + a3 * v3;
              st[j] = 2 * v1 - st[j]; st[j + 1] = 2 * v2 - st[j + 1];
              x = F.type === "hp12" ? x - kk * v1 - v2 : F.type === "bp12" ? v1 : v2;
            }
            buf[i] = x;
          }
        }
      }

      // Amp envelope (per sample) and output.
      // Velocity: at Vel 100% a soft note is near silent; at 0% every note is full volume.
      const vol = Math.max(0, Math.min(2, 1 + mod.vol)) * (1 - velAmp + velAmp * v.vel);
      for (let i = 0; i < N; i++) {
        const e1 = envStep(v.e1, p.env1, v.gate, sampleRate) * vol;
        L[i] += bl[i] * e1; R[i] += br[i] * e1;
      }
      if (v.e1.stage === 0) v.active = false;
    }

    const m = p.master;
    for (let i = 0; i < N; i++) { L[i] = Math.tanh(L[i] * m); if (R !== L) R[i] = Math.tanh(R[i] * m); }

    // Tell the page where the wave is being read, for the map and oscillator displays.
    this.lastPost += blockSec;
    if (this.lastPost > 1 / 30) {
      this.lastPost = 0;
      const lfos = p.lfo.map((L, i) => [this.lfoPh[i], this.lfoSH[i]]);
      this.port.postMessage({ type: "state", pos: shownPos, voices: this.voices.filter((x) => x.active).length,
        cut: newestV ? newestV.cut : 0, res: newestV ? newestV.res : 0, lfos,
        env1: newestV ? [newestV.e1.stage, newestV.e1.level] : [0, 0], env2: newestV ? [newestV.e2.stage, newestV.e2.level] : [0, 0] });
    }
    return true;
  }
}

registerProcessor("waverunner-synth", WaverunnerSynth);
