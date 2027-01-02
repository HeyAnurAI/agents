/** The package as npm gets it: JavaScript and types in dist/. `node scripts/build.mjs` */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

rmSync("dist", { recursive: true, force: true });
// TypeScript's own script, run by this Node: the same on Windows, where .bin holds tsc.cmd.
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { stdio: "inherit" });

// Types point at the JavaScript beside them: tsc keeps the sources' ".ts" in declarations.
for (const name of readdirSync("dist", { recursive: true })) {
  const file = path.join("dist", String(name));
  if (!file.endsWith(".d.ts")) continue;
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.replace(/((?:from\s+|import\()"\.{1,2}\/[^"]+)\.ts"/g, '$1.js"'));
}

/**
 * Codex's adapter, carried in the package: one file, and the licences of all it holds. npm would
 * bring 400 MB with it, nearly all a copy of Codex this library never runs. Claude Code's comes
 * from npm instead: it holds Anthropic's Agent SDK, which isn't ours to pass on.
 */
const adapter = "@agentclientprotocol/codex-acp";
const from = realpathSync(path.join("node_modules", adapter));
const source = readFileSync(path.join(from, "dist/index.js"), "utf8");
mkdirSync("dist/adapters");
writeFileSync("dist/adapters/codex.js", source);

// The bundler marks each file it took with its path.
const held = new Set(
  [...source.matchAll(/^\s*\/\/ \S*node_modules\/((?:@[^/\s]+\/)?[^/\s]+)\//gm)].map((m) => m[1]),
);
/** Where each package under the adapter is installed, its own packages' included. */
const folders = new Map([[adapter, from]]);
for (const folder of folders.values()) {
  const { dependencies = {} } = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8"));
  for (const name of Object.keys(dependencies)) {
    if (folders.has(name)) continue;
    let at = folder;
    while (!existsSync(path.join(at, "node_modules", name, "package.json"))) {
      // Left out of this install, such as Codex itself: an error below if the file holds it.
      if (path.dirname(at) === at) break;
      at = path.dirname(at);
    }
    const found = path.join(at, "node_modules", name);
    if (existsSync(found)) folders.set(name, realpathSync(found));
  }
}
const licences = [adapter, ...[...held].sort()].map((name) => {
  const folder = folders.get(name);
  const file = folder && readdirSync(folder).find((f) => /^(licen[cs]e|copying)/i.test(f));
  if (!file) throw new Error(`No licence found for ${name}, which ${adapter} holds.`);
  return `## ${name}\n\n${readFileSync(path.join(folder, file), "utf8").trim()}\n`;
});
if (held.size === 0) throw new Error(`${adapter} no longer says what it holds: read its licences.`);
writeFileSync(
  "dist/adapters/LICENSES.md",
  `# What codex.js holds\n\n\`codex.js\` is ${adapter}, unchanged, with the packages below in it.\n\n${licences.join("\n")}`,
);
