import { existsSync } from "node:fs";
import { join } from "node:path";
import { install } from "./installer";

// Skip when running inside this package's own source checkout (dev), where
// tsup.config.ts sits one level up from dist/. Published installs ship only dist/.
const inSourceCheckout = existsSync(join(__dirname, "..", "tsup.config.ts"));

if (process.env.HERMESONE_SKIP_INSTALL) {
  console.log("[hermesone] HERMESONE_SKIP_INSTALL set, skipping install.");
} else if (inSourceCheckout) {
  console.log("[hermesone] Source checkout detected, skipping postinstall.");
} else {
  install().catch((err) => {
    console.warn(`[hermesone] Install skipped: ${err.message}`);
  });
}
