"""Check the credentials a client job received before it leases work."""
import http.client
import json
import os
import re
import sys


def check(env, connect=http.client.HTTPSConnection):
    host = env.get("INFERENCE_HOST", "")
    model = env.get("INFERENCE_MODEL", "").strip()
    token = env.get("INFERENCE_TOKEN", "").strip()
    if not token:
        return "Missing INFERENCE_TOKEN"
    if not model or not re.fullmatch(r"[a-zA-Z0-9.-]+", host):
        return "Expected INFERENCE_HOST (hostname only) and INFERENCE_MODEL"

    body = json.dumps(dict(model=model, stream=False, max_tokens=512, messages=[
        dict(role="user", content="Reply with only the sum of 13 and 29.")
    ]))
    try:
        conn = connect(host, timeout=60)
        try:
            # Never follow redirects or include server text in diagnostics.
            conn.request("POST", "/v1/chat/completions", body, {
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
                "User-Agent": "homelab-inference-check",
            })
            reply = conn.getresponse()
            if reply.status != 200:
                return f"Inference HTTP {reply.status}"
            data = json.loads(reply.read(1024 * 1024))
            answer = data["choices"][0]["message"]["content"]
            if isinstance(answer, str) and answer.strip() == "42":
                return None
            return "Unexpected inference answer"
        finally:
            conn.close()
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError, IndexError):
        return "Inference connection or response failed"


if __name__ == "__main__":
    error = check(os.environ)
    if error:
        sys.exit(error)
    print("Authenticated chat completion succeeded")
