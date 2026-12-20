import { runFeatures } from '../support/gherkin';
import { CoreWorld, core } from './steps';

runFeatures({
  directory: import.meta.dir,
  steps: [core],
  world: () => new CoreWorld(),
  // `@linux` needs flock(1).
  skip: (tags) => tags.includes('@linux') && process.platform !== 'linux',
  timeoutMs: 20_000,
});
