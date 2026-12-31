import type { FleetDefinition } from './definition';
import { inferenceNodes } from './inference';

/** The models on `node` that can call the metrics tools. */
export function chatModels(
  services: FleetDefinition['services'],
  node: string
): string[] {
  const placement =
    services.inference && inferenceNodes(services.inference)[node];
  return (placement?.models ?? [])
    .filter((model) => model.tools && model.state !== 'absent')
    .map((model) => model.model);
}
