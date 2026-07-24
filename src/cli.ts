#!/usr/bin/env node
import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  getInstalledVersion,
  install,
  plan,
  update,
  type InstallOptions,
  type ProgressEvent,
} from "./installer";
import { add, type AddProgressEvent } from "./registry";
import {
  connect,
  disconnect,
  doctor,
  status as connectStatus,
  HermesNotFoundError,
  HermesPathInvalidError,
  type ConnectProgressEvent,
} from "./connect";

const HELP = `${pc.bold("hermesone")} <command> [args]

Commands:
  ${pc.cyan("install")} [tag]       Download, verify (sha512), and install Hermes One — latest, or a pinned release tag
  ${pc.cyan("update")}  [tag]       Update Hermes One if a newer release is available
  ${pc.cyan("plan")}    [tag]       Show what would be downloaded (tag, asset, size, expected checksum) without installing
  ${pc.cyan("add")}     <type/id>   Install a registry entry (skill/mcp/agent/workflow) into Hermes
  ${pc.cyan("connect")}             Connect a Hermes Agent install to Hermes One (install + enable the plugin)
  ${pc.cyan("disconnect")}          Disable the Hermes One plugin (add --purge to remove it)
  ${pc.cyan("status")}              Show whether Hermes Agent is connected to Hermes One
  ${pc.cyan("doctor")}              Diagnose the Hermes install, version, and plugin wiring
  ${pc.cyan("version")}             Print the currently installed Hermes One version
  ${pc.cyan("help")}                Show this help

Flags:
  -y, --yes                    Skip the confirmation prompt (non-interactive)
  --profile <name>             Install into a named Hermes profile (add; default: active profile)
  -p, --hermes-path <dir>      Path to the Hermes Agent install (connect/disconnect/status/doctor)
  --purge                      With disconnect: also remove the plugin, not just disable it

Env:
  HERMESONE_VERSION=<tag>       Pin the release tag (same as the [tag] argument)
  HERMESONE_ALLOW_UNVERIFIED=1  Proceed even if no published checksum is found (not recommended)
  HERMESONE_REGISTRY=<url>      Registry web base for ${pc.cyan("add")} (default: https://registry.hermesone.org)
  HERMES_HOME=<dir>            Hermes data directory (default: ~/.hermes)

${pc.dim("install/update download and launch a native installer; add installs registry entries.")}`;

const isTTY = Boolean(process.stdout.isTTY);

function fmtBytes(n: number | null): string {
  if (!n) return "unknown size";
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// Renders ProgressEvents. On a TTY it uses a clack spinner with a live message;
// otherwise it prints plain status lines (safe for logs / agent use).
function makeRenderer(): { onProgress: (e: ProgressEvent) => void; done: (ok: boolean, msg?: string) => void } {
  if (!isTTY) {
    return {
      onProgress: (e) => {
        if (e.phase === "resolved") {
          console.log(`[hermesone] ${e.tag} — ${e.asset} (${fmtBytes(e.size)})${e.sha512 ? " sha512✓" : ""}`);
        } else if (e.phase === "verify") {
          console.log("[hermesone] verifying checksum...");
        } else if (e.phase === "extract") {
          console.log("[hermesone] installing...");
        } else if (e.phase === "installed") {
          console.log(`[hermesone] installed ${e.tag}${e.installedTo ? ` → ${e.installedTo}` : ""}`);
        } else if (e.phase === "up-to-date") {
          console.log(`[hermesone] up to date (${e.version})`);
        }
      },
      done: (ok, msg) => {
        if (msg) console.log(`[hermesone] ${msg}`);
      },
    };
  }

  const s = p.spinner();
  let started = false;
  const start = (msg: string) => {
    if (!started) {
      s.start(msg);
      started = true;
    } else {
      s.message(msg);
    }
  };

  return {
    onProgress: (e) => {
      switch (e.phase) {
        case "resolve":
          start("Resolving latest release...");
          break;
        case "resolved":
          start(`${pc.bold(e.tag)} — ${e.asset} (${fmtBytes(e.size)})`);
          break;
        case "download": {
          const pct = e.total ? Math.floor((e.downloaded / e.total) * 100) : null;
          const bar = pct === null ? "" : ` ${renderBar(pct)} ${pct}%`;
          start(`Downloading ${fmtBytes(e.downloaded)}${e.total ? ` / ${fmtBytes(e.total)}` : ""}${bar}`);
          break;
        }
        case "verify":
          start("Verifying sha512 checksum...");
          break;
        case "verified":
          start("Checksum verified");
          break;
        case "extract":
          start("Installing app...");
          break;
        case "launch":
          start("Launching...");
          break;
        case "up-to-date":
          start(`Already up to date (${e.version})`);
          break;
      }
    },
    done: (ok, msg) => {
      if (started) {
        s.stop(msg ?? (ok ? "Done" : "Failed"));
      } else if (msg) {
        (ok ? p.log.success : p.log.error)(msg);
      }
    },
  };
}

function renderBar(pct: number, width = 20): string {
  const filled = Math.round((pct / 100) * width);
  return pc.cyan("█".repeat(filled)) + pc.dim("░".repeat(width - filled));
}

async function confirmInstall(opts: InstallOptions): Promise<boolean> {
  const yes = process.argv.includes("-y") || process.argv.includes("--yes");
  // Non-interactive (no TTY) or explicit --yes: proceed without prompting.
  // The user invoked `install` explicitly, so this is intentional.
  if (!isTTY || yes) return true;

  const pl = await plan(opts);
  p.note(
    [
      `${pc.dim("release")}  ${pc.bold(pl.tag)}`,
      `${pc.dim("asset")}    ${pl.asset}`,
      `${pc.dim("size")}     ${fmtBytes(pl.size)}`,
      `${pc.dim("sha512")}   ${pl.sha512 ? pc.green("published ✓") : pc.yellow("none — would be refused")}`,
      `${pc.dim("source")}   github.com/fathah/hermes-desktop`,
    ].join("\n"),
    "This will install Hermes One on your machine",
  );

  const ok = await p.confirm({ message: "Download, verify, and install now?" });
  if (p.isCancel(ok) || !ok) {
    p.cancel("Cancelled.");
    return false;
  }
  return true;
}

function parseOpts(): InstallOptions {
  const tag = process.argv[3] && !process.argv[3].startsWith("-") ? process.argv[3] : undefined;
  return tag ? { tag } : {};
}

function flagValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const TYPE_DIR: Record<string, string> = {
  skill: "skills",
  mcp: "config.yaml",
  agent: "profile",
  workflow: "workflows",
};

// Renders AddProgressEvents — spinner on a TTY, plain lines otherwise.
function makeAddRenderer(): {
  onProgress: (e: AddProgressEvent) => void;
  done: (ok: boolean, msg?: string) => void;
} {
  if (!isTTY) {
    return {
      onProgress: (e) => {
        if (e.phase === "add-resolved") {
          console.log(`[hermesone] ${e.name}${e.version ? ` ${e.version}` : ""}`);
        } else if (e.phase === "add-download") {
          console.log("[hermesone] downloading files...");
        } else if (e.phase === "add-configure") {
          console.log("[hermesone] writing config...");
        } else if (e.phase === "add-installed") {
          console.log(`[hermesone] installed${e.installedTo ? ` → ${e.installedTo}` : ""}`);
        } else if (e.phase === "add-counted" && e.downloads !== null) {
          console.log(`[hermesone] ${e.downloads} downloads`);
        }
      },
      done: (_ok, msg) => {
        if (msg) console.log(`[hermesone] ${msg}`);
      },
    };
  }

  const s = p.spinner();
  let started = false;
  const start = (msg: string) => {
    if (!started) {
      s.start(msg);
      started = true;
    } else {
      s.message(msg);
    }
  };
  return {
    onProgress: (e) => {
      switch (e.phase) {
        case "add-resolve":
          start("Resolving entry...");
          break;
        case "add-resolved":
          start(`${pc.bold(e.name)}${e.version ? pc.dim(` ${e.version}`) : ""}`);
          break;
        case "add-download":
          start("Downloading files...");
          break;
        case "add-configure":
          start("Writing config...");
          break;
        case "add-installed":
          start("Installed");
          break;
      }
    },
    done: (ok, msg) => {
      if (started) s.stop(msg ?? (ok ? "Done" : "Failed"));
      else if (msg) (ok ? p.log.success : p.log.error)(msg);
    },
  };
}

function hermesPathFlag(): string | undefined {
  return flagValue("--hermes-path") ?? flagValue("-p");
}

// Renders ConnectProgressEvents — spinner on a TTY, plain lines otherwise.
function makeConnectRenderer(): {
  onProgress: (e: ConnectProgressEvent) => void;
  done: (ok: boolean, msg?: string) => void;
} {
  const label = (e: ConnectProgressEvent): string => {
    switch (e.phase) {
      case "detect":
        return "Detecting Hermes Agent...";
      case "detected":
        return `Hermes Agent ${e.version ?? ""} at ${e.hermes}`;
      case "install":
        return "Installing the Hermes One plugin...";
      case "enable":
        return "Enabling the Hermes One plugin...";
      case "configure":
        return "Configuring Hermes One services...";
      case "verify":
        return "Verifying the plugin loaded...";
    }
  };
  if (!isTTY) {
    return {
      onProgress: (e) => console.log(`[hermesone] ${label(e)}`),
      done: (_ok, msg) => {
        if (msg) console.log(`[hermesone] ${msg}`);
      },
    };
  }
  const s = p.spinner();
  let started = false;
  return {
    onProgress: (e) => {
      const msg = label(e);
      if (!started) {
        s.start(msg);
        started = true;
      } else {
        s.message(msg);
      }
    },
    done: (ok, msg) => {
      if (started) s.stop(msg ?? (ok ? "Done" : "Failed"));
      else if (msg) (ok ? p.log.success : p.log.error)(msg);
    },
  };
}

function printConnectError(err: unknown): void {
  if (err instanceof HermesPathInvalidError) {
    console.error(
      `\nNo Hermes Agent installation was found at:\n\n${err.path}\n\n` +
        "Please provide a valid Hermes installation.\n\nExample:\n\n" +
        pc.cyan("  npx hermesone connect --hermes-path /valid/path") +
        "\n",
    );
    return;
  }
  if (err instanceof HermesNotFoundError) {
    console.error(
      "\nHermes Agent was not detected.\n\n" +
        "Install Hermes Agent first, or specify its installation path.\n\nExample:\n\n" +
        pc.cyan("  npx hermesone connect --hermes-path /path/to/hermes") +
        "\n",
    );
    return;
  }
  console.error(pc.red(`\n${err instanceof Error ? err.message : String(err)}\n`));
}

async function main() {
  const cmd = process.argv[2] ?? "help";
  const opts = parseOpts();

  switch (cmd) {
    case "install":
    case "update": {
      if (isTTY) p.intro(pc.bold(pc.bgCyan(pc.black(" hermesone "))));
      if (cmd === "install" && !(await confirmInstall(opts))) return;

      const r = makeRenderer();
      try {
        await (cmd === "install" ? install : update)({ ...opts, onProgress: r.onProgress });
        r.done(true, cmd === "install" ? "Hermes One installed." : "Hermes One is up to date.");
      } catch (err: any) {
        r.done(false, err.message);
        process.exitCode = 1;
      }
      if (isTTY) p.outro(pc.dim("https://hermesone.org"));
      break;
    }
    case "add": {
      const ref = process.argv[3];
      if (!ref || ref.startsWith("-")) {
        console.error(pc.red("Usage: hermesone add <type>/<id>   (e.g. hermesone add mcp/github)\n"));
        process.exitCode = 1;
        break;
      }
      if (isTTY) p.intro(pc.bold(pc.bgCyan(pc.black(" hermesone add "))));
      const profile = flagValue("--profile");
      const r = makeAddRenderer();
      try {
        const res = await add(ref, { profile, onProgress: r.onProgress });
        const count = res.downloads !== null ? ` ${pc.dim("·")} ${pc.cyan(`${res.downloads} downloads`)}` : "";
        r.done(true, `Installed ${pc.bold(res.name)}${count}`);
        if (res.installedTo) {
          const label = TYPE_DIR[res.type] ?? "";
          console.log(pc.dim(`${label ? `${label}: ` : ""}${res.installedTo}`));
        }
      } catch (err: any) {
        r.done(false, err.message);
        process.exitCode = 1;
      }
      if (isTTY) p.outro(pc.dim("https://registry.hermesone.org"));
      break;
    }
    case "connect": {
      if (isTTY) p.intro(pc.bold(pc.bgCyan(pc.black(" hermesone connect "))));
      const r = makeConnectRenderer();
      try {
        const res = await connect({ hermesPath: hermesPathFlag(), onProgress: r.onProgress });
        r.done(true, res.verified ? "Connected." : "Connected (verify inconclusive).");
        console.log("");
        console.log(pc.green("✓") + " Plugin installed");
        console.log(pc.green("✓") + " Plugin enabled");
        console.log(pc.green("✓") + " Hermes One services configured");
        console.log("");
        console.log("Hermes Agent is now connected to Hermes One.");
        console.log("");
        console.log(pc.dim("Next:"));
        console.log("  hermes one login");
        console.log("  hermes one sync");
        if (!res.verified) {
          console.log("");
          console.log(
            pc.yellow(
              "Note: `hermes one status` did not confirm the plugin loaded — " +
                "run `hermesone doctor` to diagnose.",
            ),
          );
        }
      } catch (err: any) {
        r.done(false);
        printConnectError(err);
        process.exitCode = 1;
      }
      if (isTTY) p.outro(pc.dim("https://hermesone.org"));
      break;
    }
    case "disconnect": {
      try {
        const purge = process.argv.includes("--purge");
        const res = await disconnect({ hermesPath: hermesPathFlag(), purge });
        console.log(
          purge && res.removed
            ? "Hermes One plugin disabled and removed."
            : "Hermes One plugin disabled.",
        );
      } catch (err: any) {
        printConnectError(err);
        process.exitCode = 1;
      }
      break;
    }
    case "status": {
      try {
        const res = await connectStatus({ hermesPath: hermesPathFlag() });
        console.log(`${pc.dim("hermes")}   ${res.hermes}`);
        console.log(`${pc.dim("home")}     ${res.home}`);
        console.log(`${pc.dim("version")}  ${res.version ?? "unknown"}`);
        const state =
          res.state === "enabled"
            ? pc.green("connected")
            : res.state === "disabled"
              ? pc.yellow("installed, not enabled")
              : pc.red("not connected");
        console.log(`${pc.dim("state")}    ${state}`);
        if (res.state === "enabled") {
          console.log(
            `${pc.dim("plugin")}   ${res.verified ? pc.green("loaded ✓") : pc.yellow("not responding")}`,
          );
        } else {
          console.log(pc.dim("\nRun `hermesone connect` to connect this install."));
        }
      } catch (err: any) {
        printConnectError(err);
        process.exitCode = 1;
      }
      break;
    }
    case "doctor": {
      try {
        const checks = await doctor({ hermesPath: hermesPathFlag() });
        for (const c of checks) {
          const mark = c.ok ? pc.green("✓") : pc.red("✗");
          console.log(`${mark} ${pc.bold(c.label)}  ${pc.dim(c.detail)}`);
        }
        if (checks.some((c) => !c.ok)) process.exitCode = 1;
      } catch (err: any) {
        printConnectError(err);
        process.exitCode = 1;
      }
      break;
    }
    case "plan":
    case "check": {
      const pl = await plan(opts);
      console.log(`${pc.dim("release")}  ${pc.bold(pl.tag)}`);
      console.log(`${pc.dim("asset")}    ${pl.asset} (${fmtBytes(pl.size)})`);
      console.log(`${pc.dim("source")}   ${pl.url}`);
      console.log(`${pc.dim("sha512")}   ${pl.sha512 ?? pc.yellow("(no published checksum — install would be refused unless overridden)")}`);
      break;
    }
    case "version": {
      const v = await getInstalledVersion();
      console.log(v ?? "Hermes One is not installed.");
      break;
    }
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      break;
    default:
      console.error(pc.red(`Unknown command: ${cmd}\n`));
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(pc.red(`[hermesone] ${err.message}`));
  process.exitCode = 1;
});
