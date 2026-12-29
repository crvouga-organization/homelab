Feature: What Docker runs shares the limits of the work on a worker
  Docker starts containers and builds beside SSH and Tailscale, where no limit
  holds them. In a slice of user work they get as much memory as all agents
  together, and SSH answers while one of them takes all it can.

  @ansible @slow
  Scenario: Converge adds the slice to the settings the Docker engine has
    What the settings already say stays. A power cut can leave the file empty,
    and it then counts as none.
    Then converge writes these settings, and writes nothing the second time:
      | there was                                      | afterwards                                                                                                   |
      | no file                                        | {"cgroup-parent":"user-docker.slice","log-driver":"json-file","log-opts":{"max-size":"50m","max-file":"3"}} |
      | an empty file                                  | {"cgroup-parent":"user-docker.slice","log-driver":"json-file","log-opts":{"max-size":"50m","max-file":"3"}} |
      | {}                                             | {"cgroup-parent":"user-docker.slice"}                                                                        |
      | {"log-driver":"local","data-root":"/data"}     | {"cgroup-parent":"user-docker.slice","log-driver":"local","data-root":"/data"}                               |
      | {"cgroup-parent":"lab.slice"}                  | {"cgroup-parent":"lab.slice"}                                                                                |
      | {"exec-opts":["native.cgroupdriver=cgroupfs"]} | {"exec-opts":["native.cgroupdriver=cgroupfs"]}                                                               |

  @ansible @slow
  Scenario: The Docker engine moves to its slice only while it runs nothing
    It takes its slice and its settings when it starts, and a restart ends
    what it runs.
    Then converge restarts the Docker engine as this says:
      | it runs in                                      | beside it                         | restart |
      | /system.slice/docker.service                    | nothing                           | yes     |
      | /system.slice/docker.service                    | system.slice/docker-1f.scope      | no      |
      | /system.slice/docker.service                    | lab.slice/docker-1f.scope         | no      |
      | /system.slice/docker.service                    | system.slice/system.slice:docker:2e | no    |
      | /user.slice/user-docker.slice/docker.service    | nothing                           | no      |
      | nowhere, it is stopped                          | nothing                           | no      |

  Scenario: Containers and builds get the memory of all agents together, and so does an SSH session
    Then these get as much memory and swap as all agents together:
      | user-docker.slice |
      | session-.scope    |
    And the system services keep memory while user work gives some back

  Scenario: What takes all it can leaves the engine and the other containers their memory
    At the limit of the slice the kernel takes memory back from everybody in
    it. The engine then reads its own program in again and again, for minutes,
    and nothing ends in the meantime.
    Then one container gets less memory than the slice
    And a limit somebody gave a container stays when systemd reloads
    And the Docker engine keeps some memory whatever the others take
