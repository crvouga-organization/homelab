import { runFeatures } from '../support/gherkin';
import { WorkloadWorld, workload } from './steps/world';
import './steps/histories';
import './steps/facts';
import './steps/numbers';
import './steps/capacity';
import './steps/benchmark';
import './steps/planning';
import './steps/hybrid';
import './steps/evaluation';
import './steps/command';

runFeatures({
  directory: import.meta.dir,
  steps: [workload],
  world: () => new WorkloadWorld(),
  timeoutMs: 20_000,
});
