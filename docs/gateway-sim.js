// The gateway's decisions, in the browser. This is a port of gateway/breaker.py, health.py and router.py
// on a virtual clock: the same rules in the same order, with simulated providers in place of real ones.
// tests/test_browser_sim.py feeds identical call histories to both versions and checks that every breaker
// ends up in the same state at the same moment.

export const CONFIG = {        // the values in config.yaml
  window_s: 30,
  breaker: { error_rate: 0.5, consecutive_failures: 5, p95_budget_s: 3.0, min_requests: 10, cooldown_s: 15, probe_fraction: 0.1, probes_to_close: 3 },
  queue: { max_attempts: 8, base_delay_s: 2, max_delay_s: 60 },
  providers: {
    alpha: { model: 'frontier-large', price_in: 3.0, price_out: 15.0, median: 0.8, sigma: 0.4, error_rate: 0.005, budget: 3.0 },
    beta: { model: 'frontier-alt', price_in: 2.5, price_out: 10.0, median: 1.0, sigma: 0.4, error_rate: 0.005, budget: 3.5 },
    gamma: { model: 'small-self-hosted', price_in: 0.2, price_out: 0.6, median: 1.4, sigma: 0.35, error_rate: 0.005, budget: 5.0 },
  },
  classes: {
    interactive: { preference: ['alpha', 'beta', 'gamma'], timeout_s: 10, hedge_after_s: 2.5 },
    batch: { preference: ['gamma', 'beta', 'alpha'], timeout_s: 30, deferrable: true },
  },
};
export const GATEWAY = { breakers: true, failover: true, hedging: true, retries: 0, queue: true };
export const DIRECT = { breakers: false, failover: false, hedging: false, retries: 0, queue: false };
export const RETRIES = { ...DIRECT, retries: 3 };

export function rng(seed = 7) {       // mulberry32: small, fast and the same everywhere
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const gauss = (r) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

// nearest rank: the smallest value with at least q of the samples at or below it
export function percentile(sorted, q) { return sorted.length ? sorted[Math.max(1, Math.ceil(sorted.length * q - 1e-12)) - 1] : null; }

export class Health {
  constructor(clock, window_s) { this.clock = clock; this.window = window_s; this.calls = {}; }
  record(name, ok, latency, kind = null) {
    const now = this.clock.now, rows = (this.calls[name] ||= []);
    rows.push({ t: now, ok, latency, kind });
    while (rows.length && rows[0].t <= now - this.window) rows.shift();
  }
  snapshot(name, since = 0) {
    const lo = Math.max(this.clock.now - this.window, since), rows = (this.calls[name] || []).filter((r) => r.t >= lo);
    const errors = rows.filter((r) => !r.ok).length, lat = rows.map((r) => r.latency).sort((a, b) => a - b);
    return { requests: rows.length, errors, error_rate: rows.length ? errors / rows.length : 0, p50: percentile(lat, 0.5), p95: percentile(lat, 0.95) };
  }
}

export class Breakers {
  constructor(clock, health, cfg, budgets = {}, onChange = null) { Object.assign(this, { clock, health, cfg, budgets, onChange }); this.s = {}; }
  state(name) { return (this.s[name] ||= { state: 'closed', since: 0, opened_at: 0, probe_ok: 0, fails: 0, reason: '' }); }
  set(name, to, reason, fields = {}) {
    const s = this.state(name), from = s.state;
    Object.assign(s, { fails: 0 }, fields, { state: to, reason });
    if (from !== to) this.onChange?.(name, from, to, reason);
  }
  // [may this request use the provider, is it a probe]
  allow(name, random) {
    const s = this.state(name), now = this.clock.now;
    if (s.state === 'open') {
      if (now - s.opened_at < this.cfg.cooldown_s) return [false, false];
      this.set(name, 'half_open', 'cooldown over', { since: now, probe_ok: 0 });
    }
    if (s.state === 'half_open') return [random() < this.cfg.probe_fraction, true];
    return [true, false];
  }
  after(name, ok, probe) {
    const s = this.state(name), now = this.clock.now, c = this.cfg;
    if (s.state === 'half_open') {
      if (!probe) return;
      if (!ok) this.set(name, 'open', 'probe failed', { opened_at: now, probe_ok: 0 });
      else if (s.probe_ok + 1 >= c.probes_to_close) this.set(name, 'closed', `${c.probes_to_close} probes succeeded`, { since: now, probe_ok: 0 });
      else s.probe_ok += 1;
      return;
    }
    if (s.state !== 'closed') return;
    if (!ok) {
      s.fails += 1;
      if (s.fails >= c.consecutive_failures) { this.set(name, 'open', `${s.fails} failures in a row`, { opened_at: now }); return; }
    } else s.fails = 0;
    const h = this.health.snapshot(name, s.since);
    if (h.requests < c.min_requests) return;
    const budget = this.budgets[name] ?? c.p95_budget_s;
    if (h.error_rate >= c.error_rate) this.set(name, 'open', `error rate ${Math.round(h.error_rate * 100)}% over ${h.requests} calls`, { opened_at: now });
    else if (h.p95 !== null && h.p95 > budget) this.set(name, 'open', `p95 ${h.p95.toFixed(2)}s over its ${budget.toFixed(2)}s budget`, { opened_at: now });
  }
}

// a clock with a to-do list: things happen in time order, and time jumps from one to the next
export class Clock {
  constructor() { this.now = 0; this.heap = []; this.n = 0; }
  after(delay, run) {
    const job = { t: this.now + Math.max(0, delay), n: this.n++, run }, h = this.heap;
    let i = h.push(job) - 1;
    while (i && before(h[i], h[(i - 1) >> 1])) { const p = (i - 1) >> 1; [h[i], h[p]] = [h[p], h[i]]; i = p; }
    return job;
  }
  runTo(t) {
    const h = this.heap;
    while (h.length && h[0].t <= t) {
      const job = h[0], last = h.pop();
      if (h.length) { h[0] = last; let i = 0; for (;;) { let m = i; for (const c of [2 * i + 1, 2 * i + 2]) if (c < h.length && before(h[c], h[m])) m = c; if (m === i) break; [h[i], h[m]] = [h[m], h[i]]; i = m; } }
      this.now = Math.max(this.now, job.t);
      if (!job.off) job.run();
    }
    this.now = t;
  }
}
const before = (a, b) => a.t < b.t || (a.t === b.t && a.n < b.n);

// One setup in front of the providers. `world` holds what is broken, so several setups can share it.
export class Setup {
  constructor(clock, world, resilience, { config = CONFIG, seed = 1, onCall = null, onChange = null } = {}) {
    Object.assign(this, { clock, world, res: { ...resilience }, cfg: config, onCall });
    this.random = rng(seed);
    this.health = new Health(clock, config.window_s);
    this.events = [];
    const budgets = Object.fromEntries(Object.entries(config.providers).map(([k, p]) => [k, p.budget]));
    this.breakers = new Breakers(clock, this.health, { ...config.breaker }, budgets, (provider, from, to, reason) => { const e = { t: clock.now, provider, from, to, reason }; this.events.push(e); onChange?.(e); });
    this.jobs = [];
    this.spent = 0;
  }
  cost(name, tokensIn, tokensOut) { const p = this.cfg.providers[name]; return (tokensIn * p.price_in + tokensOut * p.price_out) / 1e6; }

  // one call to one provider; done(ok) fires when it answers, fails or times out
  call(name, probe, req, cls, out, hedge, done) {
    const p = this.cfg.providers[name], rule = this.world[name] || {}, t0 = this.clock.now, note = { provider: name, t0, probe, hedge, ok: null, kind: null };
    let wait = (rule.extra_latency_ms || 0) / 1000, kind = null;
    if (rule.error_rate && this.random() < rule.error_rate) kind = rule.error_kind || 'server_error';
    else {
      const latency = p.median * Math.exp(p.sigma * gauss(this.random));
      if (this.random() < p.error_rate) { kind = 'server_error'; wait += Math.min(latency, 0.2); } else wait += latency;
    }
    if (wait > cls.timeout_s) { wait = cls.timeout_s; kind = 'timeout'; }
    note.due = t0 + wait;
    this.onCall?.(note, req, this);
    const settle = (ok, k, cancelled) => {
      const latency = this.clock.now - t0;
      Object.assign(note, { ok, kind: k, latency });
      this.health.record(name, cancelled ? true : ok, latency, cancelled ? null : k);
      if (this.res.breakers) this.breakers.after(name, cancelled ? !probe : ok, probe);
      note.cost = ok || cancelled ? this.cost(name, req.tokensIn, req.tokensOut) : 0;
      this.spent += note.cost;
      out.attempts.push(note);
    };
    const job = this.clock.after(wait, () => { settle(kind === null, kind, false); done(kind === null, note); });
    return { note, cancel: () => { job.off = true; settle(false, 'cancelled', true); } };
  }
  retrying(target, req, cls, out, done) {
    const attempt = (k) => this.call(target[0], target[1], req, cls, out, false, (ok) => {
      if (ok || k >= this.res.retries) return done(ok, target[0]);
      this.clock.after(0.5 * 2 ** k * (0.5 + 0.5 * this.random()), () => attempt(k + 1));
    });
    attempt(0);
  }
  // race a second provider once the first has taken longer than hedge_after_s
  hedged(first, second, req, cls, out, done) {
    let settled = false, b = null, aFailed = false, bFailed = false;
    const win = (name, loser) => { settled = true; loser?.cancel(); done(true, name); };
    const a = this.call(first[0], first[1], req, cls, out, false, (ok) => {
      if (settled) return;
      if (ok) return win(first[0], b && !bFailed ? b : null);
      aFailed = true;
      if (!b) { settled = true; return this.retrying(second, req, cls, out, done); }
      if (bFailed) { settled = true; done(false); }
    });
    this.clock.after(cls.hedge_after_s, () => {
      if (settled || aFailed) return;
      out.hedged = true;
      b = this.call(second[0], second[1], req, cls, out, true, (ok) => {
        if (settled) return;
        if (ok) return win(second[0], aFailed ? null : a);
        bFailed = true;
        if (aFailed) { settled = true; done(false); }
      });
    });
  }
  route(req, className, done) {
    const cls = this.cfg.classes[className], order = this.res.failover ? cls.preference : cls.preference.slice(0, 1), out = { attempts: [], hedged: false }, allowed = [];
    for (const name of order) { const [ok, probe] = this.res.breakers ? this.breakers.allow(name, this.random) : [true, false]; if (ok) allowed.push([name, probe]); }
    const finish = (ok, provider = null) => done({ ...out, ok, provider, error: ok ? null : out.attempts.at(-1)?.kind || 'unavailable' });
    if (!allowed.length) return finish(false);
    let i = 0;
    const next = (ok, provider) => {
      if (ok) return finish(true, provider);
      if (i >= allowed.length) return finish(false);
      const pair = this.res.hedging && cls.hedge_after_s != null && i + 1 < allowed.length;
      if (pair) { i += 2; this.hedged(allowed[i - 2], allowed[i - 1], req, cls, out, next); } else { i += 1; this.retrying(allowed[i - 1], req, cls, out, next); }
    };
    next(false);
  }
  // a request from a client; deferrable work that finds nobody home waits in the queue instead of failing
  send(req, className, done) {
    this.route(req, className, (o) => {
      if (o.ok || !this.res.queue || !this.cfg.classes[className].deferrable) return done(o);
      const job = { req, className, tries: 0, since: this.clock.now };
      this.jobs.push(job);
      done({ ...o, queued: true });
      this.later(job, 0, done);
    });
  }
  later(job, delay, done) {
    this.clock.after(delay, () => this.route(job.req, job.className, (o) => {
      job.tries += 1;
      const q = this.cfg.queue;
      if (o.ok || job.tries >= q.max_attempts) { this.jobs.splice(this.jobs.indexOf(job), 1); return done({ ...o, fromQueue: true, waited: this.clock.now - job.since }); }
      const d = Math.min(q.max_delay_s, q.base_delay_s * 2 ** (job.tries - 1));
      this.later(job, d / 2 + (d / 2) * this.random(), done);
    }));
  }
}

// Steady traffic: `rate` requests a second for each class, spread evenly with jitter, sent to every setup alike.
export class Traffic {
  constructor(clock, setups, { rate = { interactive: 5, batch: 1 }, seed = 7, onResult = null } = {}) {
    Object.assign(this, { clock, setups, rate, onResult });
    this.random = rng(seed);
    this.id = 0;
    for (const cls of Object.keys(rate)) this.tick(cls);
  }
  tick(cls) {
    const r = this.rate[cls];
    this.clock.after(r > 0 ? (0.5 + this.random()) / r : 1, () => {
      if (this.stopped) return;
      if (this.rate[cls] > 0) {
        const chars = 230 + Math.floor(this.random() * 1000), req = { id: ++this.id, cls, t: this.clock.now, tokensIn: chars >> 2, tokensOut: 60 + (chars % 60) };
        for (const [name, setup] of Object.entries(this.setups)) setup.send(req, cls, (o) => this.onResult?.(name, req, o));
      }
      this.tick(cls);
    });
  }
}

// the benchmark's four minutes (bench/chaos.py)
export const SCHEDULE = [
  { from: 60, to: 120, provider: 'alpha', rule: { error_rate: 1, error_kind: 'server_error' } },
  { from: 100, to: 115, provider: 'beta', rule: { error_rate: 1, error_kind: 'server_error' } },
  { from: 100, to: 115, provider: 'gamma', rule: { error_rate: 1, error_kind: 'rate_limited' } },
  { from: 150, to: 210, provider: 'alpha', rule: { extra_latency_ms: 6000 } },
];
export function runSchedule(resilience, { seed = 7, until = 420 } = {}) {
  const clock = new Clock(), world = {}, setup = new Setup(clock, world, resilience, { seed }), results = [];
  for (const s of SCHEDULE) { clock.after(s.from, () => { world[s.provider] = s.rule; }); clock.after(s.to, () => { delete world[s.provider]; }); }
  const traffic = new Traffic(clock, { it: setup }, { seed, onResult: (_, req, o) => results.push({ req, o, t: clock.now }) });
  clock.runTo(240);
  traffic.stopped = true;
  clock.runTo(until);
  const inter = results.filter((r) => r.req.cls === 'interactive'), batch = results.filter((r) => r.req.cls === 'batch' && !r.o.queued);
  const lat = inter.filter((r) => r.o.ok).map((r) => r.t - r.req.t).sort((a, b) => a - b);
  return { sent: inter.length, answered: inter.filter((r) => r.o.ok).length / inter.length, p95: percentile(lat, 0.95), batch: batch.filter((r) => r.o.ok).length / batch.length, spend: setup.spent, hedged: inter.filter((r) => r.o.hedged).length, events: setup.events };
}
