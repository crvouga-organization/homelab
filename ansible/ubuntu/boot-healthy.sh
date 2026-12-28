#!/bin/sh
# Managed by homelab converge: ansible/ubuntu/tasks/power.yml
#
# Tell GRUB that this kernel came up, so the boot stops counting towards an
# older one (grub-fallback.sh). A worker nobody can reach did not come up: the
# named services run and a network route exists, or this fails and
# personal-fleet-boot-healthy.service asks again.
#
# Usage: boot-healthy.sh SERVICE...
set -eu
environment=/boot/grub/grubenv
for service in "$@"; do
  systemctl is-active --quiet "$service.service"
done
# A route whose link lost its carrier stays listed, as "linkdown".
ip -4 route show default | grep -qv linkdown || ip -6 route show default | grep -qv linkdown
# What GRUB counted, for the journal.
grub-editenv "$environment" list
grub-editenv "$environment" set "homelab_good=$(uname -r)"
grub-editenv "$environment" unset homelab_boots
# GRUB reads the disk without replaying the journal, so for half a minute it
# would still find the old file, and power cuts come in clusters. Have ext4
# write it in place now: EXT4_IOC_CHECKPOINT. Elsewhere there is no such call.
python3 -c 'import fcntl, os
fcntl.ioctl(os.open("/boot/grub", os.O_RDONLY), 0x4004662B, bytes(4))' 2>/dev/null || true
