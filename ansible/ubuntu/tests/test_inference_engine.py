"""Run a fixture server on a real private socket without a model or a GPU."""
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

SPEC = importlib.util.spec_from_file_location("engine", Path(__file__).parents[2] / "inference/engine.py")
engine = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(engine)

MODEL = dict(model="demo", device="cpu", context=512, slots=2, threads=3, memoryMiB=128)
BODY = dict(messages=[dict(role="user", content="keep\n café 🔥  ")])
SERVER = r'''
import http.server, json, os, socketserver, sys, threading
from pathlib import Path

def arg(key):
    return sys.argv[sys.argv.index(key) + 1]

router = "--models-preset" in sys.argv
if router:
    root = Path(os.environ["LLAMA_CACHE"])
    assert (root / "weights.gguf").is_symlink()
    assert Path(arg("--models-preset")).read_text() == f"version = 1\n[demo]\nmodel = {root}/weights.gguf\n"
    assert "--no-models-autoload" in sys.argv and arg("--models-max") == "1"
assert "LLAMA_ARG_HOST" not in os.environ
assert arg("--ctx-size") == "1024" and arg("--parallel") == "2"
assert arg("--threads") == "3" and arg("--fit") == "off"
assert arg("--split-mode") == "none"
assert arg("--gpu-layers") == ("0" if arg("--device") == "none" else "all")
if not router and arg("--model") == "bad":
    sys.exit("confidential startup failure")
print("using device Vulkan0 (GPU)", flush=True)
print("offloaded " + ("12" if router else arg("--model")) + "/12 layers to GPU", flush=True)
barrier = threading.Barrier(2, timeout=3)

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.path == ("/models" if router else "/health")
        self.send_response(200)
        self.end_headers()
        if router:
            self.wfile.write(json.dumps({"data": [{"id": "demo", "status": {"value": self.server.state}}]}).encode())

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path in ("/models/load", "/models/unload?wait=1"):
            assert router and body == {"model": "demo"}
            self.server.state = "loaded" if self.path == "/models/load" else "unloaded"
            with Path(__file__).with_suffix(".calls").open("a") as log:
                print(self.path, file=log)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"success":true}')
            return
        assert self.path == "/v1/chat/completions"
        if body.get("seed") == 42 or (body.get("seed") == 43 and "image_url" in json.dumps(body)):
            self.send_error(400, "confidential server error")
            return
        if len(body["messages"]) == 1:
            barrier.wait()
        self.send_response(200)
        self.end_headers()
        data = json.dumps(body, ensure_ascii=False).encode()
        self.wfile.write(b"data: " + data + b"\n\ndata: [DONE]\n\n" if body["stream"] else data)

    def log_message(self, *args):
        pass

class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    pass

with Server(arg("--host"), Handler) as server:
    server.state = "unloaded"
    Path(arg("--host")).with_suffix(".pid").write_text(str(os.getpid()))
    server.serve_forever()
'''


class RouterLifetime(unittest.TestCase):
    def test_cuda_relay_reaps_gpu_workers_when_origin_exits(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as root:
            # A worker holding stdout open must not survive its API server.
            script = ("import subprocess, sys, time; "
                      "subprocess.Popen([sys.executable, '-c', "
                      "\"import time; print('ready', flush=True); time.sleep(15)\"]); time.sleep(15)")
            cmd = [sys.executable, "-I", engine.__file__, "--cuda-relay", root + "/socket", "18000",
                   sys.executable, "-I", "-c", script]
            with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as relay:
                self.assertEqual(relay.stdout.readline(), b"ready\n")
                relay.communicate(timeout=5)
                self.assertEqual(relay.returncode, 0)

    def test_supervisor_eof_reaps_the_isolated_server(self):
        if not engine._can_isolate():
            self.skipTest("requires Bubblewrap with private namespaces")
        # The server holds stdout open. Losing the monitor alone cannot
        # produce EOF while an orphaned server survives in the scope.
        cmd = [sys.executable, "-I", engine.__file__, *engine.ISOLATE, sys.executable, "-I", "-c",
               "import time; print('ready', flush=True); time.sleep(15)"]
        with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              start_new_session=True) as supervisor:
            try:
                self.assertEqual(supervisor.stdout.readline(), b"ready\n")
                supervisor.communicate(timeout=4)
                self.assertEqual(supervisor.returncode, 0)
            finally:
                try:
                    os.killpg(supervisor.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass


class InferenceEngine(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        binary = Path(directory) / "llama-server"
        binary.write_text(f"#!{sys.executable}\n" + SERVER)
        binary.chmod(0o700)
        self.enterContext(patch.object(engine, "SERVER", binary))
        self.enterContext(patch.dict(os.environ, LLAMA_ARG_HOST="unsafe"))
        self.enterContext(patch.object(engine, "LINUX", False))
        self.enterContext(patch.object(engine, "_can_isolate", return_value=False))

    def instance(self, layers="12", device="cpu"):
        instance = engine.Engine(dict(MODEL, device=device), Path(layers))
        self.addCleanup(instance.close)
        return instance

    def test_private_concurrent_chat_and_shutdown(self):
        instance = self.instance()
        self.assertFalse(instance.healthy())
        instance.start()
        path = Path(instance._socket)
        self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)
        pid = int(path.with_suffix(".pid").read_text())

        def chat(stream):
            return b"".join(instance.chat(dict(BODY, stream=stream)))

        with ThreadPoolExecutor(2) as pool:
            data, stream = pool.map(chat, [False, True])
        self.assertEqual(json.loads(data), dict(BODY, model="demo", stream=False))
        self.assertEqual(stream, b"data: " + data.replace(b"false", b"true") + b"\n\ndata: [DONE]\n\n")
        with self.assertRaisesRegex(ValueError, "^chat rejected$"):
            list(instance.chat(dict(BODY, seed=42)))
        self.assertEqual(instance.stats()["completed"], 2)
        self.assertEqual(instance.stats()["active"], 0)
        instance.close()
        instance.close()
        self.assertFalse(instance.healthy())
        self.assertFalse(path.parent.exists())
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)

    def test_offload_requires_all_layers_on_selected_device(self):
        instance = self.instance(device="Vulkan0")
        instance.start()
        self.assertTrue(instance.healthy())
        for layers, device in [("11", "Vulkan0"), ("12", "Vulkan1")]:
            other = self.instance(layers, device)
            with self.assertRaisesRegex(RuntimeError, "offload"):
                other.start()
            self.assertFalse(other.healthy())
            self.assertIsNone(other._directory)

    def test_isolated_router_waits_for_the_pinned_model_and_unloads_it(self):
        with patch.object(engine, "_can_isolate", return_value=True), patch.object(engine, "ISOLATE", []):
            instance = self.instance(device="Vulkan0")
            instance.start()
            self.assertTrue(instance.healthy())
            instance.close()
            instance.close()
            self.assertEqual(engine.SERVER.with_suffix(".calls").read_text().splitlines(),
                             ["/models/load", "/models/unload?wait=1"])

    def test_cuda_downloads_live_with_the_origin_outside_home_cache(self):
        instance = self.instance(device="CUDA0")
        instance.spec["engine"] = "vllm"
        with (patch.object(sys, "path", [str(Path(engine.__file__).parent), *sys.path]),
              patch.dict(os.environ, HF_HOME="/tmp/other", HF_TOKEN="private"),
              patch.object(instance, "_command", return_value=["fixture"]),
              patch.object(subprocess, "Popen", side_effect=OSError) as spawn):
            with self.assertRaises(OSError):
                instance.start()
        env = spawn.call_args.kwargs["env"]
        self.assertEqual(Path(env["HF_HOME"]), Path(engine.__file__).resolve().parent / "hf-cache")
        self.assertNotIn("HF_TOKEN", env)

    def test_failed_start_is_sanitized(self):
        instance = self.instance("bad")
        with self.assertRaisesRegex(RuntimeError, "^engine failed to start$"):
            instance.start()
        self.assertIsNone(instance._directory)

    def test_reject_extensions_and_media_before_contacting_server(self):
        instance = self.instance()
        for update in [
            {"model": "another"}, {"chat_template": "custom"}, {"grammar": "custom"},
            {"lora": []}, {"id_slot": 0}, {"tools": [{"type": "web_search"}]},
            {"response_format": {"type": "json_schema", "json_schema": {"schema": {"$ref": "file:///secret"}}}},
            {"messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "https://invalid"}}]}]},
            {"messages": [{"role": "user", "content": [{"type": "text", "text": "ok", "file": "secret"}]}]},
            {"messages": [{"role": "assistant", "content": "Hello.", "chat_template": "custom"}]},
            {"messages": [{"role": "assistant", "content": "Hello.", "reasoning": {"file": "secret"}}]},
            {"messages": [{"role": "assistant", "content": "", "reasoning": "a", "reasoning_content": "b"}]},
            {"messages": [{"role": "user", "content": "hello", "reasoning": "unexpected"}]},
        ]:
            with self.subTest(update=update), self.assertRaises(ValueError):
                list(instance.chat(dict(BODY, **update)))

    def test_follow_up_keeps_the_reasoning_a_client_replays(self):
        payload = json.loads(engine._payload({
            "messages": [
                {"role": "user", "content": "hello"},
                {"role": "assistant", "content": "Hello.", "reasoning": "User says hello.", "refusal": None},
                {"role": "user", "content": "hello again"},
            ]
        }, "demo"))
        self.assertEqual(payload["messages"][1], {
            "role": "assistant", "content": "Hello.", "reasoning_content": "User says hello.",
        })
        empty = json.loads(engine._payload({
            "messages": [{"role": "assistant", "content": None, "reasoning_content": "Think first."}]
        }, "demo"))
        self.assertEqual(empty["messages"][0]["content"], "")
        self.assertEqual(empty["messages"][0]["reasoning_content"], "Think first.")

    def test_tool_result_and_follow_up_reach_the_engine_after_reasoning(self):
        instance = self.instance()
        instance.start()
        calls = [{"id": "one", "type": "function", "function": {"name": "lookup", "arguments": "{}"}}]
        history = [
            {"role": "user", "content": "look it up"},
            {"role": "assistant", "content": None, "reasoning": "check", "tool_calls": calls},
            {"role": "tool", "tool_call_id": "one", "content": "cobalt"},
            {"role": "assistant", "content": "cobalt", "reasoning": None},
            {"role": "user", "content": "repeat it"},
        ]
        reply = json.loads(b"".join(instance.chat({"messages": history, "stream": False})))
        self.assertEqual(reply["messages"], [
            history[0], {"role": "assistant", "content": "", "reasoning_content": "check", "tool_calls": calls},
            history[2], {"role": "assistant", "content": "cobalt"}, history[4],
        ])
        self.assertIsNone(history[1]["content"])

    def test_screenshot_history_reaches_vision_or_falls_back_before_streaming(self):
        instance = self.instance()
        instance.start()
        image = {"type": "image_url", "image_url": {"url": "data:image/png;base64,"
                 "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}}
        calls = [{"id": "one", "type": "function", "function": {"name": "read", "arguments": "{}"}}]
        history = [
            {"role": "assistant", "content": None, "tool_calls": calls},
            {"role": "tool", "tool_call_id": "one", "content": "Screenshot captured"},
            {"role": "user", "content": [{"type": "text", "text": "Check the border"}, image]},
        ]
        instance.spec["engine"] = "vllm"
        body = dict(messages=history, stream=True)
        def send(seed):
            data = b"".join(instance.chat(dict(body, seed=seed)))
            self.assertEqual(data.count(b"data: [DONE]"), 1)
            return json.loads(data.splitlines()[0][6:])["messages"]
        self.assertEqual(send(0), history)
        fallback = send(43)
        self.assertEqual(fallback[:2], history[:2])
        self.assertTrue(fallback[2]["content"].startswith("Check the border\n[Image unavailable"))
        self.assertNotIn("base64", str(fallback))
        instance.spec["engine"] = "llama.cpp"
        self.assertEqual(send(0), fallback)
        self.assertEqual(history[2]["content"][1], image)

    def test_vision_never_fetches_external_media_or_forwards_extra_fields(self):
        for image in [{"url": "https://invalid"}, {"url": "file:///secret"},
                      {"url": "data:image/png;base64,!!!!"}, {"url": "data:text/html;base64,YQ=="},
                      {"url": "data:image/png;base64,YQ==", "path": "secret"}]:
            part = {"type": "image_url", "image_url": image}
            with self.subTest(image=image), self.assertRaises(ValueError):
                engine._payload({"messages": [{"role": "user", "content": [part]}]}, "demo", images=True)

    def test_llama_and_ik_expose_prometheus_metrics_for_the_hub(self):
        self.assertIn("--metrics", engine.Engine(dict(MODEL), Path("12"))._llama())

    def test_batch_follows_the_placement_and_is_small_by_default_on_vulkan_and_cpu(self):
        for device, batch, expected in (("Vulkan0", None, "512"), ("Vulkan0", 2048, "2048"),
                                        ("cpu", 1024, "1024"), ("cpu", None, "512")):
            spec = dict(MODEL, device=device, **({"batch": batch} if batch else {}))
            args = engine.Engine(spec, Path("12"))._llama()
            for flag in ("--batch-size", "--ubatch-size"):
                self.assertEqual(args[args.index(flag) + 1] if flag in args else None, expected)

    def test_cuda_dflash_uses_a_separate_draft_model(self):
        spec = dict(MODEL, device="CUDA0", drafter=Path("draft.gguf"), speculativeTokens=7)
        args = engine.Engine(spec, Path("target.gguf"))._llama()
        for flag, value in (("--model-draft", "draft.gguf"), ("--spec-type", "draft-dflash2"),
                            ("--device-draft", "CUDA0"), ("--spec-draft-n-max", "7"),
                            ("--spec-draft-sampling", "probabilistic"), ("--flash-attn", "on")):
            self.assertEqual(args[args.index(flag) + 1], value)
        self.assertNotIn("--shard", args)
        greedy = engine.Engine(dict(spec, speculativeSampling="greedy"), Path("target.gguf"))._llama()
        self.assertEqual(greedy[greedy.index("--spec-draft-sampling") + 1], "greedy")

    def test_llama_kv_cache_prompt_caching_similarity_and_jinja(self):
        spec = dict(MODEL, device="CUDA0", tools=True, kvCacheDtype="q8_0", prefixCaching=True)
        args = engine.Engine(spec, Path("12"))._llama()
        for flag, value in (("--cache-type-k", "q8_0"), ("--cache-type-v", "q8_0"),
                            ("--flash-attn", "on"), ("--slot-prompt-similarity", "0.35")):
            self.assertEqual(args[args.index(flag) + 1], value)
        self.assertIn("--cache-prompt", args)
        self.assertIn("--jinja", args)
        custom = engine.Engine(dict(spec, kvCacheDtype="f8_e4m3", slotPromptSimilarity=0.25), Path("12"))._llama()
        self.assertEqual(custom[custom.index("--cache-type-k") + 1], "f8_e4m3")
        self.assertEqual(custom[custom.index("--cache-type-v") + 1], "f8_e4m3")
        self.assertEqual(custom[custom.index("--flash-attn") + 1], "on")
        self.assertEqual(custom[custom.index("--slot-prompt-similarity") + 1], "0.25")
        multi_default = engine.Engine(MODEL, Path("12"))._llama()
        self.assertIn("--cache-prompt", multi_default)
        self.assertEqual(multi_default[multi_default.index("--slot-prompt-similarity") + 1], "0.35")
        disabled = engine.Engine(dict(MODEL, prefixCaching=False), Path("12"))._llama()
        self.assertIn("--no-cache-prompt", disabled)
        self.assertNotIn("--cache-prompt", disabled)

    def test_llama_mmproj_direct_router_and_vision_chat(self):
        direct = engine.Engine(dict(MODEL, device="CUDA0", mmproj=Path("vision.gguf")), Path("12"))._llama()
        self.assertEqual(direct[direct.index("--mmproj") + 1], "vision.gguf")
        self.assertIn("--no-mmproj", direct)
        with tempfile.TemporaryDirectory() as root:
            router_engine = engine.Engine(dict(MODEL, device="CUDA0", mmproj=Path("vision.gguf")), Path("12"))
            router_engine._router, router_engine._directory = True, Mock()
            router_engine._directory.name = root
            router_args = router_engine._llama()
            self.assertNotIn("--mmproj", router_args)
            self.assertIn("mmproj = vision.gguf\n", (Path(root) / "models.ini").read_text())
        instance = self.instance()
        instance.spec["mmproj"] = Path("vision.gguf")
        instance.start()
        image = {"type": "image_url", "image_url": {"url": "data:image/png;base64,"
                 "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}}
        history = [
            {"role": "system", "content": "You inspect screenshots."},
            {"role": "user", "content": [{"type": "text", "text": "Inspect"}, image]},
        ]
        direct_reply = json.loads(b"".join(instance.chat({"messages": history, "stream": False, "seed": 0})))
        self.assertEqual(direct_reply["messages"], history)
        fallback_reply = json.loads(b"".join(instance.chat({"messages": history, "stream": False, "seed": 43})))
        self.assertTrue(fallback_reply["messages"][1]["content"].startswith("Inspect\n[Image unavailable"))

    def test_tool_history_validation_normalizes_no_input_and_rejects_malformed(self):
        tools = [
            {"type": "function", "function": {"name": "status", "parameters": {"type": "object", "properties": {}}}},
            {"type": "function", "function": {"name": "read", "parameters": {
                "type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}},
        ]
        # Valid JSON object strings are kept byte-for-byte for prompt cache reuse.
        valid_args = '{  "path" : "a.py" }'
        valid_body = {
            "tools": tools,
            "messages": [
                {"role": "assistant", "content": None, "tool_calls": [
                    {"id": "1", "type": "function", "function": {"name": "read", "arguments": valid_args}},
                    {"id": "2", "type": "function", "function": {"name": "status", "arguments": ""}},
                    {"id": "3", "type": "function", "function": {"name": "status", "arguments": None}},
                ]},
                {"role": "tool", "tool_call_id": "1", "content": "ok"},
            ],
        }
        payload = json.loads(engine._payload(valid_body, "demo"))
        calls = payload["messages"][0]["tool_calls"]
        self.assertEqual(calls[0]["function"]["arguments"], valid_args)
        self.assertEqual(calls[1]["function"]["arguments"], "{}")
        self.assertEqual(calls[2]["function"]["arguments"], "{}")
        # Caller's original structures are never mutated.
        self.assertEqual(valid_body["messages"][0]["tool_calls"][1]["function"]["arguments"], "")
        self.assertIsNone(valid_body["messages"][0]["tool_calls"][2]["function"]["arguments"])
        for bad_call in [
            {"id": "x", "type": "function", "function": {"name": "read", "arguments": ""}},
            {"id": "x", "type": "function", "function": {"name": "read", "arguments": None}},
            {"id": "x", "type": "function", "function": {"name": "read", "arguments": '{"path": '}},
            {"id": "x", "type": "function", "function": {"name": "read", "arguments": "[]"}},
            {"id": "x", "type": "function", "function": {"name": "read", "arguments": '{"n": NaN}'}},
            {"id": "x", "type": "function", "function": {"name": "read", "arguments": '{"n": Infinity}'}},
            {"id": "x", "type": "function", "function": {"name": "read", "arguments": '{"n": 1e400}'}},
            {"id": "x", "type": "function", "function": {"name": "read", "arguments": '{"s": "\\ud800"}'}},
            {"id": "x", "type": "function", "function": {"name": "unknown", "arguments": ""}},
            {"id": "x", "type": "function", "function": {"name": "", "arguments": "{}"}},
        ]:
            with self.subTest(bad_call=bad_call), self.assertRaises(ValueError):
                engine._payload({"tools": tools, "messages": [
                    {"role": "assistant", "content": None, "tool_calls": [bad_call]}
                ]}, "demo")

    def test_memory_held_by_the_engine_leaves_out_the_cache_of_its_weights(self):
        instance = self.instance()
        instance._process = Mock(pid=7, **{"poll.return_value": None})
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            group = root / "homelab-inference-x.scope"
            group.mkdir()
            (root / "cgroup").write_text("0::/homelab-inference-x.scope\n")
            (group / "memory.current").write_text(str(12288 * engine.MIB))
            (group / "memory.peak").write_text(str(12288 * engine.MIB))
            (group / "memory.stat").write_text(
                f"anon {8000 * engine.MIB}\nactive_file {300 * engine.MIB}\n"
                f"inactive_file {3900 * engine.MIB}\nslab_reclaimable {88 * engine.MIB}\n")
            places = {"/proc/7/cgroup": root / "cgroup", "/sys/fs/cgroup": root}
            for limit, expected in ((str(12288 * engine.MIB), {"limitMiB": 12288}), ("max", {})):
                (group / "memory.max").write_text(limit + "\n")
                with patch.object(engine, "LINUX", True), patch.object(engine, "Path", side_effect=places.get):
                    self.assertEqual(instance.memory_usage(), dict(memoryMiB=12288, peakMiB=12288, heldMiB=8000, **expected))
        instance._process = None

    def test_engine_classifies_last_failure_category(self):
        instance = self.instance()
        with self.assertRaises(RuntimeError):
            list(instance.chat(dict(BODY, stream=False)))
        self.assertEqual(instance.stats()["lastEngineFailure"], "process")
        with patch.object(instance, "_generate", side_effect=RuntimeError("chat failed")):
            with self.assertRaises(RuntimeError):
                list(instance.chat(dict(BODY, stream=False)))
        self.assertEqual(instance.stats()["lastEngineFailure"], "upstream-status")

        def raise_timeout(*_):
            try:
                raise TimeoutError("timed out")
            except TimeoutError:
                raise RuntimeError("chat interrupted") from None

        with patch.object(instance, "_generate", side_effect=raise_timeout):
            with self.assertRaises(RuntimeError):
                list(instance.chat(dict(BODY, stream=False)))
        self.assertEqual(instance.stats()["lastEngineFailure"], "socket-timeout")

    def test_empty_assistant_turn_and_empty_refusal_are_normalized(self):
        history = [
            {"role": "user", "content": "start"},
            {"role": "assistant", "content": None, "refusal": ""},
            {"role": "user", "content": "resume"},
        ]
        payload = json.loads(engine._payload({"messages": history}, "demo"))
        self.assertEqual(payload["messages"][1], {"role": "assistant", "content": ""})
        self.assertIsNone(history[1]["content"])
        self.assertEqual(history[1]["refusal"], "")

    def test_health_check_retries_once_on_transient_timeout_without_evicting_live_engine(self):
        instance = self.instance()
        instance._process = Mock()
        instance._process.poll.return_value = None
        instance._socket = "/tmp/fake.sock"
        with patch.object(instance, "_probe_state", side_effect=[(None, True), ("loaded", False)]) as probe, \
                patch.object(engine.time, "sleep"):
            self.assertTrue(instance.healthy())
            self.assertEqual(probe.call_count, 2)
        with patch.object(instance, "_probe_state", return_value=(None, False)) as probe, \
                patch.object(engine.time, "sleep"):
            self.assertFalse(instance.healthy())
            self.assertEqual(probe.call_count, 1)

    def test_only_a_placement_that_asks_drafts(self):
        args = engine.Engine(dict(MODEL, draft="mtp"), Path("12"))._llama()
        self.assertEqual(args[args.index("--spec-type") + 1], "draft-mtp")
        self.assertNotIn("--spec-type", engine.Engine(MODEL, Path("12"))._llama())

    def test_shards_are_named_and_mapped_so_a_table_can_stay_on_disk(self):
        for device, mode in (("Vulkan0", "mmap"), ("cpu", None)):
            args = engine.Engine(dict(MODEL, device=device, shards=[Path("34"), Path("56")]), Path("12"))._llama()
            self.assertEqual(args[args.index("--shard") + 1], "34,56")
            self.assertEqual(args[args.index("--load-mode") + 1] if "--load-mode" in args else None, mode)
        with tempfile.TemporaryDirectory() as root:
            instance = engine.Engine(dict(MODEL, shards=[Path("34")]), Path("12"))
            instance._router, instance._directory = True, Mock()
            instance._directory.name = root
            self.assertNotIn("--shard", instance._llama())
            self.assertIn("shard = 34\n", (Path(root) / "models.ini").read_text())

    def test_linux_scope(self):
        with patch.object(engine, "LINUX", True):
            cpu_args = self.instance(device="cpu")._command()
            gpu_args = self.instance(device="CUDA0")._command()
        self.assertIn("--scope", cpu_args)
        self.assertIn("--user", cpu_args)
        self.assertIn("--property=MemoryMax=128M", cpu_args)
        self.assertIn("--property=CPUWeight=10", cpu_args)
        self.assertNotIn("--no-nice", cpu_args)
        self.assertTrue(any(str(a).startswith("--unit=homelab-inference-") for a in cpu_args))
        self.assertIn("--property=CPUWeight=100", gpu_args)
        self.assertIn("--property=IOWeight=10", gpu_args)
        self.assertIn("--no-nice", gpu_args)

    def test_shared_scope_headroom(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for file, value in {"high": 3000, "max": 5000, "current": 2300}.items():
            (root / ("memory." + file)).write_text(str(value * engine.MIB))
        (root / "memory.stat").write_text(f"inactive_file {300 * engine.MIB}\n")
        self.assertEqual(engine.scope_headroom(root), 1000)
        (root / "memory.high").write_text("max")
        self.assertEqual(engine.scope_headroom(root), 3000)

    def test_unmapped_checkpoint_cache_does_not_prevent_another_load(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for file, value in {"high": 40148, "max": 42658, "current": 32093}.items():
            (root / ("memory." + file)).write_text(str(value * engine.MIB))
        def sample(**stats):
            (root / "memory.stat").write_text("".join(f"{k} {v * engine.MIB}\n" for k, v in stats.items()))
            return engine.scope_headroom(root)
        cache = dict(inactive_file=19100, active_file=12025)
        self.assertEqual(sample(**cache), 27155)
        self.assertEqual(sample(**cache, file_mapped=1000, file_dirty=300, file_writeback=100), 37780)
        self.assertEqual(sample(**cache, file_mapped=14000, file_dirty=0, file_writeback=0), 27155)

    def test_hardware(self):
        def read(*cmd):
            if "--list-devices" in cmd:
                return "Available devices:\n  MTL0: Test GPU (128 MiB, 63 MiB free)\n  Vulkan0: llvmpipe (512 MiB, 511 MiB free)\n"
            if "hw.memsize" in cmd:
                return str(2**30)
            return "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 64."

        with patch.object(engine, "_read", read):
            info = engine.hardware()
        self.assertEqual(info["devices"], ["MTL0"])
        self.assertEqual(info["vramFreeMiB"], 63)
        self.assertEqual(info["availableMiB"], 1)


if __name__ == "__main__":
    unittest.main()
