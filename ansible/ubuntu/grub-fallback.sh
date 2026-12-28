#!/bin/sh
# Managed by homelab converge: ansible/ubuntu/tasks/power.yml installs it as
# /etc/grub.d/09_personal-fleet.
#
# Start an older kernel when the newest does not come up. Kernel updates
# install and reboot unattended, so a bad one would otherwise keep a worker
# down until somebody stands in front of it.
#
# update-grub runs this script. What it prints runs inside GRUB, the only
# software there is when a kernel fails. GRUB counts the boots since the last
# one that came up, which boot-healthy.sh reports:
#   1, 2  the newest kernel, twice because a power cut can interrupt a good one
#   3     the last kernel that came up
#   4     the one before the newest, in case those two are the same kernel
# and then all over again. A kernel that failed twice stays skipped, by its
# version, so the next kernel update is tried like any other.
set -e
# shellcheck source=/dev/null disable=SC2154 # grub-mkconfig exports it
. "$pkgdatadir/grub-mkconfig_lib"

kernels=$(
  for kernel in /boot/vmlinuz-*; do
    if grub_file_is_not_garbage "$kernel"; then echo "${kernel#/boot/vmlinuz-}"; fi
  done | version_sort -r
)
count=$(echo "$kernels" | wc -l)
# With one kernel there is nothing to fall back to.
[ "$count" -ge 2 ] || exit 0
newest=$(echo "$kernels" | sed -n 1p)
previous=$(echo "$kernels" | sed -n 2p)
root=$(grub_get_device_id "$GRUB_DEVICE")

# A kernel GRUB cannot even load ends at its menu, waiting for a key, unless a
# fallback is named. Ubuntu's GRUB takes only positions there. Each kernel has
# a recovery entry below it unless those are disabled.
step=2
[ "$GRUB_DISABLE_RECOVERY" != true ] || step=1
older=$(seq -s ' ' "$step" "$step" "$(((count - 1) * step))")

cat <<EOF
if [ -z "\${boot_once}" ]; then
	if [ "\${homelab_failed}" != "$newest" ]; then
		set homelab_failed=
	fi
	if [ -z "\${homelab_boots}" ]; then
		set homelab_boots=1
	elif [ "\${homelab_boots}" = 1 ]; then
		set homelab_boots=2
	elif [ "\${homelab_boots}" = 2 ]; then
		set homelab_boots=3
		set homelab_failed="$newest"
	elif [ "\${homelab_boots}" = 3 ]; then
		set homelab_boots=4
	else
		set homelab_boots=1
		set homelab_failed=
	fi
	if [ "\${homelab_boots}" = 4 ]; then
		set default="gnulinux-$previous-advanced-$root"
	elif [ -n "\${homelab_failed}" ]; then
		set default="gnulinux-\${homelab_good}-advanced-$root"
	fi
	save_env homelab_boots homelab_failed
fi
set fallback="$older"
EOF
