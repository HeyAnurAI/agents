import type { ContentBlock, Stream } from "@agentclientprotocol/sdk";
import type { Session } from "./session.ts";

/** Something of ACP's as the agent sent it: read it defensively. */
export type Raw = Record<string, unknown>;

// ── Events ────────────────────────────────────────────────────────────────────

export type ToolStatus = "pending" | "in_progress" | "completed" | "failed";

/** A tool call as known so far: each `tool` event carries all of it, not only what changed. */
export type ToolCall = {
  id: string;
  title: string;
  /** ACP's kind: "read", "edit", "execute", "search", "fetch", "think" and so on. */
  kind: string | null;
  status: ToolStatus;
  /** The agent's own name for the tool, such as "Read", when it gives one. */
  name: string | null;
  input: unknown;
  output: unknown;
  /** ACP's displayable content: text, diffs, terminals. */
  content: readonly unknown[];
  /** The files it names. */
  files: readonly string[];
};

export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** Something a session said or did. `raw` is the agent's own message, where there was one. */
export type SessionEvent = { raw?: Raw } & (
  | { type: "text"; text: string; messageId: string | null }
  | { type: "thought"; text: string }
  | { type: "tool"; tool: ToolCall }
  | { type: "plan"; entries: readonly { content: string; status: string; priority: string }[] }
  /** How full the session's context is, in tokens. */
  | { type: "context"; used: number; size: number }
  /** The agent summarised its context: what it was told before may be gone. */
  | { type: "compaction"; id: string; status: "in_progress" | "completed" | "failed" }
  /** The session's models, modes or efforts changed. */
  | { type: "choices"; choices: readonly Choice[] }
  /** The commands and skills its agent offers were listed, or changed. */
  | { type: "commands"; commands: readonly Command[] }
  /** What a teammate is doing, in its lead's session. */
  | { type: "teammate"; name: string; event: TeammateEvent }
  /** The session is open in the agent; `resumed` when it was there before. */
  | { type: "opened"; resumed: boolean }
  /** The session closed: by the app, for being idle, or with its agent. It may open again. */
  | { type: "closed"; reason: "app" | "idle" | "stopped" }
  /** Something the app may want to show, such as a team its agent never picked up. */
  | { type: "notice"; message: string }
  /** Anything else the agent sent. */
  | { type: "other"; raw: Raw }
);

export type TeammateEvent =
  | SessionEvent
  | { type: "asked"; task: string }
  | { type: "answered"; text: string }
  | { type: "failed"; error: Error }
  | { type: "cancelled" };

// ── Choices ───────────────────────────────────────────────────────────────────

/** A model, mode, effort or other setting the agent offers for a session. */
export type Choice = {
  id: string;
  name: string;
  /** "model", "mode", "thought_level" (effort), "speed", or null. */
  category: string | null;
  current: string;
  values: readonly { value: string; name: string; description: string | null; raw: Raw }[];
  raw: Raw;
};

/** Values to set: by what they are, or by the agent's own ID for the choice. */
export type Picks = {
  model?: string | undefined;
  effort?: string | undefined;
  mode?: string | undefined;
  [id: string]: string | undefined;
};

// ── Commands ──────────────────────────────────────────────────────────────────

/** A command or skill the agent offers: its own, the person's, the project's or a plugin's. */
export type Command = {
  /** Its name alone, with no sign before it: "review". Two can share one, as a command and a skill. */
  name: string;
  /** What runs it in this agent, such as "/review" or "$review". No two share one. */
  invoke: string;
  description: string | null;
  /** What it takes after its name, in the agent's words: "<branch>". */
  hint: string | null;
  /** Null where the agent doesn't say: most don't tell a skill from a command of their own. */
  kind: "command" | "skill" | "agent" | null;
  /** Where it was installed, in the agent's words, such as "user" or "project"; null where it doesn't say. */
  from: string | null;
  raw: Raw;
};

export type RunOptions = {
  /** What follows the command, such as a branch to review. */
  input?: string;
  /** What the agent should know for it, such as the doc in front: sent before it, apart from its input. */
  context?: Prompt;
  signal?: AbortSignal;
  /** A JSON Schema for its answer, as in `send`. */
  json?: Raw;
};

// ── Permission ────────────────────────────────────────────────────────────────

export type PermissionOption = {
  id: string;
  name: string;
  /** "allow_once", "allow_always", "reject_once" or "reject_always". */
  kind: string;
};

export type PermissionRequest = {
  session: Session;
  /** The teammate asking, when it isn't the session the app opened. */
  teammate: string | null;
  tool: ToolCall;
  /** The agent's own answers, for a dialog that offers them all. */
  options: readonly PermissionOption[];
  /** Aborts when the question no longer matters, as when its turn is cancelled. */
  signal: AbortSignal;
  raw: Raw;
};

/**
 * "allow" is this once, never always. "cancel" says the person gave no answer. An option
 * is one of the request's own, by ID.
 */
export type PermissionAnswer = "allow" | "reject" | "cancel" | { option: string };

export type PermissionHandler = (
  request: PermissionRequest,
) => PermissionAnswer | Promise<PermissionAnswer>;

// ── Opening a session ─────────────────────────────────────────────────────────

export type McpServer =
  | { name: string; command: string; args?: readonly string[]; env?: Record<string, string> }
  | { name: string; url: string; headers?: Record<string, string> };

/** What `session.saved` gives and `open({ resume })` takes: plain data, to store as JSON. */
export type SavedSession = {
  agent: string;
  id: string;
  cwd: string;
  /** Saved before any message: its agent has nothing to continue, so it opens anew. */
  unused?: true;
  team?: Record<string, { agent: string; id: string; cwd: string }>;
};

export type SessionOptions = {
  /** The folder the agent works in: an absolute path. */
  cwd?: string;
  /** More folders it may work in. */
  directories?: readonly string[];
  /** Added to the agent's own instructions, or in place of them. */
  instructions?: string | { replace: string };
  /**
   * "none" runs the agent with no tools of its own, only those in `mcpServers`. "read" lets it
   * read and search files in `cwd` and `directories`, and nothing outside them: no writing, no
   * commands, no web, and what it asks permission for with its own tools is refused. An agent
   * that can't promise it fails to open, with `unsupported`.
   */
  tools?: "agent" | "read" | "none";
  /** False leaves out the person's own settings, instruction files, plugins and MCP servers. */
  personalSettings?: boolean;
  /**
   * False keeps the conversation out of the agent's own history: nothing of it is written to
   * disk, so it can't be resumed. Its teammates' neither. An agent that can't promise it fails
   * to open, with `unsupported`.
   */
  save?: boolean;
  /**
   * "off" has the agent answer without thinking first, so its first words come sooner. It takes
   * a `model` that can: with another, or an agent that can't promise it, the session fails to
   * open, with `unsupported`. The model can't be changed after.
   */
  thinking?: "off";
  mcpServers?: readonly McpServer[];
  model?: string;
  effort?: string;
  mode?: string;
  /** Asked for this session, in place of the `Agents`' own. */
  permission?: PermissionHandler;
  /** Anything the agent's own `session` and `opened` need. The library never reads it. */
  context?: unknown;
};

export type Teammate = SessionOptions & {
  agent: string;
  /** What it is good for, in a sentence: how the lead decides whom to ask. */
  about: string;
};

export type OpenOptions<Id extends string = string> = SessionOptions & {
  /** Agents it can ask for help, by name. */
  team?: Record<string, Omit<Teammate, "agent"> & { agent: Id }>;
  signal?: AbortSignal;
} & ({ agent: Id; resume?: string | SavedSession } | { agent?: Id; resume: SavedSession });

export type Prompt = string | readonly ContentBlock[];

// ── Agents ────────────────────────────────────────────────────────────────────

/** How to reach an agent: a program that speaks ACP on stdin and stdout, or a stream of its own. */
export type Launch =
  | {
      command: string;
      args?: readonly string[];
      /** Added to this process's environment; undefined takes one out. */
      env?: Record<string, string | undefined>;
      version?: string | null;
    }
  | { stream: Stream; version?: string | null; stop?: () => void };

/** Ask the agent something of its own, by ACP method name. */
export type Ask = (method: string, params?: unknown) => Promise<unknown>;

/** What a session is opened with, given to the agent's `session` and `opened`. */
export type SessionSetup = SessionOptions & { cwd: string; resumed: boolean };

/**
 * An agent this library can run: a plain object. To change one, spread it:
 * `{ ...claudeCode(), clientMeta: … }`.
 */
export type AgentDefinition<Id extends string = string> = {
  id: Id;
  name: string;
  /** How to start it, worked out each time it starts. Throw an `AgentError` when it can't. */
  launch: () => Launch | Promise<Launch>;
  /** Whether it could start, without starting it. Throws as `launch` does. */
  find?: () => Promise<{ version: string | null }>;
  /** Added to `clientCapabilities._meta` when the agent starts. */
  clientMeta?: Raw;
  /**
   * Once it has started and before any session: throw to refuse to run it, or answer
   * "again" to start it afresh, as when its launch now differs.
   */
  ready?: (ask: Ask) => Promise<"again" | undefined>;
  /** What the agent takes with each session, beside what ACP has a field for. */
  session?: (setup: SessionSetup) => { params?: Raw; meta?: Raw };
  /** Once a session has its ID, before its choices are set or anything is sent. Throwing closes it. */
  opened?: (id: string, setup: SessionSetup) => void | Promise<void>;
  /** The models it can really run, in order, where a session may offer others. */
  models?: (ask: Ask) => Promise<readonly string[] | null>;
  /** Its list of models comes a moment after the session opens. */
  lateModels?: boolean;
  /** Read an update its own way: an event, null to leave it out, undefined for the usual way. */
  read?: (update: Raw) => SessionEvent | null | undefined;
  /** A command it lists, its own way: changed, or null to leave it out. */
  readCommand?: (command: Command) => Command | null;
  /** The MCP server a tool call goes to, from fields the model can't write. */
  serverOf?: (call: Raw) => string | null;
  /**
   * The `_meta` that holds it to `tools: "none"` or `"read"`, `personalSettings: false` and `save: false`.
   * Sent over whatever `session` gives; without one, a session asking for it is refused.
   */
  strict?: {
    noTools?: Raw;
    /** For `tools: "read"`, with the mode it must stay in. */
    readOnly?: { meta: Raw; mode: string };
    noPersonalSettings?: Raw;
    noSaving?: Raw;
    /** For `thinking: "off"`, by the session's model: null where that one can't. */
    noThinking?: (setup: SessionSetup) => Raw | null;
  };
};

export type AgentInfo<Id extends string = string> = {
  id: Id;
  name: string;
  version: string | null;
  /** Null when it can run. */
  error: Error | null;
};

export type AuthMethod = {
  id: string;
  name: string;
  description: string | null;
  /** Run as a command of the agent's, or done by the agent itself when asked. */
  by: "command" | "agent";
};

export type Auth = {
  state: "authenticated" | "unauthenticated" | "unknown";
  /** Who is signed in, as the agent names them. */
  account: string | null;
  methods: readonly AuthMethod[];
};

export type AgentsEvent<Id extends string = string> =
  | { type: "status"; agent: Id; running: boolean; version: string | null; reason: string | null }
  | { type: "auth"; agent: Id; auth: Auth }
  /** How many sessions are open in the agents now. */
  | { type: "sessions"; open: number }
  /** A message of the agent's own, outside ACP. */
  | { type: "extension"; agent: Id; method: string; params: unknown };

export type Limits = {
  /** Past this many open sessions, the longest idle close. They reopen when next used. */
  sessions: number;
  /** A session unused this long closes whatever the count. */
  idleMs: number;
  /** One used within this long never closes: work it left running may still be going. */
  quietMs: number;
};
