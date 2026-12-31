import { afterAll } from 'bun:test';
import { ansibleAvailable } from '../support/ansible';
import { runFeatures } from '../support/gherkin';
import { MonitoringWorld, monitoring } from './steps/world';
import { discardAgentBox } from './steps/agent-box';
import { discardFaultBox } from './steps/fault-box';
import './steps/agents';
import './steps/session-box';
import './steps/origin-box';
import './steps/anchor';
import './steps/inference-origin';
import './steps/inference-public';
import './steps/chat';
import './steps/hub';
import './steps/backups';
import './steps/watchdog';
import './steps/t3-stability';

// The agent's playbook on a disposable systemd machine downloads the pinned
// agent: run on request.
//   HOMELAB_TEST_AGENT_BOX=1 bun test features/monitoring
runFeatures({
  directory: import.meta.dir,
  steps: [monitoring],
  world: () => new MonitoringWorld(),
  // `@slow` scenarios get ten times this: building the machine takes minutes.
  timeoutMs: 30_000,
  skip: (tags) =>
    // Takes a real flock(1), which macOS does not have.
    (tags.includes('@linux') && process.platform !== 'linux') ||
    (tags.includes('@ansible') && !ansibleAvailable) ||
    (tags.includes('@agent-box') && !process.env['HOMELAB_TEST_AGENT_BOX']),
});

// Removing the machines can take longer than a hook's default five seconds.
afterAll(() => Promise.all([discardAgentBox(), discardFaultBox()]), 120_000);
