Feature: Continuous experiment and hardware purchasing decision report
  The experiment report separates inference speed from engineering quality,
  compares measured performance against published assumptions, labels every
  claim with its epistemic basis and answers all nine hardware purchasing
  questions without extrapolating multi-GPU scaling linearly.

  Scenario: Measured sweeps and engineering evaluations produce an evidence-based RTX 5090 recommendation
    Given a rental lease "gpu-rtx5090-1" on "RTX 5090" running "Muse-Glimmer-1.5-30B-NVFP4" with 48 GPU-hours and 35.23 USD spent
    And measured benchmark sweeps achieving 205 tok/s at concurrency 1 and 9200 tok/s cold prefill at 32768 context
    And engineering evaluation outcomes of 14 independent, 3 after retries, 2 escalated, 1 incomplete, 0 regressions out of 20 tasks
    When the hardware purchasing decision report is generated
    Then the overall published achievement band is "75%"
    And all 9 purchasing decision questions are answered
    And the recommendation option is "1x-rtx-5090"
    And the markdown report distinguishes inference performance from engineering effectiveness
    And the markdown report warns against linear multi-GPU extrapolation

  Scenario: KV-cache exhaustion and OOM errors identify context as the primary bottleneck and recommend evaluating an RTX PRO 6000
    Given a rental lease "gpu-rtx5090-2" on "RTX 5090" running "Muse-Glimmer-1.5-30B-NVFP4" with 24 GPU-hours and 18.00 USD spent
    And production inference telemetry reporting 3 OOM errors and 96% max KV-cache utilization
    And engineering evaluation outcomes of 6 independent, 2 after retries, 4 escalated, 2 incomplete, 1 regression out of 14 tasks
    When the hardware purchasing decision report is generated
    Then the primary bottleneck category is "context"
    And the recommendation option is "1x-rtx-pro-6000"
    And all 9 purchasing decision questions are answered
