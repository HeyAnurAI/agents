/** The package as npm gets it: JavaScript and types in dist/. `node scripts/build.mjs` */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
