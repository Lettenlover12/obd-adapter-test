import { Adapter } from './ble.js';
import * as elm from './elm.js';
import * as bmw from './bmw.js';
import { initTuning, stopTuning } from './tuning.js';

const $ = (id) => document.getElementById(id);
const adapter = new Adapter();

// Last results per device, so the overview is filled on the next visit. The
// app works the same when storage is unavailable.
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem('autodiag.' + k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('autodiag.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const when = (t) => new Date(t).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const volts = (v) => (v == null ? '–' : v.toFixed(2).replace('.', ',')) + ' V';
const num = (v, d = 0) => v.toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d });

// ---------- Banner, busy buttons, tabs ----------

function banner(msg) { $('banner').textContent = msg; $('banner').hidden = !msg; }

async function action(btn, busyText, fn) {
  if (!adapter.connected) { banner('Bitte zuerst oben auf „Verbinden“ tippen.'); return; }
  banner('');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = busyText;
  try { await fn(); } catch (e) { banner(e.message || String(e)); } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
  document.querySelectorAll('#tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  if (name !== 'live') liveOn = false;
  if (name !== 'perf') stopTuning();
  window.scrollTo(0, 0);
}
document.querySelectorAll('#tabbar button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
document.querySelectorAll('[data-goto]').forEach((c) => c.addEventListener('click', () => showTab(c.dataset.goto)));

// ---------- Connection ----------

function renderConn() {
  $('conn').classList.toggle('on', adapter.connected);
  $('connText').textContent = adapter.connected ? `Verbunden: ${adapter.name}` : 'Nicht verbunden';
  $('connectBtn').textContent = adapter.connected ? 'Trennen' : 'Verbinden';
}

$('connectBtn').addEventListener('click', async () => {
  if (adapter.connected) { adapter.disconnect(); return; }
  banner('');
  try { await adapter.connect(); } catch (e) {
    if (e.name !== 'NotFoundError') banner(e.message || 'Verbindung fehlgeschlagen.');
  }
});
adapter.addEventListener('change', () => {
  if (!adapter.connected) { elm.forgetMode(); liveOn = false; stopTuning(); }
  renderConn();
});

// ---------- Protocol log ----------

const logLines = [];
let logQueued = false;
adapter.addEventListener('log', (e) => {
  logLines.push(`[${new Date().toLocaleTimeString('de-DE')}] ${e.detail}`);
  if (logLines.length > 800) logLines.splice(0, logLines.length - 800);
  if ($('logBox').open && !logQueued) {
    logQueued = true;
    requestAnimationFrame(() => { logQueued = false; renderLog(); });
  }
});
function renderLog() { $('log').textContent = logLines.join('\n'); $('log').scrollTop = $('log').scrollHeight; }
$('logBox').addEventListener('toggle', renderLog);
$('copyLog').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(logLines.join('\n')); $('copyLog').textContent = 'Kopiert ✓'; } catch {
    $('copyLog').textContent = 'Kopieren nicht möglich';
  }
  setTimeout(() => { $('copyLog').textContent = 'Protokoll kopieren'; }, 2000);
});

// ---------- Faults ----------

// Engine codes over standard OBD, then every BMW control unit.
async function scanAll(send, progress) {
  progress('Motor (Standard-OBD) …');
  let obd;
  try {
    await elm.ensureMode(send, 'obd');
    obd = await elm.readObdDtcs(send);
  } catch (e) {
    if (e instanceof elm.HealthModeError) throw e;
    obd = { error: e.message };
  }
  progress('Suche Steuergeräte …');
  const ecus = await bmw.discover(send);
  // Never store an empty scan: it would read as "no faults".
  if (!ecus.length) throw new Error('Keine Steuergeräte gefunden. Ist die Zündung an?');
  const results = [];
  for (const [i, ecu] of ecus.entries()) {
    progress(`Lese ${bmw.ecuName(ecu)} (${i + 1} von ${ecus.length}) …`);
    results.push(await bmw.readFaults(send, ecu));
  }
  const scan = { at: Date.now(), obd, ecus: results };
  store.set('scan', scan);
  renderScan();
  return scan;
}

function scanSummary(scan) {
  const faults = scan.ecus.flatMap((e) => e.faults);
  const total = scan.ecus.reduce((n, e) => n + e.count, 0) + (scan.obd?.stored?.length || 0);
  const active = faults.filter((f) => f.active).length;
  return { total, active };
}

function faultHtml(f) {
  const hint = bmw.codeHint(f.code);
  return `<div class="fault"><span class="code">${esc(f.code)}</span>
    <span class="badge ${f.active ? 'active' : 'stored'}">${f.active ? 'aktiv' : 'gespeichert'}</span>
    ${hint ? `<div class="hint${hint.sure ? '' : ' muted'}">${esc(hint.text)}</div>` : '<div class="hint muted">Bedeutung unbekannt.</div>'}</div>`;
}

function renderScan() {
  const scan = store.get('scan');
  renderHome();
  renderEcuList(scan);
  if (!scan) return;
  const { total, active } = scanSummary(scan);
  const withFaults = scan.ecus.filter((e) => e.count > 0)
    .sort((a, b) => b.faults.filter((f) => f.active).length - a.faults.filter((f) => f.active).length);
  const clean = scan.ecus.filter((e) => e.state === 'ok' && e.count === 0);
  const broken = scan.ecus.filter((e) => e.state === 'error');

  let html = `<p class="muted small">Stand ${when(scan.at)} · ${scan.ecus.length} Steuergeräte ·
    ${total} Einträge${active ? `, davon <b class="err-t">${active} aktiv</b>` : ''}</p>`;

  const o = scan.obd || {};
  html += `<div class="card"><div class="name" style="font-weight:600">Motor – Abgas-Fehler (Standard-OBD)</div>`;
  if (o.error) html += `<div class="muted small">Nicht gelesen: ${esc(o.error)}</div>`;
  else if (!o.stored?.length && !o.pending?.length) html += '<div class="ok-t small">Keine Fehler</div>';
  else {
    html += (o.stored || []).map((c) => `<div class="fault"><span class="code">${c}</span><span class="badge active">gespeichert</span></div>`).join('');
    html += (o.pending || []).map((c) => `<div class="fault"><span class="code">${c}</span><span class="badge stored">vorgemerkt</span></div>`).join('');
  }
  html += '</div>';

  if (withFaults.length) {
    html += '<div class="card">' + withFaults.map((e) => `<div class="ecu">
      <div class="name">${esc(e.name)} <span class="muted small">0x${e.ecu}</span></div>
      ${[...e.faults].sort((a, b) => b.active - a.active).map(faultHtml).join('')}
      ${e.state === 'partial' ? `<div class="hint warn-t">${e.count} Einträge, nicht alle vollständig empfangen.</div>` : ''}
    </div>`).join('') + '</div>';
  }
  if (clean.length) {
    html += `<div class="card"><div class="ok-t" style="font-weight:600">Ohne Fehler</div>
      <div class="small muted">${clean.map((e) => esc(e.name)).join(' · ')}</div></div>`;
  }
  if (broken.length) {
    html += `<div class="card"><div style="font-weight:600">Nicht lesbar</div>
      <div class="small muted">${broken.map((e) => `${esc(e.name)} (${esc(e.detail)})`).join(' · ')}</div></div>`;
  }
  $('faultList').innerHTML = html;
}

$('scanBtn').addEventListener('click', () => action($('scanBtn'), 'Lese aus …', async () => {
  const progress = (t) => { $('scanProgress').textContent = t; };
  try { await adapter.run((send) => scanAll(send, progress)); } finally { progress(''); }
}));

// Clearing needs a second tap within 5 s; no confirm() because not every iOS
// Bluetooth browser shows native dialogs.
let clearArmedAt = 0;
$('clearBtn').addEventListener('click', () => {
  const btn = $('clearBtn');
  if (Date.now() - clearArmedAt > 5000) {
    clearArmedAt = Date.now();
    btn.textContent = 'Sicher? Nochmal tippen';
    btn.classList.add('armed');
    setTimeout(() => {
      if (clearArmedAt && Date.now() - clearArmedAt >= 5000) { btn.textContent = 'Fehlerspeicher löschen'; btn.classList.remove('armed'); }
    }, 5000);
    return;
  }
  clearArmedAt = 0;
  btn.textContent = 'Fehlerspeicher löschen';
  btn.classList.remove('armed');
  action(btn, 'Lösche …', async () => {
    const progress = (t) => { $('scanProgress').textContent = t; };
    try {
      await adapter.run(async (send) => {
        progress('Lösche Fehlerspeicher …');
        const known = store.get('scan')?.ecus.map((e) => e.ecu) || await bmw.discover(send);
        // The engine ECU does not always answer the broadcast; include it anyway.
        const res = await bmw.clearFaults(send, [...new Set([...known, '12'])].sort());
        const failed = res.filter((r) => !r.ok && r.ecu !== '12').map((r) => bmw.ecuName(r.ecu));
        await scanAll(send, progress);
        if (failed.length) banner(`Nicht gelöscht: ${failed.join(', ')}`);
      });
    } finally { progress(''); }
  });
});

// ---------- Battery ----------

function rateRest(v, ignitionOn) {
  // Ignition on draws current and lowers the reading a little.
  const adj = ignitionOn ? v + 0.2 : v;
  if (adj >= 12.5) return ['ok', 'Gut geladen.'];
  if (adj >= 12.2) return ['warn', 'Nur halb voll. Längere Strecke fahren oder Batterie laden.'];
  return ['err', 'Schwach. Batterie laden und testen lassen.'];
}
function rateCharge(v) {
  if (v > 15.3) return ['err', 'Zu hohe Ladespannung. Laderegler prüfen lassen.'];
  if (v >= 13.2) return ['ok', 'Lichtmaschine lädt normal.'];
  if (v >= 12.6) return ['warn', 'Niedrige Ladespannung. BMW senkt sie zeitweise zum Spritsparen; bleibt sie dauerhaft so, prüfen lassen.'];
  return ['err', 'Die Lichtmaschine lädt nicht. Bitte prüfen lassen.'];
}
function rateStart(min) {
  if (min >= 10.0) return ['ok', 'Starke Batterie.'];
  if (min >= 9.6) return ['warn', 'Grenzwertig. Die Batterie altert, im Winter kann es knapp werden.'];
  return ['err', 'Schwach. Batterie bald tauschen.'];
}
const resultHtml = ([cls, text], extra = '') => `<div class="result ${cls}">${esc(text)}${extra ? `<div class="small" style="opacity:.85;margin-top:4px">${extra}</div>` : ''}</div>`;

// Voltage plus engine speed decide between resting and charging voltage.
async function measureNow(send) {
  const v = await elm.voltage(send);
  if (v == null) throw new Error('Spannung nicht lesbar.');
  let rpm = null;
  try {
    await elm.ensureMode(send, 'obd');
    rpm = await elm.readPid(send, 0x0C);
  } catch (e) {
    if (e instanceof elm.HealthModeError) throw e;
  }
  const batt = store.get('battery') || {};
  if (rpm != null && rpm > 400) batt.charge = { v, at: Date.now() };
  else batt.rest = { v, at: Date.now(), ignition: rpm != null };
  batt.last = { v, at: Date.now(), running: rpm != null && rpm > 400 };
  store.set('battery', batt);
  renderBattery();
}

$('measureBtn').addEventListener('click', () => action($('measureBtn'), 'Messe …', () => adapter.run(measureNow)));

$('startBtn').addEventListener('click', () => action($('startBtn'), 'Jetzt Motor starten …', () => adapter.run(async (send) => {
  const samples = [];
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    const v = await elm.voltage(send);
    if (v != null) {
      samples.push({ t: Date.now() - t0, v });
      $('battNow').textContent = volts(v);
      drawChart(samples);
    }
  }
  if (samples.length < 5) throw new Error('Zu wenige Messwerte. Bitte nochmal versuchen.');
  const base = samples.slice(0, 3).reduce((s, x) => s + x.v, 0) / 3;
  const min = Math.min(...samples.map((s) => s.v));
  const batt = store.get('battery') || {};
  // Keep at most ~200 points for the stored chart.
  const step = Math.ceil(samples.length / 200);
  const kept = samples.filter((s, i) => i % step === 0 || s.v === min);
  batt.start = { min, base, cranked: min < base - 0.8, at: Date.now(), samples: kept };
  store.set('battery', batt);
  renderBattery();
})));

function drawChart(samples) {
  const svg = $('startChart');
  svg.hidden = false;
  const vs = samples.map((s) => s.v);
  const lo = Math.min(...vs, 9) - 0.3, hi = Math.max(...vs, 13) + 0.3;
  const x = (t) => (t / 15000) * 300, y = (v) => 90 - ((v - lo) / (hi - lo)) * 90;
  const pts = samples.map((s) => `${x(s.t).toFixed(1)},${y(s.v).toFixed(1)}`).join(' ');
  // CSS variables only work in style, not in SVG presentation attributes.
  svg.innerHTML = `<line x1="0" x2="300" y1="${y(9.6)}" y2="${y(9.6)}" style="stroke:var(--err)" stroke-dasharray="4 4" stroke-width="1" vector-effect="non-scaling-stroke"/>
    <polyline points="${pts}" fill="none" style="stroke:var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
}

function renderBattery() {
  const b = store.get('battery') || {};
  if (b.last) {
    $('battNow').textContent = volts(b.last.v);
    $('battNowSub').textContent = `${b.last.running ? 'Motor läuft' : 'Motor aus'} · gemessen ${when(b.last.at)}`;
    $('measureResult').innerHTML = b.last.running ? resultHtml(rateCharge(b.last.v))
      : resultHtml(rateRest(b.last.v, b.rest?.ignition), 'Am aussagekräftigsten nach einigen Stunden Standzeit.');
  }
  if (b.start) {
    $('startResult').innerHTML = b.start.cranked
      ? resultHtml(rateStart(b.start.min), `Tiefster Wert beim Anlassen: ${volts(b.start.min)} · ${when(b.start.at)}. Kurze Einbrüche zwischen zwei Messungen können fehlen.`)
      : resultHtml(['warn', 'Kein Startvorgang erkannt.'], 'Nach dem Tippen innerhalb von 10 Sekunden den Motor starten.');
    if (b.start.samples) drawChart(b.start.samples);
  }
  renderHome();
}

// ---------- Live data ----------

const LIVE_ORDER = [0x0C, 0x0D, 0x05, 0x5C, 0x0F, 0x46, 0x04, 0x11, 0x10, 0x0B, 0x0E, 0x06, 0x07, 0x2F, 0x5E, 0x42, 0x33];
let liveOn = false;
let livePids = null;

function buildTiles() {
  const tiles = [...livePids.map((pid) => [pid, elm.PIDS[pid]]), ['V', { name: 'Batterie (am Stecker)', unit: 'V' }]];
  $('liveGrid').innerHTML = tiles.map(([id, d], i) => `<div class="tile${i < 2 && id !== 'V' ? ' big' : ''}">
    <div class="label">${esc(d.name)}</div><div><span class="v" id="lv-${id}">–</span><span class="u">${esc(d.unit)}</span></div></div>`).join('');
}
function setTile(id, v) {
  const el = $('lv-' + id);
  if (!el) return;
  const digits = id === 'V' ? 2 : elm.PIDS[id].digits;
  el.textContent = v == null ? '–' : num(v, digits);
}

async function startLive() {
  liveOn = true;
  $('liveBtn').textContent = 'Live stoppen';
  try {
    if (!livePids) {
      await adapter.run(async (send) => {
        await elm.ensureMode(send, 'obd');
        const sup = await elm.supported(send);
        livePids = LIVE_ORDER.filter((p) => sup.has(p));
      });
      buildTiles();
    }
    while (liveOn && adapter.connected) {
      const t0 = performance.now();
      await adapter.run(async (send) => {
        await elm.ensureMode(send, 'obd');
        const vals = await elm.readPids(send, livePids);
        for (const pid of livePids) setTile(pid, vals[pid]);
        if (liveOn) setTile('V', await elm.voltage(send));
      });
      $('liveRate').textContent = `alle ${num((performance.now() - t0) / 1000, 1)} s aktualisiert`;
    }
  } catch (e) {
    banner(e.message || String(e));
  } finally {
    liveOn = false;
    $('liveBtn').textContent = 'Live starten';
  }
}
$('liveBtn').addEventListener('click', () => {
  if (liveOn) { liveOn = false; return; }
  if (!adapter.connected) { banner('Bitte zuerst oben auf „Verbinden“ tippen.'); return; }
  banner('');
  startLive();
});

// ---------- Vehicle ----------

const SLOW_PIDS = [0xA6, 0x31, 0x4E, 0x21, 0x4D, 0x1F];

$('vehBtn').addEventListener('click', () => action($('vehBtn'), 'Lese …', () => adapter.run(async (send) => {
  await elm.ensureMode(send, 'obd');
  const veh = { at: Date.now(), vin: await elm.readVin(send), values: [] };
  const sup = await elm.supported(send);
  veh.pidCount = sup.size;
  if (sup.has(0x1C)) {
    const b = await elm.readPidBytes(send, 0x1C);
    if (b) veh.standard = elm.OBD_STANDARDS[b[0]] || `Typ ${b[0]}`;
  }
  for (const pid of SLOW_PIDS) {
    if (!sup.has(pid)) continue;
    const v = await elm.readPid(send, pid);
    if (v != null) veh.values.push({ name: elm.PIDS[pid].name, text: `${num(v, elm.PIDS[pid].digits)} ${elm.PIDS[pid].unit}` });
  }
  store.set('vehicle', veh);
  renderVehicle();
})));

function renderVehicle() {
  const v = store.get('vehicle');
  renderHome();
  if (!v) return;
  const rows = [
    ['Fahrgestellnummer', v.vin || 'nicht gelesen'],
    ['OBD-Norm', v.standard || '–'],
    ['Standard-Messwerte', v.pidCount ? `${v.pidCount} verfügbar` : '–'],
    ...v.values.map((x) => [x.name, x.text]),
    ['Gelesen', when(v.at)],
  ];
  $('vehData').innerHTML = rows.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${esc(val)}</dd>`).join('');
}

function renderEcuList(scan) {
  if (!scan) return;
  $('ecuList').classList.remove('muted');
  $('ecuList').innerHTML = scan.ecus.map((e) => `<div class="row" style="justify-content:space-between;padding:6px 0;border-top:1px solid var(--line)">
    <span>${esc(e.name)} <span class="muted small">0x${e.ecu}</span></span>
    <span class="small ${e.count ? (e.faults.some((f) => f.active) ? 'err-t' : 'warn-t') : 'ok-t'}">${e.state === 'error' ? 'nicht lesbar' : e.count ? `${e.count} Fehler` : 'ok'}</span>
  </div>`).join('');
}

// ---------- Overview and quick check ----------

function renderHome() {
  const scan = store.get('scan');
  const b = store.get('battery') || {};
  const veh = store.get('vehicle');
  let lamp = '', sym = '?', head = 'Noch nicht geprüft', sub = 'Verbinden und Schnellcheck starten.';

  if (scan) {
    const { total, active } = scanSummary(scan);
    $('homeFaults').textContent = total;
    $('homeFaults').className = 'value ' + (active ? 'err-t' : total ? 'warn-t' : 'ok-t');
    $('homeFaultsSub').textContent = `${active} aktiv · ${when(scan.at)}`;
    if (active) { lamp = 'err'; sym = '!'; head = `${active} aktive${active === 1 ? 'r' : ''} Fehler`; sub = 'Details im Tab „Fehler“.'; }
    else if (total) { lamp = 'warn'; sym = '•'; head = 'Keine aktiven Fehler'; sub = `${total} gespeicherte Einträge aus der Vergangenheit.`; }
    else { lamp = 'ok'; sym = '✓'; head = 'Alles in Ordnung'; sub = 'Keine Fehler gespeichert.'; }
  }
  const battRating = b.last ? (b.last.running ? rateCharge(b.last.v) : rateRest(b.last.v, b.rest?.ignition)) : null;
  if (b.last) {
    $('homeBatt').textContent = volts(b.last.v);
    $('homeBatt').className = 'value ' + battRating[0] + '-t';
    $('homeBattSub').textContent = `${b.last.running ? 'Motor läuft' : 'Motor aus'} · ${when(b.last.at)}`;
    if (battRating[0] !== 'ok' && lamp !== 'err') {
      lamp = 'warn'; sym = sym === '?' ? '•' : sym;
      sub += ' Batterie prüfen.';
    }
  }
  $('lamp').className = 'lamp ' + lamp;
  $('lamp').textContent = sym;
  $('statusHead').textContent = head;
  $('statusSub').textContent = sub;
  if (veh?.vin) $('homeVin').textContent = veh.vin;
}

$('quickBtn').addEventListener('click', () => action($('quickBtn'), 'Prüfe …', async () => {
  const progress = (t) => { $('quickProgress').textContent = t; };
  try {
    await adapter.run(async (send) => {
      progress('Messe Batterie …');
      await measureNow(send);
      if (!store.get('vehicle')?.vin) {
        progress('Lese Fahrgestellnummer …');
        let vin = null;
        try {
          await elm.ensureMode(send, 'obd');
          vin = await elm.readVin(send);
        } catch (e) {
          if (e instanceof elm.HealthModeError) throw e;
        }
        if (vin) store.set('vehicle', { values: [], ...store.get('vehicle'), vin, at: Date.now() });
      }
      await scanAll(send, progress);
    });
  } finally { progress(''); }
}));

initTuning({ adapter, store, banner });
renderConn();
renderScan();
renderBattery();
renderVehicle();
