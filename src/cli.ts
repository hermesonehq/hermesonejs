#!/usr/bin/env node
import { getInstalledVersion, install, update } from "./installer";

const HELP = `hermesone <command>

Commands:
  install     Download and install the latest Hermes Desktop
  update      Update Hermes Desktop if a newer release is available
  version     Print the currently installed Hermes Desktop version
  help        Show this help`;

async function main() {
  const cmd = process.argv[2] ?? "help";

  switch (cmd) {
    case "install":
      await install();
      break;
    case "update":
      await update();
      break;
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
      console.error(`Unknown command: ${cmd}\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[hermesone] ${err.message}`);
  process.exitCode = 1;
});
