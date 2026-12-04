// Performance measurements from standard OBD data: acceleration times, a rough
// power figure, and the analysis of a recorded drive. No DOM, no adapter.

const STD_BARO = 101.3; // kPa, used when the car does not report ambient pressure

// Boost above ambient in bar (negative = vacuum).
export const boostBar = (mapKpa, baroKpa) => (mapKpa == null ? null : (mapKpa - (baroKpa ?? STD_BARO)) / 100);

// Petrol engines burn about 14.7 g air per g fuel; a common rule of thumb
// turns that into roughly 1.25 hp per g/s of air at full load. Only a rough
// estimate (±15 %), and meaningless for diesels, which run lean.
export const estimatePs = (mafGs) => (mafGs == null ? null : mafGs * 1.25 * 1.014);

// Acceleration timer fed with speed samples {t: ms, v: km/h}.
// From standstill the run starts between the last 0 and the first moving
// sample; otherwise at the interpolated crossing of `from`. A drop of more
// than 3 km/h (braking, shifting into a gap) or 60 s without finishing aborts.
export class AccelTimer {
  constructor(from, to) {
    this.from = from;
    this.to = to;
    this.state = 'wait';   // wait → ready → run → done | aborted
    this.prev = null;
    this.start = null;
    this.peak = 0;
    this.result = null;
  }

  // Returns the new state.
  push(s) {
    const p = this.prev;
    this.prev = s;
    if (this.state === 'done') return this.state;
    if (this.state === 'wait' || this.state === 'aborted') {
      if (this.from === 0 ? s.v === 0 : s.v < this.from) this.state = 'ready';
      return this.state;
    }
    if (this.state === 'ready') {
      if (this.from === 0) {
        if (p && p.v === 0 && s.v > 0) this.begin((p.t + s.t) / 2, s);
      } else if (p && p.v < this.from && s.v >= this.from) {
        this.begin(lerpTime(p, s, this.from), s);
      }
      if (this.state !== 'run') return this.state;
    }
    // running
    if (s.v >= this.to) {
      const end = p && p.v < this.to ? lerpTime(p, s, this.to) : s.t;
      this.result = (end - this.start) / 1000;
      this.state = 'done';
    } else if (s.v < this.peak - 3 || s.t - this.start > 60000) {
      this.state = 'aborted';
      this.start = null;
    } else {
      this.peak = Math.max(this.peak, s.v);
    }
    return this.state;
  }

  begin(t, s) {
    this.start = t;
    this.peak = s.v;
    this.state = 'run';
  }
}

function lerpTime(a, b, v) {
  if (b.v === a.v) return b.t;
  return a.t + (b.t - a.t) * (v - a.v) / (b.v - a.v);
}

const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
const max = (xs) => (xs.length ? Math.max(...xs) : null);
const min = (xs) => (xs.length ? Math.min(...xs) : null);
const vals = (rows, key) => rows.map((r) => r[key]).filter((x) => x != null);

// Recorded samples {t, rpm, speed, load, map, maf, iat, ect, timing, stft,
// ltft, thr} → peaks plus findings [{level: ok|warn, text}].
export function analyzeLog(rows, baro) {
  const full = rows.filter((r) => r.load >= 80 && r.rpm >= 2500);
  const idle = rows.filter((r) => r.speed === 0 && r.rpm > 400 && r.rpm < 1100);
  const cruise = rows.filter((r) => r.speed > 30 && r.load != null && r.load < 60);
  const trim = (rs) => avg(rs.filter((r) => r.stft != null || r.ltft != null).map((r) => (r.stft ?? 0) + (r.ltft ?? 0)));

  const a = {
    samples: rows.length,
    seconds: rows.length > 1 ? (rows[rows.length - 1].t - rows[0].t) / 1000 : 0,
    maxBoost: max(vals(rows, 'map').map((m) => boostBar(m, baro))),
    maxMaf: max(vals(rows, 'maf')),
    maxRpm: max(vals(rows, 'rpm')),
    maxSpeed: max(vals(rows, 'speed')),
    maxIat: max(vals(rows, 'iat')),
    maxEct: max(vals(rows, 'ect')),
    fullLoadSamples: full.length,
    fullLoadIat: max(vals(full, 'iat')),
    fullLoadTimingMin: min(vals(full, 'timing')),
    trimIdle: trim(idle),
    trimCruise: trim(cruise),
  };
  a.maxPs = estimatePs(a.maxMaf);

  const f = [];
  if (!full.length) f.push({ level: 'info', text: 'Keine Volllast aufgezeichnet (Last ab 80 % über 2500 1/min). Für Leistung und Zündung einmal kurz voll beschleunigen.' });
  for (const [name, t] of [['im Leerlauf', a.trimIdle], ['bei Teillast', a.trimCruise]]) {
    if (t == null) continue;
    if (Math.abs(t) > 10) {
      f.push({ level: 'warn', text: `Gemischkorrektur ${name} ${fmt(t, 1)} %. ${t > 0
        ? 'Der Motor bekommt zu wenig Kraftstoff oder Falschluft (Undichtigkeit im Ansaugtrakt, Luftmassenmesser, Einspritzdruck).'
        : 'Der Motor läuft zu fett (Luftmassenmesser, undichte Injektoren, Lambdasonde).'}` });
    } else {
      f.push({ level: 'ok', text: `Gemischkorrektur ${name} ${fmt(t, 1)} %, im normalen Bereich (±10 %).` });
    }
  }
  if (a.fullLoadIat != null) {
    const d = a.fullLoadIat - (min(vals(rows, 'iat')) ?? a.fullLoadIat);
    if (a.fullLoadIat > 60) f.push({ level: 'warn', text: `Ansaugluft unter Volllast bis ${fmt(a.fullLoadIat)} °C. Der Ladeluftkühler schafft es nicht; das Steuergerät nimmt Leistung zurück.` });
    else f.push({ level: 'ok', text: `Ansaugluft unter Volllast höchstens ${fmt(a.fullLoadIat)} °C (${fmt(d)} °C über dem Minimum).` });
  }
  if (a.fullLoadTimingMin != null) {
    // Turbo petrol engines run little advance at full load; only a clearly
    // late value hints at knock control pulling timing.
    f.push(a.fullLoadTimingMin < -3
      ? { level: 'warn', text: `Zündzeitpunkt unter Volllast bis ${fmt(a.fullLoadTimingMin, 1)}° (nach OT). Das kann heißen, dass die Klopfregelung die Zündung zurücknimmt: mit Super Plus vergleichen, Zündkerzen prüfen.` }
      : { level: 'ok', text: `Zündzeitpunkt unter Volllast mindestens ${fmt(a.fullLoadTimingMin, 1)}°, unauffällig.` });
  }
  if (a.maxEct != null && a.maxEct > 112) f.push({ level: 'warn', text: `Kühlmittel bis ${fmt(a.maxEct)} °C. BMW fährt bis etwa 110 °C, darüber Kühlsystem prüfen lassen.` });
  a.findings = f;
  return a;
}

export const fmt = (v, d = 0) => (v == null ? '–' : v.toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d }));

export const LOG_COLUMNS = [
  ['t', 'Zeit (s)', 2], ['rpm', 'Drehzahl (1/min)', 0], ['speed', 'Geschwindigkeit (km/h)', 0],
  ['thr', 'Gaspedal (%)', 1], ['load', 'Last (%)', 1], ['map', 'Saugrohrdruck (kPa)', 0],
  ['boost', 'Ladedruck (bar)', 2], ['maf', 'Luftmasse (g/s)', 2], ['ps', 'Leistung geschätzt (PS)', 0],
  ['iat', 'Ansaugluft (°C)', 0], ['ect', 'Kühlmittel (°C)', 0], ['timing', 'Zündung (°)', 1],
  ['stft', 'Trimm kurz (%)', 1], ['ltft', 'Trimm lang (%)', 1],
];

// Semicolon separated with decimal commas, so German Excel/Numbers opens it
// in columns right away.
export function toCsv(rows, baro) {
  const t0 = rows[0]?.t ?? 0;
  const cell = (v, d) => (v == null ? '' : v.toFixed(d).replace('.', ','));
  const lines = [LOG_COLUMNS.map((c) => c[1]).join(';')];
  for (const r of rows) {
    const x = { ...r, t: (r.t - t0) / 1000, boost: boostBar(r.map, baro), ps: estimatePs(r.maf) };
    lines.push(LOG_COLUMNS.map(([k, , d]) => cell(x[k], d)).join(';'));
  }
  return lines.join('\r\n');
}
