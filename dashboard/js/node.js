/*
 * Node Health dashboard.
 *
 * One job: render `GET /api/rig` faithfully. Every value on the page is a
 * field the firmware actually publishes, or a counter the bridge actually
 * keeps. Nothing is scaled, smoothed into a different meaning, or invented -
 * the rig reports a 400 mm tank, and that is what is shown.
 *
 * The API holds only the latest frame, so the one piece of state this page
 * owns is a short ring buffer of recent levels for the trend line. It is
 * cleared the instant the link is not LIVE: a trend stitched from before and
 * after a gap would draw a line through data that was never measured.
 */

const POLL_MS = 1000;
const MAX_BACKOFF_MS = 15000;
const HISTORY = 120;
// JSN-SR04T blanking distance - US_MIN_RANGE_M in firmware/node_sense/src/config.h.
// A shorter echo is the transducer ringing, not a target.
const US_BLIND_M = 0.25;

let backoff = POLL_MS;
let timer = null;
const levels = [];

const $ = (id) => document.getElementById(id);
const set = (id, text) => { const el = $(id); if (el) el.textContent = text; };

function fmtUptime(s) {
  if (typeof s !== 'number' || !isFinite(s)) return '—';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${m}m`;
  return `${m}m ${Math.floor(s % 60)}s`;
}

const num = (v, dp, unit) =>
  (typeof v === 'number' && isFinite(v)) ? `${v.toFixed(dp)}${unit ? ' ' + unit : ''}` : '—';

/** Inline SVG polyline over a 240x44 box, autoscaled to the values seen. */
function sparkline(values) {
  const path = document.querySelector('#level-spark path');
  if (!path) return;
  if (values.length < 2) { path.setAttribute('d', ''); return; }
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || 1;
  const step = 240 / (values.length - 1);
  const d = values
    .map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)} ${(42 - ((v - lo) / span) * 40).toFixed(1)}`)
    .join(' ');
  path.setAttribute('d', d);
}

function setChip(source) {
  const el = $('link-state');
  if (source === 'LIVE') { el.textContent = 'LIVE'; el.className = 'chip chip-live'; }
  else if (source === 'STALE') { el.textContent = 'STALE'; el.className = 'chip chip-stale'; }
  else { el.textContent = 'OFFLINE'; el.className = 'chip chip-off'; }
}

const READING_IDS = ['k-level', 'k-us', 'k-pr', 'k-temp', 'k-var', 'k-gcmd', 'k-gver',
  'k-homed', 'k-jammed', 'k-chainok', 'k-flow', 'k-node', 'k-uptime',
  'k-air-temp', 'k-hum', 'k-rain', 'k-dist', 'k-dist-note'];
const POWER_IDS = ['k-battv', 'k-battma', 'k-solarv', 'k-charge', 'k-rssi', 'k-heap'];

function blankReading(statusText) {
  for (const id of READING_IDS) set(id, '—');
  const agree = $('k-agree');
  agree.textContent = '—'; agree.className = 'agree';
  $('k-rain').className = 'rain';
  delete document.body.dataset.kind;   // no frame: show every card
  set('k-chain-mech', '—'); set('k-chain-verified', '—'); set('k-chain-breaks', '—');
  $('fault').hidden = true;
  levels.length = 0;
  sparkline(levels);
  for (const id of POWER_IDS) { const el = $(id); el.textContent = 'not instrumented'; el.className = 'ni'; }
  if (statusText) set('k-status', statusText);
}

/** Show an optional power field if the frame carries it; otherwise leave the
 *  honest "not instrumented" text in place. Wired now so the hardware, if it
 *  ever lands, needs no dashboard change. */
function power(id, value, dp, unit) {
  const el = $(id);
  if (typeof value === 'number' && isFinite(value)) {
    el.textContent = `${value.toFixed(dp)}${unit ? ' ' + unit : ''}`;
    el.className = '';
  } else if (typeof value === 'string' && value) {
    el.textContent = value; el.className = '';
  } else {
    el.textContent = 'not instrumented'; el.className = 'ni';
  }
}

async function poll() {
  try {
    const r = await fetch('/api/rig', { signal: AbortSignal.timeout(2500) });
    if (!r.ok) throw new Error(String(r.status));
    const s = await r.json();
    backoff = POLL_MS;

    setChip(s.source);
    const link = s.link || {};
    set('k-source', s.source || '—');
    set('k-broker', s.broker || '—');
    set('k-topic', s.topic || '—');
    set('k-connected', link.broker_connected == null ? '—' : (link.broker_connected ? 'yes' : 'no'));
    set('k-frames', link.frames == null ? '—' : String(link.frames));
    set('k-malformed', link.malformed == null ? '—' : String(link.malformed));
    set('k-age', link.last_frame_age_s == null ? '—' : `${link.last_frame_age_s.toFixed(1)} s`);
    set('k-status', s.status || '');

    const d = s.reading;
    if (!d) { blankReading(s.status); return; }

    // The sense node (XIAO + SHT41 + ultrasonic + rain) and the reservoir rig
    // share this page; each hides the other's cards.
    const sense = typeof d.node === 'string' && d.node.startsWith('aquasync-sense');
    document.body.dataset.kind = sense ? 'sense' : 'rig';
    set('subtitle', `${d.node || 'unknown node'} · ${sense ? 'sense node, no actuator' : 'bench scale rig'}`);

    // ---- air & rain (sense node) ----
    set('k-air-temp', num(d.temp_c, 1));
    set('k-hum', num(d.humidity_pct, 0));
    const rain = $('k-rain');
    if (d.raining === true) { rain.textContent = 'WET — raining'; rain.className = 'rain wet'; }
    else if (d.raining === false) { rain.textContent = 'dry'; rain.className = 'rain'; }
    else { rain.textContent = '—'; rain.className = 'rain'; }
    set('k-dist', num(d.distance_m, 3, 'm'));
    set('k-dist-note', (typeof d.distance_m === 'number' && d.distance_m < US_BLIND_M)
      ? `inside the ${US_BLIND_M} m blind zone — ringing, not a target` : '');

    // ---- level sensing ----
    set('k-level', num(d.level_m, 3));
    set('k-us', num(d.ultrasonic_m, 3, 'm'));
    set('k-pr', num(d.pressure_m, 3, 'm'));
    set('k-temp', num(d.temp_c, 1, '°C'));
    set('k-var', num(d.level_variance, 5));
    const agree = $('k-agree');
    // One ultrasonic on the sense node: `sensors_agree` false there means no
    // echo inside the tank's range, not two channels disagreeing.
    if (d.sensors_agree === false) { agree.textContent = sense ? 'NO ECHO IN RANGE' : 'DISAGREE'; agree.className = 'agree bad'; }
    else { agree.textContent = sense ? 'echo ok' : 'agree'; agree.className = 'agree ok'; }

    if (s.source === 'LIVE' && typeof d.level_m === 'number') {
      levels.push(d.level_m);
      while (levels.length > HISTORY) levels.shift();
    } else {
      levels.length = 0;
    }
    sparkline(levels);

    // ---- gate & actuator ----
    const cmd = d.gate_commanded_pct;
    const ver = d.gate_verified_pct;
    set('k-gcmd', cmd == null ? '—' : `${cmd.toFixed(0)} %`);
    set('k-gver', ver == null ? '—' : `${ver.toFixed(0)} %`);
    const clamp = (v) => Math.max(0, Math.min(100, typeof v === 'number' ? v : 0));
    $('gbar-cmd').style.width = `${clamp(cmd)}%`;
    $('gbar-ver').style.width = `${clamp(ver)}%`;
    $('gbar').classList.toggle('disagree', !!d.actuator_disagreement);
    set('k-homed', d.gate_homed == null ? '—' : (d.gate_homed ? 'yes' : 'NO'));
    set('k-jammed', d.gate_jammed == null ? '—' : (d.gate_jammed ? 'JAMMED' : 'no'));
    set('k-chainok', d.frame_chain_ok == null ? '—' : (d.frame_chain_ok ? 'ok' : 'BREAK'));

    // ---- flow ----
    set('k-flow', num(d.flow_lpm, 2));

    // ---- audit chain ----
    const ch = s.audit_chain || {};
    set('k-chain-mech', ch.mechanism || '—');
    set('k-chain-verified', ch.verified == null ? '—' : String(ch.verified));
    set('k-chain-breaks', ch.breaks == null ? '—' : String(ch.breaks));
    if (ch.note) set('k-chain-note', ch.note);

    // ---- device & power ----
    set('k-node', d.node || '—');
    set('k-uptime', fmtUptime(d.uptime_s));
    power('k-battv', d.batt_v, 2, 'V');
    power('k-battma', d.batt_ma, 0, 'mA');
    power('k-solarv', d.solar_v, 2, 'V');
    power('k-charge', d.charge, 0);
    power('k-rssi', d.rssi, 0, 'dBm');
    power('k-heap', d.heap_free, 0, 'B');

    // ---- fault banner ----
    const faults = [];
    if (d.actuator_disagreement && typeof cmd === 'number' && typeof ver === 'number') {
      faults.push(`Actuator disagreement — commanded ${cmd.toFixed(0)}%, verified ${ver.toFixed(0)}%. The gate is not where it was told to be.`);
    }
    if (d.gate_jammed) faults.push('Gate reports JAMMED — the node is refusing to move it.');
    if (d.sensors_agree === false) {
      faults.push(sense
        ? 'No ultrasonic echo inside the tank range — the level estimate is coasting on its last value.'
        : 'Level sensors disagree — the estimate is on one channel.');
    }
    // A single frame failing the hash check is almost always a dropped packet
    // over lossy Wi-Fi, not tampering - the same reading rig.py takes. It is
    // shown as a row and counted in the audit card; it does not raise the
    // banner, matching twin.js.
    const fault = $('fault');
    fault.textContent = faults.join(' ');
    fault.hidden = faults.length === 0;
  } catch {
    setChip('OFFLINE');
    blankReading('API unreachable — retrying.');
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  } finally {
    clearTimeout(timer);
    timer = setTimeout(poll, backoff);
  }
}

poll();
