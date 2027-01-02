Feature: Manager convergence retires the replaced monitoring job safely
  @ansible @slow
  Scenario Outline: The replacement must stay running while its predecessor is retired
    Given a legacy monitoring fixture whose replacement is "<replacement>"
    When the monitoring migration play runs in mode "<mode>"
    Then the monitoring migration "<outcome>" and leaves the legacy job "<legacy>"

    Examples:
      | replacement | mode    | outcome | legacy |
      | running     | preview | passes  | loaded |
      | running     | apply   | passes  | absent |
      | missing     | apply   | fails   | loaded |
      | waiting     | apply   | fails   | loaded |
      | changes     | apply   | fails   | absent |

  @ansible @slow
  Scenario Outline: A manager without the replaced job needs no replacement
    A fleet that no longer runs Beszel has neither job on its manager.

    Given a legacy monitoring fixture whose replacement is "<replacement>"
    But the legacy monitoring job was retired before
    When the monitoring migration play runs in mode "<mode>"
    Then the monitoring migration "passes" and leaves the legacy job "absent"

    Examples:
      | replacement | mode    |
      | missing     | preview |
      | missing     | apply   |
      | waiting     | apply   |
