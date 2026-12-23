Feature: What a model takes of one GPU, and whether an engine keeps to it
  A purchase turns on memory. Each model's cache follows from its published
  layers, and is checked against what engines said they needed. An engine
  that spreads a model over GPUs or outside them measures something else.

  Rule: The cache of a model follows from its own configuration

    Scenario: Sliding windows, sparse attention, recurrent states and drafts are counted
      # Muse Glimmer: 13 layers keep every token, 39 a window of 2,048; NVFP4
      # is 4 bits and a scale for each 16 values. The published engine logs
      # needed more than the formula, so the plan does as well.
      Then the KV cache takes:
        | model                | cache | formula | engine | planned | per request (MiB) |
        | Muse-Glimmer-1.5-30B | NVFP4 | 3744    | 4618.5 | 4618.5  | 79                |
        | Muse-Glimmer-1.5-30B | FP8   | 6656    | 7176.7 | 7176.7  | 79                |
        | Muse-Glimmer-1.5-30B | BF16  | 13312   | -      | 16421   | 118               |
        | Qwen4-35B-A3B        | NVFP4 | 6688    | -      | 7965.9  | 60                |
        | Qwen4-35B-A3B        | FP8   | 11616   | 13836  | 13836   | 60                |
        | Qwen3-Coder-30B-A3B  | 2 bytes | 98304 | -      | 98304   | 0                 |

    Scenario: Every recent profile can be traced to a commit
      Then each recent model names the commit it was read from

  Rule: An engine keeps the model on one GPU and in its memory

    Scenario Outline: "<engine>" is <rules>
      Then the engine "<engine>" is "<rules>" because "<reason>"

      Examples:
        | engine                                                                             | rules      | reason                     |
        | vllm serve Muse-Glimmer-1.5-30B --tensor-parallel-size 1                           | verified   | -                          |
        | vllm serve Muse-Glimmer-1.5-30B --tensor-parallel-size 2                           | violated   | split across GPUs          |
        | vllm serve Muse-Glimmer-1.5-30B --tensor_parallel_size=2                           | violated   | split across GPUs          |
        | vllm serve Muse-Glimmer-1.5-30B --cpu-offload-gb 8                                 | violated   | offloaded to host memory   |
        | vllm serve Muse-Glimmer-1.5-30B --kv-offloading-size 20                            | violated   | the KV cache is offloaded  |
        | vllm serve Muse-Glimmer-1.5-30B --config serve.yaml                                | unverified | a configuration file       |
        | vllm serve Qwen/Qwen4-35B-A3B-FP8                                                  | violated   | the n-gram table           |
        | vllm serve Qwen/Qwen4-35B-A3B-FP8 --engram-config.cpu_offload false                 | verified   | -                          |
        | python -m sglang.launch_server --model-path Qwen4-35B-A3B-NVFP4                    | violated   | --no-ple-offload-embedding |
        | python -m sglang.launch_server --model-path Qwen4-35B --no-ple-offload-embedding   | verified   | -                          |
        | python -m sglang.launch_server --model-path Muse-Glimmer --enable-hierarchical-cache | violated | the KV cache is offloaded  |
        | llama-server -m m.gguf -ngl 99 -sm none --cache-ram 0                              | verified   | -                          |
        | llama-server -m m.gguf -sm none --cache-ram 0                                      | violated   | layers may run on the CPU  |
        | llama-server -m m.gguf -ngl all -sm none                                           | violated   | cached in host memory      |

    Scenario: A machine is read, and no argument of the engine is repeated
      Then a machine that prints this has:
        """
        #gpus
        NVIDIA GeForce RTX 5090, 32607, 28672
        #memory
        MemTotal:       65536000 kB
        MemAvailable:   60000000 kB
        #engines
        /usr/bin/python3
        /usr/bin/vllm
        serve
        Muse-Glimmer-1.5-30B-NVFP4
        --api-key
        secret
        --cpu-offload-gb
        4
        #swapped 0
        ---
        gpus NVIDIA GeForce RTX 5090
        used 28
        rules violated
        weights are offloaded to host memory
        """

    Scenario: A memory shared with the system is read from the system
      Then a machine that prints this has:
        """
        #gpus
        NVIDIA GB10, [N/A], [N/A]
        #memory
        MemTotal:       125829120 kB
        MemAvailable:   20971520 kB
        #engines
        ---
        gpus NVIDIA GB10
        used 100
        rules unverified
        no engine was found on that machine
        """

    Scenario: A swapped-out engine is on a disk
      Then a machine that prints this has:
        """
        #gpus
        #memory
        #engines
        vllm
        serve
        m
        --port
        8000
        #swapped 9000000
        ---
        gpus none
        used unknown
        rules violated
        the engine is partly swapped to disk
        """

  Rule: Engines are asked in their own words

    Scenario: vLLM
      Then metrics are read:
        """
        # HELP vllm:num_requests_running Running.
        vllm:num_requests_running{engine="0",model_name="m"} 3.0
        vllm:num_requests_waiting{engine="0",model_name="m"} 2.0
        vllm:prefix_cache_queries_total{engine="0"} 1000.0
        vllm:prefix_cache_hits_total{engine="0"} 900.0
        vllm:kv_cache_usage_perc{engine="0"} 0.5
        vllm:cache_config_info{block_size="16",num_gpu_blocks="1000"} 1.0
        ---
        running 3
        waiting 2
        queried 1000
        hit 900
        cache 0.5
        capacity 16000
        """

    Scenario: SGLang
      Then metrics are read:
        """
        sglang:num_running_reqs{model_name="m"} 3.0
        sglang:prompt_tokens_total{model_name="m"} 1000.0
        sglang:cached_tokens_total{cache_source="device"} 700.0
        sglang:cached_tokens_total{cache_source="other"} 100.0
        sglang:max_total_num_tokens{model_name="m"} 16000.0
        ---
        running 3
        queried 1000
        hit 800
        capacity 16000
        """
