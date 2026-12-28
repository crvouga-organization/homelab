#!/bin/sh
# Managed by homelab converge: ansible/ubuntu/tasks/power.yml
#
# Tell GRUB that this kernel came up, so the boot stops counting towards an
# older one (grub-fallback.sh). A worker nobody can reach did not come up: the
# named services run and a network route exists, or this exits 1 and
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
