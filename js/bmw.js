// BMW F-series diagnostics: UDS over D-CAN with extended addressing.
// Requests go out on 0x6F1 with the ECU address as first data byte; answers
// come back on 0x600 + address with 0xF1 first. CAN auto-formatting is off
// (see elm.js), so ISO-TP framing is done here.
// Scans send only TesterPresent (3E) and ReadDTCInformation (19);
// clearFaults is the one place that writes (14 ClearDiagnosticInformation).

import { ask, ensureMode, hex2 } from './elm.js';

export const ECU_NAMES = {
  '01': 'Airbag (ACSM)', '10': 'Gateway (ZGW)', '12': 'Motor (DME)',
  '18': 'Getriebe (EGS)', '29': 'DSC (ABS/ESP)', '30': 'Lenkung (EPS)',
  '36': 'Telefon (vermutlich)', '40': 'Karosserie (FEM)', '56': 'Dachmodul (FZD)',
  '5E': 'Gangwahlschalter (GWS)', '60': 'Kombiinstrument', '63': 'Headunit',
  '78': 'Klimaanlage (IHKA)',
};
export const ecuName = (ecu) => ECU_NAMES[ecu] || `Steuergerät 0x${ecu}`;

const FUNCTIONAL = 'DF';  // functional address: every ECU listens
const frame8 = (...bytes) => bytes.concat(Array(8).fill('00')).slice(0, 8).join('');

// Header-on reply lines ("640 F1 02 7E 00") → { ecu: '40', data: [0x02, 0x7E, 0x00] }
export function bmwFrames(lines) {
  return (lines || []).map((l) => l.trim().toUpperCase().split(/\s+/))
    .filter((t) => /^6[0-9A-F]{2}$/.test(t[0]) && t[1] === 'F1')
    .map((t) => ({ ecu: t[0].slice(1), data: t.slice(2).map((h) => parseInt(h, 16)) }));
}

// ISO-TP with one address byte: single frames carry up to 6 bytes, first
// frames 5, consecutive frames 6. Returns { data, need, complete } or null.
export function assemble(frames) {
  let out = [], need = 0;
  for (const { data } of frames) {
    const type = data[0] >> 4;
    if (type === 0) {
      const n = data[0] & 0x0f;
      return { data: data.slice(1, 1 + n), need: n, complete: true };
    }
    if (type === 1) { need = ((data[0] & 0x0f) << 8) | data[1]; out = data.slice(2); }
    else if (type === 2 && need) out.push(...data.slice(1));
  }
  return need ? { data: out.slice(0, need), need, complete: out.length >= need } : null;
}

// "7F <sid> 78": the ECU needs more time; the real answer follows.
const isPending = (f) => f.data[0] === 0x03 && f.data[1] === 0x7F && f.data[3] === 0x78;
const isNegative = (f) => f.data[0] >> 4 === 0 && f.data[1] === 0x7F;

// The ECU drops a multi-frame answer if flow control is not back within about
// a second, so the first frame is fetched with a count hint (see ask()).
export async function request(send, ecu, ...service) {
  const req = frame8(ecu, hex2(service.length), ...service);
  const get = async (cmd, expect) => bmwFrames(await ask(send, cmd, expect)).filter((f) => f.ecu === ecu);

  let frames = [], pending = false;
  for (let attempt = 0; attempt < 3 && !frames.length; attempt++) {
    // After a "please wait" the next try expects two frames: wait + answer.
    const got = await get(req, pending ? 2 : 1);
    pending = got.some(isPending);
    frames = got.filter((f) => !isPending(f));
    // "7F <sid> 21" (busy) may precede the real answer in the same window.
    const positive = frames.filter((f) => !isNegative(f));
    if (positive.length) frames = positive;
    if (!frames.length && !pending && attempt) break;
  }
  const first = frames.find((f) => f.data[0] >> 4 === 1);
  if (first) {
    const len = ((first.data[0] & 0x0f) << 8) | first.data[1];
    const cfs = Math.ceil((len - 5) / 6);
    // Flow control: send everything, 10 ms between frames for the BLE link.
    frames = frames.concat(await get(frame8(ecu, '30', '00', '0A'), cfs <= 15 ? cfs.toString(16).toUpperCase() : 0));
  }
  return assemble(frames);
}

// 59 02 <availability mask>, then 4 bytes per DTC: 3-byte code + status.
function parseFaults(p) {
  const list = [];
  for (let i = 3; i + 3 < p.length; i += 4) {
    const st = p[i + 3];
    list.push({ code: p.slice(i, i + 3).map(hex2).join(''), active: !!(st & 0x01) });
  }
  return list;
}

export async function discover(send) {
  await ensureMode(send, 'bmw');
  const found = new Set();
  const r = await send(frame8(FUNCTIONAL, '02', '3E', '00'), 10000);
  for (const f of bmwFrames(r)) if (f.data[1] === 0x7E) found.add(f.ecu);
  // Ask the known ones directly too, in case the broadcast missed some.
  for (const ecu of Object.keys(ECU_NAMES)) {
    for (let i = 0; i < 2 && !found.has(ecu); i++) {
      const res = await request(send, ecu, '3E', '00');
      if (res?.data[0] === 0x7E) found.add(ecu);
    }
  }
  return [...found].sort();
}

// → { ecu, name, state: 'ok' | 'partial' | 'error', faults, count, detail }
export async function readFaults(send, ecu) {
  await ensureMode(send, 'bmw');
  const base = { ecu, name: ecuName(ecu) };
  // reportDTCByStatusMask, mask 0x0C: pending + confirmed.
  const r = await request(send, ecu, '19', '02', '0C');
  if (r?.complete && r.data[0] === 0x59) {
    const faults = parseFaults(r.data);
    return { ...base, state: 'ok', faults, count: faults.length };
  }
  if (r && r.data[0] === 0x59) {
    // The first frame still tells how many entries there are.
    return { ...base, state: 'partial', faults: parseFaults(r.data), count: Math.floor((r.need - 3) / 4) };
  }
  return { ...base, state: 'error', faults: [], count: 0, detail: r ? r.data.map(hex2).join(' ') : 'keine Antwort' };
}

// Clears all fault groups (14 FF FF FF) on each ECU. → [{ ecu, ok }]
export async function clearFaults(send, ecus) {
  await ensureMode(send, 'bmw');
  const out = [];
  for (const ecu of ecus) {
    const r = await request(send, ecu, '14', 'FF', 'FF', 'FF');
    out.push({ ecu, ok: r?.data[0] === 0x54 });
  }
  return out;
}

// What a code most likely means. Exact matches come from public BMW forum
// and bulletin reports; prefix rules are educated guesses and say so.
const CODE_HINTS = {
  '804397': 'AUC-Sensor (automatische Umluft): Kurzschluss nach Masse. Sensor oder Kabel prüfen.',
  '801C20': 'Zentraler Fehlerspeicher voll. Entsteht meist durch niedrige Batteriespannung.',
  'B7F180': 'Software-Neustart eines Steuergeräts. Meist harmlos.',
};
export function codeHint(code) {
  if (CODE_HINTS[code]) return { text: CODE_HINTS[code], sure: true };
  if (/^B7F1/.test(code)) return { text: 'Gehört vermutlich zu den Software-Neustarts. Meist harmlos.', sure: false };
  if (/^E/.test(code)) return { text: 'Vermutlich Kommunikationsfehler („Botschaft fehlt“), oft nach Spannungseinbruch. Meist harmlos.', sure: false };
  if (/^4823/.test(code)) return { text: 'Lenkung: Fehlergruppe für kurze Unterspannung beim Motorstart (vermutlich).', sure: false };
  if (/^8041/.test(code)) return { text: 'Lichtausgänge im Karosseriemodul (vermutlich). Alle Lampen prüfen.', sure: false };
  return null;
}
