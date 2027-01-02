Feature: Native observability alongside Beszel
  VictoriaMetrics and Grafana run as pinned native binaries, scraped by
  stateless exporters bound only to the tailnet. Beszel keeps running
  until the cutover, so the fleet is never unmonitored.

  Background:
    Given the example fleet

  Rule: Scrape targets come from the fleet configuration alone
    No machine, address or identity is written in the code; the manager
    and every worker are targets by their tailnet names.

    Scenario: The targets are the manager and every worker
      Then the observability targets are:
        | node       | address                          |
        | manager-mac | manager-mac-1.tail0a1b2c.ts.net |
        | worker-one | worker-one.tail0a1b2c.ts.net     |
        | worker-two | worker-two.tail0a1b2c.ts.net     |

    Scenario: A CUDA worker is a GPU target, a CPU worker is not
      Given the fleet declares inference on worker-one on a CUDA device and on worker-two on a CPU
      Then the GPU targets are:
        | node       |
        | worker-one |

    Scenario: The gateway is scraped only when the hub is on the manager
      Given the fleet declares inference on worker-one on a CUDA device and on worker-two on a CPU
      Then the gateway targets are:
        | node       | address   |
        | manager-mac | 127.0.0.1 |

    Scenario: An anchor hub does not scrape the manager loopback gateway
      Given the fleet names the anchor "worker-one"
      Then the gateway targets are empty

    Scenario Outline: Without a gateway on the manager there is none to scrape
      Given the workers serve inference themselves behind the gateway "<gateway>"
      Then the gateway targets are empty

      Examples:
        | gateway           |
        | cloudflare-worker |
        | private           |

    Scenario: Only tailnet addresses bind an exporter
      Then "manager-mac-1.tail0a1b2c.ts.net" is a tailnet address
      And "100.64.0.1" is a tailnet address
      And "100.127.255.254" is a tailnet address
      And "100.128.0.1" is not a tailnet address
      And "8.8.8.8" is not a tailnet address
      And "192.168.1.1" is not a tailnet address
      And "10.0.0.1" is not a tailnet address
      And "999.1.1.1" is not a tailnet address
      And "0.0.0.0" is not a tailnet address
      And "example.com" is not a tailnet address

  Rule: The hub converges only on its host
    Scenario: The observability hub converges on the anchor
      Given the fleet names the anchor "worker-one"
      And the observability playbook applies and both health endpoints answer
      When the observability hub is converged
      Then the observability hub check passes
      And the observability hub playbook was given targets for every machine

    Scenario: The anchor also installs its own exporter
      Given the fleet names the anchor "worker-one"
      And the observability playbook applies and both health endpoints answer
      And the observability agent playbook applies and the exporter is active
      When the observability is converged on "worker-one"
      Then the observability hub check passes
      And the observability agent check also passes

    Scenario: The observability hub refuses a worker that is not the anchor
      Given the fleet names the anchor "worker-one"
      When the observability hub is converged on "worker-two"
      Then the observability hub check fails with "OBSERVABILITY_NOT_ANCHOR"

  Rule: Grafana is public without a login
    The hub is published through the Cloudflare tunnel, so anyone who
    reaches it sees the dashboards directly: anonymous visitors are
    read-only Viewers and there is no login screen to reach.

    Scenario: Anonymous visitors may view dashboards, and no login form is shown
      Then Grafana lets anyone view dashboards without logging in
      And Grafana shows no login form

    Scenario: The login address leads to the dashboards
      Then Grafana sends visitors of its login page to "/"

    Scenario: Nobody signs in to the public Grafana with a password
      Then Grafana accepts no password
      And Grafana accepts no password over HTTP basic auth

    Scenario: No password secret means no default admin account
      Then Grafana creates no default admin when no password secret is set

    Scenario: Grafana sends no usage reports and cookies need HTTPS
      Then Grafana sends no usage reports
      And Grafana session cookies require HTTPS

    Scenario: Grafana opens in its light theme
      Then Grafana uses the "light" theme by default

    Scenario: The menu does not advertise the Grafana Cloud assistant
      Then Grafana does not load the plugin "grafana-assistantonboarding-app"

  Rule: Alert rules are ones Grafana can evaluate
    Grafana refuses a query whose range is not true or false, and fires on
    any answer but 0. A comparison without "bool" answers 0 for a machine
    that is down, and so would never fire.

    Scenario: Every alert asks for one value that says whether to fire
      Then every alert rule is an instant query
      And every alert rule compares with "bool"

    Scenario: GPU alerts and panels read what the GPU exporter reports
      Then the alert "homelab-gpu-hot" reads "nvidia_smi_temperature_gpu"
      And the alert "homelab-gpu-failing" reads "nvidia_smi_temperature_gpu"
      And the panel "Temperature" reads "nvidia_smi_temperature_gpu"
      And the panel "GPU power" reads "nvidia_smi_power_draw_watts"

    Scenario: Grafana alerts on everything the Beszel hub alerts on
      Then these alerts watch what each Beszel alert watches:
        | Beszel        | alert             | for |
        | Status        | homelab-node-down | 10m |
        | Temperature   | homelab-hot       | 2m  |
        | Disk          | homelab-disk-full | 10m |
        | Memory        | homelab-memory    | 10m |
        | LoadAvg15     | homelab-load      | 15m |
        | SystemdFailed | homelab-fault     | 0s  |

  Rule: One overview shows the whole fleet
    Scenario: The home page is the fleet overview
      Then Grafana opens on the dashboard "homelab-fleet"
      And its first panel is a table with these columns:
        | column  |
        | Machine |
        | Status  |
        | CPU     |
        | Memory  |
        | Disk    |
        | Temp    |
        | GPU     |
        | Load    |
        | Faults  |
        | Uptime  |

    Scenario: The faults homelab finds reach Grafana
      Then the exporter reports the state of "homelab-fault@drives.service"
      And the exporter does not report the state of "cron.service"

  Rule: The public Grafana origin is measured when declared
    Scenario: A declared public origin that answers passes
      Given the fleet names the anchor "worker-one"
      And the fleet declares the observability public URL "https://grafana.example.com"
      And the observability playbook applies and both health endpoints answer
      And the public Grafana origin answers with this health:
        """
        {
          "database": "ok",
          "version": "13.4.1"
        }
        """
      When the observability hub is converged
      Then the observability hub check passes
      And the observability public-endpoint check passes

    Scenario: A declared public origin whose Grafana lost its database fails
      Given the fleet names the anchor "worker-one"
      And the fleet declares the observability public URL "https://grafana.example.com"
      And the observability playbook applies and both health endpoints answer
      And the public Grafana origin answers with this health:
        """
        {
          "database": "failing",
          "version": "13.4.1"
        }
        """
      When the observability hub is converged
      Then the observability public-endpoint check fails with "OBSERVABILITY_PUBLIC_ENDPOINT_OFFLINE"

    Scenario: A declared public origin that answers a tunnel error fails
      Given the fleet names the anchor "worker-one"
      And the fleet declares the observability public URL "https://grafana.example.com"
      And the observability playbook applies and both health endpoints answer
      And the public Grafana origin answers with a tunnel error
      When the observability hub is converged
      Then the observability hub check passes
      And the observability public-endpoint check fails with "OBSERVABILITY_PUBLIC_ENDPOINT_OFFLINE"

    Scenario: A declared public origin answering without Grafana health fails
      Given the fleet names the anchor "worker-one"
      And the fleet declares the observability public URL "https://grafana.example.com"
      And the observability playbook applies and both health endpoints answer
      And the public Grafana origin answers without Grafana health
      When the observability hub is converged
      Then the observability hub check passes
      And the observability public-endpoint check fails with "OBSERVABILITY_PUBLIC_ENDPOINT_OFFLINE"

    Scenario: No declared public origin adds no public-endpoint check
      Given the fleet names the anchor "worker-one"
      And the observability playbook applies and both health endpoints answer
      When the observability hub is converged
      Then there is one check

  Rule: Exporters bind to the tailnet address of their own machine
    Scenario: A worker installs its exporters on its tailnet address
      Given the observability agent playbook applies and the exporter is active
      When the observability agent is converged on "worker-one"
      Then the observability agent check passes
      And the observability agent playbook was given the tailnet address of "worker-one"

    Scenario: A fleet with monitoring disabled installs no exporters
      Given monitoring is disabled
      When the observability agent is converged on "worker-one"
      Then there are no checks

  Rule: A failure says which service is down and how to fix it
    Scenario: Grafana down names Grafana, its probe and its journal
      Given the fleet names the anchor "worker-one"
      And the observability playbook applies but Grafana does not answer
      When the observability hub is converged
      Then the observability hub check fails with a remedy naming "journalctl -u grafana.service -n 100"

  Rule: Playbooks do not widen what a pinned artifact or stale state can do
    Scenario: Extracted archives keep the extracting user's ownership
      Then every observability playbook extracts archives without ownership

    Scenario: Provisioned configuration comes from policy, not copied ports
      Then the datasource reads its port from policy
      And the scrape configuration times out a hung exporter

    Scenario: Stale exporters and gateway tokens are removed
      Then a worker without a GPU stops a stale GPU exporter
      And the hub removes a gateway token the scrape no longer uses

    Scenario: GPU thresholds track policy
      Then the GPU alert thresholds come from policy

  Rule: A worker's inference origin is measured wherever the hub runs
    The origin listens on loopback and its credential stays on the worker, so
    the hub cannot ask it. It writes its measurements to a file, which the
    worker's exporter serves to the hub with everything else.

    Scenario: The exporter serves the file the origin writes
      Then the origin writes its measurements to "/var/lib/node_exporter/inference/homelab-inference.prom"
      And the origin may write to the directory "/var/lib/node_exporter/inference"
      And the exporter serves the files of "/var/lib/node_exporter/inference"
      And the exporter serves the files of "/var/lib/node_exporter/textfile_collector"

    Scenario: A stopped origin leaves no measurements that look current
      Then a stopped origin removes "/var/lib/node_exporter/inference/homelab-inference.prom"
      And the alert "homelab-inference-origin-silent" reads "homelab-inference.prom"

    Scenario: A model is shown under the machine that serves it
      Then the hub keeps the machine that these jobs report for a model:
        | job             |
        | node_exporter   |
        | homelab_gateway |

  Rule: Inference throughput and concurrency are visible
    Scenario: The inference panels do not blame the place of the hub
      Then every inference panel without data says "No inference measurements in this period."

    Scenario: Decode speed is shown for every engine, not only llama.cpp
      Then the inference panel "Decode tokens per second" shows "homelab_inference_tokens_per_second"
      And the inference panel "Generated tokens per second" shows "homelab_inference_llama_predicted_tokens_total"
      And the inference panel "Prompt tokens per second" shows "homelab_inference_llama_prompt_tokens_total"
      And the inference panel "Prompt tokens from cache" shows "homelab_inference_llama_cached_prompt_tokens_total"

    Scenario: Concurrency is shown against slot capacity
      Then the inference panel "Concurrency (requests in flight)" shows "homelab_inference_active_requests"
      And the inference panel "Slot use" shows "homelab_inference_effective_slots"
      And the inference panel "Requests waiting for a slot" shows "homelab_inference_queue"
      And the inference panel "Last request latency" shows "homelab_inference_last_latency_ms"

    Scenario: Inference health is shown as error ratio and recoveries
      Then the inference panel "Error ratio" shows "homelab_inference_errors_total"
      And the inference panel "Recoveries per second" shows "homelab_inference_recoveries_total"

    Scenario: Inference alerts watch the gateway, its queue and slot use
      Then the alert "homelab-inference-gateway-down" reads "homelab_gateway"
      And the alert "homelab-inference-queue" reads "homelab_inference_queue"
      And the alert "homelab-inference-slot-starved" reads "homelab_inference_active_requests"
      And the alert "homelab-inference-engine-memory" reads "homelab_inference_engine_memory_limit_mib"
      And the alert "homelab-inference-engine-restarted" reads "homelab_inference_recoveries_total"
