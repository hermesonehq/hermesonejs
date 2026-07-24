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

export {
  add,
  fetchEntry,
  reportInstall,
  parseRef,
  registryApi,
  hermesHome,
  profileHome,
  activeProfile,
} from "./registry";
export type {
  EntryType,
  EntryManifest,
  ResolvedEntry,
  AddOptions,
  AddResult,
  AddProgressEvent,
} from "./registry";

export {
  connect,
  disconnect,
  doctor,
  status as connectStatus,
  update as updatePlugin,
  resolveHermes,
  pluginState,
  versionGte,
  PLUGIN_REPO,
  PLUGIN_NAME,
  MIN_HERMES_VERSION,
  HermesNotFoundError,
  HermesPathInvalidError,
} from "./connect";
export type {
  ConnectOptions,
  ConnectResult,
  ConnectProgressEvent,
  HermesEnv,
  PluginState,
  DoctorCheck,
} from "./connect";
