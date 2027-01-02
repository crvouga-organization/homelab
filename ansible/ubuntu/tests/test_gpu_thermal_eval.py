import math
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gpu_thermal_eval as gte


class GpuThermalEvalTests(unittest.TestCase):
    def test_parse_nvidia_csv_line(self):
        line = (
            "0, NVIDIA RTX PRO 6000 Blackwell Max-Q Workstation Edition, 620.85.02, "
            "64.25, 42, 241.50, 250.00, 99, 78, 86176, 97887, 2280, 2280, 14001, "
            "P0, 0x0000000000000004, 15000000, 0, 0, 0"
        )
        parsed = gte.parse_nvidia_csv_line(line)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["index"], 0)
        self.assertAlmostEqual(parsed["temp_c"], 64.25)
        self.assertAlmostEqual(parsed["fan_pct"], 42.0)
        self.assertAlmostEqual(parsed["power_w"], 241.5)
        self.assertAlmostEqual(parsed["sw_power_cap_s"], 15.0)
        self.assertAlmostEqual(parsed["sw_thermal_slowdown_s"], 0.0)

    def test_parse_exporter_metrics(self):
        text = """
# HELP nvidia_smi_temperature_gpu GPU temp
nvidia_smi_temperature_gpu{uuid="abc"} 61.375
nvidia_smi_temperature_gpu_tlimit{uuid="abc"} 31
nvidia_smi_fan_speed_rpm{fan="0",uuid="abc"} 2150
nvidia_smi_power_draw_average_watts{uuid="abc"} 243.12
"""
        parsed = gte.parse_exporter_metrics(text)
        self.assertAlmostEqual(parsed["exporter_temp_c"], 61.375)
        self.assertAlmostEqual(parsed["tlimit_margin_c"], 31.0)
        self.assertAlmostEqual(parsed["fan_rpm"], 2150.0)
        self.assertAlmostEqual(parsed["power_avg_w"], 243.12)

    def test_deterministic_prompts_reproducible_and_distinct(self):
        p1 = gte.build_deterministic_prompt("soak", 7, 400)
        p2 = gte.build_deterministic_prompt("soak", 7, 400)
        p3 = gte.build_deterministic_prompt("soak", 8, 400)
        self.assertEqual(p1, p2)
        self.assertNotEqual(p1, p3)
        self.assertGreaterEqual(len(p1.split()), 400)

    def test_summarize_and_compare_runs(self):
        def make_run(label: str, base_t: float, steady_t: float, fan_rpm: float, tau: float):
            samples = []
            for sec in range(0, 60):
                samples.append(
                    {
                        "phase": "baseline",
                        "elapsed_s": float(sec),
                        "temp_c": base_t,
                        "temp_c_precise": base_t,
                        "power_w": 17.0,
                        "fan_pct": 30.0,
                        "fan_rpm": 1000.0,
                        "clock_gr_mhz": 180.0,
                        "clock_mem_mhz": 405.0,
                        "util_gpu_pct": 0.0,
                        "tlimit_margin_c": 92.0 - base_t,
                        "sw_power_cap_s": 10.0,
                        "sw_thermal_slowdown_s": 0.0,
                        "hw_thermal_slowdown_s": 0.0,
                        "hw_power_brake_s": 0.0,
                    }
                )
            for sec in range(60, 260):
                progress = min(1.0, (sec - 60) / 80.0)
                t = base_t + (steady_t - base_t) * progress
                samples.append(
                    {
                        "phase": "soak",
                        "elapsed_s": float(sec),
                        "temp_c": t,
                        "temp_c_precise": t,
                        "power_w": 240.0,
                        "fan_pct": 55.0 if label == "fans-off" else 38.0,
                        "fan_rpm": fan_rpm,
                        "clock_gr_mhz": 2250.0,
                        "clock_mem_mhz": 14001.0,
                        "util_gpu_pct": 98.0,
                        "tlimit_margin_c": 92.0 - t,
                        "sw_power_cap_s": 10.0 + (sec - 60) * 0.5,
                        "sw_thermal_slowdown_s": 0.0,
                        "hw_thermal_slowdown_s": 0.0,
                        "hw_power_brake_s": 0.0,
                    }
                )
            for dt in range(0, 181):
                t = base_t + (steady_t - base_t) * math.exp(-dt / tau)
                samples.append(
                    {
                        "phase": "cooldown",
                        "elapsed_s": float(260 + dt),
                        "temp_c": t,
                        "temp_c_precise": t,
                        "power_w": 17.0,
                        "fan_pct": 30.0,
                        "fan_rpm": 1000.0,
                        "clock_gr_mhz": 180.0,
                        "clock_mem_mhz": 405.0,
                        "util_gpu_pct": 0.0,
                        "tlimit_margin_c": 92.0 - t,
                        "sw_power_cap_s": 110.0,
                        "sw_thermal_slowdown_s": 0.0,
                        "hw_thermal_slowdown_s": 0.0,
                        "hw_power_brake_s": 0.0,
                    }
                )
            reqs = [
                {
                    "phase": "soak",
                    "ok": True,
                    "latency_s": 4.0,
                    "prompt_tokens": 4000,
                    "cached_tokens": 0,
                    "completion_tokens": 512,
                    "prompt_per_second": 2000.0,
                    "predicted_per_second": 120.0,
                }
            ]
            return gte.summarize_run(
                {"label": label},
                samples,
                reqs,
                {"baseline": 60.0, "soak": 200.0, "cooldown": 180.0},
                {"k10temp.hwmon0.Tctl": 55.0},
                {"k10temp.hwmon0.Tctl": 57.0},
            )

        off = make_run("fans-off", 35.0, 77.0, 2600.0, 90.0)
        on = make_run("fans-on", 35.0, 67.0, 1800.0, 60.0)
        self.assertAlmostEqual(off["headline"]["soak_steady_temp_c"], 77.0, places=1)
        self.assertAlmostEqual(on["headline"]["soak_steady_temp_c"], 67.0, places=1)
        self.assertAlmostEqual(off["headline"]["cooldown_tau_s"], 90.0, delta=2.0)
        self.assertAlmostEqual(on["headline"]["cooldown_tau_s"], 60.0, delta=2.0)
        comp = gte.compare_runs(off, on)
        by_metric = {r["metric"]: r for r in comp["comparison"]}
        self.assertAlmostEqual(by_metric["soak_steady_temp_c"]["delta"], -10.0, places=1)
        self.assertAlmostEqual(by_metric["soak_steady_fan_rpm"]["delta"], -800.0, places=1)
        md = gte.format_comparison_markdown(comp)
        self.assertIn("fans-off", md)
        self.assertIn("fans-on", md)


if __name__ == "__main__":
    unittest.main()
