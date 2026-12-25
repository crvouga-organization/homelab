"""Private HTTP and node scheduling tests. No external servers or downloads."""
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[2] / "inference"))
import gateway
import node
import origin
import session as session_module
sys.path.pop(0)


def settings():
    return dict(ssh=None, backend="cpu", reserveMiB=512, budgetMiB=2048,
                models=[dict(model="small", state="serve", device="cpu", slots=1,
                             threads=2, memoryMiB=1536, context=2048, idleSeconds=30, tools=True)])


class Nodes(unittest.TestCase):
    def setUp(self):
        config = settings()
        config["models"].append(dict(config["models"][0], model="large", device="Vulkan0"))
        self.node = node.Node(config, {k: {"sha256": k} for k in ("small", "large")})
        self.engine = self.enterContext(patch.object(node, "Engine")).return_value
        self.hardware = self.enterContext(patch.object(node, "hardware", return_value={"deviceFreeMiB": {}}))
        self.memory = self.enterContext(patch.object(node, "memory", return_value=(8192, 4096)))
        self.enterContext(patch.object(node, "admission_memory", side_effect=lambda: self.memory()[1]))
        self.node.paths = {"small": {"llama.cpp": "a"}, "large": {"llama.cpp": "b"}}

    def test_cold_load_rejects_low_memory_and_wrong_device(self):
        self.memory.return_value = (8192, 2047)
        with self.assertRaises(node.Busy):
            self.node.acquire("small")
        self.memory.return_value = (8192, 4096)
        for devices in ({"Vulkan1": 4096}, {"Vulkan0": 512}):
            self.hardware.return_value["deviceFreeMiB"] = devices
            with self.assertRaises(node.Busy):
                self.node.acquire("large")
        self.engine.start.assert_not_called()

    def test_a_slot_that_is_being_cancelled_is_waited_for(self):
        self.engine.chat.return_value = [b"ok"]
        stream = self.node.run("chat", "small", {})
        next(stream)
        timer = threading.Timer(0.1, stream.close)
        timer.start()
        self.assertEqual(list(self.node.run("chat", "small", {})), [b"ok"])
        timer.join()

    @patch.object(node, "SLOT_WAIT", 0)
    def test_active_slot_blocks_stop_and_second_load_then_expires(self):
        self.hardware.return_value["deviceFreeMiB"] = {"Vulkan0": 4096}
        self.engine.chat.return_value = [b"ok"]
        stream = self.node.run("chat", "small", {})
        self.assertEqual(next(stream), b"ok")
        for action in ("load", "unload"):
            with self.assertRaises(node.Busy):
                list(self.node.run(action, "small", None))
        with self.assertRaises(node.Busy):
            self.node.acquire("large")
        self.node.expire()
        self.engine.close.assert_not_called()
        stream.close()
        self.node.last["small"] -= 31
        self.node.expire()
        self.engine.close.assert_called_once()
        self.assertFalse(self.node.engines)

    def test_a_cancelled_call_never_starts_or_is_hung_up(self):
        call = node.Call()
        call.cancel()
        self.assertEqual(list(self.node.run("chat", "small", {}, call)), [])
        self.engine.chat.assert_not_called()
        self.assertEqual(self.node.active["small"], 0)
        hung_up = []
        call.started(lambda: hung_up.append("late"))
        running = node.Call()
        running.started(lambda: hung_up.append("running"))
        running.cancel()
        self.assertEqual(hung_up, ["late", "running"])

    def test_shared_cache_and_download_failure(self):
        self.node.specs["small"]["state"] = "absent"
        self.node.catalog["large"] = self.node.catalog["small"]
        self.node.paths.clear()
        with patch.object(node.artifacts, "fetch", side_effect=OSError), patch.object(node.artifacts, "remove") as remove:
            self.node.reconcile()
            # The other alias uses the same file, so it is kept.
            remove.assert_called_once_with({"sha256": "small"}, {"small"})
        self.assertEqual(self.node.failures, {"large"})
        with self.assertRaises(node.Busy):
            self.node.acquire("large")

    def test_dedicated_node_keeps_one_healthy_engine_until_switch_or_pressure(self):
        self.node.config.update(keepOneLoaded=True, budgetMiB=8192)
        self.hardware.return_value = {"deviceFreeMiB": {"Vulkan0": 4096}}
        self.engine.chat.return_value = [b"ok"]
        stream = self.node.run("chat", "small", {})
        next(stream)
        with self.assertRaises(node.Busy):
            list(self.node.run("chat", "large", {}))
        stream.close()
        self.node.last["small"] -= 86401
        self.node.expire()
        self.engine.close.assert_not_called()
        list(self.node.run("chat", "large", {}))
        self.engine.close.assert_called_once()
        self.assertEqual(list(self.node.engines), ["large"])
        self.memory.return_value = (8192, 256)
        self.node.expire()
        self.assertFalse(self.node.engines)

    def test_only_explicit_switch_can_replace_an_idle_model(self):
        self.hardware.return_value = {"deviceFreeMiB": {"Vulkan0": 4096}}
        self.engine.chat.return_value = [b"ok"]
        stream = self.node.run("chat", "small", {})
        self.assertEqual(next(stream), b"ok")
        with self.assertRaises(node.Busy):
            list(self.node.run("targeted-chat", "large", {}))
        stream.close()
        with self.assertRaises(node.Busy):
            list(self.node.run("chat", "large", {}))
        self.engine.close.assert_not_called()
        self.assertEqual(list(self.node.run("targeted-chat", "large", {})), [b"ok"])
        self.engine.close.assert_called_once()
        self.assertEqual(list(self.node.engines), ["large"])


def replies(*chunks):
    yield from chunks


class ColdStart(unittest.TestCase):
    def test_only_cold_vllm_calls_get_the_extra_startup_window(self):
        config = settings()
        s = session_module.Session(config, {})
        self.assertEqual(s.request_timeout("load", "small"), 600)
        config["models"][0]["engine"] = "vllm"
        for action in ("chat", "targeted-chat", "load"):
            self.assertEqual(s.request_timeout(action, "small"), 2400)
        self.assertEqual(s.request_timeout("unload", "small"), 600)
        s.status = {"models": {"small": {"loaded": True}}}
        self.assertEqual(s.request_timeout("chat", "small"), 600)


class Routing(unittest.TestCase):
    def setUp(self):
        nodes = {"first": settings(), "second": settings()}
        nodes["first"]["models"][0]["tools"] = False
        self.router = gateway.Router({"nodes": nodes, "catalog": {}})
        for session in self.router.sessions.values():
            session.status = {"hardware": {"availableMiB": 4096},
                              "models": {"small": {"cached": True}}}
            session.sampled = time.monotonic()

    def test_routing(self):
        with self.router.reserve("small", None, {}) as (first, _):
            self.assertEqual(first[0], "first")
            with self.router.reserve("small", None, {}) as (second, _):
                self.assertEqual(second[0], "second")
                self.router.queue = 8
                with self.assertRaises(gateway.Failure) as error:
                    with self.router.reserve("small", None, {}):
                        self.fail()
                self.assertEqual(error.exception.status, 429)
        with self.router.reserve("small", None, {"tools": [{}]}) as (route, _):
            self.assertEqual(route[0], "second")
        self.router.sessions["second"].sampled -= 46
        for target, request in (("second", {}), (None, {"tools": [{}]}), (None, {"max_tokens": 2048})):
            with self.assertRaises(gateway.Failure):
                with self.router.reserve("small", target, request):
                    self.fail()

    def test_discovery_and_performance_follow_live_capacity(self):
        first, second = self.router.sessions.values()
        self.router.metrics["second", "small"]["tokensPerSecond"] = 10
        with self.router.reserve("small", None, {}) as (selected, _):
            self.assertEqual(selected[0], "second")
        first.status["models"]["small"]["loaded"] = True
        with self.router.reserve("small", None, {}) as (selected, _):
            self.assertEqual(selected[0], "first")
        first.status["hardware"]["availableMiB"] = 511
        second.status["hardware"]["admissionMiB"] = 1535
        self.assertEqual(self.router.models(), [])
        second.status["hardware"]["admissionMiB"] = 2048
        self.router.routes["second", "small"]["device"] = "Vulkan0"
        second.status["hardware"]["devices"] = ["Vulkan0"]
        second.status["hardware"]["deviceFreeMiB"] = {"Vulkan0": 1024}
        self.assertEqual(self.router.models(), [])
        second.status["hardware"]["deviceFreeMiB"]["Vulkan0"] = 2048
        self.assertEqual(self.router.models(), ["small"])

    def test_failure_releases_capacity_without_replaying(self):
        with self.assertRaises(gateway.Failure):
            with self.router.reserve("small", "first", {}):
                raise gateway.Failure(502)
        with self.router.reserve("small", None, {}) as (selected, _):
            self.assertEqual(selected[0], "second")
        stats = self.router.snapshot()["nodes"]["first"]["models"]["small"]
        self.assertEqual((stats["requests"], stats["errors"], stats["active"]), (1, 1, 0))

    def test_a_cold_start_reserves_memory_before_the_next_sample(self):
        session = self.router.sessions["first"]
        large = dict(session.node["models"][0], model="large")
        session.node["models"].append(large)
        self.router.routes["first", "large"] = large
        session.status["models"]["large"] = {"cached": True, "loaded": False}
        with self.router.reserve("large", "first", {}):
            with self.router.reserve("small", None, {}) as (selected, _):
                self.assertEqual(selected[0], "second")
            self.assertFalse(self.router.ready(("first", "small"), targeted=True))
        self.assertTrue(self.router.ready(("first", "small")))

    def test_dedicated_node_allows_switch_only_when_other_model_is_idle(self):
        session = self.router.sessions["first"]
        session.node.update(keepOneLoaded=True, budgetMiB=8192)
        large = dict(session.node["models"][0], model="large")
        session.node["models"].append(large)
        self.router.routes["first", "large"] = large
        session.status["models"]["large"] = {"cached": True, "loaded": True}
        key = ("first", "small")
        self.assertTrue(self.router.ready(key))
        self.assertTrue(self.router.ready(key, targeted=True))
        with self.router.reserve("large", "first", {}):
            self.assertFalse(self.router.ready(key, targeted=True))

    def test_a_cold_start_is_measured_before_its_reply_ends(self):
        # Without it the next request for another model was offered the room
        # the first one had just filled, and the node refused it.
        session = self.router.sessions["first"]
        large = dict(session.node["models"][0], model="large")
        session.node["models"].append(large)
        self.router.routes["first", "large"] = large
        session.status["models"]["large"] = {"cached": True, "loaded": False}
        warm = json.loads(json.dumps(session.status))
        warm["models"]["large"]["loaded"] = True
        reply = b'{"choices": []}'
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server:
            server.router = self.router
            server.token, server.admin = b"Bearer client", None
            with ThreadPoolExecutor(1) as pool, patch.object(
                    session, "rpc", side_effect=[replies(reply), replies(json.dumps(warm).encode()),
                                                 replies(reply)]) as rpc:
                pool.submit(server.serve_forever, 0.01)
                try:
                    for _ in range(2):
                        conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                        conn.request("POST", "/v1/chat/completions", json.dumps({"model": "large"}),
                                     {"Authorization": "Bearer client", "X-Homelab-Node": "first"})
                        with conn.getresponse() as response:
                            self.assertEqual(response.status, 200)
                            response.read()
                        conn.close()
                        self.assertFalse(self.router.ready(("first", "small")))
                finally:
                    server.shutdown()
        # Only the cold start pays for a sample.
        self.assertEqual([c.args[0] for c in rpc.call_args_list],
                         ["targeted-chat", "status", "targeted-chat"])

    def stream(self, rpc, read):
        session = self.router.sessions["first"]
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server:
            server.router = self.router
            server.token, server.admin = b"Bearer client", None
            with ThreadPoolExecutor(1) as pool, patch.object(session, "rpc", side_effect=rpc), \
                    patch.object(session, "refresh") as refresh:
                pool.submit(server.serve_forever, 0.01)
                conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                try:
                    conn.request("POST", "/v1/chat/completions", json.dumps({"model": "small", "stream": True}),
                                 {"Authorization": "Bearer client", "X-Homelab-Node": "first"})
                    with conn.getresponse() as response:
                        read(response, refresh)
                finally:
                    conn.close()
                    server.shutdown()

    def test_a_silent_start_keeps_the_stream_open_without_splitting_events(self):
        def rpc(*args, beat):
            self.assertEqual(beat, gateway.LOOK)
            yield from (b"", b'data: {"a"', b"", b": 1}\n\n", b"")
            raise gateway.Failure(502)

        def read(response, refresh):
            self.assertEqual(response.status, 200)
            self.assertEqual(response.getheader("X-Homelab-Node"), "first")
            self.assertEqual(response.read(), b': waiting\n\ndata: {"a": 1}\n\n: waiting\n\n'
                             b'data: {"error": {"message": "Bad Gateway", "code": 502}}\n\n')
            refresh.assert_called_once()

        with patch.object(gateway, "BEAT", 0):
            self.stream(rpc, read)

    def test_a_client_that_leaves_while_the_model_is_silent_ends_the_generation(self):
        for stream in (True, False):
            waiting, ended = threading.Event(), threading.Event()

            def rpc(*args, beat):
                try:
                    while True:
                        waiting.set()
                        time.sleep(0.01)
                        yield b""
                finally:
                    ended.set()

            with self.subTest(stream=stream), gateway.Server(("127.0.0.1", 0), gateway.Handler) as server:
                server.router, server.token, server.admin = self.router, b"Bearer client", None
                with ThreadPoolExecutor(1) as pool, patch.object(self.router.sessions["first"], "rpc", side_effect=rpc):
                    pool.submit(server.serve_forever, 0.01)
                    conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                    conn.request("POST", "/v1/chat/completions", json.dumps({"model": "small", "stream": stream}),
                                 {"Authorization": "Bearer client", "X-Homelab-Node": "first"})
                    self.assertTrue(waiting.wait(3))
                    self.assertFalse(ended.wait(0.1))
                    conn.close()
                    self.assertTrue(ended.wait(3))
                    server.shutdown()

    def test_a_client_that_leaves_ends_the_generation_and_its_reservation(self):
        ended = threading.Event()

        def rpc(*args, beat):
            try:
                while True:
                    yield b"data: {}\n\n"
                    time.sleep(0.01)
            finally:
                self.assertEqual(self.router.metrics["first", "small"]["active"], 1)
                ended.set()

        def read(response, refresh):
            response.read(10)
            response.close()

        self.stream(rpc, read)
        self.assertTrue(ended.wait(3))

    def test_an_unread_reply_is_cancelled_on_the_node(self):
        script = ("import json, sys\nsys.stdin.readline()\nkey = json.loads(sys.stdin.readline())[0]\n"
                  "print(json.dumps([key, 'b2s=', None]), flush=True)\n"
                  "later = json.loads(sys.stdin.readline())\n"
                  "print(json.dumps([key, None, None]), flush=True)\n"
                  "open(sys.argv[1], 'w').write(json.dumps(later[:2] == [key, 'cancel']))\n")
        with tempfile.TemporaryDirectory() as directory:
            result = Path(directory) / "result"
            session = self.router.sessions["first"]
            with patch.object(session_module, "command",
                              return_value=[sys.executable, "-c", script, str(result)]):
                chunks = session.rpc("chat", "small", {}, beat=0.05)
                while next(chunks) != b"ok":
                    pass
                self.assertEqual(next(chunks), b"")
                chunks.close()
                for _ in range(300):
                    if result.exists() and result.read_text():
                        break
                    time.sleep(0.01)
            self.assertEqual(result.read_text(), "true")

    def test_unload_releases_budget_before_the_next_request(self):
        session = self.router.sessions["first"]
        large = dict(session.node["models"][0], model="large")
        session.node["models"].append(large)
        self.router.routes["first", "large"] = large
        session.status["models"]["large"] = {"cached": True, "loaded": True}
        self.assertFalse(self.router.ready(("first", "small")))
        self.assertEqual(self.router.models("first"), ["large", "small"])
        self.router.metrics["first", "large"]["active"] = 1
        self.assertEqual(self.router.models("first"), ["large"])
        self.router.metrics["first", "large"]["active"] = 0
        fresh = json.loads(json.dumps(session.status))
        fresh["models"]["large"]["loaded"] = False
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server:
            server.router = self.router
            server.token, server.admin = b"Bearer client", b"Bearer operator"
            with ThreadPoolExecutor(1) as pool, patch.object(
                    session, "rpc", side_effect=[[], [json.dumps(fresh).encode()]]) as rpc:
                pool.submit(server.serve_forever, 0.01)
                try:
                    conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                    conn.request("POST", "/unload", json.dumps({"model": "large"}),
                                 {"Authorization": "Bearer operator", "X-Homelab-Node": "first"})
                    with conn.getresponse() as response:
                        self.assertEqual(response.status, 200)
                        self.assertTrue(self.router.ready(("first", "small")))
                    self.assertEqual([c.args[0] for c in rpc.call_args_list], ["unload", "status"])
                    conn.close()
                finally:
                    server.shutdown()

    def test_refresh_failure_drops_previous_capacity(self):
        session = self.router.sessions["first"]
        with patch.object(session, "rpc", side_effect=gateway.Failure(504)):
            with self.assertRaises(gateway.Failure):
                session.refresh()
        self.assertFalse(self.router.ready(("first", "small")))

    def test_llama_cpp_provider_scopes_discovery_and_private_controls(self):
        session = self.router.sessions["first"]
        state = session.status["models"]["small"]
        state.update(loaded=True, args=["private"], stats={"private": 1})
        self.router.sessions["second"].status["models"] = {}
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server:
            server.router = self.router
            server.token, server.admin = b"Bearer client", b"Bearer operator"

            def request(path, target="first", token="operator", expected=200):
                headers = {"Authorization": "Bearer " + token, "X-Homelab-Node": target}
                conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                try:
                    if path in ("/models", "/v1/models"):
                        conn.request("GET", path, headers=headers)
                    else:
                        conn.request("POST", path, json.dumps({"model": "small"}), headers)
                    with conn.getresponse() as response:
                        self.assertEqual(response.status, expected)
                        return json.load(response)
                finally:
                    conn.close()

            with ThreadPoolExecutor(1) as pool, patch.object(session, "rpc", return_value=[]) as rpc, \
                    patch.object(session, "refresh") as refresh:
                pool.submit(server.serve_forever, 0.01)
                try:
                    self.assertEqual(request("/v1/models", "second")["data"], [])
                    request("/v1/models", "missing", expected=404)
                    discovery = request("/v1/models", token="client")
                    self.assertEqual(discovery["data"][0].pop("homelab"), {"ready_nodes": ["first"]})
                    self.assertEqual(request("/models"), discovery)
                    self.assertEqual(request("/models")["data"][0]["status"], {"value": "loaded"})
                    for path in ("/models", "/models/load", "/models/unload"):
                        request(path, token="client", expected=404)
                    rpc.assert_not_called()
                    for action in ("unload", "load"):
                        self.assertEqual(request("/models/" + action), {"success": True})
                        rpc.assert_called_with(action, "small")
                    self.assertEqual(refresh.call_count, 2)
                finally:
                    server.shutdown()

    def test_http_authorization_and_discovery(self):
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server:
            server.router = self.router
            server.token, server.admin = b"Bearer client", b"Bearer operator"
            with ThreadPoolExecutor(1) as pool:
                pool.submit(server.serve_forever, 0.01)
                try:
                    for token, path, status in (
                            ("", "/v1/models", 401), ("client", "/metrics", 404),
                            ("client", "/v1/models", 200), ("operator", "/metrics", 200)):
                        conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                        conn.request("GET", path, headers={"Authorization": "Bearer " + token})
                        with conn.getresponse() as response:
                            self.assertEqual(response.status, status)
                            result = json.load(response)
                            if path == "/v1/models" and status == 200:
                                self.assertEqual([m["id"] for m in result["data"]], ["small"])
                        conn.close()
                finally:
                    server.shutdown()

    def test_tunnel_only_accepts_the_https_client_api(self):
        with gateway.PublicServer(("127.0.0.1", 0), gateway.PublicHandler) as server:
            server.router = self.router
            server.hostname = "llm.example.org"
            server.token = b"Bearer client"
            with ThreadPoolExecutor(1) as pool:
                pool.submit(server.serve_forever, 0.01)
                try:
                    for method, path, token, host, proto, status in (
                            ("GET", "/v1/models", "client", server.hostname, "https", 200),
                            ("GET", "/v1/models", "operator", server.hostname, "https", 401),
                            ("GET", "/v1/models", "", server.hostname, "https", 401),
                            ("GET", "/v1/models", "client", "other.example.org", "https", 404),
                            ("GET", "/v1/models", "client", server.hostname, "http", 404),
                            ("GET", "/metrics", "client", server.hostname, "https", 404),
                            ("GET", "/health", "client", server.hostname, "https", 404),
                            ("POST", "/load", "client", server.hostname, "https", 404),
                            ("GET", "/models", "client", server.hostname, "https", 404),
                            ("POST", "/models/load", "client", server.hostname, "https", 404),
                            ("POST", "/models/unload", "client", server.hostname, "https", 404),
                            ("POST", "/v1/chat/completions", "operator", server.hostname, "https", 401)):
                        conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                        conn.request(method, path, headers={"Authorization": "Bearer " + token,
                                     "Host": host, "X-Forwarded-Proto": proto})
                        with conn.getresponse() as response:
                            self.assertEqual(response.status, status)
                            self.assertIn("no-store", response.getheader("Cache-Control"))
                        conn.close()
                finally:
                    server.shutdown()

    def test_anonymous_tunnel_allows_discovery_and_chat_but_blocks_operator_routes(self):
        with gateway.PublicServer(("127.0.0.1", 0), gateway.PublicHandler) as server:
            server.router = self.router
            server.hostname = "llm.example.org"
            server.allow_anonymous = True
            for session in self.router.sessions.values():
                self.enterContext(patch.object(
                    session, "rpc", side_effect=lambda *_, **__: replies(b'{"cho', b'ices":[]}')))
            headers = {"Host": server.hostname, "X-Forwarded-Proto": "https"}
            chat = json.dumps({"model": "small", "messages": [{"role": "user", "content": "Hello"}]})
            with ThreadPoolExecutor(1) as pool:
                pool.submit(server.serve_forever, 0.01)
                try:
                    for method, path, body, status in (
                            ("GET", "/v1/models", None, 200),
                            ("POST", "/v1/chat/completions", chat, 200),
                            ("GET", "/metrics", None, 404),
                            ("POST", "/models/load", chat, 404)):
                        conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                        conn.request(method, path, body=body, headers=headers)
                        with conn.getresponse() as response:
                            self.assertEqual(response.status, status)
                            if path == "/v1/models":
                                model = json.load(response)["data"][0]
                                self.assertEqual(model["homelab"]["ready_nodes"], ["first", "second"])
                            if path == "/v1/chat/completions":
                                self.assertEqual(response.getheader("X-Homelab-Node"), "first")
                                self.assertEqual(json.load(response), {"choices": [], "homelab": {"node": "first"}})
                        conn.close()
                finally:
                    server.shutdown()

    def test_edge_origin_requires_auth_and_only_marks_pre_dispatch_rejections(self):
        with gateway.Server(("127.0.0.1", 0), origin.OriginHandler) as server:
            server.node, server.token, server.admin = "first", b"Bearer origin", None
            server.router = self.router
            with ThreadPoolExecutor(1) as pool:
                pool.submit(server.serve_forever, 0.01)

                def request(method, path, auth=True, reclaim=False):
                    conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                    try:
                        headers = {"Authorization": "Bearer origin"} if auth else {}
                        if reclaim:
                            headers["X-Homelab-Reclaim"] = "true"
                        body = json.dumps({"model": "small"}) if method == "POST" else None
                        conn.request(method, path, body, headers)
                        with conn.getresponse() as response:
                            return response.status, response.getheader("X-Homelab-Admission"), json.load(response)
                    finally:
                        conn.close()

                try:
                    self.assertEqual(request("GET", "/status", auth=False)[0], 401)
                    self.assertEqual(request("GET", "/metrics")[0], 404)
                    status, _, discovery = request("GET", "/status")
                    self.assertEqual(status, 200)
                    self.assertEqual(discovery["node"], "first")
                    self.assertEqual(discovery["models"][0]["slots"], 1)
                    self.assertIs(discovery["models"][0]["reclaim"], False)
                    route = "/v1/chat/completions"
                    with patch.object(self.router, "ready", return_value=False):
                        self.assertEqual(request("POST", route)[:2], (503, "rejected"))
                    # Room only after unloading idle models: offered as such,
                    # and used only when the gateway asks for it.
                    with patch.object(self.router, "ready", side_effect=lambda key, *, targeted=False: targeted):
                        self.assertIs(request("GET", "/status")[2]["models"][0]["reclaim"], True)
                        self.assertEqual(request("POST", route)[:2], (503, "rejected"))
                        with patch.object(self.router.sessions["first"], "refresh"), patch.object(
                                self.router.sessions["first"], "rpc",
                                return_value=replies(b'{"choices": []}')) as rpc:
                            self.assertEqual(request("POST", route, reclaim=True)[0], 200)
                        self.assertEqual(rpc.call_args.args[0], "targeted-chat")
                    with patch.object(self.router.sessions["first"], "rpc", side_effect=gateway.Failure(503)):
                        self.assertEqual(request("POST", route)[:2], (503, None))
                finally:
                    server.shutdown()
