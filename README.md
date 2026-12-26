# llm-gateway

[![CI](https://github.com/umer-78/umer-78-llm-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/umer-78/umer-78-llm-gateway/actions/workflows/ci.yml)

[![LLM Gateway: the live demo](.github/preview.jpg)](https://umer-78.github.io/umer-78-llm-gateway/)

**When an AI provider goes down, this gateway moves your requests to another one before your users notice.**
In a four-minute run with two scripted minutes of provider trouble it answered 92.2% of live requests, against
74.4% when calling one provider directly. It also finished all the work that could wait, and put every dollar
on the customer and feature that spent it.

**[Break a provider yourself](https://umer-78.github.io/umer-78-llm-gateway/)** on the live page. It runs this
gateway's rules in your browser against simulated providers, with every dial exposed, next to what a direct call
and client-side retries do with the same traffic.

It is one OpenAI-compatible address in front of several AI providers, and it does five things:

- **Circuit breaker:** when a provider fails or slows down, stop sending it work. Later, send a trickle of test
  requests ("half open") until it proves healthy, then let the rest back in.
- **Rolling health window:** each provider's last 30 seconds of answers, errors and speed, kept in Redis. The
  breaker decides on these.
- **Hedging:** if a live request waits too long, ask a second provider as well and use whichever answers first.
- **Queue:** work that can wait (a "deferrable" request) is kept through an outage and finished afterwards.
- **Chaos switch:** break a provider on purpose and watch all of this on a Grafana board.

## Result

One recorded run: the same 1,440 requests (5/s interactive, 1/s batch, two tenants, three features) sent
through three setups while providers fail on a schedule: `alpha` returns 503s from 60 to 120 s, every
provider is down from 100 to 115 s, and `alpha` answers 6 s slower from 150 to 210 s.

| Setup | Interactive answered | Typical wait (p50) | Slowest 5% start at (p95) | Batch completed | Spend |
|---|---:|---:|---:|---:|---:|
| Call one provider directly | **74.4%** | 1.11 s | 7.25 s | 93.3% | $1.70 |
| Client-side retries (3, same provider) | **76.1%** | 1.13 s | 7.24 s | 94.6% | $1.74 |
| **This gateway** | **92.2%** | 0.96 s | 2.01 s | 100.0% | $1.82 |

![Interactive success rate per 5 s for each setup, outages shaded, with the gateway's breaker state for alpha](docs/timeline.svg)

When alpha started failing at 60 s its breaker opened **1.8 s** later; when it recovered at 120 s the half-open probes closed it again **6.2 s** later, with no one touching it. When alpha turned slow at 150 s the breaker opened on latency after **5.0 s**, and traffic moved to beta.

**How much it varies.** Hedges and timeouts race the real clock, so no two runs are identical. Over five runs of the same
traffic: 91.8 to 92.7% answered, the breaker opened 1.8 s into the outage every time and 4.3 to 5.1 s into the slow
phase, alpha was back 4.8 to 11.5 s after it recovered, 28 to 34 requests were hedged, and the gateway spent $1.79 to
$1.85. On a busy machine the latency rule can trip early, because the machine itself adds the delay.

Reproduce it with `python -m bench.chaos --scale 0.25` (about four minutes, needs Redis; add `--fake-redis` to go
without). Leave out `--scale` for a quicker, rougher run. The providers are simulated: the numbers measure the
gateway's recovery logic, not any model's quality or any vendor's real uptime. Raw output is in
[`docs/bench-v2.txt`](docs/bench-v2.txt) and [`docs/bench-v2.json`](docs/bench-v2.json).

**What it costs.** The gateway spent $1.82 against $1.70 for the direct call (+7%): failover sends some traffic to a pricier provider, and 34 hedged requests paid for a second call that lost (3% of spend). By tenant: acme $1.29, globex $0.53; by feature: chat $0.92, search $0.88, summarize $0.02.

## Architecture

```mermaid
flowchart LR
  C[client<br/>OpenAI SDK] -- "POST /v1/chat/completions<br/>X-Tenant · X-Feature · X-Request-Id<br/>X-Request-Class · Idempotency-Key" --> G
  subgraph G[gateway]
    R[router<br/>preference list per class] --> B{breaker<br/>per provider}
    B -- closed / probe --> P[providers<br/>+ chaos wrapper]
    P -- outcome, latency --> H[(health window)]
    H --> B
    R -- every provider down,<br/>deferrable --> Q[(job queue)]
    Q -- backoff + jitter --> R
  end
  H & B & Q -.-> RD[(Redis)]
  P --> A[alpha] & BE[beta] & GA[gamma]
  G -- /metrics --> PR[Prometheus] --> GR[Grafana]
```

- **Request classes** decide the failover order and behaviour. `interactive` tries alpha, beta,
  gamma and races a second provider after 2.5 s; `classify` prefers the cheap model; `batch`
  is deferrable and waits out an outage in the queue instead of failing.
- **Health** is a sorted set per provider in Redis: every call's outcome and latency inside the
  last 30 s, with error kinds kept apart (rate limit, timeout, server error, auth, content filter).
- **Breakers** open on five failures in a row, on an error rate of 50% or more over at least ten
  calls, or on a p95 above the provider's own latency budget. After 15 s they go half open, send
  10% of traffic as probes, and close after three probes succeed. Both health and breaker state
  live in Redis, so replicas agree and a restart forgets nothing.
- **Cost attribution**: every request must name its tenant, feature and request id, and every
  attempt's spend, including hedge legs that lost, is counted against them
  (`llm_gateway_cost_usd_total{tenant,feature,provider}`).
- **Per-tenant rate limiting** (off by default): each tenant gets a token bucket in Redis that
  refills at `rate_per_s` up to `burst`. A request with no token free is refused with a 429 and a
  `Retry-After`. The bucket is read-modify-written inside a WATCH transaction, so replicas sharing
  a limit cannot overspend. Set `per_feature: true` to meter each tenant+feature pair on its own.
  Configure it under `rate_limit:` in `config.yaml`.

## Design decisions

1. **Breakers and health in Redis, not in process memory.** It costs a few Redis round trips per
   call, and in exchange every replica sees the same provider state and a deploy does not reset a
   breaker that is open for a reason.
2. **Hedging only for the latency-sensitive class, and billed honestly.** A hedge fires a second
   provider after 2.5 s and cancels the loser. The cancelled leg is counted as if it had been
   billed in full, because a provider may bill a request the client stopped waiting for; the
   cost line above is that worst case.
3. **One OpenAI-compatible adapter instead of LiteLLM.** OpenAI, Groq, Ollama and vLLM all accept
   the same `/chat/completions` request, so a 40-line httpx adapter covers the three providers this
   needs. What it gives up is LiteLLM's handling of each vendor's quirks, which a larger provider
   list would want.

## What did not work

The first version ran the same benchmark and got 90.1% interactive availability, a p95 of 3.95 s and $2.36 of spend, 24% of it on hedge legs that lost. Three problems, all visible in
[`docs/bench-v1.txt`](docs/bench-v1.txt):

1. **A hard outage took 15 s to notice.** The only trip rule was "50% errors in the last 30 s",
   and the window still held about 150 healthy calls from before the outage, so it took 150
   failures to reach 50%. A run of five failures now opens the breaker on its own: the same outage now opens it in 1.8 s instead of 15.1 s.
2. **Hedging hid a slow provider from its breaker.** When alpha went 6 s slow, every call to it
   was hedged at 2.5 s and cancelled when beta answered, and a cancelled call recorded nothing.
   Alpha looked healthy for the whole minute, its breaker never opened, 300 requests paid for two
   calls, and cancelled legs were 24% of all spend. A cancelled leg now records the time it ran
   as a lower bound on its latency, and a cancelled probe counts as a failed one: the slow phase now opens alpha's breaker after 5.0 s, hedged requests fell from 300 to 34, and spend on lost hedges from 24% to 3%.
3. **One latency budget tripped a healthy model.** The small self-hosted model answers in about
   1.4 s with a p95 near 2.5 s. With a 3 s budget for everyone, and "p95" over a 30-second window
   at one request a second being the second-largest of about 30 samples, it crossed the budget by
   chance and was taken out of rotation at 59 s with nothing wrong. Budgets are now per provider.

4. **Concurrent requests raced the same transition.** Two failures landing together both saw
   five in a row and both opened the breaker, so the event (and its metric) fired twice.
   Transitions are now compare-and-set inside a Redis transaction: exactly one request makes each
   move, which also keeps several gateway replicas from fighting over it.

**Not done:** streaming responses (the endpoint refuses `stream: true`), and a run against real
providers, which needs API keys. The first benchmark also ran at 20x time compression, where the
harness itself used enough CPU to add latency; it now runs at 4x, and v1 was re-measured at 4x
for the comparison above.

## The live page

[`docs/gateway-sim.js`](docs/gateway-sim.js) is a port of `breaker.py`, `health.py` and `router.py` to a virtual clock,
so a visitor can break a provider and watch the real rules react. Two tests keep it honest
([`tests/test_browser_sim.py`](tests/test_browser_sim.py)): 25 random call histories go through both the Python breaker
and the port, which must open, probe and close at the same moments; and the port replays the benchmark's outages and must
land on the recorded results. Averaged over five seeds it stays within 2.5 points of every availability in the table above.

| The control room | On a phone |
|---|---|
| ![Three provider cards, a live chart of answered requests and the gateway's decisions](docs/screens/control-room.jpg) | <img src="docs/screens/phone.jpg" width="260" alt="The gateway demo on a phone with alpha broken"> |

The page is plain HTML and ES modules with no build step. Animation is [Motion](https://motion.dev) and the scene is
[three.js](https://threejs.org), both served from [`docs/vendor`](docs/vendor).

## Run it

```bash
docker compose --profile demo up -d          # gateway, Redis, Prometheus, Grafana + demo traffic
open http://localhost:3000                   # the "LLM gateway" dashboard
./scripts/demo.sh                            # break alpha, watch the trip, reroute and recovery
```

Call it like OpenAI, with three extra headers:

```bash
curl localhost:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -H 'X-Tenant: acme' -H 'X-Feature: chat' -H 'X-Request-Id: 42' \
  -d '{"messages": [{"role": "user", "content": "Where is my order?"}]}'
```

The response has the usual OpenAI shape plus a `gateway` block (provider, attempts, cost) and
`X-Gateway-Provider` / `X-Gateway-Cost-USD` headers. Other endpoints:

| Endpoint | |
|---|---|
| `GET /v1/jobs/{id}` | status and result of a deferred request (a 202 carries the id) |
| `GET /metrics` | Prometheus metrics |
| `GET /admin/providers` | breaker state, health window and chaos rule per provider |
| `GET /admin/events` | breaker transitions |
| `POST /admin/chaos/{provider}` | `{"error_rate": 1, "error_kind": "rate_limited", "extra_latency_ms": 0, "duration_s": 60}` |
| `DELETE /admin/chaos/{provider}` | clear it |

Admin endpoints need `Authorization: Bearer $GATEWAY_ADMIN_TOKEN` and are off when it is unset.
`Idempotency-Key` makes a retried call replay the first answer instead of paying twice. To use
real models, switch providers to `kind: openai_compat` in [`config.yaml`](config.yaml).

## Run it in production

The compose above is for the demo and benchmark. For a real deployment use the hardened
stack and the runbook:

```bash
cp deploy/.env.prod.example deploy/.env.prod     # then fill in the admin token, Grafana password and provider keys
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d --build
```

[`docs/PRODUCTION.md`](docs/PRODUCTION.md) is the full runbook — deploy, configure providers and
secrets, scale behind a reverse proxy, the Prometheus alert rules in [`deploy/alerts.yml`](deploy/alerts.yml),
and how to recover and upgrade. The gateway is MIT-licensed and free to self-host; a done-for-you
setup and support option is on the [pricing page](https://umer-78.github.io/umer-78-llm-gateway/pricing.html).

## Tests

```bash
pip install -e '.[dev]'
pytest -q --cov=gateway                       # 60 tests: breaker, health, router, queue, API, providers, the page's port
mypy gateway
python -m bench.chaos --check --fake-redis    # fails unless failover beats a direct call
npm install --no-save puppeteer-core@24 axe-core@4 && node tests/page.mjs   # the live page in a real browser
```

CI runs all of them on every push.

## Licence

MIT
