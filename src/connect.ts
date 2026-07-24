// `hermesone connect` — connect an existing Hermes Agent installation to the
// Hermes One ecosystem by installing + enabling the `hermesone-connect` plugin.
//
// The plugin (a Python Hermes Agent plugin) is the actual integration layer;
// this command just detects Hermes, installs the plugin the way Hermes Agent
// expects, enables it, and verifies it loaded. Account login itself happens via
// `hermes one login`, which the plugin adds.
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { findHermesCli, hermesHome, looksLikeHermesHome } from "./registry";

/** GitHub slug used by `hermes plugins install <owner/repo>`. */
export const PLUGIN_REPO = "hermesonehq/hermesone-connect";
/** Plugin key as it appears in `hermes plugins list` / config `plugins.enabled`. */
export const PLUGIN_NAME = "hermesone-connect";
/** Minimum Hermes Agent version known to support this plugin (manifest v1). */
export const MIN_HERMES_VERSION = "0.17.0";

const IS_WINDOWS = process.platform === "win32";

export interface ConnectOptions {
  /** Override auto-detection: a Hermes home dir or a `hermes` binary path. */
  hermesPath?: string;
  /** Non-interactive: proceed without prompting. */
  yes?: boolean;
  onProgress?: (e: ConnectProgressEvent) => void;
}

export type ConnectProgressEvent =
  | { phase: "detect" }
  | { phase: "detected"; hermes: string; home: string; version: string | null }
  | { phase: "install" }
  | { phase: "enable" }
  | { phase: "configure" }
  | { phase: "verify" };

export type PluginState = "enabled" | "disabled" | "not-installed";

export interface HermesEnv {
  hermes: string;
  home: string;
  version: string | null;
}

export interface ConnectResult extends HermesEnv {
  state: PluginState;
  verified: boolean;
}

// ---- process helper --------------------------------------------------------
function runHermes(
  hermes: string,
  args: string[],
  home: string,
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(hermes, args, {
    env: { ...process.env, HERMES_HOME: home },
    encoding: "utf-8",
    timeout: 120_000,
  });
  return {
    status: res.status ?? (res.error ? -1 : 1),
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

const ANSI = /\[[0-9;]*m/g;

function parseVersion(out: string): string | null {
  const m = out.replace(ANSI, "").match(/v?(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

/** true when `have` >= `min` by semantic (numeric) comparison. */
export function versionGte(have: string | null, min: string): boolean {
  if (!have) return false;
  const a = have.split(".").map((n) => parseInt(n, 10));
  const b = min.split(".").map((n) => parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

// ---- detection -------------------------------------------------------------
export class HermesNotFoundError extends Error {}
export class HermesPathInvalidError extends Error {
  constructor(public readonly path: string) {
    super(`No Hermes Agent installation was found at:\n\n${path}`);
  }
}

/**
 * Resolve which `hermes` binary + HERMES_HOME to operate on.
 *
 * `hermesPath` may be a `hermes` binary or a Hermes home/install dir. Without
 * it we probe the PATH + the venv under the default home.
 */
export function resolveHermes(hermesPath?: string): HermesEnv {
  let hermes: string | null = null;
  let home = hermesHome();

  if (hermesPath) {
    const trimmed = hermesPath.trim();
    if (!existsSync(trimmed)) throw new HermesPathInvalidError(trimmed);
    const isDir = statSync(trimmed).isDirectory();
    if (isDir) {
      // Treat as a Hermes home / install dir.
      const venvBin = join(
        trimmed,
        "hermes-agent",
        ".venv",
        IS_WINDOWS ? "Scripts" : "bin",
        IS_WINDOWS ? "hermes.exe" : "hermes",
      );
      if (existsSync(venvBin)) hermes = venvBin;
      else if (looksLikeHermesHome(trimmed) || existsSync(join(trimmed, "hermes-agent"))) {
        home = trimmed;
        hermes = findHermesCli();
      } else {
        throw new HermesPathInvalidError(trimmed);
      }
      if (looksLikeHermesHome(trimmed)) home = trimmed;
    } else {
      // Treat as a direct binary.
      hermes = trimmed;
    }
  } else {
    hermes = findHermesCli();
  }

  if (!hermes) throw new HermesNotFoundError("Hermes Agent was not detected.");

  const probe = runHermes(hermes, ["--version"], home);
  const version = parseVersion(probe.stdout || probe.stderr);
  return { hermes, home, version };
}

// ---- plugin state ----------------------------------------------------------
/** Inspect `hermes plugins list` for this plugin's install/enable state. */
export function pluginState(env: HermesEnv): PluginState {
  const { stdout, stderr } = runHermes(env.hermes, ["plugins", "list"], env.home);
  const text = (stdout + "\n" + stderr).replace(ANSI, "");
  // The table renders one row per plugin: `… name … state …`. Match the row
  // that mentions our plugin and read the nearest state token.
  const line = text.split("\n").find((l) => l.includes(PLUGIN_NAME));
  if (!line) return "not-installed";
  if (/not enabled|disabled/i.test(line)) return "disabled";
  if (/enabled/i.test(line)) return "enabled";
  return "disabled";
}

// ---- operations ------------------------------------------------------------
/** Detect → install (if needed) → enable → verify. */
export async function connect(opts: ConnectOptions = {}): Promise<ConnectResult> {
  const emit = opts.onProgress ?? (() => {});

  emit({ phase: "detect" });
  const env = resolveHermes(opts.hermesPath);
  emit({ phase: "detected", ...env });

  if (!versionGte(env.version, MIN_HERMES_VERSION)) {
    throw new Error(
      `Hermes Agent ${env.version ?? "(unknown)"} is older than the minimum ` +
        `supported ${MIN_HERMES_VERSION}. Update Hermes Agent and retry.`,
    );
  }

  let state = pluginState(env);

  if (state === "not-installed") {
    emit({ phase: "install" });
    const r = runHermes(env.hermes, ["plugins", "install", PLUGIN_REPO, "--enable"], env.home);
    if (r.status !== 0) {
      throw new Error(
        `Plugin install failed (hermes plugins install ${PLUGIN_REPO}):\n` +
          (r.stderr.trim() || r.stdout.trim() || `exit ${r.status}`),
      );
    }
    state = "enabled";
  } else if (state === "disabled") {
    emit({ phase: "enable" });
    const r = runHermes(env.hermes, ["plugins", "enable", PLUGIN_NAME], env.home);
    if (r.status !== 0) {
      throw new Error(`Plugin enable failed:\n${r.stderr.trim() || r.stdout.trim()}`);
    }
    state = "enabled";
  }

  // Verify by driving the command the plugin registers. `hermes one status`
  // only exits 0 when the plugin actually loaded and wired its CLI command.
  emit({ phase: "verify" });
  const verify = runHermes(env.hermes, ["one", "status"], env.home);
  const verified = verify.status === 0;

  return { ...env, state, verified };
}

/** Disable the plugin (optionally remove it entirely with `purge`). */
export async function disconnect(
  opts: { hermesPath?: string; purge?: boolean } = {},
): Promise<HermesEnv & { removed: boolean }> {
  const env = resolveHermes(opts.hermesPath);
  runHermes(env.hermes, ["plugins", "disable", PLUGIN_NAME], env.home);
  let removed = false;
  if (opts.purge) {
    const r = runHermes(env.hermes, ["plugins", "remove", PLUGIN_NAME], env.home);
    removed = r.status === 0;
  }
  return { ...env, removed };
}

/** Report current connection state without changing anything. */
export async function status(opts: { hermesPath?: string } = {}): Promise<ConnectResult> {
  const env = resolveHermes(opts.hermesPath);
  const state = pluginState(env);
  const verified =
    state === "enabled" && runHermes(env.hermes, ["one", "status"], env.home).status === 0;
  return { ...env, state, verified };
}

/** Update the installed plugin to the latest published version. */
export async function update(
  opts: { hermesPath?: string } = {},
): Promise<HermesEnv & { updated: boolean; message: string }> {
  const env = resolveHermes(opts.hermesPath);
  const r = runHermes(env.hermes, ["plugins", "update", PLUGIN_NAME], env.home);
  return {
    ...env,
    updated: r.status === 0,
    message: (r.stdout + r.stderr).replace(ANSI, "").trim(),
  };
}

export interface DoctorCheck {
  label: string;
  ok: boolean;
  detail: string;
}

/** Diagnose the Hermes install + plugin wiring; returns a list of checks. */
export async function doctor(opts: { hermesPath?: string } = {}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  let env: HermesEnv;
  try {
    env = resolveHermes(opts.hermesPath);
  } catch (err) {
    checks.push({
      label: "Hermes Agent",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
    return checks;
  }

  checks.push({ label: "Hermes CLI", ok: true, detail: env.hermes });
  checks.push({ label: "HERMES_HOME", ok: existsSync(env.home), detail: env.home });
  checks.push({
    label: "Version",
    ok: versionGte(env.version, MIN_HERMES_VERSION),
    detail: `${env.version ?? "unknown"} (min ${MIN_HERMES_VERSION})`,
  });

  const state = pluginState(env);
  checks.push({
    label: "Plugin",
    ok: state === "enabled",
    detail: state === "enabled" ? "installed & enabled" : state,
  });

  if (state === "enabled") {
    const loaded = runHermes(env.hermes, ["one", "status"], env.home).status === 0;
    checks.push({
      label: "hermes one",
      ok: loaded,
      detail: loaded ? "command registered" : "command not responding",
    });
  }

  return checks;
}
