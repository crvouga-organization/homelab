Feature: The public inference API stays reachable
  When the fleet names its public inference hostname, check --workers asks
  GET /v1/models there. A missing or broken answer fails readiness, so notify
  can report the outage. The report never names the hostname.

  Background:
    Given the example fleet, whose manager "manager-mac" is reached at "manager-mac-1.tail0a1b2c.ts.net" and serves the hub on port 8443

  Scenario: A model list from the public API passes
    Given the public inference API answers model discovery with:
      """
      {"object":"list","data":[{"id":"small","object":"model"}]}
      """
    When the public inference API of "llm.example.org" is checked
    Then the check passes
    And the summary of the check is "The public inference API lists 1 model."
    And the checks do not contain "llm.example.org"

  Scenario: An unreachable public API fails
    Given the public inference API does not answer
    When the public inference API of "llm.example.org" is checked
    Then the check fails
    And the summary of the check is "INFERENCE_PUBLIC_UNREACHABLE"
    And the checks do not contain "llm.example.org"

  Scenario: A public API that is not a model list fails
    Given the public inference API answers model discovery with:
      """
      {"error":"unavailable"}
      """
    When the public inference API of "llm.example.org" is checked
    Then the check fails
    And the summary of the check is "INFERENCE_PUBLIC_UNREACHABLE"

  Scenario: A Cloudflare Worker fleet without a public hostname is warned
    Given the fleet places inference on "worker-one" behind the gateway "cloudflare-worker"
    When the manager adds the public inference check to the report of "worker-one"
    Then the report of "worker-one" holds "inference:public" as "warn"
    And the summary of the check is "INFERENCE_PUBLIC_HOSTNAME_UNDECLARED"
    And the check does not block readiness

  Scenario: check --workers watches the declared public hostname
    Given the fleet places inference on "worker-one" behind the gateway "cloudflare-worker"
    And the fleet names the public inference hostname "llm.example.org"
    And the public inference API answers model discovery with:
      """
      {"object":"list","data":[{"id":"small","object":"model"},{"id":"fast","object":"model"}]}
      """
    When the manager adds the public inference check to the report of "worker-one"
    Then the report of "worker-one" holds "inference:public" as "pass"
    And the summary of the check is "The public inference API lists 2 models."
