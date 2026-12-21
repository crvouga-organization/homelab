"""Private HTTP and node scheduling tests. No external servers or downloads."""
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[2] / "inference"))
import gateway
import node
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

    def test_shared_cache_and_download_failure(self):
        self.node.specs["small"]["state"] = "absent"
        self.node.catalog["large"] = self.node.catalog["small"]
        self.node.paths.clear()
        with patch.object(node.artifacts, "fetch", side_effect=OSError), patch.object(node.artifacts, "remove") as remove:
            self.node.reconcile()
            remove.assert_not_called()
        self.assertEqual(self.node.failures, {"large"})
        with self.assertRaises(node.Busy):
            self.node.acquire("large")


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

    def test_unload_releases_budget_before_the_next_request(self):
        session = self.router.sessions["first"]
        large = dict(session.node["models"][0], model="large")
        session.node["models"].append(large)
        self.router.routes["first", "large"] = large
        session.status["models"]["large"] = {"cached": True, "loaded": True}
        self.assertFalse(self.router.ready(("first", "small")))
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
