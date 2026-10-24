import {fileBundleStore, WIN_CLONE_DIR} from './bundles'
import {realPrlctl, type IPrlctl, type PrlVm} from './prlctl'

const onPath = (command: string): boolean => Bun.which(command) !== null

// A host without prlctl runs no Parallels guest, so it lists none and warns about nothing.
export const installedParallelsGuests =
  (installed: (command: string) => boolean = onPath, prlctl: () => IPrlctl = () => realPrlctl) =>
  (): PrlVm[] =>
    installed('prlctl') ? prlctl().list() : []

// main injects this into the lease shell, so the shared layer never loads prlctl itself.
export const PARALLELS_HOST = {parallelsGuests: installedParallelsGuests(), clones: {bundles: fileBundleStore, dir: WIN_CLONE_DIR}}
