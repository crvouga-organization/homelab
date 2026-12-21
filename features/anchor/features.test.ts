import { runFeatures } from '../support/gherkin';
import { AnchorWorld, anchor } from './steps';

runFeatures({
  directory: import.meta.dir,
  steps: [anchor],
  world: () => new AnchorWorld(),
});
