import { $, esc, load, fail, kpis, seg, select, bars, table, xy, lanes, legend, pct, usd, num, put } from './kit.js';
import { CONFIG, Clock, Setup, Traffic, SCHEDULE, GATEWAY, DIRECT, RETRIES } from './gateway-sim.js';

const COLOR = { direct: 'var(--bad)', 'client retries': 'var(--warn)', gateway: 'var(--good)' };
const LABEL = { direct: 'Call one provider directly', 'client retries': 'Retry from the app', gateway: 'This gateway' };
const STATE = { closed: ['In use', 'good'], half_open: ['Testing', 'warn'], open: ['Skipped', 'bad'] };
const NAMES = Object.keys(CONFIG.providers);
const RULES = {
  ok: ['Healthy', null],
  down: ['Down', { error_rate: 1, error_kind: 'server_error' }],
  slow: ['Slow', { extra_latency_ms: 6000 }],
  limited: ['Limited', { error_rate: 0.7, error_kind: 'rate_limited' }],
};
const KIND = { server_error: '503', rate_limited: '429', timeout: 'timed out', cancelled: 'lost the race' };

// ---- the simulator: one clock, one stream of requests, three setups that all receive it ----
function start() {
  const clock = new Clock(), world = {}, config = structuredClone(CONFIG), results = [], hops = [];
  const sim = { clock, world, config, arrivals: [], calls: [], rate: 5, mode: Object.fromEntries(NAMES.map((n) => [n, 'ok'])), broke: null, reacted: null, results, hops };
  let n = 0;
  const say = (e) => { onChange(e, sim); };
  sim.gateway = new Setup(clock, world, GATEWAY, { config, seed: 11, onChange: say, onCall: (note) => { note.n = n++; sim.calls.push(note); } });
  sim.direct = new Setup(clock, world, DIRECT, { config, seed: 12 });
  sim.retries = new Setup(clock, world, RETRIES, { config, seed: 13 });
  sim.traffic = new Traffic(clock, { gateway: sim.gateway, direct: sim.direct, 'client retries': sim.retries }, { rate: { interactive: 5, batch: 1 }, seed: 5, onResult(name, req, o) {
    if (req.cls === 'interactive') results.push({ name, t: req.t, ok: o.ok });
    if (name === 'gateway' && !o.fromQueue) { hops.unshift({ req, o, took: clock.now - req.t }); hops.length = Math.min(hops.length, 40); }
  } });
  const send = sim.gateway.send.bind(sim.gateway);
  sim.gateway.send = (req, cls, done) => { sim.arrivals.push({ t: clock.now, cls, lane: (req.id * 37 % 17) / 17 }); send(req, cls, done); };
  sim.state = (name) => sim.gateway.breakers.state(name).state;
  sim.queued = () => sim.gateway.jobs.length;
  sim.setMode = (name, mode) => {
    if (sim.mode[name] === mode) return;
    sim.mode[name] = mode;
    if (RULES[mode][1]) { world[name] = RULES[mode][1]; if (name === 'alpha') { sim.broke = clock.now; sim.reacted = null; } } else delete world[name];
    const now = { ok: 'works again', down: 'fails every call', slow: 'turns six seconds slower', limited: 'refuses most calls' }[mode];
    note(clock.now, bench ? `Benchmark: ${name} ${now}.` : `Your change: ${name} ${now}.`, '');
    drawModes();
  };
  sim.toggle = (name) => sim.setMode(name, sim.mode[name] === 'ok' ? 'down' : 'ok');
  return sim;
}
const say = {
  open: (e) => [`${cap(e.provider)} skipped: ${e.reason.replace('p95 ', 'slowest 5% took ').replace(' over its ', ', over the ').replace(' budget', ' limit')}.`, 'bad'],
  half_open: (e) => [`Testing ${e.provider} with a tenth of the traffic.`, 'warn'],
  closed: (e) => [`${cap(e.provider)} is back: ${e.reason.replace('probes succeeded', 'test calls answered')}.`, 'good'],
};
const cap = (s) => s[0].toUpperCase() + s.slice(1);
function onChange(e, sim) {
  const [text, cls] = e.from === 'half_open' && e.to === 'open' ? [`${cap(e.provider)} failed its test and stays skipped.`, 'bad'] : say[e.to](e);
  note(e.t, text, cls);
  if (e.provider === 'alpha' && e.to === 'open' && sim.broke !== null && sim.reacted === null) sim.reacted = e.t - sim.broke;
}
function note(t, text, cls) {
  const li = document.createElement('li');
  li.innerHTML = `<time>${t.toFixed(1)} s</time><span class="${cls}">${esc(text)}</span>`;
  const log = $('#log');
  log.prepend(li);
  while (log.children.length > 40) log.lastElementChild.remove();
}

// ---- provider cards ----
$('#provs').innerHTML = NAMES.map((n) => {
  const p = CONFIG.providers[n];
  return `<article class="prov" data-p="${n}"><header><b>${n}</b><span class="chip good">In use</span></header>
    <p class="model">${p.model}, about ${p.median} s an answer</p>
    <div class="meter" data-m="err"><div><span>Failed calls</span><b>0%</b></div><i></i></div>
    <div class="meter" data-m="p95"><div><span>Slowest 5%, limit ${p.budget} s</span><b>–</b></div><i></i></div>
    <div class="seg" role="group" aria-label="Condition of ${n}">${Object.entries(RULES).map(([k, r]) => `<button type="button" class="seg-b" data-mode="${k}" aria-pressed="${k === 'ok'}">${r[0]}</button>`).join('')}</div></article>`;
}).join('');
const cards = Object.fromEntries(NAMES.map((n) => { const el = $(`[data-p="${n}"]`); return [n, { el, chip: $('.chip', el), err: $('[data-m="err"]', el), p95: $('[data-m="p95"]', el) }]; }));

let playing = true, bench = null;
const sim = start();
(globalThis.fxLive ||= {}).gateway = sim;
const fix = () => NAMES.forEach((n) => sim.setMode(n, 'ok'));
const ACT = { 'alpha-down': () => sim.setMode('alpha', 'down'), 'alpha-slow': () => sim.setMode('alpha', 'slow'), 'all-down': () => NAMES.forEach((n) => sim.setMode(n, 'down')), fix };
document.addEventListener('click', (e) => {
  const act = e.target.closest('[data-do]'), mode = e.target.closest('[data-mode]');
  if (act) { bench = null; ACT[act.dataset.do](); }
  if (mode) { bench = null; sim.setMode(mode.closest('.prov').dataset.p, mode.dataset.mode); }
});
function drawModes() {
  for (const n of NAMES) cards[n].el.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === sim.mode[n])));
  $('[data-do="fix"]').disabled = NAMES.every((n) => sim.mode[n] === 'ok');
}
drawModes();
note(0, 'All three providers healthy. Traffic prefers alpha.', '');

// ---- dials ----
const dial = (id, out, set, unit = '') => { const el = $(id), show = () => { $(out).textContent = `${el.value}${unit}`; set(+el.value); }; el.oninput = show; show(); };
dial('#rate', '#oRate', (v) => { sim.traffic.rate.interactive = v; sim.rate = v; });
dial('#fails', '#oFails', (v) => { sim.gateway.breakers.cfg.consecutive_failures = v; });
dial('#cool', '#oCool', (v) => { sim.gateway.breakers.cfg.cooldown_s = v; }, ' s');
$('#defaults').onclick = () => { $('#rate').value = 5; $('#fails').value = 5; $('#cool').value = 15; $('#hedge').checked = true; ['#rate', '#fails', '#cool'].forEach((id) => $(id).oninput()); sim.gateway.res.hedging = true; };
$('#hedge').onchange = (e) => { sim.gateway.res.hedging = e.target.checked; };
$('#pause').onclick = (e) => { playing = !playing; e.currentTarget.textContent = playing ? 'Pause' : 'Resume'; e.currentTarget.setAttribute('aria-pressed', String(!playing)); };
$('#replay').onclick = () => { fix(); bench = { t0: sim.clock.now, on: new Set() }; $('#speed').value = '5'; note(sim.clock.now, 'Playing the benchmark: alpha fails at 60 s, everyone fails at 100 s, alpha turns slow at 150 s.', ''); };
function runBench() {        // the same outages as bench/chaos.py, on the live simulator
  const t = sim.clock.now - bench.t0;
  SCHEDULE.forEach((s, i) => {
    const inside = t >= s.from && t < s.to;
    if (inside && !bench.on.has(i)) { bench.on.add(i); sim.setMode(s.provider, s.rule.extra_latency_ms ? 'slow' : 'down'); }
    if (!inside && bench.on.has(i)) { bench.on.delete(i); sim.setMode(s.provider, 'ok'); }
  });
  if (t > 240) { bench = null; note(sim.clock.now, 'Benchmark finished.', ''); }
}

// ---- drawing the live state, five times a second ----
const share = (name, from, to) => { let ok = 0, all = 0; for (const r of sim.results) if (r.name === name && r.t >= from && r.t < to) { all++; if (r.ok) ok++; } return all ? ok / all : null; };
function paint() {
  const now = sim.clock.now;
  sim.results.splice(0, sim.results.findIndex((r) => r.t > now - 135) || 0);
  sim.arrivals = sim.arrivals.filter((a) => a.t > now - 1);
  sim.calls = sim.calls.filter((c) => c.ok === null || c.t0 + Math.max(c.latency, 0.9) > now - 1.2);
  put($('#clock'), `${Math.floor(now)} s`);
  const hero = (id, v) => { const el = $(id), known = v !== null; put($('b', el), known ? pct(v, 0) : '–'); el.className = !known || v > 0.97 ? '' : v < 0.7 ? 'bad' : ''; };
  hero('#hGw', share('gateway', now - 30, now - 2));
  hero('#hDir', share('direct', now - 30, now - 2));
  put($('#hRe b'), sim.reacted === null ? (sim.broke !== null && sim.mode.alpha !== 'ok' ? '…' : '–') : `${sim.reacted.toFixed(1)} s`);
  put($('#hReNote'), sim.reacted === null ? (sim.broke === null ? 'break alpha to time its reaction' : 'counting failures') : 'to stop using alpha');
  for (const n of NAMES) {
    const c = cards[n], st = sim.state(n), h = sim.gateway.health.snapshot(n), budget = CONFIG.providers[n].budget, [text, cls] = STATE[st];
    c.el.className = `prov ${st === 'open' ? 'open' : st === 'half_open' ? 'half' : ''}`;
    put(c.chip, text);
    c.chip.className = `chip ${cls}`;
    put($('b', c.err), h.requests ? pct(h.error_rate, 0) : '–');
    c.err.style.setProperty('--v', h.error_rate);
    c.err.style.setProperty('--c', h.error_rate >= 0.5 ? 'var(--bad)' : h.error_rate > 0.1 ? 'var(--warn)' : 'var(--good)');
    put($('b', c.p95), h.p95 === null ? '–' : `${h.p95.toFixed(1)} s`);
    c.p95.style.setProperty('--v', Math.min(1, (h.p95 || 0) / budget));
    c.p95.style.setProperty('--c', h.p95 > budget ? 'var(--bad)' : h.p95 > budget * 0.8 ? 'var(--warn)' : 'var(--good)');
  }
  $('#hops').innerHTML = sim.hops.slice(0, 7).map(({ req, o, took }) => `<div class="hop"><span class="id">#${req.id} ${req.cls === 'batch' ? 'batch' : 'chat'}</span>${o.attempts.map((a) => `<span class="chip ${a.ok ? 'good' : a.kind === 'cancelled' ? '' : 'bad'}">${a.provider} ${a.ok ? `${a.latency.toFixed(1)} s` : KIND[a.kind]}</span>`).join('<span class="muted">→</span>') || '<span class="chip bad">every provider skipped</span>'}<span class="end">${o.ok ? `answered in ${took.toFixed(1)} s${o.hedged ? ', raced' : ''}` : o.queued ? 'waiting in the queue' : 'not answered'}</span></div>`).join('');
}
const SETUPS = ['direct', 'client retries', 'gateway'];
function paintChart() {
  const now = sim.clock.now, end = Math.floor(now / 3) * 3, from = Math.max(0, end - 120);
  const series = SETUPS.map((name) => { const points = []; for (let t = from; t < end - 2; t += 3) { const v = share(name, t, t + 3); if (v !== null) points.push({ x: t + 3, y: v * 100 }); } return { name: LABEL[name], color: COLOR[name], points, dash: name !== 'gateway', width: name === 'gateway' ? 2.8 : 2, area: name === 'gateway' }; });
  if (series[0].points.length < 2) return;
  xy($('#liveChart'), { height: 260, label: 'Share of requests answered in each three seconds of the simulation', x: { min: from, max: Math.max(from + 30, end), fmt: (t) => `${t} s` }, y: { min: 0, max: 100, pad: 0, fmt: (v) => `${v}%` }, tipX: (t) => `${t - 3} to ${t} s`, series });
}
legend($('#liveKey'), SETUPS.map((n) => ({ name: LABEL[n], color: COLOR[n] })));
sim.clock.runTo(12);         // a few seconds of traffic already behind it, so the page never opens empty
let last = performance.now(), drawn = 0, charted = 0;
function loop(ts) {
  const dt = Math.min(0.1, (ts - last) / 1000);
  last = ts;
  if (playing) { if (bench) runBench(); sim.clock.runTo(sim.clock.now + Math.max(0, dt) * +$('#speed').value); }
  if (ts - drawn > 200) { drawn = ts; paint(); }
  if (ts - charted > 700 && $('#liveChart').getBoundingClientRect().top < innerHeight + 200) { charted = ts; if (playing) paintChart(); }
  requestAnimationFrame(loop);
}
paint();
paintChart();
requestAnimationFrame(loop);

// ---- the recorded benchmark ----
try {
  const runs = Object.values(await load('data.json')), by = Object.fromEntries(runs.map((r) => [r.strategy, r])), direct = by.direct, gw = by.gateway;
  const costUp = (gw.cost_usd.total - direct.cost_usd.total) / direct.cost_usd.total;
  kpis($('#kpis'), [
    { label: 'Requests answered', value: pct(gw.interactive.availability), note: `against ${pct(direct.interactive.availability)} calling one provider` },
    { label: 'Slowest 5%', value: `${num(gw.interactive.p95_s, 1)} s`, note: `against ${num(direct.interactive.p95_s, 1)} s direct` },
    { label: 'Batch work finished', value: pct(gw.batch.completion, 0), note: `${gw.batch.queued} jobs waited out the outage` },
    { label: 'Extra cost', value: `+${pct(costUp, 0)}`, note: `${usd(gw.cost_usd.total, 2)} against ${usd(direct.cost_usd.total, 2)}` },
  ]);
  const ordered = SETUPS.map((s) => by[s]);
  const line = (r) => Object.entries(r.success_by_5s).map(([t, v]) => ({ x: +t, y: v * 100 })).sort((a, b) => a.x - b.x);
  const SERIES = Object.fromEntries(SETUPS.map((s) => [s, { name: LABEL[s], color: COLOR[s], points: line(by[s]), dash: s !== 'gateway', width: s === 'gateway' ? 2.8 : 2 }]));
  const VIEW = { all: SETUPS, vs: ['direct', 'gateway'], gw: ['gateway'] };
  const bands = [{ x0: 60, x1: 120, label: 'alpha down', color: 'var(--bad)' }, { x0: 100, x1: 115, label: 'all down', color: 'var(--bad)', row: 1 }, { x0: 150, x1: 210, label: 'alpha 6 s slower', color: 'var(--warn)' }];
  select($('#tlSel'), [['all', 'All three setups'], ['vs', 'Gateway and direct'], ['gw', 'Gateway only']], 'all', (v) => {
    const series = (VIEW[v] || SETUPS).map((k) => SERIES[k]);
    xy($('#tlChart'), { height: 300, marginLeft: 60, bands, series, label: 'Share of interactive requests answered in each five seconds of the benchmark, with the outages shaded', x: { min: 0, max: 240, fmt: (t) => `${t} s` }, y: { min: 0, max: 100, pad: 0, fmt: (t) => `${t}%` }, tipX: (t) => `${t} to ${t + 5} s` });
    legend($('#tlKey'), [...series, { name: 'Breaker open', color: 'var(--bad)' }, { name: 'Testing', color: 'var(--warn)' }]);
  });

  const events = gw.breaker_events || [];
  const spans = (p) => { const out = [], ev = events.filter((e) => e.provider === p); let at = null; for (const e of ev) { if (at && at.to !== 'closed') out.push({ from: at.t, to: e.t, color: at.to === 'open' ? 'var(--bad)' : 'var(--warn)', title: `${p}: ${at.to === 'open' ? 'skipped' : 'testing'} from ${num(at.t, 1)} to ${num(e.t, 1)} s (${at.reason})` }); at = e; } return out; };
  lanes($('#tlLanes'), { min: 0, max: 240, ml: 60, fmt: (t) => `${t} s`, rows: NAMES.map((n) => ({ name: n, spans: spans(n) })), label: 'When each provider was skipped or being tested during the benchmark' });
  const first = (from, pred) => events.find((e) => e.t >= from && e.provider === 'alpha' && pred(e));
  const o1 = first(60, (e) => e.to === 'open'), c1 = first(120, (e) => e.to === 'closed'), o2 = first(150, (e) => e.to === 'open');
  $('#brStats').innerHTML = `With nobody touching it, the gateway stopped using alpha <b>${num(o1.t - 60, 1)} s</b> after it failed, took it back <b>${num(c1.t - 120, 1)} s</b> after it recovered, and noticed it had turned slow within <b>${num(o2.t - 150, 1)} s</b>. The dip at 100 s is the 15 seconds when all three were down, and there was nobody left to ask.`;
  const CHANGE = { 'closed→open': 'opened', 'open→half_open': 'testing', 'half_open→closed': 'recovered', 'half_open→open': 'test failed' };
  seg($('#brSel'), [['all', 'All'], ...NAMES.map((n) => [n, n])], 'all', (prov) => table($('#brTable'),
    [{ key: 't', label: 'At', num: true, fmt: (v) => `${num(v, 1)} s` }, { key: 'provider', label: 'Provider' }, { key: 'change', label: 'What happened' }, { key: 'reason', label: 'Why' }],
    events.filter((e) => prov === 'all' || e.provider === prov).map((e) => ({ t: e.t, provider: e.provider, change: CHANGE[`${e.from}→${e.to}`], reason: e.reason })),
    { cls: (r) => (/opened|failed/.test(r.change) ? 'bad' : r.change === 'recovered' ? 'good' : ''), label: 'Breaker changes in the benchmark' }));

  const METRIC = {
    answered: ['Answered', (r) => r.interactive.availability, (v) => pct(v)], p95: ['Slowest 5%', (r) => r.interactive.p95_s, (v) => `${num(v, 1)} s`],
    batch: ['Batch done', (r) => r.batch.completion, (v) => pct(v)], spend: ['Spend', (r) => r.cost_usd.total, (v) => usd(v, 2)],
  };
  seg($('#metricSel'), Object.entries(METRIC).map(([k, m]) => [k, m[0]]), 'spend', (v) => { const m = METRIC[v]; bars($('#cmpBars'), ordered.map((r) => ({ label: LABEL[r.strategy], value: m[1](r), text: m[2](m[1](r)), color: COLOR[r.strategy], dim: r.strategy !== 'gateway' }))); });
  table($('#cmpTable'), [{ key: 'setup', label: 'Setup' }, ...Object.entries(METRIC).map(([k, m]) => ({ key: k, label: m[0], num: true }))],
    ordered.map((r) => ({ setup: LABEL[r.strategy], gw: r.strategy === 'gateway', ...Object.fromEntries(Object.entries(METRIC).map(([k, m]) => [k, m[2](m[1](r))])) })), { hl: (r) => r.gw, label: 'The three setups compared' });
  const COST = { tenant: ['Tenant', gw.cost_usd.by_tenant], feature: ['Feature', gw.cost_usd.by_feature] };
  select($('#costSel'), Object.entries(COST).map(([k, c]) => [k, c[0]]), 'tenant', (v) => bars($('#costBars'), Object.entries(COST[v][1]).map(([k, x]) => ({ label: k, value: x, text: usd(x, 2), color: 'var(--w-gold)' }))));
  $('#costNote').innerHTML = `Staying up cost <b>${usd(gw.cost_usd.total - direct.cost_usd.total, 2)}</b> more over the run. Of the gateway's ${usd(gw.cost_usd.total, 2)}, <b>${num((100 * gw.cost_usd.hedge_losers) / gw.cost_usd.total, 0)}%</b> paid for ${gw.interactive.hedged} raced calls that lost.`;
} catch (err) {
  fail(err);
}
