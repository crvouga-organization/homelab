Feature: The worker reports pressure without stopping active work
  Background:
    Given these scopes hold memory in the worker cgroup tree:
      | scope                                     | memory |
      | agents/t3code-terminal-a.scope            | 100    |
      | agents/thread.slice/t3code-claude-b.scope | 900    |
      | app-com-t3tools.scope                     | 1000   |

  Scenario: Sustained memory pressure requests settled-worktree cleanup once during cooldown
    Given host memory PSI is 80 percent
    When the guard samples host I/O PSI "0,0,0,0,0" every 10 seconds with threshold 50, duration 30 and cooldown 120
    Then all workloads survive
    And it makes 1 settled-worktree cleanup request

  Scenario: Sustained I/O pressure requests cleanup even with available memory
    Given host memory PSI is 0 percent
    When the guard samples host I/O PSI "80,80,80,80,80" every 10 seconds with threshold 50, duration 30 and cooldown 120
    Then all workloads survive
    And it makes 1 settled-worktree cleanup request

  Scenario: A brief memory stall leaves worktree cleanup to the timer
    Given host memory PSI is 80 percent
    When the guard samples host I/O PSI "0,0,0" every 10 seconds with threshold 50, duration 30 and cooldown 120
    Then it makes 0 settled-worktree cleanup requests

  Scenario: Cleanup can be requested again if memory pressure outlasts the cooldown
    Given host memory PSI is 80 percent
    When the guard samples host I/O PSI "0,0,0,0,0,0" every 30 seconds with threshold 50, duration 30 and cooldown 120
    Then it makes 2 settled-worktree cleanup requests

  Scenario Outline: Sustained stalls are reported without ending any session
    Given the full CPU PSI of the agents is <cpu> percent
    And host memory PSI is <memory> percent
    When the guard samples host I/O PSI "<io>" every 10 seconds with threshold 50, duration 30 and cooldown 120
    Then all workloads survive
    And it names "app-com-t3tools.scope" as the largest consumer 1 time, outside the agent budget
    And the sustained pressure marker is <marker>

    Examples:
      | cpu | memory | io                | marker  |
      | 80  | 0      | 0,0,0,0,0,0       | present |
      | 0   | 0      | 80,80,80,80,80,80 | present |
      | 0   | 80     | 80,80,80,80,80,80 | present |
      | 0   | 0      | 80,80,80,80,80,0  | absent  |

  Scenario Outline: The log names what holds the most memory, whatever it is called
    A development stack an agent gave a name may be wanted, so it is named
    in the log and never stopped. T3's own server is not a consumer.
    Given host memory PSI is 80 percent
    And these scopes hold memory in the worker cgroup tree:
      | scope                   | memory |
      | <stack>                 | 9000   |
      | t3code-headless.service | 99000  |
    When the guard samples host I/O PSI "0,0,0,0,0" every 10 seconds with threshold 50, duration 30 and cooldown 120
    Then it names "dev-stack.service" as the largest consumer 1 time, <side> the agent budget
    And all workloads survive

    Examples:
      | stack                    | side    |
      | dev-stack.service        | outside |
      | agents/dev-stack.service | in      |

  Scenario: Without sustained pressure nothing is named
    When the guard samples host I/O PSI "0,0,0,0,0" every 10 seconds with threshold 50, duration 30 and cooldown 120
    Then it names no largest consumer

  Scenario: Out of memory, the kernel ends a job from SSH or Docker before T3
    It ends the process with the highest score first, which grows with the
    memory it holds. T3 begins at 100, its agents at 300. SSH, Tailscale and
    the Docker engine are never ended, and neither is what they start. The
    engine itself and a score another process was given stay as they are.
    Given these processes run in the slice of user work:
      | process                 | unit                                                 | score |
      | a build over SSH        | user-1000.slice/session-12.scope                     | -1000 |
      | what it left running    | user-1000.slice/user@.service/app.slice/run-7.scope  | -1000 |
      | the service manager     | user-1000.slice/user@.service/init.scope             | -900  |
      | T3                      | user-1000.slice/user@.service/t3code.service         | 100   |
      | a console login         | user-1000.slice/session-3.scope                      | 0     |
      | a container             | user-docker.slice/docker-1f.scope                    | 0     |
      | a step of docker build  | user-docker.slice/user-docker.slice:docker:2e        | -1000 |
      | a container, last to go | user-docker.slice/docker-3d.scope                    | 1000  |
      | the Docker engine       | user-docker.slice/docker.service                     | -1000 |
    When the pressure guard ranks the jobs on the worker
    Then only these processes have a new score:
      | process                | score |
      | a build over SSH       | 300   |
      | what it left running   | 300   |
      | a container            | 300   |
      | a step of docker build | 300   |
