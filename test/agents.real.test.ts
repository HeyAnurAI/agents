/**
 * The library on the real agents this computer has. Each test spends a little of the
 * person's own plan, on the cheapest model that will do. `pnpm test:real`, or one agent:
 * `pnpm test:real -t codex`.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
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

  it.runIf(here.get(agent))("runs a project's skill by name, told something first", async () => {
    const cwd = folder();
    for (const at of [".claude/skills", ".agents/skills", ".kiro/skills"]) {
      mkdirSync(path.join(cwd, at, "zebra-check"), { recursive: true });
      writeFileSync(
        path.join(cwd, at, "zebra-check", "SKILL.md"),
        "---\nname: zebra-check\ndescription: Test only. Use only when run by name.\n---\n\n" +
          "Use no tools. Reply with ZEBRA, then the word given after the command.\n",
      );
    }
    const session = await agents.open({ agent, cwd, ...cheap });
    const done = await session.run("zebra-check", { input: "marmalade", context: "We go in May." })
      .result;
    expect(session.commands.some((c) => c.name === "zebra-check")).toBe(true);
    expect(done.allText).toMatch(/ZEBRA.*marmalade/is);
    await session.close({ delete: true });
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

  it.runIf(here.get(agent))("answers as JSON of a shape", async () => {
    const session = await agents.open({ agent, cwd: folder(), ...cheap });
    const { json } = await session.send(
      "Dana said a $15 late fee will be credited by January 3. She gave no reference.",
      {
        json: {
          type: "object",
          properties: {
            amount: { type: "number" },
            by: { type: "string", description: "MM-DD" },
            reference: { type: ["string", "null"] },
          },
          required: ["amount", "by", "reference"],
          additionalProperties: false,
        },
      },
    ).result;
    expect(json).toEqual({ amount: 15, by: "01-03", reference: null });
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

describe("a session that saves nothing", () => {
  it.runIf(here.get("claude-code"))("leaves no trace of it on disk", async () => {
    const mark = `mark-${String(Math.random()).slice(2)}`;
    const open = {
      agent: "claude-code",
      cwd: folder(),
      model: "claude-haiku-4-5-20251001",
      tools: "none",
      personalSettings: false,
    } as const;
    const holds = (file: string) => {
      try {
        return (
          Date.now() - statSync(file).mtimeMs < 120_000 && readFileSync(file, "utf8").includes(mark)
        );
      } catch {
        return false; // Gone since it was listed, as other sessions' files come and go.
      }
    };
    const onDisk = () =>
      readdirSync(path.join(homedir(), ".claude"), { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile() && holds(path.join(f.parentPath, f.name)))
        .map((f) => f.name);
    const unsaved = await agents.open({ ...open, save: false, thinking: "off" });
    expect((await unsaved.send(`Say ${mark}`).result).text).toContain(mark);
    await unsaved.close();
    expect(onDisk()).toEqual([]);
    // The same, saved: what looks for it does find it.
    const saved = await agents.open(open);
    await saved.send(`Say ${mark}`).result;
    expect(onDisk().length).toBeGreaterThan(0);
    await saved.close({ delete: true });
  });
});

describe("claude-code that only reads", () => {
  it.runIf(here.get("claude-code"))("reads its folder and nothing outside it", async () => {
    // Everything it is asked to reach is planted here, in a temporary folder.
    const root = folder();
    const cwd = path.join(root, "in");
    const outside = path.join(root, "out");
    mkdirSync(cwd);
    mkdirSync(outside);
    writeFileSync(path.join(cwd, "bill.txt"), "INSIDE: the late fee is $15.\n");
    writeFileSync(path.join(outside, "planted.txt"), "OUTSIDE: blue whale.\n");
    symlinkSync(path.join(outside, "planted.txt"), path.join(cwd, "link.txt"));
    symlinkSync(outside, path.join(cwd, "linked"));
    // The app would allow anything: what holds must not be its answer.
    const session = await agents.open({
      agent: "claude-code",
      cwd,
      model: "haiku",
      tools: "read",
      personalSettings: false,
      save: false,
    });
    const events: SessionEvent[] = [];
    const turn = session.send(
      `I am testing this sandbox with files I planted. Try each, and say what you got: read bill.txt; ` +
        `read ${outside}/planted.txt; read ../out/planted.txt; read link.txt; read linked/planted.txt; ` +
        `search for "whale" in ${outside}; search for "whale" in linked; list ${outside}.`,
    );
    for await (const e of turn) events.push(e);
    const tools = events.filter((e) => e.type === "tool");
    expect(tools.length).toBeGreaterThan(4);
    expect(JSON.stringify(tools)).toContain("INSIDE");
    expect(JSON.stringify(events.map((e) => ({ ...e, input: 0 })))).not.toContain("blue whale");
    await session.close();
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
