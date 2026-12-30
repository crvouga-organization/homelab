Feature: Manager convergence retires the T3 desktops homelab staged
  Homelab once kept every T3 nightly as its own copy under
  ~/Applications/homelab, so Spotlight listed each one. The desktop now
  updates itself, so converge keeps one copy and removes the rest. A copy
  that runs is never moved or removed, and the login launcher is pointed at
  the copy that stays.

  @ansible @slow
  Scenario Outline: Converge keeps <kept> when <situation>
    Given the staged T3 desktops "0.1.19-nightly.20261228.6952", "0.1.19-nightly.20261229.6965" and "0.1.19-nightly.20261230.7032", staged in that order
    And the login launcher opens the staged copy of "0.1.19-nightly.20261228.6952"
    And <situation>
    When the staged desktop retirement runs in mode "apply"
    Then the only T3 desktop is <kept>
    And the login launcher now opens <kept>

    Examples:
      | situation                                                | kept                                           |
      | no T3 runs and none is installed elsewhere               | the newest staged copy, moved to ~/Applications |
      | the staged copy of "0.1.19-nightly.20261229.6965" runs   | the staged copy of "0.1.19-nightly.20261229.6965" |
      | T3 is installed in ~/Applications                         | the copy in ~/Applications                     |
      | T3 is installed in /Applications                          | the copy in /Applications                      |

  @ansible @slow
  Scenario: A preview leaves every staged desktop in place
    Given the staged T3 desktops "0.1.19-nightly.20261228.6952", "0.1.19-nightly.20261229.6965" and "0.1.19-nightly.20261230.7032", staged in that order
    And no T3 runs and none is installed elsewhere
    When the staged desktop retirement runs in mode "preview"
    Then all 3 staged desktops remain

  @ansible @slow
  Scenario: Something else in the staging directory stays
    Given the staged T3 desktops "0.1.19-nightly.20261230.7032", staged in that order
    And the staging directory also holds "notes.txt"
    And no T3 runs and none is installed elsewhere
    When the staged desktop retirement runs in mode "apply"
    Then the only T3 desktop is the newest staged copy, moved to ~/Applications
    And the staging directory still holds "notes.txt"
