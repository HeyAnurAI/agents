import type { AnyMessage } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Agents,
  AgentError,
  claudeCode,
  codex,
  kiro,
  type AgentDefinition,
  type Command,
  type PermissionHandler,
  type Raw,
  type SessionEvent,
} from "../src/index.ts";
import { commandsOf } from "../src/read.ts";
import { scriptedAgent, type ScriptedAgentOptions } from "../src/testing/index.ts";

const cwd = process.cwd();
const opened: { close(): Promise<void> }[] = [];
function run(
  reply: ScriptedAgentOptions<"scripted">["reply"],
  more: Partial<ScriptedAgentOptions<"scripted">> & { permission?: PermissionHandler } = {},
) {
  const { permission, ...rest } = more;
  const agent = scriptedAgent({ reply, ...rest });
  const agents = new Agents({ agents: [agent], ...(permission ? { permission } : {}) });
  opened.push(agents);
  return { agent, agents, open: () => agents.open({ agent: "scripted", cwd }) };
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(opened.splice(0).map((a) => a.close()));
});
const until = (signal: AbortSignal) =>
  new Promise<string>((r) => signal.addEventListener("abort", () => r(""), { once: true }));
const code = (p: Promise<unknown>) =>
  p.then(
    () => "none",
    (e: unknown) => (e as AgentError).code,
  );
const tool = (u: object) => ({ sessionUpdate: "tool_call_update", toolCallId: "t1", ...u });

describe("commands", () => {
  const commands = [
    { name: "review", description: "Reviews a change", input: { hint: "<branch>" } },
    { name: "/plan", description: "Plans first" },
    { name: "$review", description: "A skill of the same name" },
    { name: "review", description: "Said twice" },
    { name: "" },
  ];
  const dollar = {
    readCommand: (c: Command) =>
      c.name.startsWith("$") ? { ...c, name: c.name.slice(1), invoke: c.name } : c,
  };

  it("are listed before any session, each once, with what runs it", async () => {
    const { agents, agent } = run(() => "", { commands, definition: dollar });
    const listed = await agents.commands("scripted", { cwd });
    expect(listed.map((c) => [c.name, c.invoke, c.hint])).toEqual([
      ["review", "/review", "<branch>"],
      ["plan", "/plan", null],
      ["review", "$review", null],
    ]);
    expect(agent.requests.some((r) => r.method === "session/prompt")).toBe(false);
  });

  it("are told of as they change", async () => {
    const { open } = run(
      async ({ update }) => {
        await update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        return "";
      },
      { commands },
    );
    const session = await open();
    const heard: number[] = [];
    session.on((e) => e.type === "commands" && heard.push(e.commands.length));
    await session.send("Hi").result;
    expect(heard.at(-1)).toBe(0);
    expect(session.commands).toEqual([]);
  });

  it("run with their input in a part of their own, after what the agent is told", async () => {
    const sent: (readonly string[])[] = [];
    const { open } = run(
      ({ parts }) => {
        sent.push(parts);
        return "ok";
      },
      { commands, definition: dollar },
    );
    const session = await open();
    await session.run("review", { input: " main ", context: "The doc" }).result;
    await session.run("plan").result;
    await session.run("$review").result;
    expect(sent).toEqual([["The doc", "/review main"], ["/plan"], ["$review"]]);
  });

  it("run with the shape of their answer before them, never as their input", async () => {
    const sent: (readonly string[])[] = [];
    const { open } = run(
      ({ parts }) => {
        sent.push(parts);
        return '{"ok":true}';
      },
      { commands },
    );
    const json = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
    const done = await (await open()).run("plan", { json }).result;
    expect(done.json).toEqual({ ok: true });
    expect(sent[0]?.at(-1)).toBe("/plan");
  });

  it("run though the agent lists them in stages", async () => {
    let more = (): void => undefined;
    const { open } = run(
      ({ prompt, update }) => {
        more = () =>
          void update({
            sessionUpdate: "available_commands_update",
            availableCommands: [...commands, { name: "late" }],
          });
        return prompt;
      },
      { commands },
    );
    const session = await open();
    await session.send("Hi").result;
    setTimeout(() => more(), 100);
    expect((await session.run("late").result).text).toBe("/late");
  });

  it("fail when the agent doesn't offer them, with nothing sent", async () => {
    const { open, agent } = run(() => "", { commands });
    const session = await open();
    expect(await code(session.run("nope").result)).toBe("unsupported");
    expect(agent.requests.some((r) => r.method === "session/prompt")).toBe(false);
    expect((await session.send("Still here").result).stopReason).toBe("end_turn");
  });

  it("leave an agent that lists none with none", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { agents } = run(() => "");
    const listed = agents.commands("scripted", { cwd });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await listed).toEqual([]);
  });

  it("of the built-in agents are read as each writes them", () => {
    const read = (d: AgentDefinition, raw: Raw) =>
      commandsOf([raw], d.readCommand).map(({ raw: _raw, ...c }) => c);
    expect(read(codex(), { name: "$pdf", description: "Reads PDFs" })).toEqual([
      {
        name: "pdf",
        invoke: "$pdf",
        description: "Reads PDFs",
        hint: null,
        kind: "skill",
        from: null,
      },
    ]);
    expect(
      read(claudeCode(), { name: "tidy", description: "Tidies (it does) (project)" }),
    ).toMatchObject([{ description: "Tidies (it does)", from: "project" }]);
    expect(read(kiro(), { name: ".records-1" })).toEqual([]);
    const _meta = { kiro: { type: "skill", resource: { source: { origin: "workspace" } } } };
    expect(read(kiro(), { name: "tidy", _meta })).toMatchObject([
      { kind: "skill", from: "workspace" },
    ]);
  });
});

describe("a turn", () => {
  it("streams its text and gives it whole", async () => {
    const { open } = run(async function* () {
      yield "Hello, ";
      yield "you.";
    });
    const turn = (await open()).send("Hi");
    const said: string[] = [];
    for await (const e of turn) if (e.type === "text") said.push(e.text);
    expect(said).toEqual(["Hello, ", "you."]);
    expect(await turn.result).toMatchObject({ text: "Hello, you.", stopReason: "end_turn" });
  });

  it("gives every reader all of it, late ones too", async () => {
    const { open } = run(() => "once");
    const turn = (await open()).send("Hi");
    await turn.result;
    for (let i = 0; i < 2; i++) {
      const types: string[] = [];
      for await (const e of turn) types.push(e.type);
      expect(types).toEqual(["text"]);
    }
  });

  it("answers with its last message, after what it said while working", async () => {
    const { open } = run(async function* ({ update }) {
      yield "Looking.";
      await update({ ...tool({ status: "completed" }), sessionUpdate: "tool_call", title: "Read" });
      yield "Found it.";
    });
    expect(await (await open()).send("Hi").result).toMatchObject({
      text: "Found it.",
      allText: "Looking.Found it.",
    });
  });

  it("isn't cancelled by a reader that leaves early", async () => {
    const { open } = run(async function* () {
      yield "a";
      yield "b";
    });
    const turn = (await open()).send("Hi");
    for await (const _ of turn) break;
    expect((await turn.result).text).toBe("ab");
  });

  it("fails the same in its events and its result, and unread is no crash", async () => {
    const crashes = vi.fn();
    process.on("unhandledRejection", crashes);
    const { open } = run(() => Promise.reject(new Error("no luck")));
    const session = await open();
    const turn = session.send("Hi");
    await expect(
      (async () => {
        for await (const _ of turn);
      })(),
    ).rejects.toMatchObject({ code: "failed", message: "no luck" });
    await expect(turn.result).rejects.toBeInstanceOf(AgentError);
    session.send("again");
    await new Promise((r) => setTimeout(r, 30));
    process.off("unhandledRejection", crashes);
    expect(crashes).not.toHaveBeenCalled();
  });

  it("refuses a second at once", async () => {
    const { open } = run(({ signal }) => until(signal));
    const session = await open();
    const first = session.send("one");
    expect(await code(session.send("two").result)).toBe("busy");
    first.cancel();
    expect((await first.result).stopReason).toBe("cancelled");
  });

  it("waits for a cancelled one, then sends the next", async () => {
    const { open } = run(({ prompt, signal }) => (prompt === "one" ? until(signal) : "two done"));
    const session = await open();
    const first = session.send("one");
    await new Promise((r) => setTimeout(r, 10));
    first.cancel();
    const second = session.send("two");
    expect((await first.result).stopReason).toBe("cancelled");
    expect((await second.result).text).toBe("two done");
  });

  it("never sends a message cancelled before it was sent", async () => {
    const { agent, open } = run(() => "x");
    const session = await open();
    expect((await session.send("Hi", { signal: AbortSignal.abort() }).result).stopReason).toBe(
      "cancelled",
    );
    const turn = session.send("Hi");
    turn.cancel();
    expect((await turn.result).stopReason).toBe("cancelled");
    expect(agent.requests.some((r) => r.method === "session/prompt")).toBe(false);
  });

  it("gives up on an agent that won't stop, and the next message still works", async () => {
    let stuck = true;
    const { open } = run(() => (stuck ? new Promise<string>(() => undefined) : "back"));
    const session = await open();
    const turn = session.send("Hi");
    await new Promise((r) => setTimeout(r, 10));
    vi.useFakeTimers();
    turn.cancel();
    const ended = code(turn.result);
    await vi.advanceTimersByTimeAsync(46_000);
    expect(await ended).toBe("stopped");
    vi.useRealTimers();
    stuck = false;
    expect((await session.send("Hi").result).text).toBe("back");
  });

  it("says a used-up plan and until when", async () => {
    const resetsAt = "2027-01-01T00:00:00.000Z";
    const { open } = run(() => {
      throw Object.assign(new Error("Quota exceeded"), { code: -32003, data: { resetsAt } });
    });
    await expect((await open()).send("Hi").result).rejects.toMatchObject({
      code: "usage-limit",
      resetsAt,
    });
  });
});

describe("an answer as JSON", () => {
  const json = {
    type: "object",
    properties: { fee: { type: "number" }, paid: { type: "string" } },
    required: ["fee"],
    additionalProperties: false,
  };
  const answers = (...said: string[]) => {
    const prompts: string[] = [];
    const { open } = run(({ prompt }) => {
      prompts.push(prompt);
      return said.shift() ?? "";
    });
    return { open, prompts };
  };

  it.each([
    ['{"fee": 15}'],
    ['```json\n{"fee": 15}\n```'],
    ['Here it is:\n{"fee": 15}\nAnything else?'],
  ])("is read from %j", async (said) => {
    const { open, prompts } = answers(said);
    const { json: value } = await (await open()).send("The fee?", { json }).result;
    expect(value).toEqual({ fee: 15 });
    expect(prompts[0]).toContain('"required":["fee"]');
  });

  it("is asked for again once, saying what is wrong", async () => {
    const { open, prompts } = answers('{"fee": "15"}', '{"fee": 15}');
    const result = await (await open()).send("The fee?", { json }).result;
    expect(result).toMatchObject({ json: { fee: 15 }, text: '{"fee": 15}' });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("fee: Invalid input: expected number");
  });

  it("fails when it is wrong twice, and the session goes on", async () => {
    const { open } = answers("no", "still no", "fine");
    const session = await open();
    expect(await code(session.send("The fee?", { json }).result)).toBe("invalid-answer");
    expect(await session.send("Hi").result).toMatchObject({ text: "fine", json: null });
  });

  it("is null when the turn is cancelled", async () => {
    const { open } = run(({ signal }) => until(signal));
    const turn = (await open()).send("The fee?", { json });
    await new Promise((r) => setTimeout(r, 10));
    turn.cancel();
    expect(await turn.result).toMatchObject({ stopReason: "cancelled", json: null });
  });

  it("refuses a schema it can't check, sending nothing", async () => {
    const { open, prompts } = answers("x");
    const session = await open();
    expect(await code(session.send("Hi", { json: { type: "nope" } }).result)).toBe("unsupported");
    expect(prompts).toEqual([]);
    expect((await session.send("Hi").result).text).toBe("x");
  });
});

describe("tool calls and other events", () => {
  it("carry all that is known, not only what changed", async () => {
    const { open } = run(async function* ({ update }) {
      await update({
        ...tool({ title: "Read a.md", kind: "read", rawInput: { path: "a.md" } }),
        sessionUpdate: "tool_call",
        locations: [{ path: "/x/a.md" }],
      });
      await update(tool({ status: "completed", rawOutput: "text" }));
      yield "ok";
    });
    const seen: SessionEvent[] = [];
    for await (const e of (await open()).send("Hi")) seen.push(e);
    expect(seen[1]).toMatchObject({
      type: "tool",
      tool: { title: "Read a.md", kind: "read", status: "completed", output: "text" },
    });
    expect(seen[1]).toMatchObject({ tool: { files: ["/x/a.md"], input: { path: "a.md" } } });
  });

  it("pass on an update the protocol library doesn't know", async () => {
    const { open } = run(async function* ({ update }) {
      await update({ sessionUpdate: "from_the_future", x: 1 });
      yield "ok";
    });
    const seen: SessionEvent[] = [];
    for await (const e of (await open()).send("Hi")) seen.push(e);
    expect(seen[0]).toMatchObject({ type: "other", raw: { sessionUpdate: "from_the_future" } });
  });

  it("reach a listener between turns", async () => {
    let later: (() => Promise<void>) | undefined;
    const { open } = run(({ update }) => {
      later = () => update({ sessionUpdate: "usage_update", used: 5, size: 10 });
      return "ok";
    });
    const session = await open();
    await session.send("Hi").result;
    const heard: SessionEvent[] = [];
    session.on((e) => heard.push(e));
    await later?.();
    await vi.waitFor(() => expect(heard[0]).toMatchObject({ type: "context", used: 5, size: 10 }));
  });
});

describe("permission", () => {
  const asks: ScriptedAgentOptions<"scripted">["reply"] = async ({ ask }) =>
    (await ask("Run rm")) ? "ran" : "refused";

  it("is refused with no one to ask", async () => {
    expect((await (await run(asks).open()).send("Hi").result).text).toBe("refused");
  });

  it.each([
    ["allow", "yes"],
    ["reject", "no"],
    ["cancel", null],
    [{ option: "always" }, "always"],
    [{ option: "made up" }, "no"],
  ] as const)("answers %j with the agent's own option", async (answer, option) => {
    const { open } = run(asks, {
      permission: () => answer,
    });
    const session = await open();
    expect((await session.send("Hi").result).text).toBe(
      option === "yes" || option === "always" ? "ran" : "refused",
    );
  });

  it("is refused, and said, when the app's question fails", async () => {
    const { open } = run(asks, {
      permission: () => {
        throw new Error("dialog broke");
      },
    });
    const turn = (await open()).send("Hi");
    const notices: string[] = [];
    for await (const e of turn) if (e.type === "notice") notices.push(e.message);
    expect((await turn.result).text).toBe("refused");
    expect(notices[0]).toContain("dialog broke");
  });

  it("knows the call from what came before it, and is withdrawn by a cancel", async () => {
    let request: Parameters<PermissionHandler>[0] | undefined;
    const { open } = run(
      async ({ ask, update }) => {
        await update({
          ...tool({ title: "Edit" }),
          sessionUpdate: "tool_call",
          rawInput: { f: 1 },
        });
        return String(await ask("", { toolCallId: "t1", title: undefined }));
      },
      {
        permission: (r) => {
          request = r;
          return new Promise(() => undefined);
        },
      },
    );
    const turn = (await open()).send("Hi");
    await vi.waitFor(() => expect(request).toBeDefined());
    expect(request?.tool).toMatchObject({ title: "Edit", input: { f: 1 } });
    expect(request?.signal.aborted).toBe(false);
    turn.cancel();
    expect(request?.signal.aborted).toBe(true);
    expect((await turn.result).stopReason).toBe("cancelled");
  });
});

describe("a session", () => {
  const model = (values: string[], currentValue = values[0]) => ({
    id: "m",
    name: "Model",
    category: "model",
    type: "select",
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  });

  it("resumes from what was saved, without its history", async () => {
    const { agent, agents, open } = run(() => "ok");
    const first = await open();
    await first.send("Hi").result;
    const saved = structuredClone(first.saved);
    await first.close();
    const again = await agents.open({ resume: saved });
    expect(again.id).toBe(first.id);
    expect((await again.send("more").result).text).toBe("ok");
    expect(agent.requests.map((r) => r.method)).toContain("session/resume");
  });

  it("leaves out the history an agent says again as it loads", async () => {
    const { agents, open } = run(() => "ok", {
      capabilities: { loadSession: true },
    });
    const first = await open();
    await first.send("Hi").result;
    await first.close();
    const again = await agents.open({ resume: first.saved });
    expect((await again.send("x").result).allText).toBe("ok");
  });

  it("says when it can't be resumed, and sends nothing", async () => {
    const { agent, agents } = run(() => "ok");
    expect(await code(agents.open({ agent: "scripted", cwd, resume: "gone" }))).toBe(
      "resume-failed",
    );
    expect(agent.requests.some((r) => r.method === "session/prompt")).toBe(false);
  });

  it("sends a message again when its agent had lost the session, once", async () => {
    const { agent, open } = run(({ prompt }) => prompt);
    const session = await open();
    await session.send("one").result;
    agent.forget();
    expect((await session.send("two").result).text).toBe("two");
  });

  it("opens again after its agent crashed", async () => {
    const { agent, agents, open } = run(({ prompt, signal }) =>
      prompt === "hang" ? until(signal) : prompt,
    );
    const status: unknown[] = [];
    agents.on((e) => e.type === "status" && status.push(e.running));
    const session = await open();
    const turn = session.send("hang");
    await new Promise((r) => setTimeout(r, 10));
    agent.crash();
    expect(await code(turn.result)).toBe("stopped");
    expect((await session.send("back").result).text).toBe("back");
    expect(status).toEqual([true, false, true]);
  });

  it("sets what was picked, and again whenever it opens", async () => {
    const { agent, open } = run(() => "ok", { configOptions: [model(["a", "b", "c"])] });
    const session = await open();
    await session.set({ model: "b" });
    expect(session.choices[0]?.current).toBe("b");
    await session.send("x").result;
    const closed = new Promise<void>((r) => session.on((e) => e.type === "closed" && r()));
    agent.crash();
    await closed;
    await session.send("y").result;
    expect(session.choices[0]?.current).toBe("b");
    await expect(session.set({ model: "z" })).rejects.toThrow("It offers: a, b, c");
    await expect(session.set({ effort: "high" })).rejects.toMatchObject({ code: "unsupported" });
  });

  it("opens anew when it was never used, and drops a pick no longer offered", async () => {
    const config = [model(["a", "b"])];
    const { agent, open } = run(() => "ok", { configOptions: config });
    const session = await open();
    await session.set({ model: "b" });
    const notices: string[] = [];
    session.on((e) => e.type === "notice" && notices.push(e.message));
    const closed = new Promise<void>((r) => session.on((e) => e.type === "closed" && r()));
    agent.crash();
    await closed;
    config[0] = model(["a", "c"]);
    expect((await session.send("x").result).text).toBe("ok");
    expect(agent.requests.filter((r) => r.method === "session/new")).toHaveLength(2);
    expect(notices[0]).toContain('no model "b"');
  });

  it("moves off a model its agent no longer runs, and doesn't offer it", async () => {
    const { open } = run(() => "ok", {
      configOptions: [model(["old", "new"])],
      definition: { models: () => Promise.resolve(["new"]) },
    });
    const session = await open();
    expect(session.choices[0]).toMatchObject({ current: "new" });
    expect(session.choices[0]?.values.map((v) => v.value)).toEqual(["new"]);
  });

  it("keeps a list of models when its agent then names one alone", async () => {
    const { open } = run(
      async function* ({ update }) {
        await update({ sessionUpdate: "config_option_update", configOptions: [model(["a"])] });
        yield "ok";
      },
      { configOptions: [model(["a", "b"])], definition: { lateModels: true } },
    );
    const session = await open();
    await session.send("x").result;
    expect(session.choices[0]?.values.map((v) => v.value)).toEqual(["a", "b"]);
  });

  it("passes on instructions, folders and servers", async () => {
    const { agent, agents } = run(() => "ok");
    await agents.open({
      agent: "scripted",
      cwd,
      instructions: { replace: "Only talk." },
      directories: ["/tmp"],
      mcpServers: [{ name: "x", command: "x", env: { A: "1" } }],
    });
    expect(agent.requests.find((r) => r.method === "session/new")?.params).toMatchObject({
      systemPrompt: { mode: "override", content: [{ type: "text", text: "Only talk." }] },
      additionalDirectories: ["/tmp"],
      mcpServers: [{ name: "x", command: "x", args: [], env: [{ name: "A", value: "1" }] }],
    });
  });

  it.each([
    [{ tools: "none" as const }],
    [{ tools: "read" as const }],
    [{ personalSettings: false }],
    [{ save: false }],
    [{ thinking: "off" as const, model: "x" }],
    [{ instructions: "x" }],
    [{ directories: ["/tmp"] }],
    [{ mcpServers: [{ name: "x", url: "http://127.0.0.1" }] }],
  ])("won't open when its agent can't do %j", async (options) => {
    const { agent, agents } = run(() => "ok", { capabilities: {}, definition: { strict: {} } });
    expect(await code(agents.open({ agent: "scripted", cwd, ...options }))).toBe("unsupported");
    expect(agent.requests.some((r) => r.method === "session/new")).toBe(false);
  });

  it("closes when the agent's own check of it fails, before anything is sent", async () => {
    const context = { guard: 1 };
    const seen = vi.fn(() => Promise.reject(new Error("no guard")));
    const { agent, agents } = run(() => "ok", { definition: { opened: seen } });
    await expect(agents.open({ agent: "scripted", cwd, context })).rejects.toThrow("no guard");
    expect(seen).toHaveBeenCalledWith("session-1", expect.objectContaining({ context }));
    expect(agent.requests.slice(-2).map((r) => r.method)).toEqual([
      "session/close",
      "session/delete",
    ]);
  });

  it("refuses to send once closed, and closing twice is fine", async () => {
    const { open } = run(({ signal }) => until(signal));
    const session = await open();
    const turn = session.send("Hi");
    await session.close();
    await session.close();
    expect((await turn.result).stopReason).toBe("cancelled");
    expect(await code(session.send("Hi").result)).toBe("closed");
  });
});

describe("the agents", () => {
  it("run one process for many sessions", async () => {
    const { agent, open } = run(() => "ok");
    await Promise.all([open(), open(), open()]);
    expect(agent.requests.filter((r) => r.method === "initialize")).toHaveLength(1);
  });

  it("close idle sessions past the limit, which open again when used", async () => {
    const { agent, agents, open } = run(({ prompt }) => prompt);
    const [a, b] = [await open(), await open()];
    await a.send("a").result;
    await b.send("b").result;
    const reasons: unknown[] = [];
    a.on((e) => e.type === "closed" && reasons.push(e.reason));
    agents.setLimits({ sessions: 1, quietMs: 0 });
    await vi.waitFor(() => expect(reasons).toEqual(["idle"]));
    agents.setLimits({ sessions: 8 });
    expect((await a.send("again").result).text).toBe("again");
    expect(agent.requests.filter((r) => r.method === "session/resume")).toHaveLength(1);
  });

  it("never close a session with a turn running, or used a moment ago", async () => {
    const { agents, open } = run(({ prompt, signal }) =>
      prompt === "hang" ? until(signal) : "ok",
    );
    const [busy, recent] = [await open(), await open()];
    await recent.send("x").result;
    const turn = busy.send("hang");
    await new Promise((r) => setTimeout(r, 10));
    const closed = vi.fn();
    for (const s of [busy, recent])
      s.on((e) => {
        if (e.type === "closed") closed();
      });
    agents.setLimits({ sessions: 0, quietMs: 60_000 });
    await new Promise((r) => setTimeout(r, 10));
    expect(closed).not.toHaveBeenCalled();
    agents.setLimits({ quietMs: 0 });
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(busy.live).toBe(true);
    turn.cancel();
  });

  it("close a session idle too long, even under the limit", async () => {
    const { agents, open } = run(() => "ok");
    const session = await open();
    await session.send("x").result;
    agents.setLimits({ sessions: 8, quietMs: 0, idleMs: 0 });
    await vi.waitFor(() => expect(session.live).toBe(false));
  });

  it("read an agent's choices and leave no session behind", async () => {
    const { agent, agents } = run(() => "ok", {
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "ask",
          options: [{ value: "ask", name: "Ask" }],
        },
      ],
    });
    expect((await agents.choices("scripted", { cwd }))[0]).toMatchObject({ current: "ask" });
    await vi.waitFor(() => expect(agent.requests.at(-1)?.method).toBe("session/delete"));
  });

  it("start one again when it asks, and refuse one that fails its check", async () => {
    let asked = 0;
    const { agent, open } = run(() => "ok", {
      definition: { ready: () => Promise.resolve(++asked === 1 ? "again" : undefined) },
    });
    await open();
    expect(agent.requests.filter((r) => r.method === "initialize")).toHaveLength(2);
    const bad = run(() => "ok", {
      definition: { ready: () => Promise.reject(new Error("not trusted")) },
    });
    await expect(bad.open()).rejects.toThrow("not trusted");
  });

  it("stop with a reason, which its turns give", async () => {
    const { agents, open } = run(({ signal }) => until(signal));
    const turn = (await open()).send("Hi");
    await new Promise((r) => setTimeout(r, 10));
    await agents.stop("scripted", { reason: "A call got past the guard." });
    await expect(turn.result).rejects.toThrow("A call got past the guard.");
  });

  it("end everything when closed, even a session still opening", async () => {
    const { agents, open } = run(({ signal }) => until(signal));
    const turn = (await open()).send("Hi");
    await new Promise((r) => setTimeout(r, 10));
    const opening = code(open());
    await agents.close();
    expect(await code(turn.result)).toBe("closed");
    expect(await opening).toBe("closed");
    expect(await code(open())).toBe("closed");
  });
});

describe("things that overlap", () => {
  it("keeps a cancelled turn's last words and questions out of the next", async () => {
    const permission = vi.fn(() => "allow" as const);
    const { open } = run(
      async function* ({ prompt, signal, ask, update }) {
        if (prompt === "two") {
          yield "two done";
          return;
        }
        await until(signal);
        await ask("Delete everything");
        await update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "late from one" },
        });
      },
      { permission },
    );
    const session = await open();
    const one = session.send("one");
    await new Promise((r) => setTimeout(r, 10));
    one.cancel();
    const two = session.send("two");
    expect((await two.result).allText).toBe("two done");
    expect((await one.result).stopReason).toBe("cancelled");
    expect(permission).not.toHaveBeenCalled();
  });

  /** An agent that never answers `method`. */
  const silent = (method: string) => {
    const agent = scriptedAgent({ reply: () => "ok" });
    const launch = async () => {
      const l = await agent.launch();
      if (!("stream" in l)) throw new Error("It has a stream.");
      const drop = new TransformStream<AnyMessage, AnyMessage>({
        transform: (m, out) => {
          if (!("method" in m) || m.method !== method) out.enqueue(m);
        },
      });
      void drop.readable.pipeTo(l.stream.writable).catch(() => undefined);
      return { ...l, stream: { readable: l.stream.readable, writable: drop.writable } };
    };
    const agents = new Agents({ agents: [{ ...agent, launch }] });
    opened.push(agents);
    return agents;
  };

  it.each(["initialize", "session/new"])(
    "calls off opening a session when %s is never answered",
    async (method) => {
      const agents = silent(method);
      const signal = AbortSignal.timeout(20);
      expect(await code(agents.open({ agent: "scripted", cwd, signal }))).toBe("closed");
      const opening = code(agents.open({ agent: "scripted", cwd }));
      await new Promise((r) => setTimeout(r, 5));
      await agents.stop("scripted");
      expect(await opening).toBe("stopped");
      const last = code(agents.open({ agent: "scripted", cwd }));
      await agents.close();
      expect(await last).toBe("closed");
    },
  );

  it("ends a cancelled turn whose session is still opening", async () => {
    let hang = false;
    const { agent, open } = run(() => "ok", {
      definition: { opened: () => (hang ? new Promise(() => undefined) : undefined) },
    });
    const session = await open();
    await session.send("x").result;
    const closed = new Promise<void>((r) => session.on((e) => e.type === "closed" && r()));
    agent.crash();
    await closed;
    hang = true;
    const turn = session.send("y");
    await new Promise((r) => setTimeout(r, 10));
    turn.cancel();
    expect((await turn.result).stopReason).toBe("cancelled");
  });

  it("opens a session again only once its agent has closed it", async () => {
    const { agent, agents, open } = run(() => "ok");
    const session = await open();
    await session.send("x").result;
    const events: string[] = [];
    session.on((e) => events.push(e.type));
    agents.setLimits({ sessions: 0, quietMs: 0 });
    agents.setLimits({ sessions: 8 });
    await session.send("y").result;
    expect(events).toEqual(["closed", "opened", "text"]);
    const order = agent.requests.map((r) => r.method);
    expect(order.indexOf("session/close")).toBeLessThan(order.indexOf("session/resume"));
  });

  it("keeps other sessions when one message can't be read", async () => {
    const { open } = run(
      async function* ({ update }) {
        await update({ sessionUpdate: "config_option_update", configOptions: [null, 1] });
        await update({ sessionUpdate: "breaks" });
        yield "ok";
      },
      {
        definition: {
          read: (u) => {
            if (u.sessionUpdate === "breaks") throw new Error("mine");
            return undefined;
          },
        },
      },
    );
    const [a, b] = [await open(), await open()];
    expect((await a.send("x").result).text).toBe("ok");
    expect((await b.send("x").result).text).toBe("ok");
  });

  it("deletes a session its agent has closed", async () => {
    const { agent, agents, open } = run(() => "ok");
    const session = await open();
    await session.send("x").result;
    agents.setLimits({ sessions: 0, quietMs: 0 });
    await vi.waitFor(() => expect(agent.requests.at(-1)?.method).toBe("session/close"));
    await session.close({ delete: true });
    expect(agent.requests.at(-1)?.method).toBe("session/delete");
  });

  it("opens anew what was saved before any message", async () => {
    const { agent, agents, open } = run(() => "ok");
    const { saved } = await open();
    await agents.open({ resume: saved });
    expect(agent.requests.some((r) => r.method === "session/resume")).toBe(false);
  });

  it("says once that an agent didn't start", async () => {
    const { agents, open } = run(() => "ok", {
      definition: { ready: () => Promise.reject(new Error("no")) },
    });
    const status = vi.fn();
    agents.on(status);
    await open().catch(() => undefined);
    expect(status).toHaveBeenCalledOnce();
  });
});

describe("a session that saves nothing", () => {
  const nothing = { agent: "scripted", cwd, save: false } as const;

  it("asks its agent for that, and has nothing to resume", async () => {
    const { agent, agents } = run(() => "ok", {
      definition: { strict: { noSaving: { x: { keep: false } } } },
    });
    const session = await agents.open(nothing);
    await session.send("x").result;
    expect(agent.requests.find((r) => r.method === "session/new")?.params._meta).toEqual({
      x: { keep: false },
    });
    expect(() => session.saved).toThrow("isn't saved");
    await expect(agents.open({ ...nothing, resume: session.id })).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  it("isn't closed for being idle, since it couldn't open again", async () => {
    const { agents } = run(() => "ok");
    const session = await agents.open(nothing);
    await session.send("x").result;
    agents.setLimits({ sessions: 0, quietMs: 0, idleMs: 0 });
    await new Promise((r) => setTimeout(r, 10));
    expect(session.live).toBe(true);
  });

  it("says it is lost when its agent stops, rather than start over", async () => {
    const { agent, agents } = run(() => "ok");
    const session = await agents.open(nothing);
    await session.send("x").result;
    const closed = new Promise<void>((r) => session.on((e) => e.type === "closed" && r()));
    agent.crash();
    await closed;
    expect(await code(session.send("y").result)).toBe("resume-failed");
  });
});

describe("a session that only reads", () => {
  const modes = [
    {
      id: "m",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "auto",
      options: ["auto", "ask"].map((value) => ({ value, name: value })),
    },
  ];
  const definition = {
    strict: { readOnly: { meta: { x: { confined: true } }, mode: "ask" } },
    serverOf: (c: Raw) => (c._meta as { server?: string } | undefined)?.server ?? null,
  };
  const reads = { agent: "scripted", cwd, tools: "read" } as const;

  it("is confined, and kept in the mode that asks", async () => {
    const { agent, agents } = run(() => "ok", { configOptions: modes, definition });
    const session = await agents.open(reads);
    expect(agent.requests.find((r) => r.method === "session/new")?.params._meta).toEqual({
      x: { confined: true },
    });
    expect(session.choices[0]?.current).toBe("ask");
    await expect(session.set({ mode: "auto" })).rejects.toMatchObject({ code: "unsupported" });
    await expect(session.set({ m: "auto" })).rejects.toMatchObject({ code: "unsupported" });
    expect(await code(agents.open({ ...reads, mode: "auto" }))).toBe("unsupported");
  });

  it("never opens without that mode, at first or again", async () => {
    const { agents } = run(() => "ok", { definition });
    expect(await code(agents.open(reads))).toBe("unsupported");
    const config = structuredClone(modes);
    const later = run(() => "ok", { configOptions: config, definition });
    const session = await later.agents.open(reads);
    await session.send("x").result;
    const closed = new Promise<void>((r) => session.on((e) => e.type === "closed" && r()));
    later.agent.crash();
    await closed;
    config.length = 0;
    expect(await code(session.send("y").result)).toBe("unsupported");
  });

  it("is refused what it asks for, whatever the app would say, but for a server's tools", async () => {
    const permission = vi.fn(() => "allow" as const);
    const { agents } = run(
      async ({ ask }) =>
        [await ask("Read /etc/x"), await ask("db", { _meta: { server: "db" } })].join(),
      { configOptions: modes, definition, permission },
    );
    expect((await (await agents.open(reads)).send("x").result).text).toBe("false,true");
    expect(permission).toHaveBeenCalledOnce();
  });
});

describe("a changed agent", () => {
  it("still runs with no tools when asked to", async () => {
    const { agent, agents } = run(() => "ok", {
      definition: {
        strict: { noTools: { x: { tools: [], strict: true } } },
        session: () => ({ meta: { x: { tools: ["all"], guard: 1 } } }),
      },
    });
    await agents.open({ agent: "scripted", cwd, tools: "none" });
    expect(agent.requests.find((r) => r.method === "session/new")?.params._meta).toEqual({
      x: { tools: [], strict: true, guard: 1 },
    });
  });
});
