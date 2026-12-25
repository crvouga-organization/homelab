Feature: A worker no longer selected for browser tests retires its managed builds

  @ansible @slow
  Scenario: Only versions marked by homelab are removed
    Given the worker holds these browser builds:
      | version | marker                                  |
      | 101.2   | Managed by homelab: headless Chromium  |
      | 102.0   |                                         |
      | 103.1   | Managed by someone else                 |
      | 104.3   | Managed by homelab: headless Chromium  |
    When browser cleanup runs twice
    Then the remaining browser builds are:
      | 102.0 |
      | 103.1 |
