"""Private HTTP and node scheduling tests. No external servers or downloads."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import http.client
import json
import os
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
        self.enterContext(patch.object(node, "longevity_status", return_value={}))
        self.node.paths = {"small": {"llama.cpp": "a"}, "large": {"llama.cpp": "b"}}

    def test_preload_uses_verified_drafter_and_releases_the_slot(self):
        config = json.loads((Path(__file__).parents[3] / "examples/muse-glimmer.json").read_text())
        worker = node.Node(config["nodes"]["worker-one"], config["catalog"])
        pin = config["catalog"]["muse-glimmer"]
        self.hardware.return_value = {"deviceFreeMiB": {"CUDA0": 96000}}
        self.memory.return_value = (64000, 48000)
        with patch.object(node.artifacts, "fetch", return_value=Path("target")) as fetch, \
                patch.object(node, "Engine") as engine:
            worker.reconcile()
            worker.reconcile()
            fetch.assert_called_once()
            self.assertEqual(fetch.call_args.args[0], pin)
            spec, path = engine.call_args.args
            self.assertEqual(path, Path("target"))
            self.assertEqual(spec["drafter"].name, pin["dflash2"]["sha256"])
            self.assertEqual(spec["mmproj"].name, pin["mmproj"]["sha256"])
            self.assertEqual(spec["shards"], [])
            engine.return_value.start.assert_called_once()
            self.assertEqual(worker.active["muse-glimmer"], 0)

    def test_uncensored_example_preloads_its_own_drafter_and_projector(self):
        config = json.loads((Path(__file__).parents[3] / "examples/muse-glimmer-uncensored.json").read_text())
        worker = node.Node(config["nodes"]["worker-one"], config["catalog"])
        pin = config["catalog"]["muse-glimmer-uncensored"]
        # Every pinned file comes from one revision, with distinct digests.
        pieces = node.artifacts.pieces(pin)
        self.assertEqual({file["url"].split("/")[6] for file in pieces}, {"e7a89419e5ef0e888720dd2eca9c7e76fdbfb9a2"})
        self.assertEqual(len({file["sha256"] for file in pieces}), len(pieces))
        self.hardware.return_value = {"deviceFreeMiB": {"CUDA0": 96000}}
        self.memory.return_value = (64000, 48000)
        with patch.object(node.artifacts, "fetch", return_value=Path("target")) as fetch, \
                patch.object(node, "Engine") as engine:
            worker.reconcile()
            worker.reconcile()
            fetch.assert_called_once()
            self.assertEqual(fetch.call_args.args[0], pin)
            spec, path = engine.call_args.args
            self.assertEqual(path, Path("target"))
            self.assertEqual(spec["model"], "muse-glimmer-uncensored")
            self.assertEqual(spec["drafter"].name, pin["dflash2"]["sha256"])
            self.assertEqual(spec["mmproj"].name, pin["mmproj"]["sha256"])
            self.assertEqual(worker.active["muse-glimmer-uncensored"], 0)

    def test_cold_start_reports_fresh_hardware_without_waiting_for_the_engine(self):
        entered, release = threading.Event(), threading.Event()
        self.engine.start.side_effect = lambda: (entered.set(), release.wait(5))
        self.engine.stats.return_value = {}
        with ThreadPoolExecutor(2) as pool:
            load = pool.submit(list, self.node.run("load", "small", None))
            try:
                self.assertTrue(entered.wait(2))
                self.hardware.return_value = {"availableMiB": 3000}
                sample = pool.submit(self.node.status).result(timeout=2)
                self.assertTrue(sample["starting"])
                self.assertEqual(sample["hardware"]["availableMiB"], 3000)
                self.assertTrue(sample["models"]["small"]["cached"])
                self.assertFalse(sample["models"]["small"]["loaded"])
            finally:
                release.set()
            load.result()
        self.assertNotIn("starting", self.node.status())
        self.assertTrue(self.node.status()["models"]["small"]["loaded"])

    def test_failed_launch_clears_the_starting_inventory(self):
        self.engine.start.side_effect = RuntimeError("failed")
        with self.assertRaises(RuntimeError):
            self.node.acquire("small")
        self.assertIsNone(self.node.starting)
        self.assertTrue(self.node.status()["models"]["small"]["startFailed"])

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

    def test_recovery_waits_for_active_work_then_verifies_a_tool_round_trip(self):
        self.engine.chat.return_value = [b"first", b"last"]
        stream = self.node.run("chat", "small", {"messages": [{"role": "user", "content": "private"}]})
        self.assertEqual(next(stream), b"first")
        with self.assertRaises(node.Busy):
            list(self.node.run("recover", "small", None))
        self.engine.close.assert_not_called()
        self.assertEqual(list(stream), [b"last"])
        tool = dict(type="function", id="test", function=dict(name="ping", arguments="{}"))
        self.engine.chat.side_effect = [
            [json.dumps(dict(choices=[dict(message=dict(tool_calls=[tool]))])).encode()],
            [b'{"choices":[{"message":{"content":"OK"}}]}'],
        ]
        list(self.node.run("recover", "small", None))
        self.engine.close.assert_called_once()
        self.assertEqual(self.engine.start.call_count, 2)
        first, follow_up = (c.args[0] for c in self.engine.chat.call_args_list[1:])
        self.assertEqual(first["tools"][0]["function"]["name"], "ping")
        self.assertEqual(first["max_tokens"], 512)
        self.assertEqual(follow_up["max_tokens"], 512)
        self.assertEqual(follow_up["messages"][-1], dict(role="tool", tool_call_id="test", content="OK"))
        self.assertNotIn("private", str((first, follow_up)))
        self.assertEqual(self.node.active["small"], 0)

    def test_truncated_or_incorrect_probe_answer_cannot_restore_a_replica(self):
        spec = dict(self.node.specs["small"], context=1024, tools=False)
        for reason, text in (("length", "OK"), ("error", "OK"), ("stop", "BROKEN")):
            self.engine.chat.return_value = [json.dumps(dict(choices=[
                dict(message=dict(content=text), finish_reason=reason)])).encode()]
            with self.subTest(reason=reason), self.assertRaises(RuntimeError):
                node.probe(self.engine, spec, node.Call())
            self.assertEqual(self.engine.chat.call_args.args[0]["max_tokens"], 256)

    def test_health_endpoint_alone_cannot_clear_a_broken_generation(self):
        list(self.node.run("load", "small", None))
        self.engine.healthy.return_value = False
        self.node.expire()
        self.engine.healthy.return_value = True
        self.assertIn("small", self.node.unavailable)
        self.node.specs["small"]["tools"] = False
        self.engine.chat.return_value = [b'{"choices":[{"message":{"content":""}}]}']
        with self.assertRaises(RuntimeError):
            list(self.node.run("recover", "small", None))
        self.assertNotIn("small", self.node.engines)
        with self.assertRaises(RuntimeError):
            list(self.node.run("chat", "small", {}))
        self.engine.chat.return_value = [b'{"choices":[{"message":{"content":"OK"}}]}']
        list(self.node.run("recover", "small", None))
        self.assertNotIn("small", self.node.unavailable)

    @patch.object(node, "PROBE_SECONDS", 0.05)
    def test_hung_probe_is_cancelled_and_stop_releases_its_slot(self):
        aborted = threading.Event()

        def reply(body, started):
            started(aborted.set)
            self.assertTrue(aborted.wait(2))
            yield b'{"choices":[{"message":{"content":"late"}}]}'

        self.node.specs["small"]["tools"] = False
        self.engine.chat.side_effect = reply
        with self.assertRaises(RuntimeError):
            list(self.node.run("recover", "small", None))
        self.assertEqual(self.node.active["small"], 0)
        self.assertNotIn("small", self.node.engines)

    def test_a_cuda_checkpoint_is_offered_once_its_files_were_checked(self):
        checkpoint = dict(repo="example/model", revision="a" * 40, quantization="FP8")
        spec = dict(self.node.specs["small"], model="gpu", device="CUDA0", engine="vllm")
        worker = node.Node(dict(settings(), backend="cuda", models=[spec]), {"gpu": {"huggingface": checkpoint}})
        offered = []
        with patch.object(node.cuda_engine, "available", side_effect=lambda name: name == "vllm"), \
                patch.object(node.cuda_engine, "discard_damaged",
                             side_effect=lambda found: offered.append((found, dict(worker.paths)))):
            worker.reconcile()
            worker.reconcile()
        self.assertEqual(offered, [(checkpoint, {})])
        self.assertEqual(worker.paths, {"gpu": {"vllm": checkpoint}})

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

    def test_artifacts_recover_after_a_prolonged_outage_without_a_catalog_change(self):
        del self.node.paths["small"]
        failures = [OSError("offline")] * 5
        with patch.object(node.artifacts, "fetch", side_effect=[*failures, "ready"]) as fetch, \
                patch.object(self.node.changed, "wait", side_effect=[False] * 5 + [StopIteration]) as wait:
            with self.assertRaises(StopIteration):
                self.node.downloads()
        self.assertEqual([call.args[0] for call in wait.call_args_list], [60, 300, 1800, 1800, 1800, None])
        self.assertFalse(self.node.failures)
        self.assertEqual(self.node.paths["small"], {"llama.cpp": "ready"})
        self.assertEqual(self.node.paths["large"], {"llama.cpp": "b"})
        self.assertEqual(fetch.call_count, 6)

    def test_a_catalog_change_resets_backoff_while_an_engine_variant_is_missing(self):
        self.node.partial.add("small")
        with patch.object(self.node, "reconcile"), \
                patch.object(self.node.changed, "wait", side_effect=[False, False, False, True, StopIteration]) as wait:
            with self.assertRaises(StopIteration):
                self.node.downloads()
        self.assertEqual([call.args[0] for call in wait.call_args_list], [60, 300, 1800, 1800, 60])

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

    def test_only_a_requested_recovery_can_replace_an_idle_dedicated_model(self):
        self.node.config["keepOneLoaded"] = True
        self.hardware.return_value = {"deviceFreeMiB": {"Vulkan0": 4096}}
        self.engine.chat.return_value = [b"ok"]
        stream = self.node.run("chat", "small", {})
        next(stream)
        with self.assertRaises(node.Busy):
            list(self.node.run("recover", "large", {"switch": True}))
        stream.close()
        with self.assertRaises(node.Busy):
            list(self.node.run("recover", "large", None))
        self.engine.close.assert_not_called()
        with patch.object(node, "probe") as probe:
            list(self.node.run("recover", "large", {"switch": True}))
            probe.assert_called_once()
        self.assertEqual(list(self.node.engines), ["large"])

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

    def test_thermal_pause_routes_to_a_cool_replica(self):
        self.router.sessions["first"].status["models"]["small"]["thermalPause"] = True
        self.assertEqual(self.router.capacity(("first", "small"), targeted=True), "unavailable")
        with self.router.reserve("small", None, {}) as (key, _):
            self.assertEqual(key[0], "second")

    def test_live_policy_reload_drains_without_retiring_active_work(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            session = self.router.sessions["first"]
            with self.router.reserve("small", "first", {}) as (_, active):
                path.write_text(json.dumps(dict(nodes=dict(first=dict(draining=True), second={}))))
                self.router.reload_admission(path)
                self.assertIs(session, self.router.sessions["first"])
                self.assertEqual(active["active"], 1)
                self.assertEqual(self.router.snapshot()["nodes"]["first"]["health"], "draining")
                with self.assertRaises(gateway.Failure) as failure:
                    with self.router.reserve("small", "first", {}):
                        self.fail()
                self.assertEqual(failure.exception.status, 503)
                self.assertEqual(self.router.models("first"), [])
                with self.router.reserve("small", None, {}) as (route, _):
                    self.assertEqual(route[0], "second")
            self.assertEqual(active["active"], 0)
            path.write_text(json.dumps(dict(id="first", node=dict(rented=True, hourlyRate=2, currency="USD"))))
            self.router.reload_admission(path)
            summary = self.router.snapshot()["nodes"]["first"]
            self.assertEqual(summary["health"], "healthy")
            self.assertTrue(summary["rented"])
            self.assertEqual((summary["hourlyRate"], summary["currency"]), (2, "USD"))
            self.assertEqual(self.router.models("first"), ["small"])

    def test_capacity_and_health_precede_cost_and_degraded_slots_are_limited(self):
        first, second = self.router.sessions.values()
        first.node.update(rented=True, hourlyRate=1, currency="USD")
        first.status["models"]["small"].update(loaded=True, engine="vllm")
        self.assertIsNone(self.router.speed(("first", "small")))
        first.status["models"]["small"]["stats"] = dict(vllm=dict(generatedTokensPerSecond=250))
        self.assertEqual(self.router.snapshot()["nodes"]["first"]["models"]["small"]["tokensPerSecond"], 250)
        with self.router.reserve("small", None, {}) as (owned, _):
            self.assertEqual(owned[0], "second")
            with self.router.reserve("small", None, {}) as (overflow, _):
                self.assertEqual(overflow[0], "first")
        second.node.update(rented=True, hourlyRate=.5, currency="USD")
        with self.router.reserve("small", None, {}) as (cheaper, _):
            self.assertEqual(cheaper[0], "second")
        second.node.update(currency="EUR")
        with self.router.reserve("small", None, {}) as (warmer, _):
            self.assertEqual(warmer[0], "first")
        second.node.update(rented=False)
        second.status["models"]["small"].update(degraded=True)
        self.router.routes["second", "small"]["slots"] = 2
        summary = self.router.snapshot()["nodes"]["second"]
        self.assertEqual(summary["health"], "degraded")
        self.assertEqual(summary["models"]["small"]["effectiveSlots"], 1)
        with self.router.reserve("small", None, {}) as (healthy, _):
            self.assertEqual(healthy[0], "first")
            with self.router.reserve("small", None, {}) as (degraded, _):
                self.assertEqual(degraded[0], "second")
                self.assertEqual(self.router.snapshot()["nodes"]["second"]["health"], "busy")

    def test_busy_capacity_is_visible_but_never_dispatched(self):
        session = self.router.sessions["first"]
        state = session.status["models"]["small"]
        for sample, stats in ((dict(starting=True), {}), ({}, dict(requestsWaiting=1)),
                              ({}, dict(kvCacheUtilization=.99))):
            with self.subTest(sample=sample, stats=stats), patch.dict(session.status, sample), \
                    patch.dict(state, stats=dict(vllm=stats)):
                summary = self.router.snapshot()["nodes"]["first"]
                self.assertEqual(summary["health"], "busy")
                self.assertEqual(summary["models"]["small"]["health"], "busy")
                with self.assertRaises(gateway.Failure):
                    with self.router.reserve("small", "first", {}):
                        self.fail("busy placement admitted")
                with patch.dict(session.status["hardware"], gpuTemperatureC=gateway.HOT_C):
                    self.assertEqual(self.router.snapshot()["nodes"]["first"]["health"], "unavailable")
                with patch.dict(state, cached=False):
                    self.assertEqual(self.router.snapshot()["nodes"]["first"]["health"], "unavailable")

    def test_hot_pressured_stale_and_failed_models_are_never_forced_by_targeting(self):
        session = self.router.sessions["first"]
        state = session.status["models"]["small"]
        state["loaded"] = True
        for field, value in (("gpuTemperatureC", gateway.HOT_C), ("availableMiB", 511), ("admissionMiB", 0)):
            with self.subTest(field=field), patch.dict(session.status["hardware"], {field: value}):
                self.assertEqual(self.router.models("first"), [])
                self.assertEqual(self.router.snapshot()["nodes"]["first"]["health"], "unavailable")
        for problem in (dict(failed=True), dict(startFailed=True),
                        dict(stats=dict(vllm=dict(kvCacheUtilization=.99))), dict(stats=dict(vllm=dict(requestsWaiting=1)))):
            with self.subTest(problem=problem), patch.dict(state, problem):
                self.assertEqual(self.router.models("first"), [])
        session.sampled -= 45
        self.assertEqual(self.router.snapshot()["nodes"]["first"]["health"], "unavailable")
        self.assertFalse(self.router.snapshot()["nodes"]["first"]["models"])

    def test_malfunction_requires_a_successful_background_probe_after_cooldown(self):
        session = self.router.sessions["first"]
        stats = self.router.metrics["first", "small"]
        with self.assertRaises(gateway.Failure):
            with self.router.reserve("small", "first", {}):
                raise gateway.Failure(502)
        self.assertEqual(self.router.snapshot()["nodes"]["first"]["health"], "recovering")
        with patch.object(session, "rpc", side_effect=[gateway.Failure(502), []]) as rpc, \
                patch.object(session, "refresh") as refresh:
            self.router.schedule_recovery()
            rpc.assert_not_called()
            for attempt in range(2):
                with self.router.lock:
                    stats["retry"] = 0
                    self.assertEqual(self.router.models("first"), [])
                    self.router.schedule_recovery()
                    self.router.schedule_recovery()
                    self.assertTrue(self.router.lock.wait_for(lambda: not stats["probing"], 2))
                self.assertEqual(rpc.call_count, attempt + 1)
                self.assertEqual(rpc.call_args.args, ("recover", "small"))
                if not attempt:
                    self.assertGreater(stats["retry"], time.monotonic())
                    self.assertEqual(self.router.models("first"), [])
            refresh.assert_called_once()
        self.assertEqual(self.router.models("first"), ["small"])
        self.assertEqual((stats["recoveries"], stats["requests"], stats["errors"]), (1, 1, 1))

    def test_a_dead_engine_is_recovered_without_a_client_only_when_idle_and_permitted(self):
        session = self.router.sessions["first"]
        state = session.status["models"]["small"]
        state.update(startFailed=True, active=1)
        stats = self.router.metrics["first", "small"]
        with patch.object(session, "rpc", return_value=[]) as rpc, patch.object(session, "refresh") as refresh:
            self.router.schedule_recovery()
            state["active"] = 0
            with patch.dict(session.node, draining=True):
                self.router.schedule_recovery()
            with patch.dict(session.status["hardware"], gpuTemperatureC=90):
                self.router.schedule_recovery()
            rpc.assert_not_called()
            self.assertFalse(stats["probing"])
            refresh.side_effect = lambda: state.update(startFailed=False, loaded=True)
            with self.router.lock:
                self.router.schedule_recovery()
                self.assertTrue(self.router.lock.wait_for(lambda: not stats["probing"], 2))
            rpc.assert_called_once_with("recover", "small", timeout=240)
        self.assertEqual(self.router.snapshot()["nodes"]["first"]["health"], "healthy")
        self.assertEqual((stats["requests"], stats["recoveries"]), (0, 1))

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
            self.assertEqual(self.router.node_snapshot("first")["models"]["small"]["health"], "busy")
        self.assertEqual(self.router.node_snapshot("first")["models"]["small"]["health"], "healthy")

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

    def test_cold_stream_drains_a_burst_before_sampling_over_the_same_pipe(self):
        # A fast node writes more events than fit in one session queue before
        # it can answer the status request on the same connection.
        script = """
import base64, json, sys
def send(key, data):
    print(json.dumps([key, base64.b64encode(data).decode() if data else None, None]), flush=True)
sys.stdin.readline()
key = json.loads(sys.stdin.readline())[0]
for i in range(96):
    send(key, b"data: %d\\n\\n" % i)
send(key, b"data: [DONE]\\n\\n")
send(key, None)
key, action, _, _ = json.loads(sys.stdin.readline())
assert action == 'status'
send(key, b'{"models":{"small":{"loaded":true,"cached":true}},"hardware":{"availableMiB":4096}}')
send(key, None)
sys.stdin.read()
"""
        session = self.router.sessions["first"]
        self.addCleanup(session.close)
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server, ThreadPoolExecutor(1) as pool, \
                patch.object(session_module, "command", return_value=[sys.executable, "-c", script]):
            server.router, server.token, server.admin = self.router, b"Bearer client", None
            pool.submit(server.serve_forever, 0.01)
            conn = http.client.HTTPConnection(*server.server_address, timeout=5)
            try:
                conn.request("POST", "/v1/chat/completions", json.dumps({"model": "small", "stream": True}),
                             {"Authorization": "Bearer client", "X-Homelab-Node": "first"})
                with conn.getresponse() as response:
                    self.assertEqual(response.status, 200)
                    expected = b"".join(b"data: %d\n\n" % i for i in range(96))
                    self.assertEqual(response.read(), expected + b"data: [DONE]\n\n")
                self.assertTrue(session.status["models"]["small"]["loaded"])
                self.assertEqual(self.router.metrics["first", "small"]["errors"], 0)
            finally:
                conn.close()
                server.shutdown()

    def stream(self, rpc, read, headers=None, on_refresh=None):
        session = self.router.sessions["first"]
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server:
            server.router = self.router
            server.token, server.admin = b"Bearer client", None
            with ThreadPoolExecutor(1) as pool, patch.object(session, "rpc", side_effect=rpc), \
                    patch.object(session, "refresh", side_effect=on_refresh) as refresh:
                pool.submit(server.serve_forever, 0.01)
                conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                try:
                    conn.request("POST", "/v1/chat/completions", json.dumps({"model": "small", "stream": True}),
                                 {"Authorization": "Bearer client", "X-Homelab-Node": "first", **(headers or {})})
                    with conn.getresponse() as response:
                        read(response, refresh)
                finally:
                    conn.close()
                    server.shutdown()

    def test_cold_image_retries_after_keepalives_on_the_same_session(self):
        # A disposable placement behind a real loopback origin and session pipe.
        # The first generation fails just after loading. The warm one succeeds.
        import base64
        import struct
        import zlib

        def block(tag, data):
            return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

        png = (b"\x89PNG\r\n\x1a\n" + block(b"IHDR", struct.pack(">IIBBBBB", 128, 128, 8, 2, 0, 0, 0))
               + block(b"IDAT", zlib.compress((b"\0" + b"\xff\0\0" * 128) * 128)) + block(b"IEND", b""))
        image = {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(png).decode()}}
        body = {"model": "small", "stream": True, "messages": [{"role": "user", "content": [image]}]}
        script = r"""
import base64, json, sys
def send(data=None, error=None):
    print(json.dumps([key, base64.b64encode(data).decode() if data is not None else None, error]), flush=True)
sys.stdin.readline()
key, action, model, body = json.loads(sys.stdin.readline())
assert action == "chat" and body["messages"][0]["content"][0]["image_url"]["url"].startswith("data:image/png;")
send(b": loa")
send(b"ding\r\n\r\n")
send(error=502)
key, *retry = json.loads(sys.stdin.readline())
assert retry == [action, model, body]
send(b'data: {"choices":[{"delta":{"content":"red"}}]}\n\ndata: [DONE]\n\n')
send()
key, action, _, _ = json.loads(sys.stdin.readline())
assert action == "status"
send(b'{"models":{"small":{"loaded":true,"cached":true}},"hardware":{"availableMiB":4096}}')
send()
sys.stdin.read()
"""
        session = self.router.sessions["first"]
        session.node["models"][0]["engine"] = "vllm"
        self.addCleanup(session.close)
        with origin.OriginServer(("127.0.0.1", 0), origin.OriginHandler) as server, ThreadPoolExecutor(1) as pool, \
                patch.object(session_module, "command", return_value=[sys.executable, "-c", script]), \
                patch.object(gateway, "BEAT", 0):
            server.node, server.router, server.token, server.admin = "first", self.router, b"Bearer origin", None
            pool.submit(server.serve_forever, 0.01)
            conn = http.client.HTTPConnection(*server.server_address, timeout=5)
            try:
                conn.request("POST", "/v1/chat/completions", json.dumps(body), {"Authorization": "Bearer origin"})
                with conn.getresponse() as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.read(), b': waiting\n\ndata: {"choices":[{"delta":{"content":"red"}}]}\n\ndata: [DONE]\n\n')
                stats = self.router.snapshot()["nodes"]["first"]["models"]["small"]
                self.assertEqual((stats["requests"], stats["preTokenRetries"], stats["errors"]), (1, 1, 0))
                self.assertEqual(stats["lastError"], "generation")
                self.assertTrue(stats["loaded"])
            finally:
                conn.close()
                server.shutdown()

    def test_retry_rechecks_capacity_when_the_last_sample_still_shows_startup(self):
        session = self.router.sessions["first"]
        attempts = []

        def rpc(*args, **kwargs):
            attempts.append(args)
            if len(attempts) == 1:
                session.status["starting"] = True
                yield b""
                raise gateway.Failure(503)
            yield b"data: [DONE]\n\n"

        def refresh():
            session.status.pop("starting", None)

        def read(response, _):
            self.assertEqual(response.read(), b": waiting\n\ndata: [DONE]\n\n")
            self.assertEqual(len(attempts), 2)

        with patch.object(gateway, "BEAT", 0):
            self.stream(rpc, read, on_refresh=refresh)

    def test_stream_error_events_are_sanitized_and_retried_at_most_once(self):
        attempts = []

        def rpc(*args, **kwargs):
            attempts.append(args)
            yield b": progress\n\ndata: {\"err"
            yield b'or":{"code":503,"message":"private engine diagnostic"}}\r\n\r\n'

        def read(response, refresh):
            result = response.read()
            self.assertEqual(len(attempts), 2)
            self.assertNotIn(b"private", result)
            self.assertEqual(result.count(b'"error"'), 1)
            self.assertNotIn("private", json.dumps(self.router.snapshot()))

        with patch.object(gateway, "BEAT", 0):
            self.stream(rpc, read)

    def test_no_stream_retry_after_tool_output_timeout_rejection_drain_or_final_edge_attempt(self):
        for case in ("tool", "timeout", "rejection", "drain", "final"):
            attempts = []

            def rpc(*args, **kwargs):
                attempts.append(args)
                yield b""
                if case == "tool":
                    yield b'data: {"choices":[{"delta":{"tool_calls":[{}]}}]}\r\n\r\n'
                if case == "drain":
                    self.router.sessions["first"].node["draining"] = True
                raise gateway.Failure({"timeout": 504, "rejection": 400}.get(case, 503))

            def read(response, refresh):
                result = response.read()
                self.assertEqual(len(attempts), 1)
                self.assertEqual(result.count(b"tool_calls"), int(case == "tool"))
                self.assertEqual(result.count(b'"error"'), 1)

            with self.subTest(case=case), patch.object(gateway, "BEAT", 0):
                self.setUp()
                self.stream(rpc, read, {"X-Homelab-Retry": "true"} if case == "final" else {})

    def test_disconnect_after_keepalive_prevents_retry(self):
        attempts = []
        left = threading.Event()

        def rpc(*args, **kwargs):
            attempts.append(args)
            yield b""
            left.wait(3)
            raise gateway.Failure(502)

        def read(response, refresh):
            self.assertEqual(response.readline(), b": waiting\n")
            response.close()
            left.set()

        with patch.object(gateway, "BEAT", 0), patch.object(gateway.Handler, "left", side_effect=left.is_set):
            self.stream(rpc, read)
        with self.router.lock:
            self.assertTrue(self.router.lock.wait_for(lambda: self.router.metrics["first", "small"]["active"] == 0, 2))
        self.assertEqual(len(attempts), 1)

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

    def test_prometheus_exposition_is_admin_only_and_numeric(self):
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server:
            server.router = self.router
            server.token, server.admin = b"Bearer client", b"Bearer operator"
            self.router.metrics[("first", "small")].update(requests=3, errors=1, latencyMs=42,
                                                           tokensPerSecond=123.5, recoveries=2)
            with ThreadPoolExecutor(1) as pool:
                pool.submit(server.serve_forever, 0.01)
                try:
                    for token, status in (("", 401), ("client", 404), ("operator", 200)):
                        conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                        conn.request("GET", "/prometheus", headers={"Authorization": "Bearer " + token})
                        with conn.getresponse() as response:
                            self.assertEqual(response.status, status)
                            body = response.read().decode()
                            if status == 200:
                                self.assertIn('# TYPE homelab_inference_requests_total counter', body)
                                self.assertIn('# TYPE homelab_inference_rejected counter', body)
                                self.assertIn('# TYPE homelab_inference_queue gauge', body)
                                self.assertIn('homelab_inference_requests_total{node="first",model="small"} 3', body)
                                self.assertIn('homelab_inference_errors_total{node="first",model="small"} 1', body)
                                self.assertIn("text/plain; version=0.0.4", response.getheader("Content-Type"))
                    # The public handler never exposes the exposition.
                finally:
                    server.shutdown()

    def test_the_exposition_is_one_node_exporter_accepts_and_a_rate_can_use(self):
        llama = dict(promptTokensTotal=2038398, cachedPromptTokensTotal=26951627, predictedTokensTotal=95445)
        for name, session in self.router.sessions.items():
            session.status["models"]["small"]["stats"] = {"llama": llama, "heldMiB": 11000, "limitMiB": 12288}
        lines = self.router.prometheus().splitlines()
        headers = [line for line in lines if line.startswith("#")]
        self.assertGreater(len(self.router.sessions), 1)
        self.assertEqual(len(headers), len(set(headers)))
        # Rounded to six digits, a total this large would hide what is added to it.
        self.assertIn('homelab_inference_llama_prompt_tokens_total{node="first",model="small"} 2038398', lines)
        self.assertIn('homelab_inference_llama_cached_prompt_tokens_total{node="first",model="small"} 26951627', lines)
        self.assertIn('homelab_inference_llama_predicted_tokens_total{node="first",model="small"} 95445', lines)
        self.assertIn('homelab_inference_engine_memory_mib{node="first",model="small"} 11000', lines)
        self.assertIn('homelab_inference_engine_memory_limit_mib{node="first",model="small"} 12288', lines)
        # A model that turns busy goes on counting in the same series.
        self.assertEqual([line for line in lines if "health=" in line and "homelab_inference_model_loaded{" not in line], [])

    def test_an_origin_hands_its_measurements_to_the_exporter_as_a_readable_file(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory, "homelab-inference.prom")
            previous = os.umask(0o077)  # As the origin runs.
            try:
                self.router.expose(target)
            finally:
                os.umask(previous)
            self.assertEqual(target.stat().st_mode & 0o777, 0o644)
            self.assertEqual([path.name for path in Path(directory).iterdir()], [target.name])
            self.assertIn("homelab_inference_requests_total", target.read_text())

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

    def test_requested_switch_verifies_a_failed_model_before_serving_the_stream(self):
        session = self.router.sessions["first"]
        session.node.update(keepOneLoaded=True)
        large = dict(session.node["models"][0], model="large")
        session.node["models"].append(large)
        self.router.routes["first", "large"] = large
        models = session.status["models"]
        models["large"] = {"cached": True, "loaded": True}
        stats = self.router.metrics["first", "small"]
        stats.update(backoff=15, retry=time.monotonic() + 15)
        release = threading.Event()
        actions = []

        def rpc(action, model, body=None, **kwargs):
            actions.append((action, model, body))
            if action == "recover":
                release.wait(3)
                models["large"]["loaded"] = False
                models["small"]["loaded"] = True
                return []
            return [b"data: [DONE]\n\n"]

        headers = {"Authorization": "Bearer origin", "X-Homelab-Reclaim": "true"}
        with gateway.Server(("127.0.0.1", 0), origin.OriginHandler) as server:
            server.node, server.token, server.admin = "first", b"Bearer origin", None
            server.router = self.router
            with ThreadPoolExecutor(1) as pool, patch.object(gateway, "LOOK", .01), \
                    patch.object(session, "refresh"), patch.object(session, "rpc", rpc):
                pool.submit(server.serve_forever, 0.01)
                conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                def discovery():
                    conn.request("GET", "/status", headers=headers)
                    with conn.getresponse() as response:
                        return {m["id"]: m for m in json.load(response)["models"]}
                try:
                    self.assertNotIn("small", discovery())
                    stats["retry"] = 0
                    self.router.schedule_recovery()
                    with self.router.reserve("large", "first", {}):
                        self.assertEqual(discovery()["small"]["health"], "busy")
                    candidate = discovery()["small"]
                    self.assertTrue(candidate["reclaim"])
                    self.assertEqual(candidate["health"], "degraded")
                    self.assertEqual(actions, [])
                    body = {"model": "small", "stream": True}
                    conn.request("POST", "/v1/chat/completions", json.dumps(body), headers)
                    with conn.getresponse() as response:
                        self.assertEqual(response.readline(), b": waiting\n")
                        self.assertEqual(actions, [("recover", "small", {"switch": True})])
                        self.assertEqual(stats["requests"], 0)
                        release.set()
                        self.assertEqual(response.read(), b"\ndata: [DONE]\n\n")
                    self.assertEqual(actions[1:], [("targeted-chat", "small", dict(body, max_tokens=2047))])
                    self.assertEqual((stats["requests"], stats["recoveries"], self.router.queue), (1, 1, 0))
                finally:
                    release.set()
                    conn.close()
                    server.shutdown()

    def test_origin_stop_waits_for_the_last_stream_to_finish(self):
        session = self.router.sessions["first"]
        release = threading.Event()

        def rpc(*args, **kwargs):
            yield b"data: {}\n\n"
            release.wait(3)
            yield b"data: [DONE]\n\n"

        server = origin.OriginServer(("127.0.0.1", 0), origin.OriginHandler)
        server.node, server.token, server.admin = "first", b"Bearer origin", None
        server.router = self.router
        with ThreadPoolExecutor(1) as pool, patch.object(session, "refresh"), patch.object(session, "rpc", rpc):
            serving = pool.submit(server.serve_forever, 0.01)
            conn = http.client.HTTPConnection(*server.server_address, timeout=3)
            try:
                conn.request("POST", "/v1/chat/completions", json.dumps({"model": "small", "stream": True}),
                             {"Authorization": "Bearer origin", "X-Homelab-Reclaim": "true"})
                with conn.getresponse() as response:
                    self.assertEqual(response.readline(), b"data: {}\n")
                    server.stop()
                    serving.result(timeout=2)
                    closed = pool.submit(server.server_close)
                    with self.assertRaises(TimeoutError):
                        closed.result(timeout=.1)
                    release.set()
                    self.assertEqual(response.read(), b"\ndata: [DONE]\n\n")
                    closed.result(timeout=2)
            finally:
                release.set()
                conn.close()
                server.shutdown()
                server.server_close()

    def test_origin_keeps_a_queued_stream_alive_until_startup_finishes(self):
        session = self.router.sessions["first"]
        session.status["starting"] = True
        with gateway.Server(("127.0.0.1", 0), origin.OriginHandler) as server:
            server.node, server.token, server.admin = "first", b"Bearer origin", None
            server.router = self.router
            with ThreadPoolExecutor(1) as pool, patch.object(gateway, "LOOK", .01), \
                    patch.object(session, "refresh"), patch.object(session, "rpc",
                    return_value=replies(b"data: [DONE]\n\n")) as rpc:
                pool.submit(server.serve_forever, 0.01)
                conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                try:
                    conn.request("POST", "/v1/chat/completions", json.dumps({"model": "small", "stream": True}),
                                 {"Authorization": "Bearer origin", "X-Homelab-Wait": "true",
                                  "X-Homelab-Reclaim": "true"})
                    with conn.getresponse() as response:
                        self.assertEqual(response.status, 200)
                        self.assertEqual(response.getheader("X-Homelab-Node"), "first")
                        self.assertEqual(response.readline(), b": waiting\n")
                        rpc.assert_not_called()
                        with self.router.lock:
                            session.status.pop("starting")
                            self.router.lock.notify_all()
                        self.assertEqual(response.read(), b"\ndata: [DONE]\n\n")
                    rpc.assert_called_once()
                    self.assertEqual(self.router.queue, 0)
                finally:
                    conn.close()
                    server.shutdown()

    def test_waiting_stream_respects_queue_size_and_deadline(self):
        self.router.sessions["first"].status["starting"] = True
        for count, deadline in ((8, 1800), (0, 0)):
            self.router.queue = count
            with patch.object(gateway, "VLLM_START_SECONDS", deadline), self.assertRaises(gateway.Failure) as rejection:
                with self.router.reserve("small", "first", {}, waiting=self.fail):
                    self.fail("admitted while busy")
            self.assertEqual(rejection.exception.status, 429)
            self.assertEqual(self.router.queue, count)

    def test_waiting_client_releases_queue_on_disconnect_or_drain(self):
        session = self.router.sessions["first"]
        session.status["starting"] = True
        def disconnect():
            raise BrokenPipeError()
        def drain():
            session.node["draining"] = True
        with patch.object(gateway, "LOOK", .01):
            for callback, error in ((disconnect, BrokenPipeError), (drain, gateway.Failure)):
                with self.assertRaises(error):
                    with self.router.reserve("small", "first", {}, waiting=callback):
                        self.fail("dispatched while starting")
                self.assertEqual(self.router.queue, 0)
                self.assertEqual(self.router.metrics["first", "small"]["requests"], 0)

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
                    self.assertEqual(discovery["health"], "healthy")
                    self.assertLess(abs(discovery["sampledAt"] - time.time()), 5)
                    self.assertEqual(discovery["models"][0]["health"], "healthy")
                    self.assertEqual(discovery["models"][0]["slots"], 1)
                    self.assertIs(discovery["models"][0]["reclaim"], False)
                    route = "/v1/chat/completions"
                    placement = self.router.sessions["first"].node
                    with patch.dict(placement, draining=True, rented=True, hourlyRate=.5, currency="USD"):
                        drained = request("GET", "/status")[2]
                        self.assertEqual(drained["health"], "draining")
                        self.assertEqual(drained["models"], [])
                        self.assertTrue(drained["rented"])
                        self.assertEqual((drained["hourlyRate"], drained["currency"]), (.5, "USD"))
                        self.assertEqual(request("POST", route, reclaim=True)[:2], (503, "rejected"))
                    state = self.router.sessions["first"].status["models"]["small"]
                    with patch.dict(state, stats=dict(vllm=dict(requestsWaiting=1))):
                        waiting = request("GET", "/status")[2]["models"]
                        self.assertEqual([(m["id"], m["health"]) for m in waiting], [("small", "busy")])
                        self.assertEqual(request("POST", route, reclaim=True)[:2], (503, "rejected"))
                    with patch.dict(state, degraded=True), patch.dict(self.router.routes["first", "small"], slots=4):
                        degraded = request("GET", "/status")[2]["models"][0]
                        self.assertEqual((degraded["health"], degraded["slots"]), ("degraded", 2))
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

    def test_dedicated_warm_model_isolates_single_502_with_one_synthetic_probe(self):
        session = self.router.sessions["first"]
        session.node.update(keepOneLoaded=True)
        self.router.routes["first", "small"]["slots"] = 4
        session.status["models"]["small"]["loaded"] = True
        entered, release = threading.Event(), threading.Event()
        calls = []

        def probe_rpc(action, model, body=None, **kwargs):
            calls.append((action, model, body))
            entered.set()
            release.wait(3)
            return [b'{"choices":[{"message":{"content":"OK"},"finish_reason":"stop"}]}']

        with patch.object(session, "rpc", side_effect=probe_rpc):
            with self.assertRaises(gateway.Failure):
                with self.router.reserve("small", "first", {"stream": True, "messages": [{"role": "user", "content": "secret"}]}):
                    raise gateway.Failure(502)
            self.assertTrue(entered.wait(2))
            # A second concurrent 502 while the first synthetic probe is running shares it.
            with self.assertRaises(gateway.Failure):
                with self.router.reserve("small", "first", {"stream": False}):
                    raise gateway.Failure(502)
            release.set()
            with self.router.lock:
                self.assertTrue(self.router.lock.wait_for(lambda: ("first", "small") not in self.router._checking, 2))
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][:2], ("targeted-chat", "small"))
        self.assertEqual(calls[0][2]["messages"], [{"role": "user", "content": "Reply only OK."}])
        self.assertNotIn("secret", json.dumps(self.router.snapshot()))
        summary = self.router.snapshot()["nodes"]["first"]["models"]["small"]
        self.assertEqual(summary["health"], "healthy")
        self.assertEqual(summary["lastGenerationCheck"], "passed")
        self.assertEqual(summary["lastFailureDetails"]["status"], 502)
        self.assertEqual(self.router.metrics["first", "small"]["backoff"], 0)

    def test_dedicated_warm_model_enters_recovery_when_synthetic_probe_fails(self):
        session = self.router.sessions["first"]
        session.node.update(keepOneLoaded=True)
        session.status["models"]["small"]["loaded"] = True
        with patch.object(session, "rpc", side_effect=gateway.Failure(502)) as rpc:
            with self.assertRaises(gateway.Failure):
                with self.router.reserve("small", "first", {"stream": True}):
                    raise gateway.Failure(504)
            with self.router.lock:
                self.assertTrue(self.router.lock.wait_for(lambda: ("first", "small") not in self.router._checking, 2))
        rpc.assert_called_once()
        summary = self.router.snapshot()["nodes"]["first"]["models"]["small"]
        self.assertEqual(summary["health"], "recovering")
        self.assertEqual(summary["lastGenerationCheck"], "failed")
        self.assertGreater(self.router.metrics["first", "small"]["backoff"], 0)

    def test_a_launcher_that_contains_failures_cannot_hide_a_dead_engine(self):
        class Containing(gateway.Router):
            @contextmanager
            def reserve(self, *args, **kwargs):
                failure = None
                with super().reserve(*args, **kwargs) as reserved:
                    try:
                        yield reserved
                    except gateway.Failure as error:
                        failure = error
                if failure:
                    threading.Thread(target=self.check, daemon=True).start()
                    raise failure

            def check(self):
                try:
                    with super().reserve("small", "first", {}):
                        time.sleep(0.001)
                        raise gateway.Failure(502)
                except gateway.Failure:
                    pass

        session = self.router.sessions["first"]
        session.node.update(keepOneLoaded=True)
        session.status["models"]["small"]["loaded"] = True
        self.router.__class__ = Containing

        def dead(*args, **kwargs):
            time.sleep(0.001)
            raise gateway.Failure(502)

        with patch.object(session, "rpc", side_effect=dead):
            with self.assertRaises(gateway.Failure):
                with self.router.reserve("small", "first", {}):
                    raise gateway.Failure(502)
            time.sleep(0.3)
        self.assertGreater(self.router.metrics["first", "small"]["backoff"], 0)
        self.assertLess(self.router.metrics["first", "small"]["errors"], 10)

    def test_a_refusal_says_when_to_try_again(self):
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server, ThreadPoolExecutor(1) as pool:
            server.router, server.token, server.admin = self.router, b"Bearer client", None
            pool.submit(server.serve_forever, 0.01)
            try:
                for failure, wait in ((400, None), (429, "5"), (502, "5"), (503, "5")):
                    with self.subTest(failure=failure), patch.object(
                            self.router, "reserve", side_effect=gateway.Failure(failure)):
                        conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                        conn.request("POST", "/v1/chat/completions", json.dumps({"model": "small"}),
                                     {"Authorization": "Bearer client"})
                        with conn.getresponse() as response:
                            self.assertEqual((response.status, response.getheader("Retry-After")), (failure, wait))
                        conn.close()
            finally:
                server.shutdown()

    def test_background_requests_yield_to_interactive_and_cap_queue(self):
        title_body = {"model": "small", "messages": [
            {"role": "system", "content": gateway.TITLE_PROMPT},
            {"role": "user", "content": "Summarize"},
        ]}
        self.assertTrue(gateway._is_background(title_body))
        self.assertFalse(gateway._is_background({**title_body, "tools": [{}]}))
        self.router.routes["first", "small"]["slots"] = 4
        with patch.object(gateway, "BG_GRACE", 0.02), patch.object(gateway, "BG_STARVE", 0.2), \
                patch.object(gateway, "BG_WAIT", 0.6), patch.object(gateway, "BG_QUEUE", 2):
            bg_entered, bg_release = threading.Event(), threading.Event()
            order = []

            def run_bg(tag):
                with self.router.reserve("small", "first", title_body):
                    order.append(tag)
                    bg_entered.set()
                    bg_release.wait(2)

            with ThreadPoolExecutor(4) as pool:
                fg = self.router.reserve("small", "first", {"model": "small"})
                fg.__enter__()
                t1 = pool.submit(run_bg, "bg1")
                self.assertFalse(bg_entered.wait(0.06))
                order.append("fg-end")
                fg.__exit__(None, None, None)
                self.assertTrue(bg_entered.wait(1))
                self.assertEqual(order, ["fg-end", "bg1"])
                # While bg1 is active, fill the background queue (limit 2) and verify overflow gets 429.
                t2 = pool.submit(run_bg, "bg2")
                t3 = pool.submit(run_bg, "bg3")
                with self.router.lock:
                    self.assertTrue(self.router.lock.wait_for(lambda: self.router._bg_queue == 2, 1))
                with self.assertRaises(gateway.Failure) as overflow:
                    with self.router.reserve("small", "first", title_body):
                        self.fail("background queue overflow admitted")
                self.assertEqual(overflow.exception.status, 429)
                bg_release.set()
                t1.result(timeout=2)
                t2.result(timeout=2)
                t3.result(timeout=2)
            self.assertEqual(self.router._bg_queue, 0)
            self.assertFalse(self.router._bg_active)

    def test_priority_header_controls_background_admission(self):
        session = self.router.sessions["first"]
        session.status["models"]["small"]["loaded"] = True
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server:
            server.router, server.token, server.admin = self.router, b"Bearer client", None
            with ThreadPoolExecutor(1) as pool, \
                    patch.object(session, "rpc", side_effect=lambda *_, **__: replies(b'{"choices":[]}')), \
                    patch.object(gateway, "BG_GRACE", 0.01):
                pool.submit(server.serve_forever, 0.01)
                try:
                    for header, status in (("invalid", 400), ("background", 200), ("interactive", 200)):
                        conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                        conn.request("POST", "/v1/chat/completions", json.dumps({"model": "small"}),
                                     {"Authorization": "Bearer client", "X-Homelab-Node": "first",
                                      "X-Homelab-Priority": header})
                        with conn.getresponse() as response:
                            self.assertEqual(response.status, status)
                            response.read()
                        conn.close()
                finally:
                    server.shutdown()

    def test_handler_stays_compatible_with_four_argument_router_reserve_subclass(self):
        from contextlib import contextmanager

        class LegacyRouter(gateway.Router):
            @contextmanager
            def reserve(self, model, target, body, *, waiting=None):
                with super().reserve(model, target, body, waiting=waiting) as reserved:
                    yield reserved

        legacy = LegacyRouter({"nodes": {"first": settings()}, "catalog": {}})
        session = legacy.sessions["first"]
        session.status = {"hardware": {"availableMiB": 4096},
                          "models": {"small": {"cached": True, "loaded": True}}}
        session.sampled = time.monotonic()
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server:
            server.router, server.token, server.admin = legacy, b"Bearer client", None
            with ThreadPoolExecutor(1) as pool, \
                    patch.object(session, "rpc", return_value=replies(b'{"choices":[]}')):
                pool.submit(server.serve_forever, 0.01)
                try:
                    conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                    conn.request("POST", "/v1/chat/completions", json.dumps({"model": "small"}),
                                 {"Authorization": "Bearer client", "X-Homelab-Node": "first"})
                    with conn.getresponse() as response:
                        self.assertEqual(response.status, 200)
                        response.read()
                    conn.close()
                finally:
                    server.shutdown()

    def test_thermal_threshold_aligns_with_longevity_policy(self):
        self.assertEqual(gateway.HOT_C, 85)
        session = self.router.sessions["first"]
        self.router.routes["first", "small"]["slots"] = 4
        with patch.dict(session.status["hardware"], gpuTemperatureC=79.5):
            self.assertEqual(self.router.snapshot()["nodes"]["first"]["health"], "healthy")
        with patch.dict(session.status["hardware"], gpuTemperatureC=82.0), \
                patch.dict(session.status["models"]["small"], degraded=True):
            summary = self.router.snapshot()["nodes"]["first"]
            self.assertEqual(summary["health"], "degraded")
            self.assertEqual(summary["models"]["small"]["effectiveSlots"], 2)
        with patch.dict(session.status["hardware"], gpuTemperatureC=85.0):
            self.assertEqual(self.router.snapshot()["nodes"]["first"]["health"], "unavailable")

    def test_large_request_bodies_up_to_limit_are_accepted_while_oversize_sse_events_fail(self):
        self.assertEqual(gateway.MAX_BODY, 16 << 20)
        self.assertEqual(gateway.MAX_EVENT, 1 << 20)
        session = self.router.sessions["first"]
        session.status["models"]["small"]["loaded"] = True
        payload = json.dumps({"model": "small", "messages": [{"role": "user", "content": "x" * (2 << 20)}]}).encode()
        with gateway.Server(("127.0.0.1", 0), gateway.Handler) as server:
            server.router, server.token, server.admin = self.router, b"Bearer client", None
            with ThreadPoolExecutor(1) as pool, \
                    patch.object(session, "rpc", return_value=replies(b'{"choices":[]}')):
                pool.submit(server.serve_forever, 0.01)
                try:
                    conn = http.client.HTTPConnection(*server.server_address, timeout=5)
                    conn.request("POST", "/v1/chat/completions", payload,
                                 {"Authorization": "Bearer client", "X-Homelab-Node": "first"})
                    with conn.getresponse() as response:
                        self.assertEqual(response.status, 200)
                        response.read()
                    conn.close()
                finally:
                    server.shutdown()
        with self.assertRaises(gateway.Failure) as oversize:
            list(gateway.stream_events([b"data: " + b"x" * (gateway.MAX_EVENT + 1) + b"\n\n"]))
        self.assertEqual(oversize.exception.status, 502)

    def test_dedicated_probe_allows_reasoning_token_headroom(self):
        session = self.router.sessions["first"]
        session.node.update(keepOneLoaded=True)
        self.router.routes["first", "small"]["context"] = 8192
        session.status["models"]["small"]["loaded"] = True
        seen = []

        def probe_rpc(action, model, body=None, **kwargs):
            seen.append(body)
            return [b'{"choices":[{"message":{"content":"OK"},"finish_reason":"content_filter"}]}']

        with patch.object(session, "rpc", side_effect=probe_rpc):
            self.router.verify_loaded(("first", "small"))
        self.assertEqual(seen[0]["max_tokens"], 512)
        self.assertEqual(self.router.metrics["first", "small"]["lastGenerationCheck"], "failed")
        self.assertGreater(self.router.metrics["first", "small"]["backoff"], 0)
