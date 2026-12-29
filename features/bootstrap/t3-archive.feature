Feature: An installed T3 is verified against its pinned archive
  A release is built on another machine, so the numeric owner recorded in
  the archive is never the worker's user: the builder's identity is not the
  installation's. Content, modes and links must still match. The release
  names the directory it holds everything in as it likes (it was
  "t3-<version>-linux-x64", then "t3-linux-x64"), so that name is never
  compared: the installation is that directory's content.

  @linux
  Scenario Outline: An installation with <drift> <verdict> the archive
    Given a release that holds everything in "t3-linux-x64"
    And a release archive, built by another user, that holds "t3" with the content "pinned binary" and the mode 755
    And an installation that holds "t3" <installed>
    When the installation is verified against the archive
    Then the installation <verdict> the archive

    Examples:
      | drift                       | installed                                                       | verdict        |
      | only another owner          | with the content "pinned binary" and the mode 755               | matches        |
      | a changed mode              | with the content "pinned binary" and the mode 644               | does not match |
      | changed content             | with the content "edited binary" and the mode 755               | does not match |
      | a link in place of the file | as a link to a file outside it with the content "pinned binary" | does not match |

  Rule: What a power cut damaged is installed again
    A new nightly is installed every day or so, and its files reach the drive
    up to a minute later. A power cut in between can leave any of them empty.
    An archive or an installation that does not match its checksum used to be
    refused, on every try, until the next nightly came out.

    Background:
      Given a worker that runs the T3 "0.1.18-nightly.20261227.6872"

    Scenario Outline: The worker gets its T3 again when a power cut left <damaged>
      Given a power cut left <damaged>
      When T3 is installed again
      Then the installed T3 says it is "0.1.18-nightly.20261227.6872"
      And nothing else is left beside the installation

      Examples:
        | damaged                         |
        | the downloaded archive empty    |
        | the installed program empty     |
        | the installation without a file |
        | the record of the release empty |

    Scenario: A release is recorded once the drive holds its files
      What is recorded is what T3 starts from.
      Given the T3 "0.1.18-nightly.20261228.6901" has come out
      When the worker updates T3
      Then the installed T3 says it is "0.1.18-nightly.20261228.6901"
      And the drive was asked to hold it while "0.1.18-nightly.20261227.6872" was still the one recorded

    Scenario: An archive that is not the published one is not installed
      Given the T3 "0.1.18-nightly.20261228.6901" has come out
      And its download is not what was published
      When the worker updates T3
      Then it is refused with "T3 artifact checksum mismatch"
      And the installed T3 says it is "0.1.18-nightly.20261227.6872"
