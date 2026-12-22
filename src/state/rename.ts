import type { Rename } from '../../bootstrap/worker-renames';
import { parseConfig } from '../config';
import type { Enrollment } from '../machine/state';
import type { FleetConfig } from '../types';
import { loadEnrollment } from './enrollment';
import { adoptEarlier } from './legacy';
import { databasePath, stateRoot } from './paths';
import { STATE_ROSTER, readRosterText, writeRosterText } from './roster';
import { writeDocuments, type StoredName } from './store';
import { mutateState, type Standing, type StateContext } from './sync';
import {
  readWorkerStates,
  workerStatesText,
  type WorkerState,
} from './workers';

/** One entry of a record moved to another key; an entry the new key already
 * has wins, so a second run moves nothing.
 */
function moved<T>(
  entries: Record<string, T>,
  { from, to }: Rename
): Record<string, T> {
  const { [from]: entry, ...rest } = entries;
  return entry === undefined ? entries : { [to]: entry, ...rest };
}

const rosterText = (roster: FleetConfig, { from, to }: Rename, ssh: string) =>
  `${JSON.stringify(
    parseConfig({
      ...roster,
      nodes: roster.nodes.map((node) =>
        node.id === from ? { ...node, id: to, ssh } : node
      ),
    }),
    null,
    2
  )}\n`;

function renamedEnrollment(state: Enrollment, rename: Rename): Enrollment {
  const { [rename.to]: _tombstone, ...retired } = state.retired ?? {};
  return {
    ...state,
    ...(state.workers ? { workers: moved(state.workers, rename) } : {}),
    ...(state.retired ? { retired } : {}),
  };
}

/** Renames a machine in the fleet state: the configuration, the roster, the
 * enrollment and what is known of the worker (its pinned host key among it)
 * change in one transaction and one upload, so no reader ever sees a fleet
 * that knows the worker by two ids. Running it again changes nothing.
 */
export async function renameInState(
  context: StateContext,
  rename: Rename,
  change: {
    /** The configuration as it is to be stored. */
    definition: string;
    /** The roster's place, and what the worker is reached by now. */
    roster: string;
    ssh: string;
  },
  env = process.env
): Promise<Standing> {
  const { standing } = await mutateState(context, async () => {
    adoptEarlier(env);
    const documents: Partial<Record<StoredName, string>> = {
      definition: change.definition,
    };
    const text = await readRosterText(change.roster, env);
    const roster = text && parseConfig(JSON.parse(text) as unknown);
    if (roster && roster.nodes.some((node) => node.id === rename.from)) {
      const next = rosterText(roster, rename, change.ssh);
      // A roster in a file of the operator's own is no part of the state.
      if (change.roster === STATE_ROSTER) documents.roster = next;
      else await writeRosterText(change.roster, next, env);
    }
    const enrollment = await loadEnrollment(null, env);
    if (enrollment)
      documents.enrollment =
        JSON.stringify(renamedEnrollment(enrollment, rename)) + '\n';
    const states = readWorkerStates(env);
    if (states.workers[rename.from])
      documents.workers = workerStatesText({
        ...states,
        workers: moved<WorkerState>(states.workers, rename),
      });
    writeDocuments(databasePath(stateRoot(env)), documents);
  });
  return standing;
}
