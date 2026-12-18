# ␉ stands for a tab and ␊ for a line break.
Feature: Workers declare the features they are built with
  A worker has containers (Docker) unless the fleet configuration says
  otherwise: fleet-wide under `worker.features`, or for one worker under its
  own `features`. Each block may name a preset first; `editing` is a worker
  for remote code editing by agents: no containers and only the base tools.
  What a worker lacks is not installed, and the checks of it say they do not
  apply. Every worker is headless, which is not a feature: `session` may
  still say `headless`, its one value.

  Background:
    Given the example fleet configuration

  Rule: Features come from the defaults, the fleet, then the worker, each preset first

    Scenario: A fleet that names no feature keeps containers
      Given the fleet configuration leaves out "worker.features"
      When the fleet configuration is read
      Then the worker "worker-one" has containers on
      And the worker "worker-two" has containers on

    Scenario Outline: <case>
      Given the fleet configuration sets "worker.features" to <fleet-wide>
      And the fleet configuration sets the "features" of the worker "worker-two" to <own>
      When the fleet configuration is read
      Then the worker "worker-one" has containers <one>
      And the worker "worker-two" has containers <two>

      Examples:
        | case                                                      | fleet-wide              | own                     | one | two |
        | One worker uses the editing preset                        | {}                      | {"preset": "editing"}   | on  | off |
        | The fleet uses the preset and one worker takes containers | {"preset": "editing"}   | {"containers": true}    | off | on  |
        | The fleet turns containers off                            | {"containers": false}   | {}                      | off | off |
        | A configuration that still names the headless session     | {"session": "headless"} | {"session": "headless"} | on  | on  |

  Rule: Only known features and values are accepted

    Scenario Outline: <case> is refused, naming the field
      Given the fleet configuration sets "worker.features" to <value>
      When the fleet configuration is read
      Then it is refused with "<code>" at "<path>"

      Examples:
        | case                 | value                   | code               | path                             |
        | An unknown preset    | {"preset": "gaming"}    | DEFINITION_INVALID | $.worker.features.preset         |
        | An unknown session   | {"session": "kiosk"}    | DEFINITION_INVALID | $.worker.features.session        |
        | A desktop session    | {"session": "desktop"}  | DEFINITION_INVALID | $.worker.features.session        |
        | Containers as a word | {"containers": "no"}    | DEFINITION_INVALID | $.worker.features.containers     |
        | An unknown feature   | {"gpu": true}           | DEFINITION_UNKNOWN | $.worker.features.gpu            |

    Scenario: A worker's own desktop session is refused at that worker
      Given the fleet configuration sets the "features" of the worker "worker-one" to {"session": "desktop"}
      When the fleet configuration is read
      Then it is refused with "DEFINITION_INVALID" at "$.workers[0].features.session"

  Rule: A worker without containers installs no Docker and is not checked for it

    Scenario: The base tools of a worker without containers leave out the Docker CLI
      Given the fleet configuration leaves out "worker.toolProfiles"
      And the fleet configuration sets the "features" of the worker "worker-two" to {"preset": "editing"}
      When the fleet configuration is read
      Then the worker "worker-two" installs the base tools without "docker-cli"
      And the worker "worker-one" installs the base tools, then these:
        | (none) |

    Scenario: The toolchain of a worker without containers needs no Docker engine
      Given the fleet configuration sets the "features" of the worker "worker-two" to {"containers": false}
      And the doctor of the checkout reports ok, with these checks:
        | id  | status | detail |
        | bun | pass   | 1.4.4  |
      When the toolchain of the worker "worker-two" in the checkout at "/repo" is checked
      Then the doctor was run with "--json --worker --profiles go --no-containers"
      And the check "tool:docker-cli" is not applicable
      And the summary of the check "tool:docker-cli" mentions "containers are off for this worker"

    Scenario: The Docker packages and service of a worker without containers do not apply
      Given every command fails
      When the host of a worker with the features {"containers": false} is checked
      Then the check "worker:package:docker.io" is not applicable
      And the check "worker:package:docker-compose-v2" is not applicable
      And the check "worker:package:docker-buildx" is not applicable
      And the check "worker:service:docker" is not applicable
      And the summary of the check "worker:service:docker" mentions "containers are off for this worker"
      And the check "worker:features" passes

    Scenario: A Docker package left on a worker without containers fails, naming it
      Given every command fails
      And the command "dpkg-query -W" prints "docker.io␉ii ␊docker-buildx␉rc ␊"
      And the command "id -nG dev" prints "dev sudo docker␊"
      When the host of a worker with the features {"containers": false} is checked
      Then the check "worker:features" fails
      And the summary of the check "worker:features" mentions "WORKER_FEATURE_REMOVAL_INCOMPLETE"
      And the summary of the check "worker:features" mentions "package docker.io, membership of the docker group"

    Scenario: A sync that turns containers off reports what it removed
      Given before the sync a worker without containers held:
        | package docker.io         |
        | package docker-compose-v2 |
        | package docker-buildx     |
        | group docker              |
      When after the sync the worker without containers holds:
        | (none) |
      Then the check "worker:features" passes
      And the summary of the check "worker:features" mentions "this run removed package docker.io, package docker-compose-v2, package docker-buildx, membership of the docker group"

    Scenario: A worker with the default features is checked for Docker as before
      Given every command fails
      When the host of a worker with the features {} is checked
      Then the check "worker:package:docker.io" fails
      And the check "worker:service:docker" fails
      And the check "worker:features" passes
