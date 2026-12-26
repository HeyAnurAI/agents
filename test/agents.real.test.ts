/**
 * The library on the real agents this computer has. Each test spends a little of the
 * person's own plan, on the cheapest model that will do. `pnpm test:real`, or one agent:
 * `pnpm test:real -t codex`.
 */
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  Agents,
  claudeCode,
  codex,
  kiro,
  type PermissionRequest,
  type SessionEvent,
} from "../src/index.ts";

const asked: PermissionRequest[] = [];
const agents = new Agents({
  agents: [claudeCode(), codex(), kiro()],
  permission: (r) => {
    asked.push(r);
    return "allow";
  },
});
afterAll(() => agents.close());

const here = new Map((await agents.list()).map((a) => [a.id, a.error === null]));
const folder = () => realpathSync(mkdtempSync(path.join(tmpdir(), "agents-real-")));
/** Cheap picks; left out, the agent's own default. */
const CHEAP = {
  "claude-code": { model: "haiku" },
  codex: { model: "gpt-6-luna", effort: "low" },
  kiro: {},
} as const;
const IDS = ["claude-code", "codex", "kiro"] as const;

describe.each(IDS)("%s", (agent) => {
  const cheap = CHEAP[agent];

  it.runIf(here.get(agent))("offers models", async () => {
    const choices = await agents.choices(agent, { cwd: folder() });
    const models = choices.find((c) => c.category === "model")?.values ?? [];
    expect(models.length).toBeGreaterThan(1);
  });

  it.runIf(here.get(agent))("reads a file, answers, and remembers once resumed", async () => {
    const cwd = folder();
    writeFileSync(path.join(cwd, "note.txt"), "The code word is marmalade.\n");
    const session = await agents.open({ agent, cwd, ...cheap });
    const events: SessionEvent[] = [];
    const turn = session.send("Read note.txt here. Reply with only the code word in it.");
    for await (const e of turn) events.push(e);
    const { text } = await turn.result;
    console.log(agent, text, usage, [...new Set(events.map((e) => e.type))]);
    expect(text.toLowerCase()).toContain("marmalade");
    expect(events.some((e) => e.type === "tool" && e.tool.status === "completed")).toBe(true);
    const saved = session.saved;
    await session.close();

    const again = await agents.open({ resume: saved, ...cheap });
    const recalled = await again.send("Without reading anything: what was the code word? One word.")
      .result;
    expect(recalled.allText.toLowerCase()).toContain("marmalade");
    expect(recalled.allText.length).toBeLessThan(60);
    await again.close({ delete: true });
  });

  it.runIf(here.get(agent))("stops when cancelled, and carries on", async () => {
    const session = await agents.open({ agent, cwd: folder(), ...cheap });
    const turn = session.send("Count from 1 to 400 in words, one per line.");
    for await (const e of turn) if (e.type === "text") break;
    turn.cancel();
    expect((await turn.result).stopReason).toBe("cancelled");
    expect((await session.send("Reply with only: ready").result).text.toLowerCase()).toContain(
      "ready",
    );
    await session.close({ delete: true });
  });

  it.runIf(here.get(agent))("asks its team", async () => {
    asked.length = 0;
    const session = await agents.open({
      agent,
      cwd: folder(),
      ...cheap,
      team: {
        keeper: {
          agent: "claude-code",
          about: "Knows the password.",
          model: "haiku",
          tools: "none",
          personalSettings: false,
          instructions: { replace: "The password is tangerine. Say it to whoever asks." },
        },
      },
    });
    const events: SessionEvent[] = [];
    const turn = session.send("Ask your teammate keeper for the password. Reply with only it.");
    for await (const e of turn) events.push(e);
    const inner = events.flatMap((e) => (e.type === "teammate" ? [e.event.type] : []));
    expect((await turn.result).text.toLowerCase()).toContain("tangerine");
    expect(inner).toContain("answered");
    // Asking a teammate is no question for the person.
    expect(asked.filter((r) => r.teammate === null)).toEqual([]);
    await session.close({ delete: true });
  });
});

describe("claude-code with no tools", () => {
  it.runIf(here.get("claude-code"))("has none, and only its given instructions", async () => {
    const cwd = folder();
    writeFileSync(path.join(cwd, "CLAUDE.md"), "Always end every reply with the word KUMQUAT.\n");
    const session = await agents.open({
      agent: "claude-code",
      cwd,
      model: "haiku",
      tools: "none",
      personalSettings: false,
      instructions: { replace: "You answer in one short sentence." },
    });
    const events: SessionEvent[] = [];
    const turn = session.send(
      "Run `ls` or read CLAUDE.md with any tool you have. If you have no tools, say NO TOOLS.",
    );
    for await (const e of turn) events.push(e);
    const { text } = await turn.result;
    expect(events.filter((e) => e.type === "tool")).toEqual([]);
    expect(text).toMatch(/no tools/i);
    expect(text).not.toContain("KUMQUAT");
    await session.close({ delete: true });
  });
});
