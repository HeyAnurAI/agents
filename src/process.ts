/** Starting and ending an agent's process. */
import { execFile, type ChildProcess } from "node:child_process";
import spawn from "cross-spawn";

/**
 * What a Claude Code session leaves in the environment of the programs it runs. An agent
 * started from one, as by an app run in its terminal, would take itself for part of it.
 */
const SESSION_VARS = new Set([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_SIMPLE",
  "CLAUDE_AGENT_SDK_MCP_NO_PREFIX",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
]);

/** This process's environment without another session's marks, and with `more`. */
export function childEnv(more: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env = new Map(Object.entries(process.env).filter(([name]) => !SESSION_VARS.has(name)));
  for (const [name, value] of Object.entries(more)) {
    // Windows reads names in any case: "PATH" given must replace the "Path" there.
    if (process.platform === "win32")
      for (const had of env.keys()) if (had.toUpperCase() === name.toUpperCase()) env.delete(had);
    if (value === undefined) env.delete(name);
    else env.set(name, value);
  }
  return Object.fromEntries(env);
}

export type AgentProcess = ChildProcess & {
  stdin: NonNullable<ChildProcess["stdin"]>;
  stdout: NonNullable<ChildProcess["stdout"]>;
  stderr: NonNullable<ChildProcess["stderr"]>;
};

export const start = (
  command: string,
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): AgentProcess =>
  spawn(command, [...args], {
    env: childEnv(env),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  }) as AgentProcess;

/** End a process: its input closed and asked to stop, then made to if it hasn't. */
export function end(child: ChildProcess, waitMs = 3000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined)
    return Promise.resolve();
  return new Promise((resolve) => {
    const force = setTimeout(() => {
      child.kill("SIGKILL");
    }, waitMs);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    child.stdin?.end();
    // Windows ends only the process named: what it started is ended with it here.
    if (process.platform === "win32")
      execFile("taskkill", ["/T", "/F", "/PID", String(child.pid)], () => undefined);
    else child.kill();
  });
}
