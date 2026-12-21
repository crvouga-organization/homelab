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
        | /usr/sbin/sysctl -n fs.inotify.max_user_watches …                      | prints 1048576\n8192\n2097152\n1048576\n50\n5\n15\n1500\n12000\n16777216\n16777216\n8192\n16384\n4096\t131072\t16777216\n4096\t131072\t16777216\n0\n1\n3 |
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
        | Higher-priority sysctl override   | /usr/sbin/sysctl -n fs.inotify.max_user_watches …            | prints 524288\n8192\n2097152\n1048576\n50\n5\n15\n1500\n12000\n16777216\n16777216\n8192\n16384\n4096\t131072\t16777216\n4096\t131072\t16777216\n0\n1\n3 | sysctl-fs.inotify.max_user_watches |
        | Wrong vfs_cache_pressure          | /usr/sbin/sysctl -n fs.inotify.max_user_watches …            | prints 1048576\n8192\n2097152\n1048576\n100\n5\n15\n1500\n12000\n16777216\n16777216\n8192\n16384\n4096\t131072\t16777216\n4096\t131072\t16777216\n0\n1\n3 | sysctl-vm.vfs_cache_pressure |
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
