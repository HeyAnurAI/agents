import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { adapterFile, adapters } from "../src/index.ts";

const json = (file: string) =>
  JSON.parse(readFileSync(file, "utf8")) as {
    version: string;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };

describe("the adapters that come with the library", () => {
  it.each(["claude-code", "codex"] as const)("has %s's, in the version it names", (agent) => {
    const { package: name, version } = adapters[agent];
    expect(existsSync(adapterFile(agent))).toBe(true);
    expect(json(path.join("node_modules", name, "package.json")).version).toBe(version);
  });

  it("gets Claude Code's from npm in that version exactly, and carries Codex's", () => {
    const ours = json("package.json");
    const { "claude-code": claude, codex } = adapters;
    expect(ours.dependencies[claude.package]).toBe(claude.version);
    expect(ours.dependencies[codex.package]).toBeUndefined();
    expect(readFileSync("dist/adapters/codex.js", "utf8")).toBe(
      readFileSync(path.join("node_modules", codex.package, "dist/index.js"), "utf8"),
    );
  });
});
