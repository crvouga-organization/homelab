"""Choose a compatible runtime using local, reproducible probes, never client prompts."""
import json
import math
import os
import platform
import tempfile
import time

import variants


def fingerprint(spec, pin, paths, hardware):
    root = variants.ROOT
    policy = [(name, variants.artifacts._digest(root / name)) for name in
              ("policy.json", "engine.py", "selection.py", "native.py", "mlx_adapter.py",
               "onnx_adapter.py", "mlx.lock", "onnx.lock")]
    host = [platform.machine(), platform.release(), hardware.get("cpu"), hardware.get("gpu"),
            hardware.get("ramMiB"), hardware.get("vramMiB")]
    return variants.digest([policy, spec, pin, sorted(paths), host])


def cached(path, key, paths):
    try:
        result = json.loads(path.read_text())
        scores = result["scores"]
        if (result["key"] == key and 0 <= time.time() - result["at"] < 7 * 86400
                and isinstance(scores, dict) and scores.keys() == paths.keys()
                and all(type(v) in (int, float) and math.isfinite(v) and v > 0 for v in scores.values())):
            return scores
    except (OSError, KeyError, ValueError, TypeError, OverflowError):
        pass
    return {}


def probe(engine, alias):
    # Include prefill, exclude process startup and a warmup request. Changing
    # the prefix avoids timing a repeated cached prompt on only one engine.
    total = tokens = 0
    for i, topic in enumerate(("Trees", "Birds", "Oceans")):
        body = dict(model=alias, temperature=0, max_tokens=8 if not i else 24,
                    messages=[dict(role="user", content=topic + ": write a detailed essay in English.")])
        start = time.monotonic()
        response = json.loads(b"".join(engine.chat(body)))
        elapsed = time.monotonic() - start
        count = response["usage"]["completion_tokens"]
        if not 1 <= count <= body["max_tokens"] or not response["choices"]:
            raise RuntimeError("invalid probe")
        if i:
            total += elapsed
            tokens += count
    return round(tokens / max(total, .000001), 3)


def rank(spec, pin, paths, hardware, launch):
    if len(paths) == 1:
        return list(paths), {}
    key = fingerprint(spec, pin, paths, hardware)
    path = variants.ROOT / ("selection-" + variants.digest(spec["model"]) + ".json")
    scores = cached(path, key, paths)
    if not scores:
        for name in paths:
            try:
                engine = launch(name)
                try:
                    scores[name] = probe(engine, spec["model"])
                finally:
                    engine.close()
            except (RuntimeError, ValueError, KeyError, OSError, TypeError):
                continue
        if scores.keys() == paths.keys():
            try:
                with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as out:
                    json.dump(dict(key=key, scores=scores, at=time.time()), out)
                os.replace(out.name, path)
            except OSError:
                pass  # Disposable calibration cache.
    return sorted(scores, key=scores.get, reverse=True), scores
