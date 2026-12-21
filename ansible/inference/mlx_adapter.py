"""Serialized, local Qwen3 text generation on Apple Silicon."""
import json
import math
import os
from pathlib import Path


class Model:
    def __init__(self, path: Path, spec: dict):
        path = path.resolve(strict=True)
        config = json.loads((path / "config.json").read_text())
        if (config.get("model_type") != "qwen3"
                or config.get("architectures") != ["Qwen3ForCausalLM"]
                or "model_file" in config or "auto_map" in config):
            raise ValueError("unsupported MLX model")
        self.context = spec["context"]
        if not 1 < self.context <= config["max_position_embeddings"]:
            raise ValueError("unsupported context size")

        # This adapter runs in its own process. Set offline mode before HF imports.
        os.environ["HF_HUB_OFFLINE"] = "1"
        import mlx.core as mx
        if not mx.metal.is_available() or mx.default_device() != mx.gpu:
            raise RuntimeError("MLX requires an active Metal GPU")
        import mlx_lm
        self.model, self.tokenizer = mlx_lm.load(
            path, trust_remote_code=False,
            tokenizer_config={"local_files_only": True, "trust_remote_code": False},
        )

    def generate(self, body: dict):
        import mlx.core as mx
        from mlx_lm import stream_generate
        from mlx_lm.sample_utils import make_sampler

        messages = body.get("messages")
        if (not isinstance(messages, list) or not messages or body.get("tools")
                or body.get("tool_choice") or any(
                    not isinstance(m, dict) or m.get("role") not in ("user", "assistant", "system")
                    or not isinstance(m.get("content"), str) or m.get("tool_calls")
                    for m in messages)):
            raise ValueError("expected text chat without tools")

        limit = body.get("max_tokens", body.get("max_completion_tokens"))
        temperature = body.get("temperature", 0)
        seed = body.get("seed")
        if (type(limit) is not int or limit < 1 or type(temperature) not in (int, float)
                or not 0 <= temperature < math.inf
                or (seed is not None and (type(seed) is not int or not 0 <= seed < 2**64))):
            raise ValueError("invalid generation parameters")

        prompt = self.tokenizer.apply_chat_template(
            messages, tokenize=True, add_generation_prompt=True, enable_thinking=False,
        )
        if len(prompt) + limit > self.context:
            raise ValueError("context length exceeded")
        if seed is not None:
            mx.random.seed(seed)
        for part in stream_generate(self.model, self.tokenizer, prompt=prompt,
                                    max_tokens=limit, sampler=make_sampler(temp=temperature)):
            yield part.text, part.prompt_tokens, part.generation_tokens
