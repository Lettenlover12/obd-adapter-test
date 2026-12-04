// "Leistung" tab: boost and power gauge with drive logger, and the
// acceleration timer. Reads standard OBD only; nothing is written to the car.
import * as elm from './elm.js';
import { AccelTimer, analyzeLog, toCsv, boostBar, estimatePs, fmt } from './perf.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const LOG_PIDS = [
  ['rpm', 0x0C], ['speed', 0x0D], ['thr', 0x11], ['load', 0x04], ['map', 0x0B], ['maf', 0x10],
  ['iat', 0x0F], ['ect', 0x05], ['timing', 0x0E], ['stft', 0x06], ['ltft', 0x07],
];
const TILES = [
  { id: 'boost', name: 'Ladedruck', unit: 'bar', d: 2, big: true, peak: true },
  { id: 'ps', name: 'Leistung (geschätzt)', unit: 'PS', d: 0, big: true, peak: true },
  { id: 'rpm', name: 'Drehzahl', unit: '1/min', d: 0 },
  { id: 'load', name: 'Motorlast', unit: '%', d: 0 },
  { id: 'iat', name: 'Ansaugluft', unit: '°C', d: 0, peak: true },
  { id: 'timing', name: 'Zündzeitpunkt', unit: '°', d: 1 },
];
const MAX_ROWS = 20000;   // about 1.5 h at 4 samples per second
const KEEP_ROWS = 6000;   // stored for CSV export after a reload
const CHART_MS = 30000;

let ctx;
let perfOn = false, accelOn = false;
let rows = [], baro = null, peaks = {};

export function initTuning(c) {
  ctx = c;
  $('perfGrid').innerHTML = TILES.map((t) => `<div class="tile${t.big ? ' big' : ''}">
    <div class="label">${esc(t.name)}</div><div><span class="v" id="pv-${t.id}">–</span><span class="u">${esc(t.unit)}</span></div>
    ${t.peak ? `<div class="small muted">max. <span id="pp-${t.id}">–</span></div>` : ''}</div>`).join('');
  $('perfBtn').addEventListener('click', () => {
    if (perfOn) { perfOn = false; return; }
    if (!guard()) return;
    perfLoop();
  });
  $('csvBtn').addEventListener('click', shareCsv);
  $('csvCopyBtn').addEventListener('click', copyCsv);
  document.querySelectorAll('[data-accel]').forEach((b) => b.addEventListener('click', () => {
    if (accelOn) return;
    document.querySelectorAll('[data-accel]').forEach((x) => x.classList.toggle('on', x === b));
  }));
  $('accelBtn').addEventListener('click', () => {
    if (accelOn) { accelOn = false; return; }
    if (!guard()) return;
    accelLoop();
  });
  const last = ctx.store.get('perf');
  if (last) {
    rows = last.rows || [];
    baro = last.baro ?? null;
    renderReport(last.analysis, last.at);
  }
  renderAccelHistory();
}

export function stopTuning() { perfOn = false; accelOn = false; }

function guard() {
  if (!ctx.adapter.connected) { ctx.banner('Bitte zuerst oben auf „Verbinden“ tippen.'); return false; }
  if (perfOn || accelOn) { ctx.banner('Es läuft schon eine Messung.'); return false; }
  ctx.banner('');
  return true;
}

// ---------- Boost, power, logger ----------

async function perfLoop() {
  perfOn = true;
  $('perfBtn').textContent = 'Messung stoppen';
  $('perfReport').hidden = true;
  rows = [];
  peaks = {};
  TILES.forEach((t) => { if (t.peak) $('pp-' + t.id).textContent = '–'; });
  try {
    let pids = [];
    await ctx.adapter.run(async (send) => {
      await elm.ensureMode(send, 'obd');
      const sup = await elm.supported(send);
      pids = LOG_PIDS.filter(([, pid]) => sup.has(pid));
      baro = sup.has(0x33) ? await elm.readPid(send, 0x33) : null;
    });
    if (!pids.length) throw new Error('Das Motorsteuergerät liefert keine passenden Messwerte.');
    $('perfNote').textContent = baro != null ? `Umgebungsdruck ${fmt(baro)} kPa vom Auto.`
      : 'Das Auto meldet keinen Umgebungsdruck, gerechnet wird mit 1013 hPa.';
    let last = performance.now();
    while (perfOn && ctx.adapter.connected) {
      const vals = await ctx.adapter.run(async (send) => {
        await elm.ensureMode(send, 'obd');
        return elm.readPids(send, pids.map(([, pid]) => pid));
      });
      const r = { t: Date.now() };
      for (const [key, pid] of pids) r[key] = vals[pid];
      if (rows.length < MAX_ROWS) rows.push(r);
      showSample(r);
      const now = performance.now();
      $('perfRate').textContent = `${fmt(1000 / (now - last), 1)} Messungen/s · ${rows.length} aufgezeichnet`;
      last = now;
    }
  } catch (e) {
    ctx.banner(e.message || String(e));
  } finally {
    perfOn = false;
    $('perfBtn').textContent = 'Messung starten';
    finishLog();
  }
}

function showSample(r) {
  const x = { ...r, boost: boostBar(r.map, baro), ps: estimatePs(r.maf) };
  for (const t of TILES) {
    const v = x[t.id];
    $('pv-' + t.id).textContent = v == null ? '–' : fmt(v, t.d);
    if (t.peak && v != null && !(v <= peaks[t.id])) {
      peaks[t.id] = v;
      $('pp-' + t.id).textContent = `${fmt(v, t.d)} ${t.unit}`;
    }
  }
  drawBoost();
}

// Boost over the last 30 s; zero line = ambient pressure.
function drawBoost() {
  const svg = $('perfChart');
  const end = rows[rows.length - 1]?.t ?? 0;
  const pts = rows.filter((r) => r.map != null && r.t >= end - CHART_MS);
  if (pts.length < 2) { svg.hidden = true; return; }
  svg.hidden = false;
  const bs = pts.map((r) => boostBar(r.map, baro));
  const lo = Math.min(-0.8, ...bs), hi = Math.max(1, ...bs);
  const x = (t) => 300 - ((end - t) / CHART_MS) * 300, y = (b) => 90 - ((b - lo) / (hi - lo)) * 90;
  svg.innerHTML = `<line x1="0" x2="300" y1="${y(0)}" y2="${y(0)}" style="stroke:var(--line)" stroke-width="1" vector-effect="non-scaling-stroke"/>
    <polyline points="${pts.map((r, i) => `${x(r.t).toFixed(1)},${y(bs[i]).toFixed(1)}`).join(' ')}" fill="none" style="stroke:var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
}

function finishLog() {
  if (rows.length < 5) return;
  const analysis = analyzeLog(rows, baro);
  const at = Date.now();
  ctx.store.set('perf', { at, baro, analysis, rows: rows.slice(-KEEP_ROWS) });
  renderReport(analysis, at);
}

function renderReport(a, at) {
  if (!a) return;
  const stat = (label, v) => `<dt>${esc(label)}</dt><dd>${esc(v)}</dd>`;
  const unit = (v, d, u) => (v == null ? '–' : `${fmt(v, d)} ${u}`);
  $('perfStats').innerHTML = [
    stat('Dauer', `${fmt(a.seconds / 60, 1)} min · ${a.samples} Messungen`),
    stat('Max. Ladedruck', unit(a.maxBoost, 2, 'bar')),
    stat('Max. Luftmasse', unit(a.maxMaf, 1, 'g/s')),
    stat('Leistung (geschätzt)', a.maxPs == null ? '–' : `ca. ${fmt(a.maxPs)} PS (±15 %)`),
    stat('Max. Drehzahl', unit(a.maxRpm, 0, '1/min')),
    stat('Max. Ansaugluft', unit(a.maxIat, 0, '°C')),
    stat('Max. Kühlmittel', unit(a.maxEct, 0, '°C')),
    stat('Volllast-Messungen', String(a.fullLoadSamples)),
  ].join('');
  $('perfFindings').innerHTML = a.findings.map((f) => `<div class="result ${f.level === 'info' ? '' : f.level}"${f.level === 'info' ? ' style="background:var(--chip)"' : ''}>${esc(f.text)}</div>`).join('');
  $('perfWhen').textContent = `Aufzeichnung vom ${new Date(at).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`;
  $('perfReport').hidden = false;
  $('csvBtn').disabled = $('csvCopyBtn').disabled = !rows.length;
}

function csvName() {
  const d = new Date(rows[0]?.t ?? Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `fahrt-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.csv`;
}

// Share sheet where available (iOS: save to Files, AirDrop, mail), else a
// download. The BOM makes Excel read the umlauts correctly.
async function shareCsv() {
  if (!rows.length) return;
  const file = new File(['﻿' + toCsv(rows, baro)], csvName(), { type: 'text/csv' });
  try {
    if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: file.name }); return; }
  } catch (e) {
    if (e.name === 'AbortError') return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

async function copyCsv() {
  try {
    await navigator.clipboard.writeText(toCsv(rows, baro));
    $('csvCopyBtn').textContent = 'Kopiert ✓';
  } catch {
    $('csvCopyBtn').textContent = 'Kopieren nicht möglich';
  }
  setTimeout(() => { $('csvCopyBtn').textContent = 'Kopieren'; }, 2000);
}

// ---------- Acceleration timer ----------

const ACCEL = { '0-100': [0, 100], '80-120': [80, 120] };

async function accelLoop() {
  const kind = document.querySelector('[data-accel].on')?.dataset.accel || '0-100';
  const [from, to] = ACCEL[kind];
  const timer = new AccelTimer(from, to);
  accelOn = true;
  $('accelBtn').textContent = 'Abbrechen';
  $('accelTime').textContent = '–';
  let misses = 0, n = 0;
  const t0 = performance.now();
  try {
    await ctx.adapter.run((send) => elm.ensureMode(send, 'obd'));
    while (accelOn && ctx.adapter.connected) {
      // Speed only, so the samples come as fast as the adapter allows.
      const v = await ctx.adapter.run((send) => elm.readPid(send, 0x0D));
      const now = performance.now();
      if (v == null) {
        if (++misses > 20) throw new Error('Keine Geschwindigkeit vom Auto. Läuft der Motor?');
        continue;
      }
      misses = 0;
      n++;
      const st = timer.push({ t: now, v });
      const speed = `${fmt(v)} km/h`;
      if (st === 'wait') $('accelStatus').textContent = from === 0 ? `${speed} · Zum Start anhalten.` : `${speed} · Unter ${from} km/h fahren.`;
      else if (st === 'ready') $('accelStatus').textContent = from === 0 ? 'Bereit. Losfahren, die Zeit startet automatisch.' : `${speed} · Bereit. Ab ${from} km/h läuft die Zeit.`;
      else if (st === 'aborted') $('accelStatus').textContent = `${speed} · Abgebrochen (Geschwindigkeit gesunken). ${from === 0 ? 'Anhalten' : `Unter ${from} km/h fahren`} für den nächsten Versuch.`;
      else if (st === 'run') {
        $('accelStatus').textContent = speed;
        $('accelTime').textContent = `${fmt((now - timer.start) / 1000, 1)} s`;
      } else if (st === 'done') {
        const dt = (now - t0) / n / 1000;
        $('accelTime').textContent = `${fmt(timer.result, 2)} s`;
        $('accelStatus').textContent = `${kind} km/h geschafft. Messabstand ${fmt(dt, 2)} s, also etwa ±${fmt(dt / 2 + 0.05, 1)} s genau.`;
        const hist = ctx.store.get('accel') || [];
        hist.unshift({ kind, s: timer.result, at: Date.now() });
        ctx.store.set('accel', hist.slice(0, 10));
        renderAccelHistory();
        break;
      }
    }
  } catch (e) {
    ctx.banner(e.message || String(e));
  } finally {
    if (timer.state !== 'done') $('accelStatus').textContent = 'Nicht gemessen.';
    accelOn = false;
    $('accelBtn').textContent = 'Messung vorbereiten';
  }
}

function renderAccelHistory() {
  const hist = ctx.store.get('accel') || [];
  $('accelHistory').innerHTML = hist.length ? '<dl>' + hist.map((h) => `<dt>${esc(h.kind)} km/h · ${new Date(h.at).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</dt><dd>${fmt(h.s, 2)} s</dd>`).join('') + '</dl>' : '';
}
