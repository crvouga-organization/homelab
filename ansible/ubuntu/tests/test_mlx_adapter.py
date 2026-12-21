"""Exercise the Metal adapter contract without installing MLX on workers."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

SPEC = importlib.util.spec_from_file_location("mlx_adapter", Path(__file__).parents[2] / "inference/mlx_adapter.py")
adapter = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(adapter)

CONFIG = dict(model_type="qwen3", architectures=["Qwen3ForCausalLM"], max_position_embeddings=32)
MESSAGES = [dict(role=role, content=" café\n") for role in ("system", "user", "assistant", "user")]
BODY = dict(messages=MESSAGES, max_tokens=2)


class MetalAdapter(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)
        self.mx, self.lm, self.sampling = Mock(), Mock(), Mock()
        self.mx.metal.is_available.return_value = True
        self.mx.default_device.return_value = self.mx.gpu
        self.tokenizer = Mock()
        self.tokenizer.apply_chat_template.return_value = [1, 2, 3]
        self.lm.load.return_value = (self.lm.model, self.tokenizer)
        self.lm.stream_generate.return_value = [
            Mock(text="", prompt_tokens=3, generation_tokens=1),
            Mock(text="🔥", prompt_tokens=3, generation_tokens=2),
        ]
        modules = {"mlx": Mock(core=self.mx), "mlx.core": self.mx, "mlx_lm": self.lm,
                   "mlx_lm.sample_utils": self.sampling}
        for patched in (patch.dict(sys.modules, modules), patch.dict(os.environ, HF_HUB_OFFLINE="0")):
            patched.start()
            self.addCleanup(patched.stop)

    def load(self, **changes):
        (self.path / "config.json").write_text(json.dumps({**CONFIG, **changes}))
        return adapter.Model(self.path, dict(context=5))

    def test_local_only_and_exact_context(self):
        model = self.load()
        self.assertEqual(os.environ["HF_HUB_OFFLINE"], "1")
        self.lm.load.assert_called_once_with(
            self.path.resolve(), trust_remote_code=False,
            tokenizer_config=dict(local_files_only=True, trust_remote_code=False))
        self.assertEqual(list(model.generate(BODY)), [("", 3, 1), ("🔥", 3, 2)])
        self.tokenizer.apply_chat_template.assert_called_once_with(
            MESSAGES, tokenize=True, add_generation_prompt=True, enable_thinking=False)
        self.sampling.make_sampler.assert_called_once_with(temp=0)
        self.mx.random.seed.assert_not_called()
        self.lm.stream_generate.assert_called_once_with(
            self.lm.model, self.tokenizer, prompt=[1, 2, 3], max_tokens=2,
            sampler=self.sampling.make_sampler.return_value)

    def test_sampling(self):
        list(self.load().generate(dict(BODY, temperature=0.7, seed=0)))
        self.sampling.make_sampler.assert_called_once_with(temp=0.7)
        self.mx.random.seed.assert_called_once_with(0)

    def test_reject_before_generation(self):
        model = self.load()
        for changes in (dict(max_tokens=3), dict(max_tokens=0), dict(max_tokens=True),
                        dict(temperature=float("nan")), dict(temperature=-1), dict(seed=-1),
                        dict(tools=[{}]), dict(messages=[]), dict(messages=[dict(role="tool", content="")]),
                        dict(messages=[dict(role="user", content=[])])):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                list(model.generate(dict(BODY, **changes)))
        self.lm.stream_generate.assert_not_called()

    def test_reject_unsupported_or_custom_architecture(self):
        for changes in (dict(model_type="unknown"), dict(architectures=["Unknown"]),
                        dict(model_file="custom.py"), dict(auto_map={}), dict(max_position_embeddings=4)):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.load(**changes)
        self.lm.load.assert_not_called()

    def test_require_metal_and_active_gpu(self):
        self.mx.metal.is_available.return_value = False
        with self.assertRaises(RuntimeError):
            self.load()
        self.mx.metal.is_available.return_value = True
        self.mx.default_device.return_value = self.mx.cpu
        with self.assertRaises(RuntimeError):
            self.load()
        self.lm.load.assert_not_called()
