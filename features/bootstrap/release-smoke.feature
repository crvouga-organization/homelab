Feature: A release is packed once and run before it is published
  The Release workflow packs the commit into one tarball with
  bootstrap/release-pack.sh, stamps the version and the commit into its
  package.json, and writes the tarball's digest to SHA256SUMS. That same
  tarball is then checked against its digest, unpacked, installed and run
  on every supported Node, the way a worker will run it. Only the tarball
  that passed is attested and published. These scenarios pack a small
  stand-in repository with the real script.

  Background:
    Given a repository whose homelab prints the version and commit stamped into it

  Scenario: A release that starts and names its version and commit passes
    Given release "1.2.3" was packed
    When the packed release is installed and run
    Then it is accepted

  Scenario: Packing the same commit twice gives the same bytes
    The digest is what the attestation and the workers check, so it must
    not depend on when or where the release was packed.
    When release "1.2.3" is packed twice
    Then both tarballs have the same digest

  Scenario: A release checked as another version is refused
    Given release "1.2.3" was packed
    When the packed release is installed and run, expecting "1.2.4"
    Then it is refused with "does not unpack to homelab-1.2.4/"

  Scenario: A tarball changed after packing is refused
    Given release "1.2.3" was packed
    But the tarball is replaced after its digest was written
    When the packed release is installed and run
    Then it is refused with "does not match its digest"

  Scenario: A release without its launcher is refused
    Given the repository has no bin/homelab.mjs
    And release "1.2.3" was packed
    When the packed release is installed and run
    Then it is refused with "no bin/homelab.mjs"

  Scenario: A release that cannot print the example configuration is refused
    Given its homelab fails "state --example"
    And release "1.2.3" was packed
    When the packed release is installed and run
    Then it is refused with "homelab state --example failed"

  Scenario: A version that is not X.Y.Z is never packed
    When release "1.2.3-rc.1" is packed
    Then packing fails
