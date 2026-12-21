"""Single-slot text engines. Bind only the supervisor's private Unix socket."""
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
from socketserver import UnixStreamServer
import sys
import time
import uuid

FIELDS = set("model messages stream stream_options max_tokens max_completion_tokens temperature seed user n tools".split())


def supports(body):
    return (isinstance(body, dict) and not body.keys() - FIELDS and not body.get("tools")
            and body.get("n", 1) == 1 and isinstance(body.get("stream_options", {}), dict)
            and isinstance(body.get("messages"), list) and all(
                isinstance(m, dict) and m.keys() == {"role", "content"}
                and m["role"] in ("system", "user", "assistant") and isinstance(m["content"], str)
                for m in body["messages"]))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200 if self.path == "/health" else 404)
        self.end_headers()

    def event(self, obj):
        self.wfile.write(b"data: " + json.dumps(obj).encode() + b"\n\n")

    def do_POST(self):
        started = False
        try:
            size = int(self.headers["Content-Length"])
            if self.path != "/v1/chat/completions" or not 0 < size <= 6 << 20:
                raise ValueError()
            body = json.loads(self.rfile.read(size))
            if not supports(body):
                raise ValueError()
            stream = body.get("stream", False)
            limit = body.get("max_tokens", body.get("max_completion_tokens"))
            meta = dict(id="chatcmpl-" + uuid.uuid4().hex, created=int(time.time()),
                        model=body["model"], object="chat.completion.chunk" if stream else "chat.completion")
            text = []
            start = time.monotonic()
            first = None
            for delta, prompt, tokens in self.server.model.generate(body):
                if first is None:
                    first = time.monotonic()
                    if stream:
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.end_headers()
                        started = True
                        self.event(dict(meta, choices=[dict(index=0, delta={"role": "assistant"}, finish_reason=None)]))
                if stream:
                    if delta:
                        self.event(dict(meta, choices=[dict(index=0, delta={"content": delta}, finish_reason=None)]))
                else:
                    text.append(delta)
            if first is None:
                raise RuntimeError()
            usage = dict(prompt_tokens=prompt, completion_tokens=tokens, total_tokens=prompt + tokens)
            timings = dict(prompt_n=prompt, predicted_n=tokens,
                           prompt_per_second=prompt / max(first - start, .000001),
                           predicted_per_second=max(0, tokens - 1) / max(time.monotonic() - first, .000001))
            reason = "length" if tokens >= limit else "stop"
            if stream:
                self.event(dict(meta, choices=[dict(index=0, delta={}, finish_reason=reason)], timings=timings))
                if body.get("stream_options", {}).get("include_usage"):
                    self.event(dict(meta, choices=[], usage=usage))
                self.wfile.write(b"data: [DONE]\n\n")
            else:
                message = dict(role="assistant", content="".join(text))
                result = dict(meta, choices=[dict(index=0, message=message, finish_reason=reason)],
                              usage=usage, timings=timings)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                started = True
                self.wfile.write(json.dumps(result).encode())
        except Exception as error:
            if not started:
                self.send_response(400 if isinstance(error, (TypeError, ValueError)) else 500)
                self.end_headers()


if __name__ == "__main__":
    os.umask(0o077)
    socket, path, data = sys.argv[1:]
    spec = json.loads(data)
    for var in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
        os.environ[var] = str(spec["threads"])
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    if spec["engine"] == "mlx" and spec["device"] == "MTL0":
        from mlx_adapter import Model
    elif spec["engine"] == "onnx" and spec["device"] == "cpu":
        from onnx_adapter import Model
    else:
        raise ValueError("incompatible native device")
    model = Model(Path(path), spec)
    with UnixStreamServer(socket, Handler) as server:
        server.model = model
        print("native-ready", spec["engine"], spec["device"], flush=True)
        server.serve_forever()
