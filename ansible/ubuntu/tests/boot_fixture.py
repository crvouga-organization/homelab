"""What `boot` of the disposable VM breaks in a converged guest, and how the
guest must come back without anyone at its console. Everything here cuts the
power or damages /boot: never run it outside the fixture."""
import json
import time

BOOT_ID = 'cat /proc/sys/kernel/random/boot_id'
# A filesystem no disk has.
NOBODY = '00000000-dead-beef-0000-000000000000'
# The home drive that comes late.
LATE = '00000000-1a7e-4000-8000-000000000000'
# There is no tailnet in the guest: a service of that name that runs is all
# boot-healthy.sh asks for.
TAILSCALED = '''[Unit]
Description=Stands in for Tailscale in the disposable guest
[Service]
ExecStart=/usr/bin/sleep infinity
[Install]
WantedBy=multi-user.target
'''
# GRUB finds a new kernel only once ext4 wrote it in place (boot-healthy.sh says
# more). An update has half a minute for that; this test cuts the power at once.
CHECKPOINT = '''import fcntl, os
os.sync()
fcntl.ioctl(os.open('/boot', os.O_RDONLY), 0x4004662B, bytes(4))
'''


def install_kernel(ssh, run, version, *, initramfs='', kernel=''):
    """A kernel update: the kernel that runs under a higher version, whole or
    with one file replaced by a shell command that writes it."""
    run(ssh + [f'''set -eu
running=$(uname -r)
sudo cp /boot/vmlinuz-$running /boot/vmlinuz-{version}
sudo cp /boot/initrd.img-$running /boot/initrd.img-{version}
sudo cp /boot/config-$running /boot/config-{version}
{f"{initramfs} | sudo tee /boot/initrd.img-{version} >/dev/null" if initramfs else ""}
{f"{kernel} | sudo tee /boot/vmlinuz-{version} >/dev/null" if kernel else ""}
sudo update-grub'''])
    run(ssh + ['sudo python3 -'], input=CHECKPOINT)


def started(ssh, run, wait_for):
    """The kernel GRUB loaded, and what the guest told GRUB about this boot.
    The kernels here are copies: `uname -r` is the same for all of them."""
    wait_for(ssh, 'systemctl is-active --quiet personal-fleet-boot-healthy.service', 120,
             'the guest answered SSH and never told GRUB that it came up')
    image = run(ssh + ['cat /proc/cmdline']).stdout.split()[0]
    counted = run(ssh + ['sudo journalctl --boot --unit personal-fleet-boot-healthy.service --output cat']).stdout.splitlines()
    environment = run(ssh + ['grub-editenv /boot/grub/grubenv list']).stdout.splitlines()
    values = dict(line.split('=', 1) for line in environment)
    assert 'homelab_boots' not in values, f'a boot that came up is still counted: {environment}'
    attempts = [line.removeprefix('homelab_boots=') for line in counted if line.startswith('homelab_boots=')]
    return image.rsplit('/vmlinuz-', 1)[1], attempts[-1:], values.get('homelab_failed', '')


def test_missing_disks(ssh, run, wait_for, power_cycle):
    """Two filesystems of /etc/fstab that cannot be mounted: the disk of one is
    gone, and the disk of the other, the seed of cloud-init, holds no ext4."""
    run(ssh + [f'''set -eu
sudo cp /etc/fstab /etc/fstab.kept
printf '%s\\n' 'UUID={NOBODY} /srv/gone ext4 defaults,x-systemd.device-timeout=10s 0 2' '/dev/vdb /srv/unreadable ext4 defaults 0 2' |
  sudo tee -a /etc/fstab >/dev/null
sudo sync'''])
    power_cycle()
    wait_for(ssh, 'systemctl is-active --quiet multi-user.target', 300, 'a disk that cannot be mounted kept the guest from finishing its boot')
    # systemd still waits for the disk that is gone. Let that end in this test, not in the next.
    run(ssh + ['timeout 60 systemctl is-system-running --wait; ! findmnt /srv/gone && ! findmnt /srv/unreadable'])
    run(ssh + ['sudo mv /etc/fstab.kept /etc/fstab && sudo systemctl daemon-reload && sudo sync'])
    print(json.dumps({'passed': ['a missing disk and an unreadable one of /etc/fstab leave the guest booting to SSH']}), flush=True)


def test_empty_clock_battery(ssh, run, wait_for, power_cycle):
    """The hardware clock starts in 1970, as without its battery. A time server
    may answer soon after, so what counts is what chrony did before."""
    drift = '/var/lib/chrony/chrony.drift'
    # chrony writes it once an hour, and this guest is younger.
    run(ssh + [f'echo "0.0 100.0" | sudo tee {drift} >/dev/null && sudo sync'])
    known = int(run(ssh + [f'sudo stat --format %Y {drift}']).stdout)
    power_cycle('-rtc', 'base=1970-01-01T00:07:41')
    wait_for(ssh, 'systemctl is-active --quiet chrony.service', 300, 'the guest did not start with an empty clock battery')
    log = json.loads('[' + ','.join(run(ssh + ['sudo journalctl --boot --unit chrony.service --output json --output-fields MESSAGE']).stdout.splitlines()) + ']')
    messages = [line['MESSAGE'] for line in log]
    assert 'System time restored from driftfile' in messages, f'chrony started from the wrong date: {messages}'
    restored = int(log[messages.index('System time restored from driftfile')]['__REALTIME_TIMESTAMP']) / 1e6
    assert known <= restored < known + 3600, f'the clock went on at {restored}, and the guest last knew {known}'
    print(json.dumps({'passed': ['an empty clock battery: the guest goes on from the last time it knew']}), flush=True)


def test_emergency_mode(ssh, run, wait_for, power_cycle):
    """Emergency mode waits for a keyboard. The guest leaves it by itself, but
    not once somebody at the console went on with the boot."""
    timer = 'personal-fleet-emergency-reboot.timer'

    def emergency(then):
        """Enter it like a failed boot does (`systemctl emergency` gives way to
        the next timer), and do something once it is there. That stops SSH, and
        whatever is not told to stay."""
        script = ('sleep 2; systemctl --no-block --job-mode=replace-irreversibly start emergency.target; '
                  f'until systemctl is-active --quiet emergency.target && {then}; do sleep 1; done')
        run(ssh + [f'''set -eu
sudo mkdir -p /run/systemd/system/{timer}.d
printf '[Timer]\\nOnActiveSec=\\nOnActiveSec=60s\\n' | sudo tee /run/systemd/system/{timer}.d/soon.conf >/dev/null
sudo systemctl daemon-reload
sudo systemd-run --quiet --property=IgnoreOnIsolate=yes --property=DefaultDependencies=no sh -c '{script}'
'''])

    emergency('systemctl --no-block default')
    wait_for(ssh, 'sudo journalctl --boot --unit emergency.target --output cat | grep -q "Reached target" && systemctl is-active --quiet multi-user.target', 180,
             'the guest did not enter emergency mode and go on with its boot')
    assert run(ssh + [f'systemctl is-active {timer} || true']).stdout.strip() == 'inactive', 'the guest still restarts after somebody left emergency mode'
    boot = run(ssh + [BOOT_ID]).stdout.strip()
    # Any service that starts, for a device or a timer, ends emergency mode
    # and brings back neither SSH nor the rest of the boot.
    emergency('systemd-run --quiet --no-block true')
    wait_for(ssh, f'test "$({BOOT_ID})" != {boot}', 300, 'the guest stayed down after emergency mode')
    print(json.dumps({'passed': ['emergency mode restarts the guest, unless somebody left it before']}), flush=True)


def test_late_home(ssh, run, wait_for, power_cycle):
    """The home is on a drive of its own that is not there at boot and comes
    later. The directory under the mount holds a home as well, the old one."""
    run(ssh + [f'''set -eu
mkdir -p ~/.config/systemd/user
printf '%s\\n' '[Service]' 'ExecStart=/bin/sh -c "cp %h/drive /tmp/late-home; exec sleep infinity"' '[Install]' 'WantedBy=default.target' > ~/.config/systemd/user/late-home.service
XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user enable late-home.service
echo old > ~/drive
sudo truncate --size 4G /srv/home.img
sudo mkfs.ext4 -q -U {LATE} /srv/home.img
sudo mount /srv/home.img /mnt
sudo cp --archive ~/. /mnt
echo own | sudo tee /mnt/drive >/dev/null
sudo umount /mnt
sudo cp /etc/fstab /etc/fstab.kept
echo "UUID={LATE} $HOME ext4 defaults,nofail,x-systemd.device-timeout=10s 0 2" | sudo tee -a /etc/fstab >/dev/null
sudo sync'''])
    power_cycle()
    wait_for(ssh, 'true', 300, 'a missing home drive kept the guest from SSH')
    run(ssh + ['! systemctl is-active user@$(id -u).service && ! test -e /tmp/late-home && ! findmnt "$HOME"'])
    boot = run(ssh + [BOOT_ID]).stdout.strip()
    run(ssh + ['sudo losetup --find /srv/home.img'])
    wait_for(ssh, 'grep -qx own /tmp/late-home', 200, 'what runs for the user did not start once the home drive came')
    assert run(ssh + [BOOT_ID]).stdout.strip() == boot, 'the guest restarted for a home drive that came late'
    # The next test cuts the power, and the guest is back on its old home.
    run(ssh + ['sudo mv /etc/fstab.kept /etc/fstab && sudo systemctl daemon-reload && sudo sync'])
    print(json.dumps({'passed': ['a home drive that comes late: nothing starts for the user before it, and everything after it, without a restart']}), flush=True)


def test_lost_root(ssh, run, wait_for, power_cycle):
    """One start that finds no root filesystem, with the options converge gives
    every start and a shorter wait for the disk."""
    run(ssh + [f'''set -eu
sudo awk '/^menuentry /{{found++}} found==1; found==1 && /^}}/{{exit}}' /boot/grub/grub.cfg |
  sed -e "s/gnulinux-[^']*/lost-root/" -e '/^[[:space:]]*linux/{{s/ root=[^ ]*/ root=UUID={NOBODY}/;s/$/ rd.timeout=20/}}' |
  sudo tee /boot/grub/custom.cfg >/dev/null
grep -q 'root=UUID={NOBODY}.* rd.timeout=20' /boot/grub/custom.cfg
sudo grub-reboot lost-root'''])
    run(ssh + ['sudo python3 -'], input=CHECKPOINT)
    power_cycle()
    wait_for(ssh, 'true', 300, 'a start without its root filesystem never ended')
    run(ssh + ['! grub-editenv /boot/grub/grubenv list | grep -q next_entry=lost-root && sudo rm /boot/grub/custom.cfg'])
    print(json.dumps({'passed': ['a start that finds no root filesystem restarts by itself']}), flush=True)


def test_fallback_kernel(ssh, run, wait_for, power_cycle):
    """Kernel updates that do not start, and a power cut after each."""
    run(ssh + ['sudo tee /etc/systemd/system/tailscaled.service >/dev/null && sudo systemctl daemon-reload && sudo systemctl enable --now tailscaled.service && sync'], input=TAILSCALED)
    good = run(ssh + ['uname -r']).stdout.strip()

    def restart(message):
        power_cycle()
        wait_for(ssh, 'true', 300, message)
        return started(ssh, run, wait_for)

    # The image has one kernel, so GRUB counted nothing yet.
    ran = started(ssh, run, wait_for)
    assert ran == (good, [], ''), f'before any kernel update: {ran}'
    install_kernel(ssh, run, '99.0.0-1-generic', initramfs='head -c 65536 /dev/urandom')
    ran = restart('a kernel that panics at every start kept the guest down')
    assert ran == (good, ['3'], '99.0.0-1-generic'), f'after two starts of a broken kernel: {ran}'
    ran = restart('the guest did not start again on the older kernel')
    assert ran == (good, ['1'], '99.0.0-1-generic'), f'a kernel that failed twice was tried again: {ran}'
    install_kernel(ssh, run, '99.0.0-2-generic')
    ran = restart('the guest did not start the next kernel update')
    assert ran == ('99.0.0-2-generic', ['1'], ''), f'after the next, working kernel update: {ran}'
    # Not half of a real one: GRUB on a BIOS starts that, and the machine resets.
    install_kernel(ssh, run, '99.0.0-3-generic', kernel='head -c 65536 /dev/urandom')
    ran = restart('a kernel GRUB cannot load left the guest at its boot menu')
    assert ran == ('99.0.0-2-generic', ['1'], ''), f'after a kernel GRUB cannot load: {ran}'
    print(json.dumps({'passed': ['a kernel update that panics gives way to the last kernel that came up after two starts, and stays skipped over a power cut', 'the next kernel update is tried', 'a kernel GRUB cannot load gives way to the one before it in the same start']}), flush=True)
