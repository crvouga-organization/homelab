import policy from '../ansible/ubuntu/policy.json';
import { record } from './config';
import { FIRMWARE_VERSION, type PowerLossTest } from './definition';
import type { Check, Runner } from './types';

const ID = 'worker:power-loss-recovery';
const { settings: SETTINGS, values: VALUES } = policy.powerLossRecovery;

/** Whether the machine powers on once an outage is over. The firmware's own
 * setting says so where Linux can read it; elsewhere only a test can, which
 * a person makes and records in fleet.json. */
export async function powerRecoveryCheck(
  run: Runner,
  test?: PowerLossTest
): Promise<Check> {
  const setting = await firmwareSetting(run);
  return setting
    ? settingCheck(setting)
    : testCheck(await firmwareVersion(run), test);
}

/** Only recognize named firmware settings; an enabled OS service is not proof
 * of AC recovery. The rest of the output may contain hardware identifiers. */
async function firmwareSetting(
  run: Runner
): Promise<Record<string, unknown> | undefined> {
  const result = await run(
    ['sudo', '-n', 'fwupdmgr', 'get-bios-settings', '--json'],
    { timeoutMs: 15_000 }
  );
  if (!result.ok) return undefined;
  try {
    const data: unknown = JSON.parse(result.stdout);
    const settings: unknown[] =
      record(data) && Array.isArray(data['BiosSettings'])
        ? data['BiosSettings']
        : [];
    return settings
      .filter(record)
      .find((item) => SETTINGS.includes(String(item['Name'])));
  } catch {
    return undefined;
  }
}

function settingCheck(setting: Record<string, unknown>): Check {
  // One written and waiting for the next boot counts: fwupd reports that as
  // BiosSettingTargetValue.
  const pending = setting['BiosSettingTargetValue'];
  const value = String(
    typeof pending === 'string' && pending
      ? pending
      : (setting['BiosSettingCurrentValue'] ?? setting['CurrentValue'] ?? '')
  );
  const offered = setting['BiosSettingPossibleValues'];
  // The value converge writes: the first the firmware offers.
  const best = Array.isArray(offered)
    ? VALUES.find((entry) => offered.includes(entry))
    : undefined;
  return (best === undefined ? VALUES.includes(value) : value === best)
    ? {
        id: ID,
        status: 'pass',
        summary:
          'Firmware reports an enabled restore-after-AC-loss setting; a real power-loss test remains distinct from configuration evidence.',
      }
    : {
        id: ID,
        status: 'fail',
        summary: 'POWER_LOSS_RECOVERY_UNSET',
        remedy: {
          action:
            'Run homelab converge: it sets the recognized restore-after-AC-loss firmware setting. The firmware applies it at the next boot.',
        },
      };
}

/** The version of the firmware that keeps the setting. U-Boot names itself
 * here and keeps none. */
async function firmwareVersion(run: Runner): Promise<string | undefined> {
  const result = await run([
    'cat',
    '/sys/class/dmi/id/bios_vendor',
    '/sys/class/dmi/id/bios_version',
  ]);
  const [vendor, version = ''] = result.stdout
    .split('\n')
    .map((line) => line.trim());
  return result.ok && vendor !== 'U-Boot' && FIRMWARE_VERSION.test(version)
    ? version
    : undefined;
}

function testCheck(firmware: string | undefined, test?: PowerLossTest): Check {
  const updated =
    test?.firmware !== undefined &&
    firmware !== undefined &&
    test.firmware !== firmware;
  if (test && !updated)
    return {
      id: ID,
      status: 'pass',
      summary: `A test cut this machine's power on ${test.date}, and it came back by itself.`,
    };
  const entry = JSON.stringify({
    date: 'YYYY-MM-DD',
    ...(firmware === undefined ? {} : { firmware }),
  });
  return {
    id: ID,
    status: 'warn',
    summary: updated
      ? `POWER_LOSS_RECOVERY_FIRMWARE_UPDATED: tested on ${test.date} with firmware ${test.firmware}. It runs ${firmware} now, and an update can reset the setting.`
      : 'POWER_LOSS_RECOVERY_UNTESTED: this machine may wait for its power button after an outage. Linux cannot read the firmware setting, and no test is recorded.',
    remedy: {
      action: `Set the firmware to power on after an AC loss, then unplug this machine once and see it come back by itself (docs/operations.md, Test that a worker comes back after an outage). Record it on this worker in fleet.json: "powerLossTest": ${entry}`,
    },
  };
}
