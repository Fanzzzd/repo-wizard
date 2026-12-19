"""Host-only, single-cell Responses broker. No solver-controlled headers escape."""
import base64
import hashlib
import http.client
import json
import math
import re
import socket
import socketserver
import subprocess
import threading
import time
import tomllib
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from types import MappingProxyType
from urllib.parse import urlsplit

MODEL = "gemini-4-neon-high"
EFFORT = "high"
PROVIDER = "antigravity"
ENDPOINT_ID = "http://127.0.0.1:8317/v1"
VERSION = f"{MODEL}@owned_by={PROVIDER}"
CAPS = {"stock": 100, "rw-oneshot": 1, "rw-loop": 12}
RW_LOOP_ALLOWED_TOOLS = frozenset({"inspect", "edit", "verify"})
RW_LOOP_MAX_TOOLS = 3
RW_LOOP_MAX_TOOL_CALLS = 24
STOCK_ALLOWED_TOOLS = frozenset({
    "edit", "glob", "grep", "read", "shell", "skill", "write",
    "execute", "bash", "patch", "list", "ls", "todowrite", "todoread", "lsp",
})
CODEX_ALLOWED_TOOLS = frozenset({
    "shell", "shell_command", "exec_command", "write_stdin", "apply_patch", "view_image",
    "read", "read_file", "list", "list_dir", "grep", "grep_files",
    "update_plan", "local_shell", "exec", "wait", "sleep",
    "request_user_input_async", "send_message_to_user_async",
})
CODEX_ALLOWED_CUSTOM = frozenset({"apply_patch", "exec"})
CODEX_ALLOWED_NAMESPACES = frozenset({"functions", "clock"})
STOCK_DENIED_TOOLS = frozenset({
    "web_search", "websearch", "webfetch", "task", "subagent",
    "spawn_agent", "send_input", "resume_agent", "question",
})
PRE_GEN_MAX_RETRIES = 2
PRE_GEN_RETRY_WAIT = 30
CALL_TYPES = ("function_call", "custom_tool_call")
BUILD_HEADERS = ("X-CPA-VERSION", "X-CPA-COMMIT", "X-CPA-BUILD-DATE", "X-CPA-SERVER-ID",
                 "X-SERVER-VERSION", "X-SERVER-BUILD-DATE")
TOKEN_LIMIT = 1_000_000
RATES = dict(uncached=1250, cached=125, cache_write=1250, output=10000, thinking=10000)
TOKEN_BUCKETS = tuple(RATES)
SCALE = 1_000_000_000
TRANSPORT = (OSError, http.client.HTTPException)


@dataclass(frozen=True)
class Profile:
    """Per-broker policy with rw-loop call caps and token rates in SCALE units."""
    model: str = MODEL
    provider: str = PROVIDER
    effort: str = EFFORT
    stock_client: str = "opencode"
    max_calls: int = CAPS["rw-loop"]
    max_tool_calls: int = RW_LOOP_MAX_TOOL_CALLS
    token_limit: int = TOKEN_LIMIT
    rates: Mapping[str, int | float] = field(default_factory=RATES.copy)
    strict_token_ceiling: bool = False
    reject_duplicate_generated: bool = False

    def __post_init__(self):
        if any(not isinstance(value, str) or not value.strip()
               for value in (self.model, self.provider, self.effort)):
            raise ValueError("invalid profile identity")
        if self.stock_client not in ("codex", "opencode"):
            raise ValueError("invalid stock client")
        if any(type(n) is not int or n < 1 for n in
               (self.max_calls, self.max_tool_calls, self.token_limit)):
            raise ValueError("invalid profile limits")
        rates = dict(self.rates)
        if rates.keys() != set(TOKEN_BUCKETS) or any(
            type(rate) not in (int, float) or not math.isfinite(rate) or rate < 0
            for rate in rates.values()
        ):
            raise ValueError("invalid profile rates")
        object.__setattr__(self, "rates", MappingProxyType(rates))


def now():
    return datetime.now(UTC).isoformat()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def canonical_digest(value):
    return digest(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False,
                             ensure_ascii=False).encode())


def unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate JSON key")
    return obj


def is_inline_image(part):
    if not isinstance(part, dict) or part.get("type") != "input_image":
        return False
    url = part.get("image_url")
    if not isinstance(url, str) or re.fullmatch(
        r"data:image/[A-Za-z0-9.+_-]+;base64,[A-Za-z0-9+/]+={0,2}", url
    ) is None:
        return False
    payload = url.split(";base64,", 1)[1]
    if len(payload) % 4 != 0:
        return False
    try:
        base64.b64decode(payload, validate=True)
        return True
    except (ValueError, TypeError):
        return False


def valid_rw_content(content, *, allow_images):
    if isinstance(content, str):
        return True
    if not isinstance(content, list):
        return False
    for part in content:
        if isinstance(part, dict) and part.get("type") in ("input_text", "output_text"):
            continue
        if not (allow_images and is_inline_image(part)
                and part.get("detail") in (None, "low", "high", "auto")):
            return False
    return True


def effective_request_bytes(body, size):
    """Estimate 1,024 tokens per inline image, keeping text at its wire size."""
    if not isinstance(body["input"], list):
        return size
    for item in body["input"]:
        for content in (item.get("content"), item.get("output")):
            if not isinstance(content, list):
                continue
            for part in content:
                if is_inline_image(part):
                    size += 4096 - len(part["image_url"])
    return size


def aggregate(items):
    usage = {key: 0 for key in TOKEN_BUCKETS}
    for item in items:
        for key in TOKEN_BUCKETS:
            usage[key] += item[key]
    usage["total_tokens"] = sum(usage.values())
    return usage


def price(usage, rates=RATES):
    return sum(usage[k] * rate for k, rate in rates.items()) / SCALE


def normalize(source):
    """Validate inclusive Responses counters, preserving provider precision."""
    def counter(name, details=None, nested=None, *, default=None):
        values = [obj[key] for obj, key in ((source, name), (details or {}, nested))
                  if key in obj]
        if not values:
            if default is not None:
                return default
            raise ValueError(name)
        if any(type(v) is not int or v < 0 or v != values[0] for v in values):
            raise ValueError(name)
        return values[0]

    inputs = source.get("input_tokens_details", {})
    outputs = source.get("output_tokens_details", {})
    if not isinstance(inputs, dict) or not isinstance(outputs, dict):
        raise ValueError("invalid token details")
    inp, out = counter("input_tokens"), counter("output_tokens")
    cached = counter("cached_input_tokens", inputs, "cached_tokens")
    # Antigravity /v1/responses omits cache_write_tokens when zero; default cleanly to 0.
    write = counter("cache_write_input_tokens", inputs, "cache_write_tokens", default=0)
    thinking = counter("reasoning_output_tokens", outputs, "reasoning_tokens")
    total = counter("total_tokens") if "total_tokens" in source else inp + out
    if cached + write > inp or thinking > out or total != inp + out:
        raise ValueError("inconsistent usage")
    raw = dict(input_tokens=inp, cached_input_tokens=cached, cache_write_input_tokens=write,
               output_tokens=out, reasoning_output_tokens=thinking, total_tokens=total)
    return raw, dict(uncached=inp - cached - write, cached=cached, cache_write=write,
                     output=out - thinking, thinking=thinking, total_tokens=total)


@dataclass(frozen=True)
class Route:
    provider: str
    base_url: str = field(repr=False)
    headers: dict = field(repr=False)
    settings: dict = field(default_factory=dict, repr=False)

    @property
    def endpoint_id(self):
        return self.base_url.rstrip("/")

    def connect(self, timeout):
        url = urlsplit(self.base_url)
        if not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError("invalid upstream URL")
        if url.scheme == "https":
            client = http.client.HTTPSConnection
        elif url.scheme == "http" and url.hostname in ("localhost", "127.0.0.1", "::1"):
            client = http.client.HTTPConnection
        else:
            raise ValueError("upstream must use HTTPS or loopback")
        return client(url.hostname, url.port, timeout=timeout), url.path.rstrip("/")

    def identifier(self, value):
        if (isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:@/-]{1,256}", value)
                and self.is_public(value)):
            return value
        return None

    def is_public(self, value):
        return not re.search(r"\bsk-|bearer ", value, re.I) and not any(
            v.split(" ")[-1] in value for v in self.headers.values() if v)


def load_route(provider=PROVIDER):
    home = Path.home() / ".codex"
    config = tomllib.loads((home / "config.toml").read_text())
    section_name = config.get("model_provider", "openai")
    section = config.get("model_providers", {}).get(section_name, {})
    url = section.get("base_url") or config.get("openai_base_url") or config.get("base_url")
    headers = dict(section.get("http_headers", {}))
    if not any(k.lower() in ("authorization", "api-key", "x-api-key") for k in headers):
        token = section.get("experimental_bearer_token")
        if not token:
            auth = json.loads((home / "auth.json").read_text())
            token = auth.get("OPENAI_API_KEY") or (auth.get("tokens") or {}).get("access_token")
        if not token:
            raise ValueError("missing provider authentication")
        headers["Authorization"] = "Bearer " + token
    if not url or not re.fullmatch(r"[\w.-]+", section_name):
        raise ValueError("missing provider route")
    settings = {k: section[k] for k in ("name", "wire_api", "requires_openai_auth",
                "supports_websockets", "supports_standalone_web_search") if k in section}
    settings["proxy_provider"] = section_name
    settings["env_header_names"] = sorted(section.get("env_http_headers", {}))
    return Route(provider, url.rstrip("/"), headers, settings)


def observed_headers(route, response):
    fields = {}
    for key in BUILD_HEADERS:
        value = response.getheader(key)
        if value and re.fullmatch(r"[A-Za-z0-9:.,_+ /-]{1,128}", value) and route.is_public(value):
            fields[key] = value
    return fields


def local_forwarder(route):
    """Only retain safe loopback endpoints from the process listening on this port."""
    url = urlsplit(route.endpoint_id)
    if url.hostname not in ("localhost", "127.0.0.1") or not url.port:
        return None
    try:
        listeners = subprocess.check_output(
            ["lsof", "-nP", f"-iTCP:{url.port}", "-sTCP:LISTEN", "-Fp"],
            timeout=3, stderr=subprocess.DEVNULL, text=True)
        for pid in re.findall(r"^p(\d+)$", listeners, re.M):
            cmd = subprocess.check_output(["ps", "-ww", "-p", pid, "-o", "command="],
                                          timeout=3, stderr=subprocess.DEVNULL, text=True)
            if not re.match(r"^\s*(?:\S*/)?eramesh\s", cmd):
                continue
            entries = re.findall(r"(?:^|\s)--forward(?:=|\s+)(\S+)", cmd)
            endpoint = f"127.0.0.1:{url.port}"
            forwards = [re.findall(r"(?<![\d.])127\.0\.0\.1:\d{1,5}\b", e) for e in entries]
            return {"program": "eramesh", "forwards": sorted(f for f in forwards if endpoint in f)}
    except (OSError, subprocess.SubprocessError, UnicodeError):
        pass
    return None


def attest_route_evidence(route, model=MODEL, provider=PROVIDER):
    if (route.provider != provider or not route.identifier(model)
            or not re.fullmatch(r"[\w.-]+", model)):
        raise ValueError("invalid catalog route")
    expected_owner = "openai" if provider == "cliproxyapi" else provider
    conn, prefix = route.connect(30)
    try:
        if prefix != "/v1" or not route.identifier(route.provider):
            raise ValueError("invalid catalog route")
        path = prefix + "/models/" + model
        timestamp = now()
        conn.request("GET", path, headers=route.headers)
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError("model attestation unavailable")
        catalog = json.load(response, object_pairs_hook=unique_object)
        if not isinstance(catalog, dict):
            raise ValueError("invalid model attestation")
        owner = route.identifier(catalog.get("owned_by"))
        if catalog.get("id") != model or owner != expected_owner:
            raise ValueError("invalid model attestation")
        created = catalog.get("created") if owner == "openai" else None
        if created is not None and (type(created) is not int or created < 0):
            raise ValueError("invalid model creation time")
        build = observed_headers(route, response)
        headers = build.copy()
        date = response.getheader("Date")
        if date and re.fullmatch(r"\w{3}, \d{2} \w{3} \d{4} \d\d:\d\d:\d\d GMT", date):
            headers["Date"] = date
    finally:
        conn.close()

    settings = dict(base_url=route.endpoint_id,
                    header_names=sorted(k for k in route.headers if route.identifier(k)),
                    env_header_names=[k for k in route.settings.get("env_header_names", [])
                                      if route.identifier(k)])
    for key in ("name", "wire_api", "proxy_provider"):
        value = route.settings.get(key)
        if (isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_. -]{1,128}", value)
                and route.is_public(value)):
            settings[key] = value
    for key in ("requires_openai_auth", "supports_websockets", "supports_standalone_web_search"):
        if type(route.settings.get(key)) is bool:
            settings[key] = route.settings[key]
    effective = dict(model_provider=route.provider, model_providers={route.provider: settings},
                     local_forwarder=local_forwarder(route), proxy_build=build or None,
                     upstream_proxy_config_exposed=False, upstream_selection=None,
                     upstream_fallback=None, broker_fallback=False, comparison_scope="route_matched",
                     snapshot_unexposed_by_provider=True)
    route_digest = "sha256:" + canonical_digest(effective)
    receipt = dict(timestamp=timestamp, method="GET", path=path, status=response.status,
                   id=model, owned_by=owner, headers=headers, route_digest=route_digest)
    version = f"{model}@owned_by={owner}"
    if created is not None:
        receipt["created"] = created
        version = f"{model}@created={created}"
    return version, receipt, effective, route_digest


def attest_model_revision(route=None, model=MODEL, provider=PROVIDER):
    return attest_route_evidence(route or load_route(provider), model, provider)[0]


class Parser:
    """Consume copies of upstream chunks. Retain only allowlisted receipt fields."""
    def __init__(self, route, response):
        self.route = route
        self.sse = response.headers.get_content_type() == "text/event-stream"
        self.buffer = bytearray()
        self.data = []
        self.event = ""
        self.terminal = False
        self.received = False
        request_id = next((response.getheader(k) for k in
                           ("X-Cpa-Trace-Id", "X-Request-Id", "OpenAI-Request-Id")
                           if response.getheader(k)), None)
        self.info = dict(status_code=response.status, request_id=route.identifier(request_id),
                         response_id=None, response_model=None, service_tier=None,
                         provisional_service_tier=None, terminal_service_tier=None,
                         proxy_build=observed_headers(route, response) or None, tool_calls=0,
                         generated=False, raw_usage=None, usage=aggregate([]), actual_usd=None)

    def feed(self, chunk):
        self.received = True
        self.buffer.extend(chunk)
        if self.sse:
            lines = self.buffer.split(b"\n")
            self.buffer = lines.pop()
            for line in lines:
                self.line(bytes(line).rstrip(b"\r"))

    def line(self, line):
        if line.startswith(b"event:"):
            self.event = line[6:].strip().decode("ascii", "ignore")
        elif line.startswith(b"data:"):
            self.data.append(line[5:].lstrip())
        elif not line:
            if self.data:
                self.parse(b"\n".join(self.data))
            self.data.clear()
            self.event = ""

    def finish(self):
        if self.sse:
            self.line(bytes(self.buffer).rstrip(b"\r"))
            self.line(b"")
        elif self.buffer:
            self.parse(self.buffer)

    def parse(self, data):
        if data.strip() == b"[DONE]":
            return
        try:
            obj = json.loads(data)
        except (ValueError, UnicodeError):
            return
        if not isinstance(obj, dict):
            return
        event = obj.get("type", self.event)
        body = obj.get("response", obj)
        if not isinstance(body, dict):
            return
        info = self.info
        if (event in ("response.created", "response.completed", "response.incomplete")
                or (event not in ("error", "response.failed")
                    and body.get("id") and (info["status_code"] < 400 or "response" in obj))
                or body.get("output") or str(event).endswith(".delta")):
            info["generated"] = True
        if event == "response.output_item.added" and not self.terminal:
            info["generated"] = True
            item = obj.get("item")
            if isinstance(item, dict) and item.get("type") in CALL_TYPES:
                info["tool_calls"] += 1
        if self.sse and not body.get("error") and event not in (
            "response.created", "response.completed",
            "response.failed", "response.incomplete", "error",
        ):
            return
        if event in ("response.failed", "error") or body.get("status") == "failed" or body.get("error"):
            info["failed"] = True
            err_candidates = [obj, body]
            for src in (obj.get("error"), body.get("error")):
                if isinstance(src, dict):
                    err_candidates.append(src)
            for err in err_candidates:
                code = err.get("code")
                status = err.get("status")
                if type(code) is int and 100 <= code <= 999:
                    info.setdefault("error_code", code)
                elif isinstance(code, str) and self.route.identifier(code):
                    info.setdefault("error_code", code)
                if isinstance(status, str) and self.route.identifier(status):
                    info.setdefault("error_status", status)
                if code in (429, "429") or status == "RESOURCE_EXHAUSTED":
                    info["rate_limited"] = True
        self.terminal = (not self.sse or event in ("response.completed", "response.incomplete"))
        for src, dst in (("id", "response_id"), ("model", "response_model")):
            if body.get(src):
                info[dst] = self.route.identifier(body[src])
        reasoning = body.get("reasoning")
        if isinstance(reasoning, dict) and reasoning.get("effort"):
            info["response_effort"] = self.route.identifier(reasoning["effort"])
        tier = self.route.identifier(body.get("service_tier"))
        if self.terminal and not info.get("failed") and info["status_code"] < 300:
            info["terminal_service_tier"] = tier
            if isinstance(body.get("output"), list):
                info["tool_calls"] = sum(isinstance(item, dict) and item.get("type") in CALL_TYPES
                                         for item in body["output"])
        elif event == "response.created":
            info["provisional_service_tier"] = tier
        info["service_tier"] = info["terminal_service_tier"] or info["provisional_service_tier"]
        usage = body.get("usage")
        if usage is not None:
            try:
                info["raw_usage"], info["usage"] = normalize(usage)
            except (ValueError, TypeError, AttributeError):
                info["invalid_usage"] = True
            else:
                info.pop("invalid_usage", None)
        for src in (body, usage):
            if isinstance(src, dict):
                billed = src.get("actual_usd", src.get("cost_usd"))
                if type(billed) in (int, float) and math.isfinite(billed) and billed >= 0:
                    info["actual_usd"] = billed
                for key in ("context_tier", "prompt_cache_retention", "cache_lifetime"):
                    if src.get(key):
                        info[key] = self.route.identifier(src[key])


def summarize(records, rates=RATES):
    attempts = [a for r in records for a in r["attempts"]]
    usage = aggregate(r["usage"] for r in records)
    paid = [a["actual_usd"] for a in attempts]
    return dict(calls=sum(r["calls"] for r in records), usage=usage, normalized_usd=price(usage, rates),
                usage_complete=all(not a["generated"] or bool(a.get("raw_usage")) for a in attempts),
                actual_usd=sum(paid) if paid and None not in paid else None,
                infra_errors=[r["error"] for r in records if r.get("infra_error")],
                rejections=[r["error"] for r in records if not r["attempts"]],
                request_ids=[a["request_id"] for a in attempts if a.get("request_id")],
                tool_calls=sum(a["tool_calls"] for a in attempts),
                service_tiers=sorted({a["terminal_service_tier"] for a in attempts
                                      if a.get("terminal_service_tier") and not a.get("error")}),
                provisional_service_tiers=sorted({a["provisional_service_tier"] for a in attempts
                                                  if a.get("provisional_service_tier")}),
                pre_gen_retries=sum(r.get("pre_gen_retries", r.get("transport_retries", 0)) for r in records),
                transport_retries=sum(r.get("transport_retries", 0) for r in records))


class Server(socketserver.ThreadingUnixStreamServer):
    def handle_error(self, request, client_address):
        # Never print an exception containing upstream headers or client payloads.
        self.broker.fault.set()


class Broker:
    def __init__(self, socket_path, arm, requests_path, *, task_id="", route=None,
                 version=None, max_calls=None, profile=None):
        self.path = Path(socket_path)
        self.arm = arm
        self.task_id = task_id
        self.profile = profile or Profile()
        cap = self.profile.max_calls if arm == "rw-loop" else CAPS[arm]
        self.max_calls = cap if max_calls is None else min(max_calls, cap)
        self.requests_path = Path(requests_path)
        self.route = route or load_route(self.profile.provider)
        if self.route.provider != self.profile.provider:
            raise ValueError("profile provider does not match route")
        self.version = version or attest_model_revision(
            self.route, self.profile.model, self.profile.provider)
        self.lock = threading.Lock()
        self.stopping = threading.Event()
        self.fault = threading.Event()
        self.deadline = None
        self.active = None
        self.active_generated = False
        self.idle = threading.Event()
        self.idle.set()
        self.server = None

    def start(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.requests_path.parent.mkdir(parents=True, exist_ok=True)
        self.requests_path.touch(exist_ok=False)
        self.server = Server(str(self.path), Handler)
        self.server.broker = self
        self.path.chmod(0o600)
        self.thread = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        self.thread.start()
        return self

    def stop(self):
        if self.server is None:
            return
        self.stopping.set()
        self.server.shutdown()
        if self.active_generated:
            self.idle.wait(30.0)
        conn = self.active
        sock = conn.sock if conn else None
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        self.server.server_close()
        self.thread.join()
        self.path.unlink(missing_ok=True)
        self.server = None

    __enter__ = start

    def __exit__(self, *args):
        self.stop()

    def get_cell_summary(self):
        with self.lock:
            summary = self._summary()
            if self.fault.is_set():
                summary["infra_errors"].append("broker_fault")
            return summary

    def _records(self):
        return [json.loads(line) for line in self.requests_path.read_text().splitlines()]

    def _summary(self):
        return summarize(self._records(), self.profile.rates)

    def check(self, body):
        if not isinstance(body, dict) or body.get("model") != self.profile.model:
            return "model"
        reasoning = body.get("reasoning")
        codex = self.arm == "stock" and self.profile.stock_client == "codex"
        if (codex or reasoning is not None) and (
            not isinstance(reasoning, dict) or reasoning.get("effort") != self.profile.effort
        ):
            return "effort"
        tools = body.get("tools", [])
        if not isinstance(tools, list):
            return "tools"
        if self.arm != "stock":
            loop = self.arm == "rw-loop"
            if not loop and "tools" not in body:
                return "tools"
            if (body.get("tool_choice") not in ((None, "none", "auto") if loop else (None, "none"))
                    or len(tools) > (RW_LOOP_MAX_TOOLS if loop else 0)):
                return "tools"
            names = set()
            for tool in tools:
                if (not isinstance(tool, dict) or tool.get("type") != "function"
                        or not isinstance(tool.get("name"), str)
                        or tool["name"] not in RW_LOOP_ALLOWED_TOOLS or tool["name"] in names):
                    return "tools"
                names.add(tool["name"])
            if (body.get("store", False) is not False or "additional_tools" in body
                    or type(body.get("parallel_tool_calls", False)) is not bool
                    or not isinstance(body.get("instructions", ""), str)):
                return "settings"
            items = body.get("input")
            if not isinstance(items, (str, list)):
                return "input"
            for item in items if isinstance(items, list) else ():
                if not isinstance(item, dict):
                    return "input"
                if any(key in item for key in ("additional_tools", "tool_calls", "tools", "tool_call_id")):
                    return "tools"
                kind = item.get("type", "message")
                if loop and kind == "reasoning":
                    if not isinstance(item.get("encrypted_content"), str):
                        return "tools"
                elif loop and kind in ("function_call", "function_call_output"):
                    if kind == "function_call" or "name" in item:
                        if (not isinstance(item.get("name"), str)
                                or item["name"] not in RW_LOOP_ALLOWED_TOOLS):
                            return "tools"
                elif kind != "message" or item.get("role") not in ("user", "assistant", "developer", "system"):
                    return "tools"
                allow_images = loop and kind == "function_call_output"
                for key in ("content", "output"):
                    if key in item and not valid_rw_content(item[key], allow_images=allow_images):
                        return "tools"
        else:
            allowed = CODEX_ALLOWED_TOOLS if codex else STOCK_ALLOWED_TOOLS

            def bare_name(name):
                if not isinstance(name, str):
                    return None
                if codex and "." in name:
                    ns, _, leaf = name.partition(".")
                    if ns in CODEX_ALLOWED_NAMESPACES:
                        return leaf
                return name

            def valid_tool(tool):
                if not isinstance(tool, dict):
                    return False
                if codex and tool.get("type") == "local_shell":
                    return True
                if codex and tool.get("type") == "namespace":
                    ns_name = tool.get("name")
                    ns_tools = tool.get("tools")
                    return (ns_name in CODEX_ALLOWED_NAMESPACES and isinstance(ns_tools, list)
                            and all(valid_tool(sub) for sub in ns_tools))
                name = bare_name(tool.get("name"))
                if tool.get("type") == "custom":
                    return codex and name in CODEX_ALLOWED_CUSTOM
                return (tool.get("type") == "function" and isinstance(name, str)
                        and name in allowed and name not in STOCK_DENIED_TOOLS)

            if not all(valid_tool(tool) for tool in tools):
                return "tools"
            tool_choice = body.get("tool_choice")
            if isinstance(tool_choice, dict):
                if not valid_tool(tool_choice):
                    return "tools"
            elif tool_choice not in (None, "auto", "none", "required"):
                return "tools"
            if (body.get("store", False) is not False or "additional_tools" in body
                    or not isinstance(body.get("instructions", ""), str)):
                return "settings"
            items = body.get("input")
            if not isinstance(items, (str, list)):
                return "input"
            for item in items if isinstance(items, list) else ():
                if not isinstance(item, dict):
                    return "input"
                kind = item.get("type", "message")
                if codex and kind == "additional_tools":
                    if (item.get("role") not in ("developer", "system")
                            or not isinstance(item.get("tools"), list)
                            or not all(valid_tool(t) for t in item["tools"])):
                        return "tools"
                    continue
                if any(key in item for key in ("additional_tools", "tool_calls", "tools")):
                    return "tools"
                if kind == "reasoning":
                    if not isinstance(item.get("encrypted_content"), str):
                        return "tools"
                elif kind in ("function_call", "function_call_output"):
                    if kind == "function_call" or "name" in item:
                        if not valid_tool({"type": "function", "name": item.get("name")}):
                            return "tools"
                elif codex and kind in ("custom_tool_call", "custom_tool_call_output"):
                    if ((kind == "custom_tool_call" or "name" in item)
                            and bare_name(item.get("name")) not in CODEX_ALLOWED_CUSTOM):
                        return "tools"
                elif kind != "message" or item.get("role") not in ("user", "assistant", "developer", "system"):
                    return "tools"
                allow_images = kind == "function_call_output" or (codex and kind == "custom_tool_call_output")
                for key in ("content", "output"):
                    if key in item and not valid_rw_content(item[key], allow_images=allow_images):
                        return "tools"
        if (body.get("previous_response_id") or body.get("conversation") or body.get("background")
                or body.get("n", 1) != 1 or body.get("service_tier") not in (None, "auto", "default")
                or any(body.get(k) is not None for k in ("temperature", "top_p", "prompt"))):
            return "settings"
        return None


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, *args):
        pass

    def __getattr__(self, name):
        if name.startswith("do_"):
            return self.dispatch
        raise AttributeError(name)

    def reply(self, status, content_type="application/json", payload=None, request_id=None):
        self.close_connection = True
        try:
            self.send_response_only(status)
            self.send_header("Content-Type", content_type)
            if request_id:
                self.send_header("X-Request-Id", request_id)
            self.send_header("Connection", "close")
            self.end_headers()
            if payload:
                self.wfile.write(payload)
        except OSError:
            self.disconnected = True

    def dispatch(self):
        broker = self.server.broker
        start = time.monotonic()
        self.disconnected = False
        row = dict(id=broker.task_id, arm=broker.arm, timestamp=now(),
                   model=broker.profile.model, effort=broker.profile.effort,
                   provider=broker.route.provider, endpoint_id=broker.route.endpoint_id,
                   version=broker.version, tool_schema_sha256=canonical_digest([]), tool_names=[],
                   attempts=[], transport_retries=0, pre_gen_retries=0, infra_error=False)
        # Serialize across client sockets through receipt commit. A second request
        # cannot race a streaming response's final usage or generation count.
        with broker.lock:
            try:
                self.process(row)
            except Exception:
                row.update(error="broker_fault", status_code=502, infra_error=True)
                broker.fault.set()
            attempts = row["attempts"]
            row["tool_calls"] = sum(a["tool_calls"] for a in attempts)
            row["calls"] = sum(int(a["generated"]) for a in attempts)
            row["usage"] = aggregate(a["usage"] for a in attempts)
            row["usage_complete"] = all(not a["generated"] or bool(a.get("raw_usage")) for a in attempts)
            row["normalized_usd"] = price(row["usage"], broker.profile.rates)
            row["seconds"] = time.monotonic() - start
            if attempts:
                for key in ("request_id", "response_id", "response_model", "response_effort", "service_tier",
                            "provisional_service_tier", "terminal_service_tier", "proxy_build", "raw_usage"):
                    row[key] = attempts[-1].get(key)
            with broker.requests_path.open("a") as log:
                print(json.dumps(row, allow_nan=False), file=log)
            if not getattr(self, "sent", False):
                self.reply(row["status_code"], payload=b'{"error":{"message":"broker rejected request"}}')

    def process(self, row):
        broker = self.server.broker
        row.update(status_code=403, error="route")
        if self.command != "POST" or self.path != "/v1/responses" or self.requestline.split()[1] != self.path:
            return
        row["error"] = "body"
        if (self.headers.get("Transfer-Encoding") or self.headers.get("Content-Encoding")
                or len(self.headers.get_all("Content-Length", [])) != 1):
            return
        try:
            size = int(self.headers["Content-Length"])
            if not 0 < size <= 64 * 1024 * 1024:
                return
            data = self.rfile.read(size)
            if len(data) != size:
                return
            body = json.loads(data, object_pairs_hook=unique_object)
            if isinstance(body, dict):
                tools = body.get("tools", [])
                extracted = list(tools) if isinstance(tools, list) else []
                for item in body.get("input", []) if isinstance(body.get("input"), list) else ():
                    if isinstance(item, dict) and item.get("type") == "additional_tools" and isinstance(item.get("tools"), list):
                        extracted.extend(item["tools"])
                row["tool_schema_sha256"] = canonical_digest(extracted)
                names = []
                for t in extracted:
                    if not isinstance(t, dict):
                        continue
                    if t.get("type") == "namespace" and isinstance(t.get("tools"), list):
                        ns = t.get("name", "")
                        for sub in t["tools"]:
                            if isinstance(sub, dict) and (sub.get("name") or sub.get("type")):
                                leaf = sub.get("name") or sub.get("type", "")
                                names.append(broker.route.identifier(f"{ns}.{leaf}" if ns else leaf))
                    elif t.get("name") or t.get("type"):
                        names.append(broker.route.identifier(t.get("name") or t.get("type", "")))
                row["tool_names"] = names
        except (ValueError, OSError, RecursionError):
            return
        if error := broker.check(body):
            row["error"] = error
            return
        row["body_sha256"] = digest(data)
        row["tool_count"] = len(body.get("tools", []))
        records = broker._records()
        summary = summarize(records, broker.profile.rates)
        if summary["infra_errors"] or broker.fault.is_set() or broker.stopping.is_set():
            row.update(status_code=503, error="stopped")
            return
        if broker.arm == "rw-loop" and summary["tool_calls"] > broker.profile.max_tool_calls:
            row.update(status_code=429, error="tool_limit")
            return
        if summary["calls"] >= broker.max_calls:
            row.update(status_code=429, error="call_limit")
            return
        remaining = broker.profile.token_limit - summary["usage"]["total_tokens"]
        max_output = body.get("max_output_tokens")
        if remaining <= 0 or (type(max_output) is int and max_output > remaining):
            row.update(status_code=429, error="token_limit")
            return
        if broker.profile.strict_token_ceiling and summary["calls"] >= 1:
            records = broker._records()
            last_input = 0
            for prev in reversed(records):
                if prev.get("calls", 0) > 0:
                    u = prev.get("usage", {})
                    last_input = u.get("uncached", 0) + u.get("cached", 0) + u.get("cache_write", 0)
                    break
            effective_bytes = effective_request_bytes(body, len(data))
            est_next = max(last_input, effective_bytes // 4) + 16_384
            if est_next > remaining:
                row.update(status_code=429, error="token_limit")
                return
        if broker.profile.reject_duplicate_generated and any(
            prev.get("body_sha256") == row["body_sha256"] and prev.get("calls", 0) > 0
            for prev in records
        ):
            row.update(status_code=409, error="duplicate_request")
            return
        del row["error"]
        for attempt_index in range(PRE_GEN_MAX_RETRIES + 1):
            if broker.deadline and time.monotonic() >= broker.deadline:
                row.update(status_code=429, error="deadline")
                return
            row["transport_retries"] = attempt_index
            row["pre_gen_retries"] = attempt_index
            attempt = self.forward(data)
            row["attempts"].append(attempt)
            row["status_code"] = attempt["status_code"] or 502
            if not getattr(self, "sent", False):
                if attempt.get("error") == "http_429_sse":
                    row["status_code"] = 429
                elif attempt.get("error") and row["status_code"] < 400:
                    row["status_code"] = 502
            if not attempt.get("error"):
                return
            remaining -= attempt["usage"]["total_tokens"]
            if (attempt_index < PRE_GEN_MAX_RETRIES and attempt.get("retryable")
                    and not attempt["generated"] and not getattr(self, "sent", False)
                    and remaining > 0 and (type(max_output) is not int or max_output <= remaining)):
                wait = PRE_GEN_RETRY_WAIT if not broker.deadline else min(
                    PRE_GEN_RETRY_WAIT, max(0, broker.deadline - time.monotonic()))
                attempt["retry_wait_seconds"] = wait
                if not broker.stopping.wait(wait):
                    continue
            row.update(error=attempt["error"], infra_error=attempt["infra_error"])
            return

    def forward(self, data):
        broker = self.server.broker
        start = time.monotonic()
        timeout = max(0.01, broker.deadline - start) if broker.deadline else 1200
        conn, prefix = broker.route.connect(timeout)
        broker.active = conn
        broker.active_generated = False
        broker.idle.clear()
        parser = None
        info = dict(status_code=None, request_id=None, generated=False, tool_calls=0, usage=aggregate([]), actual_usd=None)
        try:
            conn.request("POST", prefix + "/responses", data, {
                **broker.route.headers, "Content-Type": "application/json", "Accept-Encoding": "identity",
            })
            with conn.getresponse() as response:
                parser = Parser(broker.route, response)
                info = parser.info
                ok = 200 <= response.status < 300
                pending = bytearray()
                while chunk := response.read1(65536):
                    parser.feed(chunk)
                    if info["generated"]:
                        broker.active_generated = True
                    if ok and not self.disconnected:
                        if not getattr(self, "sent", False):
                            if parser.sse and not info["generated"] and not parser.terminal:
                                pending.extend(chunk)
                                continue
                            self.sent = True
                            self.reply(response.status, "text/event-stream" if parser.sse else "application/json",
                                       request_id=info["request_id"])
                            if pending and not self.disconnected:
                                try:
                                    self.wfile.write(pending)
                                except OSError:
                                    self.disconnected = True
                                pending.clear()
                        if not self.disconnected:
                            try:
                                self.wfile.write(chunk)
                            except OSError:
                                # Finish metering even if the solver closes the stream.
                                self.disconnected = True
                parser.finish()
                if (ok and not self.disconnected and not getattr(self, "sent", False)
                        and pending and (info["generated"] or parser.terminal)):
                    self.sent = True
                    self.reply(response.status, "text/event-stream" if parser.sse else "application/json",
                               request_id=info["request_id"])
                    if not self.disconnected:
                        try:
                            self.wfile.write(pending)
                        except OSError:
                            self.disconnected = True
                    pending.clear()
                if response.length or (ok and not parser.received):
                    raise http.client.IncompleteRead(b"")
                if not ok:
                    info.update(error=f"http_{response.status}", infra_error=response.status in
                                (401, 403, 408, 429) or response.status >= 500,
                                retryable=response.status == 429 and not info["generated"])
                elif info.get("failed"):
                    if parser.sse and info.get("rate_limited") and not info["generated"]:
                        info.update(error="http_429_sse", infra_error=True, retryable=True)
                    else:
                        info.update(error="response_failed", infra_error=True, retryable=False)
                elif not parser.terminal:
                    info.update(
                        error="truncated",
                        infra_error=True,
                        retryable=(not info["generated"]) and (not getattr(self, "sent", False)),
                    )
                elif info["response_model"] != broker.profile.model:
                    info.update(error="model_mismatch", infra_error=True, retryable=False)
                elif not info["response_id"]:
                    info.update(error="missing_id", infra_error=True, retryable=False)
                elif not info["usage"]["total_tokens"]:
                    info.update(error="missing_usage", infra_error=True, retryable=False)
                elif not info["request_id"]:
                    info["request_id"] = info["response_id"]
        except TRANSPORT as exc:
            if broker.stopping.is_set() and not info["generated"]:
                info.update(error="deadline", error_detail=type(exc).__name__,
                            infra_error=False, retryable=False)
            else:
                info.update(error="transport", error_detail=type(exc).__name__, infra_error=True,
                            retryable=(not info["generated"]) and (not getattr(self, "sent", False)))
        finally:
            broker.active = None
            broker.active_generated = False
            broker.idle.set()
            conn.close()
        if info["generated"]:
            info["retryable"] = False
        if info.get("invalid_usage"):
            info.update(error="invalid_usage", infra_error=True, retryable=False)
        info.update(seconds=time.monotonic() - start, normalized_usd=price(info["usage"], broker.profile.rates))
        return info
