Feature: A worker names the units that failed and the services that never stay up
  systemd starts a crashed service again and calls it active, however often
  that happens. One that crashed every half minute did so 8,000 times in three
  days before somebody read its journal. The other checks look at the units
  homelab depends on; this one looks at all of them, also at those of the user
  who runs the agents.

  Background:
    Given a worker that started 20 hours ago

  Scenario: Units that run, wait or have ended are no finding
    Given systemd lists these units of the worker:
      | unit              | state    | restarts | became active |
      | ssh.service       | active   | 0        | 20 hours ago  |
      | fstrim.timer      | active   |          | 20 hours ago  |
      | apt-daily.service | inactive | 0        | never         |
    And systemd lists these units of the user:
      | unit           | state  | restarts | became active |
      | t3code.service | active | 1        | 19 hours ago  |
    When the units of a physical worker are checked
    Then the check is "worker:units"
    And the check passes

  Scenario: Every unit that failed is named, with whose it is
    Given systemd lists these units of the worker:
      | unit           | state  | restarts | became active |
      | ssh.service    | active | 0        | 20 hours ago  |
      | docker.service | failed | 3        | 2 hours ago   |
      | data.mount     | failed |          | never         |
    And systemd lists these units of the user:
      | unit           | state  | restarts | became active |
      | backup.service | failed | 0        | never         |
    When the units of a physical worker are checked
    Then the check warns
    And the summary of the check is "WORKER_UNITS_FAILED (docker.service, data.mount, backup.service of the user)."
    And the remedy of the check contains "journalctl --unit NAME"

  Scenario: Only the first five are named
    Given systemd lists these units of the worker:
      | unit      | state  | restarts | became active |
      | a.service | failed | 0        | never         |
      | b.service | failed | 0        | never         |
      | c.service | failed | 0        | never         |
      | d.service | failed | 0        | never         |
      | e.service | failed | 0        | never         |
      | f.service | failed | 0        | never         |
      | g.service | failed | 0        | never         |
    When the units of a physical worker are checked
    Then the summary of the check is "WORKER_UNITS_FAILED (a.service, b.service, c.service, d.service, e.service and 2 more)."

  Rule: A service that restarted ten times has to stay up for an hour

    Scenario Outline: One that restarted <restarts> times and <now> <verdict>
      Given systemd lists these units of the user:
        | unit            | state   | restarts   | became active |
        | factory.service | <state> | <restarts> | <active>      |
      When the units of a physical worker are checked
      Then the check <verdict>
      And the summary of the check contains "<summary>"

      Examples:
        | now                           | restarts | state      | active         | verdict | summary                                                           |
        | waits for its next start      | 1880     | activating | 0 minutes ago  | warns   | WORKER_UNITS_RESTARTING (factory.service of the user, 1880 times) |
        | never came up                 | 10       | activating | never          | warns   | WORKER_UNITS_RESTARTING (factory.service of the user, 10 times)   |
        | has just come up again        | 10       | active     | 59 minutes ago | warns   | WORKER_UNITS_RESTARTING (factory.service of the user, 10 times)   |
        | has been up for an hour since | 300      | active     | 60 minutes ago | passes  | none restarts again and again                                     |
        | was stopped then              | 300      | inactive   | 5 minutes ago  | passes  | none restarts again and again                                     |
        | starts again                  | 9        | activating | 0 minutes ago  | passes  | none restarts again and again                                     |

    Scenario: One that gave up restarting has failed
      Given systemd lists these units of the worker:
        | unit            | state  | restarts | became active |
        | factory.service | failed | 50       | 3 minutes ago |
      When the units of a physical worker are checked
      Then the summary of the check is "WORKER_UNITS_FAILED (factory.service)."

  Rule: What nobody can repair here is not named

    Scenario: A unit that fails to show the verdict of another check is left to it
      Given systemd lists these units of the worker:
        | unit                           | state  | restarts | became active |
        | personal-t3-stability.service  | failed | 0        | never         |
        | homelab-longevity-gpu.service  | failed | 0        | never         |
        | homelab-fault@services.service | failed | 0        | never         |
      When the units of a physical worker are checked
      Then the check passes

    Scenario: The scope a program made for one command is left out
      T3 makes one for each agent it starts. One whose agent had ended before
      stays listed as failed until the next boot.
      Given systemd lists these units of the user:
        | unit                  | state  | restarts | became active |
        | t3code-codex-1a.scope | failed |          | never         |
      When the units of a physical worker are checked
      Then the check passes

  Rule: What systemd does not say is not taken for health

    Scenario: A user without an answer is reported beside what the worker says
      Given systemd lists these units of the worker:
        | unit           | state  | restarts | became active |
        | docker.service | failed | 0        | never         |
      And systemd does not list the units of the user
      When the units of a physical worker are checked
      Then the check warns
      And the summary of the check contains "WORKER_UNITS_FAILED (docker.service)"
      And the summary of the check contains "WORKER_UNITS_UNMEASURED"

    Scenario: A worker whose systemd does not answer is unmeasured
      Given systemd does not list the units of the worker
      When the units of a virtual worker are checked
      Then the check warns
      And the summary of the check is "WORKER_UNITS_UNMEASURED (systemd did not list every unit)."

    Scenario: A container is not asked
      When the units of a unsupported worker are checked
      Then the check is not applicable
      And 0 commands ran
