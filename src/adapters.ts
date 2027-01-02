/** The programs that speak ACP for the agents that don't speak it themselves. */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentError } from "./errors.ts";

/** Each adapter this release was tested with. They come with this package. */
export const adapters = {
  "claude-code": { package: "@agentclientprotocol/claude-agent-acp", version: "0.120.1" },
  codex: { package: "@agentclientprotocol/codex-acp", version: "2.18.0" },
} as const;

const require = createRequire(import.meta.url);

/**
 * An adapter's script. An app that is bundled into one file copies it in when it's built, and
 * gives `claudeCode` or `codex` its path there as `adapter`. Codex's is one file as it is; Claude
 * Code's imports packages beside it, so bundle it.
 */
export function adapterFile(agent: keyof typeof adapters): string {
  // Carried in this package: see scripts/build.mjs.
  const carried = fileURLToPath(new URL(`./adapters/${agent}.js`, import.meta.url));
  if (existsSync(carried)) return carried;
  const name = adapters[agent].package;
  try {
    const at = require.resolve(`${name}/package.json`);
    const { bin } = JSON.parse(readFileSync(at, "utf8")) as {
      bin: string | Record<string, string>;
    };
    const script = typeof bin === "string" ? bin : Object.values(bin)[0];
    if (script) return path.join(path.dirname(at), script);
  } catch {
    // Not there: said below.
  }
  throw new AgentError(
    "adapter-missing",
    `The adapter ${name} isn't beside @heyanurai/agents. Install the packages again, or in a bundled app give its path as \`adapter\`.`,
  );
}
