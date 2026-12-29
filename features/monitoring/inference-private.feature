@agent-box @slow
Feature: A private origin leaves no way in from the internet
  The playbooks a worker applies to its own inference origin run, unchanged,
  on a disposable Ubuntu machine booted with systemd. Its tunnel has a token
  Cloudflare never issued, so nothing is opened to the outside. Runs only when
  HOMELAB_TEST_AGENT_BOX is set, because it downloads the pinned programs.

  Background:
    Given a disposable Ubuntu 26.04 machine booted with systemd

  Scenario: An origin that turns private closes its tunnel and goes on serving
    Given its inference origin was converged behind the public gateway, with a tunnel
    When its inference origin is converged as private
    Then the machine has no tunnel, no unit for one and no token
    And its origin refuses a request without a token

  Scenario: A private origin that is converged again stays as it is
    Given its inference origin was converged as private
    When its inference origin is converged as private
    Then it changed nothing

  Scenario: A worker without a placement has neither an origin nor a tunnel
    Given its inference origin was converged behind the public gateway, with a tunnel
    When its inference origin is retired
    Then the machine has no tunnel and no unit for one
    And the machine has no origin
