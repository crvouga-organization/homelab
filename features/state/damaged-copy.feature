Feature: A damaged local copy never stops the command that replaces it
  The manager's database is a disposable copy of the bucket's. When SQLite
  can no longer read it, a command that can take the bucket's version does,
  and nobody has to find and delete the file by hand. Nothing damaged is ever
  uploaded.

  Rule: Outside a project, the commands that repair the copy still find the bucket
    The configuration is in the damaged database too, so there is none to
    read; the bucket's address is the one saved on this machine.

    Background:
      Given the process is passed no fleet.json of its own
      And the operator ran "state --init --directory $BUCKET" on the manager
      And the operator ran "state --import $EXAMPLE" on the manager
      And the process is the homelab CLI

    Scenario Outline: "<command>" repairs a database that was <damage>
      Given the local database of the manager was <damage>
      When the operator runs "<command>" on the manager
      Then the report includes:
        """
        { "standing": "in-sync" }
        """
      And the command exits 0
      And the fleet state of the manager holds a configuration

      Examples:
        | damage      | command               |
        | overwritten | state --restore       |
        | overwritten | state --restore --yes |
        | overwritten | state --push          |
        | overwritten | state --init          |
        | cut short   | state --restore       |

    Scenario: The status sends the operator to the command that works
      Given the local database of the manager was overwritten
      When the operator runs "state" on the manager
      Then it is refused with "state --restore"

    Scenario: The homelab program itself gets as far as looking for a bucket
      Given the local database of the manager was overwritten
      When the homelab program is started there, outside a project and with no bucket saved, with "state --restore"
      Then the program prints "No bucket is configured"

  Rule: A converge starts from the bucket's version when its own copy is damaged

    Background:
      Given managers "a" and "b" replicate to one bucket
      And manager "a" changed the configuration to "one"
      And the local database of manager "a" was overwritten

    Scenario: The refresh before a converge replaces the copy
      When manager "a" refreshes its copy
      Then the refresh reports "in-sync" and a replaced copy
      And the fleet state of manager "a" holds the configuration "one"

    Scenario: A change is made on top of the bucket's version
      When manager "a" changes the roster to "a roster"
      Then it reports "in-sync"
      And the fleet state of manager "a" holds the configuration "one"
      And the fleet state of manager "a" holds the roster "a roster"

    Scenario: With nothing to replace it, the damage is said and the file is left
      Given the bucket stopped answering
      When manager "a" refreshes its copy
      Then it is refused with "The fleet state database cannot be read"

  Rule: A damaged copy is never uploaded

    Scenario: A copy with a damaged document and a readable version stays off the bucket
      Given managers "a" and "b" replicate to one bucket
      And manager "a" changed the configuration to "one"
      And the bucket stopped answering
      And manager "a" changed the configuration to "two"
      And the bucket answered again
      And the documents in manager "a" were damaged but the version is readable
      And uploads to the bucket are counted from now on
      When manager "a" pushes its changes
      Then it is refused with "The fleet state database cannot be read"
      And nothing was uploaded to the bucket

  Rule: When the bucket's version is damaged too, only a person says nobody else is manager
    The lease that names the other manager is in neither copy.

    Background:
      Given managers "a" and "b" replicate to one bucket
      And managers "a" and "b" are told apart by the manager lease
      And manager "a" changed the configuration to "good"
      And the time was noted
      And manager "a" changed the configuration to "later"
      And the bucket's latest version was cut short
      And the local database of manager "a" was overwritten

    Scenario: The earlier version is not restored over an unknown manager
      When manager "a" restores the version the bucket held at the noted time
      Then it is refused with "Repeat with --take-over"

    Scenario: Told to take over, it is restored
      Given manager "a" takes over the manager lease
      When manager "a" restores the version the bucket held at the noted time
      Then it reports "in-sync"
      And the fleet state of manager "a" holds the configuration "good"
