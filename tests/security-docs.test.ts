import { readFileSync } from "node:fs";
import { expect, it, onTestFinished } from "vitest";
import { loadCreatureConfig } from "../src/config.js";
import { createAssetServer } from "../src/server.js";
import { activateCreatureCompilation, registerCreatureCompileTool } from "../src/tools/creature.js";

it("documents the exact asset MCP tool registry across profiles and modes", () => {
  const documented = readFileSync(new URL("../docs/security.md", import.meta.url), "utf8")
    .split("\n")
    .flatMap((line) => /^\| `([a-z][a-z0-9_]+)` \| /u.exec(line)?.[1] ?? []);

  const runner = activateCreatureCompilation(loadCreatureConfig(), process.cwd());
  onTestFinished(() => runner.close());
  const names = new Set<string>();
  for (const profile of ["detailed", "studio"] as const) {
    for (const textureMode of ["detailed", "lean"] as const) {
      const server = createAssetServer({ profile, textureMode });
      onTestFinished(() => server.close());
      registerCreatureCompileTool(server, runner);
      const registry = (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;
      for (const name of Object.keys(registry)) names.add(name);
    }
  }
  expect(names.size).toBeGreaterThan(0);
  expect(documented.sort()).toEqual([...names].sort());
});
