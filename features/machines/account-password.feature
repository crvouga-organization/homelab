Feature: Every worker opens with the fleet's one password
  Root and the developer account of every worker have the same password, so
  one password opens any worker's console and sudo. Only its crypt(3) hash is
  stored, as the secret account-password-hash, and it reaches Ansible in a
  private variables file, never in a command line. SSH still accepts keys
  only. A fleet that stores no hash keeps root locked.
  worker:account-password measures it.

  Background:
    Given the developer account is "dev"

  Scenario: A fleet that stores no hash keeps root locked
    Given the fleet stores no account password hash
    When the account password of the worker is converged
    Then the account password check is skipped
    And 0 commands ran

  Scenario: A password stored in place of its hash never reaches a machine
    Given the fleet stores the account password hash "hunter2"
    When the account password of the worker is converged
    Then the check fails
    And the summary of the check contains "ACCOUNT_PASSWORD_HASH_INVALID"
    And 0 commands ran

  Scenario: Accounts that already have the password are left alone
    Given the fleet stores the account password hash "$6$saltsaltsalt$0123456789abcdefABCDEF./"
    And the command "sudo -n getent shadow root dev" prints root:$6$saltsaltsalt$0123456789abcdefABCDEF./:20000:0:99999:7:::\ndev:$6$saltsaltsalt$0123456789abcdefABCDEF./:20000:0:99999:7:::
    When the account password of the worker is converged
    Then the check passes
    And only these commands ran:
      | sudo -n getent shadow root dev |

  Scenario: An account with another password is given the fleet's, through a private file
    Given the fleet stores the account password hash "$6$saltsaltsalt$0123456789abcdefABCDEF./"
    And the command "sudo -n getent shadow root dev" answers in turn:
      | prints root:!*:20000:0:99999:7:::\ndev:$6$other$xyz:20000:0:99999:7:::                                                               |
      | prints root:$6$saltsaltsalt$0123456789abcdefABCDEF./:20000:0:99999:7:::\ndev:$6$saltsaltsalt$0123456789abcdefABCDEF./:20000:0:99999:7::: |
    And Ansible applies the account password playbook
    When the account password of the worker is converged
    Then the check passes
    And Ansible was given the hash for the accounts "root, dev" in its variables file
    And no command contains "$6$saltsaltsalt"

  Scenario: An account that keeps another password fails, naming it
    Given the fleet stores the account password hash "$6$saltsaltsalt$0123456789abcdefABCDEF./"
    And the command "sudo -n getent shadow root dev" prints root:!*:20000:0:99999:7:::\ndev:$6$saltsaltsalt$0123456789abcdefABCDEF./:20000:0:99999:7:::
    And Ansible applies the account password playbook
    When the account password of the worker is converged
    Then the check fails
    And the summary of the check contains "ACCOUNT_PASSWORD_DIFFERS: root."
