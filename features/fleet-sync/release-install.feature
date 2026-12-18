Feature: The manager's schedule installs a published release only once it is proven
  A release is a GitHub Release of the source repository: its tarball,
  SHA256SUMS and the build-provenance attestation of the tarball. The
  schedule installs it under "node_modules/@crvouga/homelab" of its runtime,
  where a schedule installed by an earlier release looks for it. Nothing is
  unpacked before the digest and the attestation hold, and a release that is
  refused leaves the installed one in place.

  Background:
    Given the release "1.5.0" is published, with its digest and attestation

  Scenario: The latest release is downloaded, verified, unpacked and installed
    When the latest release is installed
    Then the installed release is "1.5.0"
    And the attestation is checked against the release workflow of the source repository
    And its dependencies are installed from its lockfile without their scripts

  Scenario: An exact version is downloaded by its tag
    When the release "1.5.0" is asked for
    Then the installed release is "1.5.0"
    And the release was downloaded by the tag "v1.5.0"

  Scenario Outline: A release that <fault> is refused with <code>, and the installed release stays
    Given the release "1.4.0" was installed before
    And the published release <fault>
    When the latest release is installed
    Then the install is refused with "<code>"
    And the installed release is "1.4.0"

    Examples:
      | fault                             | code                       |
      | does not match its digest         | RELEASE_DIGEST_MISMATCH    |
      | fails its attestation             | RELEASE_ATTESTATION_FAILED |
      | cannot be downloaded              | RELEASE_DOWNLOAD_FAILED    |
      | has no attestation bundle         | RELEASE_ASSETS_INVALID     |
      | cannot install its dependencies   | RELEASE_DEPENDENCIES_FAILED |

  Scenario: Another version than the one asked for is refused
    When the release "1.6.0" is asked for
    Then the install is refused with "RELEASE_ASSETS_INVALID"

  Scenario: Releases come from the repository that takes the package's issues
    Then the repository releases are installed from is the one package.json files bugs in
