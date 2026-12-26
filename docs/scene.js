// The hero's scene: the gateway at work. Every bead is a request the simulator in app.js is really
// handling: it leaves the app, passes the gateway, waits at a provider for as long as that call takes,
// and comes back green or drops red. A lane is lit while its breaker is closed. Click a provider to break it.
export default function gateway(s) {
  const { THREE, live, night, lite, at, mesh, plain, label, pick, tilt, tick, colored, fill, ease, root, BAD, GOOD } = s;
  tilt(0.6);
  const gold = new THREE.Color(night ? '#e0b866' : '#a87a2c'), amber = new THREE.Color(night ? '#ffb020' : '#c2700a'), dark = new THREE.Color(night ? '#5a4d38' : '#efe6d6'), off = new THREE.Color(night ? '#4a4436' : '#cbbfa8');
  const add = (o) => { root.add(o); return o; };
  const metal = (c, o = {}) => ({ metalness: 0.62, roughness: 0.32, emissiveIntensity: 0, ...o, color: c });
  const lit = (c, k = 1) => ({ metalness: 0.1, roughness: 0.4, emissive: c, emissiveIntensity: k, color: c });
  const glow = night ? 1.1 : 0.55;

  // the app that sends the requests: a stack of three lacquered slabs
  const app = [0, 1, 2].map((i) => plain(add(at(mesh(new THREE.RoundedBoxGeometry(1.15, 0.26, 1.5, 3, 0.06), gold, metal(i === 1 ? gold : dark)), -4.7, 0.16 + i * 0.34, 0))));
  label('your app', app[2], { dy: -26 });

  // the gateway: a gold arch the traffic passes through, with a ring that turns faster under load
  const arch = plain(add(at(mesh(new THREE.TorusGeometry(1.02, 0.13, 20, 72), gold, metal(gold, { roughness: 0.2 })), -1.3, 0.92, 0)));
  arch.rotation.y = Math.PI / 2;
  const inner = plain(add(at(mesh(new THREE.TorusGeometry(0.74, 0.035, 10, 60, Math.PI * 1.55), gold, lit(gold, glow)), -1.3, 0.92, 0)));
  inner.rotation.y = Math.PI / 2;
  plain(add(at(mesh(new THREE.CylinderGeometry(0.62, 0.78, 0.16, 40), dark, metal(dark)), -1.3, -0.05, 0)));
  label('gateway', [-1.3, 2.35, 0], { cls: 'big' });

  // three providers: towers with a status ring, and a lane from the gateway to each
  const P = { alpha: [3.0, -2.5], beta: [4.7, 0], gamma: [3.0, 2.5] }, towers = {};
  for (const [name, [x, z]] of Object.entries(P)) {
    const g = add(at(new THREE.Group(), x, 0, z));
    const body = plain(at(mesh(new THREE.CylinderGeometry(0.44, 0.5, 1.3, lite ? 24 : 48), dark, metal(dark)), 0, 0.62, 0));
    const ring = plain(at(mesh(new THREE.TorusGeometry(0.47, 0.055, 12, 48), gold, lit(gold, glow)), 0, 1.02, 0));
    const cap = plain(at(mesh(new THREE.CylinderGeometry(0.4, 0.4, 0.07, 40), gold, lit(gold, glow * 0.8)), 0, 1.31, 0));
    ring.rotation.x = Math.PI / 2;
    g.add(body, ring, cap);
    const curve = new THREE.CatmullRomCurve3([[-1.3, 0.92, 0], [0.2, 0.72, z * 0.25], [1.8, 0.62, z * 0.85], [x - 0.42, 0.62, z]].map((p) => new THREE.Vector3(...p)));
    const lane = plain(add(mesh(new THREE.TubeGeometry(curve, 40, 0.018, 6), gold, { ...lit(gold, glow * 0.7), transparent: true, opacity: 0.6 })));
    pick(g, () => live.gateway?.toggle(name));
    towers[name] = { g, body, ring, cap, curve, lane, tag: label(name, [x, 1.95, z]), k: 0, dip: 0 };
  }
  // batch work waiting out an outage piles up beside the gateway
  const pile = Array.from({ length: 14 }, (_, i) => { const m = plain(add(at(mesh(new THREE.CylinderGeometry(0.34, 0.34, 0.075, 28), amber, lit(amber, glow * 0.45)), -1.3, 0.05 + i * 0.1, 2.35))); m.visible = false; m.userData.loose = i > 5; return m; });
  const pileTag = label('', [-1.3, -0.35, 2.75], { cls: 'warn' });

  const N = 220, beads = add(colored(N, lite ? 0.26 : 0.3, 1)), pos = beads.geometry.attributes.position.array, col = beads.geometry.attributes.color.array, v = new THREE.Vector3(), c = new THREE.Color();
  beads.userData.loose = true;
  const tint = { closed: gold, open: BAD, half_open: amber };
  tick.push((t, dt) => {
    const sim = live.gateway;
    pos.fill(999);
    if (!sim) { fill(beads); return; }
    const now = sim.clock.now;
    inner.rotation.x += dt * (0.5 + sim.rate * 0.18);
    let n = 0;
    const bead = (p, colour, dim = 1) => { if (n >= N) return; p.toArray(pos, n * 3); c.copy(colour).multiplyScalar(dim).toArray(col, n * 3); n++; };
    for (const r of sim.arrivals) {              // from the app to the gateway
      const u = (now - r.t) / 0.6;
      if (u < 0 || u > 1) continue;
      bead(v.set(-4.1 + 2.8 * u, 0.55 + Math.sin(u * Math.PI) * 0.35 + 0.3 * u, (r.lane - 0.5) * 1.1 * (1 - u)), r.cls === 'batch' ? amber : gold);
    }
    for (const k of sim.calls) {                 // out to a provider, a wait, and back
      const w = towers[k.provider], age = now - k.t0 - 0.35, end = (k.ok === null ? k.due : k.t0 + k.latency) - k.t0 - 0.35;
      if (age < 0) continue;
      const go = 0.55, back = 0.55;
      if (age < go) { w.curve.getPoint(ease(age / go), v); bead(v, k.hedge ? amber : gold); }
      else if (age < end) { const a = age * 5 + k.n; bead(v.set(P[k.provider][0] + Math.cos(a) * 0.68, 0.75 + Math.sin(a * 0.7) * 0.12, P[k.provider][1] + Math.sin(a) * 0.68), k.hedge ? amber : gold); }
      else if (age < Math.max(end, go) + back) {
        const u = (age - Math.max(end, go)) / back;
        if (k.kind === 'cancelled') continue;
        if (k.ok) { w.curve.getPoint(1 - ease(u), v); bead(v, GOOD); }
        else { v.set(P[k.provider][0] - 0.6 - u * 0.5, 0.75 - u * u * 1.3, P[k.provider][1] + (k.n % 5 - 2) * 0.09 * u); bead(v, BAD, 1 - u * 0.5); w.dip = 1; }
      }
    }
    fill(beads);
    for (const [name, w] of Object.entries(towers)) {
      const st = sim.state(name), broken = sim.world[name];
      const want = st === 'open' ? BAD : tint[st];
      w.k += (1 - w.k) * 0.1;
      w.dip *= Math.exp(-dt * 6);
      for (const m of [w.ring, w.cap, w.lane]) { m.material.color.lerp(m === w.lane && st === 'open' ? off : want, 0.12); m.material.emissive.copy(m.material.color); }
      w.cap.material.color.lerp(broken ? BAD : want, 0.12);
      w.cap.material.emissive.copy(w.cap.material.color);
      w.lane.material.opacity += ((st === 'open' ? 0.16 : 0.62) - w.lane.material.opacity) * 0.1;
      w.g.position.y = -w.dip * 0.05;
      w.g.rotation.z = Math.sin(t * 40) * 0.02 * w.dip;
      w.tag.text = `${name}: ${st === 'open' ? 'skipped' : st === 'half_open' ? 'testing' : broken ? 'failing' : 'healthy'}`;
      w.tag.cls = st === 'open' ? 'bad' : st === 'half_open' ? 'warn' : broken ? 'bad' : '';
    }
    const q = sim.queued();
    pile.forEach((m, i) => { m.visible = i < q; });
    pileTag.on = q > 0;
    pileTag.text = `${q} batch job${q === 1 ? '' : 's'} waiting`;
  });
}
