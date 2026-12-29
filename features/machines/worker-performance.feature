Feature: A worker applies and verifies performance, cooling and longevity tuning
  Workers run builds, language servers and remote agent scopes at high
  concurrency. Kernel limits, TCP BBR congestion control, open-file limits for
  system and user services, daily SSD TRIM and tested CPU policies that keep
  the hardware cool for a long life are declared and measured at runtime. Fan
  speeds and power limits stay with the firmware.

  Scenario: A container reports worker performance tuning as not applicable
    Given every command fails
    When the performance of a container worker is checked
    Then the check is "worker:performance"
    And the check is not applicable
    And 0 commands ran

  Rule: A non-container worker is measured against declared kernel, network, file-limit, TRIM and hardware policies

    Background:
      Given these commands answer:
        | command                                                                | answer                                                                                                                           |
        | /usr/sbin/sysctl -n fs.inotify.max_user_watches …                      | prints 1048576\n8192\n2097152\n1048576\n50\n5\n15\n1500\n3000\n16777216\n16777216\n8192\n16384\n4096\t131072\t16777216\n4096\t131072\t16777216\n0\n1\n3 |
        | test -f /proc/sys/kernel/sched_autogroup_enabled                       | succeeds                                                                                                                         |
        | cat /proc/sys/kernel/sched_autogroup_enabled                           | prints 0                                                                                                                         |
        | cat /proc/sys/net/ipv4/tcp_available_congestion_control                | prints reno cubic bbr                                                                                                            |
        | test -f /etc/sysctl.d/60-personal-fleet-bbr.conf                       | succeeds                                                                                                                         |
        | cat /proc/sys/net/ipv4/tcp_congestion_control                          | prints bbr                                                                                                                       |
        | cat /proc/sys/net/core/default_qdisc                                   | prints fq                                                                                                                        |
        | cat /etc/systemd/system.conf.d/61-personal-fleet-nofile.conf           | prints [Manager]\nDefaultLimitNOFILE=1048576                                                                                     |
        | cat /etc/systemd/user.conf.d/61-personal-fleet-nofile.conf             | prints [Manager]\nDefaultLimitNOFILE=1048576                                                                                     |
        | test -f /usr/lib/systemd/system/fstrim.timer                           | succeeds                                                                                                                         |
        | systemctl is-enabled fstrim.timer                                      | prints enabled                                                                                                                   |
        | systemctl is-active fstrim.timer                                       | prints active                                                                                                                    |
        | cat /sys/class/dmi/id/product_name                                     | prints Standard PC                                                                                                               |
        | cat /sys/devices/system/cpu/cpufreq/policy0/scaling_driver             | fails                                                                                                                            |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-longevity-gpu.py --inspect | prints not-applicable                                                                                                          |
        | test -x /usr/sbin/smartd                                               | fails                                                                                                                          |

    Scenario: A generic worker with all declared performance and longevity tuning passes
      When the performance of the worker is checked
      Then the check is "worker:performance"
      And the check passes

    Scenario: A kernel without sched_autogroup_enabled or TCP BBR still passes when other tuning matches
      Given these commands answer:
        | command                                                 | answer            |
        | test -f /proc/sys/kernel/sched_autogroup_enabled        | fails             |
        | cat /proc/sys/net/ipv4/tcp_available_congestion_control | prints reno cubic |
        | test -f /etc/sysctl.d/60-personal-fleet-bbr.conf        | fails             |
      When the performance of the worker is checked
      Then the check passes

    Scenario Outline: <fault> fails performance verification naming <finding>
      Given the command "<command>" <answer>
      When the performance of the worker is checked
      Then the check fails
      And the summary of the check contains "WORKER_PERFORMANCE_DRIFT"
      And the summary of the check contains "<finding>"
      And the remedy of the check contains "homelab converge"

      Examples:
        | fault                             | command                                                      | answer                                                                                                                           | finding                    |
        | Higher-priority sysctl override   | /usr/sbin/sysctl -n fs.inotify.max_user_watches …            | prints 524288\n8192\n2097152\n1048576\n50\n5\n15\n1500\n3000\n16777216\n16777216\n8192\n16384\n4096\t131072\t16777216\n4096\t131072\t16777216\n0\n1\n3 | sysctl-fs.inotify.max_user_watches |
        | Wrong vfs_cache_pressure          | /usr/sbin/sysctl -n fs.inotify.max_user_watches …            | prints 1048576\n8192\n2097152\n1048576\n100\n5\n15\n1500\n3000\n16777216\n16777216\n8192\n16384\n4096\t131072\t16777216\n4096\t131072\t16777216\n0\n1\n3 | sysctl-vm.vfs_cache_pressure |
        | TCP BBR not active                | cat /proc/sys/net/ipv4/tcp_congestion_control                | prints cubic                                                                                                                     | tcp-bbr                    |
        | Missing user nofile drop-in       | cat /etc/systemd/user.conf.d/61-personal-fleet-nofile.conf   | fails                                                                                                                            | nofile-user                |
        | Inactive SSD TRIM timer           | systemctl is-active fstrim.timer                             | fails printing inactive                                                                                                          | fstrim-timer               |

    Scenario: Tested AMD hardware passes when its unit, PPD mask and CPU adapter are converged
      Given these commands answer:
        | command                                                               | answer                    |
        | cat /sys/class/dmi/id/product_name                                    | prints MS-A2              |
        | cat /sys/devices/system/cpu/cpufreq/policy0/scaling_driver            | prints amd-pstate-epp     |
        | cat /proc/cpuinfo                                                     | prints AMD Ryzen 9 9955HX |
        | systemctl is-active homelab-quiet-amd.service                         | prints active             |
        | systemctl is-enabled homelab-quiet-amd.service                        | prints enabled            |
        | systemctl is-active power-profiles-daemon.service                     | fails printing inactive   |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-quiet-cpu.py amd --inspect | prints converged       |
      When the performance of the worker is checked
      Then the check passes

    Scenario Outline: Tested AMD hardware with <fault> fails naming <finding>
      Given these commands answer:
        | command                                                                  | answer                    |
        | cat /sys/class/dmi/id/product_name                                       | prints MS-A2              |
        | cat /sys/devices/system/cpu/cpufreq/policy0/scaling_driver               | prints amd-pstate-epp     |
        | cat /proc/cpuinfo                                                        | prints AMD Ryzen 9 9955HX |
        | systemctl is-active homelab-quiet-amd.service                            | prints active             |
        | systemctl is-enabled homelab-quiet-amd.service                           | prints enabled            |
        | systemctl is-active power-profiles-daemon.service                        | fails printing inactive   |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-quiet-cpu.py amd --inspect | prints converged          |
      And the command "<command>" <answer>
      When the performance of the worker is checked
      Then the check fails
      And the summary of the check contains "<finding>"

      Examples:
        | fault                   | command                                                                  | answer        | finding        |
        | CPU policy drift        | /usr/bin/python3 -I -B /usr/local/lib/homelab-quiet-cpu.py amd --inspect | prints drift  | amd-cpu-policy |
        | Competing PPD running   | systemctl is-active power-profiles-daemon.service                        | prints active | amd-ppd-active |

    Scenario: Tested Apple Silicon hardware passes when its unit and CPU policy are converged and fans are left to firmware
      Given these commands answer:
        | command                                                                    | answer                               |
        | cat /sys/class/dmi/id/product_name                                         | prints Mac14,13                      |
        | cat /sys/devices/system/cpu/cpufreq/policy0/scaling_driver                 | prints apple-cpufreq                 |
        | systemctl is-active homelab-quiet-apple.service                            | prints active                        |
        | systemctl is-enabled homelab-quiet-apple.service                           | prints enabled                       |
        | test -e /etc/modprobe.d/60-homelab-macsmc-fan.conf                         | fails                                |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-quiet-cpu.py apple --inspect | prints converged                     |
      When the performance of the worker is checked
      Then the check passes

    Scenario Outline: Tested Apple Silicon hardware with <fault> fails naming <finding>
      Given these commands answer:
        | command                                                                    | answer                               |
        | cat /sys/class/dmi/id/product_name                                         | prints Mac14,13                      |
        | cat /sys/devices/system/cpu/cpufreq/policy0/scaling_driver                 | prints apple-cpufreq                 |
        | systemctl is-active homelab-quiet-apple.service                            | prints active                        |
        | systemctl is-enabled homelab-quiet-apple.service                           | prints enabled                       |
        | test -e /etc/modprobe.d/60-homelab-macsmc-fan.conf                         | fails                                |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-quiet-cpu.py apple --inspect | prints converged                     |
      And the command "<command>" <answer>
      When the performance of the worker is checked
      Then the check fails
      And the summary of the check contains "<finding>"

      Examples:
        | fault                   | command                                                                    | answer                  | finding               |
        | Ordering cycle inactive | systemctl is-active homelab-quiet-apple.service                            | fails printing inactive | apple-cpu-unit        |
        | Fan override left over  | test -e /etc/modprobe.d/60-homelab-macsmc-fan.conf                         | succeeds                | apple-fan-override    |
        | Governor drift          | /usr/bin/python3 -I -B /usr/local/lib/homelab-quiet-cpu.py apple --inspect | prints drift            | apple-cpu-policy      |

    Scenario: Generic AMD hardware passes when its unit, PPD mask and CPU adapter are converged
      Given these commands answer:
        | command                                                                          | answer           |
        | cat /sys/class/dmi/id/product_name                                               | prints OtherBox  |
        | cat /sys/devices/system/cpu/cpufreq/policy0/scaling_driver                       | prints amd-pstate-epp |
        | systemctl is-active homelab-quiet-amd-generic.service                            | prints active    |
        | systemctl is-enabled homelab-quiet-amd-generic.service                           | prints enabled   |
        | systemctl is-active power-profiles-daemon.service                                | fails printing inactive |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-quiet-cpu.py amd-generic --inspect | prints converged |
      When the performance of the worker is checked
      Then the check passes

    Scenario: Active Intel pstate hardware passes when its unit, PPD mask and CPU adapter are converged
      Given these commands answer:
        | command                                                                    | answer           |
        | cat /sys/class/dmi/id/product_name                                         | prints OtherBox  |
        | cat /sys/devices/system/cpu/cpufreq/policy0/scaling_driver                 | prints intel_pstate |
        | cat /sys/devices/system/cpu/intel_pstate/status                            | prints active    |
        | systemctl is-active homelab-quiet-intel.service                            | prints active    |
        | systemctl is-enabled homelab-quiet-intel.service                           | prints enabled   |
        | systemctl is-active power-profiles-daemon.service                          | fails printing inactive |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-quiet-cpu.py intel --inspect | prints converged |
      When the performance of the worker is checked
      Then the check passes

    Scenario Outline: Active Intel pstate hardware with <fault> fails naming <finding>
      Given these commands answer:
        | command                                                                    | answer           |
        | cat /sys/class/dmi/id/product_name                                         | prints OtherBox  |
        | cat /sys/devices/system/cpu/cpufreq/policy0/scaling_driver                 | prints intel_pstate |
        | cat /sys/devices/system/cpu/intel_pstate/status                            | prints active    |
        | systemctl is-active homelab-quiet-intel.service                            | prints active    |
        | systemctl is-enabled homelab-quiet-intel.service                           | prints enabled   |
        | systemctl is-active power-profiles-daemon.service                          | fails printing inactive |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-quiet-cpu.py intel --inspect | prints converged |
      And the command "<command>" <answer>
      When the performance of the worker is checked
      Then the check fails
      And the summary of the check contains "<finding>"

      Examples:
        | fault                 | command                                                                    | answer        | finding          |
        | CPU policy drift      | /usr/bin/python3 -I -B /usr/local/lib/homelab-quiet-cpu.py intel --inspect | prints drift  | intel-cpu-policy |
        | Competing PPD running | systemctl is-active power-profiles-daemon.service                          | prints active | intel-ppd-active |

    Scenario: Controllable GPU power limits pass when unit and policy are converged
      Given these commands answer:
        | command                                                               | answer           |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-longevity-gpu.py --inspect | prints converged |
        | systemctl is-active homelab-longevity-gpu.service                     | prints active    |
        | systemctl is-enabled homelab-longevity-gpu.service                    | prints enabled   |
      When the performance of the worker is checked
      Then the check passes
      And the summary of the check contains "GPU power limit"

    Scenario Outline: Controllable GPU power limits with <fault> warn naming <finding>
      The GPU runs warmer, and the rest of the worker still takes deployments.
      Given these commands answer:
        | command                                                               | answer           |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-longevity-gpu.py --inspect | prints converged |
        | systemctl is-active homelab-longevity-gpu.service                     | prints active    |
        | systemctl is-enabled homelab-longevity-gpu.service                    | prints enabled   |
      And the command "<command>" <answer>
      When the performance of the worker is checked
      Then the check warns
      And the summary of the check contains "<finding>"

      Examples:
        | fault             | command                                                               | answer                  | finding          |
        | Missing GPU unit  | systemctl is-active homelab-longevity-gpu.service                     | fails printing inactive | gpu-power-unit   |
        | Power limit drift | /usr/bin/python3 -I -B /usr/local/lib/homelab-longevity-gpu.py --inspect | prints drift            | gpu-power-policy |

    Scenario: A GPU above its limit does not soften another finding
      Given these commands answer:
        | command                                                                  | answer                   |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-longevity-gpu.py --inspect | prints drift             |
        | systemctl is-active homelab-longevity-gpu.service                        | prints active            |
        | systemctl is-enabled homelab-longevity-gpu.service                       | prints enabled           |
        | systemctl is-enabled fstrim.timer                                        | fails printing disabled  |
      When the performance of the worker is checked
      Then the check fails
      And the summary of the check contains "fstrim-timer, gpu-power-policy"

    Scenario Outline: A GPU reported as "<fault>" has no limit to check
      The hardware health check reports it (features/machines/hardware-health.feature).
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-longevity-gpu.py --inspect" prints <fault>
      When the performance of the worker is checked
      Then the check passes

      Examples:
        | fault        |
        | missing      |
        | unresponsive |
        | needs-reset  |

    Scenario: Scheduled SMART self-tests pass when managed config and daemon are active
      Given these commands answer:
        | command                                         | answer                                                                                                                                                                     |
        | test -x /usr/sbin/smartd                        | succeeds                                                                                                                                                                   |
        | sudo -n /usr/sbin/smartctl --json=c --scan-open | prints {"devices":[{"name":"/dev/nvme0","protocol":"NVMe"}]}                                                                                                               |
        | cat /etc/smartd.conf                            | prints # Managed by homelab: periodic SMART self-tests for hardware longevity.\nDEVICESCAN -d removable -n standby -s (S/../../7/02\|L/../01/./03) -m root -M exec /usr/share/smartmontools/smartd-runner |
        | systemctl is-active smartmontools.service       | prints active                                                                                                                                                              |
        | systemctl is-enabled smartmontools.service      | prints enabled                                                                                                                                                             |
      When the performance of the worker is checked
      Then the check passes
      And the summary of the check contains "scheduled SMART self-tests"

    Scenario Outline: Scheduled SMART self-tests with <fault> fail naming <finding>
      Given these commands answer:
        | command                                         | answer                                                                                                                                                                     |
        | test -x /usr/sbin/smartd                        | succeeds                                                                                                                                                                   |
        | sudo -n /usr/sbin/smartctl --json=c --scan-open | prints {"devices":[{"name":"/dev/nvme0","protocol":"NVMe"}]}                                                                                                               |
        | cat /etc/smartd.conf                            | prints # Managed by homelab: periodic SMART self-tests for hardware longevity.\nDEVICESCAN -d removable -n standby -s (S/../../7/02\|L/../01/./03) -m root -M exec /usr/share/smartmontools/smartd-runner |
        | systemctl is-active smartmontools.service       | prints active                                                                                                                                                              |
        | systemctl is-enabled smartmontools.service      | prints enabled                                                                                                                                                             |
      And the command "<command>" <answer>
      When the performance of the worker is checked
      Then the check fails
      And the summary of the check contains "<finding>"

      Examples:
        | fault                   | command                                   | answer                                                                | finding        |
        | Drifted smartd config   | cat /etc/smartd.conf                      | prints DEVICESCAN -d removable -n standby                             | smartd-config  |
        | Inactive smartd service | systemctl is-active smartmontools.service | fails printing inactive                                               | smartd-service |

    Scenario: Non-zero smartctl scan exit status with valid JSON still enforces smartd config
      Given these commands answer:
        | command                                         | answer                                                                 |
        | test -x /usr/sbin/smartd                        | succeeds                                                               |
        | sudo -n /usr/sbin/smartctl --json=c --scan-open | fails printing {"devices":[{"name":"/dev/nvme0","protocol":"NVMe"}]}   |
        | cat /etc/smartd.conf                            | prints DEVICESCAN -d removable -n standby                              |
        | systemctl is-active smartmontools.service       | prints active                                                          |
        | systemctl is-enabled smartmontools.service      | prints enabled                                                         |
      When the performance of the worker is checked
      Then the check fails
      And the summary of the check contains "smartd-config"

    Scenario: Combined CPU, GPU and SMART longevity labels format as a comma list
      Given these commands answer:
        | command                                                                  | answer                                                                                                                                                                     |
        | cat /sys/class/dmi/id/product_name                                       | prints MS-A2                                                                                                                                                               |
        | cat /sys/devices/system/cpu/cpufreq/policy0/scaling_driver               | prints amd-pstate-epp                                                                                                                                                      |
        | cat /proc/cpuinfo                                                        | prints AMD Ryzen 9 9955HX                                                                                                                                                  |
        | systemctl is-active homelab-quiet-amd.service                            | prints active                                                                                                                                                              |
        | systemctl is-enabled homelab-quiet-amd.service                           | prints enabled                                                                                                                                                             |
        | systemctl is-active power-profiles-daemon.service                        | fails printing inactive                                                                                                                                                    |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-quiet-cpu.py amd --inspect | prints converged                                                                                                                                                           |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-longevity-gpu.py --inspect | prints converged                                                                                                                                                           |
        | systemctl is-active homelab-longevity-gpu.service                        | prints active                                                                                                                                                              |
        | systemctl is-enabled homelab-longevity-gpu.service                       | prints enabled                                                                                                                                                             |
        | test -x /usr/sbin/smartd                                                 | succeeds                                                                                                                                                                   |
        | sudo -n /usr/sbin/smartctl --json=c --scan-open                          | prints {"devices":[{"name":"/dev/nvme0","protocol":"NVMe"}]}                                                                                                               |
        | cat /etc/smartd.conf                                                     | prints # Managed by homelab: periodic SMART self-tests for hardware longevity.\nDEVICESCAN -d removable -n standby -s (S/../../7/02\|L/../01/./03) -m root -M exec /usr/share/smartmontools/smartd-runner |
        | systemctl is-active smartmontools.service                                | prints active                                                                                                                                                              |
        | systemctl is-enabled smartmontools.service                               | prints enabled                                                                                                                                                             |
      When the performance of the worker is checked
      Then the check passes
      And the summary of the check contains "AMD long-life CPU policy, GPU power limit and scheduled SMART self-tests"

    Scenario: A virtual worker verifies kernel limits without probing physical CPU or GPU controls
      Given these commands answer:
        | command                                                                  | answer        |
        | cat /sys/devices/system/cpu/cpufreq/policy0/scaling_driver               | prints amd-pstate-epp |
        | /usr/bin/python3 -I -B /usr/local/lib/homelab-longevity-gpu.py --inspect | prints drift  |
      When the performance of a virtual worker is checked
      Then the check passes
