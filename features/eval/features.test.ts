import { runFeatures } from '../support/gherkin';
import { EvalWorld, evalSteps } from './steps';

runFeatures({
  directory: import.meta.dir,
  steps: [evalSteps],
  world: () => new EvalWorld(),
  timeoutMs: 15_000,
});
