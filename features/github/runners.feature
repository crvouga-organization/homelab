Feature: Each worker runs a fixed number of Actions runners
  The count is configuration. Nothing measures load or picks a worker.
  A runner's name is the global namespace, the namespace, the machine
  and the index, joined by --.

  Scenario: A dry run names one runner on each worker and mints nothing
    Given the fleet declares 1 static runner under "example" named "homelab"
    When the static runners are planned
    Then the plan names "example--homelab--worker-one--1" on "worker-one"
    And the plan names "example--homelab--worker-two--1" on "worker-two"
    And the App key was not read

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

  Scenario: Runners that are already registered are started without the App key
    Given the fleet declares 1 static runner under "example" named "homelab"
    When the static runners are already running
    Then the App key was not read
    And the helper's stdin does not contain "REGSECRETVALUE"
    And the helper ran

  Scenario: One failing worker does not stop the remaining workers from being ensured
    Given the fleet declares 1 static runner under "example" named "homelab"
    When the static runners are ensured with "worker-one" unreachable and registration returns "REGSECRETVALUE"
    Then the report records "worker-two" as ensured
    And the report records "worker-one" as failed with "RUNNER_APPLY_FAILED"
    And the report does not contain "REGSECRETVALUE"

  Scenario: Worker health check passes when every declared runner service is active, enabled and restarts unconditionally
    Given the fleet declares 2 static runners under "example" named "homelab"
    When the worker runner health check runs with all units active, enabled and restarting
    Then the worker runner health check passes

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
