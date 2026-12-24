import { runFeatures } from '../support/gherkin';
import { RentalWorld, rental } from './steps';

runFeatures({
  directory: import.meta.dir,
  steps: [rental],
  world: () => new RentalWorld(),
});
