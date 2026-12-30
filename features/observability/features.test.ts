import { runFeatures } from '../support/gherkin';
import { ObservabilityWorld, observability } from './steps';

runFeatures({
  directory: import.meta.dir,
  steps: [observability],
  world: () => new ObservabilityWorld(),
  timeoutMs: 30_000,
});
