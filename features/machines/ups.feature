Feature: A worker that runs on a UPS
  A UPS carries the machines plugged into it through a short power cut. One of
  them has its USB cable. The guard of each (ansible/ubuntu/ups.py) asks how
  long the battery lasts, pauses the work before it is empty, and leaves what
  it found for the check.

  Rule: The worker with the cable reads the UPS, and the others ask that worker

    Scenario Outline: "<worker>" asks "<asked>" when <ups>
      Given a UPS plugged into "worker-two" that feeds "<fed>"
      When "<worker>" is told about its UPS
      Then it asks "<asked>" what the UPS says
      And it <answers> other workers

      Examples:
        | ups                         | fed                    | worker     | asked                        | answers         |
        | both run on its UPS         | worker-one, worker-two | worker-two | localhost                    | answers         |
        | both run on its UPS         | worker-one, worker-two | worker-one | worker-two.tail0a1b2c.ts.net | does not answer |
        | only the other has a UPS    | worker-two             | worker-one | nobody                       | does not answer |
        | the UPS is its own alone    | worker-two             | worker-two | localhost                    | does not answer |

  Rule: A UPS that is ready passes

    Scenario Outline: The check passes when the UPS <case>
      Given the UPS said "<says>" to the guard of a worker
      When the UPS of the worker is checked
      Then the check is "worker:ups"
      And the check passes
      And the summary of the check contains "<summary>"

      Examples:
        | case                         | says                                         | summary                                                       |
        | is on the mains              | OL CHRG, battery 100%, 2550 s left, load 31% | The UPS is on the mains (battery 100%, 42 min left, load 31%) |
        | tells no more than that      | OL                                           | The UPS is on the mains.                                      |
        | charges after a long outage  | OL CHRG LB, battery 4%                       | The UPS is on the mains (battery 4%)                          |
        | missed some questions        | nothing for 599 seconds                      | The UPS has not answered for 599 seconds.                     |

    Scenario: A worker without a UPS has nothing to check
      When the UPS of a worker that declares none is checked
      Then the check is not applicable

  Rule: What needs a look is a warning, because the worker still has power

    Scenario Outline: The check warns when the UPS <case>
      Given the UPS said "<says>" to the guard of a worker
      When the UPS of the worker is checked
      Then the check warns
      And the summary of the check contains "<summary>"
      And the remedy of the check contains "<remedy>"

      Examples:
        | case                         | says                                           | summary                                                                                               | remedy                             |
        | carries the worker           | OB DISCHRG, battery 80%, 1500 s left, load 31% | UPS_ON_BATTERY: the mains are out and the work goes on (battery 80%, 25 min left, load 31%)           | the work pauses before             |
        | calls an outage discharging  | OL DISCHRG, battery 80%                        | UPS_ON_BATTERY: the mains are out and the work goes on (battery 80%)                                  | the work pauses before             |
        | wants a new battery          | OL RB, battery 100%                            | HARDWARE_UPS_BATTERY_WORN: it asks for a new battery (battery 100%)                                   | Replace the battery of the UPS     |
        | is overloaded                | OL OVER, load 108%                             | HARDWARE_UPS_OVERLOADED: it carries more than it can (load 108%)                                      | Plug machines into another outlet  |
        | does not answer any more     | nothing for 600 seconds                        | HARDWARE_UPS_UNREACHABLE: it has not answered for 10 minutes.                                         | Check the USB cable                |
        | does two of these at once    | OB RB, battery 60%                             | UPS_ON_BATTERY: the mains are out and the work goes on; HARDWARE_UPS_BATTERY_WORN                      | Replace the battery of the UPS     |

    Scenario Outline: The check says that the work is paused when the UPS <case>
      Given the UPS said "<says>" to the guard of a worker
      And the guard paused the work of the worker
      When the UPS of the worker is checked
      Then the check warns
      And the summary of the check contains "UPS_WORK_PAUSED: the battery ran low"
      And the checks do not contain "UPS_ON_BATTERY"

      Examples:
        | case                              | says                    |
        | is on its battery                 | OB, battery 48%         |
        | has just been on the mains again  | OL CHRG, battery 21%    |
        | does not answer any more          | nothing for 900 seconds |

  Rule: A guard that is silent is not taken for a good UPS

    Scenario Outline: The check warns when the guard <case>
      Given the guard of a worker left <report>
      When the UPS of the worker is checked
      Then the check warns
      And the summary of the check contains "UPS_UNMEASURED"

      Examples:
        | case               | report                         |
        | never ran          | no report                      |
        | stopped            | a report of 10 minutes ago     |
        | was cut off        | a report that is damaged       |
