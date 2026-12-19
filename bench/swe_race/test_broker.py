"""Offline tests. Only synthetic requests and disposable sockets are used."""
import concurrent.futures
import contextlib
import http.client
import io
import json
import runpy
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch, Mock

if __package__:
    from . import broker, runner, uds_bridge
else:
    import broker, runner, uds_bridge

SCORER = Path("/tmp/rw-challenger-v3/public/score.py")
TOOLS = [dict(type="function", name=name) for name in ("inspect", "edit", "verify")]

SECRET = "sk-SYNTHETIC-TEST-KEY"
PRIVATE = "PRIVATE-REASONING-CANARY"
ENCRYPTED = "ENC-THOUGHT-SIG-CANARY"
BODY = dict(model=broker.MODEL, input="hello", tools=[], tool_choice="none")
IMAGE = dict(type="input_image", image_url="data:image/png;base64,iVBORw0KGgo=")
# Antigravity /v1/responses omits cache_write_tokens when zero.
USAGE = dict(input_tokens=1234, input_tokens_details=dict(cached_tokens=234),
             output_tokens=70, output_tokens_details=dict(reasoning_tokens=30), total_tokens=1304)
BUCKETS = dict(uncached=1000, cached=234, cache_write=0, output=40, thinking=30, total_tokens=1304)
RESPONSE = dict(id="resp-1", model=broker.MODEL, service_tier=None, usage=USAGE,
                output=[dict(type="reasoning", text=PRIVATE, encrypted_content=ENCRYPTED)])


def sse(kind, body):
    data = json.dumps(dict(type=kind, response=body))
    return f"event: {kind}\r\ndata: {data}\r\n\r\n".encode()


CREATED = sse("response.created", dict(id="resp-1", model=broker.MODEL, service_tier=None))
DONE = sse("response.completed", RESPONSE) + b"data: [DONE]\n\n"
KEEPALIVE = b": keep-alive\n\n"
SSE_429_FLAT = b'event: error\ndata: {"code": 429, "status": "RESOURCE_EXHAUSTED", "message": "rate limit"}\n\n'
SSE_429_NESTED = (b'event: error\ndata: {"type": "error", "error": {"code": 429, '
                  b'"status": "RESOURCE_EXHAUSTED"}}\n\n')


class MockUpstream(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.gets.append((self.path, self.headers.get("Authorization")))
        self.send_response(200)
        self.send_header("X-CPA-VERSION", self.server.version)
        self.send_header("X-CPA-COMMIT", SECRET)
        self.send_header("X-CPA-SECRET", SECRET)
        self.end_headers()
        self.wfile.write(json.dumps(self.server.model).encode())

    def do_POST(self):
        request = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.posts.append((self.path, request, self.headers.get("Authorization")))
        action = self.server.actions.pop(0) if self.server.actions else "json"
        if action == "drop":
            return
        status = 429 if action == "busy" else 200
        self.send_response(status)
        if action != "no_req_id_header":
            self.send_header("X-Cpa-Trace-Id", f"trace-{len(self.server.posts)}")
            self.send_header("X-Request-Id", "fallback")
        self.send_header("X-SERVER-VERSION", "v1")
        self.send_header("X-Secret", SECRET)
        if action == "no_response_id":
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            no_id = dict(RESPONSE)
            no_id.pop("id", None)
            self.wfile.write(json.dumps(no_id).encode())
            return
        if action in ("sse", "sse_keepalive", "partial", "failed", "tools", "partial_tools",
                      "sse_429_pregen", "sse_429_pregen_nested", "sse_429_postgen"):
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            if action == "sse_429_pregen":
                self.wfile.write(KEEPALIVE)
                self.wfile.flush()
                self.wfile.write(SSE_429_FLAT)
            elif action == "sse_429_pregen_nested":
                self.wfile.write(KEEPALIVE)
                self.wfile.flush()
                self.wfile.write(SSE_429_NESTED)
            elif action == "sse_429_postgen":
                self.wfile.write(CREATED)
                self.wfile.flush()
                self.wfile.write(SSE_429_FLAT)
            elif action == "sse_keepalive":
                self.wfile.write(KEEPALIVE)
                self.wfile.flush()
                self.wfile.write(CREATED)
                self.wfile.flush()
                self.wfile.write(DONE)
            else:
                self.wfile.write(CREATED)
                if action in ("tools", "partial_tools"):
                    self.wfile.write(
                        b'data: {"type":"response.output_item.added","item":{"type":"function_call"}}\n\n')
                    if action == "tools":
                        self.wfile.write(sse("response.completed", dict(RESPONSE, output=[
                            {"type": "function_call"}, {"type": "custom_tool_call"}, {"type": "message"}])))
                elif action == "sse":
                    self.server.release.wait(5)
                    self.wfile.write(DONE)
                elif action == "failed":
                    self.wfile.write(sse("response.failed", RESPONSE))
        else:
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            if action == "busy":
                body = {"error": SECRET, "usage": USAGE}
            elif action == "echo":
                sent = json.loads(request)
                body = dict(RESPONSE, model=sent["model"], id=sent["input"])
            else:
                body = RESPONSE if action in ("json", "no_req_id_header") else action
            self.wfile.write(json.dumps(body).encode())


def serve(server):
    thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
    thread.start()
    return server


class BrokerTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.directory = Path(self.stack.enter_context(tempfile.TemporaryDirectory(dir="/tmp")))
        self.upstream = self.start_server(ThreadingHTTPServer(("127.0.0.1", 0), MockUpstream))
        self.upstream.actions = []
        self.upstream.posts = []
        self.upstream.gets = []
        self.upstream.model = dict(id=broker.MODEL, object="model", owned_by=broker.PROVIDER)
        self.upstream.version = "v1"
        self.stack.enter_context(patch.object(broker, "local_forwarder", return_value=None))
        self.upstream.release = threading.Event()
        self.route = broker.Route(broker.PROVIDER, f"http://127.0.0.1:{self.upstream.server_port}/v1",
                                  {"Authorization": "Bearer " + SECRET})
        self.log = self.directory / "requests.jsonl"

    def start_server(self, server):
        self.stack.enter_context(server)
        self.stack.callback(server.shutdown)
        return serve(server)

    def start(self, arm="rw-loop", **kwargs):
        path = self.directory / "broker.sock"
        self.broker = self.stack.enter_context(broker.Broker(path, arm, self.log, route=self.route, **kwargs))
        self.address = self.start_server(uds_bridge.Bridge(path, 0)).server_address
        self.stack.callback(self.upstream.release.set)
        self.wait = self.stack.enter_context(patch.object(self.broker.stopping, "wait", return_value=False))

    def send(self, body=BODY, *, method="POST", path="/v1/responses"):
        conn = http.client.HTTPConnection(*self.address, timeout=4)
        self.addCleanup(conn.close)
        conn.request(method, path, json.dumps(body), {"Authorization": "Bearer fake"})
        return conn.getresponse()

    def check(self, expected=200, *args, **kwargs):
        with self.send(*args, **kwargs) as response:
            self.assertEqual(response.status, expected)
            self.assertNotIn(SECRET, str(response.headers))
            data = response.read()
            self.assertNotIn(SECRET.encode(), data)
            return data

    def receipts(self):
        data = self.log.read_text()
        for forbidden in (SECRET, PRIVATE, ENCRYPTED, "Bearer", "hello"):
            self.assertNotIn(forbidden, data)
        return [json.loads(line) for line in data.splitlines()]

    def test_model_attestation(self):
        home = self.directory / ".codex"
        home.mkdir()
        (home / "config.toml").write_text(
            f'model_provider = "cliproxyapi"\n[model_providers.cliproxyapi]\nname = "Antigravity"\n'
            f'base_url = "{self.route.base_url}"\nwire_api = "responses"\n'
            f'experimental_bearer_token = "{SECRET}"\nsupports_websockets = false\n'
            'http_headers = { "X-Foo" = "DO-NOT-LOG" }\n')
        with patch.object(Path, "home", return_value=self.directory):
            route = broker.load_route()
            self.assertEqual(broker.load_route(provider="cliproxyapi").provider, "cliproxyapi")
        self.assertEqual(route.provider, "antigravity")
        version, receipt, effective, digest = broker.attest_route_evidence(route)
        self.assertEqual(version, "gemini-4-neon-high@owned_by=antigravity")
        self.assertEqual(self.upstream.gets, [("/v1/models/" + broker.MODEL, "Bearer " + SECRET)])
        self.assertEqual(receipt["owned_by"], "antigravity")
        self.assertNotIn("created", receipt)
        self.assertIn("Date", receipt["headers"])
        self.assertEqual(effective["proxy_build"], {"X-CPA-VERSION": "v1"})
        self.assertFalse(effective["upstream_proxy_config_exposed"])
        self.assertEqual(effective["comparison_scope"], "route_matched")
        self.assertTrue(effective["snapshot_unexposed_by_provider"])
        self.assertEqual(effective["model_providers"]["antigravity"]["header_names"],
                         ["Authorization", "X-Foo"])
        self.assertEqual(digest, "sha256:" + broker.canonical_digest(effective))
        self.assertEqual(digest, broker.attest_route_evidence(route)[3])
        self.upstream.version = "v2"
        self.assertNotEqual(digest, broker.attest_route_evidence(route)[3])
        for forbidden in (SECRET, "DO-NOT-LOG", "Bearer"):
            self.assertNotIn(forbidden, repr((route, receipt, effective)))
        for change in (dict(owned_by=""), dict(owned_by="openai"), dict(id="wrong")):
            self.upstream.model = dict(id=broker.MODEL, object="model", owned_by=broker.PROVIDER) | change
            with self.assertRaises(ValueError):
                broker.attest_model_revision(self.route)

    def test_openai_catalog_and_codex_stock(self):
        profile = broker.Profile(model="gpt-6.3-astra", provider="cliproxyapi", effort="medium",
                                 stock_client="codex", token_limit=1304)
        self.route = broker.Route(profile.provider, self.route.base_url, self.route.headers)
        self.upstream.model = dict(id=profile.model, owned_by="openai", created=1770000123)
        version, receipt, effective, _ = broker.attest_route_evidence(
            self.route, model=profile.model, provider=profile.provider)
        self.assertEqual(version, "gpt-6.3-astra@created=1770000123")
        self.assertEqual(receipt["created"], 1770000123)
        self.assertEqual(receipt["path"], "/v1/models/gpt-6.3-astra")
        self.assertEqual(effective["model_provider"], "cliproxyapi")
        del self.upstream.model["created"]
        self.start("stock", profile=profile)
        self.assertEqual(self.broker.version, "gpt-6.3-astra@owned_by=openai")
        self.upstream.model["owned_by"] = "antigravity"
        with self.assertRaises(ValueError):
            broker.attest_route_evidence(self.route, profile.model, profile.provider)
        tools = [dict(type="function", name=name) for name in (
            "shell", "exec_command", "write_stdin", "apply_patch", "read", "list", "grep",
            "view_image", "read_file", "list_dir", "grep_files", "update_plan")]
        tools.append(dict(type="custom", name="apply_patch"))
        tools.append(dict(type="local_shell"))
        body = dict(BODY, model=profile.model, reasoning=dict(effort="medium"), tools=tools,
                    input=[dict(type="custom_tool_call", name="apply_patch"),
                           dict(type="custom_tool_call_output", output="ok")])
        for bad in (dict(reasoning=None), dict(reasoning={"effort": "high"}),
                    dict(model=broker.MODEL), dict(tools=[dict(type="web_search")]),
                    dict(tools=[dict(type="mcp")]), dict(tool_choice=dict(type="function", name="task")),
                    dict(input=[dict(type="custom_tool_call", name="spawn_agent")])):
            self.check(403, body | bad)
        for name in ("web_search", "mcp", "mcp__files__get", "subagent", "spawn_agent", "bash"):
            self.check(403, dict(body, tools=[dict(type="function", name=name)]))
            self.check(403, dict(body, input=[dict(type="function_call", name=name)]))
        self.upstream.actions = [dict(RESPONSE, model=profile.model)]
        self.check(200, body)
        self.check(429, body)
        self.assertEqual(self.receipts()[-1]["error"], "token_limit")
        self.assertEqual(len(self.upstream.posts), 1)

    def test_strict_token_ceiling_stops_before_overrun(self):
        profile = broker.Profile(model="gpt-6.3-astra", provider="cliproxyapi", effort="medium",
                                 stock_client="codex", token_limit=10_000, strict_token_ceiling=True)
        self.route = broker.Route(profile.provider, self.route.base_url, self.route.headers)
        self.upstream.model = dict(id=profile.model, owned_by="openai", created=1797033600)
        self.start("stock", profile=profile)
        body = dict(BODY, model=profile.model, reasoning=dict(effort="medium"), tools=[])
        self.upstream.actions = [dict(RESPONSE, model=profile.model)]
        self.check(200, body)
        # Remaining is 8,696 < last_input(1234) + 16_384 safety headroom -> cleanly stops with token_limit.
        self.check(429, body)
        self.assertEqual(self.receipts()[-1]["error"], "token_limit")
        self.assertEqual(len(self.upstream.posts), 1)

    def check_image_ceiling(self, arm):
        profile = broker.Profile(stock_client="codex", token_limit=21_000, strict_token_ceiling=True)
        self.start(arm, profile=profile)
        body = dict(BODY, reasoning=dict(effort=profile.effort))
        self.check(200, body)  # Activate the ceiling for subsequent requests.
        url = "data:image/png;base64," + "A" * (2 * 1024 * 1024)
        image = dict(IMAGE, image_url=url)
        item = dict(type="function_call_output", output=[image])
        request = dict(body, input=[item])
        self.check(200, request)
        self.assertEqual(self.upstream.posts[-1][1], json.dumps(request).encode())
        self.assertEqual(self.receipts()[-1]["usage"], BUCKETS)
        # The remaining budget fits one image plus headroom, but not two.
        for parts in ([image, image], [dict(type="input_text", text=url)]):
            self.check(429, dict(body, input=[dict(item, output=parts)]))
            self.assertEqual(self.receipts()[-1]["error"], "token_limit")
        self.assertEqual(len(self.upstream.posts), 2)
        # User-message images are rejected symmetrically for both arms.
        self.check(403, dict(body, input=[dict(role="user", content=[image])]))
        self.assertEqual(self.receipts()[-1]["error"], "tools")

    def test_loop_image_ceiling(self):
        self.check_image_ceiling("rw-loop")

    def test_stock_image_ceiling(self):
        self.check_image_ceiling("stock")

    def test_duplicate_body_after_generation_is_rejected(self):
        profile = broker.Profile(model="gpt-6.3-astra", provider="cliproxyapi", effort="medium",
                                 stock_client="codex", token_limit=1_500_000,
                                 reject_duplicate_generated=True)
        self.route = broker.Route(profile.provider, self.route.base_url, self.route.headers)
        self.upstream.model = dict(id=profile.model, owned_by="openai", created=1797033600)
        self.start("rw-loop", profile=profile)
        body = dict(BODY, model=profile.model, reasoning=dict(effort="medium"), tools=TOOLS, tool_choice="auto")
        self.upstream.actions = [dict(RESPONSE, model=profile.model)]
        self.check(200, body)
        # Re-sending identical body_sha256 after generated=True must be rejected without forwarding.
        self.check(409, body)
        self.assertEqual(self.receipts()[-1]["error"], "duplicate_request")
        self.assertEqual(len(self.upstream.posts), 1)

    def test_codex_additional_tools_namespaces(self):
        profile = broker.Profile(model="gpt-6.3-astra", provider="cliproxyapi", effort="medium",
                                 stock_client="codex", token_limit=1_500_000)
        self.route = broker.Route(profile.provider, self.route.base_url, self.route.headers)
        self.upstream.model = dict(id=profile.model, owned_by="openai", created=1797033600)
        self.start("stock", profile=profile)
        good_ns = [
            dict(type="namespace", name="functions", tools=[
                dict(type="custom", name="exec"),
                dict(type="function", name="wait"),
                dict(type="function", name="request_user_input_async"),
                dict(type="function", name="send_message_to_user_async"),
            ]),
            dict(type="namespace", name="clock", tools=[dict(type="function", name="sleep")]),
        ]
        body = dict(BODY, model=profile.model, reasoning=dict(effort="medium"), tools=[],
                    input=[dict(type="additional_tools", role="developer", tools=good_ns),
                           dict(type="custom_tool_call", name="functions.exec"),
                           dict(type="message", role="user", content="hi")])
        bad_ns = [dict(type="namespace", name="functions", tools=[dict(type="web_search")])]
        self.check(403, dict(body, input=[dict(type="additional_tools", role="developer", tools=bad_ns)]))
        bad_ns2 = [dict(type="namespace", name="mcp", tools=[dict(type="function", name="exec")])]
        self.check(403, dict(body, input=[dict(type="additional_tools", role="developer", tools=bad_ns2)]))
        self.upstream.actions = [dict(RESPONSE, model=profile.model)]
        self.check(200, body)
        self.assertIn("functions.exec", self.receipts()[-1]["tool_names"])
        self.assertIn("clock.sleep", self.receipts()[-1]["tool_names"])

    def test_custom_loop_caps_and_prices(self):
        rates = dict(uncached=2000, cached=500, cache_write=3000, output=9000, thinking=8000)
        profile = broker.Profile(model="gpt-6.3-astra", provider="cliproxyapi", effort="medium",
                                 stock_client="codex", max_calls=24, max_tool_calls=48, rates=rates)
        rates["uncached"] = 0
        self.route = broker.Route(profile.provider, self.route.base_url, self.route.headers)
        self.upstream.model = dict(id=profile.model, owned_by="openai")
        self.start(profile=profile)
        body = dict(BODY, model=profile.model, tools=TOOLS, tool_choice="auto")
        self.check(403, dict(body, tools=[dict(type="function", name="exec_command")]))
        self.check(403, dict(body, reasoning={"effort": "high"}))
        response = dict(RESPONSE, model=profile.model, output=[dict(type="function_call")] * 2)
        self.upstream.actions = [response] * 24
        for _ in range(24):
            self.check(200, body)
        self.check(429, body)
        rows = self.receipts()
        self.assertEqual(rows[-1]["error"], "call_limit")
        self.assertEqual(len(self.upstream.posts), 24)
        expected = (1000 * 2000 + 234 * 500 + 40 * 9000 + 30 * 8000) / broker.SCALE
        self.assertEqual(rows[2]["attempts"][0]["normalized_usd"], expected)
        self.assertEqual(rows[2]["normalized_usd"], expected)
        self.assertEqual(rows[2]["effort"], "medium")
        summary = self.broker.get_cell_summary()
        self.assertEqual(summary, broker.summarize(rows, rates=profile.rates))
        self.assertAlmostEqual(summary["normalized_usd"], 24 * expected)
        self.assertEqual(summary["tool_calls"], 48)
        self.assertEqual(broker.RATES["uncached"], 1250)

    def test_profile_token_limit_includes_all_retry_attempts(self):
        self.start(profile=broker.Profile(token_limit=2 * BUCKETS["total_tokens"]))
        self.upstream.actions = ["busy", "busy", "json"]
        self.check(429)
        self.assertEqual(len(self.upstream.posts), 2)
        self.assertEqual(self.broker.get_cell_summary()["usage"]["total_tokens"], 2608)

    def test_custom_loop_tool_overflow(self):
        self.start(profile=broker.Profile(max_calls=24, max_tool_calls=48))
        self.upstream.actions = [dict(RESPONSE, output=[dict(type="function_call")] * 49)]
        self.check()
        self.check(429)
        self.assertEqual(self.receipts()[-1]["error"], "tool_limit")
        self.assertEqual(len(self.upstream.posts), 1)

    def test_four_parallel_brokers_isolate_profiles_and_receipts(self):
        ready = threading.Barrier(4, timeout=10)
        self.upstream.actions = ["echo"] * 16

        def exercise(index):
            task = f"cell-{index}"
            path = self.directory / f"b-{index}.sock"
            log = self.directory / task / "requests.jsonl"
            model = (broker.MODEL, "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.3-astra")[index]
            profile = broker.Profile(model=model, provider="cliproxyapi" if index else broker.PROVIDER,
                                     effort="medium" if index else "high",
                                     rates=dict(broker.RATES, uncached=1000 + index))
            route = broker.Route(profile.provider, self.route.base_url, self.route.headers)
            with broker.Broker(path, "stock", log, task_id=task, route=route, profile=profile,
                               version=f"{model}@test") as gate:
                for i in range(4):
                    ready.wait()
                    body = dict(BODY, model=model, input=f"{task}-{i}",
                                tools=[dict(type="function", name="bash")])
                    with contextlib.closing(http.client.HTTPConnection("localhost", timeout=5)) as conn:
                        conn.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                        conn.sock.settimeout(5)
                        conn.sock.connect(str(path))
                        conn.request("POST", "/v1/responses", json.dumps(body))
                        with conn.getresponse() as response:
                            self.assertEqual(response.status, 200)
                            self.assertEqual(json.load(response)["id"], body["input"])
                summary = gate.get_cell_summary()
            self.assertFalse(path.exists())
            self.assertEqual(summary["calls"], 4)
            self.assertEqual(summary["infra_errors"], [])
            rows = [json.loads(line) for line in log.read_text().splitlines()]
            self.assertEqual(len(rows), 4)
            for i, row in enumerate(rows):
                self.assertEqual((row["id"], row["response_id"]), (task, f"{task}-{i}"))
                self.assertEqual((row["model"], row["effort"]), (model, profile.effort))
                self.assertEqual(row["normalized_usd"], broker.price(BUCKETS, profile.rates))

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(exercise, range(4)))
        self.assertEqual(len(self.upstream.posts), 16)

    def test_optional_reasoning_and_thought_signature_carrier(self):
        self.start("rw-loop")
        # Omitted, None, and {"effort": "high"} all accepted
        self.check(200, BODY)
        self.check(200, dict(BODY, reasoning=None))
        self.check(200, dict(BODY, reasoning={"effort": "high"}))
        # Wrong effort rejected
        for bad in ({"effort": "medium"}, {"effort": "low"}, {}, "high"):
            self.check(403, dict(BODY, reasoning=bad))
        # Reasoning encrypted_content carrier accepted in rw-loop
        carrier = dict(type="reasoning", id="rs_1", encrypted_content=ENCRYPTED, summary=[])
        self.check(200, dict(BODY, tools=TOOLS, tool_choice="auto",
                             input=[dict(role="user", content="hello"), carrier]))
        # Missing or non-string encrypted_content rejected
        self.check(403, dict(BODY, input=[dict(type="reasoning", summary=[])]))
        self.check(403, dict(BODY, input=[dict(type="reasoning", encrypted_content=123)]))
        self.assertEqual(len(self.upstream.posts), 4)
        self.receipts()

    def test_three_tools_and_input_allowlist(self):
        self.start()
        body = dict(BODY, tools=TOOLS, tool_choice="auto", store=False, instructions="hello",
                    parallel_tool_calls=True, input=[
                        dict(type="reasoning", encrypted_content=ENCRYPTED),
                        dict(type="function_call", name="inspect"),
                        dict(type="function_call_output", output="hello"),
                    ])
        self.check(200, body)
        row, = self.receipts()
        self.assertEqual(row["tool_names"], ["inspect", "edit", "verify"])
        self.assertEqual(row["tool_schema_sha256"], broker.canonical_digest(TOOLS))
        self.assertEqual(row["proxy_build"], {"X-SERVER-VERSION": "v1"})
        for tools in (TOOLS + [TOOLS[0]], [TOOLS[0]] * 2, [dict(type="function", name="shell")],
                      [dict(type="web_search")], [dict(type="custom", name="edit")]):
            self.check(403, dict(body, tools=tools))
        for kind in ("additional_tools", "item_reference", "custom", "custom_tool_call",
                     "web_search", "local_shell", "spawn_agent", "function_call"):
            self.check(403, dict(body, input=[dict(type=kind, name="spawn_agent")]))
        for change in (dict(store=True), dict(parallel_tool_calls=1), dict(instructions=[]),
                       dict(tool_choice="required")):
            self.check(403, body | change)
        self.assertEqual(len(self.upstream.posts), 1)

    def test_loop_inline_images_only_in_function_outputs(self):
        self.start()
        text = dict(type="input_text", text="preview")
        for options in ({}, dict(detail=None), dict(detail="low"), dict(detail="high"), dict(detail="auto")):
            item = dict(type="function_call_output", output=[text, IMAGE | options])
            self.check(200, dict(BODY, tools=TOOLS, input=[item]))
        for item in (dict(role="user", content=[IMAGE]),
                     dict(role="user", content=[text], output=[IMAGE]),
                     dict(type="function_call", name="inspect", content=[IMAGE]),
                     dict(type="reasoning", encrypted_content=ENCRYPTED, content=[IMAGE])):
            self.check(403, dict(BODY, input=[item]))
            self.assertEqual(self.receipts()[-1]["error"], "tools")

    def test_stock_and_rw_loop_symmetric_image_validation(self):
        text = dict(type="input_text", text="preview")
        cases = [
            (True, dict(type="function_call_output", output=[text, IMAGE])),
            (False, dict(type="function_call_output", output=[text, dict(type="input_image", image_url="https://example.com/a.png")])),
            (False, dict(role="user", content=[IMAGE])),
            (False, dict(type="function_call_output", output=[text, dict(type="input_image", image_url="data:text/plain;base64,AAAA")])),
            (False, dict(type="function_call_output", output=[text, dict(type="input_image", image_url="data:image/png;base64,not*base64!")])),
            (False, dict(type="function_call_output", output=[text, dict(type="input_image", image_url="data:image/png;base64,ABC")])),
        ]
        profile = broker.Profile(
            model="gpt-6.2-astra", provider="cliproxyapi", effort="medium",
            stock_client="codex", max_calls=24, max_tool_calls=48, token_limit=1_500_000,
            rates=dict(uncached=8000, cached=400, cache_write=8000, output=40000, thinking=40000),
        )
        route = broker.Route(profile.provider, self.route.base_url, self.route.headers)
        with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
            root = Path(tmp)
            for arm, tools in (("stock", [dict(type="custom", name="exec")]), ("rw-loop", TOOLS)):
                gate = broker.Broker(root / f"{arm}.sock", arm, root / f"{arm}.jsonl",
                                     route=route, version="gpt-6.2-astra@created=1794942000",
                                     profile=profile, max_calls=24)
                for allowed, item in cases:
                    body = dict(model=profile.model, reasoning={"effort": "medium"},
                                tools=tools, tool_choice="auto", store=False,
                                instructions="", input=[item])
                    got = gate.check(body)
                    if allowed:
                        self.assertIsNone(got, (arm, item))
                    else:
                        self.assertEqual(got, "tools", (arm, item))

    def test_loop_rejects_invalid_images(self):
        self.start()
        for change in (dict(image_url="http://example.com/a.png"),
                       dict(image_url="https://example.com/a.png"), dict(image_url="file:///a.png"),
                       dict(image_url="data:text/plain;base64,YQ=="), dict(image_url="data:image/png,abc"),
                       dict(image_url="data:image/png;base64,https://example.com/a.png"),
                       dict(image_url=None), dict(detail="full")):
            with self.subTest(change=change):
                item = dict(type="function_call_output", output=[IMAGE | change])
                self.check(403, dict(BODY, input=[item]))
                self.assertEqual(self.receipts()[-1]["error"], "tools")
        self.assertFalse(self.upstream.posts)

    def test_oneshot_rejects_inline_images(self):
        self.start("rw-oneshot")
        for item in (dict(role="user", content=[IMAGE]), dict(type="function_call_output", output=[IMAGE])):
            self.check(403, dict(BODY, input=[item]))
            self.assertEqual(self.receipts()[-1]["error"], "tools")
        self.assertFalse(self.upstream.posts)

    def test_terminal_tiers_null_and_emitted_tools(self):
        self.start()
        self.upstream.actions = ["tools", dict(RESPONSE, output=[dict(type="function_call")]),
                                 "partial_tools"]
        for _ in range(3):
            self.check()
        rows = self.receipts()
        self.assertEqual([r["tool_calls"] for r in rows], [2, 1, 1])
        self.assertIsNone(rows[0]["terminal_service_tier"])
        self.assertIsNone(rows[-1]["terminal_service_tier"])
        summary = self.broker.get_cell_summary()
        self.assertEqual(summary["service_tiers"], [])
        self.assertEqual(summary["tool_calls"], 4)
        self.assertEqual(summary["infra_errors"], ["truncated"])
        self.assertFalse(summary["usage_complete"])

    def test_overflow_blocks_further_inference(self):
        self.start()
        self.upstream.actions = [dict(RESPONSE, output=[dict(type="function_call")] * 25)]
        self.check()
        self.check(429)
        self.assertEqual(self.receipts()[-1]["error"], "tool_limit")
        self.assertEqual(self.broker.get_cell_summary()["tool_calls"], 25)
        self.assertEqual(len(self.upstream.posts), 1)

    def test_streaming_receipt_and_gemini_pro_price(self):
        self.upstream.actions = ["sse"]
        self.start()
        with self.send() as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.read(len(CREATED)), CREATED)
            self.upstream.release.set()
            self.assertEqual(response.read(), DONE)
        row, = self.receipts()
        self.assertEqual(row["response_model"], broker.MODEL)
        self.assertEqual(row["response_id"], "resp-1")
        self.assertIsNone(row["service_tier"])
        self.assertEqual(row["request_id"], "trace-1")
        self.assertEqual(row["usage"], BUCKETS)
        self.assertEqual(row["raw_usage"], dict(input_tokens=1234, cached_input_tokens=234,
                         cache_write_input_tokens=0, output_tokens=70,
                         reasoning_output_tokens=30, total_tokens=1304))
        expected_usd = (1000 * 1250 + 234 * 125 + 0 * 1250 + 40 * 10000 + 30 * 10000) / 1_000_000_000
        self.assertEqual(row["normalized_usd"], expected_usd)
        self.assertEqual(self.broker.get_cell_summary()["infra_errors"], [])
        self.assertEqual(self.upstream.posts, [("/v1/responses", json.dumps(BODY).encode(),
                                               "Bearer " + SECRET)])

    def test_missing_request_id_header_falls_back_to_response_id_but_missing_response_id_fails_closed(self):
        self.start()
        self.upstream.actions = ["no_req_id_header", "no_response_id"]
        self.assertEqual(json.loads(self.check(200)), RESPONSE)
        row1 = self.receipts()[-1]
        self.assertEqual(row1["response_id"], "resp-1")
        self.assertEqual(row1["request_id"], "resp-1")
        self.assertFalse(row1["infra_error"])
        self.assertEqual(self.broker.get_cell_summary()["infra_errors"], [])
        self.check(200)
        row2 = self.receipts()[-1]
        self.assertTrue(row2["infra_error"])
        self.assertEqual(row2["error"], "missing_id")
        self.assertEqual(self.broker.get_cell_summary()["infra_errors"], ["missing_id"])

    def test_forbidden_requests_and_oneshot_cap(self):
        self.start("rw-oneshot")
        for method in ("GET", "DELETE", "OPTIONS", "PATCH", "CONNECT", "OTHER"):
            self.check(403, method=method)
        for path in ("/v1/models", "/v1/responses?x", "//v1/responses", "/v1/responses/compact"):
            self.check(403, path=path)
        for modification in (dict(model="wrong"), dict(reasoning={"effort": "medium"}),
                             dict(tools=TOOLS), dict(tool_choice="auto"),
                             dict(input=[dict(type="reasoning", encrypted_content=ENCRYPTED)]),
                             dict(input=[dict(type="function_call", name="edit")]),
                             dict(input=[dict(type="function_call_output", output="test")]),
                             dict(input=[{"type": "additional_tools", "tools": ["shell"]}]),
                             dict(n=2), dict(previous_response_id="prior")):
            self.check(403, {**BODY, **modification})
        self.check()
        self.check(429)
        self.assertEqual(len(self.upstream.posts), 1)
        self.assertEqual(self.broker.get_cell_summary()["calls"], 1)

    def test_parallel_clients_cannot_share_last_generation(self):
        self.start("rw-oneshot")
        self.upstream.actions = ["sse"]
        with self.send() as response:
            self.assertEqual(response.read(len(CREATED)), CREATED)
            other = http.client.HTTPConnection(*self.address, timeout=3)
            self.addCleanup(other.close)
            other.request("POST", "/v1/responses", json.dumps(BODY))
            self.upstream.release.set()
            self.assertEqual(response.read(), DONE)
            with other.getresponse() as rejected:
                self.assertEqual(rejected.status, 429)
        self.assertEqual(len(self.upstream.posts), 1)

    def test_loop_cap_and_json(self):
        self.start()
        self.check(403, dict(BODY, tools=[{"type": "web_search"}]))
        for _ in range(12):
            self.assertEqual(json.loads(self.check()), RESPONSE)
        self.check(429)
        self.assertEqual(len(self.upstream.posts), 12)
        summary = self.broker.get_cell_summary()
        self.assertEqual(summary["calls"], 12)
        self.assertEqual(summary["usage"], {k: v * 12 for k, v in BUCKETS.items()})
        self.assertEqual(summary["request_ids"], [f"trace-{i+1}" for i in range(12)])

    def test_pre_gen_sse_429_retries_twice_transparently(self):
        self.start("rw-oneshot")
        self.upstream.actions = ["sse_429_pregen", "sse_429_pregen_nested", "sse_keepalive"]
        data = self.check(200)
        # Client only received the successful attempt's stream (with its keep-alive), never the 429s!
        self.assertEqual(data, KEEPALIVE + CREATED + DONE)
        self.assertEqual(self.wait.call_count, 2)
        self.wait.assert_called_with(30)
        self.assertEqual(len(self.upstream.posts), 3)
        self.assertEqual(self.upstream.posts[0], self.upstream.posts[1])
        self.assertEqual(self.upstream.posts[1], self.upstream.posts[2])
        row, = self.receipts()
        self.assertEqual(row["pre_gen_retries"], 2)
        self.assertEqual(row["calls"], 1)
        self.assertFalse(row["infra_error"])
        self.assertEqual([a.get("error") for a in row["attempts"]],
                         ["http_429_sse", "http_429_sse", None])
        self.assertEqual([a["generated"] for a in row["attempts"]], [False, False, True])
        summary = self.broker.get_cell_summary()
        self.assertEqual(summary["pre_gen_retries"], 2)
        self.assertEqual(summary["infra_errors"], [])
        self.assertEqual(summary["calls"], 1)

    def test_pre_gen_sse_429_exhausted_returns_429_and_stops(self):
        self.start()
        self.upstream.actions = ["sse_429_pregen", "sse_429_pregen", "sse_429_pregen"]
        self.check(429)
        self.check(503)
        self.assertEqual(self.wait.call_count, 2)
        self.assertEqual(len(self.upstream.posts), 3)
        summary = self.broker.get_cell_summary()
        self.assertEqual(summary["infra_errors"], ["http_429_sse"])
        self.assertEqual(summary["pre_gen_retries"], 2)
        self.assertEqual(summary["calls"], 0)
        self.receipts()

    def test_post_gen_sse_429_never_retries(self):
        self.start()
        self.upstream.actions = ["sse_429_postgen", "json"]
        data = self.check(200)
        self.assertEqual(data, CREATED + SSE_429_FLAT)
        self.wait.assert_not_called()
        self.assertEqual(len(self.upstream.posts), 1)
        row, = self.receipts()
        self.assertEqual(row["pre_gen_retries"], 0)
        self.assertEqual(row["calls"], 1)
        self.assertEqual(row["error"], "response_failed")
        self.assertTrue(row["infra_error"])
        self.assertFalse(row["attempts"][0]["retryable"])

    def test_retry_is_identical_metered_and_up_to_twice(self):
        self.start("rw-oneshot")
        self.upstream.actions = ["busy", "busy", "json"]
        self.check()
        self.assertEqual(self.wait.call_count, 2)
        self.wait.assert_called_with(30)
        a, b, c = self.upstream.posts
        self.assertEqual(a, b)
        self.assertEqual(b, c)
        row, = self.receipts()
        self.assertEqual(row["pre_gen_retries"], 2)
        self.assertEqual(row["transport_retries"], 2)
        self.assertEqual([att["status_code"] for att in row["attempts"]], [429, 429, 200])
        self.assertEqual(row["calls"], 1)
        self.assertEqual(row["usage"], {k: v * 3 for k, v in BUCKETS.items()})
        self.assertGreaterEqual(row["seconds"], sum(att["seconds"] for att in row["attempts"]))
        self.assertEqual(self.broker.get_cell_summary()["request_ids"],
                         ["trace-1", "trace-2", "trace-3"])

    def test_unrecovered_429_blocks_hidden_retries(self):
        self.start()
        self.upstream.actions = ["busy", "busy", "busy"]
        self.check(429)
        self.check(503)
        self.assertEqual(self.wait.call_count, 2)
        self.assertEqual(len(self.upstream.posts), 3)
        self.assertEqual(self.broker.get_cell_summary()["infra_errors"], ["http_429"])
        self.assertEqual(self.broker.get_cell_summary()["calls"], 0)
        self.receipts()

    def test_transport_before_and_after_output(self):
        self.start()
        self.upstream.actions = ["drop", "json", "partial"]
        self.check()
        self.assertEqual(self.check(), CREATED)
        self.assertEqual(self.receipts()[0]["attempts"][0]["error_detail"], "RemoteDisconnected")
        self.wait.assert_called_once_with(30)
        self.assertEqual(len(self.upstream.posts), 3)
        self.assertEqual(self.broker.get_cell_summary()["infra_errors"], ["truncated"])

    def test_failed_event_is_metered(self):
        self.start()
        self.upstream.actions = ["failed"]
        self.check()
        row, = self.receipts()
        self.assertEqual(row["usage"], BUCKETS)
        self.assertEqual(row["error"], "response_failed")
        self.wait.assert_not_called()

    def test_stock_opencode_tools_and_token_ceiling(self):
        self.start("stock")
        allowed_tools = [dict(type="function", name=n) for n in sorted(broker.STOCK_ALLOWED_TOOLS)]
        self.check(200, dict(BODY, tools=allowed_tools, store=False,
                             prompt_cache_key="sess-1", max_output_tokens=4096,
                             instructions="factory instructions",
                             input=[dict(role="user", content="hello"),
                                    dict(type="reasoning", encrypted_content=ENCRYPTED),
                                    dict(type="function_call", name="bash", arguments="{}"),
                                    dict(type="function_call_output", output="ok")]))
        for denied in sorted(broker.STOCK_DENIED_TOOLS):
            self.check(403, dict(BODY, tools=[dict(type="function", name=denied)]))
        self.check(403, dict(BODY, tools=[dict(type="web_search")]))
        self.check(403, dict(BODY, tools=[dict(type="function", name="unknown_tool")]))
        self.check(403, dict(BODY, store=True))
        self.check(429, dict(BODY, max_output_tokens=1_000_001))
        self.upstream.actions = [dict(RESPONSE, usage=dict(USAGE, input_tokens=999930,
                                                           total_tokens=1_000_000))]
        self.check(200, dict(BODY, tools=[dict(type="function", name="shell")]))
        self.check(429)
        self.assertEqual(self.receipts()[-1]["error"], "token_limit")
        self.assertEqual(len(self.upstream.posts), 2)

    def test_usage_normalization_and_invalid_provider_usage(self):
        # Omitted cache_write_tokens defaults cleanly to 0
        raw, buckets = broker.normalize(USAGE)
        self.assertEqual(raw["cache_write_input_tokens"], 0)
        self.assertEqual(buckets, BUCKETS)
        # Explicit cache_write_tokens validated when present
        with_write = dict(USAGE, input_tokens_details=dict(cached_tokens=234, cache_write_tokens=10))
        raw2, buckets2 = broker.normalize(with_write)
        self.assertEqual(raw2["cache_write_input_tokens"], 10)
        self.assertEqual(buckets2["uncached"], 990)
        for usage in (dict(USAGE, input_tokens=True), dict(USAGE, total_tokens=99),
                      dict(USAGE, input_tokens_details={}), dict(USAGE, output_tokens=10),
                      dict(USAGE, input_tokens_details=dict(cached_tokens=234, cache_write_tokens=-1)),
                      dict(USAGE, input_tokens_details=dict(cached_tokens=234, cache_write_tokens=True)),
                      dict(USAGE, cache_write_input_tokens=5,
                           input_tokens_details=dict(cached_tokens=234, cache_write_tokens=10))):
            with self.assertRaises(ValueError):
                broker.normalize(usage)
        self.start()
        self.upstream.actions = [dict(RESPONSE, usage=dict(USAGE, total_tokens=-1))]
        self.check()
        self.assertEqual(self.broker.get_cell_summary()["infra_errors"], ["invalid_usage"])

    def test_bridge_propagates_half_close(self):
        class Echo(socketserver.StreamRequestHandler):
            def handle(self):
                self.wfile.write(self.rfile.read()[::-1])

        path = str(self.directory / "half.sock")
        self.start_server(socketserver.UnixStreamServer(path, Echo))
        bridge = self.start_server(uds_bridge.Bridge(path, 0))
        with socket.create_connection(bridge.server_address, timeout=2) as client:
            client.sendall(b"hello")
            client.shutdown(socket.SHUT_WR)
            self.assertEqual(client.recv(1024), b"olleh")
            self.assertEqual(client.recv(1), b"")

    def test_vm_relay_multiple_connections_and_large_frames(self):
        self.start()
        guest = self.directory / "guest.sock"
        with subprocess.Popen(
            [sys.executable, "-I", "-u", uds_bridge.__file__, "--relay", "--socket", str(guest)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ) as relay:
            try:
                self.assertEqual(relay.stderr.readline(), b"READY\n")
                host = threading.Thread(target=uds_bridge.relay_host, daemon=True,
                                        args=(self.broker.path, relay.stdout, relay.stdin))
                host.start()
                self.address = self.start_server(uds_bridge.Bridge(guest, 0)).server_address
                self.check(403, method="GET")
                self.check(200, dict(BODY, input="x" * 200000))
                self.assertEqual(len(self.upstream.posts), 1)
            finally:
                relay.terminate()
                relay.wait(timeout=3)
            host.join(timeout=3)
            self.assertFalse(host.is_alive())


class SupervisorTests(unittest.TestCase):
    def test_redaction_and_opencode_test_transcript(self):
        events = [
            {"type": "reasoning", "part": {"type": "reasoning", "text": PRIVATE},
             "encrypted_content": ENCRYPTED},
            {"type": "step_finish", "part": {"type": "step-finish", "reason": "tool-calls"},
             "reasoning": {"summary": PRIVATE}},
            {"type": "tool_use", "part": {"type": "tool", "tool": "bash",
             "state": {"status": "completed", "input": {"command": "pytest -q"},
                       "output": "passed", "encrypted_content": ENCRYPTED}}},
            {"type": "tool_use", "part": {"type": "tool", "tool": "shell",
             "state": {"status": "running", "input": {"command": "pytest -q"}}}},
            {"type": "tool_use", "part": {"type": "tool", "tool": "read",
             "state": {"status": "completed", "input": {"filePath": "/app/foo.py"}}}},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stdout = b"\n".join(json.dumps(e).encode() for e in events)
            result = dict(api_key=SECRET, verifyCmd="py_compile", verifyOutput="ok", verified=True)
            result.update(toolCalls=3, toolEvents=[dict(name="verify", output="check result", token=SECRET)],
                          compactionEvents=[dict(before=100, after=50)], edit_failures=1, rollbacks=2)
            stats = runner.trajectory(root, stdout, json.dumps(result).encode())
            self.assertEqual(stats["turns"], 1)
            self.assertEqual(stats["commands"], 2)  # 1 completed bash + 1 verifyCmd
            self.assertEqual(stats["rw_result_tool_calls"], 3)
            self.assertEqual(stats["compaction_events"], result["compactionEvents"])
            self.assertEqual((stats["edit_failures"], stats["rollbacks"]), (1, 2))
            self.assertNotIn(SECRET, repr(stats))
            tests_log = (root / "public-tests.log").read_text()
            self.assertIn("check result", tests_log)
            self.assertIn("pytest -q", tests_log)
            self.assertIn("py_compile", tests_log)
            text = (root / "trajectory.jsonl").read_text()
            for forbidden in (PRIVATE, SECRET, ENCRYPTED):
                self.assertNotIn(forbidden, text)
                self.assertNotIn(forbidden, tests_log)

    def test_rotation_and_precommitted_replays(self):
        ids = [f"task-{i}" for i in range(8)]
        order = runner.schedule(ids)
        self.assertEqual(len(order), 24)
        self.assertEqual([c["arm"] for c in order[3:6]], ["rw-oneshot", "rw-loop", "stock"])
        self.assertEqual([c["arm"] for c in order[6:9]], ["rw-loop", "stock", "rw-oneshot"])
        rewards = {(c["arm"], c["id"]): int(c["id"] == ids[0]) for c in order}
        replays = runner.replay_cells(ids, rewards)
        self.assertEqual(len(replays), 6)
        self.assertEqual({c["id"] for c in replays}, set(ids[:2]))

    def test_route_forwarder_redaction(self):
        route = broker.Route(broker.PROVIDER, "http://127.0.0.1:8317/v1", {})
        command = (f"/private/path/eramesh --token {SECRET} --forward 127.0.0.1:8317:127.0.0.1:9010 "
                   "--forward=127.0.0.1:7777:127.0.0.1:1111")
        with patch.object(subprocess, "check_output", side_effect=["p123", command]):
            self.assertEqual(broker.local_forwarder(route), dict(program="eramesh",
                             forwards=[["127.0.0.1:8317", "127.0.0.1:9010"]]))

    def test_tool_limit_reconciliation_and_null_service_tier(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cell = dict(id="dummy", arm="rw-loop")
            dest = runner.directory(root, cell)
            dest.mkdir(parents=True)
            manifest = dict(model=broker.MODEL, effort=broker.EFFORT, provider=broker.PROVIDER,
                            endpoint_id=broker.ENDPOINT_ID, version=broker.VERSION,
                            comparison_scope="route_matched", snapshot_unexposed_by_provider=True)
            for emitted, reported in [(24, 2), (2, 25), (25, 2)]:
                raw, usage = broker.normalize(USAGE)
                # Antigravity returns service_tier: null; must NOT trigger unverified_response.
                attempt = dict(generated=True, actual_usd=None, tool_calls=emitted, request_id="id",
                               terminal_service_tier=None, response_model=broker.MODEL,
                               usage=usage, raw_usage=raw)
                record = dict(**cell, **manifest, calls=1, tool_calls=emitted,
                              transport_retries=1, pre_gen_retries=1,
                              usage=usage, normalized_usd=broker.price(usage), attempts=[attempt])
                (dest / "requests.jsonl").write_text(json.dumps(record) + "\n")
                runner.save(dest / "resources.json", dict(rw_result_tool_calls=reported, status="frozen",
                                                         seconds=123))
                runner.save(dest / "broker.json", broker.summarize([record]))
                row = runner.row_for(root, cell, manifest, True, 1)
                self.assertEqual(row["tool_calls"], max(emitted, reported))
                self.assertEqual(row["pre_gen_retries"], 1)
                self.assertEqual(row["usage"], BUCKETS)
                self.assertEqual(row["seconds"], 123)
                if row["tool_calls"] > 24:
                    self.assertEqual((row["status"], row["cause"], row["reward"]),
                                     ("task_failed", "tool_limit", 0))
                else:
                    self.assertEqual(row["status"], "resolved")

    def test_commands(self):
        stock_cmd = runner.command("stock", 12000)
        self.assertEqual(stock_cmd, [
            "/opt/solver/opencode", "run", "--standalone", "--auto", "--format", "json",
            "--title", "task", "-m", "antigravity/gemini-4-neon-high",
        ])
        for arm in runner.ARMS[1:]:
            cmd = runner.command(arm, 12000)
            self.assertEqual(cmd[2:4], ["--prompt-file", "-"])
            self.assertEqual(runner.command(arm, 12000, True)[2], "-")
            self.assertEqual(cmd[cmd.index("--budget") + 1], "12000")
            self.assertEqual(cmd[cmd.index("--max-turns") + 1], str(broker.CAPS[arm]))
            self.assertEqual(cmd[cmd.index("--model") + 1], "gemini-4-neon-high")
            self.assertNotIn("--reasoning-effort", cmd)
            self.assertEqual("--no-verify" in cmd, arm == "rw-oneshot")
            if arm == "rw-loop":
                self.assertIn("--hybrid", cmd)
                self.assertIn("--keep-failed", cmd)
                self.assertEqual(cmd[cmd.index("--max-tool-calls") + 1], "24")

    def test_unique_socket_for_long_repeated_cell(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as tmp, patch.object(runner, "SOCKETS", Path(tmp)):
            root = Path(tmp)
            cell = dict(arm="stock", id="x" * 200)
            stale = root / "b-123456789abc.sock"
            stale.touch()
            with patch.object(broker, "Server", wraps=broker.Server) as bind, \
                    patch.object(runner, "run", side_effect=OSError("no docker")), \
                    patch.object(runner.uuid, "uuid4", side_effect=[
                        Mock(hex="container"), Mock(hex="123456789abc"),
                        Mock(hex="container2"), Mock(hex="abcdef123456")]):
                for i in range(2):
                    log = root / f"requests-{i}"
                    with self.assertRaisesRegex(OSError, "no docker"):
                        with runner.isolated(dict(image="dummy"), cell, root, log,
                                             broker.Route(broker.PROVIDER, "http://127.0.0.1", {}), "version"):
                            self.fail("unexpected container")
                    self.assertTrue(log.exists())
                    self.assertFalse(stale.exists())
                    self.assertFalse(list(root.glob("*.sock")))
                self.assertEqual([Path(c.args[0]).name for c in bind.call_args_list],
                                 ["b-123456789abc.sock", "b-abcdef123456.sock"])

    def test_setup_retry_stops_at_disclosure_or_second_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            log = root / "requests.jsonl"
            for failures in (1, 2):
                stats = dict(setup_attempts=[])
                @contextlib.contextmanager
                def fake(*args):
                    log.touch(exist_ok=False)
                    if len(stats["setup_attempts"]) <= failures:
                        raise OSError("bind failed")
                    yield "ready"

                with patch.object(runner, "isolated", side_effect=fake) as setup:
                    with self.assertRaisesRegex(OSError, "after disclosure" if failures == 1 else "bind failed"):
                        with runner.provision(root, stats, {}, {}, None, log, None, None):
                            raise OSError("after disclosure")
                    self.assertEqual(setup.call_count, 2)
                    self.assertEqual(len(stats["setup_attempts"]), 2)
                    self.assertEqual(runner.lines(root / "errors.jsonl")[-1]["error"]["message"], "bind failed")
                log.unlink()

    def synthetic_kit(self, root, n):
        args = SimpleNamespace(kit=root / "kit", race=root / "race", out=root / "bundle",
                               budget=12000, freeze_dir=root / "freeze", release=root)
        kit = args.kit
        kit.mkdir()
        ids = [f"synthetic-{j}" for j in range(n)]
        tasks = []
        for ident in ids:
            prompt = args.race / "tasks" / ident / "instruction.md"
            prompt.parent.mkdir(parents=True)
            prompt.write_text("dummy")
            tasks.append(dict(id=ident, instruction_sha256=runner.sha(prompt), manifest="dummy"))
        (kit / "ids.txt").write_text("".join(i + "\n" for i in ids))
        runner.save(kit / "lock.json", dict(rev="synthetic", tasks=tasks))
        runner.save(kit / "order.json", runner.schedule(ids))
        runner.save(kit / "commitment.json", dict(version="3.0", tasks=n, revision="synthetic",
                    sha256={name: runner.sha(kit / name) for name in ("ids.txt", "lock.json")}))
        for name in ("grade.py", "score.py"):
            (kit / name).touch()
        runner.checksums(kit)
        for name in ("solvers", "prompts", "configs", "runner"):
            folder = args.freeze_dir / name
            folder.mkdir(parents=True)
            (folder / "test").write_text("synthetic")
        freeze = root / "implementation-freeze.json"
        runner.save(freeze, dict(contract="3.0", files=runner.inventory(args.freeze_dir)))
        runner.save(root / "activation.json", dict(freeze_sha256=runner.sha(freeze),
                                                  kit_sha256=runner.sha(kit / "SHA256SUMS")))
        return args

    def test_kit_and_freeze_integrity(self):
        with tempfile.TemporaryDirectory() as tmp:
            args = self.synthetic_kit(Path(tmp), 2)
            ids, _ = runner.kit_locks(args.kit)
            self.assertEqual(len(ids), 2)
            runner.verify_implementation(args)
            extra = args.freeze_dir / "extra"
            extra.write_text("unexpected")
            with self.assertRaisesRegex(RuntimeError, "implementation changed"):
                runner.verify_implementation(args)
            extra.unlink()
            (args.freeze_dir / "runner/test").write_text("modified")
            with self.assertRaisesRegex(RuntimeError, "implementation changed"):
                runner.verify_implementation(args)
            runner.save(args.kit / "order.json", runner.schedule(ids)[::-1])
            with self.assertRaisesRegex(RuntimeError, "checksum"):
                runner.kit_locks(args.kit)
            runner.checksums(args.kit)
            with self.assertRaisesRegex(RuntimeError, "activation mismatch"):
                runner.verify_implementation(args)
            with self.assertRaisesRegex(RuntimeError, "rotation"):
                runner.kit_locks(args.kit)
            (args.kit / "lock.json").write_text("{}")
            runner.checksums(args.kit)
            with self.assertRaisesRegex(RuntimeError, "commitment"):
                runner.kit_locks(args.kit)

    @unittest.skipUnless(SCORER.is_file(), "external v3 scorer unavailable")
    def test_frozen_synthetic_matrix_and_official_scorer(self):
        """Exercise the supervisor and public v3 score() without activating or reading a task."""
        with tempfile.TemporaryDirectory() as tmp:
            args = self.synthetic_kit(Path(tmp), 8)
            out = args.out
            ids, tasks = runner.kit_locks(args.kit)
            order = runner.schedule(ids)
            provider, url, version = runner.CATALOG
            route = broker.Route(provider, url, {})
            effective = dict(model_provider=provider, comparison_scope="route_matched",
                             snapshot_unexposed_by_provider=True)
            digest = "sha256:" + broker.canonical_digest(effective)
            receipt = dict(id=broker.MODEL, owned_by=broker.PROVIDER, route_digest=digest)
            evidence = (version, receipt, effective, digest)
            manifest = runner.prepare_bundle(args, order, route, evidence, {})
            self.assertEqual(manifest["contract"], "3.0")
            self.assertEqual(runner.read(out / "configs/opencode.json"), runner.OPENCODE_CONFIG)
            self.assertEqual(runner.read(out / "pricing.json")["usd_per_million"],
                             dict(uncached=1.25, cached=0.125, cache_write=1.25, output=10.0, thinking=10.0))
            self.assertEqual((out / "prompts/templates/test").read_text(), "synthetic")
            for name in runner.RELEASE_FILES:
                self.assertEqual(runner.sha(out / name), runner.sha(args.release / name))
            raw, usage = broker.normalize(USAGE)

            @contextlib.contextmanager
            def synthetic_container(task, cell, solver, log, *args):
                count = 2 if cell["arm"] == "rw-loop" else 0
                retries = 1 if cell["arm"] == "stock" and cell["id"] == ids[0] else 0
                attempts = []
                if retries:
                    attempts.append(dict(
                        status_code=200, request_id="req-retry", generated=False, tool_calls=0,
                        usage=broker.aggregate([]), actual_usd=None, error="http_429_sse",
                        error_code=429, error_status="RESOURCE_EXHAUSTED", retry_wait_seconds=30,
                        infra_error=True, retryable=True,
                    ))
                attempts.append(dict(
                    response_model=broker.MODEL, provisional_service_tier=None,
                    terminal_service_tier=None, actual_usd=None, tool_calls=count,
                    request_id=f"req-{order.index(cell)}", generated=True, raw_usage=raw, usage=usage,
                ))
                record = {key: manifest[key] for key in
                          ("model", "effort", "version", "endpoint_id", "provider")}
                record.update(**cell, calls=1, tool_calls=count, transport_retries=retries,
                              pre_gen_retries=retries, usage=usage,
                              normalized_usd=broker.price(usage), attempts=attempts)
                gate = Mock()
                gate.get_cell_summary.return_value = broker.summarize([record])
                container = Mock()
                container.freeze.return_value = b"synthetic patch"
                container.execute.side_effect = [SimpleNamespace(returncode=0, stdout=b""),
                                                 SimpleNamespace(stdout=b'{"toolCalls":3}')]
                yield container, gate, b"isolated", "base"
                runner.append(log, record)

            with patch.object(runner, "isolated", synthetic_container), patch.object(broker, "load_route",
                    return_value=route), patch.object(broker, "attest_route_evidence", return_value=evidence), \
                    contextlib.redirect_stdout(io.StringIO()):
                runner.freeze(args, tasks, order, None, route, version)
            self.assertTrue(runner.route_matches(out, manifest))
            for change in (dict(owned_by="other"), dict(route_digest="changed"), dict(id="other")):
                runner.save(out / "route_post.json", receipt | change)
                self.assertFalse(runner.route_matches(out, manifest))
            runner.save(out / "route_post.json", receipt)
            calls = []
            score = runpy.run_path(str(SCORER))["score"]
            modify_freeze = False

            def simulate(*cmd, **kwargs):
                if str(cmd[1]).endswith("grade.py"):
                    _, _, _, ident, frozen_patch, target = cmd
                    calls.append(ident)
                    reward = int(ident == ids[0])
                    (target / "verifier").mkdir(parents=True)
                    runner.save(target / "receipt.json", dict(id=ident, commit="synthetic",
                                image=tasks[ident]["manifest"], patch_sha256=runner.sha(frozen_patch),
                                patch_received=True, exit=0, reward=reward))
                    runner.save(target / "verifier/reward.json", dict(reward=reward))
                    for name in runner.ARTIFACTS[2:]:
                        (target / name).write_text("synthetic")
                    return
                self.assertEqual(cmd[1], args.kit / "score.py")
                rows = runner.lines(cmd[2])
                if modify_freeze:
                    (args.freeze_dir / "runner/test").write_text("drift")
                return subprocess.CompletedProcess(cmd, 0, json.dumps(score(rows, ids)).encode())

            with patch.object(runner, "run", side_effect=simulate):
                self.assertTrue(runner.grade_all(args, ids, tasks, order))
                self.assertEqual(len(calls), 30)
                rows = runner.lines(out / "runs.jsonl")
                self.assertEqual(len(rows), 24)
                for row in rows:
                    self.assertEqual(row["tool_calls"], 3 if row["arm"] == "rw-loop" else 0)
                    expected_retries = 1 if row["arm"] == "stock" and row["id"] == ids[0] else 0
                    self.assertEqual(row["pre_gen_retries"], expected_retries)
                scores = runner.read(out / "summary.json")
                self.assertEqual(scores["contract"], "3.0")
                expected_cell_units = 1000 * 1250 + 234 * 125 + 0 * 1250 + 40 * 10000 + 30 * 10000
                self.assertEqual(scores["totals"]["stock"]["usd"], expected_cell_units * 8 / 1_000_000_000)
                self.assertEqual(scores["totals"]["stock"]["tokens"], 8 * 1304)
                self.assertTrue((out / "SHA256SUMS").is_file())
                modify_freeze = True
                with self.assertRaisesRegex(RuntimeError, "implementation changed"):
                    runner.grade_all(args, ids, tasks, order)
                self.assertEqual(len(calls), 60)
                (args.freeze_dir / "runner/test").write_text("synthetic")
                (runner.directory(out, order[-1]) / "model.patch").write_text("changed")
                with self.assertRaisesRegex(RuntimeError, "frozen patch changed"):
                    runner.grade_all(args, ids, tasks, order)
                self.assertEqual(len(calls), 60)


if __name__ == "__main__":
    unittest.main()
