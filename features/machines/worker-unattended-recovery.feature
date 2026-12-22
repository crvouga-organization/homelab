Feature: An unattended Ubuntu worker recovers without physical console access
  A worker that is plugged in must remain reachable and maintainable over SSH
  without anyone at a keyboard. Kernel panics, lockups and PID 1 hangs reboot
  automatically, through a hardware watchdog that is really armed, GRUB never
  blocks at a boot menu or interactive fsck shell, SSH and Tailscale are
  protected from the OOM killer, a connectivity watchdog restarts wedged
  networking or reboots after a prolonged outage, and Git flushes what it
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
        | cat /etc/default/grub.d/60-personal-fleet.cfg                                     | prints GRUB_TIMEOUT=3\nGRUB_RECORDFAIL_TIMEOUT=3\nGRUB_CMDLINE_LINUX="$GRUB_CMDLINE_LINUX fsck.repair=yes" |
        | systemctl is-active personal-fleet-connectivity-watchdog.timer                    | prints active                                                                                              |
        | test -r /usr/local/lib/personal-fleet/connectivity-watchdog.py                    | succeeds                                                                                                   |
        | systemctl show ssh.service --property=OOMScoreAdjust --value                      | prints -1000                                                                                               |
        | systemctl show tailscaled.service --property=OOMScoreAdjust --value               | prints -1000                                                                                               |
        | git config --file /etc/gitconfig --get core.fsync                                 | prints committed,index                                                                                     |
        | git config --file /etc/gitconfig --get core.fsyncMethod                           | prints batch                                                                                               |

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
        | connectivity watchdog | systemctl is-active personal-fleet-connectivity-watchdog.timer                | fails         | connectivity-watchdog     |
        | ssh OOM protection    | systemctl show ssh.service --property=OOMScoreAdjust --value                  | prints 0      | oom-protection-ssh        |
        | tailscaled OOM guard  | systemctl show tailscaled.service --property=OOMScoreAdjust --value           | prints 0      | oom-protection-tailscaled |
        | Git durable writes    | git config --file /etc/gitconfig --get core.fsync                             | fails         | git-durability            |
        | Git batch flushing    | git config --file /etc/gitconfig --get core.fsyncMethod                       | prints fsync  | git-durability            |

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

    Scenario: A count that cannot be read starts again at none
      Given the count of reboots of the connectivity watchdog is unreadable
      And a connectivity watchdog state from 35 minutes ago
      And Tailscale does not answer
      When the connectivity watchdog runs with uptime 120 minutes
      Then the connectivity watchdog reboots the worker
      And the connectivity watchdog counts 1 reboots in a row
