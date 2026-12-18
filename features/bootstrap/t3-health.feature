Feature: The watchdog keeps a worker's T3 up, responsive and on its installed release
  Every minute on a worker, for the T3 server (t3code-headless.service, a
  lingering user service nobody logs in to): a T3 that is stopped or failed
  is started. One
  that runs but whose local API has not answered for three checks in a row
  is restarted, since a hung server serves no turns. One that runs another
  release than the installed one, or has not loaded a staged policy, is
  restarted once it runs no agent turn, and at a deadline when it always
  runs one.

  Scenario: A stopped service has its start limit reset and is started
    A unit that hit its start limit would otherwise refuse every start.
    Given the T3 server is stopped
    And T3 does not answer its health check
    When the watchdog runs
    Then it exits with 0
    And it runs "systemctl --user reset-failed t3code-headless.service" before "systemctl --user start t3code-headless.service"

  Scenario: A healthy service is left alone
    Given the T3 server is running
    And T3 answers its health check
    When the watchdog runs
    Then it starts and restarts nothing

  Rule: An unresponsive service is restarted only after three failed checks

    Background:
      Given the T3 server is running
      But T3 does not answer its health check

    Scenario: A second failed check in a row restarts nothing
      Given the watchdog has run 1 time
      When the watchdog runs
      Then it has restarted nothing

    Scenario: The third failed check in a row restarts the service
      Given the watchdog has run 2 times
      When the watchdog runs
      Then it runs "systemctl --user reset-failed t3code-headless.service" before "systemctl --user restart t3code-headless.service"

  Rule: A hung T3 leaves a record of why, and a restart does not loop
    A restart destroys the hung process and its blocked system call, so the
    first failed check writes a snapshot. Each restart of an unresponsive T3
    makes the next one wait longer within the hour, so a persistent fault
    does not restart T3 every few minutes. Every decision is a line of the
    watchdog log, which worker:t3-stability reads.

    Background:
      Given the T3 server is running
      But T3 does not answer its health check

    Scenario: The first failed check writes a snapshot and says where
      When the watchdog runs
      Then a snapshot of the hung T3 was written
      And it says "T3_HANG_SNAPSHOT"
      And the watchdog log records a "probe" event

    Scenario: A restart is announced with its snapshot and logged
      Given the watchdog has run 2 times
      When the watchdog runs
      Then it says "T3 is unresponsive; restarting it (snapshot: "
      And the watchdog log records a "restarted" event

    Scenario: A second restart soon after the first waits
      Given the watchdog restarted T3 for being unresponsive 60 seconds ago
      And the watchdog has run 2 times
      When the watchdog runs
      Then it says "T3_RESTART_BACKOFF"
      And it has restarted nothing
      And the watchdog log records a "backoff" event

    Scenario: A restart long after the last one is not delayed
      Given the watchdog restarted T3 for being unresponsive 600 seconds ago
      And the watchdog has run 2 times
      When the watchdog runs
      Then it runs "systemctl --user restart t3code-headless.service"

  Rule: The watchdog only operates services that the fleet manages

    Scenario: The former upstream server keeps its sessions
      Given the former upstream T3 server is running
      And the T3 server is stopped
      When the watchdog runs
      Then it exits with 1
      And it says "T3_LEGACY_SERVER_RUNNING"
      And it does not run "systemctl --user disable --now t3code.service"
      And it starts and restarts nothing

  Rule: A restart that ends agent turns waits until T3 runs none

    Background:
      Given the T3 server is running

    Scenario: A T3 still running the previous release is restarted once it is idle
      Given T3 answers its health check as release "0.1.8"
      And the installed release is "0.1.9"
      And T3 runs no agent turn
      When the watchdog runs
      Then it runs "systemctl --user restart t3code-headless.service"

    Scenario: A T3 still running the previous release keeps its running turns
      Given T3 answers its health check as release "0.1.8"
      And the installed release is "0.1.9"
      And T3 runs an agent turn
      When the watchdog runs
      Then it exits with 0
      And it says "T3_RESTART_PENDING"
      And it has restarted nothing

    Scenario: A T3 that still runs another release after its restart is not restarted again
      Given T3 answers its health check as release "0.1.8"
      And the installed release is "0.1.9"
      And the watchdog has run 1 time
      When the watchdog runs
      Then it exits with 1
      And it says "T3_RUNNING_VERSION_MISMATCH"
      And it ran "systemctl --user restart t3code-headless.service" 1 times

    Scenario: A T3 on the installed release is left alone
      Given T3 answers its health check as release "0.1.9"
      And the installed release is "0.1.9"
      When the watchdog runs
      Then it starts and restarts nothing

    Scenario: A policy restart deferred while turns ran is applied once T3 is idle
      Given T3 answers its health check as release "0.1.9"
      And the installed release is "0.1.9"
      And a restart for the staged policy is pending
      And T3 runs no agent turn
      When the watchdog runs
      Then it runs "systemctl --user restart t3code-headless.service"
      And the pending restart is cleared

    Scenario: A policy restart stays pending while an agent turn runs
      Given T3 answers its health check as release "0.1.9"
      And the installed release is "0.1.9"
      And a restart for the staged policy is pending
      And T3 runs an agent turn
      When the watchdog runs
      Then it says "T3_RESTART_PENDING"
      And it has restarted nothing
      And the pending restart is kept

    Scenario: A restart of an unresponsive T3 applies the pending restart too
      A T3 that starts loads everything staged, so nothing is left pending.
      Given T3 does not answer its health check
      And a restart for the staged policy is pending
      And the watchdog has run 2 times
      When the watchdog runs
      Then it runs "systemctl --user restart t3code-headless.service"
      And the pending restart is cleared

  Rule: A worker that is never idle still converges: a pending restart is applied at its deadline
    A worker that runs agent turns without a gap would keep a restart
    pending for ever. T3 cannot be told to stop accepting turns, so the
    recovery service declares how long a restart is deferred at most
    (t3RestartMaxDeferralHours in the policy), counted from the time it was
    first deferred. At that deadline T3 is restarted although turns run:
    they end, and the watchdog says so.

    Background:
      Given the T3 server is running
      And T3 answers its health check as release "0.1.9"
      And the installed release is "0.1.9"
      And the recovery service defers a restart for 24 hours at most
      And T3 runs an agent turn

    Scenario: A restart pending for less than the deadline keeps the running turns
      Given a restart for the staged policy has been pending for 23 hours
      When the watchdog runs
      Then it exits with 0
      And it says "T3_RESTART_PENDING: agent turns are running; the staged policy has waited 23h 0m and loads at the first idle check, or 24 hours after it was first deferred."
      And it has restarted nothing
      And the pending restart is kept

    Scenario: A restart pending for as long as the deadline is applied although a turn runs
      Given a restart for the staged policy has been pending for 24 hours
      When the watchdog runs
      Then it says "T3_RESTART_DEADLINE: the staged policy has waited 24h 0m, the 24 hours a restart is deferred at most; restarting T3 although agent turns are running. They end."
      And it runs "systemctl --user reset-failed t3code-headless.service" before "systemctl --user restart t3code-headless.service"
      And the pending restart is cleared

    Scenario: A release that has waited as long as the deadline is restarted into, once
      Given T3 answers its health check as release "0.1.8"
      And a restart for the staged policy has been pending for 30 hours
      When the watchdog runs 2 times
      Then it says "T3_RUNNING_VERSION_MISMATCH"
      And it ran "systemctl --user restart t3code-headless.service" 1 times

    Scenario: The watchdog records the time when it is the first to defer a restart
      A release can wait with no record of a play: the deadline then counts
      from the first check that found the worker busy.
      Given T3 answers its health check as release "0.1.8"
      When the watchdog runs
      Then it says "T3_RESTART_PENDING: agent turns are running; release 0.1.9 has waited 0h 0m"
      And it has restarted nothing
      And the pending restart is kept

  Rule: A recovery service that declares no deadline never ends a turn
    The deadline is the policy's and reaches the watchdog through its unit:
    the script holds no number of its own.

    Scenario: A restart pending for days stays pending while a turn runs
      Given the T3 server is running
      And T3 answers its health check as release "0.1.9"
      And the installed release is "0.1.9"
      And a restart for the staged policy has been pending for 72 hours
      And T3 runs an agent turn
      When the watchdog runs
      Then it says "T3_RESTART_PENDING"
      And it has restarted nothing
      And the pending restart is kept

  Rule: The server needs nobody logged in

    Scenario: A killed server is started at the next check, with nobody logged in
      Given the T3 server is stopped
      And T3 does not answer its health check
      When the watchdog runs
      Then it exits with 0
      And it runs "systemctl --user reset-failed t3code-headless.service" before "systemctl --user start t3code-headless.service"
      And it does not run "sudo -n systemctl restart display-manager.service"
      And it does not run "systemctl --user is-active --quiet graphical-session.target"

  Rule: One recovery at a time

    Scenario: An overlapping recovery leaves the running one to finish
      Given another recovery holds the recovery lock
      When the watchdog runs
      Then it says "T3_RECOVERY_IN_PROGRESS"
      And it starts and restarts nothing
