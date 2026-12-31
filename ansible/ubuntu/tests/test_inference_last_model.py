"""The last model served is remembered, and preloaded after a restart."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[2] / "inference"))
import node as nodes
sys.path.pop(0)


def settings(**extra):
    models = [
        dict(model="small", engine="auto", state="serve", device="Vulkan0", slots=1,
             threads=2, memoryMiB=1536, context=2048, idleSeconds=30, tools=True),
        dict(model="large", engine="auto", state="serve", device="Vulkan0", slots=1,
             threads=2, memoryMiB=4096, context=2048, idleSeconds=30, tools=True),
        dict(model="retired", engine="auto", state="absent", device="Vulkan0", slots=1,
             threads=2, memoryMiB=1024, context=2048, idleSeconds=30, tools=True),
    ]
    return dict(ssh=None, backend="vulkan", reserveMiB=512, budgetMiB=8192,
                models=models, **extra)


def catalog():
    return {name: dict(url=f"https://example.invalid/{name}.gguf",
                       sha256="b" * 64, bytes=2048) for name in ("small", "large", "retired")}


class LastModel(unittest.TestCase):
    def test_a_restart_preloads_the_last_model_served(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "last-model"
            first = nodes.Node(settings(), catalog(), last_model_path=path)
            first.remember("large")
            self.assertEqual(path.read_text(), "large\n")
            second = nodes.Node(settings(), catalog(), last_model_path=path)
            self.assertEqual(second.preload_target(), "large")

    def test_a_declared_preload_wins_over_the_last_model(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "last-model"
            nodes.Node(settings(), catalog(), last_model_path=path).remember("large")
            node = nodes.Node(settings(preload="small"), catalog(), last_model_path=path)
            self.assertEqual(node.preload_target(), "small")

    def test_a_remembered_model_no_longer_served_is_ignored(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "last-model"
            path.write_text("retired\n")
            node = nodes.Node(settings(), catalog(), last_model_path=path)
            self.assertIsNone(node.preload_target())
            path.write_text("unknown\n")
            node = nodes.Node(settings(), catalog(), last_model_path=path)
            self.assertIsNone(node.preload_target())

    def test_no_memory_no_preload(self):
        with tempfile.TemporaryDirectory() as directory:
            node = nodes.Node(settings(), catalog(),
                              last_model_path=Path(directory) / "last-model")
            self.assertIsNone(node.preload_target())

    def test_remembering_twice_writes_once(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "last-model"
            node = nodes.Node(settings(), catalog(), last_model_path=path)
            node.remember("small")
            node.remember("small")
            self.assertEqual(path.read_text(), "small\n")
            self.assertEqual(sorted(p.name for p in Path(directory).iterdir()), ["last-model"])

    def test_removing_the_remembered_model_forgets_it(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "last-model"
            node = nodes.Node(settings(), catalog(), last_model_path=path)
            node.remember("large")
            with patch.object(nodes.Node, "discard", lambda self, pin: None):
                node.remove("large")
            self.assertIsNone(node.last_used)
            self.assertFalse(path.exists())

    def test_a_failed_write_does_not_raise(self):
        node = nodes.Node(settings(), catalog(), last_model_path="/proc/last-model")
        node.remember("small")  # Best effort: preloading is a kindness.
        self.assertEqual(node.last_used, "small")


if __name__ == "__main__":
    unittest.main()
