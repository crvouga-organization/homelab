import { runFeatures } from '../support/gherkin';
import { pullSteps, PullWorld } from './steps';
import './pruning-steps';
import './fault-steps';

runFeatures({
  directory: import.meta.dir,
  steps: [pullSteps],
  world: () => new PullWorld(),
});
