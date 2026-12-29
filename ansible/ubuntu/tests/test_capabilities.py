"""Exercise the isolated stdin probe with fake PCI devices, engines and telemetry."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

PROBE = Path(__file__).resolve().parents[2] / "net/capabilities.py"


class Capabilities(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.root = self.home / ".local/share/homelab"
        self.edge = self.root / "inference-edge"
        self.edge.mkdir(parents=True)
        self.metrics = self.edge / "metrics.json"
        self.bin = self.home / "bin"
        self.bin.mkdir()
        (self.home / "meminfo").write_text("MemTotal: 16777216 kB\nMemAvailable: 9437184 kB\n")
        (self.home / "pci.ids").write_text("10de  NVIDIA\n\t128b  GK208B [GeForce GT 710]\n")

    def sample(self, changes=""):
        source = PROBE.read_text()
        for path, name in (("/proc/meminfo", "meminfo"), ("/sys/bus/pci/devices", "pci"),
                           ("/usr/share/misc/pci.ids", "pci.ids")):
            source = source.replace(f'Path("{path}")', f'Path.home() / "{name}"')
        fixtures = """
from types import SimpleNamespace
os.uname = lambda: SimpleNamespace(machine="x86_64")
os.cpu_count = lambda: 8
os.getloadavg = lambda: (1.25, 1, 1)
shutil.disk_usage = lambda path: SimpleNamespace(free=100000 * MIB)
time.time = lambda: 1000.5
find_spec = lambda name: None
"""
        result = subprocess.run(
            [sys.executable, "-I", "-"], text=True, capture_output=True, check=True, timeout=10,
            env={"HOME": str(self.home), "PATH": str(self.bin), "PRIVATE_VALUE": "secret"},
            input=source.replace('if __name__ == "__main__":', fixtures + changes + '\nif __name__ == "__main__":'),
        )
        self.assertEqual(result.stderr, "")
        self.assertNotIn("secret", result.stdout)
        return json.loads(result.stdout)

    def card(self, slot, vendor, product, driver, category="030000"):
        path = self.home / "pci" / slot
        path.mkdir(parents=True)
        for name, value in (("class", category), ("vendor", vendor), ("device", product)):
            (path / name).write_text("0x" + value + "\n")
        if driver:
            (path / "driver").symlink_to(self.home / driver)

    def executable(self, path, body="exit 1"):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("#!/bin/sh\n" + body + "\n")
        path.chmod(0o700)

    def snapshot(self, **node):
        self.metrics.write_text(json.dumps(dict(sampledAt=999, nodes={"secret": node})))

    def test_cpu_only_with_private_runtime_and_no_inference_deployment(self):
        self.executable(self.root / "vllm/bin/vllm")
        self.executable(self.bin / "trtllm-serve")
        self.assertEqual(self.sample(), {
            "sampledAt": 1000,
            "capabilities": dict(architecture="x86_64", cores=8, ramMiB=16384, accelerators=[],
                                 runtimes=["tensorrt-llm", "vllm"]),
            "availability": dict(availableMiB=9216, load1=1.25, freeDiskMiB=100000, devices=[]),
        })

    def test_dock_without_backend_and_nouveau_are_inventory_only(self):
        self.card("0000:42:00.0", "10de", "128b", "nouveau")
        self.card("0000:42:00.1", "10de", "0001", "snd_hda_intel", "040300")
        self.card("0000:43:00.0", "1002", "1234", None, "030200")
        self.executable(self.bin / "nvidia-smi",
                        "echo '0, 00000000:42:00.0, NVIDIA GT 710, 3.5, 1024, 700, 30, 0'")
        self.snapshot(sampledAt=999, health="healthy", hardware={"devices": ["CUDA0"]}, models={})
        result = self.sample()
        self.assertEqual(result["capabilities"]["accelerators"], [
            dict(name="NVIDIA GK208B [GeForce GT 710]", driver="nouveau", backend=None,
                 device=None, vramMiB=None, nvfp4=False),
            dict(name="AMD 1002:1234", driver="unbound", backend=None, device=None, vramMiB=None, nvfp4=False),
        ])
        self.assertEqual(result["availability"]["devices"], [])

    def test_nvidia_by_bus_and_compute_capability_including_unknown_uma_memory(self):
        self.card("0000:ab:00.0", "10de", "1234", "nvidia")
        self.executable(self.bin / "nvidia-smi", """
[ -z "$PRIVATE_VALUE" ] || exit 1
echo "secret" >&2
echo "secret"
echo "0, 00000000:AB:00.0, NVIDIA GeForce RTX 5090, 12.0, 32607, 28672, 70, 0"
echo "1, 0000:da:00.0, NVIDIA A100, 8.0, 80000, 12000, N/A, 85"
echo "2, 0000:db:00.0, NVIDIA GB10, 12.1, [N/A], [N/A], N/A, [N/A]"
""")
        result = self.sample()
        cards = result["capabilities"]["accelerators"]
        self.assertEqual(cards[0], dict(name="NVIDIA GeForce RTX 5090", driver="nvidia", backend="cuda",
                                        device="CUDA0", vramMiB=32607, computeCapability="12.0", nvfp4=True))
        self.assertEqual([c["nvfp4"] for c in cards], [True, False, True])
        self.assertIsNone(cards[2]["vramMiB"])
        self.assertEqual(result["availability"]["devices"], [
            dict(device="CUDA0", freeMiB=28672, temperatureC=70, utilization=0),
            dict(device="CUDA1", freeMiB=12000, temperatureC=None, utilization=85),
            dict(device="CUDA2", freeMiB=None, temperatureC=None, utilization=None),
        ])

    def test_edge_health_and_vllm_counters_use_the_node_sample_and_drop_untrusted_fields(self):
        self.card("0000:01:00.0", "8086", "abcd", "i915")
        self.card("0000:02:00.0", "1002", "abcd", "amdgpu")
        hw = dict(devices=["Vulkan0", "Vulkan1", "secret"], gpu=["AMD secret", "llvmpipe", "secret"],
                  deviceFreeMiB={"Vulkan0": 512, "secret": 1}, vramMiB=1024, gpuUtilization=11,
                  availableMiB=8000, adapters=[dict(driver="secret")])
        model = dict(health="recovering", device="CUDA0", state="serve", engine="vllm", loaded=True,
                     candidates=["vllm", "secret"], benchmark={"secret": 12}, slots=4, effectiveSlots=2,
                     active=1, recoveries=3, errors=False, requests=float("inf"), latencyMs=-5,
                     stats=dict(memoryMiB=400, vllm=dict(sampledAt=980, requestsWaiting=1, ttftMeanMs=14.5,
                                                        labels="secret", ttftSamples="secret")))
        self.snapshot(sampledAt=986.75, health="busy", hardware=hw, building=False,
                      models={"small": model, "secret/path": {}, "cold": dict(loaded=False, engine="sglang",
                              health="secret", state="secret", device="secret")})
        result = self.sample()
        self.assertEqual(result["capabilities"]["runtimes"], ["vllm"])
        cards = result["capabilities"]["accelerators"]
        self.assertIsNone(cards[0]["device"])
        self.assertEqual(cards[1]["device"], "Vulkan0")
        self.assertEqual(result["availability"]["devices"], [
            dict(device="Vulkan0", freeMiB=512, temperatureC=None, utilization=11),
        ])
        metrics = result["availability"]["inference"]
        self.assertEqual(metrics["sampledAt"], 986.75)
        self.assertEqual(metrics["health"], "busy")
        self.assertEqual(metrics["hardware"]["deviceFreeMiB"], {"Vulkan0": 512})
        self.assertEqual(metrics["models"]["small"], dict(
            health="recovering", device="CUDA0", state="serve", engine="vllm", loaded=True,
            candidates=["vllm"], benchmark={}, slots=4, effectiveSlots=2, active=1, recoveries=3,
            stats=dict(memoryMiB=400, vllm=dict(sampledAt=980, requestsWaiting=1, ttftMeanMs=14.5)),
        ))

    def test_stale_node_falls_back_to_isolated_installed_hardware(self):
        self.snapshot(sampledAt=955, models={"secret": {}}, hardware={"devices": ["CUDA0"]})
        installed = self.root / "inference"
        self.executable(installed / "bin/llama-server")
        (installed / "engine.py").write_text("""
import os, sys
def hardware():
    assert sys.flags.isolated and sys.dont_write_bytecode and "PRIVATE_VALUE" not in os.environ
    return dict(devices=["Vulkan0"], gpu=["secret"], vramMiB=4096, deviceFreeMiB={"Vulkan0": 0})
""")
        result = self.sample()
        self.assertNotIn("inference", result["availability"])
        self.assertEqual(result["capabilities"]["runtimes"], ["llama.cpp"])
        self.assertEqual(result["capabilities"]["accelerators"][0]["vramMiB"], 4096)
        self.assertEqual(result["availability"]["devices"][0]["freeMiB"], 0)
        self.assertFalse((installed / "__pycache__").exists())

    def test_incomplete_origin_data_cannot_advertise_a_backend(self):
        for fields in (dict(sampledAt=999), dict(health="healthy")):
            self.snapshot(hardware=dict(devices=["Vulkan0"]), models={}, **fields)
            result = self.sample()
            self.assertNotIn("inference", result["availability"])
            self.assertEqual(result["capabilities"]["accelerators"], [])

    def test_aggregate_metrics_stay_off_individual_cards(self):
        self.snapshot(health="healthy", sampledAt=999, models={}, hardware=dict(devices=["Vulkan0", "Vulkan1"], gpuUtilization=97,
                                              vramMiB=8192, deviceFreeMiB={"Vulkan1": 4000}))
        result = self.sample()
        metrics = result["availability"]["inference"]
        self.assertEqual(metrics["sampledAt"], 999)
        self.assertEqual(metrics["health"], "healthy")
        self.assertEqual(metrics["hardware"]["gpuUtilization"], 97)
        self.assertEqual([c["vramMiB"] for c in result["capabilities"]["accelerators"]], [None, None])
        self.assertEqual(result["availability"]["devices"], [
            dict(device="Vulkan0", freeMiB=None, temperatureC=None, utilization=None),
            dict(device="Vulkan1", freeMiB=4000, temperatureC=None, utilization=None),
        ])

    def test_nothing_waits_for_a_child_stuck_in_the_driver(self):
        self.executable(self.bin / "nvidia-smi", "exec /usr/bin/sleep 12")
        # It is silent until its time is up, and outlives its kill.
        result = self.sample("select.select = lambda *_: ([], [], [])\nos.killpg = lambda *_: None\n")
        self.assertEqual(result["availability"]["devices"], [])

    def test_bad_metrics_and_oversized_command_output_are_ignored(self):
        self.executable(self.bin / "nvidia-smi",
                        "echo '0, 0000:01:00.0, NVIDIA A100, 8.0, 40000, 1000, 41, 99'\nprintf '%70000s' secret")
        self.snapshot(hardware={}, models={})
        for contents in ('{', '[]', ' ' * (1 << 20) + self.metrics.read_text(),
                         '{"sampledAt":1001,"nodes":{"secret":{"hardware":{},"models":{}}}}'):
            self.metrics.write_text(contents)
            result = self.sample()
            self.assertNotIn("inference", result["availability"])
            self.assertEqual(result["capabilities"]["accelerators"], [])
