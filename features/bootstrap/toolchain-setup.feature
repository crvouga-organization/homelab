Feature: The shared toolchain is published as the global mise configuration
  Every machine gets the same pins and the same lock, published as one
  managed global mise configuration. Publishing is repeatable and never
  overwrites a configuration a person wrote.

  Rule: The pins, the lock and its sidecars are published, repeatably

    Background:
      Given a toolchain whose "mise.toml" reads:
        """
        [tools]
        bun = "1.4.4"
        """
      And the toolchain's "mise.lock" holds "fixture lock"
      And the toolchain's ".mise/locks/npm.json" holds "fixture graph"

    Scenario: Publishing again writes nothing
      Given the global configuration has been published
      And these published files were last written at the second 1000:
        | config.toml          |
        | mise.lock            |
        | .mise/locks/npm.json |
      When the global configuration is published again
      Then none of them was written again
      And the published "mise.lock" holds "fixture lock"
      And the published ".mise/locks/npm.json" holds "fixture graph"

    Scenario: Publishing preserves a local override for externally owned tools
      Given the global configuration has been published
      And a local mise override "external.toml" that holds "[settings]"
      When the global configuration is published again
      Then the published "conf.d/external.toml" holds "[settings]"

    Scenario: A configuration someone else wrote is refused and left as it is
      Given the global configuration has been published
      And the published "config.toml" has since been replaced with:
        """
        # my config
        """
      When the global configuration is published again
      Then it is refused with "Nothing was overwritten"
      And the published "config.toml" reads:
        """
        # my config
        """

    Scenario: The new configuration takes the old one's place at once
      Written in place, it is empty after a power cut within a minute, and
      every later bootstrap would refuse it as somebody else's.
      Given the global configuration has been published
      And a program has the published "config.toml" open
      And the toolchain now pins "bun" at "1.4.5"
      When the global configuration is published again
      Then the published "config.toml" contains 'bun = "1.4.5"'
      And that program still reads the whole configuration it opened

    Scenario: An empty configuration is nobody's, so it is published
      Given a global configuration that is empty
      When the global configuration is published
      Then the published "config.toml" contains 'bun = "1.4.4"'

  Rule: The marker says a configuration is managed, never where it came from
    Any earlier owner name counts: the marker text identifies the file, not
    the repository or the path it was published from.

    Scenario: A configuration published under an earlier owner name is still managed
      Given a global configuration that reads:
        """
        # Managed by another/name scripts/dev/setup.ts
        [tools]
        """
      When the global configuration is checked for its owner
      Then it is accepted

    Scenario: A configuration without the marker is somebody else's
      Given a global configuration that reads:
        """
        [tools]
        node = "22"
        """
      When the global configuration is checked for its owner
      Then it is refused with "Existing mise configuration"

  Rule: The published configuration trusts agent worktree roots and keeps local trust entries
    An agent harness makes a new checkout for every task, and an untrusted
    mise.toml makes every mise shim exit before the agent starts. mise honours
    trusted paths only in the global configuration, so they are added when it
    is published and never written into a project's mise.toml.

    Background:
      Given a toolchain whose "mise.toml" reads:
        """
        [settings]
        lockfile = true

        [tools]
        bun = "1.4.4"
        """
      And the toolchain's "mise.lock" holds "fixture lock"

    Scenario: The agent worktree roots are trusted and the project's settings are kept
      When the global configuration is published
      Then the published configuration trusts exactly the agent worktree roots:
        | ~/.t3/worktrees |
      And the published setting "lockfile" is true

    Scenario: A path trusted on the machine survives the next publish
      What "mise settings add trusted_config_paths" writes must survive.
      Given the global configuration has been published
      And "/srv/local" has been added to the trusted paths of the published configuration
      When the global configuration is published again
      Then the published configuration trusts exactly, in order:
        | ~/.t3/worktrees |
        | /srv/local      |

    Scenario: Once a local path is kept, publishing again writes nothing
      Given the global configuration has been published
      And "/srv/local" has been added to the trusted paths of the published configuration
      And the global configuration has been published again
      And these published files were last written at the second 1000:
        | config.toml |
      When the global configuration is published again
      Then none of them was written again

    Scenario: Trusted paths go into a settings table, which is made when there is none
      Given a project configuration that reads:
        """
        [tools]
        """
      When the trusted path "~/a" is added to it
      Then the project configuration reads:
        """
        [tools]

        [settings]
        trusted_config_paths = ["~/a"]
        """

    Scenario: A project configuration that sets trusted paths itself is refused
      Given a project configuration that reads:
        """
        [settings]
        trusted_config_paths = []
        """
      When the trusted path "~/a" is added to it
      Then it is refused with "global config"

    Scenario: A project's own tools are installed only from the project's lock
      A project pins the tools homelab does not ship in its own mise.toml.
      On a fleet machine this repository's mise.toml is the global
      configuration, published with settings that make mise refuse a
      project tool its mise.lock does not name. mise reads locked_scopes only
      from the global configuration.
      When the global configuration is published
      Then the published setting "locked" is true
      And the published setting "locked_scopes" holds exactly ["project"]
      And the mise.toml of this repository has no setting "locked"
      And the mise.toml of this repository has no setting "locked_scopes"

    Scenario: The repository's mise.toml leaves trusted paths to the global configuration
      mise warns about the setting in a project configuration and ignores it.
      Then the mise.toml of this repository has no setting "trusted_config_paths"

  Rule: The bootstrap installs the pinned mise, and never replaces mise with an older release unasked
    min_version is a minimum: a newer mise satisfies an older pin, and every
    other checkout on the machine whose pin is newer needs it. A revision
    that pinned an older mise once replaced the newer one on every machine,
    and every mise shim then refused to run in a checkout of the default
    branch.

    These run the real bootstrap/bootstrap.sh in a home of its own. A
    stand-in answers its download with the archive whose digest the
    checkout's mise.toml pins, and the mise of that home only says its
    version and records how it is called.

    @bash
    Scenario: A machine without mise gets the pinned release
      Given a machine that has no mise
      And a checkout whose mise.toml pins mise "2026.10.24"
      When the checkout's bootstrap runs with "--tools-only"
      Then it exits with 0
      And the bootstrap downloaded the mise release "2026.10.24"
      And the machine runs mise "2026.10.24"

    @bash
    Scenario Outline: A machine that runs mise <installed> bootstraps a checkout that pins <pinned>
      Releases are compared number by number: 2026.10.3 is older than
      2026.10.24.
      Given a machine that runs mise "<installed>"
      And a checkout whose mise.toml pins mise "<pinned>"
      When the checkout's bootstrap runs with "--tools-only"
      Then it exits with 0
      And the bootstrap downloaded <downloaded>
      And the machine runs mise "<afterwards>"
      And the bootstrap went on to install the pinned tools with the mise of that machine

      Examples:
        | installed  | pinned     | downloaded                    | afterwards |
        | 2026.10.3  | 2026.10.24 | the mise release "2026.10.24" | 2026.10.24 |
        | 2026.10.24 | 2026.10.24 | nothing                       | 2026.10.24 |
        | 2026.11.11 | 2026.10.24 | nothing                       | 2026.11.11 |
        | 2027.1.0   | 2026.10.24 | nothing                       | 2027.1.0   |

    @bash
    Scenario: A newer mise that is kept is said out loud, with how to replace it
      Given a machine that runs mise "2026.11.11"
      And a checkout whose mise.toml pins mise "2026.10.24"
      When the checkout's bootstrap runs with "--tools-only"
      Then the bootstrap says "TOOLCHAIN_DOWNGRADE"
      And the bootstrap says "the newer 2026.11.11, which is kept"
      And the bootstrap says "--allow-mise-downgrade"

    @bash
    Scenario: An upgrade is not a downgrade
      Given a machine that runs mise "2026.10.3"
      And a checkout whose mise.toml pins mise "2026.10.24"
      When the checkout's bootstrap runs with "--tools-only"
      Then the bootstrap does not say "TOOLCHAIN_DOWNGRADE"

    @bash
    Scenario: Asked for by name, the older pinned release replaces the newer one, and that is said too
      Given a machine that runs mise "2026.11.11"
      And a checkout whose mise.toml pins mise "2026.10.24"
      When the checkout's bootstrap runs with "--tools-only --allow-mise-downgrade"
      Then it exits with 0
      And the bootstrap downloaded the mise release "2026.10.24"
      And the machine runs mise "2026.10.24"
      And the bootstrap says "TOOLCHAIN_DOWNGRADE"
      And the bootstrap says "replacing mise 2026.11.11 with the older 2026.10.24"

    @bash
    Scenario: The new mise is whole before it takes the old one's place
      Given a machine that runs mise "2026.10.3"
      And a checkout whose mise.toml pins mise "2026.10.24"
      When the checkout's bootstrap runs with "--tools-only"
      Then it exits with 0
      And the drive was asked to hold a whole mise "2026.10.24" while the machine still ran "2026.10.3"

  Rule: A tool that is there and does not run is installed again
    A new file reaches the drive up to a minute after the install that wrote
    it: a power cut in between leaves it empty. An empty program succeeds
    without a word, and mise takes any version folder for an installed tool.

    @bash
    Scenario Outline: A machine whose bun <bun> <verdict>
      Given a machine that runs mise "2026.10.24"
      And the bun of that machine <bun>
      And a checkout whose mise.toml pins mise "2026.10.24"
      When the checkout's bootstrap runs with "--tools-only"
      Then it exits with 0
      And the bootstrap <verdict>

      Examples:
        | bun               | verdict                    |
        | says nothing      | installs bun again         |
        | says its version  | does not install bun again |

    Scenario: Only the tools that do not say their version are installed again
      Given the installed tools say this when they are asked for their version:
        | tool | pinned | says                 |
        | bun  | 1.4.4  | 1.4.4                |
        | gh   | 2.80.0 |                      |
        | jq   | 1.8.1  | jq-1.8.1             |
        | node | 26.1.0 | v24.9.0              |
      When the toolchain looks at its tools
      Then mise installs exactly these again:
        | gh   |
        | node |
      And mise makes its shims again

    Scenario: Tools that all run are left alone
      Given the installed tools say this when they are asked for their version:
        | tool | pinned | says     |
        | jq   | 1.8.1  | jq-1.8.1 |
      When the toolchain looks at its tools
      Then mise is not asked for anything

  Rule: What was being installed when the machine went off is installed again
    mise ends its own mark of an unfinished install before the drive holds the
    files, and keeps what it finds. Asking for a version does not help either:
    node says its own while the npm beside it is empty and succeeds without a
    word. So a bootstrap notes that it installs, until the drive holds it all.

    Scenario Outline: The next bootstrap after one that <ended>
      Given "gh" was installed, then a bootstrap began and installed "node"
      And that bootstrap <ended>
      When the next bootstrap begins to install
      Then mise first installs again: <again>

      Examples:
        | ended                              | again   |
        | was cut off by a power cut         | node    |
        | failed                             | nothing |
        | was done before a power cut        | nothing |

    Scenario: What was installed again is whole, also when a later step fails
      Given "gh" was installed, then a bootstrap began and installed "node"
      And that bootstrap was cut off by a power cut
      And the next bootstrap installed that again, but failed later
      When the next bootstrap begins to install
      Then mise first installs again: nothing

    Scenario: A note that says nothing puts every tool in doubt
      Given "gh" was installed, then a bootstrap began and installed "node"
      And the note of that bootstrap is empty
      When the next bootstrap begins to install
      Then mise first installs again: gh, node

  Rule: A worker installs homelab's packages from a cache of its own
    Bun links what a cache holds into every later checkout and never looks at
    it again. So the worker keeps one apart from the account's, which every
    install of an agent writes to, and fills it anew with its tools.

    @bash
    Scenario: The worker's own cache is used although mise names the account's
      Given a mise that gives every command the package cache ".bun/install/cache"
      When a worker installs its packages through it
      Then bun used the package cache ".local/share/personal/fleet/packages"

  Rule: A download that fails once does not fail the toolchain
    The pinned tools and the frozen dependencies come from release hosts and
    a registry. One refused or dropped connection used to fail a whole
    bootstrap; the install is tried again after a pause, a few times, and
    the last failure is the one reported.

    Scenario: An install that fails twice is tried again and succeeds
      Given an installer that fails 2 times and then succeeds
      When the toolchain runs it, allowing 2 further tries
      Then the toolchain finishes
      And the installer was run 3 times

    Scenario: An install that keeps failing is reported after its last try
      Given an installer that fails 5 times and then succeeds
      When the toolchain runs it, allowing 2 further tries
      Then it is refused with "failed (7)"
      And the installer was run 3 times

    Scenario: A command that is not given further tries is run once
      Given an installer that fails 1 times and then succeeds
      When the toolchain runs it, allowing 0 further tries
      Then it is refused with "failed (7)"
      And the installer was run 1 times

  Rule: Every base tool has locked artifacts for every supported OS and architecture

    Scenario: The lock holds what every machine installs
      A lazy tool is installed on demand and is not a base tool. A tool
      restricted to some operating systems is never installed elsewhere.
      When every tool mise.toml pins is looked up in mise.lock
      Then every tool that is not lazy is locked at the version it is pinned to
      And every tool installed from a dependency graph is locked by a "sha256:" digest
      And the lock of every such graph records "integrity:"
      And "rust" is locked by the backend "core:rust", at a release number
      And every other tool carries a "sha256:" checksum for each platform it is installed on

    Scenario: The lock holds the dependencies of every tool from a package registry
      The manager installs the lazy tools as well, and mise refuses to
      install one from the lock without its dependency graph: that stops the
      whole toolchain.
      When the tools mise.lock installs from "npm" or "pypi" are listed
      Then each has a dependency graph with a "sha256:" digest, and its files are tracked
