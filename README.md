# @heyanurai/agents

[![npm](https://img.shields.io/npm/v/@heyanurai/agents)](https://www.npmjs.com/package/@heyanurai/agents)
[![CI](https://github.com/HeyAnurAI/agents/actions/workflows/ci.yml/badge.svg)](https://github.com/HeyAnurAI/agents/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/@heyanurai/agents)](LICENSE)

Run the coding agents people already have, Claude Code, Codex, Kiro and others, from your
TypeScript app through one interface, and let them work together.

Each agent is the person's own install, with their own sign-in and plan. The library finds it,
starts it, and speaks the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) to it.
Your app brings the screen and the rules.

```ts
import { Agents, claudeCode, codex } from "@heyanurai/agents";

const agents = new Agents({
  agents: [claudeCode(), codex()],
  permission: async (request) => ((await askThePerson(request)) ? "allow" : "reject"),
});

const session = await agents.open({ agent: "claude-code", cwd: "/path/to/project" });

const turn = session.send("Why does the login test fail?");
for await (const event of turn) {
  if (event.type === "text") process.stdout.write(event.text);
}
const { text, stopReason, usage } = await turn.result;

await agents.close();
```

```sh
npm install @heyanurai/agents
```

Claude Code and Codex each need one more package: see [Agents](#agents).

## Agents

| Agent               | In code         | Tried with this library |
| ------------------- | --------------- | ----------------------- |
| Claude Code         | `claudeCode()`  | Yes, on macOS           |
| Codex               | `codex()`       | Yes, on macOS           |
| Kiro                | `kiro()`        | Yes, on macOS           |
| Grok Build          | `grok()`        | Not yet                 |
| GitHub Copilot CLI  | `copilot()`     | Not yet                 |
| OpenCode            | `opencode()`    | Not yet                 |
| Google Antigravity  | `antigravity()` | Not yet                 |
| Any that speaks ACP | `acpAgent()`    |                         |

Claude Code and Codex speak ACP through an adapter, which comes with this package, in the version
it was tested with. Claude Code's brings a copy of Claude Code (over 300 MB) that this library
doesn't use: it runs the person's own. To install without that copy, use `npm install
--omit=optional`, and leave it out of a packaged app.

`await agents.list()` says which agents can run here, their versions, and why the others can't.

## A turn

`session.send(message)` returns a turn at once. Read its events, await `turn.result`, or both.

- Events are kept, so a late reader misses nothing. Leaving the loop early doesn't cancel the turn.
- `turn.cancel()`, or aborting the `signal` given to `send`, ends it normally with
  `stopReason: "cancelled"`.
- A failure is the same `AgentError` in the loop and in `result`. Reading only one is safe.
- One turn runs at a time in a session: a second `send` fails with `busy`. After a cancel, it waits
  for the old turn to end.
- `result.text` is the agent's last message, its answer. `result.allText` is everything it said.

| Event              | What                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------ |
| `text`             | A piece of the reply                                                                 |
| `thought`          | A piece of the agent's reasoning, where it shows it                                  |
| `tool`             | A tool call, with all that is known of it so far: title, kind, status, input, output |
| `plan`             | The agent's task list                                                                |
| `context`          | How full its context is: `used` of `size` tokens                                     |
| `compaction`       | It summarised its context                                                            |
| `choices`          | Its models, modes or efforts changed                                                 |
| `commands`         | The [commands and skills](#commands-and-skills) it offers were listed, or changed    |
| `teammate`         | What a [teammate](#agents-working-together) is doing                                 |
| `opened`, `closed` | The session opened or closed in its agent                                            |
| `notice`           | Something your app may want to show                                                  |
| `other`            | Anything else the agent sent                                                         |

Each has the agent's own message as `raw`, where there was one. `session.on(listener)` hears every
event, also between turns.

### An answer as JSON

Give `send` a [JSON Schema](https://json-schema.org), and `result.json` is the answer, checked
against it. It works with every agent.

```ts
const { json } = await session.send("What fee did they agree to refund?", {
  json: {
    type: "object",
    properties: { amount: { type: "number" }, reference: { type: ["string", "null"] } },
    required: ["amount", "reference"],
  },
}).result;
```

An answer that doesn't match goes back to the agent once, with what is wrong. If the next one
doesn't match either, the turn fails with `invalid-answer`.

## Permission

An agent asks before some of what it does. Your `permission` function answers; without one, the
answer is always no.

```ts
permission: async ({ tool, options, teammate, signal }) => {
  // "allow" (this once), "reject", "cancel", or one of the agent's own: { option: options[0].id }
};
```

`signal` aborts when the question no longer matters, so a dialog can close itself.

**A permission is only what the agent chooses to ask.** Its own settings and mode decide that, and
this library can't stop an agent that doesn't ask. It is not a sandbox.

## Sessions

```ts
await agents.open({
  agent: "codex",
  cwd, // an absolute path; this process's folder when left out
  model: "gpt-6-luna",
  effort: "low",
  mode: "read-only",
  instructions: "Answer in French.", // added to the agent's own
  directories: ["/another/folder"],
  mcpServers: [{ name: "db", command: "my-db-mcp" }],
});
```

- **Models and modes:** `await agents.choices("codex", { cwd })` lists what an agent offers, for a
  menu. `session.choices` is a session's own, and `session.set({ model, effort, mode })` changes them.
- **Resume:** store `session.saved`, a small JSON object, and `agents.open({ resume: saved })`
  continues it, after a restart too. Old messages aren't sent again: keep what you want to show.
- **Many at once:** an agent runs as one process with many sessions. Past eight, idle ones close to
  save memory, and open again by themselves with their next message (`limits`, `agents.setLimits`).
- **What an agent can't do** fails with `unsupported` when the session opens. It is never left out
  quietly.

### Commands and skills

An agent's own slash commands, and the skills the person, the project or a plugin added to it:

```ts
const commands = await agents.commands("codex", { cwd }); // for a menu, before any session
// [{ name: "pdf", invoke: "$pdf", description: "…", hint: null, kind: "skill", from: null, … }]

const turn = session.run("pdf", { input: "report.pdf", context: "The report is for Ana." });
```

- `run` writes the command as its agent does (`/review` in Claude Code, `$pdf` in Codex), so one menu
  works for every agent. `context` goes before it, in a part of its own: sent any other way, an agent
  may take it as the command's input, or not see a command at all.
- `session.commands` is a session's own list. It comes a moment after the session opens, with a
  `commands` event.
- `kind` and `from` say what each is and where it came from, where the agent does; null where not.
- A command the agent doesn't offer fails with `unsupported`, and nothing is sent.

### An agent that only talks

For a voice or phone agent: no tools, nothing of the person's own setup, nothing kept, and quick to
answer.

```ts
const session = await agents.open({
  agent: "claude-code",
  tools: "none",
  personalSettings: false,
  save: false,
  model: "claude-haiku-4-5-20251001",
  thinking: "off",
  instructions: { replace: "You are on a phone call. Answer in one sentence." },
});
```

| Option                    | What it promises                                                             | Built-in agents that can  |
| ------------------------- | ---------------------------------------------------------------------------- | ------------------------- |
| `tools: "none"`           | No tools but those in `mcpServers`                                           | Claude Code               |
| `personalSettings: false` | None of the person's settings, instruction files, plugins or MCP servers     | Claude Code               |
| `save: false`             | The agent writes nothing of the conversation to disk, so it can't be resumed | Claude Code, Codex        |
| `thinking: "off"`         | It answers without thinking first                                            | Claude Code, on Haiku 4.5 |

An agent that can't promise one fails to open, with `unsupported`.

- **Without `save: false`, the agent keeps the whole conversation on disk**, as Claude Code does in
  `~/.claude/projects`. Either way, what is said goes to the agent's maker, as with any use of it.
- **Haiku 4.5 without thinking starts to answer sooner than Haiku 5.5**, which can't be stopped from
  thinking: about 0.5 s against 0.7 to 1.1 s, over 30 messages each on one Mac.
- **Claude Code tells the model the person's email address, folder and system, whatever you set.**
  Instruct an agent that talks to strangers never to say them, and check what it says.

With [`@heyanurai/voice`](https://github.com/HeyAnurAI/voice), it is a voice agent:

```ts
import { serve } from "@heyanurai/voice/node";

await serve({
  agent: async function* (line, { signal }) {
    for await (const event of session.send(line, { signal })) {
      if (event.type === "text") yield event.text;
    }
  },
});
```

### An agent that only reads

To have files read without letting the agent do anything else, or look anywhere else:

```ts
const reader = await agents.open({ agent: "claude-code", cwd: "/folder/to/read", tools: "read" });
```

It can read and search files in `cwd` and `directories`. It can't write, run commands or use the web,
and anything more it asks for is refused without asking your `permission` function. The servers in
`mcpServers` still work, and still ask. Of the built-in agents, only Claude Code can promise this: its
own restricted mode keeps it to the folder. That is not a sandbox of the operating system's, so for
files you must not leak, give it a folder of copies.

## Agents working together

**Your code decides.** Sessions are ordinary objects, so a review loop is ordinary code.

```ts
const draft = await writer.send("Write the migration.").result;
const review = await reviewer.send(`Review this change:\n${draft.text}`).result;
```

**The agent decides.** Give a session a team, and it can ask for help when it wants it.

```ts
const lead = await agents.open({
  agent: "claude-code",
  cwd,
  team: {
    reviewer: { agent: "codex", about: "Reviews a change and finds bugs." },
    tester: { agent: "kiro", about: "Writes and runs tests." },
  },
});
```

- A teammate takes the same options as a session, plus `about`: how the lead decides whom to ask.
- Different teammates can work at once. Each remembers what it was asked before.
- What they do arrives as `teammate` events, and their permission requests come to your function
  with the teammate's name. Asking a teammate needs no permission.
- When the lead's turn ends or is cancelled, so is what its teammates are still doing.
- `about` is a description, not a rule: "doesn't edit" there stops nothing. Everyone works in the
  lead's folder unless given a `cwd` of their own.
- An agent has to reach MCP servers by URL to have a team. A teammate can't have a team itself.

The tools come from a server inside your app that listens on 127.0.0.1 only. Each session has a key
of its own, and requests from web pages are refused.

## Signing in

`await agents.auth("codex")` says whether the person is signed in and the ways to do it.
`agents.signIn("codex", method, { onUrl, signal })` runs one, which opens their browser.

## Errors

Everything thrown is an `AgentError`, with a `message` for a person and a `code` for your app:
`not-installed`, `too-old`, `adapter-missing`, `sign-in-required`, `usage-limit` (with `resetsAt`),
`invalid-answer`,
`resume-failed`, `unsupported`, `busy`, `stopped`, `closed`, `failed`.

## Your own agent

```ts
import { acpAgent } from "@heyanurai/agents";

const mine = acpAgent({ id: "my-agent", name: "My Agent", command: "my-agent", args: ["acp"] });
```

An agent is a plain object, the built-in ones too, so you change one by spreading it:

```ts
const guarded = {
  ...claudeCode(),
  // Goes with each session. `context` is whatever you gave `open`.
  session: ({ context }) => ({ meta: guardFor(context) }),
  // Runs once the session has its ID, before anything is sent. Throwing closes it.
  opened: async (id, { context }) => checkGuard(id, context),
} satisfies AgentDefinition;
```

The parts are described in [`src/types.ts`](https://github.com/HeyAnurAI/agents/blob/main/src/types.ts), under `AgentDefinition`.

## In a packaged app

- **Electron:** use it in the main process or a utility process. The adapters run with Electron as
  Node.
- **Bundled into one file:** the adapters are programs of their own, so copy them in when you build.
  `adapterFile("codex")` is one file as it is; `adapterFile("claude-code")` imports packages beside
  it, so bundle it. Then say where they are: `claudeCode({ adapter: "/path/to/claude-code.js" })`.
  `adapters` has the version of each.
- **PATH:** an app opened from the Dock doesn't have a terminal's PATH, so the library reads it once
  from the person's login shell.
- **Bun:** the adapters run with Bun when your app does.

## Testing your app

`scriptedAgent` is an agent that does as your test says. Everything else is real.

```ts
import { scriptedAgent } from "@heyanurai/agents/testing";

const agent = scriptedAgent({
  id: "claude-code",
  reply: async function* ({ prompt, ask }) {
    yield (await ask("Run the tests")) ? "They pass." : "I wasn't allowed to.";
  },
});
const agents = new Agents({ agents: [agent] });
```

## Requirements

In TypeScript, `@types/node` too. Node 22.13 or newer, or Electron or Bun of the same age. It doesn't run in a browser. The tests run on
macOS, Linux and Windows; real agents have been tried on macOS only.

## License

[Apache-2.0](LICENSE)
