"""Which drives udev keeps awake, by the rules a worker gets."""
from fnmatch import fnmatchcase
from pathlib import Path
import re
import unittest

RULES = [re.findall(r'(\S+?)(==|=)"([^"]*)"', line)
         for line in (Path(__file__).parents[1] / 'drives.rules').read_text().splitlines()
         if line and not line.startswith('#')]


def assigned(device):
    """What the rules write for a device, matched as udev(7) says."""
    written = {}
    for rule in RULES:
        if all(any(fnmatchcase(device.get(key, ''), pattern) for pattern in value.split('|'))
               for key, operator, value in rule if operator == '=='):
            written.update((key, value) for key, operator, value in rule if operator == '=')
    return written


class DriveRules(unittest.TestCase):
    AWAKE = {'ATTR{power/pm_qos_latency_tolerance_us}': '0'}

    def drive(self, model, action='add', subsystem='nvme'):
        return assigned({'ACTION': action, 'SUBSYSTEM': subsystem, 'ATTR{model}': model})

    def test_a_drive_that_makes_errors_when_it_saves_power_stays_awake(self):
        # At the start of a worker, and when the rules reach one that runs.
        for action in ('add', 'change'):
            for model in ('KINGSTON OM8TAP41024K1-A00', 'KINGSTON OM8TAP42048K1-A00'):
                self.assertEqual(self.drive(model, action), self.AWAKE)

    def test_every_other_drive_goes_on_saving_power(self):
        for model in ('Samsung SSD 990 PRO 2TB', 'CT1000E100SSD8', 'KINGSTON SNV3S1000G', 'APPLE SSD AP0512Z', ''):
            self.assertEqual(self.drive(model), {})

    def test_nothing_else_is_written_to(self):
        self.assertEqual(self.drive('KINGSTON OM8TAP41024K1-A00', action='remove'), {})
        self.assertEqual(self.drive('KINGSTON OM8TAP41024K1-A00', subsystem='block'), {})
