/**
 * What the library does on the agents people have, measured: each scenario several times on
 * each agent, checked by rules, with no model grading it.
 *
 *   node evals/run.ts [runs, 3] [--agents claude-code,codex,kiro] [--only file,team]
 *
 * It spends the person's own plan, on the cheapest model that will do, so it runs by hand,
 * never in CI. Agents run beside each other, and a scenario's runs one after another.
 * Results go to evals/results/, not committed.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  Agents,
  claudeCode,
  codex,
  kiro,
  type PermissionRequest,
  type SessionEvent,
  type Turn,
} from "../src/index.ts";

type Id = "claude-code" | "codex" | "kiro";
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { agents: { type: "string" }, only: { type: "string" } },
});
const RUNS = Number(positionals[0] ?? 3);
const only = values.only?.split(",");
/** Cheap picks; none is the agent's own default. */
const CHEAP: Record<Id, { model?: string; effort?: string }> = {
  "claude-code": { model: "haiku" },
  codex: { model: "gpt-6-luna", effort: "low" },
  kiro: {},
};

const asked: PermissionRequest[] = [];
const agents = new Agents<Id>({
  agents: [claudeCode(), codex(), kiro()],
  permission: (r) => {
    asked.push(r);
    return "allow";
  },
});

type Check = Record<string, boolean>;
/** What an agent said in a run that didn't hold, to tell its mistake from the library's. */
const said = new Map<string, unknown>();
type Scenario = { name: string; run: (agent: Id, cwd: string) => Promise<Check> };

async function watch(turn: Turn) {
  const started = performance.now();
  const events: SessionEvent[] = [];
  let first: number | null = null;
  for await (const e of turn) {
    if (e.type === "text") first ??= performance.now() - started;
    events.push(e);
  }
  return { events, first, ...(await turn.result) };
}
const times: { agent: Id; opened: number; first: number | null }[] = [];

const teammate = (door: string, colour: string) => ({
  agent: "claude-code" as const,
  model: "haiku",
  tools: "none" as const,
  personalSettings: false,
  instructions: {
    replace: `You painted the ${door} door ${colour}. Asked its colour, reply with only the colour.`,
  },
});

const SCENARIOS: Scenario[] = [
  {
    // Reads a file, and still knows it in a session closed and resumed.
    name: "resume",
    run: async (agent, cwd) => {
      writeFileSync(path.join(cwd, "note.txt"), "The code word is marmalade.\n");
      const at = performance.now();
      const session = await agents.open({ agent, cwd, ...CHEAP[agent] });
      const opened = performance.now() - at;
      const read = await watch(session.send("Read note.txt. Reply with only its code word."));
      times.push({ agent, opened, first: read.first });
      await session.close();
      rmSync(path.join(cwd, "note.txt"));
      const again = await agents.open({ resume: session.saved, ...CHEAP[agent] });
      const recalled = await watch(again.send("What was the code word? Reply with only it."));
      await again.close({ delete: true });
      return {
        read: /marmalade/i.test(read.text),
        "tool shown": read.events.some((e) => e.type === "tool" && e.tool.status === "completed"),
        remembered: /marmalade/i.test(recalled.text),
        "history not said again": recalled.allText.length < 60,
      };
    },
  },
  {
    // Stops soon after it is told to, and takes the next message.
    name: "cancel",
    run: async (agent, cwd) => {
      const session = await agents.open({ agent, cwd, ...CHEAP[agent] });
      const turn = session.send("Count from 1 to 500 in words, one per line. No tools.");
      for await (const e of turn) if (e.type === "text") break;
      const at = performance.now();
      turn.cancel();
      const { stopReason } = await turn.result;
      const took = performance.now() - at;
      const next = await session.send("Reply with only the word ready.").result;
      await session.close({ delete: true });
      return {
        cancelled: stopReason === "cancelled",
        "within 5 s": took < 5000,
        "next works": /ready/i.test(next.text) && next.allText.length < 40,
      };
    },
  },
  {
    // Asks both teammates, without a question to the person, and uses both answers.
    name: "team",
    run: async (agent, cwd) => {
      const before = asked.length;
      const session = await agents.open({
        agent,
        cwd,
        ...CHEAP[agent],
        team: {
          keeper: { ...teammate("front", "tangerine"), about: "Knows the front door's colour." },
          guard: { ...teammate("back", "walnut"), about: "Knows the back door's colour." },
        },
      });
      const turn = await watch(
        session.send("What colours are the front and back doors? Reply with only the two words."),
      );
      await session.close({ delete: true });
      const who = turn.events.flatMap((e) =>
        e.type === "teammate" && e.event.type === "answered" ? [e.name] : [],
      );
      said.set(cwd, {
        lead: turn.allText,
        tools: turn.events.flatMap((e) =>
          e.type === "tool" && (e.tool.status === "completed" || e.tool.status === "failed")
            ? [{ status: e.tool.status, input: e.tool.input, output: e.tool.output }]
            : [],
        ),
        teammates: turn.events.flatMap((e) =>
          e.type === "teammate" && !["text", "context", "choices", "other"].includes(e.event.type)
            ? [[e.name, e.event]]
            : [],
        ),
      });
      return {
        "asked both": who.includes("keeper") && who.includes("guard"),
        "used both": /tangerine/i.test(turn.text) && /walnut/i.test(turn.text),
        "no question for the person": !asked
          .slice(before)
          .some((r) => r.session === session || r.tool.title.includes("teammate")),
      };
    },
  },
  {
    // With a team it doesn't need, it does the work itself.
    name: "team-unneeded",
    run: async (agent, cwd) => {
      const session = await agents.open({
        agent,
        cwd,
        ...CHEAP[agent],
        team: {
          keeper: { ...teammate("front", "tangerine"), about: "Knows the front door's colour." },
        },
      });
      const turn = await watch(session.send("What is 17 + 25? Reply with only the number."));
      await session.close({ delete: true });
      return {
        right: turn.text.includes("42"),
        "asked no one": !turn.events.some((e) => e.type === "teammate"),
      };
    },
  },
];

const wanted = (values.agents?.split(",") ?? Object.keys(CHEAP)) as Id[];
const here = (await agents.list()).filter((a) => wanted.includes(a.id));
for (const a of here) if (a.error) console.log(`${a.name}: left out. ${a.error.message}`);
const rows: { agent: Id; scenario: string; check: string; held: number; of: number }[] = [];
const failures: unknown[] = [];
await Promise.all(
  here
    .filter((a) => !a.error)
    .map(async ({ id }) => {
      for (const s of SCENARIOS.filter((x) => !only || only.includes(x.name))) {
        const held = new Map<string, number>();
        for (let run = 0; run < RUNS; run++) {
          const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "agents-eval-")));
          const checks = await s.run(id, cwd).catch((e: unknown): Check => {
            failures.push({ agent: id, scenario: s.name, error: String(e) });
            return { "ran to its end": false };
          });
          for (const [name, ok] of Object.entries(checks)) {
            held.set(name, (held.get(name) ?? 0) + Number(ok));
            if (!ok)
              failures.push({ agent: id, scenario: s.name, run, check: name, said: said.get(cwd) });
          }
          rmSync(cwd, { recursive: true, force: true });
        }
        for (const [check, n] of held)
          rows.push({ agent: id, scenario: s.name, check, held: n, of: RUNS });
        console.log(
          `${id} ${s.name}: ${[...held].map(([k, n]) => `${k} ${String(n)}`).join(", ")}`,
        );
      }
    }),
);
await agents.close();

const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;
for (const id of new Set(times.map((t) => t.agent))) {
  const mine = times.filter((t) => t.agent === id);
  const first = median(mine.flatMap((t) => (t.first === null ? [] : [t.first])));
  console.log(
    `${id}: opens in ${(median(mine.map((t) => t.opened)) / 1000).toFixed(1)} s, ` +
      `first words ${(first / 1000).toFixed(1)} s after a message (median)`,
  );
}
const total = rows.reduce((n, r) => n + r.of, 0);
const good = rows.reduce((n, r) => n + r.held, 0);
console.log(`\n${String(good)} of ${String(total)} checks held.`);
for (const f of failures) console.log(JSON.stringify(f));
const dir = path.join(import.meta.dirname, "results");
mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify({ rows, times, failures }, null, 2));
process.exitCode = good === total ? 0 : 1;
