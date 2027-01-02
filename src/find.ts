/** Finding the agents people already have on their computer. */
import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "cross-spawn";
import { AgentError } from "./errors.ts";
import { childEnv } from "./process.ts";

const windows = process.platform === "win32";

const executable = async (file: string): Promise<boolean> => {
  try {
    await access(file, windows ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

let shellPath: Promise<string> | null = null;

/**
 * The PATH the person's terminal has. An app opened from the Dock isn't given it, so it is
 * read once from a login shell. Windows gives every program the same one.
 */
export function loginPath(): Promise<string> {
  const own = process.env.PATH ?? "";
  if (windows) return Promise.resolve(own);
  shellPath ??= new Promise((resolve) => {
    execFile(
      process.env.SHELL ?? "/bin/sh",
      ["-ilc", 'printf "__PATH__%s__PATH__" "$PATH"'],
      { timeout: 8000, encoding: "utf8" },
      (_error, stdout) => {
        const found = /__PATH__(.*)__PATH__/s.exec(stdout)?.[1];
        // An unusual shell setup: this process's own.
        resolve(found ? [...new Set([...found.split(":"), ...own.split(":")])].join(":") : own);
      },
    ).stdin?.end();
  });
  return shellPath;
}

/** Where a program is: on the PATH, or in one of the folders its installer uses. */
export async function findProgram(
  name: string,
  pathEnv: string,
  folders: readonly string[] = [],
): Promise<string | null> {
  const home = os.homedir();
  const places = [
    ...pathEnv.split(path.delimiter).filter(Boolean),
    path.join(home, ".local", "bin"),
    ...folders.map((f) => path.join(home, f)),
    ...(windows ? [] : ["/opt/homebrew/bin", "/usr/local/bin"]),
  ];
  const names = windows ? [`${name}.exe`, `${name}.cmd`] : [name];
  for (const place of places)
    for (const n of names) {
      const file = path.join(place, n);
      if (await executable(file)) return file;
    }
  return null;
}

/** The first x.y.z a program's `--version` says, or null. */
export function programVersion(file: string, pathEnv: string): Promise<string | null> {
  return new Promise((resolve) => {
    let out = "";
    const child = spawn(file, ["--version"], {
      // With the PATH it was found on: a script may need a Node that only that one has.
      env: childEnv({ PATH: pathEnv }),
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill(), 8000);
    const done = (): void => {
      clearTimeout(timer);
      resolve(/\d+\.\d+\.\d+/.exec(out)?.[0] ?? null);
    };
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.on("error", done);
    child.on("close", done);
  });
}

/** Whether version `v` is `min` or newer. */
export function atLeast(v: string, min: string): boolean {
  const [a, b] = [v, min].map((x) => x.split(".").map(Number));
  for (let i = 0; i < 3; i++) {
    const d = (a?.[i] ?? 0) - (b?.[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

export type Program = { file: string; version: string | null; path: string };

/** A person's own install of an agent, or an `AgentError` that says what is missing. */
export async function installed(agent: {
  name: string;
  program: string;
  executable?: string | undefined;
  folders?: readonly string[];
  minVersion?: string | undefined;
}): Promise<Program> {
  const pathEnv = await loginPath();
  const file = agent.executable ?? (await findProgram(agent.program, pathEnv, agent.folders));
  if (!file || (agent.executable && !(await executable(file))))
    throw new AgentError(
      "not-installed",
      agent.executable
        ? `${agent.name} isn't at ${agent.executable}.`
        : `${agent.name} isn't installed: no "${agent.program}" was found on this computer.`,
    );
  const version = await programVersion(file, pathEnv);
  if (agent.minVersion && version && !atLeast(version, agent.minVersion))
    throw new AgentError(
      "too-old",
      `${agent.name} ${agent.minVersion} or later is needed; this computer has ${version}.`,
    );
  return { file, version, path: pathEnv };
}
