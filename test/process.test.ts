import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acpAgent, Agents, claudeCode, codex } from "../src/index.ts";
import { atLeast } from "../src/find.ts";
import type { AgentDefinition } from "../src/index.ts";

const script = path.join(import.meta.dirname, "fixtures", "agent.ts");
const fixture = (env: Record<string, string | undefined> = {}): AgentDefinition<"fixture"> => ({
  id: "fixture",
  name: "Fixture",
  launch: () => ({ command: process.execPath, args: [script], env }),
});
const opened: Agents<"fixture">[] = [];
const run = (env?: Record<string, string | undefined>) => {
  const agents = new Agents({ agents: [fixture(env)] });
  opened.push(agents);
  return agents;
};
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(opened.splice(0).map((a) => a.close()));
});
const open = (agents: Agents<"fixture">) => agents.open({ agent: "fixture", cwd: process.cwd() });

describe("an agent's process", () => {
  it("is spoken to, and says why it stopped", async () => {
    const session = await open(run());
    expect((await session.send("hello").result).text).toBe("heard: hello");
    await expect(session.send("crash").result).rejects.toMatchObject({
      code: "stopped",
      message: "Fixture stopped (exit 7). out of memory",
    });
  });

  it("gets the app's environment without another session's marks", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("KEPT", "yes");
    vi.stubEnv("GONE", "x");
    const session = await open(run({ ADDED: "too", GONE: undefined }));
    const env = async (name: string) => (await session.send(`env ${name}`).result).text;
    expect([
      await env("CLAUDECODE"),
      await env("KEPT"),
      await env("ADDED"),
      await env("GONE"),
    ]).toEqual(["(unset)", "yes", "too", "(unset)"]);
  });

  it("that can't start is an error, not a crash", async () => {
    const agents = new Agents({
      agents: [{ id: "x", name: "X", launch: () => ({ command: "/no/such/program" }) }],
    });
    await expect(agents.open({ agent: "x", cwd: process.cwd() })).rejects.toThrow(/X/);
    await agents.close();
  });
});

describe("signing in", () => {
  const signIn = JSON.stringify(["login"]);

  it("runs the agent's own command, says its page, and starts the agent again", async () => {
    const agents = run({ FIXTURE_SIGN_IN: signIn });
    const urls: string[] = [];
    const running: boolean[] = [];
    agents.on((e) => e.type === "status" && running.push(e.running));
    await agents.signIn("fixture", "own", { onUrl: (u) => urls.push(u) });
    expect(urls).toEqual(["https://example.com/login?code=1"]);
    expect(running).toEqual([true, false, true]);
  });

  it("fails when it does, or is stopped, or the agents are closed", async () => {
    const failing = run({ FIXTURE_SIGN_IN: signIn, FIXTURE_LOGIN_FAILS: "1" });
    await expect(failing.signIn("fixture", "own")).rejects.toMatchObject({
      code: "sign-in-required",
    });
    await expect(failing.signIn("fixture", "own", { signal: AbortSignal.abort() })).rejects.toThrow(
      "The sign-in was stopped.",
    );
    const closing = run({ FIXTURE_SIGN_IN: signIn });
    const late = closing.signIn("fixture", "own");
    late.catch(() => undefined);
    await closing.close();
    await expect(late).rejects.toMatchObject({ code: "closed" });
  });
});

describe("finding agents", () => {
  it("says which aren't installed, starting none", async () => {
    const agents = new Agents({
      agents: [
        acpAgent({ id: "none", name: "None", command: "no-such-agent-here" }),
        acpAgent({ id: "node", name: "Node", command: process.execPath, minVersion: "999.0.0" }),
        acpAgent({ id: "ok", name: "OK", command: process.execPath }),
      ],
    });
    const list = await agents.list();
    expect(list.map((a) => (a.error as { code?: string } | null)?.code ?? "ok")).toEqual([
      "not-installed",
      "too-old",
      "ok",
    ]);
    expect(list[2]?.version).toBe(process.versions.node);
    await agents.close();
  });

  it("compares versions by number", () => {
    expect(atLeast("2.10.0", "2.9.9")).toBe(true);
    expect(atLeast("1.9.9", "2.0.0")).toBe(false);
  });
});

describe("Claude Code without thinking", () => {
  it("is promised only on a model that can, which it starts on", () => {
    const off = (model?: string) =>
      claudeCode().strict?.noThinking?.({ cwd: "/", resumed: false, ...(model ? { model } : {}) });
    expect(off("claude-haiku-4-5-20251001")).toEqual({
      claudeCode: {
        options: { model: "claude-haiku-4-5-20251001", thinking: { type: "disabled" } },
      },
    });
    expect([off("haiku"), off("opus"), off()]).toEqual([null, null, null]);
  });
});

describe("the MCP server a call goes to", () => {
  it("is read from what the adapter says, never from a title or a command's input", () => {
    const claude = claudeCode().serverOf;
    expect(claude?.({ _meta: { claudeCode: { toolName: "mcp__team_a1__ask" } } })).toBe("team_a1");
    expect(
      claude?.({ title: "mcp__team_a1__ask", _meta: { claudeCode: { toolName: "Bash" } } }),
    ).toBe(null);
    const c = codex().serverOf;
    expect(c?.({ rawInput: { server: "team_a1" }, _meta: { is_mcp_tool_call: true } })).toBe(
      "team_a1",
    );
    expect(
      c?.({ rawInput: { serverName: "team_a1" }, _meta: { is_mcp_tool_approval: true } }),
    ).toBe("team_a1");
    expect(c?.({ rawInput: { server: "team_a1", serverName: "team_a1" } })).toBe(null);
  });
});
