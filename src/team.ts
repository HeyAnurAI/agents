/** A session's team: the agents it can ask for help, and the tools it asks them with. @internal */
import { randomBytes } from "node:crypto";
import { AgentError, agentError } from "./errors.ts";
import type { LoopbackMcp, ToolSet } from "./mcp.ts";
import type { Session } from "./session.ts";
import type { Turn } from "./turn.ts";
import type { McpServer, SavedSession, Teammate, TeammateEvent } from "./types.ts";

/**
 * How long a call waits for a teammate before it says "still working". Agents give up on a
 * slow tool, some after a minute: each call ends well inside that, and the lead asks again.
 */
const WAIT_MS = 45_000;

type Job = {
  /** Settles with what to tell the lead. Never rejects. */
  done: Promise<{ text: string; error?: boolean }>;
  finished: boolean;
  cancel: () => void;
};

type StartTeammate = (name: string, member: Teammate, resume: string | null) => Promise<Session>;

export class Team {
  readonly server: McpServer & { url: string };
  /** What the lead is told about it. */
  readonly about: string;
  private readonly lead: Session;
  private readonly members: Readonly<Record<string, Teammate>>;
  private readonly earlier: NonNullable<SavedSession["team"]>;
  private readonly start: StartTeammate;
  readonly #sessions = new Map<string, Session>();
  readonly #opening = new Map<string, Promise<Session>>();
  readonly #jobs = new Map<string, Job>();
  readonly #remove: () => void;
  #found = false;
  #warned = false;
  #closed = false;

  constructor(
    lead: Session,
    members: Readonly<Record<string, Teammate>>,
    earlier: NonNullable<SavedSession["team"]>,
    start: StartTeammate,
    mcp: LoopbackMcp,
  ) {
    this.lead = lead;
    this.members = members;
    this.earlier = earlier;
    this.start = start;
    const names = Object.keys(members);
    if (names.length === 0) throw new AgentError("unsupported", "A team needs a teammate.");
    for (const name of names)
      if (!/^[\w-]{1,40}$/.test(name))
        throw new AgentError(
          "unsupported",
          `"${name}" can't name a teammate: use letters, digits, - and _.`,
        );
    this.about = [
      "You lead a team of other agents. Ask one for help with the ask_teammate tool:",
      ...names.map((n) => `- ${n}: ${members[n]?.about ?? ""}`),
      "A teammate sees only the task you write, not this conversation, so give it what it needs. " +
        "It remembers what you asked it before. Work still going when your turn ends is cancelled.",
    ].join("\n");
    const { url, headers, remove } = mcp.add(this.#tools(names));
    this.#remove = remove;
    // A name no other server or command could have: calls to it are allowed without asking.
    this.server = { name: `team_${randomBytes(6).toString("hex")}`, url, headers };
  }

  #tools(names: string[]): ToolSet {
    const name = { type: "string", enum: names, description: "The teammate." };
    // Said so that an agent needn't ask the person: what a teammate does asks for itself.
    const annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
    const _meta = { "anthropic/alwaysLoad": true };
    return {
      instructions: this.about,
      listed: () => {
        this.#found = true;
      },
      call: (tool, args) => {
        const who = String(args.name);
        if (!Object.hasOwn(this.members, who))
          return Promise.resolve({
            text: `There is no teammate "${who}". Your team: ${names.join(", ")}.`,
            error: true,
          });
        if (tool === "ask_teammate") return this.#ask(who, args);
        if (tool === "wait_for_teammate") return this.#wait(who);
        return Promise.resolve({ text: `There is no tool "${tool}".`, error: true });
      },
      tools: [
        {
          name: "ask_teammate",
          description:
            "Give a teammate a task and get its answer. If it takes long, this says it is still " +
            "working: call wait_for_teammate for the answer.\n\n" +
            names.map((n) => `${n}: ${this.members[n]?.about ?? ""}`).join("\n"),
          inputSchema: {
            type: "object",
            properties: {
              name,
              task: { type: "string", description: "The task, with all it needs to know." },
              wait: {
                type: "boolean",
                description:
                  "False to come back at once and carry on while it works, as when asking several.",
              },
            },
            required: ["name", "task"],
          },
          annotations,
          ...{ _meta },
        },
        {
          name: "wait_for_teammate",
          description: "Get the answer of a teammate that was still working.",
          inputSchema: { type: "object", properties: { name }, required: ["name"] },
          annotations,
          ...{ _meta },
        },
      ],
    };
  }

  /** Every teammate with a session, to continue with the lead's. */
  saved(): SavedSession["team"] | undefined {
    const all = { ...this.earlier };
    for (const [name, s] of this.#sessions)
      if (s.keeps) all[name] = { agent: s.agent, id: s.id, cwd: s.cwd };
    return Object.keys(all).length > 0 ? all : undefined;
  }

  #tell(name: string, event: TeammateEvent): void {
    this.lead.emit({ type: "teammate", name, event });
  }

  #ask(name: string, args: Record<string, unknown>): Promise<{ text: string; error?: boolean }> {
    const task = typeof args.task === "string" ? args.task.trim() : "";
    if (!task) return Promise.resolve({ text: "Say what the task is.", error: true });
    if (this.#closed || !this.lead.working)
      return Promise.resolve({ text: "Your turn is over.", error: true });
    if (this.#jobs.get(name)?.finished === false)
      return Promise.resolve({
        text: `${name} is still working on your last task. Call wait_for_teammate first.`,
        error: true,
      });
    this.#tell(name, { type: "asked", task });
    const job = this.#work(name, task);
    this.#jobs.set(name, job);
    if (args.wait === false)
      return Promise.resolve({
        text: `${name} has started. Call wait_for_teammate for the answer.`,
      });
    return this.#answer(name, job);
  }

  #wait(name: string): Promise<{ text: string; error?: boolean }> {
    const job = this.#jobs.get(name);
    return job
      ? this.#answer(name, job)
      : Promise.resolve({ text: `You haven't asked ${name} anything this turn.`, error: true });
  }

  async #answer(name: string, job: Job): Promise<{ text: string; error?: boolean }> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<{ text: string }>((resolve) => {
      timer = setTimeout(() => {
        resolve({ text: `${name} is still working. Call wait_for_teammate to go on waiting.` });
      }, WAIT_MS);
    });
    try {
      return await Promise.race([job.done, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  #work(name: string, task: string): Job {
    let turn: Turn | null = null;
    const cancel = Promise.withResolvers<null>();
    const stopped = (): { text: string; error: true } => {
      this.#tell(name, { type: "cancelled" });
      return { text: `${name}'s work was cancelled.`, error: true };
    };
    const run = async (): Promise<{ text: string; error?: boolean }> => {
      try {
        const opening = this.#session(name);
        opening.catch(() => undefined);
        // Cancelled while its session was opening: not waited for.
        const session = await Promise.race([opening, cancel.promise]);
        if (!session) return stopped();
        turn = session.send(task);
        const result = await turn.result;
        if (result.stopReason === "cancelled") return stopped();
        const text = result.text.trim() || `${name} finished without saying anything.`;
        this.#tell(name, { type: "answered", text });
        return { text };
      } catch (e) {
        const error = agentError(e);
        this.#tell(name, { type: "failed", error });
        return { text: `${name} couldn't do it: ${error.message}`, error: true };
      }
    };
    const job: Job = {
      finished: false,
      done: run().finally(() => {
        job.finished = true;
      }),
      cancel: () => {
        cancel.resolve(null);
        turn?.cancel();
      },
    };
    return job;
  }

  #session(name: string): Promise<Session> {
    const open = this.#sessions.get(name);
    if (open) return Promise.resolve(open);
    let opening = this.#opening.get(name);
    if (!opening) {
      opening = this.#start(name).finally(() => this.#opening.delete(name));
      this.#opening.set(name, opening);
    }
    return opening;
  }

  async #start(name: string): Promise<Session> {
    const member = this.members[name];
    if (!member) throw new AgentError("failed", `There is no teammate "${name}".`);
    const before = this.earlier[name];
    const resume = before?.agent === member.agent ? before.id : null;
    const session = await this.start(name, member, resume).catch((e: unknown) => {
      if (resume === null || agentError(e).code !== "resume-failed") throw e;
      this.lead.emit({
        type: "notice",
        message: `${name}'s earlier session couldn't be continued, so it starts afresh.`,
      });
      return this.start(name, member, null);
    });
    if (this.#closed) {
      await session.close();
      throw new AgentError("closed", "The team is closed.");
    }
    this.#sessions.set(name, session);
    session.on((event) => {
      this.#tell(name, event);
    });
    return session;
  }

  /** The lead's turn is over: no one is left to hear what its teammates still do. */
  leadEnded(sent: boolean): void {
    for (const job of this.#jobs.values()) if (!job.finished) job.cancel();
    this.#jobs.clear();
    if (sent && !this.#found && !this.#warned) {
      this.#warned = true;
      this.lead.emit({
        type: "notice",
        message: "The agent never asked for its team's tools, so it couldn't reach its team.",
      });
    }
  }

  async close(remove: boolean): Promise<void> {
    this.#closed = true;
    this.#remove();
    for (const job of this.#jobs.values()) job.cancel();
    await Promise.all([...this.#sessions.values()].map((s) => s.close({ delete: remove })));
  }
}
