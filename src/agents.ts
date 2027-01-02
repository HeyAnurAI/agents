import { Connection } from "./connection.ts";
import { AgentError, agentError } from "./errors.ts";
import { LoopbackMcp } from "./mcp.ts";
import { end, start } from "./process.ts";
import { absolute, Session } from "./session.ts";
import { Team } from "./team.ts";
import type {
  AgentDefinition,
  AgentInfo,
  AgentsEvent,
  Auth,
  Choice,
  Command,
  Limits,
  OpenOptions,
  PermissionHandler,
  Picks,
  Raw,
  SessionOptions,
} from "./types.ts";

export type AgentsOptions<Id extends string> = {
  /** The agents the app can run. */
  agents: readonly AgentDefinition<Id>[];
  /** Asked before an agent does what it wants a yes for. Left out, the answer is always no. */
  permission?: PermissionHandler;
  limits?: Partial<Limits>;
  /** What the agents are told is running them. */
  client?: string;
};

const LIMITS: Limits = { sessions: 8, idleMs: 15 * 60_000, quietMs: 2 * 60_000 };

/** The agents an app runs: each one's process, started when first needed, and their sessions. */
export class Agents<Id extends string = string> {
  readonly #definitions = new Map<string, AgentDefinition<Id>>();
  readonly #connections = new Map<string, Promise<Connection>>();
  /** Ends an agent that is still starting. */
  readonly #starting = new Map<string, AbortController>();
  readonly #sessions = new Set<Session>();
  readonly #listeners = new Set<(event: AgentsEvent<Id>) => void>();
  readonly #signingIn = new Set<() => void>();
  readonly #permission: PermissionHandler | undefined;
  readonly #client: string;
  readonly #mcp = new LoopbackMcp();
  readonly #timer: NodeJS.Timeout;
  #limits: Limits;
  #open = 0;
  #closed = false;

  constructor(options: AgentsOptions<Id>) {
    for (const a of options.agents) {
      if (this.#definitions.has(a.id))
        throw new AgentError("failed", `Two agents have the ID "${a.id}".`);
      this.#definitions.set(a.id, a);
    }
    this.#permission = options.permission;
    this.#client = options.client ?? "heyanurai-agents";
    this.#limits = { ...LIMITS, ...options.limits };
    this.#timer = setInterval(() => {
      this.#trim();
    }, 30_000);
    this.#timer.unref();
  }

  /** Each agent, whether it can run on this computer, and why not. Starts none of them. */
  list(): Promise<AgentInfo<Id>[]> {
    return Promise.all(
      [...this.#definitions.values()].map(async (a) => {
        try {
          const found = await a.find?.();
          return { id: a.id, name: a.name, version: found?.version ?? null, error: null };
        } catch (e) {
          return { id: a.id, name: a.name, version: null, error: agentError(e) };
        }
      }),
    );
  }

  /** Open a session, starting its agent if this is its first. */
  async open(options: OpenOptions<Id>): Promise<Session> {
    const saved = typeof options.resume === "object" ? options.resume : null;
    const agent = options.agent ?? saved?.agent ?? "";
    const given = typeof options.resume === "string" ? options.resume : null;
    const id = saved ? (saved.unused ? null : saved.id) : given;
    if (id !== null && options.save === false)
      throw new AgentError("unsupported", "A session to resume is saved already: open a new one.");
    if (saved && saved.agent !== agent)
      throw new AgentError("resume-failed", `That session is ${saved.agent}'s, not ${agent}'s.`);
    const cwd = absolute(options.cwd ?? saved?.cwd ?? process.cwd());
    const session = this.#session(agent, { ...options, cwd }, id, null);
    if (options.team) {
      for (const member of Object.values(options.team)) this.#definition(member.agent);
      await this.#mcp.start();
      if (this.#closed) throw this.#closedError();
      const permission = options.permission ?? this.#permission;
      session.team = new Team(
        session,
        options.team,
        saved?.team ?? {},
        async (name, member, resume) => {
          const teammate = this.#session(
            member.agent,
            {
              ...member,
              cwd: absolute(member.cwd ?? cwd),
              // What a lead that saves nothing asks of a teammate is part of it.
              ...(options.save === false ? { save: false } : {}),
            },
            resume,
            name,
            permission,
          );
          await this.#start(teammate);
          return teammate;
        },
        this.#mcp,
      );
    }
    await this.#start(session, options.signal);
    return session;
  }

  /**
   * The models, efforts and modes an agent offers, before any session: for a menu. `set`
   * tries some first, since a model can bring its own efforts; one it doesn't offer is left
   * out. Starts the agent; sends it nothing.
   */
  async choices(
    agent: Id,
    options: { cwd?: string; set?: Picks } = {},
  ): Promise<readonly Choice[]> {
    const session = this.#session(
      agent,
      { cwd: absolute(options.cwd ?? process.cwd()) },
      null,
      null,
    );
    try {
      await this.#start(session);
      await session.allChoices();
      if (options.set) await session.tryPicks(options.set);
      return session.choices;
    } finally {
      // The answer needn't wait for the agent to put it away.
      void session.close({ delete: true });
    }
  }

  /**
   * The commands and skills an agent offers in a folder, before any session: for a menu.
   * Starts the agent; sends it nothing. Empty for an agent that lists none.
   */
  async commands(agent: Id, options: { cwd?: string } = {}): Promise<readonly Command[]> {
    const session = this.#session(
      agent,
      { cwd: absolute(options.cwd ?? process.cwd()) },
      null,
      null,
    );
    try {
      await this.#start(session);
      return await session.allCommands();
    } finally {
      void session.close({ delete: true });
    }
  }

  /** Start an agent ahead of its first session, which then opens sooner. */
  async start(agent: Id): Promise<{ version: string | null }> {
    const { version } = await this.#connection(agent);
    return { version };
  }

  /** Whether the person is signed in to an agent, and the ways to sign in it offers. */
  async auth(agent: Id): Promise<Auth> {
    const c = await this.#connection(agent);
    return authOf(c, await c.ask("auth/status").catch(() => null));
  }

  /**
   * Run one of an agent's own sign-ins, which opens the browser. `onUrl` has the page, in
   * case it doesn't. The agent starts again after it, so its sessions use the new sign-in.
   */
  async signIn(
    agent: Id,
    method: string,
    options: { onUrl?: (url: string) => void; signal?: AbortSignal } = {},
  ): Promise<Auth> {
    const c = await this.#connection(agent);
    if (this.#closed) throw this.#closedError();
    const how = c.signIns.find((m) => m.id === method);
    if (!how) throw new AgentError("unsupported", `${agent} has no sign-in "${method}".`);
    if (options.signal?.aborted) throw signInStopped();
    if (how.args === null)
      await unlessAborted(c.ask("authenticate", { methodId: method }), options.signal).catch(
        (e: unknown) => {
          throw options.signal?.aborted ? signInStopped() : agentError(e);
        },
      );
    else {
      await this.#runSignIn(c, how.args, options);
      await this.stop(agent, { reason: "It starts again with the new sign-in." });
    }
    return this.auth(agent);
  }

  /**
   * End an agent's process and every turn in it, with a reason to show. Its sessions open
   * again, in a new one, with their next message.
   */
  async stop(agent: Id, options: { reason?: string } = {}): Promise<void> {
    const { name } = this.#definition(agent);
    const why = new AgentError("stopped", options.reason ?? `${name} was stopped.`);
    const connection = this.#connections.get(agent);
    this.#starting.get(agent)?.abort(why);
    await (await connection?.catch(() => null))?.stop(why);
  }

  setLimits(limits: Partial<Limits>): void {
    this.#limits = { ...this.#limits, ...limits };
    this.#trim();
  }

  /** Hear agents start, stop and sign in. Returns a function that stops it. */
  on(listener: (event: AgentsEvent<Id>) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** End everything: every session, turn, sign-in and process. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    for (const stop of this.#signingIn) stop();
    const why = new AgentError("closed", "The agents were closed.");
    for (const starting of this.#starting.values()) starting.abort(why);
    await Promise.all(
      [...this.#connections.values()].map(async (c) => (await c.catch(() => null))?.stop(why)),
    );
    await Promise.all([...this.#sessions].map((s) => s.close()));
    this.#mcp.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  // ── Inside ──────────────────────────────────────────────────────────────────

  #closedError(): AgentError {
    return new AgentError("closed", "These agents were closed.");
  }

  #definition(agent: string): AgentDefinition<Id> {
    const d = this.#definitions.get(agent);
    if (d) return d;
    const known = [...this.#definitions.keys()].join(", ");
    throw new AgentError("unsupported", `There is no agent "${agent}" here. There is: ${known}.`);
  }

  #session(
    agent: string,
    options: SessionOptions & { cwd: string },
    id: string | null,
    teammate: string | null,
    permission: PermissionHandler | undefined = this.#permission,
  ): Session {
    if (this.#closed) throw this.#closedError();
    return new Session(
      {
        connection: (a) => this.#connection(a),
        changed: () => {
          this.#trim();
        },
        forget: (s) => {
          this.#sessions.delete(s);
          this.#count();
        },
      },
      this.#definition(agent),
      options,
      { id, permission: options.permission ?? permission, teammate },
    );
  }

  async #start(session: Session, signal?: AbortSignal): Promise<void> {
    this.#sessions.add(session);
    try {
      await unlessAborted(session.open(), signal);
    } catch (e) {
      // One its agent is still opening closes itself once it has.
      await session.close();
      throw agentError(e);
    }
  }

  #connection(agent: string): Promise<Connection> {
    if (this.#closed) return Promise.reject(this.#closedError());
    const now = this.#connections.get(agent);
    if (now) return now;
    const definition = this.#definition(agent);
    const { id } = definition;
    let mine: Connection | null = null;
    const stop = new AbortController();
    this.#starting.set(agent, stop);
    let said = false;
    const gone = (reason: string): void => {
      if (this.#starting.get(agent) === stop) this.#starting.delete(agent);
      if (said) return;
      said = true;
      if (this.#connections.get(agent) === starting) this.#connections.delete(agent);
      this.#emit({ type: "status", agent: id, running: false, version: null, reason });
    };
    const starting: Promise<Connection> = Connection.start(
      definition,
      this.#client,
      {
        notification: (method, params) => {
          if (method === "auth/status_update" && mine)
            this.#emit({ type: "auth", agent: id, auth: authOf(mine, params) });
          else this.#emit({ type: "extension", agent: id, method, params });
        },
        ended: (e) => {
          gone(e.message);
          if (mine) for (const s of this.#sessions) s.agentEnded(mine);
          this.#count();
        },
      },
      stop.signal,
    ).then(
      (c) => {
        mine = c;
        this.#starting.delete(agent);
        if (!c.ended)
          this.#emit({
            type: "status",
            agent: id,
            running: true,
            version: c.version,
            reason: null,
          });
        return c;
      },
      (e: unknown) => {
        const error = agentError(e);
        gone(error.message);
        throw error;
      },
    );
    this.#connections.set(agent, starting);
    return starting;
  }

  #emit(event: AgentsEvent<Id>): void {
    for (const listener of this.#listeners)
      try {
        listener(event);
      } catch (e) {
        queueMicrotask(() => {
          throw e;
        });
      }
  }

  #count(): void {
    const open = [...this.#sessions].filter((s) => s.live && s.used).length;
    if (open === this.#open) return;
    this.#open = open;
    this.#emit({ type: "sessions", open });
  }

  /** Close sessions left idle, and past the limit those idle longest. */
  #trim(now = Date.now()): void {
    this.#count();
    const { sessions, idleMs, quietMs } = this.#limits;
    const live = [...this.#sessions].filter((s) => s.live && s.used);
    const idle = live
      .filter((s) => !s.running && s.resumable && now - s.lastUsed >= quietMs)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    const stale = idle.filter((s) => now - s.lastUsed >= idleMs).length;
    for (const s of idle.slice(0, Math.max(stale, live.length - sessions, 0)))
      void s.rest().then(() => {
        this.#count();
      });
  }

  async #runSignIn(
    c: Connection,
    args: readonly string[],
    options: { onUrl?: (url: string) => void; signal?: AbortSignal },
  ): Promise<void> {
    const { launch } = c;
    if (!("command" in launch))
      throw new AgentError("unsupported", "This agent has no command to sign in with.");
    const child = start(launch.command, [...(launch.args ?? []), ...args], launch.env);
    const stop = (): void => void end(child);
    this.#signingIn.add(stop);
    options.signal?.addEventListener("abort", stop, { once: true });
    let out = "";
    let told = false;
    const read = (d: Buffer): void => {
      out = (out + d.toString()).slice(-8000);
      // A whole address only: what follows it says it has ended.
      const url = /(https:\/\/\S+)\s/.exec(out)?.[1];
      if (!url || told) return;
      told = true;
      options.onUrl?.(url);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("exit", resolve);
      });
      if (code === 0) return;
      if (code === null || options.signal?.aborted) throw signInStopped();
      const last = out.trim().split("\n").at(-1);
      throw new AgentError("sign-in-required", last || "The sign-in didn't finish.");
    } finally {
      this.#signingIn.delete(stop);
      options.signal?.removeEventListener("abort", stop);
    }
  }
}

function authOf(c: Connection, raw: unknown): Auth {
  const r = (raw ?? {}) as { state?: unknown; accounts?: Raw[] };
  const account = r.accounts?.[0];
  const said = account?.email ?? account?.label;
  return {
    state: r.state === "authenticated" || r.state === "unauthenticated" ? r.state : "unknown",
    account: typeof said === "string" ? said : null,
    methods: c.signIns.map(({ id, name, description, args }) => ({
      id,
      name,
      description,
      by: args ? "command" : "agent",
    })),
  };
}

const signInStopped = (): AgentError =>
  new AgentError("sign-in-required", "The sign-in was stopped.");

/** `work`, unless the app gives up on it first: what it comes to then is no one's. */
async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  let stop = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => {
      reject(new AgentError("closed", "It was called off.", { cause: signal.reason }));
    };
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
  });
  work.catch(() => undefined);
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
