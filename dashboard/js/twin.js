/**
 * AquaSync 3D digital twin - telemetry, panel and state.
 *
 * The scene itself lives in scene.js, built on the real DEM of the Periyar
 * valley. This file owns everything else: the socket, the fallback, the
 * readouts, the what-if sandbox, and the mapping from reported state to what
 * the scene shows.
 *
 * Two things about it are deliberate:
 *
 * 1. Telemetry arrives at roughly 1 Hz but the render loop runs at 60 fps, so
 *    every visual quantity eases toward its target rather than snapping.
 *    Snapping looks broken even when the data is perfect. The easing is
 *    time-based, not per-frame, so a 144 Hz display does not converge 2.4x
 *    faster than a 60 Hz one.
 *
 * 2. If no WebSocket is available it falls back to a bundled October 2021
 *    trajectory and says so in the status bar. The expo venue Wi-Fi is not a
 *    dependency the demo can afford, and a dashboard that shows nothing when
 *    the network is down would rather undercut a project about resilience.
 */

import { TwinScene } from './scene.js';
import { createSimView } from './sim.js';

// -- reservoir constants ----------------------------------------------------
// Mirrored from twin/constants.py as a starting point, then replaced by
// whatever /api/reservoirs reports so the two cannot drift apart unnoticed.
const RES = {
  name: 'Idukki',
  frl: 732.43,
  rule: 728.50,
  red: 728.19,
  dead: 694.94,
  turbineRated: 138.0,
  liveStorageAtFrl: 1459.49,   // Mm3
  beta: 1.348,                 // level-storage exponent, calibrated
};

// Same origin as the page when served by the API, which is how it is meant to
// run. Falling back to :8000 only helps when the page is opened some other
// way, and using the page's own scheme keeps it working behind TLS.
const WS_URL = (() => {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = location.host || 'localhost:8000';
  return `${proto}//${host}/ws/telemetry`;
})();

// Seconds for the shown value to close ~63% of the gap to the target.
const EASE_TAU = 0.55;

const target = { level: RES.rule, gate: 0, inflow: 0, turbine: 0, spill: 0 };
const shown = { level: RES.rule, gate: 0, spill: 0, turbine: 0 };

const history = [];
const rigHistory = [];
let twin = null;
let replayTimer = null;
let manualOverride = false;
let simView = null;

// --------------------------------------------------------------------------
// hypsometry
// --------------------------------------------------------------------------

/**
 * Reservoir surface area at a given level, km2.
 *
 * The twin stores S(h) = S_frl * ((h - dead)/(frl - dead))^beta, so the
 * surface area is its derivative. This used to be a bare 5000 in the
 * time-to-FRL line, which implied about 18 km2 against the calibrated
 * curve's 50 km2 and so ran the clock nearly three times too fast.
 */
function surfaceAreaKm2(level) {
  const span = RES.frl - RES.dead;
  const h = Math.max(0.01, Math.min(level, RES.frl) - RES.dead);
  return RES.liveStorageAtFrl * RES.beta * Math.pow(h, RES.beta - 1) / Math.pow(span, RES.beta);
}

/** Hours until FRL at the current net inflow, or null if it is not rising. */
function hoursToFrl(level, netCumecs) {
  if (!(netCumecs > 0)) return null;
  const freeboard = RES.frl - level;
  if (freeboard <= 0) return 0;
  const riseMs = netCumecs / (surfaceAreaKm2(level) * 1e6);   // m/s
  return freeboard / riseMs / 3600;
}

// --------------------------------------------------------------------------
// boot
// --------------------------------------------------------------------------

/**
 * Run one startup step, and keep going if it fails.
 *
 * init() used to be one straight line, so a single throw anywhere stopped
 * everything after it. On 24 September 2026 a cached older index.html met a
 * newer script, one element was missing, and the page never connected:
 * "Loading terrain...", a blank level and CONNECTING for ever. A broken
 * card is a bug; a dead dashboard is a failed demo. The error still reaches
 * the console, where scripts/drive_dashboard.py reports it.
 */
function safely(name, fn) {
  try {
    return fn();
  } catch (err) {
    console.error(`dashboard: ${name} failed -`, err);
    return undefined;
  }
}

async function init() {
  // The page's own furniture first, so the tabs, the help and the tooltips
  // work while the terrain is still loading.
  safely('tabs', bindTabs);
  safely('help', bindHelp);
  safely('glossary', bindGlossary);
  safely('welcome', maybeWelcome);

  // The canvas lives in #view, not #stage: the simulation drawer takes real
  // height under it, and the renderer sizes itself to what is left.
  const view = document.getElementById('view');
  twin = new TwinScene(view);
  safely('orbit hint', () => bindOrbitHint(view));

  try {
    const meta = await twin.load('assets');
    captionProvenance(meta);
  } catch (err) {
    // The terrain is an asset, not a hard dependency - say so rather than
    // showing an empty canvas.
    console.error('terrain failed to load', err);
    captionUnavailable();
  }

  await adoptServerConstants();
  // The telemetry and the render loop go first: they are what makes the page
  // a twin, and nothing that fails after them may stop them.
  safely('telemetry', connect);
  safely('rig poll', () => scheduleRigPoll(0));
  safely('render loop', animate);
  safely('what-if', bindControls);
  safely('views', bindViews);
  safely('simulation view', bindSimView);

  // Analysis panels, after first paint and deliberately not awaited. The tide
  // is instant; the counterfactual runs an exhaustive policy search and takes
  // seconds on a cold server. Neither may hold up the scene or the telemetry.
  safely('tide', loadTide);
  safely('counterfactual', loadCounterfactual);
  safely('catchment', loadCatchment);
  safely('simulation link', openSimFromUrl);
}

// --------------------------------------------------------------------------
// panel tabs
// --------------------------------------------------------------------------

/**
 * Three tabs instead of one long scroll. Eight cards in a column put the
 * parts a visitor can actually play with - the simulation, the what-if, the
 * catchment slider - below the fold, where nobody found them.
 *
 * Nothing is removed: the rig still raises its fault over the 3D view where
 * it cannot be missed, and its tab grows a red dot. The last tab a visitor
 * chose is remembered for the next visit.
 */
const TABS = ['now', 'try', 'ctx'];

function showTab(name, { focus = false } = {}) {
  if (!TABS.includes(name)) return;
  for (const t of TABS) {
    const on = t === name;
    const tab = document.getElementById(`tab-${t}`);
    const pane = document.getElementById(`pane-${t}`);
    if (!tab || !pane) continue;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    pane.hidden = !on;
    if (on && focus) tab.focus();
  }
  const panel = document.getElementById('panel');
  if (panel) panel.scrollTop = 0;
  try { localStorage.setItem('aquasync.tab', name); } catch { /* private mode */ }
}

function bindTabs() {
  const bar = document.querySelector('.panel-tabs');
  if (!bar) return;
  bar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (b) showTab(b.dataset.tab);
  });
  // Arrow keys move between tabs, as a tab list should.
  bar.addEventListener('keydown', (e) => {
    const cur = TABS.findIndex((t) =>
      document.getElementById(`tab-${t}`)?.getAttribute('aria-selected') === 'true');
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const step = e.key === 'ArrowRight' ? 1 : -1;
      showTab(TABS[(cur + step + TABS.length) % TABS.length], { focus: true });
    }
  });
  // "Try it →" and similar links anywhere in the page.
  document.addEventListener('click', (e) => {
    const g = e.target.closest('[data-goto]');
    if (g) showTab(g.dataset.goto);
  });

  const q = new URLSearchParams(location.search);
  let start = q.get('tab');
  if (!TABS.includes(start)) {
    try { start = localStorage.getItem('aquasync.tab'); } catch { start = null; }
  }
  showTab(TABS.includes(start) ? start : 'now');
}

// --------------------------------------------------------------------------
// help, first visit, glossary
// --------------------------------------------------------------------------

/**
 * The guide can be answered before the terrain has loaded and before the
 * drawer exists. A "watch the storm" click then waits for it rather than
 * doing nothing.
 */
let pendingSimOpen = false;
function openSimSoon() {
  if (simView) simView.open();
  else pendingSimOpen = true;
}

function openHelp() {
  const d = document.getElementById('help');
  if (d && !d.open) d.showModal();
}

function bindHelp() {
  const d = document.getElementById('help');
  if (!d) return;
  document.getElementById('help-open')?.addEventListener('click', openHelp);
  d.addEventListener('click', (e) => {
    // A click on the backdrop lands on the dialog element itself.
    if (e.target === d) { d.close(); return; }
    const b = e.target.closest('[data-help]');
    if (!b) return;
    d.close();
    if (b.dataset.help === 'sim') { showTab('try'); openSimSoon(); }
    else if (b.dataset.help === 'try') showTab('try');
  });
  d.addEventListener('close', () => {
    try { localStorage.setItem('aquasync.welcomed', '1'); } catch { /* private mode */ }
  });
}

/**
 * Open the guide on a first visit, and only then. Never over a link that
 * already says what to show (`?sim=`, `?tab=`), never on an unattended demo
 * screen (`?demo=`), and never when asked not to (`?welcome=0`, which the
 * screenshot script uses).
 */
function maybeWelcome() {
  const q = new URLSearchParams(location.search);
  if (q.has('sim') || q.has('demo') || q.has('tab') || q.get('welcome') === '0') return;
  let seen = null;
  try { seen = localStorage.getItem('aquasync.welcomed'); } catch { /* private mode */ }
  if (!seen) openHelp();
}

/**
 * Every status chip and badge explains itself on hover. The words on them -
 * REPLAY, HINDSIGHT, BUNDLED - are this project's honesty about where a
 * number came from, and they are worth nothing to a visitor who cannot read
 * them. One table, applied by watching the chips rather than at each of the
 * dozen places that set their text.
 */
const CHIP_MEANING = [
  [/^LIVE/, 'Measured now, by the scale rig. The only green badge on the page.'],
  [/^REPLAY/, 'A recorded episode being played back - October 2021, not live.'],
  [/^SIMULATED/, 'The simulation view is driving the 3D model and the readouts.'],
  [/^CONNECTED/, 'The server is reachable; waiting for it to say what it is sending.'],
  [/^CONNECTING/, 'Looking for the server.'],
  [/^STALE/, 'Was live, and has gone quiet.'],
  [/BUNDLED/, 'A saved result, shown because the server is not reachable. Same code, computed earlier.'],
  [/^HINDSIGHT/, 'The optimiser was shown the rain that actually came. A best case, not a forecast.'],
  [/^STRESS TEST/, 'The recorded storm scaled up. Not a forecast and not a return period.'],
  [/^PREDICTED/, 'A model output, such as the tide - not a measurement.'],
  [/^MODEL/, 'A model output - not a measurement.'],
  [/^RUNNING/, 'The optimiser is searching. About 15 seconds the first time, instant after.'],
  [/^OFFLINE/, 'Needs the server, which is not running or not reachable.'],
];

function explainChip(el) {
  const text = (el.textContent || '').trim().toUpperCase();
  const hit = CHIP_MEANING.find(([re]) => re.test(text));
  el.title = hit ? hit[1] : '';
}

function bindGlossary() {
  const chips = document.querySelectorAll('.chip, .pill');
  chips.forEach(explainChip);
  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      const el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      const chip = el?.closest?.('.chip, .pill');
      if (chip) explainChip(chip);
    }
  });
  chips.forEach((c) => obs.observe(c, { childList: true, characterData: true, subtree: true }));
}

/** "Drag to turn" until the visitor has turned it once. */
function bindOrbitHint(view) {
  const hint = document.getElementById('orbit-hint');
  if (!hint) return;
  let used = false;
  try { used = localStorage.getItem('aquasync.orbited') === '1'; } catch { /* private mode */ }
  if (used) { hint.hidden = true; return; }
  const onDown = (e) => { if (e.target.tagName === 'CANVAS') done(); };
  function done() {
    hint.classList.add('fade');
    setTimeout(() => { hint.hidden = true; }, 600);
    try { localStorage.setItem('aquasync.orbited', '1'); } catch { /* private mode */ }
    view.removeEventListener('pointerdown', onDown);
    view.removeEventListener('wheel', done);
  }
  view.addEventListener('pointerdown', onDown);
  view.addEventListener('wheel', done, { passive: true });
}

/** Site / gate / basin buttons over the 3D view. */
function bindViews() {
  const seg = document.getElementById('view-seg');
  if (!seg) return;
  const mark = () => {
    for (const b of seg.querySelectorAll('button')) {
      b.classList.toggle('on', b.dataset.view === twin.view);
    }
  };
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (!b) return;
    twin.setView(b.dataset.view);
    mark();
  });
  mark();
}

/**
 * The simulation drawer drives the twin from the counterfactual series.
 *
 * While it does, every frame from the socket is ignored and the badge says
 * SIMULATED: an hour of October 2021 played back through the optimiser's
 * schedule must not be mistaken for a measurement, or for the replay stream.
 */
function bindSimView() {
  simView = createSimView({
    fetchScenarios,
    fetchCounterfactual,
    fetchSweep,
    res: () => ({ frl: RES.frl, rule: RES.rule }),
    onLayout: () => requestAnimationFrame(() => twin.resize()),
    onDrive: (s) => {
      target.level = s.level;
      target.inflow = s.inflow;
      target.turbine = Math.min(s.release, RES.turbineRated);
      target.spill = Math.max(0, s.release - RES.turbineRated);
      target.gate = Math.min(100, (target.spill / 400) * 100);
      history.push(target.level);
      if (history.length > 90) history.shift();
      // No Malayalam line while scrubbing: a public-facing alert generated
      // from a replayed hour would be the wrong thing to have on screen.
      updatePanel({ timestamp: s.timestamp, scenario: s.scenario, advice: s.advice, advice_ml: '' });
      showSource('SIMULATED');
      document.getElementById('source').textContent =
        `source: simulation — ${s.traceLabel}, hour h+${s.hour} of ${s.scenario} (hindsight, not live)`;
    },
    onRelease: () => {
      // Hand the panel back to whatever was feeding it. The next frame
      // restates its own provenance; until then, say what is known.
      history.length = 0;
      setLink('warn', replayTimer ? 'REPLAY' : 'CONNECTED');
      document.getElementById('source').textContent =
        replayTimer ? 'source: replay (recorded episode, not live)' : 'source: telemetry';
    },
  });
  simView.populateScenarios();

  const opener = document.getElementById('sim-open');
  if (opener) opener.addEventListener('click', () => simView.open());
  if (pendingSimOpen) { pendingSimOpen = false; simView.open(); }
}

/**
 * `?sim=1` opens the drawer on load, with `scenario=`, `trace=day|opt` and
 * `hour=` optional - so a tester can link straight to hour 207 of the storm
 * under the AquaSync schedule and see what the twin shows.
 */
function openSimFromUrl() {
  const q = new URLSearchParams(location.search);
  if (!q.has('sim')) return;
  const hour = Number(q.get('hour'));
  simView.populateScenarios().then(() => simView.open({
    scenario: q.get('scenario') || undefined,
    trace: q.get('trace') || undefined,
    hour: Number.isFinite(hour) && q.has('hour') ? hour : undefined,
    storm: q.get('storm') || undefined,
    demo: q.has('demo'),
  }));
}

/**
 * The offline bundle for a scenario, baked by scripts/bake_dashboard_data.py
 * from the same code the API runs. Used only when the API is unreachable,
 * and everything read from it is labelled bundled - beat 7 of the demo is
 * "pull the network cable", and the drawer must survive that too.
 */
const bundleCache = new Map();
function fetchBundle(key) {
  if (!bundleCache.has(key)) {
    bundleCache.set(key, fetch(`assets/sim_${key}.json`, { signal: AbortSignal.timeout(4000) })
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .catch((err) => { bundleCache.delete(key); throw err; }));
  }
  return bundleCache.get(key);
}

/** The scenario list, from the API, else the bundled index, else a rejection. */
async function fetchScenarios() {
  try {
    const r = await fetch('/api/scenarios', { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error(String(r.status));
    return await r.json();
  } catch {
    const r = await fetch('assets/sim_index.json', { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }
}

/** The storm-multiple sweep for a scenario: API, else the bundle, else a rejection. */
async function fetchSweep(key) {
  try {
    const r = await fetch(`/api/scenarios/${key}/stress_sweep`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error(String(r.status));
    return await r.json();
  } catch (err) {
    const b = await fetchBundle(key);
    if (!b.sweep) throw err;
    return { ...b.sweep, bundled: true };
  }
}

const cfCache = new Map();

/**
 * The counterfactual for a scenario, fetched once per page and shared by the
 * side card and the drawer. The server caches the search too, so a repeat
 * is instant there; this just saves the round trip and the JSON.
 */
function fetchCounterfactual(key, scale = 1) {
  const id = `${key}@${scale}`;
  if (!cfCache.has(id)) {
    const q = scale === 1 ? '' : `?inflow_scale=${scale}`;
    const p = fetch(`/api/scenarios/${key}/counterfactual${q}`,
      { signal: AbortSignal.timeout(90000) })
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .catch(async (err) => {
        // Only the recorded storm is bundled: a scaled one is another
        // optimiser run, and the bundle exists for the flagship beat.
        if (scale !== 1) { cfCache.delete(id); throw err; }
        try {
          const b = await fetchBundle(key);
          return { ...b.counterfactual, bundled: true, bundle_note: b.note };
        } catch {
          cfCache.delete(id);
          throw err;
        }
      });
    cfCache.set(id, p);
  }
  return cfCache.get(id);
}

/** Replace the mirrored constants with the API's, when it is reachable. */
async function adoptServerConstants() {
  try {
    const res = await fetch('/api/reservoirs', { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return;
    const idukki = (await res.json()).find((r) => r.key === 'idukki');
    if (!idukki) return;
    RES.frl = idukki.frl;
    RES.rule = idukki.rule_level;
    RES.red = idukki.red;
    RES.dead = idukki.dead;
    RES.liveStorageAtFrl = idukki.live_storage_at_frl_mm3;
    target.level = RES.rule;
    shown.level = RES.rule;
  } catch { /* offline: the mirrored values stand, and they are documented */ }
}

function captionProvenance(meta) {
  const el = document.getElementById('scene-note');
  if (!el) return;
  const km = (meta.span_m / 1000).toFixed(0);

  // Claimed only when a texture actually loaded. scene.js leaves this null if
  // the asset is missing or fails to decode, so the caption can never run
  // ahead of what is on screen and describe a photograph that is not there.
  const img = meta.imagery;
  const ground = img
    ? `<strong>Ground: measured.</strong> Sentinel-2 true colour, ` +
      `${img.captured}, ${img.native_gsd_m} m — brightened, nothing moved or ` +
      `recoloured. Its shoreline is frozen on that date, so it is never drawn ` +
      `over the water. Contains modified Copernicus Sentinel data. `
    : '';

  // The terrain is stretched vertically to keep 1 km of relief legible across
  // 18 km of ground. Saying so is not optional: every ridge and the depth of
  // the gorge read twice as steep as they are, and a viewer told the terrain
  // is "measured" would otherwise reasonably take the relief at face value.
  const exag = meta.vertical_exaggeration;
  const stretch = exag && exag !== 1
    ? ` Heights are exaggerated ${exag}× against distance, so slopes read steeper than they are.`
    : '';

  // One line that is always on screen, carrying every claim: what is
  // measured, what is not, and the stretch. The paragraph behind it opens on
  // a click. The full text used to sit over a third of the view, dam
  // included, and a caption nobody reads protects nobody.
  const short =
    `<strong>Terrain: measured</strong> · ` +
    (img ? `<strong>Ground: measured</strong> (Sentinel-2) · ` : '') +
    `<strong>Structures: schematic</strong>` +
    (exag && exag !== 1 ? ` · heights ×${exag}` : '');

  el.innerHTML =
    `<details class="note-details"><summary>${short} <span class="more">what does that mean?</span></summary>` +
    `<p><strong>Terrain: measured.</strong> ${km} km of the Periyar valley from the ` +
    `${meta.source}, ${meta.metres_per_sample.toFixed(0)} m posting.${stretch} ` +
    ground +
    `<strong>Structures: schematic.</strong> No bathymetry exists for the reservoir, ` +
    `so the bed is not drawn and water is shaded by distance from the bank, not depth.</p>` +
    `</details>`;
}

function captionUnavailable() {
  const el = document.getElementById('scene-note');
  if (el) el.textContent = 'Terrain data unavailable - run scripts/build_terrain.py.';
}

// --------------------------------------------------------------------------
// telemetry
// --------------------------------------------------------------------------

function setLink(state, text) {
  const el = document.getElementById('link-state');
  el.className = `pill pill-${state}`;
  el.textContent = text;
}

/**
 * Show the provenance the server declared, never an inference from the
 * transport. Only LIVE is green: a recorded episode and a rig that has gone
 * quiet must both be visibly not-live, because the one thing this dashboard
 * must never do is present a simulated value as a measured one.
 */
const SOURCE_STYLE = {
  LIVE: ['ok', 'LIVE'],
  REPLAY: ['warn', 'REPLAY'],
  STALE: ['warn', 'STALE'],
  SIMULATED: ['warn', 'SIMULATED'],
};

function showSource(source) {
  const [state, label] = SOURCE_STYLE[source] || ['warn', String(source || 'UNKNOWN')];
  setLink(state, label);
  return label;
}

function connect() {
  let ws;
  try {
    ws = new WebSocket(WS_URL);
  } catch {
    return startReplay('no websocket');
  }

  const giveUp = setTimeout(() => {
    if (ws.readyState !== WebSocket.OPEN) { ws.close(); startReplay('backend unreachable'); }
  }, 2500);

  // Connecting proves the backend is reachable, nothing more. The badge
  // stays neutral until a frame arrives and states its own provenance -
  // this used to light up LIVE here while a 2021 replay streamed beneath it.
  ws.onopen = () => {
    clearTimeout(giveUp);
    // The drawer may already be driving the scene; its SIMULATED badge
    // outranks a transport event.
    if (!(simView && simView.isDriving())) setLink('warn', 'CONNECTED');
  };
  ws.onmessage = (e) => { try { apply(JSON.parse(e.data)); } catch { /* ignore */ } };
  ws.onerror = () => { clearTimeout(giveUp); startReplay('websocket error'); };
  ws.onclose = () => { if (!replayTimer) startReplay('backend closed'); };
}

/**
 * Offline fallback: a synthesised October 2021 trajectory.
 *
 * The shape is taken from the real bulletin - level rising from 727.7 to
 * 731.0 with an inflow spike on 17 October and gates opening on the 20th -
 * so the fallback tells the same story as the live system. It is a
 * synthesis, not the record, and the status bar says "replay" throughout.
 */
function startReplay(reason) {
  if (replayTimer) return;
  setLink('warn', 'REPLAY');
  document.getElementById('source').textContent = `source: replay (${reason})`;

  const days = [
    { level: 727.66, inflow: 116, spill: 0 },
    { level: 727.71, inflow: 124, spill: 0 },
    { level: 727.76, inflow: 205, spill: 0 },
    { level: 728.13, inflow: 134, spill: 0 },
    { level: 728.34, inflow: 219, spill: 0 },
    { level: 728.47, inflow: 173, spill: 0 },
    { level: 728.58, inflow: 145, spill: 0 },
    { level: 728.73, inflow: 150, spill: 0 },
    { level: 728.81, inflow: 116, spill: 0 },
    { level: 730.11, inflow: 879, spill: 0 },     // 17 Oct - 168 mm
    { level: 730.92, inflow: 330, spill: 0 },
    { level: 730.95, inflow: 220, spill: 84 },    // 20 Oct - gates open
    { level: 730.96, inflow: 229, spill: 105 },
    { level: 730.99, inflow: 240, spill: 105 },
    { level: 730.97, inflow: 161, spill: 58 },
    { level: 730.99, inflow: 170, spill: 42 },
  ];

  let i = 0;
  replayTimer = setInterval(() => {
    const d = days[i % days.length];
    apply({
      level: d.level,
      inflow: d.inflow,
      turbine: Math.min(d.inflow, RES.turbineRated),
      spill: d.spill,
      gate: Math.min(100, (d.spill / 400) * 100),
      timestamp: `2021-10-${String(8 + (i % days.length)).padStart(2, '0')}`,
      scenario: 'periyar_oct_2021',
      advice: d.spill === 0 && d.level > RES.rule
        ? `Level ${d.level.toFixed(2)} m is above the ${RES.rule} m rule level with gates shut. Begin drawdown.`
        : `Holding. Release ${(d.spill + Math.min(d.inflow, RES.turbineRated)).toFixed(0)} cumecs.`,
      advice_ml: adviceMl(d.level, d.spill),
    });
    i += 1;
  }, 1400);
}

/**
 * Malayalam last-mile line for the offline fallback, on the same bands the
 * server uses in `_advice_ml`. Template wording drafted for the expo; a
 * native speaker should read it before it reaches a public channel.
 */
function adviceMl(level, spill) {
  const freeboard = RES.frl - level;
  if (level >= RES.frl) {
    return 'അപകട മുന്നറിയിപ്പ്: ഇടുക്കി അണക്കെട്ടിലെ ജലനിരപ്പ് പൂർണ്ണ സംഭരണ നിലയ്ക്ക് (FRL) മുകളിലാണ്. '
      + 'പെരിയാർ തീരത്തുള്ളവർ ഉടൻ സുരക്ഷിത സ്ഥലങ്ങളിലേക്ക് മാറുക.';
  }
  if (level >= RES.red && spill === 0) {
    return `റെഡ് അലർട്ട്: ജലനിരപ്പ് ${level.toFixed(2)} മീറ്റർ, ഷട്ടറുകൾ അടഞ്ഞിരിക്കുന്നു. `
      + 'ഷട്ടറുകൾ തുറക്കാൻ ശുപാർശ. പെരിയാർ തീരത്തുള്ളവർ ജാഗ്രത പാലിക്കുക.';
  }
  if (level > RES.rule && spill === 0) {
    return `ഓറഞ്ച് അലർട്ട്: ജലനിരപ്പ് ${level.toFixed(2)} മീറ്റർ, റൂൾ ലെവലിന് മുകളിൽ. `
      + 'നിയന്ത്രിത ജലനിർഗമനം ആരംഭിക്കാൻ ശുപാർശ. പുഴയോരത്ത് ജാഗ്രത.';
  }
  if (level > RES.rule) {
    return `ജാഗ്രത: ഷട്ടറുകൾ തുറന്നിരിക്കുന്നു, ${spill.toFixed(0)} ക്യുമെക്സ് പുറത്തുവിടുന്നു. `
      + 'പുഴയിൽ ഇറങ്ങരുത്; താഴ്ന്ന പ്രദേശങ്ങളിൽ ജലനിരപ്പ് ഉയരാം.';
  }
  return `സാധാരണ നില: ജലനിരപ്പ് നിയന്ത്രണ പരിധിക്കുള്ളിൽ. ${freeboard.toFixed(1)} മീറ്റർ `
    + 'സംഭരണശേഷി ബാക്കിയുണ്ട്.';
}

function apply(t) {
  // While the simulation drawer is scrubbing the episode it owns the panel
  // and the scene outright; a stream frame landing mid-scrub would put a
  // 2021 level under a SIMULATED badge.
  if (simView && simView.isDriving()) return;

  // A dragged what-if slider is the operator asking a question. Do not
  // overwrite their answer with the next frame of the stream; the status bar
  // says so until they reset it.
  if (!manualOverride) {
    if (typeof t.gate === 'number') target.gate = t.gate;
    if (typeof t.turbine === 'number') target.turbine = t.turbine;
    if (typeof t.spill === 'number') target.spill = t.spill;
  }
  if (typeof t.level === 'number') target.level = t.level;
  if (typeof t.inflow === 'number') target.inflow = t.inflow;

  history.push(target.level);
  if (history.length > 90) history.shift();

  updatePanel(t);
}

// --------------------------------------------------------------------------
// panel
// --------------------------------------------------------------------------

/**
 * Time to FRL in words a visitor can act on.
 *
 * The number assumes today's inflow and release hold unchanged, which they
 * never do for long, so decimals of a day were precision the input does not
 * have - and "2158.7 d" on a quiet day read as a fault. Hours when it is
 * close, whole days when it is not, and "over a month" past that.
 */
function timeToFrlText(hrs) {
  if (hrs === null || !Number.isFinite(hrs)) return 'not rising';
  if (hrs <= 0) return 'at or above FRL';
  if (hrs < 1) return 'under an hour';
  if (hrs < 48) return `about ${Math.round(hrs)} h`;
  const days = Math.round(hrs / 24);
  if (days <= 30) return `about ${days} days`;
  return 'over a month';
}

function fmt(v, unit, dp = 0) {
  return Number.isFinite(v) ? `${v.toFixed(dp)} ${unit}` : '—';
}

function updatePanel(t) {
  const freeboard = RES.frl - target.level;

  document.getElementById('level').textContent = target.level.toFixed(2);
  document.getElementById('freeboard').textContent = fmt(freeboard, 'm', 2);
  document.getElementById('inflow').textContent = fmt(target.inflow, 'cumecs');
  document.getElementById('turbine').textContent = fmt(target.turbine, 'cumecs');
  document.getElementById('spill').textContent = fmt(target.spill, 'cumecs');
  document.getElementById('gate').textContent = fmt(target.gate, '%');

  const storage = RES.liveStorageAtFrl
    * Math.pow(Math.max(0, target.level - RES.dead) / (RES.frl - RES.dead), RES.beta);
  const storageEl = document.getElementById('storage');
  if (storageEl) storageEl.textContent = fmt(storage, 'Mm³', 0);

  const span = RES.frl - RES.dead;
  const pct = Math.max(0, Math.min(100, ((target.level - RES.dead) / span) * 100));
  const fill = document.getElementById('band-fill');
  fill.style.width = `${pct}%`;
  fill.className = 'band-fill ' +
    (target.level >= RES.frl ? 'crit' : target.level >= RES.rule ? 'warn' : 'ok');

  document.getElementById('lbl-rule').textContent = `rule ${RES.rule}`;
  document.getElementById('lbl-frl').textContent = `FRL ${RES.frl}`;

  const net = target.inflow - target.turbine - target.spill;
  const hrs = hoursToFrl(target.level, net);
  document.getElementById('ttf').textContent = timeToFrlText(hrs);

  if (t.advice) document.getElementById('advice').textContent = t.advice;
  // The last-mile line. The server sends it with every frame; the offline
  // replay and the simulation drawer supply their own or leave it blank.
  const ml = document.getElementById('advice-ml');
  if (ml && 'advice_ml' in t) ml.textContent = t.advice_ml || '';
  if (t.timestamp) document.getElementById('clock').textContent = t.timestamp;
  if (t.scenario) document.getElementById('scenario').textContent = `scenario: ${t.scenario}`;
  if (t.source && !manualOverride) {
    const label = showSource(t.source);
    document.getElementById('source').textContent =
      t.source === 'REPLAY' ? 'source: replay (recorded episode, not live)'
        : `source: ${label.toLowerCase()}`;
  }

  const card = document.getElementById('advice-card');
  card.classList.toggle('alert', target.level >= RES.rule && target.spill === 0);

  drawSpark();
}

function drawSpark() {
  const el = document.getElementById('spark');
  if (history.length < 2) return;
  const lo = Math.min(...history), hi = Math.max(...history);
  const range = Math.max(0.05, hi - lo);
  const pts = history.map((v, i) => {
    const x = (i / (history.length - 1)) * 100;
    const y = 30 - ((v - lo) / range) * 26;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  el.innerHTML =
    `<svg viewBox="0 0 100 32" preserveAspectRatio="none">
       <polyline points="${pts}" fill="none" stroke="#4aa3df" stroke-width="1.6"/>
     </svg>`;
}

// --------------------------------------------------------------------------
// what-if sandbox
// --------------------------------------------------------------------------

/**
 * Ask the API what a constant `release` (cumecs) does to Idukki over the next
 * 72 hours, starting from whatever level and inflow the dashboard is showing.
 * Served same-origin, so the URL is relative. Throws if the API is unreachable
 * or returns a non-OK status.
 */
async function postWhatIf(release) {
  const body = {
    start_level: target.level,
    inflow_cumecs: Math.max(0, target.inflow),
    release_cumecs: release,
    hours: 72,
  };
  const res = await fetch('/api/whatif', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`whatif ${res.status}`);
  return res.json();
}

/** Write a /api/whatif result into the What-if card. */
function renderWhatIf(r) {
  const out = document.getElementById('whatif-out');
  const peak = Number(r.peak_level);
  const cushion = RES.frl - peak;
  const ttf = Number(r.hours_to_frl);

  document.getElementById('wi-peak').textContent = `${peak.toFixed(2)} m`;
  document.getElementById('wi-cushion').textContent = `${cushion.toFixed(2)} m`;

  // The peak and the end of the horizon are different moments, and under a
  // release big enough to draw the reservoir back down they are far apart.
  // Showing only the peak next to an advice line computed at 72 h read as a
  // contradiction - "cushion at peak 1.56 m" directly above "3.72 m freeboard
  // remaining" - so both are stated, each labelled with when it happens.
  const final = Number(r.final_level);
  document.getElementById('wi-final').textContent =
    Number.isFinite(final) ? `${final.toFixed(2)} m` : '—';

  const breach = document.getElementById('wi-breach');
  breach.textContent = r.breaches_frl ? 'yes' : 'no';
  breach.classList.toggle('crit', !!r.breaches_frl);

  document.getElementById('wi-ttf').textContent =
    // null from the API means not rising; 0 means already there. Both
    // used to show as a dash.
    r.hours_to_frl == null ? 'not rising' : timeToFrlText(ttf);

  document.getElementById('wi-advice').textContent =
    r.advice ? `At 72 h: ${r.advice}` : '';
  document.getElementById('whatif-status').textContent =
    'Constant inflow and release, 72 h. Advisory — a named operator approves every release.';
  out.hidden = false;

  // The API returns the whole 72 h trajectory; draw it, against FRL and the
  // rule level, so the peak and the 72 h level in the list can be seen as
  // two points on one curve rather than two numbers that disagree.
  const chart = document.getElementById('whatif-chart');
  if (chart && Array.isArray(r.levels) && r.levels.length > 1) {
    chart.innerHTML = lineChart(
      [{ values: r.levels, colour: '#4aa3df', width: 1.6 }],
      {
        height: 46,
        rules: [
          { at: RES.frl, colour: 'rgba(226,86,79,.55)' },
          { at: RES.rule, colour: 'rgba(224,165,58,.45)' },
        ],
      },
    );
    chart.hidden = false;
  }
}

/** Reset the card to its pre-interaction state. */
function clearWhatIf() {
  document.getElementById('whatif-out').hidden = true;
  const chart = document.getElementById('whatif-chart');
  if (chart) { chart.hidden = true; chart.innerHTML = ''; }
  document.getElementById('wi-advice').textContent = '';
  document.getElementById('whatif-status').textContent =
    'Drag the slider or pick a preset.';
}

function bindControls() {
  const slider = document.getElementById('whatif');
  const label = document.getElementById('whatif-val');
  const source = document.getElementById('source');

  // Live: label and the 3D gate follow the handle continuously.
  slider.addEventListener('input', () => {
    manualOverride = true;
    label.textContent = slider.value;
    const q = Number(slider.value);
    target.turbine = Math.min(q, RES.turbineRated);
    target.spill = Math.max(0, q - RES.turbineRated);
    target.gate = Math.min(100, (target.spill / 400) * 100);
    source.textContent = 'source: what-if override (release set by hand)';
    updatePanel({});
  });

  // On release: ask the API what that constant release does over 72 h.
  // Debounced so a quick drag-and-release fires one request.
  let timer = 0;
  slider.addEventListener('change', () => {
    clearTimeout(timer);
    const release = Number(slider.value);
    document.getElementById('whatif-status').textContent = 'Simulating…';
    timer = setTimeout(async () => {
      try {
        renderWhatIf(await postWhatIf(release));
      } catch {
        document.getElementById('whatif-out').hidden = true;
        document.getElementById('wi-advice').textContent = '';
        document.getElementById('whatif-status').textContent =
          'Sandbox needs the API running — serve this page from uvicorn.';
      }
    }, 250);
  });

  // Presets: four releases a visitor can reason about without knowing what
  // a cumec is. Each one does exactly what dragging there and letting go does.
  const presets = document.getElementById('whatif-presets');
  const markPreset = () => {
    presets?.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('on', manualOverride && Number(b.dataset.q) === Number(slider.value));
    });
  };
  presets?.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-q]');
    if (!b) return;
    slider.value = b.dataset.q;
    slider.dispatchEvent(new Event('input'));
    slider.dispatchEvent(new Event('change'));
    markPreset();
  });
  slider.addEventListener('input', markPreset);

  document.getElementById('whatif-reset').addEventListener('click', () => {
    clearTimeout(timer);
    slider.value = 0;
    label.textContent = '0';
    slider.dispatchEvent(new Event('input'));
    // The dispatch above re-arms the override, so clear it afterwards: the
    // next telemetry frame should take the panel back.
    manualOverride = false;
    // Say what is actually feeding the panel. This used to say "telemetry"
    // even while the bundled 2021 replay was running.
    source.textContent = replayTimer
      ? 'source: replay (recorded episode, not live)' : 'source: telemetry';
    markPreset();
    clearWhatIf();
  });
}

// --------------------------------------------------------------------------
// scale rig
// --------------------------------------------------------------------------

/**
 * Poll the bench rig and render it in its own units.
 *
 * Deliberately a separate card from the reservoir readouts. The rig is a
 * 400 mm tank; Idukki is a 60 km² reservoir. Putting a tank depth anywhere
 * near the m MSL readout, even in the same column, invites a reader to treat
 * one as the other.
 */
/**
 * The rig's own trend, and its gate disagreement drawn rather than listed.
 *
 * The commanded/verified pair is the fault-injection beat: two bars that
 * visibly separate say "the gate is not where it was told to be" faster than
 * two numbers in a list do. Tank depth in its own units, on its own axis -
 * never anywhere near the reservoir's m MSL.
 */
function drawRigVisuals(d) {
  if (Number.isFinite(d.level_m)) {
    rigHistory.push(d.level_m);
    if (rigHistory.length > 90) rigHistory.shift();
  }

  const spark = document.getElementById('rig-spark');
  if (spark) {
    spark.innerHTML = rigHistory.length > 1
      ? lineChart([{ values: rigHistory, colour: '#4aa3df', width: 1.6 }], { height: 32 })
      : '';
  }

  const bar = document.getElementById('rig-gatebar');
  if (!bar) return;
  const cmd = d.gate_commanded_pct;
  const ver = d.gate_verified_pct;
  if (!Number.isFinite(cmd) || !Number.isFinite(ver)) { bar.hidden = true; return; }

  const clamp = (v) => Math.max(0, Math.min(100, v));
  document.getElementById('rig-bar-cmd').style.width = `${clamp(cmd)}%`;
  document.getElementById('rig-bar-ver').style.width = `${clamp(ver)}%`;
  bar.classList.toggle('disagree', !!d.actuator_disagreement);
  bar.hidden = false;
}

/** No rig means no trace. A stale trend stitched onto new data would lie. */
function clearRigVisuals() {
  rigHistory.length = 0;
  const spark = document.getElementById('rig-spark');
  if (spark) spark.innerHTML = '';
  const bar = document.getElementById('rig-gatebar');
  if (bar) bar.hidden = true;
}

/** Mirror a rig fault onto the 3D view, where it cannot be missed. */
function setStageAlert(faults) {
  const el = document.getElementById('stage-alert');
  if (!el) return;
  el.textContent = faults.length ? `RIG FAULT — ${faults[0]}` : '';
  el.hidden = faults.length === 0;
  // The rig card lives on its own tab now; the tab says so when it matters.
  const dot = document.getElementById('tab-ctx-dot');
  if (dot) dot.hidden = faults.length === 0;
}

const RIG_POLL_MS = 1000;
const RIG_POLL_MAX_MS = 15000;
let rigBackoffMs = RIG_POLL_MS;
let rigTimer = null;

/** Poll again after `delay` ms, replacing any pending poll. */
function scheduleRigPoll(delay) {
  clearTimeout(rigTimer);
  rigTimer = setTimeout(pollRig, delay);
}

function showSenseRows(on) {
  for (const el of document.querySelectorAll('#rig-card .rig-sense')) el.hidden = !on;
}

async function pollRig() {
  const state = document.getElementById('rig-state');
  const warn = document.getElementById('rig-warn');
  const set = (id, text) => { document.getElementById(id).textContent = text; };

  try {
    const r = await fetch('/api/rig', { signal: AbortSignal.timeout(2500) });
    if (!r.ok) throw new Error(String(r.status));
    const s = await r.json();
    rigBackoffMs = RIG_POLL_MS;

    const live = s.source === 'LIVE';
    state.textContent = live ? 'LIVE' : s.source === 'STALE' ? 'STALE' : 'OFFLINE';
    state.className = `chip ${live ? 'chip-live' : s.source === 'STALE' ? 'chip-stale' : 'chip-off'}`;

    const d = s.reading;
    if (!d) {
      for (const id of ['rig-level', 'rig-flow', 'rig-sensors', 'rig-gate-cmd',
        'rig-gate-ver', 'rig-chain']) set(id, '—');
      warn.hidden = true;
      showSenseRows(false);
      clearRigVisuals();
      document.getElementById('rig-note').textContent = s.status;
      return;
    }

    set('rig-level', d.level_m == null ? '—' : `${d.level_m.toFixed(3)} m`);
    set('rig-flow', d.flow_lpm == null ? '—' : `${d.flow_lpm.toFixed(2)} L/min`);
    // The sense node has one ultrasonic and an SHT41 + rain plate instead of
    // a gate; `sensors_agree` false there means no echo in the tank's range.
    const sense = typeof d.node === 'string' && d.node.startsWith('aquasync-sense');
    showSenseRows(sense);
    set('rig-sensors', d.sensors_agree === false ? (sense ? 'no echo in range' : 'DISAGREE')
      : (sense ? 'echo ok' : 'agree'));
    if (sense) {
      set('rig-temp', d.temp_c == null ? '—' : `${d.temp_c.toFixed(1)} °C`);
      set('rig-hum', d.humidity_pct == null ? '—' : `${d.humidity_pct.toFixed(0)} % RH`);
      set('rig-rain', d.raining == null ? '—' : (d.raining ? 'wet — raining' : 'dry'));
      set('rig-dist', d.distance_m == null ? '—'
        : `${d.distance_m.toFixed(3)} m${d.distance_m < 0.25 ? ' (blind zone)' : ''}`);
    }
    set('rig-gate-cmd', d.gate_commanded_pct == null ? '—' : `${d.gate_commanded_pct.toFixed(0)} %`);
    set('rig-gate-ver', d.gate_verified_pct == null ? '—' : `${d.gate_verified_pct.toFixed(0)} %`);
    set('rig-chain', `${s.audit_chain.verified} verified · ${s.audit_chain.breaks} breaks`);
    drawRigVisuals(d);

    const faults = [];
    if (d.actuator_disagreement) {
      faults.push(
        `ACTUATOR DISAGREEMENT — commanded ${d.gate_commanded_pct.toFixed(0)}%, ` +
        `verified ${d.gate_verified_pct.toFixed(0)}%. The gate is not where it was told to be.`);
    }
    if (d.gate_jammed) faults.push('Gate reports JAMMED.');
    // A missing echo on the one-sensor sense node is a reading gap, not the
    // two-physics disagreement the stage alert exists for.
    if (d.sensors_agree === false && !sense) {
      faults.push('Level sensors disagree — the estimate is running on one channel.');
    }
    warn.textContent = faults.join(' ');
    warn.hidden = faults.length === 0;
    setStageAlert(faults);
  } catch {
    state.textContent = 'OFFLINE';
    state.className = 'chip chip-off';
    warn.hidden = true;
    showSenseRows(false);
    clearRigVisuals();
    setStageAlert([]);
    // No backend at all is a supported state - the expo demo runs with the
    // network cable pulled. Polling every second then means a 404 per second
    // for as long as the page is open, which buries anything worth seeing in
    // the console. Back off instead, and recover the moment it answers.
    rigBackoffMs = Math.min(rigBackoffMs * 2, RIG_POLL_MAX_MS);
  } finally {
    scheduleRigPoll(rigBackoffMs);
  }
}

// --------------------------------------------------------------------------
// charts
// --------------------------------------------------------------------------

const CHART_W = 100;

/** Reduce a long series to at most `n` points, keeping the first and last. */
function downsample(values, n = 120) {
  if (values.length <= n) return values;
  const step = (values.length - 1) / (n - 1);
  return Array.from({ length: n }, (_, i) => values[Math.round(i * step)]);
}

/**
 * A compact multi-series line chart as inline SVG.
 *
 * Deliberately axis-less. The panel is 320 px wide, these are read at a
 * glance, and every number that matters is in the key-value list underneath
 * where it carries its unit - an axis at this size would be unreadable and
 * would invite the eye to measure off it.
 *
 * `bands` shades index ranges behind the lines; `rules` draws horizontal
 * reference lines in data units.
 */
function lineChart(series, opts = {}) {
  const H = opts.height ?? 36;
  const pad = 2;
  const drawn = series.map((s) => ({ ...s, values: downsample(s.values) }));
  const all = drawn.flatMap((s) => s.values).filter((v) => Number.isFinite(v));
  if (all.length < 2) return '';

  const ruleVals = (opts.rules ?? []).map((r) => r.at).filter((v) => Number.isFinite(v));
  const lo = Number.isFinite(opts.min) ? opts.min : Math.min(...all, ...ruleVals);
  const hi = Number.isFinite(opts.max) ? opts.max : Math.max(...all, ...ruleVals);
  const range = Math.max(1e-6, hi - lo);
  const yOf = (v) => H - pad - ((v - lo) / range) * (H - 2 * pad);

  // Bands are given in original-series indices, so they are scaled against
  // the pre-downsample domain, not the drawn point count.
  const domain = opts.domain ?? (Math.max(...series.map((s) => s.values.length)) - 1);

  const bands = (opts.bands ?? []).map(([a, b]) =>
    `<rect x="${((a / domain) * CHART_W).toFixed(2)}" y="0" ` +
    `width="${(((b - a) / domain) * CHART_W).toFixed(2)}" height="${H}" ` +
    `fill="${opts.bandFill ?? 'rgba(74,163,223,.16)'}"/>`).join('');

  const rules = (opts.rules ?? []).map((r) =>
    `<line x1="0" x2="${CHART_W}" y1="${yOf(r.at).toFixed(2)}" y2="${yOf(r.at).toFixed(2)}" ` +
    `stroke="${r.colour}" stroke-width=".7" stroke-dasharray="3 2.5"/>`).join('');

  const lines = drawn.filter((s) => s.values.length > 1).map((s) => {
    const pts = s.values.map((v, i) =>
      `${((i / (s.values.length - 1)) * CHART_W).toFixed(2)},${yOf(v).toFixed(2)}`).join(' ');
    return `<polyline points="${pts}" fill="none" stroke="${s.colour}" ` +
      `stroke-width="${s.width ?? 1.4}" vector-effect="non-scaling-stroke"` +
      `${s.dash ? ` stroke-dasharray="${s.dash}"` : ''}/>`;
  }).join('');

  return `<svg viewBox="0 0 ${CHART_W} ${H}" preserveAspectRatio="none">` +
    `${bands}${rules}${lines}</svg>`;
}

/** Replace a chart's contents with a reason it is not there. */
function chartUnavailable(id, reason) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = `<p class="chart-empty">${reason}</p>`;
}

// --------------------------------------------------------------------------
// catchment policy (curve-number what-if)
// --------------------------------------------------------------------------

/**
 * The land-use "policy mode" the brief asked for, in the shape the validated
 * chain can carry: this storm's rain through the SCS-CN chain at a chosen
 * curve number, reported as runoff *volume* against the handbook CN 72.
 * The chain is right on volume (-7 to +38% by season) and wrong on shape
 * (NSE 0.07), so the peak is shown greyed and labelled unvalidated, and the
 * card's caveat is the API's own, verbatim.
 */
function loadCatchment(key = 'periyar_oct_2021') {
  const slider = document.getElementById('cn');
  if (!slider) return;
  const label = document.getElementById('cn-val');
  const state = document.getElementById('cn-state');
  const out = document.getElementById('cn-out');
  const status = document.getElementById('cn-status');
  let timer = 0;

  async function ask(cn) {
    try {
      const r = await fetch(`/api/scenarios/${key}/runoff?cn=${cn}`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(String(r.status));
      const d = await r.json();
      const pct = d.runoff_volume_change_pct;
      document.getElementById('cn-rain').textContent = `${d.rain_total_mm.toFixed(0)} mm`;
      document.getElementById('cn-vol').textContent = `${d.runoff_volume_mm3.toFixed(0)} Mm³`;
      document.getElementById('cn-vol0').textContent = `${d.runoff_volume_handbook_mm3.toFixed(0)} Mm³`;
      document.getElementById('cn-delta').textContent =
        Number.isFinite(pct) ? `${pct >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(0)} %` : '—';
      document.getElementById('cn-frac').textContent =
        Number.isFinite(d.runoff_fraction) ? `${(d.runoff_fraction * 100).toFixed(0)} %` : '—';
      document.getElementById('cn-peak').textContent =
        `${d.peak_inflow_cumecs_shape_unvalidated.toFixed(0)} cumecs`;
      out.hidden = false;
      status.textContent = d.caveat;
      state.textContent = 'MODEL';
      state.className = 'chip chip-model';
    } catch {
      out.hidden = true;
      state.textContent = 'OFFLINE';
      state.className = 'chip chip-off';
      status.textContent = 'Needs the API — /api/scenarios/…/runoff is not reachable.';
    }
  }

  slider.addEventListener('input', () => {
    label.textContent = slider.value;
    clearTimeout(timer);
    timer = setTimeout(() => ask(Number(slider.value)), 200);
  });
  label.textContent = slider.value;
  ask(Number(slider.value));
}

// --------------------------------------------------------------------------
// tide
// --------------------------------------------------------------------------

/**
 * The downstream constraint, drawn once.
 *
 * The tide is why release timing is a decision at all: at high tide the sea
 * holds the river mouth up and the same discharge sits higher upstream, so
 * there is a free, predictable window roughly twice a day when a given volume
 * moves downstream at materially lower flood cost.
 *
 * Metres about mean sea level at Kochi. Deliberately never mixed into the
 * reservoir's m MSL readout, for the same reason the rig's tank depth is not:
 * they share a unit and nothing else.
 */
async function loadTide() {
  const state = document.getElementById('tide-state');
  const out = document.getElementById('tide-out');

  try {
    const r = await fetch('/api/tide?hours=72', { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error(String(r.status));
    const d = await r.json();

    document.getElementById('tide-chart').innerHTML = lineChart(
      [{ values: d.level_m, colour: '#4aa3df', width: 1.5 }],
      {
        height: 40,
        bands: d.low_tide_windows,
        rules: [{ at: 0, colour: 'rgba(139,166,189,.4)' }],
      },
    );

    const next = d.low_tide_windows[0];
    document.getElementById('tide-range').textContent = `${d.spring_range_m.toFixed(1)} m`;
    document.getElementById('tide-next').textContent =
      next ? `h+${next[0]} to h+${next[1]}` : 'none in 72 h';
    document.getElementById('tide-count').textContent = String(d.low_tide_windows.length);
    out.hidden = false;

    state.textContent = 'PREDICTED';
    state.className = 'chip chip-model';
  } catch {
    // Offline is a supported state. Say what is missing and stop - there is
    // nothing here worth retrying in a loop.
    state.textContent = 'OFFLINE';
    state.className = 'chip chip-off';
    out.hidden = true;
    chartUnavailable('tide-chart', 'Needs the API — /api/tide is not reachable.');
  }
}

// --------------------------------------------------------------------------
// twin simulation (counterfactual)
// --------------------------------------------------------------------------

/** Crore rupees, from rupees. The dashboard speaks the operators' unit. */
function crore(inr) {
  return `${inr >= 0 ? '+' : '−'}₹${Math.abs(inr / 1e7).toFixed(1)} cr`;
}

/**
 * Replay the episode against the optimiser's policy and draw both.
 *
 * Two disciplines are load-bearing here:
 *
 * 1. **The headline is cushion, never peak reduction.** This episode never
 *    reached downstream bankfull, so "peak reduction" is −277% and means
 *    nothing; the API says as much in `headline_note` and names
 *    `freeboard_gained_m` as the metric. That note is shown verbatim.
 * 2. **Round to what the error bar allows.** Replay MAE is 0.30 m, so the
 *    gain is stated as whole metres - "about 3 m", not "3.08 m".
 *
 * The search behind this takes seconds, so it is kicked off after first paint
 * and cached server-side; a reload is instant.
 */
async function loadCounterfactual(key = 'periyar_oct_2021') {
  const state = document.getElementById('sim-state');
  const headline = document.getElementById('sim-headline');
  const out = document.getElementById('sim-out');

  try {
    const d = await fetchCounterfactual(key);
    const s = d.summary;

    document.getElementById('sim-chart').innerHTML = lineChart(
      [
        { values: d.series.observed_level, colour: '#e0a53a', width: 1.5 },
        { values: d.series.optimised_level, colour: '#35c07a', width: 1.5 },
      ],
      { height: 46, rules: [{ at: RES.frl, colour: 'rgba(226,86,79,.55)' }] },
    );

    const gain = s.freeboard_gained_m;
    const dRev = s.revenue_delta_inr;
    const mag = Math.round(Math.abs(gain));
    headline.textContent =
      (gain >= 0.5 ? `About ${mag} m more cushion than the day`
        : gain <= -0.5 ? `About ${mag} m less cushion than the day`
          : 'About the same cushion as the day') +
      (dRev >= 0 ? ', with more revenue, not less.' : ', at a cost in revenue.');
    headline.className = `headline ${gain >= 0.5 ? 'good' : ''}`;

    const m = (v) => (Number.isFinite(v) ? `${v.toFixed(2)} m` : '—');
    document.getElementById('sim-peak-obs').textContent = m(s.peak_level_baseline);
    document.getElementById('sim-peak-opt').textContent = m(s.peak_level_optimised);
    document.getElementById('sim-fb-obs').textContent = m(s.min_freeboard_baseline_m);
    document.getElementById('sim-fb-opt').textContent = m(s.min_freeboard_optimised_m);
    document.getElementById('sim-rev').textContent = crore(dRev);
    document.getElementById('sim-policy').textContent = d.policy
      ? `Policy: draw down to ${d.policy.target_level_m.toFixed(2)} m from ` +
        `h+${d.policy.start_hour}, at up to ${d.policy.max_rate_cumecs.toFixed(0)} cumecs.`
      : '';
    out.hidden = false;

    // The API's own caveat, verbatim - it is the thing that stops this chart
    // being read as a bigger claim than it is.
    document.getElementById('sim-note').textContent =
      `Hindsight, not forecast: the optimiser sees the inflow that actually ` +
      `arrived. ${s.headline_note}`;

    state.textContent = d.bundled ? 'HINDSIGHT · BUNDLED' : 'HINDSIGHT';
    state.className = 'chip chip-model';
  } catch {
    state.textContent = 'OFFLINE';
    state.className = 'chip chip-off';
    out.hidden = true;
    headline.textContent = 'Needs the API.';
    headline.className = 'headline';
    chartUnavailable('sim-chart', 'The optimiser runs on the backend — not available offline.');
  }
}

// --------------------------------------------------------------------------
// render loop
// --------------------------------------------------------------------------

function animate() {
  requestAnimationFrame(animate);
  if (!twin) return;

  // Frame-rate independent easing: the same wall-clock settling time on any
  // display. dt comes back from the scene's own clock.
  const dt = twin.lastDt ?? 1 / 60;
  const k = 1 - Math.exp(-dt / EASE_TAU);
  shown.level += (target.level - shown.level) * k;
  shown.gate += (target.gate - shown.gate) * k;
  shown.spill += (target.spill - shown.spill) * k;
  shown.turbine += (target.turbine - shown.turbine) * k;

  twin.lastDt = twin.update(shown);
}

init();
