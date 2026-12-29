"""Runtime model control over a private socket. No downloads, no engines."""
import io
import json
from pathlib import Path
import socket
import struct
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[2] / "inference"))
import artifacts
import control
import gateway
import node as nodes
sys.path.pop(0)

COMMIT = "a" * 40
SOURCE = "example/models/quant/Coder-Q4.gguf"
PIN = dict(url=f"https://huggingface.co/example/models/resolve/{COMMIT}/quant/Coder-Q4.gguf",
           sha256="b" * 64, bytes=2048 << 20)


def settings():
    return dict(ssh=None, backend="vulkan", reserveMiB=512, budgetMiB=8192, models=[
        dict(model="small", engine="auto", state="serve", device="Vulkan0", slots=1, threads=2,
             memoryMiB=1536, context=2048, idleSeconds=30, tools=True)])


def gguf(**fields):
    def text(value):
        return struct.pack("<Q", len(value)) + value.encode()

    out = b"GGUF" + struct.pack("<IQQ", 3, 0, len(fields) + 1)
    for key, value in fields.items():
        out += text(key.replace("__", "."))
        if isinstance(value, str):
            out += struct.pack("<I", 8) + text(value)
        elif isinstance(value, list):
            kind, form = (7, "?") if isinstance(value[0], bool) else (4, "I")
            out += struct.pack("<IIQ", 9, kind, len(value)) + struct.pack(f"<{len(value)}{form}", *value)
        else:
            out += struct.pack("<II", 4, value)
    return out + text("tokenizer.ggml.tokens") + b"never read"


def repository(files):
    return dict(sha=COMMIT, siblings=[
        dict(rfilename=name, size=PIN["bytes"], lfs=dict(sha256=digest * 64)) for name, digest in files.items()])


class Opener:
    def __init__(self, data):
        self.data = data

    def open(self, url, timeout):
        self.url = url
        return io.BytesIO(self.data if isinstance(self.data, bytes) else json.dumps(self.data).encode())


class LiveNode:
    """The real node logic behind a session that runs in this process."""
    def __init__(self, config, catalog):
        self.node = nodes.Node(json.loads(json.dumps(config)), json.loads(json.dumps(catalog)))

    def rpc(self, action, model="", body=None, **_):
        try:
            yield from self.node.run(action, model, body)
        except nodes.Busy:
            raise gateway.Failure(503) from None


class Resolving(unittest.TestCase):
    def test_a_file_is_pinned_to_its_current_commit_and_digest(self):
        opener = Opener(repository({"quant/Coder-Q4.gguf": "b"}))
        self.assertEqual(control.resolve(SOURCE, opener), PIN)
        self.assertEqual(opener.url, "https://huggingface.co/api/models/example/models?blobs=true")
        with self.assertRaises(control.Refused) as caught:
            control.resolve("example/models/other.gguf", opener)
        self.assertEqual(caught.exception.code, "SOURCE_NOT_FOUND")

    def test_any_shard_stands_for_the_whole_split_model(self):
        names = [f"Big-{n:05}-of-00003.gguf" for n in (1, 2, 3)]
        opener = Opener(repository(dict(zip(names, "bcd"))))
        pin = control.resolve("example/models/" + names[1], opener)
        self.assertEqual([f["sha256"][0] for f in artifacts.pieces(pin)], ["b", "c", "d"])
        spec = control.placement({}, pin, settings(), dict(devices=["Vulkan0"]), 1 << 30)
        self.assertEqual(spec["model"], "big")
        with self.assertRaises(control.Refused):
            control.resolve("example/models/" + names[1], Opener(repository({names[1]: "b"})))

    def test_only_a_file_of_a_public_repository_is_looked_up(self):
        for source in (None, "", "example/models", "https://example.org/a/b.gguf", "a/../b.gguf",
                       "example/models/file.bin", "example/models/x.gguf?download=true"):
            with self.subTest(source), self.assertRaises(control.Refused) as caught:
                control.resolve(source, None)
            self.assertEqual(caught.exception.code, "INVALID_SOURCE")

    def test_the_cache_of_a_token_is_read_from_the_head_of_the_file(self):
        shape = dict(general__architecture="x", x__block_count=3, x__embedding_length=64, x__attention__head_count=4)
        for fields, size in ((shape, 2 * 32 * 4 * 3),
                             (dict(shape, x__attention__head_count_kv=2), 2 * 32 * 2 * 3),
                             (dict(shape, x__attention__head_count_kv=[2, 0, 1]), 2 * 32 * 3),
                             (dict(shape, x__attention__recurrent_layers=[True, False]), 2 * 32 * 4),
                             (dict(shape, x__attention__key_length=8, x__attention__value_length=4), 2 * 12 * 4 * 3)):
            opener = Opener(gguf(**fields))
            self.assertEqual(control.measure(PIN, opener), (PIN["bytes"], size, False))
        self.assertEqual(opener.url.get_header("Range"), "bytes=0-1048575")
        for data in (b"", b"GGUF", b"<html>", gguf(general__architecture="x"), gguf(**shape)[:60]):
            self.assertEqual(control.measure(PIN, Opener(data)), (PIN["bytes"], None, False))
        nested = b"GGUF" + struct.pack("<IQQQ", 3, 0, 1, 1) + b"x" + struct.pack("<I", 9)
        nested += struct.pack("<IQ", 9, 1) * 5000
        ratio = gguf(**shape).replace(struct.pack("<II", 4, 3), struct.pack("<If", 6, 3.5))
        for data in (nested, ratio):
            self.assertEqual(control.measure(PIN, Opener(data)), (PIN["bytes"], None, False))
        layers = gguf(general__architecture="x", x__nextn_predict_layers=1)
        self.assertTrue(control.measure(PIN, Opener(layers))[2])
        self.assertEqual(control.placement({}, PIN, settings(), dict(devices=["Vulkan0"]), 0, 1, True)["draft"], "mtp")
        self.assertNotIn("draft", control.placement(dict(draft=False), PIN, settings(), dict(devices=["Vulkan0"]),
                                                    0, 1, True))

    def test_a_table_read_from_disk_takes_no_memory(self):
        name = artifacts.LAZY.encode()
        table = b"GGUF" + struct.pack("<IQQQ", 3, 1, 0, len(name)) + name
        self.assertEqual(control.measure(PIN, Opener(table)), (0, None, False))

    def test_a_placement_defaults_to_the_device_and_the_size_of_the_file(self):
        config = settings()
        hardware = dict(devices=["Vulkan0"], cpu=12)
        spec = control.placement({}, PIN, config, hardware, PIN["bytes"], 32768)
        self.assertEqual((spec["model"], spec["device"], spec["memoryMiB"], spec["batch"]),
                         ("coder-q4", "Vulkan0", 2048 + 1024 + control.OVERHEAD + control.MARGIN, 1024))
        # The cache size is an upper bound: it never exceeds the budget.
        self.assertEqual(control.placement({}, PIN, config, hardware, PIN["bytes"], 1 << 20)["memoryMiB"], 8192)
        with self.assertRaises(control.Refused) as caught:
            control.placement({}, PIN, config, hardware, 8000 << 20)
        self.assertEqual(caught.exception.code, "MODEL_TOO_LARGE")
        spec = control.placement(dict(device="cpu", context=4096, name="c"), PIN, config, hardware, 0)
        self.assertEqual((spec["model"], spec["threads"], spec["context"]), ("c", 6, 4096))
        self.assertNotIn("batch", spec)
        self.assertEqual(spec["engine"], "llama.cpp")
        large = dict(PIN, bytes=5 << 30)
        spec = control.placement(dict(device="cpu", context=4096, name="big"), large, config, hardware, 0)
        self.assertEqual(spec["engine"], "ik_llama.cpp" if control.ikllama.supported() else "llama.cpp")
        for request, code in ((dict(memoryMiB=8193), "MODEL_TOO_LARGE"), (dict(context="9"), "INVALID_PLACEMENT"),
                              (dict(device="CUDA0"), "INVALID_PLACEMENT"),
                              (dict(engine="ik_llama.cpp"), "INVALID_PLACEMENT"),
                              (dict(engine="mlx"), "INVALID_PLACEMENT"), (dict(threads=True), "INVALID_PLACEMENT")):
            with self.subTest(request), self.assertRaises(control.Refused) as caught:
                control.placement(request, PIN, config, hardware, 0)
            self.assertEqual(caught.exception.code, code)
        with self.assertRaises(control.Refused) as caught:
            control.placement({}, PIN, config, {}, 0)
        self.assertEqual(caught.exception.code, "NO_DEVICE")


class Controlling(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir="/tmp")))
        self.path = self.root / "runtime.json"
        self.enterContext(patch.object(artifacts, "ROOT", self.root))
        self.engine = self.enterContext(patch.object(nodes, "Engine")).return_value
        self.engine.stats.return_value = {}
        hardware = dict(devices=["Vulkan0"], deviceFreeMiB={"Vulkan0": 9000}, availableMiB=20000, cpu=8)
        self.enterContext(patch.object(nodes, "hardware", return_value=hardware))
        self.enterContext(patch.object(nodes, "memory", return_value=(32000, 20000)))
        self.enterContext(patch.object(nodes, "admission_memory", return_value=20000))
        self.enterContext(patch.object(nodes, "longevity_status", return_value={}))
        self.enterContext(patch.object(control, "resolve", return_value=dict(PIN)))
        self.enterContext(patch.object(control, "measure", return_value=(PIN["bytes"], None, False)))
        disk = self.enterContext(patch.object(control.shutil, "disk_usage"))
        disk.return_value.free = 1 << 40
        self.disk = disk
        self.start()

    def start(self):
        config, catalog = settings(), {"small": {"sha256": "small"}}
        runtime = control.restore(config, catalog, self.path)
        self.router = gateway.Router(dict(nodes={"first": config}, catalog=catalog))
        session = self.router.sessions["first"]
        self.live = LiveNode(config, catalog)
        session.rpc = self.live.rpc
        session.refresh()
        self.control = control.Control(self.router, "first", runtime, self.path)

    def ask(self, action, **request):
        return self.control.answer(dict(action=action, **request))

    def download(self):
        with patch.object(artifacts, "fetch", side_effect=lambda pin, progress: self.root / "file"):
            self.live.node.reconcile()
        self.router.sessions["first"].refresh()

    def entry(self, name, reply=None):
        return next((m for m in (reply or self.ask("list"))["models"] if m["model"] == name), None)

    def test_a_model_is_added_loaded_unloaded_and_removed_while_running(self):
        added = self.ask("add", source=SOURCE, name="coder")
        self.assertTrue(added["ok"], added)
        self.assertFalse(self.entry("coder", added)["declared"])
        self.assertEqual(self.entry("coder", added)["artifact"], PIN)
        self.assertTrue(self.live.node.changed.is_set())
        self.assertEqual(self.ask("load", model="coder")["code"], "MODEL_DOWNLOADING")
        self.download()
        self.assertIn("coder", self.router.models())
        self.assertTrue(self.entry("coder", self.ask("load", model="coder"))["loaded"])
        self.assertFalse(self.entry("coder", self.ask("unload", model="coder"))["loaded"])
        self.engine.close.assert_called_once()
        self.assertIsNone(self.entry("coder", self.ask("remove", model="coder")))
        self.assertNotIn(("first", "coder"), self.router.routes)
        self.assertEqual(json.loads(self.path.read_text())["models"], [])

    def test_an_added_model_outlives_a_restart_until_fleet_json_declares_it(self):
        self.ask("add", source=SOURCE, name="coder")
        self.start()
        self.assertFalse(self.entry("coder")["declared"])
        config, catalog = settings(), {"small": {"sha256": "small"}, "coder": {"sha256": "c" * 64}}
        with patch.object(artifacts, "remove") as remove:
            self.assertEqual(control.restore(config, catalog, self.path), set())
        remove.assert_called_once_with(PIN, {"small", "c" * 64})
        self.assertEqual(len(config["models"]), 1)

    def test_an_engine_that_is_being_built_is_named_as_the_reason(self):
        self.ask("add", source=SOURCE, name="coder")
        self.live.node.building = True
        self.assertEqual(self.ask("load", model="coder")["code"], "ENGINE_BUILDING")

    def test_an_unreadable_record_never_stops_the_origin(self):
        for text in ("", "[]", '{"models": [{}]}', '{"models": [{"placement": {}, "artifact": {}}]}'):
            with self.subTest(text):
                self.path.write_text(text)
                self.assertEqual(control.restore(settings(), {}, self.path), set())

    def test_a_refusal_changes_nothing_and_names_its_reason(self):
        self.download()
        for action, request, code in (
                ("add", dict(source=SOURCE, name="small"), "MODEL_EXISTS"),
                ("add", dict(source=SOURCE, name="../x"), "INVALID_PLACEMENT"),
                ("add", dict(source=SOURCE, memoryMiB=9000), "MODEL_TOO_LARGE"),
                ("remove", dict(model="small"), "MODEL_DECLARED"),
                ("load", dict(model="other"), "MODEL_UNKNOWN"), ("load", {}, "MODEL_UNKNOWN"),
                ("restart", {}, "INVALID_REQUEST")):
            with self.subTest(code):
                self.assertEqual(self.ask(action, **request), dict(ok=False, code=code))
        self.disk.return_value.free = PIN["bytes"]
        self.assertEqual(self.ask("add", source=SOURCE)["code"], "DISK_FULL")
        self.assertFalse(self.path.exists())
        self.assertEqual(list(self.router.catalog), ["small"])

    def test_an_active_model_is_neither_unloaded_nor_removed(self):
        self.ask("add", source=SOURCE, name="coder")
        self.download()
        self.live.node.active["coder"] = 1
        for action in ("unload", "remove"):
            self.assertEqual(self.ask(action, model="coder")["code"], "MODEL_BUSY")
        self.assertIsNotNone(self.entry("coder"))

    def test_removing_a_model_ends_its_download_and_keeps_a_shared_file(self):
        self.ask("add", source=SOURCE, name="coder")
        live = self.live.node
        report = live.progress("coder", live.catalog["coder"])
        report(7)
        self.router.sessions["first"].refresh()
        self.assertEqual(self.entry("coder")["downloadedBytes"], 7)
        self.ask("add", source=SOURCE, name="twin")
        path = self.root / "models" / PIN["sha256"]
        path.parent.mkdir()
        path.touch()
        self.ask("remove", model="coder")
        self.assertTrue(path.exists())
        self.ask("remove", model="twin")
        self.assertFalse(path.exists())
        with self.assertRaises(nodes.Removed):
            report(8)

    def test_a_removal_does_not_wait_for_the_download_of_another_model(self):
        self.ask("add", source=SOURCE, name="coder")
        path = self.root / "models" / PIN["sha256"]
        with artifacts._locked(path.parent):  # As a download does.
            path.touch()
            removal = threading.Thread(target=self.ask, args=("remove",), kwargs=dict(model="coder"), daemon=True)
            removal.start()
            removal.join(5)
            self.assertFalse(removal.is_alive())
        self.assertFalse(path.exists())

    def test_a_file_that_arrives_after_the_removal_is_deleted(self):
        self.ask("add", source=SOURCE, name="coder")
        path = self.root / "models" / PIN["sha256"]

        def fetch(pin, progress):
            if pin["sha256"] == PIN["sha256"]:
                self.assertTrue(self.ask("remove", model="coder")["ok"])
                path.parent.mkdir(exist_ok=True)
                path.touch()
            return path

        with patch.object(artifacts, "fetch", side_effect=fetch):
            self.live.node.reconcile()
        self.assertFalse(path.exists())
        self.assertEqual((list(self.live.node.paths), self.live.node.failures), (["small"], set()))

    def test_a_model_a_request_was_given_is_not_removed_under_it(self):
        self.ask("add", source=SOURCE, name="coder")
        self.download()
        with self.router.reserve("coder", None, {}):
            self.assertEqual(self.ask("remove", model="coder")["code"], "MODEL_BUSY")
            self.assertIn(("first", "coder"), self.router.routes)
        self.assertTrue(self.ask("remove", model="coder")["ok"])
        self.assertFalse(self.router.ready(("first", "coder")))

    def test_a_failed_change_can_be_asked_for_again(self):
        session = self.router.sessions["first"]
        works = session.rpc

        def lost(action, *args, **options):
            if action == "add":
                raise gateway.Failure(503)
            return works(action, *args, **options)

        with patch.object(session, "rpc", side_effect=lost):
            self.assertEqual(self.ask("add", source=SOURCE, name="coder")["code"], "ORIGIN_UNAVAILABLE")
        with patch.object(control.os, "fsync", side_effect=OSError):
            self.assertEqual(self.ask("add", source=SOURCE, name="coder")["code"], "DISK_FULL")
        self.assertEqual((list(self.router.catalog), json.loads(self.path.read_text())["models"]), (["small"], []))
        self.assertTrue(self.ask("add", source=SOURCE, name="coder")["ok"])
        for action, code in (("unload", "ORIGIN_UNAVAILABLE"), ("remove", "ORIGIN_UNAVAILABLE")):
            with patch.object(session, "rpc", side_effect=gateway.Failure(502)):
                self.assertEqual(self.ask(action, model="coder")["code"], code)
        self.assertIn(("first", "coder"), self.router.routes)

    def test_only_the_account_reaches_the_socket(self):
        path = self.root / "control.sock"
        server = control.serve(self.control, path)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        with patch.object(control, "SOCKET", path), patch.object(control.sys, "stdin") as stdin:
            stdin.buffer = io.BytesIO(b'{\n"action": "list"}')
            with patch("builtins.print") as output:
                control.main()
        reply = json.loads(output.call_args.args[0])
        self.assertEqual((reply["ok"], reply["node"]), (True, "first"))
        with socket.socket(socket.AF_UNIX) as client:
            client.connect(str(path))
            client.sendall(b"not json\n")
            self.assertEqual(json.loads(client.makefile().readline())["code"], "INVALID_REQUEST")

    def test_a_stopped_origin_is_reported(self):
        with patch.object(control, "SOCKET", self.root / "none"), patch.object(control.sys, "stdin") as stdin:
            stdin.buffer = io.BytesIO(b"{}")
            with patch("builtins.print") as output:
                control.main()
        self.assertEqual(json.loads(output.call_args.args[0])["code"], "ORIGIN_UNAVAILABLE")


if __name__ == "__main__":
    unittest.main()
