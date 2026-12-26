"""The demo page runs a JavaScript port of the breaker (docs/gateway-sim.js). These tests feed the same
call histories to the Python breaker and to the port, and replay the benchmark's outages in the port."""
import json
import pathlib
import random
import shutil
import subprocess

import pytest

from gateway.breaker import BreakerConfig, Breakers
from gateway.health import HealthTracker

SIM = pathlib.Path(__file__).resolve().parents[1] / "docs" / "gateway-sim.js"
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="needs Node.js")


def node(script: str, payload=None):
    code = f"import * as sim from {json.dumps(SIM.as_uri())};\nimport fs from 'node:fs';\nconst input = JSON.parse(fs.readFileSync(0, 'utf8'));\n{script}"
    r = subprocess.run([NODE, "--input-type=module", "-e", code], input=json.dumps(payload), capture_output=True, text=True, timeout=60, check=False)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


REPLAY = """
const out = input.map(({ cfg, steps }) => {
  const clock = { now: 0 }, events = [];
  const health = new sim.Health(clock, 30);
  const b = new sim.Breakers(clock, health, cfg, {}, (p, from, to, reason) => events.push([clock.now, from, to, reason.split(' ')[0]]));
  const admitted = [];
  for (const s of steps) {
    clock.now = s.t;
    const [ok, probe] = b.allow('alpha', () => s.draw);
    admitted.push([ok, probe]);
    if (!ok) continue;
    health.record('alpha', s.ok, s.latency, s.ok ? null : 'server_error');
    b.after('alpha', s.ok, probe);
  }
  return { events, admitted, state: b.state('alpha').state };
});
console.log(JSON.stringify(out));
"""


def history(rng: random.Random) -> dict:
    """A few minutes of calls whose failure rate and speed drift through good and bad spells."""
    cfg = {"error_rate": rng.choice([0.3, 0.5, 0.7]), "consecutive_failures": rng.choice([3, 5, 20]), "p95_budget_s": rng.choice([1.5, 3.0]),
           "min_requests": rng.choice([5, 10]), "cooldown_s": rng.choice([5, 15]), "probe_fraction": rng.choice([0.1, 0.5]),
           "probes_to_close": rng.choice([1, 3])}
    steps, t, fail, slow = [], 1.0, 0.02, 1.0
    for _ in range(400):
        if rng.random() < 0.02:
            fail, slow = rng.choice([(0.0, 1.0), (0.3, 1.0), (0.6, 1.0), (1.0, 1.0), (0.0, 6.0)])
        t = round(t + rng.uniform(0.05, 0.9), 3)
        steps.append({"t": t, "draw": rng.random(), "ok": rng.random() >= fail, "latency": round(slow * rng.uniform(0.2, 1.4), 4)})
    return {"cfg": cfg, "steps": steps}


async def test_the_port_opens_tests_and_closes_exactly_when_the_python_breaker_does(redis, manual_clock):
    rng = random.Random(20)
    cases = [history(rng) for _ in range(25)]
    ported = node(REPLAY, cases)
    changes = 0
    for i, (case, js) in enumerate(zip(cases, ported, strict=True)):
        events, admitted = [], []
        health = HealthTracker(redis, manual_clock, window_s=30, prefix=f"case{i}")
        b = Breakers(redis, manual_clock, health, BreakerConfig(**case["cfg"]), prefix=f"case{i}",
                     on_change=lambda p, old, new, why, events=events: events.append([manual_clock.t, old, new, why.split(" ")[0]]))
        for s in case["steps"]:
            manual_clock.t = s["t"]
            draw = type("Fixed", (), {"random": lambda self, v=s["draw"]: v})()
            ok, probe = await b.allow("alpha", draw)
            admitted.append([ok, probe])
            if not ok:
                continue
            await health.record("alpha", s["ok"], s["latency"], None if s["ok"] else "server_error")
            await b.after_call("alpha", s["ok"], probe)
        assert js["events"] == events
        assert js["admitted"] == admitted
        assert js["state"] == (await b.state("alpha"))["state"]
        changes += len(events)
    assert changes > 100, "the histories should exercise the breaker, not leave it closed"


def test_the_port_lands_on_the_recorded_benchmark():
    recorded = {r["strategy"]: r for r in json.loads((SIM.parent / "data.json").read_text())}
    got = node("""
      const mean = (xs) => xs.reduce((a, b) => a + b) / xs.length, out = {};
      for (const [name, res] of [['direct', sim.DIRECT], ['client retries', sim.RETRIES], ['gateway', sim.GATEWAY]]) {
        const runs = [1, 2, 3, 4, 5].map((seed) => sim.runSchedule(res, { seed }));
        out[name] = { answered: mean(runs.map((r) => r.answered)), p95: mean(runs.map((r) => r.p95)), batch: mean(runs.map((r) => r.batch)), spend: mean(runs.map((r) => r.spend)) };
      }
      console.log(JSON.stringify(out));
    """)
    for name, want in recorded.items():
        assert got[name]["answered"] == pytest.approx(want["interactive"]["availability"], abs=0.025), name
        assert got[name]["p95"] == pytest.approx(want["interactive"]["p95_s"], abs=0.6), name
        assert got[name]["batch"] == pytest.approx(want["batch"]["completion"], abs=0.02), name
        assert got[name]["spend"] == pytest.approx(want["cost_usd"]["total"], rel=0.08), name


def test_batch_work_waits_out_an_outage_and_nothing_is_lost():
    r = node("""
      const clock = new sim.Clock(), world = {}, setup = new sim.Setup(clock, world, sim.GATEWAY, { seed: 3 });
      let sent = 0, done = 0, queued = 0;
      const traffic = new sim.Traffic(clock, { it: setup }, { rate: { interactive: 0, batch: 2 }, onResult: (_, req, o) => { if (o.queued) queued++; else if (o.ok) done++; } });
      for (const p of ['alpha', 'beta', 'gamma']) world[p] = { error_rate: 1 };
      clock.runTo(20);
      const waiting = setup.jobs.length;
      for (const p of ['alpha', 'beta', 'gamma']) delete world[p];
      clock.runTo(60); traffic.stopped = true; clock.runTo(400);
      console.log(JSON.stringify({ waiting, queued, done, sent: traffic.id, left: setup.jobs.length }));
    """)
    assert r["waiting"] > 10 and r["left"] == 0
    assert r["done"] == r["sent"]
