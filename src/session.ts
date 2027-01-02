import path from "node:path";
import type {
  ContentBlock,
  McpServer as AcpMcpServer,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { choiceFor, choicesOf, keepModels, modelsPending, ordered, picked } from "./choices.ts";
import type { Connection } from "./connection.ts";
import { AgentError, agentError, sessionGone } from "./errors.ts";
import { addUsage, commandsOf, eventOf, merge, mergeCall, toolOf, usageOf } from "./read.ts";
import { shapeOf, type Shape } from "./json.ts";
import type { Team } from "./team.ts";
import { TurnControl, type Turn } from "./turn.ts";
import type {
  AgentDefinition,
  Choice,
  Command,
  McpServer,
  PermissionHandler,
  Picks,
  Prompt,
  Raw,
  RunOptions,
  SavedSession,
  SessionEvent,
  SessionOptions,
  SessionSetup,
  Usage,
} from "./types.ts";

/** What a session needs of the `Agents` it belongs to. @internal */
export type SessionHost = {
  connection(agent: string): Promise<Connection>;
  /** Its count of open sessions, or when this one was last used, changed. */
  changed(session: Session): void;
  forget(session: Session): void;
};

/**
 * How long a cancelled turn may take to end. Claude Code's adapter gives its own run 30 s
 * before it forces it, so less would give up on a turn that was about to end.
 */
const CANCEL_MS = 45_000;
/** How long a session waits, to open again, for its agent to have closed it. */
const LEAVE_MS = 10_000;
/** How long to wait for a list of models that comes after its session has opened. */
const LATE_MODELS_MS = 8_000;
/** How long to wait for a first list of commands, which comes a moment after its session opens. */
const FIRST_COMMANDS_MS = 5_000;
/**
 * A list with no newer one for this long is whole. Kiro lists the project's skills 165 ms after
 * its own, and Claude Code some of a plugin's up to 0.9 s after the rest (2027-01-02).
 */
const COMMANDS_SETTLE_MS = 1_200;

const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

/** One conversation with one agent. */
export class Session {
  /** The agent it runs on, by ID. */
  readonly agent: string;
  readonly cwd: string;

  readonly #host: SessionHost;
  readonly #definition: AgentDefinition;
  readonly #options: SessionOptions;
  readonly #permission: PermissionHandler | undefined;
  readonly #teammate: string | null;
  readonly #listeners = new Set<(event: SessionEvent) => void>();
  /** Every tool call still of interest, as the agent's messages about it add up. */
  readonly #calls = new Map<string, Raw>();
  /** What the app chose, set again whenever the session reopens. */
  #picks: Picks;
  #id: string | null;
  #conn: Connection | null = null;
  #opening: Promise<void> | null = null;
  #choices: readonly Choice[] = [];
  /** Null until its agent first lists them. */
  #commands: readonly Command[] | null = null;
  #commandsAt = 0;
  /** The newest turn sent, which may still wait for a cancelled one to end. */
  #turn: TurnControl | null = null;
  /** The turn its agent is on: what it says and asks belongs to this one. */
  #current: TurnControl | null = null;
  #leaving: Promise<void> | null = null;
  #replaying = false;
  #closed = false;
  /** @internal */
  team: Team | null = null;
  /** Whether a message was ever sent in it: only then does its agent have it to resume. @internal */
  used: boolean;
  /** @internal */
  lastUsed = Date.now();

  /** @internal */
  constructor(
    host: SessionHost,
    definition: AgentDefinition,
    options: SessionOptions & { cwd: string },
    more: { id: string | null; permission: PermissionHandler | undefined; teammate: string | null },
  ) {
    this.#host = host;
    this.#definition = definition;
    this.#options = options;
    this.#permission = more.permission;
    this.#teammate = more.teammate;
    this.#id = more.id;
    this.used = more.id !== null;
    this.agent = definition.id;
    this.cwd = options.cwd;
    this.#picks = {
      model: options.model,
      effort: options.effort,
      mode: options.tools === "read" ? definition.strict?.readOnly?.mode : options.mode,
    };
  }

  /** The agent's own ID for it. */
  get id(): string {
    return this.#id ?? "";
  }

  /** What to store to continue it later, with `open({ resume })`. Throws for one opened with `save: false`. */
  get saved(): SavedSession {
    if (!this.keeps)
      throw new AgentError("unsupported", "This session isn't saved, so it can't be resumed.");
    const team = this.team?.saved();
    return {
      agent: this.agent,
      id: this.id,
      cwd: this.cwd,
      ...(this.used ? {} : { unused: true as const }),
      ...(team ? { team } : {}),
    };
  }

  /** The models, modes, efforts and other settings its agent offers now. */
  get choices(): readonly Choice[] {
    return this.#choices;
  }

  /**
   * The commands and skills its agent offers now. They come a moment after it opens, with a
   * `commands` event; an agent that lists none leaves this empty.
   */
  get commands(): readonly Command[] {
    return this.#commands ?? [];
  }

  /** Whether a turn is running. */
  get running(): boolean {
    return this.#turn !== null;
  }

  /** Whether its agent is on a turn that no one has cancelled. @internal */
  get working(): boolean {
    return this.#current !== null && !this.#current.cancelled && !this.#current.over;
  }

  /** Whether it is open in its agent now. One that isn't reopens with its next message. @internal */
  get live(): boolean {
    return this.#conn !== null;
  }

  /** Whether its agent keeps it, to continue later. @internal */
  get keeps(): boolean {
    return this.#options.save !== false;
  }

  /** Whether its agent can open it again once closed. @internal */
  get resumable(): boolean {
    if (!this.keeps) return false;
    const c = this.#conn?.capabilities;
    return this.used && (!!c?.loadSession || !!c?.sessionCapabilities?.resume);
  }

  /** Hear every event, between turns too. Returns a function that stops it. */
  on(listener: (event: SessionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Send the agent a message. One turn runs at a time; after a cancel, this waits for the last.
   * With `json`, a JSON Schema, its answer is checked against it and given as `result.json`. An
   * answer that doesn't match is sent back once, to be put right.
   */
  send(prompt: Prompt, options: { signal?: AbortSignal; json?: Raw } = {}): Turn {
    return this.#start(options, (ask) => [...blocksOf(prompt), ...ask]);
  }

  /**
   * Run one of its agent's commands or skills, by name or as `commands` gives it: a turn, as
   * `send` starts. One it doesn't offer fails with `unsupported`, and nothing is sent.
   */
  run(command: string | Command, options: RunOptions = {}): Turn {
    const { input = "", context = [] } = options;
    return this.#start(options, async (ask) => {
      const { invoke } = typeof command === "string" ? await this.#command(command) : command;
      // A command is read from the start of its own part, and takes all that follows as its
      // input: whatever else the agent is told goes before it.
      const text = input.trim() ? `${invoke} ${input.trim()}` : invoke;
      return [...blocksOf(context), ...ask, { type: "text", text }];
    });
  }

  #start(
    options: { signal?: AbortSignal; json?: Raw },
    /** The message, given how its answer is to be shaped. Worked out once the session is open. */
    message: (ask: ContentBlock[]) => ContentBlock[] | Promise<ContentBlock[]>,
  ): Turn {
    const control = new TurnControl(options.signal);
    const before = this.#turn;
    if (this.#closed) control.fail(this.#closedError());
    else if (before && !before.cancelled)
      control.fail(
        new AgentError("busy", "A turn is running in this session: wait for it, or cancel it."),
      );
    else {
      let shape: Shape | null;
      try {
        shape = options.json ? shapeOf(options.json) : null;
      } catch (e) {
        control.fail(agentError(e));
        return control.turn;
      }
      this.#turn = control;
      const ask: ContentBlock[] = shape ? [{ type: "text", text: shape.ask }] : [];
      void this.#run(control, () => message(ask), shape, before?.settled);
    }
    return control.turn;
  }

  /** Change its model, effort, mode or another of its choices, now and whenever it reopens. */
  async set(picks: Picks): Promise<void> {
    if (this.#closed) throw this.#closedError();
    if (
      this.#options.tools === "read" &&
      Object.keys(picks).some((p) => choiceFor(this.#choices, p)?.category === "mode")
    )
      throw new AgentError("unsupported", "A session that only reads keeps its mode.");
    if (this.#options.thinking === "off" && picks.model !== undefined)
      throw new AgentError(
        "unsupported",
        "A session without thinking keeps its model: open another one.",
      );
    if (this.#conn) await this.#apply(this.#conn, picks);
    this.#picks = { ...this.#picks, ...picks };
  }

  /**
   * End it, its turn and its team with it. It can be resumed from `saved`, unless `delete`
   * removes it from its agent's own history too, where the agent can.
   */
  async close(options: { delete?: boolean } = {}): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const turn = this.#turn;
    turn?.cancel();
    const remove = options.delete === true;
    await this.team?.close(remove);
    await turn?.settled;
    const conn = this.#conn;
    // One still opening closes itself once it has: its agent may take long to answer, or never.
    if (conn) {
      const left = this.#leave(conn, remove);
      this.emit({ type: "closed", reason: "app" });
      await left;
    } else if (remove && this.used && this.keeps) {
      // Closed for being idle, or with its agent, which still has it.
      const sessionId = this.id;
      const again = await this.#host.connection(this.agent).catch(() => null);
      if (again?.capabilities.sessionCapabilities?.delete)
        await again.ask("session/delete", { sessionId }).catch(() => undefined);
    }
    this.#host.forget(this);
  }

  // ── For the library ─────────────────────────────────────────────────────────

  /** @internal */
  emit(event: SessionEvent): void {
    this.#current?.push(event);
    for (const listener of this.#listeners)
      try {
        listener(event);
      } catch (e) {
        // The listener's own mistake: reported as any uncaught error, without losing the event for others.
        queueMicrotask(() => {
          throw e;
        });
      }
  }

  /** The picks its agent offers, one at a time: others are left as they are. @internal */
  async tryPicks(picks: Picks): Promise<void> {
    for (const [name, value] of ordered(picks))
      await this.set({ [name]: value }).catch((e: unknown) => {
        if (agentError(e).code !== "unsupported") throw e;
      });
  }

  /** Open it in its agent, unless it is: true when this opened it. @internal */
  async open(): Promise<boolean> {
    if (this.#conn) return false;
    this.#opening ??= this.#open().finally(() => {
      this.#opening = null;
    });
    await this.#opening;
    return true;
  }

  /** Close it for being idle: its next message opens it again. @internal */
  async rest(): Promise<void> {
    const conn = this.#conn;
    if (!conn || this.#turn || this.#opening) return;
    const left = this.#leave(conn, false);
    this.emit({ type: "closed", reason: "idle" });
    await left;
  }

  /** Its agent's process ended. Its running turn fails by the request it was waiting on. @internal */
  agentEnded(conn: Connection): void {
    if (this.#conn !== conn) return;
    this.#conn = null;
    this.emit({ type: "closed", reason: "stopped" });
  }

  // ── Inside ──────────────────────────────────────────────────────────────────

  #closedError(): AgentError {
    return new AgentError("closed", "This session is closed.");
  }

  #leave(conn: Connection, remove: boolean): Promise<void> {
    const sessionId = this.id;
    this.#conn = null;
    conn.release(sessionId);
    const leaving = (async () => {
      await conn.ask("session/close", { sessionId }).catch(() => undefined);
      if (remove && conn.capabilities.sessionCapabilities?.delete)
        await conn.ask("session/delete", { sessionId }).catch(() => undefined);
    })().finally(() => {
      if (this.#leaving === leaving) this.#leaving = null;
    });
    this.#leaving = leaving;
    return leaving;
  }

  /** An agent still closing a session refuses to open it: waited for, but not for ever. */
  async #left(): Promise<void> {
    if (!this.#leaving) return;
    let timer: NodeJS.Timeout | undefined;
    const enough = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LEAVE_MS);
    });
    await Promise.race([this.#leaving, enough]);
    clearTimeout(timer);
  }

  async #open(): Promise<void> {
    await this.#left();
    const conn = await this.#host.connection(this.agent);
    // One never sent a message isn't kept by its agent: it opens anew.
    const resume = this.used ? this.#id : null;
    const before = this.#id !== null;
    const setup: SessionSetup = { ...this.#options, cwd: this.cwd, resumed: resume !== null };
    const params = this.#params(conn, setup);
    const sink = {
      update: (u: Raw) => {
        this.#update(conn, u);
      },
      permission: (p: RequestPermissionRequest) => this.#asked(p),
    };
    let opened: { sessionId?: string; configOptions?: unknown } | null;
    if (resume === null) {
      opened = (await conn.ask("session/new", params)) as { sessionId: string };
      this.#id = opened.sessionId ?? "";
    } else opened = await this.#resume(conn, resume, params, sink);
    const id = this.id;
    this.#conn = conn;
    try {
      const early = conn.claim(id, sink);
      if (opened?.configOptions) this.#choices = choicesOf(opened.configOptions, conn.models);
      // What it said of itself since is newer than what opening it answered.
      for (const update of early) this.#update(conn, update);
      await this.#definition.opened?.(id, setup);
      await this.#setUp(conn, before);
      if (this.#closed) throw this.#closedError();
    } catch (e) {
      if (!conn.ended) await this.#leave(conn, resume === null);
      this.#conn = null;
      if (resume === null) this.#id = null;
      throw agentError(e);
    }
    this.lastUsed = Date.now();
    this.#host.changed(this);
    this.emit({ type: "opened", resumed: resume !== null });
  }

  async #resume(
    conn: Connection,
    sessionId: string,
    params: Raw,
    sink: Parameters<Connection["claim"]>[1],
  ): Promise<{ configOptions?: unknown } | null> {
    // `resume` opens it as it was; `load` also says its whole history again, which is left out.
    if (!this.keeps)
      throw new AgentError(
        "resume-failed",
        `${this.#definition.name} lost this session, and nothing of it was saved to continue from.`,
      );
    const can = conn.capabilities;
    const method = can.sessionCapabilities?.resume
      ? "session/resume"
      : can.loadSession
        ? "session/load"
        : null;
    if (!method)
      throw new AgentError(
        "resume-failed",
        `${this.#definition.name} can't continue an earlier session.`,
      );
    conn.claim(sessionId, sink);
    this.#replaying = method === "session/load";
    try {
      return (await conn.ask(method, { ...params, sessionId })) as { configOptions?: unknown };
    } catch (e) {
      conn.release(sessionId);
      throw agentError(e, "resume-failed");
    } finally {
      this.#replaying = false;
    }
  }

  /** The request that opens it, refused here when its agent can't do what it asks. */
  #params(conn: Connection, setup: SessionSetup): Raw {
    const { name, strict, session } = this.#definition;
    const can = conn.capabilities.sessionCapabilities;
    const cant = (what: string): AgentError =>
      new AgentError("unsupported", `${name} can't ${what}.`);
    const noTools = setup.tools === "none";
    const readOnly = setup.tools === "read";
    if (readOnly && !strict?.readOnly) throw cant("promise to only read files in its folder");
    if (readOnly && setup.mode !== undefined)
      throw cant("have its mode picked while it only reads");
    const noPersonal = setup.personalSettings === false;
    if (noTools && !strict?.noTools) throw cant("promise to run with no tools");
    if (noPersonal && !strict?.noPersonalSettings)
      throw cant("leave out the person's own settings");
    const noSaving = setup.save === false;
    if (noSaving && !strict?.noSaving) throw cant("promise to save nothing");
    const noThinking = setup.thinking === "off" ? (strict?.noThinking?.(setup) ?? null) : {};
    if (!noThinking)
      throw cant(
        setup.model
          ? `turn off thinking on "${setup.model}"`
          : "turn off thinking on its own model",
      );
    const servers = [...(setup.mcpServers ?? []), ...(this.team ? [this.team.server] : [])];
    if (servers.some((s) => "url" in s) && !conn.capabilities.mcpCapabilities?.http)
      throw cant(this.team ? "have a team: it can't reach tools by URL" : "reach tools by URL");
    if (setup.directories?.length && !can?.additionalDirectories)
      throw cant("work in more than one folder");

    const given = setup.instructions;
    const replace = typeof given === "object";
    if (given !== undefined && !can?.systemPrompt) throw cant("take instructions of the app's");
    if (replace && !can?.systemPrompt?.mode?.override)
      throw cant("have its own instructions replaced");
    // A team is told of here where it can be, beside the tools' own descriptions.
    const words = [replace ? given.replace : given, can?.systemPrompt ? this.team?.about : null];
    const text = words.filter(Boolean).join("\n\n");

    const own = session?.(setup) ?? {};
    // Over the definition's own, so that an app changing `session` can't lose them.
    let meta = own.meta ?? {};
    if (noTools) meta = merge(meta, strict?.noTools ?? {});
    if (readOnly) meta = merge(meta, strict?.readOnly?.meta ?? {});
    if (noPersonal) meta = merge(meta, strict?.noPersonalSettings ?? {});
    if (noSaving) meta = merge(meta, strict?.noSaving ?? {});
    meta = merge(meta, noThinking);
    return {
      cwd: this.cwd,
      mcpServers: servers.map(acpServer),
      ...(setup.directories?.length ? { additionalDirectories: [...setup.directories] } : {}),
      ...(text
        ? {
            systemPrompt: {
              mode: replace ? "override" : "append",
              content: [{ type: "text", text }],
            },
          }
        : {}),
      ...own.params,
      ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
    };
  }

  /** Its choices as it starts: off a model its agent no longer runs, then what the app picked. */
  async #setUp(conn: Connection, before: boolean): Promise<void> {
    const picks = ordered(this.#picks);
    if (picks.length > 0 && this.#definition.lateModels && modelsPending(this.#choices))
      await this.#models();
    const model = choiceFor(this.#choices, "model");
    const first = model?.values[0]?.value;
    if (model && first && conn.models?.length && !conn.models.includes(model.current))
      await this.#choose(conn, model, first);
    if (!before) await this.#apply(conn, this.#picks);
    // Opened before: a pick its agent has since dropped mustn't leave the session shut.
    else
      for (const [name, value] of picks)
        await this.#apply(conn, { [name]: value }).catch((e: unknown) => {
          // The mode is what holds one that only reads: without it, it stays shut.
          const held = this.#options.tools === "read" && name === "mode";
          if (held || agentError(e).code !== "unsupported") throw e;
          this.emit({ type: "notice", message: agentError(e).message });
        });
  }

  async #models(): Promise<void> {
    await new Promise<void>((resolve) => {
      const off = this.on(() => {
        if (!modelsPending(this.#choices)) done();
      });
      const timer = setTimeout(() => {
        done();
      }, LATE_MODELS_MS);
      const done = (): void => {
        off();
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /** Wait for a list of models that comes late, where the agent's does. @internal */
  async allChoices(): Promise<readonly Choice[]> {
    if (this.#definition.lateModels && modelsPending(this.#choices)) await this.#models();
    return this.#choices;
  }

  /**
   * Its commands once its agent has listed them all, or as soon as `enough` has what it wants.
   * An agent may list them in stages, or never. @internal
   */
  async allCommands(
    enough: (commands: readonly Command[]) => boolean = () => false,
  ): Promise<readonly Command[]> {
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (): void => {
        off();
        clearTimeout(timer);
        resolve();
      };
      const wait = (): void => {
        clearTimeout(timer);
        if (this.#commands && enough(this.#commands)) {
          done();
          return;
        }
        const left = this.#commands
          ? this.#commandsAt + COMMANDS_SETTLE_MS - Date.now()
          : FIRST_COMMANDS_MS;
        timer = setTimeout(done, Math.max(0, left));
      };
      const off = this.on((e) => {
        if (e.type === "commands") wait();
        else if (e.type === "closed") done();
      });
      wait();
    });
    return this.commands;
  }

  async #command(name: string): Promise<Command> {
    // What runs it is its alone; a name two share is the first's, as the agent lists them.
    const find = (commands: readonly Command[]): Command | undefined =>
      commands.find((c) => c.invoke === name) ?? commands.find((c) => c.name === name);
    const found = find(await this.allCommands((listed) => !!find(listed)));
    if (!found)
      throw new AgentError("unsupported", `${this.#definition.name} has no command "${name}".`);
    return found;
  }

  async #apply(conn: Connection, picks: Picks): Promise<void> {
    for (const [name, value] of ordered(picks)) {
      // One it doesn't list may still be known to it: it is asked, and what it did is checked.
      if (!choiceFor(this.#choices, name))
        await this.#choose(conn, { id: name, raw: {} }, value).catch((e: unknown) => {
          if (agentError(e).code !== "failed") throw e;
        });
      const choice = picked(this.#choices, name, value, this.#definition.name);
      if (choice.current !== value) await this.#choose(conn, choice, value);
    }
  }

  async #choose(
    conn: Connection,
    choice: Pick<Choice, "id" | "raw">,
    value: string,
  ): Promise<void> {
    const toggle = choice.raw.type === "boolean";
    const res = (await conn
      .ask("session/set_config_option", {
        sessionId: this.id,
        configId: choice.id,
        ...(toggle ? { type: "boolean", value: value === "true" } : { value }),
      })
      .catch((e: unknown) => {
        throw agentError(e);
      })) as { configOptions?: unknown } | null;
    if (res?.configOptions) this.#chose(conn, res.configOptions);
  }

  #chose(conn: Connection, options: unknown, raw?: Raw): void {
    const next = choicesOf(options, conn.models);
    this.#choices = this.#definition.lateModels ? keepModels(this.#choices, next) : next;
    this.emit({ type: "choices", choices: this.#choices, ...(raw ? { raw } : {}) });
  }

  #update(conn: Connection, u: Raw): void {
    if (u.sessionUpdate === "config_option_update") {
      this.#chose(conn, u.configOptions, u);
      return;
    }
    if (u.sessionUpdate === "available_commands_update") {
      this.#commands = commandsOf(u.availableCommands, this.#definition.readCommand);
      this.#commandsAt = Date.now();
      this.emit({ type: "commands", commands: this.#commands, raw: u });
      return;
    }
    // Its history, said again as it loads: only how full its context is still holds.
    if (this.#replaying && u.sessionUpdate !== "usage_update") return;
    let own: SessionEvent | null | undefined;
    try {
      own = this.#definition.read?.(u);
    } catch {
      // Its own way of reading failed on this one: read the usual way.
    }
    if (own === null) return;
    if (own) this.emit(own);
    else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      const id = String(u.toolCallId);
      const call = mergeCall(this.#calls.get(id), u);
      this.#calls.set(id, call);
      this.emit({ type: "tool", tool: toolOf(call), raw: u });
    } else this.emit(eventOf(u));
  }

  async #asked(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const turn = this.#current;
    if (!turn || turn.cancelled || turn.over) return CANCELLED;
    const raw = params as unknown as Raw;
    const id = params.toolCall.toolCallId;
    // The question often names only the call: what it is came with the call itself.
    const call = mergeCall(this.#calls.get(id), params.toolCall);
    const select = (optionId: string | undefined): RequestPermissionResponse =>
      optionId === undefined ? CANCELLED : { outcome: { outcome: "selected", optionId } };
    const first = (kind: string): string | undefined =>
      params.options.find((o) => o.kind === kind)?.optionId;
    const reject = (): RequestPermissionResponse =>
      select(first("reject_once") ?? first("reject_always"));

    // Asking a teammate is this library's own doing, by a server only this session was told of.
    const server = this.#definition.serverOf?.(mergeCall(call, { _meta: raw._meta }));
    if (this.team && server === this.team.server.name) return select(first("allow_once"));
    // One that only reads asks to do more than that: no one can say yes, only to an MCP server's tool.
    if (this.#options.tools === "read" && !server) return reject();
    if (!this.#permission) return reject();

    const over = new Promise<"cancel">((resolve) => {
      turn.signal.addEventListener("abort", () => resolve("cancel"), { once: true });
    });
    const answer = await Promise.race([
      over,
      Promise.resolve()
        .then(() =>
          this.#permission?.({
            session: this,
            teammate: this.#teammate,
            tool: toolOf(call),
            options: params.options.map((o) => ({ id: o.optionId, name: o.name, kind: o.kind })),
            signal: turn.signal,
            raw,
          }),
        )
        .catch((e: unknown) => {
          const why = e instanceof Error ? e.message : String(e);
          this.emit({
            type: "notice",
            message: `The permission question failed, so the answer was no: ${why}`,
          });
          return "reject" as const;
        }),
    ]);
    if (answer === "cancel" || turn.signal.aborted) return CANCELLED;
    if (answer === "allow") return first("allow_once") ? select(first("allow_once")) : reject();
    if (typeof answer === "object")
      return params.options.some((o) => o.optionId === answer.option)
        ? select(answer.option)
        : reject();
    return reject();
  }

  async #run(
    control: TurnControl,
    message: () => ContentBlock[] | Promise<ContentBlock[]>,
    shape: Shape | null,
    before?: Promise<void>,
  ): Promise<void> {
    // Over or cancelled: an agent waiting on a teammate couldn't stop until that one did.
    control.signal.addEventListener(
      "abort",
      () => {
        // A turn cancelled while it waited for the one before has no teammates at work.
        if (this.#current === control) this.team?.leadEnded(control.sent);
      },
      { once: true },
    );
    try {
      await before;
      this.#current = control;
      for (const [id, call] of this.#calls)
        if (call.status === "completed" || call.status === "failed") this.#calls.delete(id);
      // Its session may take long to open: a cancel doesn't wait for it.
      let usage: Usage | null = null;
      let corrected = false;
      let fresh = !control.cancelled && (await control.unlessCancelled(this.open())) === true;
      let prompt = control.cancelled
        ? []
        : await control.unlessCancelled(Promise.resolve(message()));
      for (;;) {
        if (control.cancelled || !prompt) {
          control.end("cancelled");
          return;
        }
        try {
          const response = await this.#prompt(control, prompt);
          const { stopReason } = response;
          const why = typeof stopReason === "string" ? stopReason : "end_turn";
          usage = addUsage(usage, usageOf(response));
          if (control.isCancelled() || !shape || why !== "end_turn") {
            control.end(control.isCancelled() ? "cancelled" : why, usage);
            return;
          }
          const answer = shape.read(control.last);
          if ("value" in answer) {
            control.end(why, usage, answer.value);
            return;
          }
          if (corrected)
            throw new AgentError(
              "invalid-answer",
              `${this.#definition.name} didn't answer in the shape asked for. ${answer.wrong}`,
            );
          corrected = true;
          fresh = true;
          control.startAnother();
          prompt = [
            {
              type: "text",
              text: `That answer doesn't match the JSON Schema:\n${answer.wrong}\n\n${shape.ask}`,
            },
          ];
        } catch (e) {
          // Its agent lost it while it sat unused, without saying so: opened again, once.
          if (fresh || control.isCancelled() || !sessionGone(e)) throw e;
          this.#conn?.release(this.id);
          this.#conn = null;
          fresh = (await control.unlessCancelled(this.open())) === true;
        }
      }
    } catch (e) {
      const error = agentError(e);
      if (control.cancelled && error.code === "failed") control.end("cancelled");
      else control.fail(error);
    } finally {
      if (this.#current === control) this.#current = null;
      if (this.#turn === control) this.#turn = null;
      this.lastUsed = Date.now();
      this.#host.changed(this);
    }
  }

  async #prompt(control: TurnControl, prompt: ContentBlock[]): Promise<Raw> {
    const conn = this.#conn;
    if (!conn) throw new AgentError("stopped", `${this.#definition.name} stopped.`);
    const sessionId = this.id;
    control.sent = true;
    if (!this.used) {
      this.used = true;
      this.#host.changed(this);
    }
    let timer: NodeJS.Timeout | undefined;
    const givenUp = new Promise<never>((_resolve, reject) => {
      control.onCancel = () => {
        conn.tell("session/cancel", { sessionId });
        timer = setTimeout(() => {
          // Left for good: nothing it still does can reach the next turn.
          void this.#leave(conn, false);
          reject(new AgentError("stopped", `${this.#definition.name} didn't stop when asked to.`));
        }, CANCEL_MS);
      };
    });
    try {
      return (await Promise.race([
        conn.ask("session/prompt", { sessionId, prompt }),
        givenUp,
      ])) as Raw;
    } finally {
      control.onCancel = null;
      clearTimeout(timer);
    }
  }
}

const blocksOf = (prompt: Prompt): readonly ContentBlock[] =>
  typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt;

function acpServer(s: McpServer): AcpMcpServer {
  const pairs = (record: Record<string, string> = {}): { name: string; value: string }[] =>
    Object.entries(record).map(([name, value]) => ({ name, value }));
  return "url" in s
    ? { type: "http", name: s.name, url: s.url, headers: pairs(s.headers) }
    : { name: s.name, command: s.command, args: [...(s.args ?? [])], env: pairs(s.env) };
}

/** @internal */
export function absolute(cwd: string): string {
  if (!path.isAbsolute(cwd))
    throw new AgentError("unsupported", `"${cwd}" isn't an absolute path: an agent needs one.`);
  return cwd;
}
