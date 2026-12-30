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
        self._prefix_caching = spec.get("prefixCaching", True) is not False
        self._cache = None
        self._tokens = []

    def _prepare_cache(self, prompt):
        if not self._prefix_caching:
            return 0, None
        try:
            from mlx_lm.models.cache import can_trim_prompt_cache, make_prompt_cache, trim_prompt_cache
        except ImportError:
            return 0, None
        # Leave at least one uncached token so stream_generate produces logits.
        shared = 0
        limit = min(len(self._tokens), max(0, len(prompt) - 1))
        while shared < limit and self._tokens[shared] == prompt[shared]:
            shared += 1
        if shared > 0 and self._cache is not None:
            drop = len(self._tokens) - shared
            if drop == 0:
                return shared, self._cache
            if can_trim_prompt_cache(self._cache) and trim_prompt_cache(self._cache, drop) == drop:
                self._tokens = self._tokens[:shared]
                return shared, self._cache
        self._cache = make_prompt_cache(self.model)
        self._tokens = []
        return 0, self._cache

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
        shared, cache = self._prepare_cache(prompt)
        kwargs = {"prompt_cache": cache} if cache is not None else {}
        seen = list(prompt)
        ok = False
        try:
            for part in stream_generate(self.model, self.tokenizer, prompt=prompt[shared:],
                                        max_tokens=limit, sampler=make_sampler(temp=temperature), **kwargs):
                token = getattr(part, "token", None)
                if type(token) is int:
                    seen.append(token)
                yield part.text, len(prompt), part.generation_tokens
            ok = True
        finally:
            if cache is not None:
                offset = getattr(cache[0], "offset", None) if cache else None
                if ok and type(offset) is int and 0 <= offset <= len(seen):
                    self._tokens = seen[:offset]
                else:
                    self._cache = None
                    self._tokens = []
