"""Serialized, offline Qwen3 text generation with ONNX Runtime GenAI on CPU."""
import json
import math
import os
from pathlib import Path


FILES = {"genai_config.json", "model.onnx", "tokenizer.json", "tokenizer_config.json"}


def _unique(pairs):
    # The native loader parses the same file. Reject ambiguous duplicate keys.
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate GenAI configuration key")
    return result


def _validate(path, context):
    # Only a single flat decoder. GenAI also supports pipelines, shared
    # libraries, output files and provider options. Never pass those through.
    if (path.is_symlink() or {p.name for p in path.iterdir()} != FILES
            or any(p.is_symlink() or not p.is_file() for p in path.iterdir())):
        raise ValueError("expected a flat ONNX model directory")
    config = json.loads((path / "genai_config.json").read_text(), object_pairs_hook=_unique)
    model = config["model"]
    decoder = model["decoder"]
    search = config["search"]
    if (config.keys() != {"model", "search"} or model["type"] != "qwen3"
            or model.keys() != {"type", "bos_token_id", "eos_token_id", "pad_token_id",
                                "vocab_size", "context_length", "decoder"}
            or decoder.keys() != {"filename", "session_options", "inputs", "outputs", "head_size",
                                  "hidden_size", "num_attention_heads", "num_hidden_layers",
                                  "num_key_value_heads"}
            or decoder["filename"] != "model.onnx"
            or decoder["session_options"] != {"log_id": "onnxruntime-genai", "provider_options": []}
            or decoder["inputs"] != dict(input_ids="input_ids", attention_mask="attention_mask",
                                         past_key_names="past_key_values.%d.key",
                                         past_value_names="past_key_values.%d.value")
            or decoder["outputs"] != dict(logits="logits", present_key_names="present.%d.key",
                                          present_value_names="present.%d.value")
            or any(type(v) not in (int, float, bool) for v in search.values())
            or search["num_beams"] != 1 or search["num_return_sequences"] != 1):
        raise ValueError("unsupported ONNX decoder")
    if not 1 < context <= model["context_length"]:
        raise ValueError("unsupported context size")


def _prompt(messages):
    if not isinstance(messages, list) or not messages:
        raise ValueError("expected text chat")
    turns = []
    for message in messages:
        if (not isinstance(message, dict) or message.get("role") not in ("user", "assistant", "system")
                or not isinstance(message.get("content"), str) or message.get("tool_calls")):
            raise ValueError("expected text chat without tools")
        turns.append(f"<|im_start|>{message['role']}\n{message['content']}<|im_end|>\n")
    # Qwen3 with thinking disabled. Do not execute a downloaded template.
    return "".join(turns) + "<|im_start|>assistant\n<think>\n\n</think>\n\n"


class Model:
    def __init__(self, path: Path, spec: dict):
        self.context = spec["context"]
        threads = spec["threads"]
        if type(threads) is not int or threads < 1:
            raise ValueError("invalid thread count")
        _validate(path, self.context)
        # The adapter has its own process. Limit NumPy before importing GenAI.
        os.environ["OPENBLAS_NUM_THREADS"] = "1"
        import onnxruntime_genai as og

        config = og.Config(str(path.resolve(strict=True)))
        config.clear_providers()
        options = dict(intra_op_num_threads=threads, inter_op_num_threads=1)
        config.overlay(json.dumps(dict(model=dict(decoder=dict(session_options=options)))))
        self.model = og.Model(config)
        if self.model.device_type != "CPU":
            raise RuntimeError("expected ONNX CPU execution")
        self.tokenizer = og.Tokenizer(self.model)

    def generate(self, body: dict):
        import onnxruntime_genai as og

        if body.get("tools") or body.get("tool_choice"):
            raise ValueError("tools are unsupported")
        prompt = self.tokenizer.encode(_prompt(body.get("messages")))
        count = len(prompt)
        limit = body.get("max_tokens", body.get("max_completion_tokens"))
        temperature = body.get("temperature", 0)
        seed = body.get("seed")
        if (type(limit) is not int or limit < 1 or type(temperature) not in (int, float)
                or not 0 <= temperature < math.inf
                or (seed is not None and (type(seed) is not int or not 0 <= seed < 2**31))):
            raise ValueError("invalid generation parameters")
        if count + limit > self.context:
            raise ValueError("context length exceeded")

        options = dict(max_length=count + limit, do_sample=temperature > 0)
        if temperature:
            options["temperature"] = float(temperature)
        if seed is not None:
            options["random_seed"] = seed
        params = og.GeneratorParams(self.model)
        params.set_search_options(**options)
        generator = og.Generator(self.model, params)
        stream = self.tokenizer.create_stream()
        generator.append_tokens(prompt)
        for generated in range(1, limit + 1):
            if generator.is_done():
                break
            generator.generate_next_token()
            token = generator.get_next_tokens()[0]
            yield stream.decode(token), count, generated
