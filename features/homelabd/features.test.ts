import { runFeatures } from '../support/gherkin';
import { HomelabdWorld, homelabd } from './steps';

runFeatures({
  directory: import.meta.dir,
  steps: [homelabd],
  world: () => new HomelabdWorld(),
});
