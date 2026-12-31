"""The engine sampler uses only its own relay. No model, network or GPU required."""
import importlib.util
import json
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import MagicMock, Mock, patch

SPEC = importlib.util.spec_from_file_location("engine", Path(__file__).parents[2] / "inference/engine.py")
engine = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(engine)

METRICS = """
# HELP vllm:prompt_tokens_total private
vllm:num_requests_running{model_name="private"} 3
vllm:num_requests_waiting 0
vllm:kv_cache_usage_perc 0.65
vllm:num_preemptions_total 2
vllm:prompt_tokens_total{engine="0",model_name="private"} 1.2e3
vllm:generation_tokens_total 450
vllm:time_to_first_token_seconds_count 4
vllm:time_to_first_token_seconds_sum 1.5
vllm:prefix_cache_queries_total 1000
vllm:prefix_cache_hits_total 800
vllm:spec_decode_num_drafts_total 10
vllm:spec_decode_num_draft_tokens_total 60
vllm:spec_decode_num_accepted_tokens_total 30
vllm:request_success_total{engine="0",finished_reason="error",model_name="private"} 2
vllm:request_success_total{finished_reason="abort"} 1
vllm:request_success_total{finished_reason="stop"} 100
vllm:private{label="private"} 12
"""


class NativeMetrics(unittest.TestCase):
    def test_prometheus_metrics_parsing(self):
        sample = """
# HELP vllm:num_requests_running Number of requests currently running
vllm:num_requests_running{model="muse"} 4
vllm:num_requests_waiting{model="muse"} 1
vllm:kv_cache_usage_perc{model="muse"} 0.64
vllm:prefix_cache_queries_total{model="muse"} 100000
vllm:prefix_cache_hits_total{model="muse"} 81000
vllm:num_preemptions_total{model="muse"} 0
vllm:request_queue_time_seconds_sum{model="muse"} 4.5
vllm:request_queue_time_seconds_count{model="muse"} 10
"""
        parsed = engine._vllm_measurements(engine._vllm_values(sample, False), {}, 0)
        self.assertEqual(parsed["requestsRunning"], 4.0)
        self.assertEqual(parsed["requestsWaiting"], 1.0)
        self.assertAlmostEqual(parsed["kvCacheUtilization"], 0.64)
        self.assertAlmostEqual(parsed["prefixCacheHitRate"], 0.81)
        self.assertEqual(parsed["preemptionsTotal"], 0.0)


    def test_measurement_units_and_scope(self):
        values = engine._vllm_values(METRICS, True)
        previous = dict(promptTokensTotal=200, generatedTokensTotal=250)
        sample = engine._vllm_measurements(values, previous, 10)
        self.assertEqual(sample, dict(
            requestsRunning=3, requestsWaiting=0, kvCacheUtilization=0.65, preemptionsTotal=2,
            windowSeconds=10, promptTokensTotal=1200, generatedTokensTotal=450,
            promptTokens=1000, generatedTokens=200, promptTokensPerSecond=100, generatedTokensPerSecond=20,
            ttftSecondsSum=1.5, ttftSamples=4, ttftMeanMs=375,
            prefixCacheQueriesTotal=1000, prefixCacheHitsTotal=800, prefixCacheHitRate=0.8,
            dflashDraftsTotal=10, dflashDraftTokensTotal=60, dflashAcceptedTokensTotal=30,
            dflashAcceptanceRate=0.5, dflashMeanAcceptanceLength=4,
            requestsFailedTotal=2, requestsAbortedTotal=1))
        self.assertNotIn("private", json.dumps(sample, allow_nan=False))
        self.assertNotIn("dflash", json.dumps(engine._vllm_values(METRICS, False)))

    def test_unmeasured_or_reset_counters_are_not_zero_rates(self):
        values = engine._vllm_values("""
vllm:prompt_tokens_total 0
vllm:generation_tokens_total 0
vllm:prefix_cache_queries_total 0
vllm:prefix_cache_hits_total 0
vllm:time_to_first_token_seconds_count 0
vllm:time_to_first_token_seconds_sum 0
vllm:spec_decode_num_draft_tokens_total 0
vllm:spec_decode_num_accepted_tokens_total 0
""", True)
        self.assertEqual(engine._vllm_measurements(values, {}, 10), values)
        self.assertEqual(engine._vllm_measurements(values, engine._vllm_values(METRICS, True), 10), values)
        self.assertEqual(engine._vllm_measurements(values, values, 0), values)
        self.assertEqual(engine._vllm_measurements(values, values, 10)["generatedTokensPerSecond"], 0)

    def test_unsafe_samples_and_labels_are_discarded(self):
        values = engine._vllm_values("""
vllm:prompt_tokens_total NaN
vllm:generation_tokens_total 1e400
vllm:num_requests_running -1
vllm:kv_cache_usage_perc 1.01
vllm:num_requests_waiting 0.5
vllm:prefix_cache_hits_total invalid
vllm:request_failure_total{code="private"} 1
vllm:request_failure_total{code="unknown"} 2
vllm:request_success_total{finished_reason="error"} 3
""", True)
        self.assertEqual(values, {"requestsFailedTotal": 3})

    @patch.object(engine, "_Connection")
    def test_only_the_owned_socket_is_used_and_scrape_size_is_bounded(self, factory):
        sampler = engine._VllmMetrics("server.sock", True)
        conn = factory.return_value
        response = conn.getresponse.return_value.__enter__.return_value
        response.status = 307
        response.headers = {"Location": "https://private.invalid"}
        self.assertEqual(sampler._read(), {})
        factory.assert_called_once_with("server.sock", 1)
        conn.request.assert_called_once_with("GET", "/metrics")
        response.read.assert_not_called()
        response.status = 200
        response.read.return_value = METRICS.encode()
        self.assertEqual(sampler._read(), engine._vllm_values(METRICS, True))
        for raw in (METRICS.encode() + b" " * engine.MIB, b"\xff"):
            response.read.return_value = raw
            self.assertEqual(sampler._read(), {})
            response.read.assert_called_with(engine.MIB + 1)
        conn.request.side_effect = TimeoutError("private")
        self.assertEqual(sampler._read(), {})
        self.assertEqual(conn.close.call_count, 5)

    def test_successive_samples_expire_and_a_failure_clears_the_baseline(self):
        sampler = engine._VllmMetrics("server.sock", True)
        sampler.stop = Mock()
        sampler.stop.is_set.side_effect = [False] * 4 + [True]
        snapshots = []
        sampler.stop.wait.side_effect = lambda delay: snapshots.append(sampler.snapshot())
        with (patch.object(engine.time, "monotonic", side_effect=[1, 1, 11, 11, 21, 31, 31, 60]),
              patch.object(sampler, "_read", side_effect=[
                  {"generatedTokensTotal": 1}, {"generatedTokensTotal": 21}, {}, {"generatedTokensTotal": 31}])):
            sampler.run()
            self.assertEqual(sampler.snapshot(), {})
        self.assertNotIn("generatedTokensPerSecond", snapshots[0]["vllm"])
        self.assertEqual(snapshots[1]["vllm"]["generatedTokensPerSecond"], 2)
        self.assertEqual(set(snapshots[1]), {"vllm"})
        self.assertEqual(snapshots[2], {})
        self.assertNotIn("generatedTokensPerSecond", snapshots[3]["vllm"])

    def test_llama_metrics_parsing_and_rates(self):
        # As llama-server prints them, not as its documentation might suggest.
        sample = """
# HELP llamacpp:prompt_tokens_total Number of prompt tokens processed, excluding cached tokens
# TYPE llamacpp:prompt_tokens_total counter
llamacpp:prompt_tokens_total 1200
llamacpp:prompt_tokens_cached_total 4800
llamacpp:prompt_seconds_total 955.633
llamacpp:tokens_predicted_total 450
llamacpp:tokens_predicted_seconds_total 2493.33
llamacpp:n_busy_slots_per_decode 1.60787
llamacpp:prompt_cache_disk_skips_total{reason="secret"} 99
"""
        values = engine._llama_values(sample)
        self.assertEqual(values, {"promptTokensTotal": 1200, "cachedPromptTokensTotal": 4800,
                                  "predictedTokensTotal": 450})
        measured = engine._llama_measurements(values, {"promptTokensTotal": 200, "predictedTokensTotal": 250}, 10)
        self.assertEqual(measured["promptTokensPerSecond"], 100)
        self.assertEqual(measured["predictedTokensPerSecond"], 20)
        self.assertNotIn("secret", json.dumps(measured, allow_nan=False))
        # A counter reset must not manufacture a rate; an unchanged counter is a zero rate.
        self.assertNotIn("promptTokensPerSecond", engine._llama_measurements(values, {"promptTokensTotal": 2000, "predictedTokensTotal": 900}, 10))
        self.assertEqual(engine._llama_measurements(values, values, 10)["promptTokensPerSecond"], 0.0)

    @patch.object(engine, "_Connection")
    def test_llama_sampler_uses_only_the_owned_socket_and_is_bounded(self, factory):
        conn = factory.return_value
        response = conn.getresponse.return_value.__enter__.return_value
        response.status = 200
        response.read.return_value = b'llamacpp:prompt_tokens_total 7\n'
        # A router refuses the question without the name of a model.
        for model, asked in ((None, "/metrics"), ("muse-glimmer", "/metrics?model=muse-glimmer")):
            with self.subTest(model=model):
                self.assertEqual(engine._LlamaMetrics("server.sock", model)._read(), {"promptTokensTotal": 7})
                factory.assert_called_with("server.sock", 1)
                conn.request.assert_called_with("GET", asked)
                response.read.assert_called_with(engine.MIB + 1)

    def test_status_does_not_wait_for_the_first_scrape_and_close_stops_sampling(self):
        instance = engine.Engine(dict(engine="vllm", device="CUDA0", slots=2), {"assistant": {"method": "dflash"}})
        entered, resume, finished = threading.Event(), threading.Event(), threading.Event()

        def collect(sampler):
            entered.set()
            resume.wait(3)
            finished.set()
            return {}

        cuda = Mock()
        cuda.verify_live_residency.return_value = {"verified": True}
        cuda.gpu_index.return_value = "0"
        with (patch.dict(sys.modules, cuda_engine=cuda),
              patch.object(instance, "_command", return_value=["fixture"]),
              patch.object(instance, "_state", return_value="loaded"),
              patch.object(instance, "_drain"), patch.object(instance, "memory_usage", return_value={}),
              patch.object(engine.subprocess, "Popen", return_value=MagicMock(poll=lambda: None)),
              patch.object(engine._VllmMetrics, "_read", collect)):
            try:
                instance.start()
                self.assertTrue(entered.wait(2))
                sampler = instance._metrics
                self.assertTrue(sampler.dflash)
                self.assertNotIn("vllm", instance.stats())
                self.assertFalse(finished.is_set())
            finally:
                instance.close()
                resume.set()
            self.assertTrue(finished.wait(2))
            self.assertTrue(sampler.stop.is_set())
            self.assertNotIn("vllm", instance.stats())
