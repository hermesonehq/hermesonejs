import { existsSync } from "node:fs";
import { join } from "node:path";
import { install } from "./installer";

// Skip when running inside this package's own source checkout (dev), where
// tsup.config.ts sits one level up from dist/. Published installs ship only dist/.
const inSourceCheckout = existsSync(join(__dirname, "..", "tsup.config.ts"));

// By default, installing the npm package does NOT download or launch the
// desktop installer — running a native installer as a silent side effect of
// `npm install` is surprising and bypasses any user approval. The install is
// an explicit, opt-in step (`hermesone install`), or set HERMESONE_AUTO_INSTALL=1.
if (process.env.HERMESONE_SKIP_INSTALL) {
  // Explicitly silenced.
} else if (inSourceCheckout) {
  // Developing this package; never auto-run.
} else if (process.env.HERMESONE_AUTO_INSTALL) {
  install().catch((err) => {
    console.warn(`[hermesone] Auto-install skipped: ${err.message}`);
  });
} else {
  console.log(
    "[hermesone] Installed. Hermes One (the desktop app) is not installed yet.\n" +
      "  Preview:  npx hermesone plan\n" +
      "  Install:  npx hermesone install   (downloads + verifies + launches the installer)\n" +
      "  Set HERMESONE_AUTO_INSTALL=1 before `npm install` to do this automatically.",
  );
}
