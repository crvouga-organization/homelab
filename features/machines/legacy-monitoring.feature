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
