import { runFeatures } from '../support/gherkin';
import { CliWorld, cli } from './steps/world';
import './steps/program';
import './steps/catalog';
import './steps/roster';
import './steps/machine';
import './steps/repair';
import './steps/menu';
import './steps/watch';
import './steps/validate';
import './steps/usage';
import './steps/dashboard';
import './steps/models';
import './steps/capabilities';
import './steps/cache';
import './steps/leftovers';

runFeatures({
  directory: import.meta.dir,
  steps: [cli],
  world: () => new CliWorld(),
  timeoutMs: 30_000,
});
