Feature: Each CI worker runs a fixed number of Actions runners
  The count is configuration. Nothing measures load or picks a worker.
  A runner's name is the global namespace, the namespace, the machine
  and the index, joined by --.

  Scenario: A dry run names one runner on each worker and mints nothing
    Given the fleet declares 1 static runner under "example" named "homelab"
    When the static runners are planned
    Then the plan names "example--homelab--worker-one--1" on "worker-one"
    And the plan names "example--homelab--worker-two--1" on "worker-two"
    And the App key was not read

  Scenario: A CI assignment does not spill onto an inference worker
    Given the fleet declares 1 static runner under "example" named "homelab"
    And the only workload of "worker-one" is "inference"
    And the only workload of "worker-two" is "ci"
    When the static runners are planned
    Then no runner is assigned to "worker-one"
    And the plan names "example--homelab--worker-two--1" on "worker-two"

  Scenario: Without an eligible worker, registration needs no GitHub access or SSH
    Given the fleet declares 1 static runner under "example" named "homelab"
    And the only workload of "worker-one" is "inference"
    And the only workload of "worker-two" is "development"
    When the static runners are ensured and registration returns "REGSECRETVALUE"
    Then no runner is assigned to "worker-one"
    And no runner is assigned to "worker-two"
    And the App key was not read
    And the runner helper was not called
    And the manager requested no registration token

  Scenario: Health does not require a runner on a worker excluded from CI
    Given the fleet declares 1 static runner under "example" named "homelab"
    And the only workload of "worker-one" is "infrastructure"
    When the runner health check runs on "worker-one"
    Then there is no runner health check

  Scenario: Two runners on a worker are numbered from 1
    Given the fleet declares 2 static runners under "example" named "homelab"
    When the static runners are planned
    Then the plan names "example--homelab--worker-one--1" on "worker-one"
    And the plan names "example--homelab--worker-one--2" on "worker-one"

  Scenario: Ensuring a worker sends the registration token on the helper's stdin and the report omits it
    Given the fleet declares 1 static runner under "example" named "homelab"
    When the static runners are ensured and registration returns "REGSECRETVALUE"
    Then the helper's stdin contains "REGSECRETVALUE"
    And the helper's stdin does not contain "APPKEYVALUE"
    And the report does not contain "REGSECRETVALUE"
    And the report does not contain "APPKEYVALUE"
    And the helper command does not contain "REGSECRETVALUE"
    And the helper command does not contain "APPKEYVALUE"
    And the helper ran
    And the App key was read

  Scenario: Runners that are already registered are started without a registration token
    Given the fleet declares 1 static runner under "example" named "homelab"
    When the static runners are already running
    Then the helper's stdin does not contain "REGSECRETVALUE"
    And the helper ran

  Scenario: One failing worker does not stop the remaining workers from being ensured
    Given the fleet declares 1 static runner under "example" named "homelab"
    When the static runners are ensured with "worker-one" unreachable and registration returns "REGSECRETVALUE"
    Then the report records "worker-two" as ensured
    And the report records "worker-one" as failed with "RUNNER_APPLY_FAILED"
    And the report does not contain "REGSECRETVALUE"

  Scenario: Worker health check passes when every declared runner service is active, enabled and restarts unconditionally
    Given the fleet declares 2 static runners under "example" named "homelab"
    When the worker runner health check runs with all units active, enabled and restarting in "homelabci.slice"
    Then the worker runner health check passes

  Scenario: An active runner outside the shared CI budget fails its check
    Given the fleet declares 1 static runner under "example" named "homelab"
    When the worker runner health check runs with all units active, enabled and restarting in "system.slice"
    Then the worker runner health check fails with "outside-ci-slice"

  Scenario: Worker health check fails when a declared runner service is not enabled for boot
    Given the fleet declares 1 static runner under "example" named "homelab"
    When the worker runner health check runs with unit 1 active but not enabled
    Then the worker runner health check fails with "RUNNER_UNIT_UNHEALTHY"

  Scenario: The runner systemd template starts after network online, restarts forever, cleans up its cgroup and survives reboot
    Then the runner systemd unit declares "After=network-online.target"
    And the runner systemd unit declares "Wants=network-online.target"
    And the runner systemd unit declares "StartLimitIntervalSec=0"
    And the runner systemd unit declares "Restart=always"
    And the runner systemd unit declares "KillMode=mixed"
    And the runner systemd unit declares "WantedBy=multi-user.target"

  Scenario: All CI jobs share a memory limit and yield CPU and I/O to interactive work
    Then the runner systemd unit declares "Slice=homelabci.slice"
    And the runner systemd unit declares "Nice=10"
    And the shared CI slice declares "CPUWeight=10"
    And the shared CI slice declares "IOWeight=10"
    And the shared CI slice declares "MemoryHigh=35%"
    And the shared CI slice declares "MemoryMax=45%"
    And the shared CI slice declares "MemorySwapMax=0"

  Scenario: A public repository gets a dedicated group restricted from its first moment
    Given the fleet declares 1 static runner under "example" named "homelab"
    And the runner repository is public
    And GitHub reports the runner group as "missing"
    When the static runners are already running
    Then the manager created the group for only "example-org/homelab/.github/workflows/runners.yml@refs/heads/main" in public repository 99
    And the manager requested "write" access to runners
    And the helper ran

  Scenario: A group that already matches needs no edits
    Given the fleet declares 1 static runner under "example" named "homelab"
    When the static runners are already running
    Then the manager made no group changes
    And the manager requested no registration token
    And the helper ran

  Scenario Outline: A manager check detects widened access without editing the group
    Given the fleet declares 1 static runner under "example" named "homelab"
    And GitHub reports the runner group as "<state>"
    When the manager checks runner group access
    Then runner group access fails with "<code>"
    And the manager requested "read" access to runners
    And the manager made no group changes

    Examples:
      | state                    | code                       |
      | all workflows            | RUNNERS_GROUP_WIDE         |
      | another branch           | RUNNERS_GROUP_WIDE         |
      | extra workflow           | RUNNERS_GROUP_WIDE         |
      | accepts public jobs      | RUNNERS_GROUP_WIDE         |
      | extra repository         | RUNNERS_GROUP_REPOSITORIES |
      | registered elsewhere     | RUNNERS_GROUP_MEMBERSHIP   |

  Scenario: A widened group is restricted before the repository selection is applied
    Given the fleet declares 1 static runner under "example" named "homelab"
    And GitHub reports the runner group as "all repositories"
    When the static runners are already running
    Then the manager restricted the group to "example-org/homelab/.github/workflows/runners.yml@refs/heads/main" before selecting private repository 99
    And the helper ran

  Scenario Outline: Uncertain access prevents changes and runner startup
    Given the fleet declares 1 static runner under "example" named "homelab"
    And GitHub reports the runner group as "<state>"
    When the static runners are already running
    Then registration fails with "RUNNERS_GROUP_UNREADABLE"
    And the manager made no group changes
    And the runner helper was not called
    And the manager requested no registration token

    Examples:
      | state                    |
      | forbidden                |
      | partial list             |
      | ambiguous                |
      | inherited                |
      | default                  |
      | read only                |
      | unknown repository       |
      | renamed repository       |
      | unavailable selection    |

  Scenario: A write that succeeds but leaves access too broad cannot start runners
    Given the fleet declares 1 static runner under "example" named "homelab"
    And GitHub reports the runner group as "ignored update"
    When the static runners are already running
    Then registration fails with "RUNNERS_GROUP_WIDE"
    And the runner helper was not called
    And the manager requested no registration token

  Scenario: Even an existing runner needs verified group access before startup
    Given the fleet declares 1 static runner under "example" named "homelab"
    And the manager has no runner App key
    When the static runners are already running
    Then registration fails with "GITHUB_RUNNERS_KEY_MISSING"
    And the runner helper was not called
    And the manager requested no registration token

  Scenario: Restore an idle runner moved out of the dedicated group without replacing its peers
    Given the fleet declares 1 static runner under "example" named "homelab"
    And GitHub reports the runner group as "registered elsewhere"
    When the static runners are already running
    Then only registration 21 moved to group 7
    And the helper ran

  Scenario: A job in progress blocks an automatic group move
    Given the fleet declares 1 static runner under "example" named "homelab"
    And GitHub reports the runner group as "busy elsewhere"
    When the static runners are already running
    Then registration fails with "RUNNERS_GROUP_MEMBERSHIP"
    And the manager made no group changes
    And the runner helper was not called

  Scenario: A group that stayed unrestricted cannot be given new repositories
    Given the fleet declares 1 static runner under "example" named "homelab"
    And GitHub reports the runner group as "ignored restrictions"
    When the static runners are already running
    Then registration fails with "RUNNERS_GROUP_ACCESS"
    And the repository selection was left alone
    And the runner helper was not called
