# ␉ stands for a tab and ␊ for a line break.
Feature: Every worker is headless
  A worker boots to multi-user.target, runs no display manager and has none
  of the desktop a stock Ubuntu Desktop image brings, so a worker converged
  from a Desktop image ends like one converged from a Server image. Converge
  applies it (ansible/ubuntu/tasks/headless.yml): it removes the packages the
  worker policy names, then what nothing needs any more, so every worker keeps
  the same packages whatever image it came from. It keeps what is protected or
  pinned and refuses a removal that would take more. worker:headless measures
  it.

  Rule: The desktop removal never reaches what the worker runs on

    Scenario: The packages the policy removes are not the worker's own
      When the headless policy of the workers is read
      Then no package the headless policy removes is one homelab pins
      And no package the headless policy removes is protected
      And no package the headless policy keeps is one it removes
      And these packages are protected from the removal:
        | linux-image-generic       |
        | linux-asahi-arm           |
        | asahi-scripts             |
        | m1n1                      |
        | u-boot-asahi              |
        | linux-firmware-nvidia-graphics |
        | openssh-server            |
        | tailscale                 |
        | network-manager           |
        | netplan.io                |
        | cloud-init                |
        | gnome-keyring             |
        | systemd                   |
        | docker.io                 |
        | ubuntu-asahi              |
        | ubuntu-server             |

  Rule: worker:headless measures the boot target, the display manager and the desktop packages

    Scenario: A worker with no desktop is headless
      Given every command fails
      And the command "systemctl get-default" prints "multi-user.target␊"
      And the command "systemctl is-active display-manager.service" fails
      And the command "dpkg-query -W" prints "gdm3␉un ␊cups␉rc ␊"
      When the headless state of the worker is measured
      Then the check "worker:headless" passes

    Scenario Outline: A worker that keeps <what> is not headless
      Given every command fails
      And the command "systemctl get-default" prints "<target>␊"
      And the command "systemctl is-active display-manager.service" prints "<display>␊"
      And the command "dpkg-query -W" prints "<packages>"
      When the headless state of the worker is measured
      Then the check "worker:headless" fails
      And the summary of the check "worker:headless" mentions "WORKER_DESKTOP_PRESENT: <named>"
      And the remedy of the check "worker:headless" mentions "homelab converge"

      Examples:
        | what                   | target            | display  | packages                    | named                                                                        |
        | the graphical target   | graphical.target  | inactive | gdm3␉un ␊                   | boots to graphical.target.                                                   |
        | a running display      | multi-user.target | active   | gdm3␉un ␊                   | a display manager runs.                                                      |
        | desktop packages       | multi-user.target | inactive | gdm3␉ii ␊gnome-shell␉ii ␊   | desktop packages gdm3, gnome-shell.                                          |
        | the whole desktop      | graphical.target  | active   | ubuntu-desktop␉ii ␊         | boots to graphical.target; a display manager runs; desktop packages ubuntu-desktop. |

    Scenario: A worker that keeps packages nothing needs warns
      Given every command fails
      And the command "systemctl get-default" prints "multi-user.target␊"
      And the command "systemctl is-active display-manager.service" fails
      And the command "dpkg-query -W" prints "gdm3␉un ␊"
      And the command "apt-get --simulate -o Debug::NoLocking=1 autoremove --purge" prints "Remv gstreamer1.0-x [1.28]␊Purg libavahi-glib1 [0.8]␊"
      When the headless state of the worker is measured
      Then the check "worker:headless" warns
      And the summary of the check "worker:headless" mentions "WORKER_PACKAGES_UNNEEDED: 2 packages nothing needs (gstreamer1.0-x, libavahi-glib1)"
      And the remedy of the check "worker:headless" mentions "homelab converge"

    Scenario: A boot target that cannot be read is a warning
      Given every command fails
      When the headless state of the worker is measured
      Then the check "worker:headless" warns
