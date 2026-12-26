import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agents, type PermissionHandler, type SessionEvent } from "../src/index.ts";
import { LoopbackMcp } from "../src/mcp.ts";
import {
  scriptedAgent,
  type ScriptedAgentOptions,
  type ScriptedTurn,
} from "../src/testing/index.ts";

type Server = { name: string; url: string; headers: { name: string; value: string }[] };
const serverOf = (turn: ScriptedTurn) => (turn.session.mcpServers as Server[])[0] as Server;

/** Call a team tool as an agent does. */
async function call(turn: ScriptedTurn, name: string, args: object): Promise<string> {
  const s = serverOf(turn);
  const rpc = async (method: string, params: object) => {
    const res = await fetch(s.url, {
      method: "POST",
      headers: Object.fromEntries(s.headers.map((h) => [h.name, h.value])),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return ((await res.json()) as { result: { content?: { text: string }[] } }).result;
  };
  await rpc("tools/list", {});
  return (await rpc("tools/call", { name, arguments: args })).content?.[0]?.text ?? "";
}

const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()));
});
function team(
  lead: ScriptedAgentOptions<"lead">["reply"],
  helper: ScriptedAgentOptions<"helper">["reply"],
  permission?: PermissionHandler,
) {
  const l = scriptedAgent({
    id: "lead",
    reply: lead,
    definition: { serverOf: (c) => (c._meta as { server?: string } | undefined)?.server ?? null },
  });
  const h = scriptedAgent({ id: "helper", reply: helper });
  const agents = new Agents({ agents: [l, h], ...(permission ? { permission } : {}) });
  opened.push(agents);
  const members = {
    bob: { agent: "helper", about: "Knows things." },
    eve: { agent: "helper", about: "Checks things." },
  } as const;
  const open = () => agents.open({ agent: "lead", cwd: process.cwd(), team: members });
  return { l, h, agents, members, open };
}
const until = (signal: AbortSignal) =>
  new Promise<string>((r) => signal.addEventListener("abort", () => r(""), { once: true }));

describe("a team", () => {
  it("answers its lead, and shows its work in the lead's turn", async () => {
    const { l, open } = team(
      (t) => call(t, "ask_teammate", { name: "bob", task: "The answer?" }),
      ({ prompt }) => `${prompt} 42`,
    );
    const turn = (await open()).send("Go");
    const seen: SessionEvent[] = [];
    for await (const e of turn) seen.push(e);
    expect((await turn.result).text).toBe("The answer? 42");
    const inner = seen.flatMap((e) => (e.type === "teammate" ? [`${e.name}:${e.event.type}`] : []));
    expect(inner).toEqual(["bob:asked", "bob:text", "bob:answered"]);
    const prompt = l.requests.find((r) => r.method === "session/new")?.params.systemPrompt;
    expect(JSON.stringify(prompt)).toContain("bob: Knows things.");
  });

  it("remembers what a teammate was asked before", async () => {
    const { h, open } = team(
      async (t) =>
        (await call(t, "ask_teammate", { name: "bob", task: "1" })) +
        (await call(t, "ask_teammate", { name: "bob", task: "2" })),
      ({ prompt }) => prompt,
    );
    expect((await (await open()).send("Go").result).text).toBe("12");
    expect(h.requests.filter((r) => r.method === "session/new")).toHaveLength(1);
  });

  it("works at the same time, and one at work says so", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((r) => (release = r));
    const { open } = team(
      async (t) => {
        await call(t, "ask_teammate", { name: "bob", task: "a", wait: false });
        await call(t, "ask_teammate", { name: "eve", task: "b", wait: false });
        const busy = await call(t, "ask_teammate", { name: "bob", task: "c" });
        release();
        const answers = await Promise.all(
          ["bob", "eve"].map((name) => call(t, "wait_for_teammate", { name })),
        );
        return [busy, ...answers].join("|");
      },
      async ({ prompt }) => {
        await held;
        return prompt;
      },
    );
    expect((await (await open()).send("Go").result).text).toBe(
      "bob is still working on your last task. Call wait_for_teammate first.|a|b",
    );
  });

  it("stops when its lead's turn ends without waiting", async () => {
    const started = Promise.withResolvers<undefined>();
    const stopped = vi.fn();
    const { open } = team(
      async (t) => {
        await call(t, "ask_teammate", { name: "bob", task: "a", wait: false });
        await started.promise;
        return "done without bob";
      },
      async ({ signal }) => {
        started.resolve(undefined);
        await until(signal);
        stopped();
        return "";
      },
    );
    expect((await (await open()).send("Go").result).text).toBe("done without bob");
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce());
  });

  it("stops at once when its lead is cancelled", async () => {
    const stopped = vi.fn();
    const started = vi.fn();
    const { open } = team(
      (t) => call(t, "ask_teammate", { name: "bob", task: "a" }),
      async ({ signal }) => {
        started();
        await until(signal);
        stopped();
        return "";
      },
    );
    const turn = (await open()).send("Go");
    await vi.waitFor(() => expect(started).toHaveBeenCalled());
    turn.cancel();
    expect((await turn.result).stopReason).toBe("cancelled");
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce());
  });

  it("tells its lead when a teammate fails, or has no such name", async () => {
    const { open } = team(
      async (t) =>
        (await call(t, "ask_teammate", { name: "bob", task: "a" })) +
        "|" +
        (await call(t, "ask_teammate", { name: "toString", task: "a" })),
      () => Promise.reject(new Error("broke")),
    );
    expect((await (await open()).send("Go").result).text).toBe(
      'bob couldn\'t do it: broke|There is no teammate "toString". Your team: bob, eve.',
    );
  });

  it("asks the app for its permissions, with its name", async () => {
    const names: (string | null)[] = [];
    const { open } = team(
      (t) => call(t, "ask_teammate", { name: "bob", task: "a" }),
      async ({ ask }) => ((await ask("Edit")) ? "did" : "didn't"),
      (r) => {
        names.push(r.teammate);
        return "allow";
      },
    );
    expect((await (await open()).send("Go").result).text).toBe("did");
    expect(names).toEqual(["bob"]);
  });

  it("is asked without a question to the app, and nothing else is", async () => {
    const permission = vi.fn(() => "reject" as const);
    const { open } = team(
      async (t) => {
        const { name } = serverOf(t);
        const own = await t.ask("anything", { _meta: { server: name } });
        // A command titled like the team's tool, and another server.
        const title = await t.ask(`${name}: ask_teammate`);
        const other = await t.ask("x", { _meta: { server: "team_other" } });
        return [own, title, other].join();
      },
      () => "",
      permission,
    );
    expect((await (await open()).send("Go").result).text).toBe("true,false,false");
    expect(permission).toHaveBeenCalledTimes(2);
  });

  it("is resumed with its lead", async () => {
    const { h, agents, members, open } = team(
      (t) => call(t, "ask_teammate", { name: "bob", task: "a" }),
      () => "ok",
    );
    const lead = await open();
    await lead.send("Go").result;
    const saved = JSON.parse(JSON.stringify(lead.saved)) as typeof lead.saved;
    expect(saved.team?.bob?.agent).toBe("helper");
    await lead.close();
    const again = await agents.open({ resume: saved, team: members });
    expect((await again.send("Go").result).text).toBe("ok");
    expect(h.requests.map((r) => r.method)).toContain("session/resume");
  });

  it("saves nothing either when its lead doesn't", async () => {
    const { h, agents, members } = team(
      (t) => call(t, "ask_teammate", { name: "bob", task: "a" }),
      () => "ok",
    );
    h.strict = { noSaving: { kept: false } };
    const lead = await agents.open({
      agent: "lead",
      cwd: process.cwd(),
      team: members,
      save: false,
    });
    await lead.send("Go").result;
    expect(h.requests.find((r) => r.method === "session/new")?.params._meta).toEqual({
      kept: false,
    });
  });

  it("says so when the agent never looked for it", async () => {
    const { open } = team(
      () => "alone",
      () => "",
    );
    const session = await open();
    const notices: string[] = [];
    session.on((e) => e.type === "notice" && notices.push(e.message));
    await session.send("Go").result;
    await vi.waitFor(() => expect(notices[0]).toContain("couldn't reach its team"));
  });
});

describe("teams that overlap", () => {
  it("each reach their own tools when opened at once", async () => {
    const { open } = team(
      (t) => call(t, "ask_teammate", { name: "bob", task: "a" }),
      () => "ok",
    );
    const sessions = await Promise.all([open(), open(), open()]);
    const said = await Promise.all(sessions.map((s) => s.send("Go").result));
    expect(said.map((r) => r.text)).toEqual(["ok", "ok", "ok"]);
  });

  it("take no work from a lead that was cancelled", async () => {
    const helper = vi.fn(() => "ok");
    let answer = "";
    const { open } = team(async (t) => {
      await until(t.signal);
      answer = await call(t, "ask_teammate", { name: "bob", task: "a", wait: false });
      return "";
    }, helper);
    const turn = (await open()).send("Go");
    await new Promise((r) => setTimeout(r, 10));
    turn.cancel();
    await turn.result;
    expect(answer).toBe("Your turn is over.");
    expect(helper).not.toHaveBeenCalled();
  });
});

describe("the tool server", () => {
  it("answers only its own computer's programs with a key", async () => {
    const mcp = new LoopbackMcp();
    await mcp.start();
    const { url, headers, remove } = mcp.add({
      instructions: "",
      tools: [],
      listed: () => undefined,
      call: () => Promise.resolve({ text: "" }),
    });
    const status = (h: Record<string, string>, body = '{"id":1,"method":"ping"}') =>
      new Promise<number>((resolve, reject) => {
        const req = request(url, { method: "POST", headers: h }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end(body);
      });
    expect(await status(headers)).toBe(200);
    expect(await status({})).toBe(401);
    expect(await status({ Authorization: "Bearer wrong" })).toBe(401);
    expect(await status({ ...headers, Origin: "https://evil.test" })).toBe(403);
    expect(await status({ ...headers, Host: "evil.test" })).toBe(403);
    expect(await status(headers, "not json")).toBe(400);
    remove();
    expect(await status(headers)).toBe(401);
    mcp.close();
  });
});
