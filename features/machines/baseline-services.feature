Feature: A worker starts a service of its own that stopped
  A converge skips the baseline for up to a day while nothing it depends on
  changed (features/machines/ansible-receipts.feature). Each converge looks
  whether the services of the baseline run, and applies it when one does not.

  Background:
    Given a worker with containers, a UPS and development, whose services all run

  Scenario: The baseline is skipped while they all run
    When the worker looks whether its baseline still holds
    Then it does

  Scenario Outline: It is applied when <service> stopped
    Asked for several at once, systemctl says yes when one of them is active.
    Given the service "<service>" stopped
    When the worker looks whether its baseline still holds
    Then it does not

    Examples:
      | service                      |
      | ssh.service                  |
      | tailscaled.service           |
      | homelab-worker-pull.timer    |
      | docker.service               |
      | homelab-ups.timer            |
      | personal-worker-auth.timer   |
      | personal-worker-github.timer |

  Scenario Outline: A worker without <part> does not miss <service>
    Given the worker has no <part>
    And the service "<service>" stopped
    When the worker looks whether its baseline still holds
    Then it does

    Examples:
      | part        | service                      |
      | containers  | docker.service               |
      | UPS         | homelab-ups.timer            |
      | development | personal-worker-github.timer |
