/** What a packed consumer needs so it behaves like a game, not like a bare `npm install`. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

function devPlaywrightVersion(): string {
  const manifest = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8"),
  ) as { devDependencies?: Record<string, string> };
  const version = manifest.devDependencies?.playwright;
  if (!version) throw new Error("package.json has no devDependencies.playwright to pin");
  return version;
}

/**
 * `playwright@<the exact devDependency version>` for a packed-consumer install.
 *
 * Installing the tarball alone lets npm auto-install the newest matching peer, whose Chromium no
 * CI lane downloaded (CI installs the browser for the devDependency), and the first launch dies
 * with `Target page, context or browser has been closed`. A real game installs the browser it
 * runs, so every packed-consumer install names this version explicitly (PRD-942).
 */
export function pinnedPlaywrightArgument(): string {
  return `playwright@${devPlaywrightVersion()}`;
}

/**
 * Fails unless the consumer runs the devDependency's playwright. The pin above is the fix; this is
 * the check that notices when it is dropped, instead of a browser-cache fallback hiding it.
 */
export function assertPinnedPlaywright(consumerDirectory: string): void {
  const expected = devPlaywrightVersion();
  const manifestPath = join(consumerDirectory, "node_modules", "playwright", "package.json");
  let installed: string;
  try {
    installed = (JSON.parse(readFileSync(manifestPath, "utf8")) as { version: string }).version;
  } catch {
    throw new Error(`packed consumer has no playwright; expected playwright@${expected}`);
  }
  if (installed !== expected) {
    throw new Error(
      `packed consumer runs playwright@${installed}, not the pinned playwright@${expected}; install the tarball with "${pinnedPlaywrightArgument()}" so it uses the Chromium CI downloaded`,
    );
  }
}
