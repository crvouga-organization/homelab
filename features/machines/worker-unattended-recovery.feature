Feature: An unattended Ubuntu worker recovers without physical console access
  A worker that is plugged in must remain reachable and maintainable over SSH
  without anyone at a keyboard. Kernel panics, lockups and PID 1 hangs reboot
  automatically, through a hardware watchdog that is really armed, GRUB never
  blocks at a boot menu or interactive fsck shell and starts an older kernel
  when the newest does not come up, SSH and Tailscale are
  protected from the OOM killer, a connectivity watchdog restarts wedged
  networking or reboots after a prolonged outage and lets the local network
  reach SSH while Tailscale is down, and Git flushes what it
  commits, so pulling the plug costs at most the work in flight, never a
  repository.

  Rule: The unattended recovery check passes only when every layer is present

    Background:
      Given these commands answer:
        | command                                                                           | answer                                                                                                     |
        | /usr/sbin/sysctl -n kernel.panic kernel.panic_on_oops kernel.softlockup_panic     | prints 10\n1\n1                                                                                            |
        | cat /etc/systemd/system.conf.d/60-personal-fleet.conf                             | prints [Manager]\nRuntimeWatchdogSec=60s\nRebootWatchdogSec=5min                                           |
        | cat /sys/class/watchdog/watchdog0/state                                           | prints active                                                                                              |
        | test -f /etc/default/grub                                                         | succeeds                                                                                                   |
        | cat /etc/default/grub.d/60-personal-fleet.cfg                                     | prints GRUB_RECORDFAIL_TIMEOUT=3\nGRUB_DISABLE_SUBMENU=true\nGRUB_CMDLINE_LINUX="fsck.repair=yes panic=10 rd.shell=0 rd.emergency=reboot" |
        | test -x /etc/grub.d/09_personal-fleet                                             | succeeds                                                                                                   |
        | systemctl is-enabled personal-fleet-boot-healthy.service                          | prints enabled                                                                                             |
        | systemctl show local-fs.target --property=OnFailure --value                       | succeeds                                                                                                   |
        | systemctl is-enabled personal-fleet-emergency-reboot.timer                        | prints enabled                                                                                             |
        | systemctl is-active personal-fleet-connectivity-watchdog.timer                    | prints active                                                                                              |
        | test -r /usr/local/lib/personal-fleet/connectivity-watchdog.py                    | succeeds                                                                                                   |
        | systemctl show ssh.service --property=OOMScoreAdjust --value                      | prints -1000                                                                                               |
        | systemctl show tailscaled.service --property=OOMScoreAdjust --value               | prints -1000                                                                                               |
        | git config --file /etc/gitconfig --get core.fsync                                 | prints committed,index                                                                                     |
        | git config --file /etc/gitconfig --get core.fsyncMethod                           | prints batch                                                                                               |
        | sh -c ssh-keygen -l -f ~/.ssh/authorized_keys                                     | prints 256 SHA256:example homelab-manager-lan (ED25519)                                                    |

    Scenario: A fully configured worker passes unattended recovery verification
      When the unattended recovery of the worker is checked
      Then the check passes

    Scenario: A worker without GRUB still passes when the other recovery layers are present
      Given the command "test -f /etc/default/grub" fails
      When the unattended recovery of the worker is checked
      Then the check passes

    Scenario: A virtual machine without a watchdog device still passes
      Given the command "cat /sys/class/watchdog/watchdog0/state" fails
      And the command "systemd-detect-virt --quiet" succeeds
      When the unattended recovery of the worker is checked
      Then the check passes

    Scenario: A physical machine whose watchdog driver is not loaded fails
      Given the command "cat /sys/class/watchdog/watchdog0/state" fails
      And the command "systemd-detect-virt --quiet" fails
      When the unattended recovery of the worker is checked
      Then the check fails
      And the summary of the check contains "hardware-watchdog"

    Scenario: A worker that authorises no SSH key warns
      Tailscale's own SSH needs none, so nobody notices until it is down.
      Given the command "sh -c ssh-keygen -l -f ~/.ssh/authorized_keys" fails
      When the unattended recovery of the worker is checked
      Then the check warns
      And the summary of the check contains "WORKER_LAN_KEY_MISSING"

    Scenario Outline: Missing <layer> fails unattended recovery naming <finding>
      Given the command "<command>" <answer>
      When the unattended recovery of the worker is checked
      Then the check fails
      And the summary of the check contains "UNATTENDED_RECOVERY_INCOMPLETE"
      And the summary of the check contains "<finding>"

      Examples:
        | layer                 | command                                                                       | answer        | finding                   |
        | kernel panic reboot   | /usr/sbin/sysctl -n kernel.panic kernel.panic_on_oops kernel.softlockup_panic | prints 0\n0\n0 | kernel-panic-recovery     |
        | systemd watchdog      | cat /etc/systemd/system.conf.d/60-personal-fleet.conf                         | fails         | systemd-watchdog          |
        | armed watchdog        | cat /sys/class/watchdog/watchdog0/state                                       | prints inactive | hardware-watchdog       |
        | GRUB unattended boot  | cat /etc/default/grub.d/60-personal-fleet.cfg                                 | fails         | grub-unattended-boot      |
        | reboot on early panic | cat /etc/default/grub.d/60-personal-fleet.cfg                                 | prints GRUB_RECORDFAIL_TIMEOUT=3\nGRUB_DISABLE_SUBMENU=true\nGRUB_CMDLINE_LINUX="fsck.repair=yes rd.shell=0 rd.emergency=reboot" | grub-unattended-boot |
        | reboot on a lost root | cat /etc/default/grub.d/60-personal-fleet.cfg                                 | prints GRUB_RECORDFAIL_TIMEOUT=3\nGRUB_DISABLE_SUBMENU=true\nGRUB_CMDLINE_LINUX="fsck.repair=yes panic=10" | grub-unattended-boot |
        | flat boot menu        | cat /etc/default/grub.d/60-personal-fleet.cfg                                 | prints GRUB_RECORDFAIL_TIMEOUT=3\nGRUB_CMDLINE_LINUX="fsck.repair=yes panic=10 rd.shell=0 rd.emergency=reboot" | grub-unattended-boot |
        | fallback kernel       | test -x /etc/grub.d/09_personal-fleet                                         | fails         | kernel-fallback           |
        | report of a good boot | systemctl is-enabled personal-fleet-boot-healthy.service                      | fails         | kernel-fallback           |
        | boot without a disk   | systemctl show local-fs.target --property=OnFailure --value                   | prints emergency.target | emergency-mode  |
        | end of emergency mode | systemctl is-enabled personal-fleet-emergency-reboot.timer                    | fails         | emergency-mode            |
        | connectivity watchdog | systemctl is-active personal-fleet-connectivity-watchdog.timer                | fails         | connectivity-watchdog     |
        | ssh OOM protection    | systemctl show ssh.service --property=OOMScoreAdjust --value                  | prints 0      | oom-protection-ssh        |
        | tailscaled OOM guard  | systemctl show tailscaled.service --property=OOMScoreAdjust --value           | prints 0      | oom-protection-tailscaled |
        | Git durable writes    | git config --file /etc/gitconfig --get core.fsync                             | fails         | git-durability            |
        | Git batch flushing    | git config --file /etc/gitconfig --get core.fsyncMethod                       | prints fsync  | git-durability            |

  Rule: A kernel update that does not start is named while an older kernel runs

    GRUB gives up on the newest kernel after two starts that did not come up,
    and tries the next update. The worker keeps working in between, so this
    warns and never blocks anything.

    Scenario Outline: A worker whose GRUB <state> <verdict>
      Given these commands answer:
        | command                | answer                  |
        | uname -r               | prints 7.0.0-56-generic |
        | cat /boot/grub/grubenv | <environment>           |
      When the kernel of the worker is checked
      Then the check <verdict>
      And the summary of the check contains "<summary>"

      Examples:
        | state                          | environment                                                     | verdict | summary                                                                                                                 |
        | gave up on no kernel           | prints # GRUB Environment Block\nhomelab_good=7.0.0-56-generic  | passes  | No kernel failed to start; 7.0.0-56-generic runs.                                                                       |
        | gave up on the newest kernel   | prints homelab_failed=7.0.0-57-generic                          | warns   | WORKER_KERNEL_FALLBACK: kernel 7.0.0-57-generic did not come up, so 7.0.0-56-generic runs until the next kernel update. |
        | gave up on the one now running | prints homelab_failed=7.0.0-56-generic                          | passes  | No kernel failed to start; 7.0.0-56-generic runs.                                                                       |
        | does not exist                 | fails                                                           | passes  | No kernel failed to start; 7.0.0-56-generic runs.                                                                       |

  Rule: A disk that is not mounted is named, for the worker boots without it

    systemd used to end such a boot at a console, waiting for a password. It
    now goes on to SSH and calls the machine healthy, so only this check says
    that a disk is missing.

    Scenario Outline: A worker <without> <verdict>
      Given these commands answer:
        | command                                                   | answer             |
        | findmnt --json --output TARGET,OPTIONS --fstab --evaluate | prints <declared>  |
        | findmnt --json --output TARGET,OPTIONS --kernel --list    | <mounted>          |
      When the mounts of the worker are checked
      Then the check <verdict>
      And the summary of the check contains "<summary>"

      Examples:
        | without                       | verdict | summary                                                           | mounted                                                                           | declared                                                                                                                        |
        | with every disk it declares   | passes  | Every filesystem of /etc/fstab is mounted.                        | prints {"filesystems":[{"target":"/"},{"target":"/boot/efi"},{"target":"/data"}]} | {"filesystems":[{"target":"/","options":"defaults"},{"target":"/boot/efi"},{"target":"/data/","options":"defaults,nofail"}]}    |
        | without one it may do without | warns   | WORKER_MOUNT_MISSING: /data of /etc/fstab not mounted.            | prints {"filesystems":[{"target":"/"},{"target":"/boot/efi"}]}                    | {"filesystems":[{"target":"/","options":"defaults"},{"target":"/boot/efi"},{"target":"/data/","options":"defaults,nofail"}]}    |
        | without one it needs          | fails   | WORKER_MOUNT_MISSING: /boot/efi of /etc/fstab not mounted.        | prints {"filesystems":[{"target":"/"},{"target":"/data"}]}                        | {"filesystems":[{"target":"/","options":"defaults"},{"target":"/boot/efi"},{"target":"/data/","options":"defaults,nofail"}]}    |
        | without either                | fails   | WORKER_MOUNT_MISSING: /boot/efi, /data of /etc/fstab not mounted. | prints {"filesystems":[{"target":"/"}]}                                           | {"filesystems":[{"target":"/","options":"defaults"},{"target":"/boot/efi"},{"target":"/data/","options":"defaults,nofail"}]}    |
        | with swap and a disk on call  | passes  | Every filesystem of /etc/fstab is mounted.                        | prints {"filesystems":[{"target":"/"}]}                                           | {"filesystems":[{"target":"/","options":"defaults"},{"target":"none","options":"sw"},{"target":"/backup","options":"noauto"}]}  |
        | whose mounts are not listed   | warns   | WORKER_MOUNTS_UNMEASURED                                          | fails                                                                             | {"filesystems":[{"target":"/","options":"defaults"}]}                                                                           |

  Rule: What runs for the user waits for the drive of its home

    T3 would start in the empty directory under the mount, without its
    threads, and stay there once the drive came.

    Scenario: The user's services start on the home and never beside it
      Given the units converge writes on a worker
      Then what runs for the user starts once these are mounted:
        | ~/.t3/userdata  |
        | ~/.t3/worktrees |

    Scenario: A drive that comes late is found without a restart
      systemd tries a mount once. The pull starts again and again and needs
      the user's services, so each time it asks for the drive.
      Given the units converge writes on a worker
      Then "homelab-worker-pull.timer" starts a service that needs what runs for the user

  Rule: The connectivity watchdog self-heals wedged networking without reboot loops

    Scenario: An online worker clears any prior outage and takes no action
      Given a connectivity watchdog state from 20 minutes ago
      And Tailscale reports BackendState "Running" and Online true
      When the connectivity watchdog runs with uptime 120 minutes
      Then the connectivity watchdog takes no recovery action

    Scenario: An unauthenticated worker is never restarted or rebooted
      Given a connectivity watchdog state from 45 minutes ago
      And Tailscale reports BackendState "NeedsLogin" and Online false
      When the connectivity watchdog runs with uptime 120 minutes
      Then the connectivity watchdog takes no recovery action

    Scenario: A worker offline for 5 minutes restarts tailscaled and its network manager when no default route exists
      Given a connectivity watchdog state from 6 minutes ago
      And Tailscale reports BackendState "Running" and Online false
      And the worker has no default route
      When the connectivity watchdog runs with uptime 120 minutes
      Then the connectivity watchdog restarts "NetworkManager.service"
      And the connectivity watchdog restarts "tailscaled.service"
      And the connectivity watchdog does not reboot

    Scenario: A worker offline for 30 minutes with low uptime defers reboot to avoid a reboot loop
      Given a connectivity watchdog state from 35 minutes ago
      And Tailscale does not answer
      When the connectivity watchdog runs with uptime 20 minutes
      Then the connectivity watchdog does not reboot

    Scenario: A worker offline for 30 minutes with sufficient uptime reboots to recover wedged hardware
      Given a connectivity watchdog state from 35 minutes ago
      And Tailscale reports BackendState "Running" and Online false
      And the worker has no default route
      When the connectivity watchdog runs with uptime 90 minutes
      Then the connectivity watchdog reboots the worker

    Scenario: A container offline for 30 minutes does not attempt to reboot its host
      Given a connectivity watchdog state from 35 minutes ago
      And Tailscale does not answer
      And the worker runs inside a container
      When the connectivity watchdog runs with uptime 90 minutes
      Then the connectivity watchdog does not reboot

  Rule: While Tailscale is down, private networks can reach SSH

    A worker that is signed out can only be repaired by somebody who gets in.
    sshd takes keys only. What the watchdog opens expires by itself, so
    nothing has to close it, not even a watchdog that died.

    Scenario Outline: A worker whose Tailscale <state> opens SSH for five minutes
      Given <situation>
      When the connectivity watchdog runs with uptime 120 minutes
      Then the connectivity watchdog lets these networks reach SSH for 300 seconds:
        | 10.0.0.0/8     |
        | 172.16.0.0/12  |
        | 192.168.0.0/16 |

      Examples:
        | state           | situation                                                    |
        | is signed out   | Tailscale reports BackendState "NeedsLogin" and Online false |
        | finds no server | Tailscale reports BackendState "Running" and Online false    |
        | does not answer | Tailscale does not answer                                    |

    Scenario: A worker on the tailnet opens SSH to nobody
      Given Tailscale reports BackendState "Running" and Online true
      When the connectivity watchdog runs with uptime 120 minutes
      Then the connectivity watchdog lets no network reach SSH

  Rule: The connectivity watchdog acts only on a fault of the worker itself

    Tailscale's "Online" says whether tailscaled has a map poll open to the
    coordination server. While that server, or the way to it, is down it is
    false, and connections to peers go on working: a restart would end them,
    and a reboot every agent turn.

    Scenario: An outage of the coordination server restarts and reboots nothing
      Given a connectivity watchdog state from 600 minutes ago
      And Tailscale reports BackendState "Running" and Online false
      When the connectivity watchdog runs with uptime 1200 minutes
      Then the connectivity watchdog takes no recovery action
      And the connectivity watchdog says "nothing on this worker is known to be broken"

    Scenario Outline: A worker that <fault> for 6 minutes restarts tailscaled
      Given a connectivity watchdog state from 6 minutes ago
      And Tailscale reports BackendState "Running" and Online false
      And <situation>
      When the connectivity watchdog runs with uptime 120 minutes
      Then the connectivity watchdog restarts "tailscaled.service"
      And the connectivity watchdog does not reboot

      Examples:
        | fault                                 | situation                                      |
        | has no default route                  | the worker has no default route                |
        | has a default route over a dead link  | the default route of the worker is "linkdown"  |
        | gets no answer from tailscaled        | Tailscale does not answer                      |

  Rule: Every reboot that did not help doubles the wait before the next one

    The count of them survives the reboot. The wait is a day at most.

    Scenario Outline: After <reboots> reboots in a row, a worker offline for <offline> minutes <verdict>
      Given the connectivity watchdog rebooted the worker <reboots> times in a row
      And a connectivity watchdog state from <offline> minutes ago
      And Tailscale does not answer
      When the connectivity watchdog runs with uptime 3000 minutes
      Then the connectivity watchdog <verdict>
      And the connectivity watchdog counts <counted> reboots in a row

      Examples:
        | reboots | offline | verdict            | counted |
        | 0       | 31      | reboots the worker | 1       |
        | 1       | 59      | does not reboot    | 1       |
        | 1       | 61      | reboots the worker | 2       |
        | 3       | 239     | does not reboot    | 3       |
        | 3       | 241     | reboots the worker | 4       |
        | 50      | 1439    | does not reboot    | 50      |
        | 50      | 1441    | reboots the worker | 51      |

    Scenario Outline: A worker that is <state> counts <counted> reboots after 3
      Only a worker that is online again was helped by its last reboot.
      Given the connectivity watchdog rebooted the worker 3 times in a row
      And Tailscale reports BackendState "<backend>" and Online <online>
      When the connectivity watchdog runs with uptime 120 minutes
      Then the connectivity watchdog takes no recovery action
      And the connectivity watchdog counts <counted> reboots in a row

      Examples:
        | state                                  | backend | online | counted |
        | online                                 | Running | true   | 0       |
        | not yet told its state after a boot    | NoState | false  | 3       |
        | cut off from the coordination server   | Running | false  | 3       |

    Scenario Outline: After <reboots> reboots in a row, a worker without a network for <offline> minutes <verdict>
      A fresh start of its network card did not help, so it is the router
      that is down. It still reboots once a day, in case it is not.
      Given the connectivity watchdog rebooted the worker <reboots> times in a row
      And a connectivity watchdog state from <offline> minutes ago
      And Tailscale reports BackendState "Running" and Online false
      And the worker has no default route
      When the connectivity watchdog runs with uptime 3000 minutes
      Then the connectivity watchdog <verdict>
      And the connectivity watchdog counts <counted> reboots in a row

      Examples:
        | reboots | offline | verdict            | counted |
        | 0       | 31      | reboots the worker | 1       |
        | 1       | 1439    | does not reboot    | 1       |
        | 1       | 1441    | reboots the worker | 2       |

    Scenario: A count that cannot be read starts again at none
      Given the count of reboots of the connectivity watchdog is unreadable
      And a connectivity watchdog state from 35 minutes ago
      And Tailscale does not answer
      When the connectivity watchdog runs with uptime 120 minutes
      Then the connectivity watchdog reboots the worker
      And the connectivity watchdog counts 1 reboots in a row
