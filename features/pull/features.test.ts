import { runFeatures } from '../support/gherkin';
import { pullSteps, PullWorld } from './steps';
import './pruning-steps';

runFeatures({
  directory: import.meta.dir,
  steps: [pullSteps],
  world: () => new PullWorld(),
});
