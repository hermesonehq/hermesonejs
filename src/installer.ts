import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const REPO = "fathah/hermes-desktop";
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases`;
const STATE_DIR = join(homedir(), ".hermesone");
const STATE_FILE = join(STATE_DIR, "state.json");
const MAC_APP = "Hermes One.app";
const UA = { "User-Agent": "hermesone" };

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

export interface Release {
  tag_name: string;
  name: string;
  assets: ReleaseAsset[];
}

export interface State {
  version: string;
  installedAt: string;
}

export type Target = {
  platform: NodeJS.Platform;
  arch: string;
};

/** Structured progress, emitted so callers (CLI, programmatic) can render their
 *  own UI. The installer itself prints nothing. */
export type ProgressEvent =
  | { phase: "resolve" }
  | { phase: "resolved"; tag: string; asset: string; size: number; sha512: string | null }
  | { phase: "download"; downloaded: number; total: number | null }
  | { phase: "verify" }
  | { phase: "verified" }
  | { phase: "extract" }
  | { phase: "launch" }
  | { phase: "installed"; tag: string; installedTo?: string }
  | { phase: "up-to-date"; version: string };

export interface InstallOptions {
  /** Pin a specific release tag instead of the latest. Falls back to the
   *  HERMESONE_VERSION env var, then to the latest published release. */
  tag?: string;
  /** Proceed even when no published checksum can be found for the asset.
   *  Defaults to false (fail closed). Also enabled by HERMESONE_ALLOW_UNVERIFIED. */
  allowUnverified?: boolean;
  /** Optional progress callback. The installer logs nothing on its own. */
  onProgress?: (event: ProgressEvent) => void;
}

/** What an install would download — returned by `plan()` so callers can show
 *  the user the exact release/asset/checksum before anything runs. */
export interface InstallPlan {
  tag: string;
  asset: string;
  url: string;
  size: number;
  /** Expected sha512 (base64) from the release's checksum manifest, or null
   *  when the release publishes no checksum for this asset. */
  sha512: string | null;
}

export function getTarget(): Target {
  return { platform: process.platform, arch: process.arch };
}

export function selectAsset(assets: ReleaseAsset[], target: Target): ReleaseAsset | undefined {
  const names = assets.filter((a) => !a.name.endsWith(".blockmap"));

  if (target.platform === "darwin") {
    // Use the signed/notarized -mac.zip rather than the .dmg: it is the artifact
    // electron-builder publishes a sha512 for (so we can verify it), and it lets
    // us install the app directly into /Applications — no manual drag step.
    const tag = target.arch === "arm64" ? "arm64-mac.zip" : "x64-mac.zip";
    return names.find((a) => a.name.endsWith(tag));
  }
  if (target.platform === "win32") {
    return names.find((a) => a.name.endsWith("setup.exe"));
  }
  if (target.platform === "linux") {
    return names.find((a) => a.name.endsWith(".AppImage"));
  }
  return undefined;
}

function resolveTag(opts: InstallOptions): string | undefined {
  return opts.tag ?? process.env.HERMESONE_VERSION ?? undefined;
}

function allowUnverified(opts: InstallOptions): boolean {
  return opts.allowUnverified ?? Boolean(process.env.HERMESONE_ALLOW_UNVERIFIED);
}

/** Fetch a release by tag, or the latest when no tag is given. */
export async function fetchRelease(tag?: string): Promise<Release> {
  const url = tag ? `${RELEASES_API}/tags/${encodeURIComponent(tag)}` : `${RELEASES_API}/latest`;
  const res = await fetch(url, {
    headers: { Accept: "application/vnd.github+json", ...UA },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch release ${tag ?? "latest"}: ${res.status} ${res.statusText}`);
  }
  return (await res.json()) as Release;
}

/** Back-compat alias for the latest release. */
export async function fetchLatestRelease(): Promise<Release> {
  return fetchRelease();
}

// electron-builder publishes a per-platform manifest listing each artifact's
// base64 sha512. We use it as the integrity source for downloaded installers.
function manifestName(platform: NodeJS.Platform): string | undefined {
  if (platform === "darwin") return "latest-mac.yml";
  if (platform === "win32") return "latest.yml";
  if (platform === "linux") return "latest-linux.yml";
  return undefined;
}

function stripQuotes(value: string): string {
  return value.replace(/^['"]|['"]$/g, "").trim();
}

// Minimal parse of electron-builder's update manifest — maps each artifact
// file name to its base64 sha512. Avoids pulling in a YAML dependency.
export function parseChecksums(yml: string): Map<string, string> {
  const map = new Map<string, string>();
  let currentUrl: string | null = null;
  for (const line of yml.split(/\r?\n/)) {
    const urlMatch = line.match(/^\s*-?\s*url:\s*(.+?)\s*$/);
    if (urlMatch) {
      currentUrl = stripQuotes(urlMatch[1]);
      continue;
    }
    const shaMatch = line.match(/^\s*sha512:\s*(.+?)\s*$/);
    if (shaMatch && currentUrl) {
      const sha = stripQuotes(shaMatch[1]);
      map.set(currentUrl, sha);
      try {
        map.set(decodeURIComponent(currentUrl), sha);
      } catch {
        // currentUrl was not valid percent-encoding; the raw key above suffices.
      }
      currentUrl = null;
    }
  }
  return map;
}

function lookupChecksum(map: Map<string, string>, assetName: string): string | undefined {
  return (
    map.get(assetName) ??
    map.get(encodeURIComponent(assetName)) ??
    map.get(assetName.replace(/ /g, "%20"))
  );
}

async function fetchChecksums(
  release: Release,
  target: Target,
): Promise<Map<string, string> | null> {
  const name = manifestName(target.platform);
  if (!name) return null;
  const manifest = release.assets.find((a) => a.name === name);
  if (!manifest) return null;
  const res = await fetch(manifest.browser_download_url, { headers: UA });
  if (!res.ok) return null;
  return parseChecksums(await res.text());
}

async function fileSha512Base64(filePath: string): Promise<string> {
  const hash = createHash("sha512");
  // Cast as any to match the existing pipeline usage — avoids @types/node
  // stream-iterator typing friction in the dts build.
  await pipeline(createReadStream(filePath) as any, hash as any);
  return hash.digest("base64");
}

// Detects the version of an already-installed Hermes One app from disk, so we
// recognise installs done outside this tool (manual download, prior version).
async function detectInstalledVersion(target: Target): Promise<string | null> {
  if (target.platform === "darwin") {
    const candidates = [
      join("/Applications", MAC_APP, "Contents", "Info.plist"),
      join(homedir(), "Applications", MAC_APP, "Contents", "Info.plist"),
    ];
    for (const plist of candidates) {
      try {
        const xml = await readFile(plist, "utf8");
        const match = xml.match(
          /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/,
        );
        if (match) return match[1].trim();
      } catch {
        // try next candidate
      }
    }
  }
  return null;
}

export async function getInstalledVersion(): Promise<string | null> {
  const detected = await detectInstalledVersion(getTarget());
  if (detected) return detected;
  try {
    const raw = await readFile(STATE_FILE, "utf8");
    return (JSON.parse(raw) as State).version ?? null;
  } catch {
    return null;
  }
}

async function setInstalledVersion(version: string): Promise<void> {
  await mkdir(STATE_DIR, { recursive: true });
  const state: State = { version, installedAt: new Date().toISOString() };
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}

function normalize(tag: string): number[] {
  return tag.replace(/^v/, "").split(".").map((p) => parseInt(p, 10) || 0);
}

// Returns true when `latest` is a newer version than `current`.
export function isNewer(latest: string, current: string): boolean {
  const a = normalize(latest);
  const b = normalize(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

export async function downloadAsset(
  asset: ReleaseAsset,
  destDir: string,
  onBytes?: (downloaded: number, total: number | null) => void,
): Promise<string> {
  await mkdir(destDir, { recursive: true });
  const dest = join(destDir, asset.name);

  const res = await fetch(asset.browser_download_url, { headers: UA });
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download ${asset.name}: ${res.status} ${res.statusText}`);
  }

  const total = Number(res.headers.get("content-length")) || asset.size || null;
  const source = Readable.fromWeb(res.body as any);
  if (onBytes) {
    let downloaded = 0;
    source.on("data", (chunk: Buffer) => {
      downloaded += chunk.length;
      onBytes(downloaded, total);
    });
  }
  await pipeline(source as any, createWriteStream(dest));
  return dest;
}

// Run a command to completion (unlike the detached installer launches below).
function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} exited with code ${code}`)),
    );
  });
}

// macOS: the downloaded artifact is a signed/notarized .app inside a zip. Extract
// it and place it in Applications so it's ready to launch — no drag step. Updates
// replace the existing bundle in place.
async function installMacApp(zipPath: string): Promise<string> {
  const workDir = join(tmpdir(), "hermesone", `extract-${Date.now()}`);
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });

  // ditto preserves the bundle's code signature and metadata.
  await run("ditto", ["-x", "-k", zipPath, workDir]);

  const entries = await readdir(workDir);
  const appName = entries.find((e) => e.endsWith(".app"));
  if (!appName) {
    throw new Error(`No .app bundle found inside ${zipPath}`);
  }

  // Prefer /Applications; fall back to ~/Applications if it isn't writable.
  const destinations = [join("/Applications", appName), join(homedir(), "Applications", appName)];
  let installedTo: string | undefined;
  let lastErr: unknown;
  for (const dest of destinations) {
    try {
      await mkdir(dirname(dest), { recursive: true });
      await rm(dest, { recursive: true, force: true });
      await run("ditto", [join(workDir, appName), dest]);
      installedTo = dest;
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!installedTo) {
    throw lastErr instanceof Error ? lastErr : new Error("Failed to install the app bundle");
  }

  // Best-effort: clear any quarantine flag so the signed app launches cleanly.
  await run("xattr", ["-dr", "com.apple.quarantine", installedTo]).catch(() => {});
  await rm(workDir, { recursive: true, force: true }).catch(() => {});
  return installedTo;
}

export async function runInstaller(
  filePath: string,
  target: Target,
  emit: (event: ProgressEvent) => void = () => {},
): Promise<string | undefined> {
  if (target.platform === "darwin") {
    emit({ phase: "extract" });
    const installedTo = await installMacApp(filePath);
    emit({ phase: "launch" });
    // Launch the freshly installed app.
    spawn("open", [installedTo], { detached: true, stdio: "ignore" }).unref();
    return installedTo;
  }
  if (target.platform === "win32") {
    emit({ phase: "launch" });
    spawn(filePath, [], { detached: true, stdio: "ignore", shell: true }).unref();
    return undefined;
  }
  if (target.platform === "linux") {
    emit({ phase: "launch" });
    await chmod(filePath, 0o755);
    spawn(filePath, [], { detached: true, stdio: "ignore" }).unref();
    return undefined;
  }
  return undefined;
}

/** Resolve what an install would download, without downloading the installer. */
export async function plan(opts: InstallOptions = {}): Promise<InstallPlan> {
  const target = getTarget();
  const release = await fetchRelease(resolveTag(opts));
  const asset = selectAsset(release.assets, target);
  if (!asset) {
    throw new Error(
      `No Hermes One build available for ${target.platform}/${target.arch} in ${release.tag_name}`,
    );
  }
  const checksums = await fetchChecksums(release, target);
  const sha512 = checksums ? lookupChecksum(checksums, asset.name) ?? null : null;
  return {
    tag: release.tag_name,
    asset: asset.name,
    url: asset.browser_download_url,
    size: asset.size,
    sha512,
  };
}

async function downloadAndInstall(
  release: Release,
  target: Target,
  opts: InstallOptions,
): Promise<void> {
  const emit = opts.onProgress ?? (() => {});

  const asset = selectAsset(release.assets, target);
  if (!asset) {
    throw new Error(
      `No Hermes One build available for ${target.platform}/${target.arch} in ${release.tag_name}`,
    );
  }

  const checksums = await fetchChecksums(release, target);
  const expected = checksums ? lookupChecksum(checksums, asset.name) : undefined;

  if (!expected && !allowUnverified(opts)) {
    throw new Error(
      `No published checksum found for ${asset.name} in ${release.tag_name}. ` +
        `Refusing to install an unverified build. ` +
        `Set HERMESONE_ALLOW_UNVERIFIED=1 (or pass { allowUnverified: true }) to override.`,
    );
  }

  emit({ phase: "resolved", tag: release.tag_name, asset: asset.name, size: asset.size, sha512: expected ?? null });

  const filePath = await downloadAsset(asset, join(tmpdir(), "hermesone"), (downloaded, total) => {
    emit({ phase: "download", downloaded, total });
  });

  if (expected) {
    emit({ phase: "verify" });
    const actual = await fileSha512Base64(filePath);
    if (actual !== expected) {
      await rm(filePath, { force: true });
      throw new Error(
        `Checksum mismatch for ${asset.name}: expected ${expected}, got ${actual}. ` +
          `The download was deleted and nothing was installed.`,
      );
    }
    emit({ phase: "verified" });
  }

  const installedTo = await runInstaller(filePath, target, emit);
  await setInstalledVersion(release.tag_name);
  emit({ phase: "installed", tag: release.tag_name, installedTo });
}

export async function install(opts: InstallOptions = {}): Promise<void> {
  const emit = opts.onProgress ?? (() => {});
  const target = getTarget();
  emit({ phase: "resolve" });
  const release = await fetchRelease(resolveTag(opts));
  await downloadAndInstall(release, target, opts);
}

export async function update(opts: InstallOptions = {}): Promise<void> {
  const emit = opts.onProgress ?? (() => {});
  const target = getTarget();
  const current = await getInstalledVersion();
  emit({ phase: "resolve" });
  const release = await fetchRelease(resolveTag(opts));

  if (current && !isNewer(release.tag_name, current)) {
    emit({ phase: "up-to-date", version: current });
    return;
  }

  await downloadAndInstall(release, target, opts);
}
