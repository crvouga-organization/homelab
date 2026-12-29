"""Offline runtime choice, cache integrity and recovery."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).parents[2] / "inference"))
import deploy
import node
import selection
import session
import variants
sys.path.pop(0)


class Selection(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(variants, "ROOT", Path(directory)))
        self.enterContext(patch.object(node, "longevity_status", return_value={}))
        self.spec = dict(slots=1, tools=False, device="cpu", model="test", memoryMiB=1024,
                         context=1024, threads=2, state="serve", idleSeconds=0)
        self.pin = dict(sha256="test", variants={"mlx": [], "onnx": []})
        self.paths = {"llama.cpp": "a", "onnx": "b"}

    def test_never_cross_devices_or_remove_capabilities(self):
        for system, arch, backend, device, expected in [
            ("Darwin", "arm64", "metal", "MTL0", ["llama.cpp", "mlx"]),
            ("Linux", "x86_64", "cpu", "cpu", ["llama.cpp", "onnx"]),
            ("Linux", "aarch64", "cpu", "cpu", ["llama.cpp"]),
            ("Linux", "x86_64", "cuda", "CUDA0", ["llama.cpp"]),
            ("Linux", "aarch64", "vulkan", "Vulkan0", ["llama.cpp"]),
        ]:
            with patch("platform.system", return_value=system), patch("platform.machine", return_value=arch):
                spec = dict(self.spec, device=device)
                self.assertEqual(list(variants.candidates(spec, self.pin, backend)), expected)
                for extra in [dict(tools=True), dict(slots=2), dict(engine="llama.cpp")]:
                    self.assertEqual(list(variants.candidates(dict(spec, **extra), self.pin, backend)), ["llama.cpp"])
                forced = list(variants.candidates(dict(spec, engine="onnx"), self.pin, backend))
                self.assertEqual(forced, ["onnx"] if "onnx" in expected else [])

    def test_winner_persists_until_hardware_or_model_changes(self):
        launcher = MagicMock()
        with patch.object(selection, "fingerprint", side_effect=["a", "a", "b"]), patch.object(
                selection, "probe", side_effect=[12, 18, 22, 10]) as probe:
            def rank():
                return selection.rank(self.spec, self.pin, self.paths, {}, launcher)
            self.assertEqual(rank()[0], ["onnx", "llama.cpp"])
            self.assertEqual(rank()[0], ["onnx", "llama.cpp"])
            self.assertEqual(probe.call_count, 2)
            self.assertEqual(rank()[0], ["llama.cpp", "onnx"])
            self.assertEqual(launcher.return_value.close.call_count, 4)

    def test_incomplete_probe_is_retried_and_never_uses_client_content(self):
        launcher = MagicMock()
        engine = launcher.return_value
        engine.chat.side_effect = [RuntimeError(), *[[
            json.dumps(dict(usage=dict(completion_tokens=4), choices=[{}])).encode()]] * 3]
        with patch.object(selection, "fingerprint", return_value="a"):
            order, _ = selection.rank(self.spec, self.pin, self.paths, {}, launcher)
        self.assertEqual(order, ["onnx"])
        self.assertEqual(engine.close.call_count, 2)
        self.assertFalse(list(variants.ROOT.iterdir()))
        self.assertEqual(engine.chat.call_args.args[0]["max_tokens"], 24)

    def test_failed_start_uses_next_ranked_engine_before_user_chat_only(self):
        n = node.Node(dict(models=[self.spec], budgetMiB=2048, reserveMiB=512), {"test": self.pin})
        n.paths["test"] = self.paths
        bad, good = MagicMock(), MagicMock()
        bad.start.side_effect = RuntimeError()
        good.chat.side_effect = RuntimeError()
        with (patch.object(node, "hardware", return_value={}),
              patch.object(node, "memory", return_value=(8192, 4096)),
              patch.object(node, "admission_memory", return_value=4096),
              patch.object(selection, "rank", return_value=(["onnx", "llama.cpp"], {})),
              patch.object(node, "Engine", side_effect=[bad, good])):
            with self.assertRaises(RuntimeError):
                list(n.run("chat", "test", {}))
        bad.close.assert_called_once()
        bad.chat.assert_not_called()
        good.chat.assert_called_once()
        self.assertEqual(n.active["test"], 0)
        self.assertEqual(n.selected["test"], "llama.cpp")

    def test_integrity_repair_and_removal(self):
        pin = dict(name="config.json", url="https://huggingface.co/org/model/resolve/" + "a"*40 + "/config.json",
                   sha256=hashlib.sha256(b"{}").hexdigest(), bytes=2)
        with patch.object(variants.artifacts, "_download", side_effect=lambda u, s, p: p.write_bytes(b"{}")) as get:
            folder = variants.fetch([pin])
            self.assertEqual(variants.fetch([pin]), folder)
            self.assertEqual(get.call_count, 1)
            (folder / "config.json").write_bytes(b"!!")
            variants.fetch([pin])
            self.assertEqual(get.call_count, 2)
            variants.remove([pin])
            self.assertFalse(folder.exists())
        for invalid in [dict(pin, name="../config.json"), dict(pin, url=pin["url"].replace("a"*40, "main")),
                        dict(pin, name="load.py"), dict(pin, name="Config.json")]:
            with self.assertRaises(ValueError):
                variants.fetch([pin, invalid])

    def test_drain_and_billing_leave_both_gateways_running(self):
        path = variants.ROOT / "config.json"
        node = dict(models=[], backend="cpu")
        draining = dict(node, draining=True, rented=True, hourlyRate=2, currency="USD")
        self.assertEqual(deploy.version(node, {}), deploy.version(draining, {}))
        for config in (lambda n: {"nodes": {"worker": n}}, lambda n: {"id": "worker", "node": n}):
            path.write_text(json.dumps(config(node)))
            desired = config(draining)
            self.assertFalse(deploy.restart_required(path, desired))
            self.assertEqual(desired, config(draining))
            self.assertTrue(deploy.restart_required(path, config(dict(draining, backend="cuda"))))
            path.write_text(json.dumps(desired))
            self.assertFalse(deploy.restart_required(path, config(node)))
            path.write_text("broken")
            self.assertTrue(deploy.restart_required(path, config(node)))

    def test_disconnected_worker_never_executes_old_runtime(self):
        settings = dict(ssh=["ssh", "test"], models=[], backend="cpu")
        with patch.object(deploy.subprocess, "run", return_value=MagicMock(returncode=255)):
            self.assertIsNone(deploy.deploy(settings, {}))
        version = deploy.version(settings, {})
        self.assertNotEqual(version, deploy.version(dict(settings, backend="vulkan"), {}))
        command = session.command(settings, version)[-1]
        self.assertIn(version, command)
        self.assertIn(" && ", command)
