export {
  install,
  update,
  plan,
  getInstalledVersion,
  fetchRelease,
  fetchLatestRelease,
  parseChecksums,
  selectAsset,
  getTarget,
  isNewer,
} from "./installer";
export type {
  Release,
  ReleaseAsset,
  State,
  Target,
  InstallOptions,
  InstallPlan,
  ProgressEvent,
} from "./installer";
