Feature: An idle worker reboots itself to finish its updates
  Updates install by themselves, and kernel and library updates apply after a
  reboot. A worker is cattle: nobody should have to reboot it. A reboot ends
  every running agent turn, so a worker reboots itself only while it is idle,
  and otherwise waits for the next look. These scenarios run the installed
  script on files of their own, with a stand-in for the reboot command.

  Background:
    Given the worker needs a reboot to finish an update
    And the worker has been up for 600 minutes

  Scenario: An idle worker with a reboot pending reboots
    Given T3 keeps its runs in a database
    And T3 recorded an agent turn that completed 120 minutes ago
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker reboots
    And the idle reboot says "rebooting"

  Scenario: A worker that never ran T3 has no turn to end
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker reboots

  Scenario: A worker running an agent turn waits
    Given T3 keeps its runs in a database
    And T3 recorded an agent turn that is still running 5 minutes ago
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "an agent turn is running"

  Scenario: A worker whose last agent turn ended a moment ago waits
    A person may be about to send the next message to that session.
    Given T3 keeps its runs in a database
    And T3 recorded an agent turn that completed 10 minutes ago
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "an agent turn was active 10 minutes ago"

  Scenario: A worker that cannot tell whether a turn runs counts as busy
    A reboot never ends a turn on a guess.
    Given T3's database holds no table of runs
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "T3 could not say whether an agent turn runs"

  Scenario: A worker that has only just started waits
    That is what keeps a worker that asks for a reboot again from rebooting in a loop.
    Given the worker has been up for 20 minutes
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "up 20 minutes, waiting for 60"

  Scenario: A worker in the middle of an upgrade waits
    An upgrade is never cut off.
    Given the package manager is busy
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "the package manager is busy"

  Scenario: A worker running a fleet operation waits
    A converge or pull reconciliation is never cut off by an idle reboot.
    Given a fleet operation holds its lock
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "a fleet operation is running"

  Scenario: A worker running a CI job waits
    A job that is cut off fails, and somebody has to start it again.
    Given a GitHub runner runs a job
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "waiting for Runner.Worker"

  Scenario: A runner without a job holds no reboot back
    Given a GitHub runner waits for a job
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker reboots

  Rule: A reboot has a deadline of 7 days, and ending agent turns then is the owner's decision

    A turn left running, or a T3 database the worker cannot read, counts as
    busy for good, and the updates would never apply.

    Background:
      Given T3 keeps its runs in a database
      And T3 recorded an agent turn that is still running 5 minutes ago

    Scenario: Without the owner's decision an overdue worker still waits, and says what for
      Given the worker has needed a reboot for 8 days
      When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
      Then the worker is not rebooted
      And the idle reboot says "updates.rebootWhileBusy in fleet.json decides"

    Scenario: With it, an overdue worker reboots although an agent turn runs
      Given the worker has needed a reboot for 8 days
      And the fleet lets an overdue worker reboot while busy
      When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
      Then the worker reboots
      And the idle reboot says "past its deadline"

    Scenario: Before the deadline a worker that may reboot while busy waits
      Given the worker has needed a reboot for 6 days
      And the fleet lets an overdue worker reboot while busy
      When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
      Then the worker is not rebooted
      And the idle reboot says "an agent turn is running"

    Scenario: A further update does not start the deadline again
      Given the worker has needed a reboot for 8 days
      And another update asked for the same reboot just now
      And the fleet lets an overdue worker reboot while busy
      When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
      Then the worker reboots

    Scenario: A reboot that is no longer pending takes its deadline with it
      Given the worker has needed a reboot for 8 days
      And no reboot is pending any more
      When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
      Then the worker is not rebooted
      And when the reboot became required is forgotten

    Scenario Outline: An overdue worker still waits while <reason>
      The deadline ends agent turns, never an upgrade, a fleet operation or a CI job.
      Given the worker has needed a reboot for 8 days
      And the fleet lets an overdue worker reboot while busy
      And <situation>
      When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
      Then the worker is not rebooted
      And the idle reboot says "<reason>"

      Examples:
        | situation                             | reason                       |
        | the package manager is busy           | the package manager is busy  |
        | a fleet operation holds its lock      | a fleet operation is running |
        | a GitHub runner runs a job            | waiting for Runner.Worker    |
        | the worker has been up for 20 minutes | up 20 minutes                |

  Rule: Missing hardware asks for a reboot too, and is no reason to end an agent turn

    After a power cut an external GPU can get its power later than the worker.
    A reboot then finds it (ansible/ubuntu/longevity-gpu.py asks for one, once).

    Background:
      Given no reboot is pending any more
      And a missing GPU asked for a reboot 30 days ago

    Scenario: An idle worker reboots for it
      When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
      Then the worker reboots

    Scenario: A worker that is never idle keeps waiting
      Given T3 keeps its runs in a database
      And T3 recorded an agent turn that is still running 5 minutes ago
      And the fleet lets an overdue worker reboot while busy
      When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
      Then the worker is not rebooted
      And the idle reboot says "an agent turn is running"
