"""What `boot` of the disposable VM breaks in a converged guest, and how the
guest must come back without anyone at its console. Everything here cuts the
power or damages /boot: never run it outside the fixture."""
import json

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
