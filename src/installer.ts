import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const REPO = "fathah/hermes-desktop";
const LATEST_RELEASE_API = `https://api.github.com/repos/${REPO}/releases/latest`;
const STATE_DIR = join(homedir(), ".hermesone");
const STATE_FILE = join(STATE_DIR, "state.json");
const MAC_APP = "Hermes One.app";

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

export function getTarget(): Target {
  return { platform: process.platform, arch: process.arch };
}

export function selectAsset(assets: ReleaseAsset[], target: Target): ReleaseAsset | undefined {
  const names = assets.filter((a) => !a.name.endsWith(".blockmap"));

  if (target.platform === "darwin") {
    const tag = target.arch === "arm64" ? "arm64.dmg" : "x64.dmg";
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

export async function fetchLatestRelease(): Promise<Release> {
  const res = await fetch(LATEST_RELEASE_API, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "hermesone" },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch latest release: ${res.status} ${res.statusText}`);
  }
  return (await res.json()) as Release;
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

export async function downloadAsset(asset: ReleaseAsset, destDir: string): Promise<string> {
  await mkdir(destDir, { recursive: true });
  const dest = join(destDir, asset.name);

  const res = await fetch(asset.browser_download_url, { headers: { "User-Agent": "hermesone" } });
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download ${asset.name}: ${res.status} ${res.statusText}`);
  }
  await pipeline(Readable.fromWeb(res.body as any) as any, createWriteStream(dest));
  return dest;
}

export async function runInstaller(filePath: string, target: Target): Promise<void> {
  if (target.platform === "darwin") {
    spawn("open", [filePath], { detached: true, stdio: "ignore" }).unref();
    return;
  }
  if (target.platform === "win32") {
    spawn(filePath, [], { detached: true, stdio: "ignore", shell: true }).unref();
    return;
  }
  if (target.platform === "linux") {
    await chmod(filePath, 0o755);
    spawn(filePath, [], { detached: true, stdio: "ignore" }).unref();
    return;
  }
}

async function downloadAndInstall(release: Release, target: Target): Promise<void> {
  const asset = selectAsset(release.assets, target);
  if (!asset) {
    throw new Error(
      `No Hermes Desktop build available for ${target.platform}/${target.arch} in ${release.tag_name}`,
    );
  }

  console.log(`[hermesone] Downloading ${asset.name} (${release.tag_name})...`);
  const filePath = await downloadAsset(asset, join(tmpdir(), "hermesone"));

  console.log(`[hermesone] Launching installer: ${filePath}`);
  await runInstaller(filePath, target);
  await setInstalledVersion(release.tag_name);
}

export async function install(): Promise<void> {
  const target = getTarget();
  console.log(`[hermesone] Detected ${target.platform}/${target.arch}`);
  const release = await fetchLatestRelease();
  await downloadAndInstall(release, target);
}

export async function update(): Promise<void> {
  const target = getTarget();
  const current = await getInstalledVersion();
  const release = await fetchLatestRelease();

  if (!current) {
    console.log("[hermesone] No existing install found. Installing latest...");
    await downloadAndInstall(release, target);
    return;
  }

  if (!isNewer(release.tag_name, current)) {
    console.log(`[hermesone] Up to date (${current}).`);
    return;
  }

  console.log(`[hermesone] Updating ${current} -> ${release.tag_name}...`);
  await downloadAndInstall(release, target);
}
