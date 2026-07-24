/**
 * `hermesone add <type>/<id>` — install a registry entry (skill / mcp / agent /
 * workflow) into the local Hermes setup, then report the install to the registry
 * web API so its download counter ticks.
 *
 * The install model mirrors the Hermes desktop app (hermes-desktop
 * `src/main/registry.ts`) so entries installed here are picked up by the same
 * agent: entry files come from raw GitHub, MCPs are spliced into the profile's
 * `config.yaml`, and agents become cloned Hermes profiles. The one thing the
 * desktop doesn't do — and the reason this command exists in the CLI — is the
 * POST to the web API that increments and returns the download count.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

const IS_WINDOWS = process.platform === "win32";

// Where files are pulled from. The catalog is the hermes-registry GitHub repo;
// the web API (download counter + entry resolution) is a separate deployment.
const REGISTRY_REPO = "fathah/hermes-registry";
const REGISTRY_BRANCH = "main";
const RAW_BASE = `https://raw.githubusercontent.com/${REGISTRY_REPO}/refs/heads/${REGISTRY_BRANCH}`;
const TREE_URL = `https://api.github.com/repos/${REGISTRY_REPO}/git/trees/${REGISTRY_BRANCH}?recursive=1`;
const INDEX_URL = `${RAW_BASE}/index.json`;

/** Registry web base. Overridable for self-hosting / local dev. */
export function registryApi(): string {
  return (process.env.HERMESONE_REGISTRY || "https://registry.hermesone.org").replace(
    /\/+$/,
    "",
  );
}

const UA = { "User-Agent": "hermesone" };

/** Fetch with a few retries — raw.githubusercontent's CDN occasionally returns
 *  a transient non-2xx for a path that exists, which would otherwise abort an
 *  install mid-folder. Retries on network errors and any non-2xx response,
 *  returning the last response so callers still see a genuine 404. */
async function fetchRetry(url: string, init?: RequestInit, attempts = 3): Promise<Response> {
  let lastErr: unknown;
  let lastRes: Response | undefined;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, init);
      if (res.ok) return res;
      lastRes = res;
    } catch (err) {
      lastErr = err;
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 250 * (i + 1)));
  }
  if (lastRes) return lastRes;
  throw lastErr instanceof Error ? lastErr : new Error(`Failed to fetch ${url}`);
}

export type EntryType = "skill" | "mcp" | "agent" | "workflow";
const ENTRY_TYPES: EntryType[] = ["skill", "mcp", "agent", "workflow"];

export interface EntryManifest {
  description?: string;
  transport?: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  entry?: string;
  license?: string;
}

/** What we need to resolve before installing — from the web API or index.json. */
export interface ResolvedEntry {
  type: EntryType;
  id: string;
  name: string;
  version?: string;
  category?: string;
  /** Folder for the entry within the registry repo, e.g. "mcp/github". */
  path?: string;
  manifest?: EntryManifest | null;
}

export interface AddOptions {
  /** Hermes profile to install into. Defaults to the active profile. */
  profile?: string;
  onProgress?: (event: AddProgressEvent) => void;
}

export interface AddResult {
  type: EntryType;
  id: string;
  name: string;
  /** Filesystem location written to (folder, config.yaml, or new profile). */
  installedTo?: string;
  /** New download count from the registry, or null if the call didn't land. */
  downloads: number | null;
}

export type AddProgressEvent =
  | { phase: "add-resolve" }
  | { phase: "add-resolved"; name: string; version?: string }
  | { phase: "add-download" }
  | { phase: "add-configure" }
  | { phase: "add-installed"; installedTo?: string }
  | { phase: "add-counted"; downloads: number | null };

// ---- Paths (mirror hermes-desktop utils) -----------------------------------

/** Resolve the Hermes data dir: HERMES_HOME → ~/.hermes (or %LOCALAPPDATA%\hermes). */
export function hermesHome(): string {
  const env = process.env.HERMES_HOME?.trim();
  if (env) return env;
  const homeDot = join(homedir(), ".hermes");
  if (!IS_WINDOWS) return homeDot;
  const localApp = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "hermes") : null;
  // Prefer whichever already has Hermes data; else fall back to the installer default.
  if (localApp && looksLikeHermesHome(localApp)) return localApp;
  if (looksLikeHermesHome(homeDot)) return homeDot;
  return localApp ?? homeDot;
}

export function looksLikeHermesHome(dir: string): boolean {
  if (!existsSync(dir)) return false;
  return (
    existsSync(join(dir, "hermes-agent")) ||
    existsSync(join(dir, "config.yaml")) ||
    existsSync(join(dir, "active_profile")) ||
    existsSync(join(dir, ".env"))
  );
}

const VALID_PROFILE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

function normalizeProfile(profile?: string): string | undefined {
  if (!profile || profile === "default") return undefined;
  if (!VALID_PROFILE.test(profile)) {
    throw new Error(`Invalid profile name: ${profile}`);
  }
  return profile;
}

/** default → ~/.hermes; named → ~/.hermes/profiles/<name>. */
export function profileHome(profile?: string): string {
  const home = hermesHome();
  const normalized = normalizeProfile(profile);
  return normalized ? join(home, "profiles", normalized) : home;
}

/** Active profile name from ~/.hermes/active_profile, or "default". */
export function activeProfile(): string {
  try {
    const name = readFileSync(join(hermesHome(), "active_profile"), "utf-8").trim();
    return name || "default";
  } catch {
    return "default";
  }
}

// ---- Filesystem helper (ported from desktop safeWriteFile) -----------------

function safeWriteFile(filePath: string, content: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tempPath = join(
    dir,
    `.${basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  let tempWritten = false;
  try {
    writeFileSync(tempPath, content, "utf-8");
    tempWritten = true;
    renameSync(tempPath, filePath);
  } catch (err) {
    if (tempWritten) {
      try {
        unlinkSync(tempPath);
      } catch {
        /* best-effort cleanup; preserve the original error */
      }
    }
    throw err;
  }
}

// ---- Ref parsing & resolution ----------------------------------------------

/** Parse "<type>/<id>" where id may itself contain "/" (author/name). */
export function parseRef(ref: string): { type: EntryType; id: string } {
  const trimmed = (ref ?? "").trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new Error(
      `Expected "<type>/<id>" (e.g. "mcp/github" or "skill/foo"), got "${ref}".`,
    );
  }
  const type = trimmed.slice(0, slash) as EntryType;
  const id = trimmed.slice(slash + 1);
  if (!ENTRY_TYPES.includes(type)) {
    throw new Error(`Unknown entry type "${type}". Use one of: ${ENTRY_TYPES.join(", ")}.`);
  }
  return { type, id };
}

interface IndexEntry {
  id: string;
  type: EntryType;
  name?: string;
  version?: string;
  category?: string;
  path?: string;
}

/** Resolve an entry via the web API, falling back to raw index.json. */
export async function fetchEntry(type: EntryType, id: string): Promise<ResolvedEntry> {
  // Preferred: the web API returns the entry + resolved manifest in one call.
  try {
    const res = await fetch(
      `${registryApi()}/api/entries/${type}/${encodeURIComponent(id)}`,
      { headers: { Accept: "application/json", ...UA } },
    );
    if (res.ok) {
      const data = (await res.json()) as {
        entry?: IndexEntry;
        manifest?: EntryManifest | null;
      };
      if (data.entry) {
        return {
          type,
          id,
          name: data.entry.name || id,
          version: data.entry.version,
          category: data.entry.category,
          path: data.entry.path,
          manifest: data.manifest ?? null,
        };
      }
    }
  } catch {
    /* fall through to index.json */
  }

  // Fallback: scan the catalog directly from GitHub.
  const res = await fetchRetry(INDEX_URL, { headers: UA });
  if (!res.ok) throw new Error(`Could not reach the registry (${res.status}).`);
  const index = (await res.json()) as { entries?: IndexEntry[] };
  const entry = (index.entries ?? []).find((e) => e.type === type && e.id === id);
  if (!entry) throw new Error(`Entry not found in registry: ${type}/${id}`);
  return {
    type,
    id,
    name: entry.name || id,
    version: entry.version,
    category: entry.category,
    path: entry.path,
    manifest: type === "mcp" || type === "agent" ? await fetchManifest(entry.path) : null,
  };
}

async function fetchManifest(path?: string): Promise<EntryManifest | null> {
  if (!path) return null;
  try {
    const res = await fetchRetry(`${RAW_BASE}/${path}/manifest.json`, { headers: UA });
    if (!res.ok) return null;
    return (await res.json()) as EntryManifest;
  } catch {
    return null;
  }
}

async function tryFetchText(path: string): Promise<string> {
  try {
    const res = await fetchRetry(`${RAW_BASE}/${path}`, { headers: UA });
    if (!res.ok) return "";
    const text = await res.text();
    return text.trim() ? text : "";
  } catch {
    return "";
  }
}

// ---- Folder download (skills / workflows) ----------------------------------

interface TreeBlob {
  path: string;
  type: string;
}

/** All file paths under a repo folder, via the recursive git tree. */
async function listFolderFiles(folder: string): Promise<string[]> {
  const res = await fetchRetry(TREE_URL, { headers: { Accept: "application/vnd.github+json", ...UA } });
  if (!res.ok) throw new Error(`Could not list files (git tree ${res.status}).`);
  const json = (await res.json()) as { tree?: TreeBlob[] };
  const prefix = `${folder}/`;
  return (json.tree ?? [])
    .filter((b) => b.type === "blob" && b.path.startsWith(prefix))
    .map((b) => b.path);
}

/** Download every file under a repo folder into a local directory. */
async function downloadFolder(repoFolder: string, destDir: string): Promise<void> {
  const files = await listFolderFiles(repoFolder);
  if (files.length === 0) throw new Error("No files found for this entry.");
  for (const file of files) {
    const rel = file.slice(repoFolder.length + 1);
    const res = await fetchRetry(`${RAW_BASE}/${file}`, { headers: UA });
    if (!res.ok) throw new Error(`Download failed for ${rel} (${res.status}).`);
    safeWriteFile(join(destDir, rel), await res.text());
  }
}

// ---- MCP → config.yaml (ported from desktop) -------------------------------

function yamlScalar(value: string): string {
  return /[:#{}[\],&*?|<>=!%@`"']/.test(value) || value.trim() !== value
    ? JSON.stringify(value)
    : value;
}

/** Render one MCP server as the indented YAML block the engine expects. */
function renderMcpYaml(id: string, m: EntryManifest): string {
  const lines: string[] = [`  ${id}:`];
  const remote = !!m.url || m.transport === "http" || m.transport === "sse";
  if (remote) {
    if (m.url) lines.push(`    url: ${yamlScalar(m.url)}`);
    if (m.transport === "sse") lines.push(`    transport: sse`);
    if (m.headers && Object.keys(m.headers).length) {
      lines.push(`    headers:`);
      for (const [k, v] of Object.entries(m.headers)) lines.push(`      ${k}: ${yamlScalar(String(v))}`);
    }
  } else {
    if (m.command) lines.push(`    command: ${yamlScalar(m.command)}`);
    if (m.args?.length) {
      lines.push(`    args:`);
      for (const a of m.args) lines.push(`      - ${yamlScalar(String(a))}`);
    }
    if (m.env && Object.keys(m.env).length) {
      lines.push(`    env:`);
      for (const [k, v] of Object.entries(m.env)) lines.push(`      ${k}: ${yamlScalar(String(v))}`);
    }
  }
  lines.push(`    enabled: true`);
  return lines.join("\n") + "\n";
}

/** Splice the server under `mcp_servers:` in the profile's config.yaml. */
function installMcp(entry: ResolvedEntry, profile?: string): string {
  const m = entry.manifest;
  if (!m || (!m.url && !m.command)) {
    throw new Error("MCP manifest has no connection config (url or command).");
  }
  const configPath = join(profileHome(profile), "config.yaml");
  let content = existsSync(configPath) ? readFileSync(configPath, "utf-8") : "";
  const sectionRe = /^mcp_servers:\s*\n/m;

  if (new RegExp(`^[ ]{2}${escapeRe(entry.id)}:\\s*$`, "m").test(content)) {
    throw new Error(`MCP "${entry.id}" is already configured in ${configPath}.`);
  }
  const block = renderMcpYaml(entry.id, m);
  if (sectionRe.test(content)) {
    content = content.replace(sectionRe, (mm) => mm + block);
  } else {
    if (content.length && !content.endsWith("\n")) content += "\n";
    content += `mcp_servers:\n${block}`;
  }
  safeWriteFile(configPath, content);
  return configPath;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---- Agent → cloned profile (mirror desktop) -------------------------------

/** Find a usable `hermes` CLI: PATH first, then a venv under the Hermes home. */
export function findHermesCli(): string | null {
  const candidates = [
    "hermes",
    join(hermesHome(), "hermes-agent", ".venv", "bin", IS_WINDOWS ? "hermes.exe" : "hermes"),
    join(hermesHome(), "hermes-agent", ".venv", "Scripts", "hermes.exe"),
  ];
  for (const bin of candidates) {
    try {
      const probe = spawnSync(bin, ["--version"], { stdio: "ignore" });
      if (!probe.error && (probe.status === 0 || probe.status === 1)) return bin;
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Clone a profile named after the agent and write its AGENT.md as SOUL.md. */
async function installAgent(entry: ResolvedEntry): Promise<string> {
  const hermes = findHermesCli();
  if (!hermes) {
    throw new Error(
      "Installing an agent requires the Hermes agent CLI, which wasn't found. " +
        "Install Hermes first (or set HERMES_HOME), then retry.",
    );
  }
  try {
    execFileSync(hermes, ["profile", "create", entry.id, "--clone"], {
      cwd: join(hermesHome(), "hermes-agent"),
      env: { ...process.env, HERMES_HOME: hermesHome() },
      stdio: "pipe",
      timeout: 30_000,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to create the agent profile: ${msg}`);
  }
  const entryFile = entry.manifest?.entry || "AGENT.md";
  const md = entry.path ? await tryFetchText(`${entry.path}/${entryFile}`) : "";
  const soul = join(profileHome(entry.id), "SOUL.md");
  if (md) safeWriteFile(soul, md);
  return profileHome(entry.id);
}

// ---- Download count --------------------------------------------------------

/** POST to the registry's download endpoint. Non-fatal: returns null on failure. */
export async function reportInstall(
  type: EntryType,
  id: string,
  version?: string,
): Promise<number | null> {
  try {
    const res = await fetch(
      `${registryApi()}/api/entries/${type}/${encodeURIComponent(id)}/download`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...UA },
        body: JSON.stringify({ version: version ?? null, source: "cli" }),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { downloads?: unknown };
    return typeof data.downloads === "number" ? data.downloads : null;
  } catch {
    return null;
  }
}

// ---- Orchestrator ----------------------------------------------------------

/** Install a registry entry and report the install to bump its download count. */
export async function add(ref: string, opts: AddOptions = {}): Promise<AddResult> {
  const emit = opts.onProgress ?? (() => {});
  const { type, id } = parseRef(ref);
  const profile = opts.profile ?? activeProfile();

  emit({ phase: "add-resolve" });
  const entry = await fetchEntry(type, id);
  emit({ phase: "add-resolved", name: entry.name, version: entry.version });

  let installedTo: string | undefined;
  switch (type) {
    case "skill": {
      if (!entry.path) throw new Error("Skill entry has no path in the registry.");
      emit({ phase: "add-download" });
      const dest = join(profileHome(profile), "skills", entry.category || "uncategorized", id);
      await downloadFolder(entry.path, dest);
      installedTo = dest;
      break;
    }
    case "workflow": {
      if (!entry.path) throw new Error("Workflow entry has no path in the registry.");
      emit({ phase: "add-download" });
      const dest = join(profileHome(profile), "workflows", id);
      await downloadFolder(entry.path, dest);
      installedTo = dest;
      break;
    }
    case "mcp": {
      emit({ phase: "add-configure" });
      installedTo = installMcp(entry, profile);
      break;
    }
    case "agent": {
      emit({ phase: "add-download" });
      installedTo = await installAgent(entry);
      break;
    }
  }
  emit({ phase: "add-installed", installedTo });

  const downloads = await reportInstall(type, id, entry.version);
  emit({ phase: "add-counted", downloads });

  return { type, id, name: entry.name, installedTo, downloads };
}
