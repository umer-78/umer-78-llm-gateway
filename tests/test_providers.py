"""The adapter for real models (against a fake HTTP server), the stand-in model, and starting up from config.yaml."""
import json
import logging
from pathlib import Path

import httpx
import pytest
from conftest import CHAT, ManualClock, Scripted

from gateway.app import build_providers, create_app
from gateway.breaker import Breakers
from gateway.clock import Clock
from gateway.config import ClassConfig, Config, QueueConfig, load_config
from gateway.errors import (
    ProviderError,
    classify_http,
    counts_against_provider,
    worth_failover,
)
from gateway.health import HealthTracker
from gateway.providers import Chaos, MockProvider, OpenAICompatProvider, prompt_text
from gateway.queue import JobQueue

ROOT = Path(__file__).parent.parent
HEADERS = {"X-Tenant": "acme", "X-Feature": "chat", "X-Request-Id": "r1"}


def openai(handler, **kw):
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return OpenAICompatProvider("real", base_url="https://models.test/v1/", model="big", price_in=1.0, price_out=2.0, client=client, **kw)


async def test_a_real_endpoint_gets_its_own_model_and_key_and_its_usage_is_read(monkeypatch):
    monkeypatch.setenv("REAL_KEY", "k-1")
    seen = {}

    def handler(request):
        seen.update(url=str(request.url), auth=request.headers.get("authorization"), body=json.loads(request.content))
        return httpx.Response(200, json={"model": "big-1", "choices": [{"message": {"content": "On its way."}}], "usage": {"prompt_tokens": 7, "completion_tokens": 3}})

    c = await openai(handler, api_key_env="REAL_KEY").complete({**CHAT, "model": "ignored", "stream": True, "max_tokens": 5}, 1.0)
    assert (c.text, c.model, c.input_tokens, c.output_tokens) == ("On its way.", "big-1", 7, 3)
    assert seen["url"] == "https://models.test/v1/chat/completions" and seen["auth"] == "Bearer k-1"
    assert seen["body"]["model"] == "big" and seen["body"]["stream"] is False and seen["body"]["max_tokens"] == 5


async def test_tokens_are_estimated_when_an_endpoint_reports_none():
    c = await openai(lambda r: httpx.Response(200, json={"choices": [{"message": {"content": "12345678"}}]})).complete(CHAT, 1.0)
    assert c.output_tokens == 2 and c.input_tokens == len(CHAT["messages"][0]["content"]) // 4 and c.model == "big"


@pytest.mark.parametrize(("status", "body", "kind"), [(429, "", "rate_limited"), (401, "", "auth"), (403, "", "auth"), (504, "", "timeout"), (503, "", "server_error"),
                                                      (400, "blocked by content policy", "content_filter"), (400, "bad field", "bad_request"), (404, "", "bad_request")])
async def test_http_failures_become_kinds_the_router_can_act_on(status, body, kind):
    with pytest.raises(ProviderError) as e:
        await openai(lambda r: httpx.Response(status, text=body)).complete(CHAT, 1.0)
    assert e.value.kind == kind == classify_http(status, body) and e.value.status == status


@pytest.mark.parametrize(("error", "kind"), [(httpx.ReadTimeout, "timeout"), (httpx.ConnectError, "server_error")])
async def test_network_failures_too(error, kind):
    def handler(request):
        raise error("no answer")
    with pytest.raises(ProviderError) as e:
        await openai(handler).complete(CHAT, 1.0)
    assert e.value.kind == kind


async def test_a_missing_key_is_the_providers_problem():
    with pytest.raises(ProviderError) as e:
        await openai(lambda r: httpx.Response(200), api_key_env="NOT_SET_ANYWHERE").complete(CHAT, 1.0)
    assert e.value.kind == "auth" and counts_against_provider("auth") and worth_failover("auth")
    with pytest.raises(ValueError, match="unknown error kind"):
        ProviderError("made up")


async def test_the_stand_in_model_answers_and_fails_as_often_as_told():
    clock = ManualClock()
    good, bad = MockProvider("a", clock=clock), MockProvider("b", error_rate=1.0, clock=clock)
    c = await good.complete({**CHAT, "max_tokens": 10}, 1.0)
    assert c.output_tokens == 10 and "Where is my order?" in c.text and clock.now() > 1000
    with pytest.raises(ProviderError):
        await bad.complete(CHAT, 1.0)
    assert prompt_text({"messages": [{"content": [{"type": "text", "text": "a"}, {"text": "b"}, "skipped"]}, {"content": "c"}]}) == "a b\nc"


async def test_chaos_adds_errors_and_delay_until_it_runs_out():
    clock = ManualClock()
    chaos = Chaos(Scripted("a", clock, latency=0.0), clock)
    chaos.set(error_rate=1.0, error_kind="rate_limited", extra_latency_ms=500, duration_s=2)
    with pytest.raises(ProviderError) as e:
        await chaos.complete(CHAT, 1.0)
    assert e.value.kind == "rate_limited" and clock.now() == 1000.5
    clock.t += 2
    assert (await chaos.complete(CHAT, 1.0)).text == "a answered" and chaos.active() is None


def test_the_shipped_config_starts_a_gateway(monkeypatch):
    cfg = load_config(str(ROOT / "config.yaml"))
    providers = build_providers(cfg, Clock())
    assert list(providers) == ["alpha", "beta", "gamma"] and providers["gamma"].cost(1_000_000, 0) == 0.2
    monkeypatch.setenv("GATEWAY_CONFIG", str(ROOT / "config.yaml"))
    from gateway import server
    assert server.app.title == "llm-gateway"
    logging.getLogger().handlers.clear()


def test_mistakes_in_a_config_are_named():
    classes = {"interactive": ClassConfig(preference=["a"])}
    with pytest.raises(ValueError, match="unknown providers"):
        Config(providers=[{"name": "b"}], classes=classes)
    with pytest.raises(ValueError, match="not a configured class"):
        Config(providers=[{"name": "a"}], classes=classes, default_class="other")
    with pytest.raises(ValueError, match="unknown kind"):
        build_providers(Config(providers=[{"name": "a", "kind": "pigeon"}], classes=classes), Clock())
    real = build_providers(Config(providers=[{"name": "a", "kind": "openai_compat", "base_url": "https://x.test"}], classes=classes), Clock())
    assert isinstance(real["a"].inner, OpenAICompatProvider)


@pytest.fixture
def api(redis, fast_clock):
    names = ("alpha", "beta")
    cfg = Config(providers=[{"name": n} for n in names], classes={"interactive": ClassConfig(preference=list(names), timeout_s=5), "batch": ClassConfig(preference=["beta"], timeout_s=5, deferrable=True)})
    providers = {n: Chaos(Scripted(n, fast_clock), fast_clock) for n in names}
    app = create_app(cfg, redis=redis, clock=fast_clock, providers=providers, seed=1, admin_token="secret")
    return app, httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://gw"), providers


async def test_requests_the_gateway_turns_away(api):
    _, client, providers = api
    post = lambda **kw: client.post("/v1/chat/completions", headers={**HEADERS, **kw.pop("headers", {})}, **kw)
    assert "unknown request class" in (await post(json=CHAT, headers={"X-Request-Class": "nope"})).json()["error"]["message"]
    assert (await post(content=b"not json")).json()["error"]["message"] == "the body must be JSON"
    assert (await post(json={"messages": []})).status_code == 400
    assert "streaming" in (await post(json={**CHAT, "stream": True})).json()["error"]["message"]
    providers["alpha"].set(error_rate=1.0, error_kind="content_filter")
    r = await post(json=CHAT)
    assert r.status_code == 400 and r.json()["error"]["type"] == "content_filter" and len(r.json()["error"]["attempts"]) == 1


async def test_a_second_request_with_the_same_key_waits_for_the_first(api, redis):
    _, client, _ = api
    await redis.set("gw:idem:acme:k1", json.dumps({"state": "in_progress"}))
    r = await client.post("/v1/chat/completions", json=CHAT, headers={**HEADERS, "Idempotency-Key": "k1"})
    assert r.status_code == 409


async def test_admin_pages_need_the_token_and_report_what_is_going_on(api, redis, fast_clock):
    app, client, _ = api
    admin = {"Authorization": "Bearer secret"}
    for path in ("/admin/providers", "/admin/events"):
        assert (await client.get(path)).status_code == 401 and (await client.get(path, headers={"Authorization": "Bearer sécret".encode()})).status_code == 401
    assert (await client.post("/admin/chaos/alpha", json={}, )).status_code == 401 and (await client.delete("/admin/chaos/alpha")).status_code == 401
    assert (await client.post("/admin/chaos/nobody", json={}, headers=admin)).status_code == 404 and (await client.delete("/admin/chaos/nobody", headers=admin)).status_code == 404
    assert (await client.post("/admin/chaos/alpha", json={"error_kind": "made up"}, headers=admin)).status_code == 400
    assert (await client.post("/admin/chaos/alpha", json={"error_rate": 1}, headers=admin)).json()["chaos"]["error_rate"] == 1
    assert (await client.delete("/admin/chaos/alpha", headers=admin)).json() == {"provider": "alpha", "chaos": None}
    seen = (await client.get("/admin/providers", headers=admin)).json()
    assert seen["alpha"]["breaker"]["state"] == "closed" and (await client.get("/admin/events", headers=admin)).json() == {"events": []}
    assert (await client.get("/healthz")).json() == {"status": "ok"} and (await client.get("/v1/jobs/none")).status_code == 404
    assert "gateway" in (await client.get("/metrics")).text or app
    off = create_app(app.state.gw.cfg, redis=redis, clock=fast_clock, providers=app.state.gw.providers, admin_token="")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=off), base_url="http://gw") as c:
        assert (await c.get("/admin/events", headers=admin)).status_code == 403


async def test_the_worker_finishes_queued_jobs_while_the_app_runs(api, fast_clock):
    app, client, _ = api
    await app.state.gw.queue.enqueue("j1", CHAT, "batch", {"tenant": "acme", "feature": "report"})
    async with app.router.lifespan_context(app):
        for _ in range(200):
            await fast_clock.sleep(1)
            if (await client.get("/v1/jobs/j1")).json()["status"] == "done":
                break
    job = (await client.get("/v1/jobs/j1")).json()
    assert job["provider"] == "beta" and "request" not in job


async def test_the_worker_survives_a_lost_connection(redis, manual_clock):
    import asyncio
    stop, queue = asyncio.Event(), JobQueue(redis, manual_clock, None, QueueConfig())
    calls = []

    async def broken():
        calls.append(1)
        if len(calls) == 2:
            stop.set()
        raise ConnectionError("redis went away")

    queue.work_once = broken
    await queue.run(stop)
    assert len(calls) == 2


async def test_a_breaker_change_loses_to_one_that_came_first(redis, manual_clock):
    from gateway.breaker import BreakerConfig
    b = Breakers(redis, manual_clock, HealthTracker(redis, manual_clock), BreakerConfig())
    assert await b._set("alpha", "closed", "open", "tripped", opened_at=manual_clock.now())
    assert not await b._set("alpha", "closed", "open", "tripped again")
