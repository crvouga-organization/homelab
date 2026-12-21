"""Exercise the CPU adapter without downloading a model or installing GenAI in CI."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

SPEC = importlib.util.spec_from_file_location("onnx_adapter", Path(__file__).parents[2] / "inference/onnx_adapter.py")
adapter = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(adapter)

BODY = dict(messages=[dict(role="system", content="brief"), dict(role="user", content=" café\n"),
                      dict(role="assistant", content="yes"), dict(role="user", content="why?")],
            max_tokens=2)


class OnnxAdapter(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)
        for name in adapter.FILES:
            (self.path / name).touch()
        self.config = self.path / "genai_config.json"
        self.decoder = dict(filename="model.onnx", head_size=1, hidden_size=1,
                            num_attention_heads=1, num_hidden_layers=1, num_key_value_heads=1,
                            session_options=dict(log_id="onnxruntime-genai", provider_options=[]),
                            inputs=dict(input_ids="input_ids", attention_mask="attention_mask",
                                        past_key_names="past_key_values.%d.key",
                                        past_value_names="past_key_values.%d.value"),
                            outputs=dict(logits="logits", present_key_names="present.%d.key",
                                         present_value_names="present.%d.value"))
        self.og = Mock()
        self.og.Model.return_value.device_type = "CPU"
        self.tokenizer = self.og.Tokenizer.return_value
        self.tokenizer.encode.return_value = [1, 2, 3]
        self.tokenizer.create_stream.return_value.decode.side_effect = ["", "🔥"]
        self.generator = self.og.Generator.return_value
        self.generator.is_done.return_value = False
        self.generator.get_next_tokens.side_effect = [[4], [5]]
        for patched in (patch.dict(sys.modules, onnxruntime_genai=self.og), patch.dict(os.environ)):
            patched.start()
            self.addCleanup(patched.stop)

    def load(self, context=5):
        model = dict(type="qwen3", context_length=32, vocab_size=8, bos_token_id=0,
                     eos_token_id=[6, 7], pad_token_id=0, decoder=self.decoder)
        self.config.write_text(json.dumps(dict(model=model, search=dict(num_beams=1, num_return_sequences=1))))
        return adapter.Model(self.path, dict(context=context, threads=2))

    def test_cpu_stream_exact_context(self):
        model = self.load()
        self.og.Config.assert_called_once_with(str(self.path.resolve()))
        config = self.og.Config.return_value
        config.clear_providers.assert_called_once_with()
        options = json.loads(config.overlay.call_args.args[0])["model"]["decoder"]["session_options"]
        self.assertEqual(options, dict(intra_op_num_threads=2, inter_op_num_threads=1))
        self.assertEqual(os.environ["OPENBLAS_NUM_THREADS"], "1")
        self.assertEqual(list(model.generate(BODY)), [("", 3, 1), ("🔥", 3, 2)])
        self.tokenizer.encode.assert_called_once_with(
            "<|im_start|>system\nbrief<|im_end|>\n<|im_start|>user\n café\n<|im_end|>\n"
            "<|im_start|>assistant\nyes<|im_end|>\n<|im_start|>user\nwhy?<|im_end|>\n"
            "<|im_start|>assistant\n<think>\n\n</think>\n\n")
        self.og.GeneratorParams.return_value.set_search_options.assert_called_once_with(
            max_length=5, do_sample=False)
        self.generator.append_tokens.assert_called_once_with([1, 2, 3])

    def test_sampling_and_early_stop(self):
        self.generator.is_done.side_effect = [False, True]
        self.assertEqual(list(self.load().generate(dict(BODY, temperature=0.7, seed=0))), [("", 3, 1)])
        self.og.GeneratorParams.return_value.set_search_options.assert_called_once_with(
            max_length=5, do_sample=True, temperature=0.7, random_seed=0)

    def test_invalid_requests_never_generate(self):
        model = self.load()
        for changes in (dict(max_tokens=3), dict(max_tokens=0), dict(max_tokens=True),
                        dict(temperature=float("nan")), dict(temperature=-1), dict(seed=-1),
                        dict(seed=2**31), dict(tools=[{}]), dict(messages=[]),
                        dict(messages=[dict(role="tool", content="")]),
                        dict(messages=[dict(role="user", content=[])])):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                list(model.generate(dict(BODY, **changes)))
        self.og.Generator.assert_not_called()

    def test_reject_unsafe_config_before_native_loading(self):
        with self.assertRaises(ValueError):
            self.load(context=33)
        for changes in (dict(filename="../model.onnx"), dict(pipeline=[]),
                        dict(session_options=dict(custom_ops_library="/tmp/ops.so")),
                        dict(session_options=dict(provider_options=[{"cuda": {}}]))):
            with self.subTest(changes=changes), patch.dict(self.decoder, changes), self.assertRaises(ValueError):
                self.load()
        self.og.Config.assert_not_called()

    def test_reject_extra_files_and_symlinks(self):
        extra = self.path / "extension.so"
        extra.touch()
        with self.assertRaises(ValueError):
            self.load()
        extra.unlink()
        weights = self.path / "model.onnx"
        weights.unlink()
        weights.symlink_to(self.config)
        with self.assertRaises(ValueError):
            self.load()
        self.og.Config.assert_not_called()

    def test_reject_non_cpu_device(self):
        self.og.Model.return_value.device_type = "CUDA"
        with self.assertRaises(RuntimeError):
            self.load()
        self.og.Tokenizer.assert_not_called()


if __name__ == "__main__":
    unittest.main()
