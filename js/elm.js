// ELM327 on top of the BLE link: adapter modes, standard OBD-II (SAE J1979)
// requests, and the parsing quirks of the Carly adapter.

export const hex2 = (b) => b.toString(16).toUpperCase().padStart(2, '0');

let mode = null;         // 'obd' | 'bmw': what the adapter is configured for
let countHints = true;   // adapter accepts a trailing "expected frames" digit
let protocol = null;     // ELM protocol number (6–9 = CAN)
let multiPid = true;     // ECU answers several PIDs in one request
let supportedCache = null;

export const isCan = () => protocol >= 6 && protocol <= 9;

// After a disconnect the adapter state is unknown again.
export function forgetMode() { mode = null; protocol = null; supportedCache = null; }

export class HealthModeError extends Error {
  constructor() {
    super('Der Adapter hängt im „Health“-Modus. Bitte 30 Sekunden ausstecken, wieder einstecken und neu verbinden.');
  }
}

async function reset(send) {
  const r = await send('ATZ', 8000);
  if (r && r.some((l) => l.includes('ELM327'))) return;
  mode = null;
  if (r && r.some((l) => /health/i.test(l))) throw new HealthModeError();
  throw new Error('Der Adapter antwortet nicht. Bitte neu verbinden.');
}

const OBD_SETUP = ['ATE0', 'ATL0', 'ATS1', 'ATH0', 'ATSP0'];
// BMW F-series: UDS over D-CAN, extended addressing. The adapter ignores
// ATCEA, so CAN auto-formatting is off and ISO-TP is done by hand (bmw.js).
const BMW_SETUP = ['ATE0', 'ATL0', 'ATS1', 'ATH1', 'ATSP6', 'ATCAF0',
  'ATSH6F1', 'ATCF600', 'ATCM700', 'ATSTFF'];

export async function ensureMode(send, want) {
  if (mode === want) return;
  await reset(send);
  for (const c of want === 'obd' ? OBD_SETUP : BMW_SETUP) await send(c, 4000);
  if (want === 'obd') {
    const r = await send('0100', 15000);
    if (!r || r.some((l) => /UNABLE|NO DATA|ERROR|STOPPED/.test(l))) {
      throw new Error('Keine Verbindung zum Auto. Ist die Zündung an?');
    }
    const dp = await send('ATDPN', 4000);
    const n = dp?.[0] ? parseInt(dp[0].replace(/^A/, ''), 16) : NaN;
    protocol = Number.isNaN(n) ? null : n;
  } else {
    protocol = 6;
  }
  mode = want;
}

// Sends cmd; with `expect` set, appends the expected frame count so the
// adapter answers as soon as that many frames arrived instead of waiting out
// its timeout. Falls back once if the adapter does not know the hint.
export async function ask(send, cmd, expect, timeout = 6000) {
  const hinted = countHints && expect;
  const lines = (await send(hinted ? `${cmd} ${expect}` : cmd, timeout)) || [];
  if (hinted && lines.some((l) => l.includes('?'))) {
    countHints = false;
    // BMW flow control must still go out within about a second.
    if (mode === 'bmw') await send('ATST20', 4000);
    return (await send(cmd, timeout)) || [];
  }
  return lines;
}

// Hex lines → byte arrays. Drops status text like "SEARCHING..." and the
// "0:"-style frame numbers a genuine ELM327 prints for multi-frame replies.
export function hexFrames(lines) {
  return (lines || []).map((l) => l.trim().replace(/^[0-9A-F]:\s*/i, ''))
    .filter((l) => /^[0-9A-F]{2}( ?[0-9A-F]{2})*$/i.test(l))
    .map((l) => l.replace(/\s/g, '').match(/../g).map((h) => parseInt(h, 16)));
}

// Payload of an ISO-TP reply starting at service id `sid`. The Carly adapter
// shows PCI bytes and padding ("02 43 00 AA ..."), a genuine ELM327 hides
// them; handle both.
export function payload(lines, sid) {
  const frames = hexFrames(lines);
  if (!frames.length) return null;
  if (frames[0][0] === sid) return frames.flat();
  const out = [];
  let need = 0;
  for (const f of frames) {
    const type = f[0] >> 4;
    if (type === 0 && f[1] === sid) return f.slice(1, 1 + (f[0] & 0x0f));
    if (type === 1 && f[2] === sid) { need = ((f[0] & 0x0f) << 8) | f[1]; out.push(...f.slice(2)); }
    else if (type === 2 && need) out.push(...f.slice(1));
  }
  return need ? out.slice(0, need) : null;
}

export const dtcName = (w) => 'PCBU'[w >> 14] + ((w >> 12) & 3)
  + (w & 0x0fff).toString(16).toUpperCase().padStart(3, '0');

// Mode 03/07 reply → DTC strings like "P0133". CAN replies carry a count byte
// after the service id; older protocols pad to three codes per line.
export function parseDtcs(lines, sid) {
  const words = [];
  if (isCan()) {
    const p = payload(lines, sid);
    if (p) for (let i = 2; i + 1 < Math.min(p.length, 2 + p[1] * 2); i += 2) words.push((p[i] << 8) | p[i + 1]);
  } else {
    for (const f of hexFrames(lines)) {
      if (f[0] === sid) for (let i = 1; i + 1 < f.length; i += 2) words.push((f[i] << 8) | f[i + 1]);
    }
  }
  return [...new Set(words.filter(Boolean).map(dtcName))];
}

const u16 = (a, b) => a * 256 + b;

// Standard mode 01 PIDs this app shows. `live: false` ones change slowly and
// appear on the vehicle page instead of the live dashboard.
export const PIDS = {
  0x0C: { name: 'Drehzahl', unit: '1/min', f: (a, b) => u16(a, b) / 4, digits: 0 },
  0x0D: { name: 'Geschwindigkeit', unit: 'km/h', f: (a) => a, digits: 0 },
  0x05: { name: 'Kühlmittel', unit: '°C', f: (a) => a - 40, digits: 0 },
  0x5C: { name: 'Motoröl', unit: '°C', f: (a) => a - 40, digits: 0 },
  0x0F: { name: 'Ansaugluft', unit: '°C', f: (a) => a - 40, digits: 0 },
  0x46: { name: 'Außentemperatur', unit: '°C', f: (a) => a - 40, digits: 0 },
  0x04: { name: 'Motorlast', unit: '%', f: (a) => a * 100 / 255, digits: 0 },
  0x11: { name: 'Gaspedal / Drosselklappe', unit: '%', f: (a) => a * 100 / 255, digits: 0 },
  0x10: { name: 'Luftmasse', unit: 'g/s', f: (a, b) => u16(a, b) / 100, digits: 1 },
  0x0B: { name: 'Saugrohrdruck', unit: 'kPa', f: (a) => a, digits: 0 },
  0x0E: { name: 'Zündzeitpunkt', unit: '°', f: (a) => a / 2 - 64, digits: 1 },
  0x06: { name: 'Kraftstoff-Trimm kurz', unit: '%', f: (a) => (a - 128) * 100 / 128, digits: 1 },
  0x07: { name: 'Kraftstoff-Trimm lang', unit: '%', f: (a) => (a - 128) * 100 / 128, digits: 1 },
  0x2F: { name: 'Tankinhalt', unit: '%', f: (a) => a * 100 / 255, digits: 0 },
  0x5E: { name: 'Verbrauch', unit: 'l/h', f: (a, b) => u16(a, b) / 20, digits: 1 },
  0x42: { name: 'Bordnetz (Motorsteuerung)', unit: 'V', f: (a, b) => u16(a, b) / 1000, digits: 2 },
  0x33: { name: 'Luftdruck', unit: 'kPa', f: (a) => a, digits: 0 },
  0x1F: { name: 'Laufzeit seit Motorstart', unit: 's', f: (a, b) => u16(a, b), digits: 0, live: false },
  0x21: { name: 'Strecke mit Warnleuchte', unit: 'km', f: (a, b) => u16(a, b), digits: 0, live: false },
  0x31: { name: 'Strecke seit Fehler gelöscht', unit: 'km', f: (a, b) => u16(a, b), digits: 0, live: false },
  0x4D: { name: 'Zeit mit Warnleuchte', unit: 'min', f: (a, b) => u16(a, b), digits: 0, live: false },
  0x4E: { name: 'Zeit seit Fehler gelöscht', unit: 'min', f: (a, b) => u16(a, b), digits: 0, live: false },
  0xA6: { name: 'Kilometerstand', unit: 'km', f: (a, b, c, d) => (((a << 24) >>> 0) + (b << 16) + (c << 8) + d) / 10, digits: 0, live: false },
};

// Data bytes per PID, needed to split a reply that carries several PIDs.
const PID_LEN = {
  0x04: 1, 0x05: 1, 0x06: 1, 0x07: 1, 0x0B: 1, 0x0C: 2, 0x0D: 1, 0x0E: 1, 0x0F: 1, 0x10: 2,
  0x11: 1, 0x1C: 1, 0x1F: 2, 0x21: 2, 0x2F: 1, 0x31: 2, 0x33: 1, 0x42: 2, 0x46: 1, 0x4D: 2,
  0x4E: 2, 0x5C: 1, 0x5E: 2, 0xA6: 4,
};

export const OBD_STANDARDS = {
  1: 'OBD-II (Kalifornien)', 2: 'OBD (EPA)', 3: 'OBD und OBD-II', 6: 'EOBD (Europa)',
  7: 'EOBD und OBD-II', 9: 'EOBD, OBD und OBD-II', 13: 'JOBD, EOBD und OBD-II',
};

// Bit masks from 0100, 0120, … → set of supported PIDs.
export async function supportedPids(send) {
  const out = new Set();
  for (let base = 0; base <= 0xA0; base += 0x20) {
    const p = payload(await ask(send, '01' + hex2(base), 1, 8000), 0x41);
    if (!p || p[1] !== base || p.length < 6) break;
    const bits = ((p[2] << 24) | (p[3] << 16) | (p[4] << 8) | p[5]) >>> 0;
    for (let i = 0; i < 32; i++) if (bits & (0x80000000 >>> i)) out.add(base + i + 1);
    if (!out.has(base + 0x20)) break;
  }
  return out;
}

// Raw data bytes of one PID, or null.
export async function readPidBytes(send, pid) {
  const p = payload(await ask(send, '01' + hex2(pid), 1), 0x41);
  return p && p[1] === pid ? p.slice(2) : null;
}

export async function readPid(send, pid) {
  const b = await readPidBytes(send, pid);
  return b && PIDS[pid] ? PIDS[pid].f(...b) : null;
}

// Supported PIDs only change with the car, so ask once per connection.
export async function supported(send) {
  supportedCache ||= await supportedPids(send);
  return supportedCache;
}

// Every 0x41 payload in a reply. Engine and gearbox may both answer a mode 01
// request, each with its own single or multi-frame message.
function obdPayloads(lines) {
  const frames = hexFrames(lines);
  if (frames[0]?.[0] === 0x41) return [frames.flat()]; // adapter hides PCI bytes
  const out = [];
  let cur = null, need = 0;
  for (const f of frames) {
    const type = f[0] >> 4;
    if (type === 0 && f[1] === 0x41) out.push(f.slice(1, 1 + (f[0] & 0x0f)));
    else if (type === 1 && f[2] === 0x41) { need = ((f[0] & 0x0f) << 8) | f[1]; cur = f.slice(2); }
    else if (type === 2 && cur) {
      cur.push(...f.slice(1));
      if (cur.length >= need) { out.push(cur.slice(0, need)); cur = null; }
    }
  }
  return out;
}

// Several PIDs in one request (up to 6 on CAN) are much faster over BLE than
// one request each. → { pid: value }. Only pass PIDs the car supports. PIDs
// missing from the combined reply are read one by one; if the car never
// answers combined requests, they are not tried again.
export async function readPids(send, pids) {
  const out = {};
  if (multiPid && isCan() && pids.length > 1) {
    let any = false;
    for (let i = 0; i < pids.length; i += 6) {
      const group = pids.slice(i, i + 6);
      // No count hint: the reply spans several frames, maybe from two ECUs.
      for (const p of obdPayloads(await send('01' + group.map(hex2).join(''), 6000))) {
        for (let j = 1; j < p.length;) {
          const pid = p[j], len = PID_LEN[pid];
          if (!len || j + 1 + len > p.length) break;
          if (PIDS[pid] && group.includes(pid) && !(pid in out)) { out[pid] = PIDS[pid].f(...p.slice(j + 1, j + 1 + len)); any = true; }
          j += 1 + len;
        }
      }
    }
    if (!any) multiPid = false;
  }
  for (const pid of pids) if (!(pid in out)) out[pid] = await readPid(send, pid);
  return out;
}

export async function readVin(send) {
  // No count hint: a genuine ELM327 counts a multi-frame reply differently.
  const p = payload(await send('0902', 15000), 0x49);
  const vin = p ? String.fromCharCode(...p.slice(3).filter((b) => b >= 0x30 && b <= 0x5a)) : '';
  return vin.length === 17 ? vin : null;
}

// Stored (03) and pending (07) engine codes. No count hint: several ECUs
// (engine, gearbox) may answer.
export async function readObdDtcs(send) {
  const stored = parseDtcs(await send('03', 15000), 0x43);
  const pending = parseDtcs(await send('07', 15000), 0x47);
  return { stored, pending };
}

// Supply voltage measured by the adapter itself (OBD pin 16); works in any
// mode and even with the ignition off.
export async function voltage(send) {
  const r = await send('ATRV', 4000);
  const m = r?.join(' ').match(/(\d{1,2}\.\d{1,2})/);
  return m ? parseFloat(m[1]) : null;
}
