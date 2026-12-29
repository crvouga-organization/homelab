import { diskGc } from './disk-gc';
import { idleReboot } from './idle-reboot';
import { installer } from './installer';
import { mise } from './mise';
import { releaseSmoke } from './release-smoke';
import { packageStores } from './package-stores';
import { pins } from './pins';
import { projectAction } from './project-action';
import { notes } from './release-notes';
import { releaseVersion } from './release-version';
import { t3Install } from './t3-install';
import { toolchain } from './toolchain';
import { unpackedPrograms } from './unpacked-programs';
import { worker } from './worker';
import { BootstrapWorld, common } from './world';

export { BootstrapWorld };
/** Every step of this area. */
export const bootstrap = [
  common,
  releaseVersion,
  installer,
  t3Install,
  toolchain,
  mise,
  worker,
  diskGc,
  idleReboot,
  pins,
  projectAction,
  releaseSmoke,
  packageStores,
  notes,
  unpackedPrograms,
];
