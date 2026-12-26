Feature: The manager runs the T3 release the workers run
  The manager and workers follow the same nightly channel. The fleet checks
  upstream digests and controls restarts while the in-app updater stays off.

  Scenario Outline: The nightly server archive for <platform> <architecture> is <file>
    When the nightly T3 archive for <platform> <architecture> is resolved
    Then it is the file "<file>" with a SHA-256 digest from the release

    Examples:
      | platform | architecture | file                                 |
      | linux    | x64          | t3-<nightly>-linux-x64.tar.gz    |
      | linux    | arm64        | t3-<nightly>-linux-arm64.tar.gz  |
      | darwin   | arm64        | t3-<nightly>-darwin-arm64.tar.gz |

  Scenario: No T3 is published for a Mac on Intel
    Upstream publishes no server archive for it.
    When the nightly T3 archive for darwin x64 is resolved
    Then no archive is available

  Rule: Every machine reports the version it runs
    `<nightly>` stands for the verified nightly in the tool cache.

    Scenario Outline: The manager running <running> <outcome>
      Given the running desktop on the manager reports "<running>"
      When the T3 desktop of the manager is checked
      Then the check "t3:version" <outcome>

      Examples:
        | running                     | outcome                           |
        | <nightly>                    | passes                            |
        | 0.1.9-nightly.20261111.4501 | warns with "T3_VERSION_SKEW"      |
        |                             | warns with "T3_VERSION_UNKNOWN"   |

    Scenario: A sync switches the running manager to its verified desktop
      Given the running desktop on the manager reports "0.1.9-nightly.20261111.4501"
      And the managed desktop is absent until its play succeeds
      And this converge is running outside the desktop
      And the activation play opens the verified desktop
      When the T3 desktop of the manager is applied
      Then the check "t3:desktop-installed" passes
      And the check "t3:version" passes

    Scenario: A scheduled sync queues activation after active turns finish
      The durable activation job waits for converge and active turns, then
      opens the verified desktop and verifies the running server.
      Given the running desktop on the manager reports "0.1.9-nightly.20261111.4501"
      And the managed desktop is absent until its play succeeds
      And this converge is running outside the desktop
      And this converge was started by the schedule
      And the activation play hands the restart off
      When the T3 desktop of the manager is applied
      Then the check "t3:desktop-installed" passes
      And the check "t3:version" warns with "T3_DESKTOP_ACTIVATION_SCHEDULED"

    Scenario: A sync of the pinned release leaves the running desktop alone
      Given the running desktop on the manager reports "<nightly>" from another installation
      When the T3 desktop of the manager is applied
      Then the check "t3:version" warns with "T3 on the manager runs <nightly> from another installation."
      And the playbook "ansible/macos/t3-activate.yml" was not run

    Scenario: A sync started inside the desktop hands the restart off
      Given the running desktop on the manager reports "0.1.9-nightly.20261111.4501"
      And the managed desktop is absent until its play succeeds
      And this converge is running inside the desktop
      And the activation play hands the restart off
      When the T3 desktop of the manager is applied
      Then the check "t3:desktop-installed" passes
      And the check "t3:version" warns with "T3_DESKTOP_ACTIVATION_SCHEDULED"

    @t3-desktop @slow
    Scenario: macOS verifies the published desktop and a repeat sync reuses it
      Given the pinned macOS desktop has been staged in a temporary directory
      When the manager applies the same macOS desktop again
      Then the check "t3:desktop-installed" passes
      And macOS verified the installed app again without running the installer

    Scenario Outline: Launch Services reports <count> copies of the managed app
      Given Launch Services returns the application count "<count>" as text
      When the T3 desktop of the manager is checked
      Then the check "t3:version" <outcome>

      Examples:
        | count | outcome                         |
        | 0     | warns with "T3_VERSION_UNKNOWN" |
        | 1     | passes                          |
        | 2     | warns with "T3_VERSION_UNKNOWN" |

    Scenario Outline: The live worker server reports its release over SSH
      Given the worker server answers the environment query with '<response>'
      When the T3 version of the worker "worker-one" is checked
      Then the check "t3:version" <outcome>

      Examples:
        | response                      | outcome                         |
        | {"serverVersion":"<nightly>"}  | passes                          |
        | {"serverVersion":"0.1.0"}     | warns with "T3_VERSION_SKEW"    |
        | {}                            | warns with "T3_VERSION_UNKNOWN" |
        | malformed                     | warns with "T3_VERSION_UNKNOWN" |
        | unreachable                   | warns with "T3_VERSION_UNKNOWN" |

    Scenario Outline: A worker that pulls a deployment compares its own server with the pin
      Given the local worker server answers the environment query with '<response>'
      When the worker "worker-one" checks its own T3 version
      Then the check "t3:version" <outcome>

      Examples:
        | response                      | outcome                         |
        | {"serverVersion":"<nightly>"}  | passes                          |
        | {"serverVersion":"0.1.0"}     | warns with "T3_VERSION_SKEW"    |
        | unreachable                   | warns with "T3_VERSION_UNKNOWN" |

  Rule: T3 on the manager does not update itself

    Scenario Outline: A policy with updates <mode> <outcome>
      Given the T3 administrator policy on the manager is:
        """
        <policy>
        """
      When the T3 updater of the manager is checked
      Then the check "t3:updates" <outcome>

      Examples:
        | mode           | policy                                           | outcome                             |
        | off            | { "limits": { "updates": { "mode": "off" } } }   | passes                              |
        | on             | { "limits": { "updates": { "mode": "auto" } } }  | fails with "T3_UPDATES_UNMANAGED"   |
        | not configured | {}                                               | fails with "T3_UPDATES_UNMANAGED"   |

    Scenario: The manager's playbook stages the workers' policy where T3 on macOS reads it
      When the manager's T3 playbook is read
      Then it installs "../ubuntu/t3/policy.json" at "/Library/Application Support/T3Code/policy.json"
      And it records the ownership marker "ansible/ubuntu/t3/policy.json"
      And "ansible/macos/manager-privilege.yml" imports it

  Rule: Updates follow upstream independently of the homelab release
    Scenario Outline: Only complete nightlies can advance the fleet
      Given the upstream T3 feed lists "<tags>" with "<assets>" release assets
      When the machine checks for a newer nightly
      Then the selected T3 release is "<result>" after <requests> metadata requests

      Examples:
        | tags                                                                  | assets     | result                       | requests |
        | v0.2.0,v0.2.1-preview.1,v0.2.1-nightly.20261201.100                    | complete   | 0.2.1-nightly.20261201.100   | 1        |
        | v0.2.1-nightly.20261201.100                                           | incomplete | refused                      | 1        |
        | v0.1.10-nightly.20261111.4544                                         | complete   | 0.1.10-nightly.20261111.4544 | 0        |
        | v0.1.10-nightly.20261111.999                                          | complete   | 0.1.10-nightly.20261111.4544 | 0        |
        | v0.1.10-nightly.20261111.999,v0.1.11-nightly.20261201.100             | complete   | 0.1.11-nightly.20261201.100  | 1        |
        | v0.1.11-nightly.20261201.100,v0.1.12-nightly.20261202.200             | complete   | 0.1.12-nightly.20261202.200  | 1        |
        | v0.2.0                                                                | complete   | refused                      | 0        |

    Scenario: The scheduled update stages a new server without forcing busy turns to stop
      Given the worker unit uses T3 "0.1.9-nightly.20261111.4501"
      When the scheduled worker update runs
      Then the headless installer receives the verified nightly with busy restarts disabled

    Scenario: The scheduled update leaves an up-to-date worker alone
      Given the worker unit uses T3 "<nightly>"
      When the scheduled worker update runs
      Then only the installed worker release was read
