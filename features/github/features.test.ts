import { runFeatures } from '../support/gherkin';
import { ansibleAvailable } from '../support/ansible';
import './steps/steps';
import './steps/git-play';
import './steps/runners';
import './steps/shared-token';
import { GithubWorld, github } from './steps/world';

runFeatures({
  directory: import.meta.dir,
  steps: [github],
  world: () => new GithubWorld(),
  skip: (tags) => tags.includes('@ansible') && !ansibleAvailable,
});
