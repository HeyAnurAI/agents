/** The agents this library knows, each the person's own install and sign-in. */
import { createRequire } from "node:module";
import path from "node:path";
import { readFileSync } from "node:fs";
import { AgentError } from "./errors.ts";
import { installed } from "./find.ts";
import type { AgentDefinition, Command, Raw, SessionEvent } from "./types.ts";

export type BuiltinOptions = {
  /** The agent's program, when it isn't to be looked for. */
  executable?: string;
  /** Added to the agent's environment; undefined takes one out. */
  env?: Record<string, string | undefined>;
};

export type AdapterOptions = BuiltinOptions & {
  /** The adapter's script, when it isn't in node_modules, as in a packaged app. */
  adapter?: string;
  /** What runs that script. This process's own Node, Electron or Bun when left out. */
  node?: { command: string; env?: Record<string, string> };
};

export type AcpAgentOptions<Id extends string> = Omit<
  Partial<AgentDefinition<Id>>,
  "id" | "name" | "launch" | "find"
> & {
  id: Id;
  name: string;
  /** Its program: a name to look for as a terminal would, or a path. */
  command: string;
  /** What makes it speak ACP on stdin and stdout. */
  args?: readonly string[];
  env?: Record<string, string | undefined>;
  minVersion?: string;
  /** Folders under the person's home its installer uses, looked in after the PATH. */
  folders?: readonly string[];
};

/** Any agent whose program speaks ACP itself. */
export function acpAgent<const Id extends string>(
  options: AcpAgentOptions<Id>,
): AgentDefinition<Id> {
  const { command, args, env, minVersion, folders, ...definition } = options;
  const find = () =>
    installed({
      name: options.name,
      program: command,
      executable: path.isAbsolute(command) ? command : undefined,
      minVersion,
      ...(folders ? { folders } : {}),
    });
  return {
    ...definition,
    find,
    launch: async () => {
      const p = await find();
      return {
        command: p.file,
        args: args ?? [],
        env: { PATH: p.path, ...env },
        version: p.version,
      };
    },
  };
}

/** What makes this process's own program run a script as Node does. */
function thisNode(): NonNullable<AdapterOptions["node"]> {
  const env: Record<string, string> = process.versions.electron
    ? { ELECTRON_RUN_AS_NODE: "1" }
    : process.versions.bun
      ? { BUN_BE_BUN: "1" }
      : {};
  return { command: process.execPath, env };
}

const require = createRequire(import.meta.url);

/** An adapter package's program, or how to install it. */
function adapterScript(name: string, agent: string): string {
  try {
    const at = require.resolve(`${name}/package.json`);
    const { bin } = JSON.parse(readFileSync(at, "utf8")) as {
      bin: string | Record<string, string>;
    };
    const script = typeof bin === "string" ? bin : Object.values(bin)[0];
    if (script) return path.join(path.dirname(at), script);
  } catch {
    // Not installed: said below.
  }
  throw new AgentError(
    "adapter-missing",
    `${agent} needs the package ${name}. Install it beside @heyanurai/agents.`,
  );
}

/** An agent reached through an npm package that speaks ACP for it, run on the person's own install. */
function adapted<Id extends string>(
  agent: {
    id: Id;
    name: string;
    program: string;
    minVersion: string;
    adapter: string;
    variable: string;
  },
  options: AdapterOptions,
): Pick<AgentDefinition<Id>, "id" | "name" | "find" | "launch"> {
  const find = () => installed({ ...agent, executable: options.executable });
  const script = () => options.adapter ?? adapterScript(agent.adapter, agent.name);
  return {
    id: agent.id,
    name: agent.name,
    find: async () => {
      script();
      return find();
    },
    launch: async () => {
      const node = options.node ?? thisNode();
      const args = [script()];
      const p = await find();
      return {
        command: node.command,
        args,
        env: { ...node.env, PATH: p.path, [agent.variable]: p.file, ...options.env },
        version: p.version,
      };
    },
  };
}

const metaOf = (call: Raw, key: string): Raw | undefined =>
  (call._meta as Record<string, Raw> | undefined)?.[key];

/**
 * The models Claude Code can run without thinking, each measured. Haiku 5.5 isn't one: told not
 * to think, it still does in most sessions (Claude Code 2.1.358, 2026-12-26).
 */
const CAN_NOT_THINK = /^claude-haiku-4-5/;

/** Claude Code, through `@agentclientprotocol/claude-agent-acp`. */
export function claudeCode(options: AdapterOptions = {}): AgentDefinition<"claude-code"> {
  return {
    ...adapted(
      {
        id: "claude-code",
        name: "Claude Code",
        program: "claude",
        minVersion: "2.1.327",
        adapter: "@agentclientprotocol/claude-agent-acp",
        variable: "CLAUDE_CODE_EXECUTABLE",
      },
      options,
    ),
    strict: {
      // With `strictMcpConfig`, only the MCP servers given to the session: none of the
      // person's own, and no connectors.
      noTools: { claudeCode: { options: { tools: [], strictMcpConfig: true } } },
      readOnly: {
        meta: {
          claudeCode: {
            options: {
              tools: ["Read", "Glob", "Grep"],
              strictMcpConfig: true,
              // Its own confinement of the file tools to the session's folders: a list of tools
              // alone reads anywhere, without asking. It won't start where bypassing is allowed.
              extraArgs: { restricted: null },
              allowDangerouslySkipPermissions: false,
            },
          },
        },
        // Its auto mode would settle by itself what is asked.
        mode: "default",
      },
      noPersonalSettings: {
        claudeCode: { options: { settingSources: [], strictMcpConfig: true } },
      },
      noSaving: { claudeCode: { options: { persistSession: false } } },
      // It starts on the model: one changed to later can go on thinking.
      noThinking: ({ model }) =>
        model && CAN_NOT_THINK.test(model)
          ? { claudeCode: { options: { model, thinking: { type: "disabled" } } } }
          : null,
    },
    // What the person or a project added ends with where it is from: "Reviews a plan (project)".
    readCommand: (c) => {
      const said = /^(.*?)\s*\((user|project|local|plugin|claude\.ai sync)\)$/s.exec(
        c.description ?? "",
      );
      return said ? { ...c, description: said[1] || null, from: said[2] ?? null } : c;
    },
    serverOf: (call) => {
      const name = metaOf(call, "claudeCode")?.toolName;
      return typeof name === "string" ? (/^mcp__(.+?)__/.exec(name)?.[1] ?? null) : null;
    },
  };
}

/** Codex, through `@agentclientprotocol/codex-acp`. */
export function codex(options: AdapterOptions = {}): AgentDefinition<"codex"> {
  return {
    ...adapted(
      {
        id: "codex",
        name: "Codex",
        program: "codex",
        minVersion: "0.166.0",
        adapter: "@agentclientprotocol/codex-acp",
        variable: "CODEX_PATH",
      },
      options,
    ),
    strict: { noSaving: { codex: { ephemeral: true } } },
    // Its skills are listed beside its commands, and run with a dollar sign: "$pdf".
    readCommand: (c) =>
      c.name.startsWith("$")
        ? { ...c, name: c.name.slice(1), invoke: c.name, kind: "skill" }
        : { ...c, kind: "command" },
    // It opens on the model the person's config names, even one it no longer runs.
    models: async (ask) => {
      const said = (await ask("_providers/models")) as { knownModels?: { id?: unknown }[] } | null;
      const ids = (said?.knownModels ?? []).flatMap((m) =>
        typeof m.id === "string" ? [m.id] : [],
      );
      return ids.length > 0 ? ids : null;
    },
    serverOf: (call) => {
      const meta = (call._meta ?? {}) as Raw;
      const input = (call.rawInput ?? {}) as Raw;
      // With several questions open at once it names the server alone, another way.
      const server =
        meta.is_mcp_tool_call === true
          ? input.server
          : meta.is_mcp_tool_approval === true
            ? input.serverName
            : null;
      return typeof server === "string" ? server : null;
    },
  };
}

/** Kiro, through its own ACP server. */
export function kiro(options: BuiltinOptions = {}): AgentDefinition<"kiro"> {
  return acpAgent({
    id: "kiro",
    name: "Kiro",
    command: options.executable ?? "kiro-cli",
    args: ["acp", "--agent-engine", "v3", "--auth-method", "cli"],
    minVersion: "3.0.0",
    env: options.env ?? {},
    lateModels: true,
    read: kiroContext,
    readCommand: kiroCommand,
    serverOf: (call) => {
      const server = metaOf(call, "kiro")?.serverName;
      return typeof server === "string" ? server : null;
    },
  });
}

/** Kiro says what each is, and where it came from. Folders with a dot hold a program's own records. */
function kiroCommand(c: Command): Command | null {
  if (c.name.startsWith(".")) return null;
  const kiro = metaOf(c.raw, "kiro");
  const type = kiro?.type;
  const source = (kiro?.resource as Raw | undefined)?.source as Raw | undefined;
  return {
    ...c,
    kind: type === "skill" ? "skill" : type === "custom-agent" ? "agent" : null,
    from: typeof source?.origin === "string" ? source.origin : null,
  };
}

const WINDOWS = [128_000, 200_000, 256_000, 400_000, 1_000_000, 2_000_000];

/**
 * Kiro says how full its context is its own way: the share in use, and the tokens of each
 * part. The window is what they imply, as a size models have where it is close to one.
 */
function kiroContext(u: Raw): SessionEvent | undefined {
  if (u.sessionUpdate !== "session_info_update") return undefined;
  const kiro = metaOf(u, "kiro");
  const share = (kiro?.contextUsage as Raw | undefined)?.usagePercentage;
  const parts = kiro?.breakdown;
  if (typeof share !== "number" || share <= 0 || typeof parts !== "object" || parts === null)
    return undefined;
  const used = Object.values(parts as Record<string, Raw | null>).reduce(
    (sum, p) => sum + (typeof p?.tokens === "number" ? p.tokens : 0),
    0,
  );
  if (used <= 0) return undefined;
  const implied = used / (share / 100);
  const near = WINDOWS.find((w) => Math.abs(implied - w) / w <= 0.2);
  return { type: "context", used, size: near ?? Math.round(implied / 1000) * 1000, raw: u };
}

/** Grok Build, through its own ACP server. */
export function grok(options: BuiltinOptions = {}): AgentDefinition<"grok"> {
  return acpAgent({
    id: "grok",
    name: "Grok",
    command: options.executable ?? "grok",
    // Its own process, not one shared with the person's other Groks.
    args: ["agent", "--no-leader", "stdio"],
    minVersion: "2.0.15",
    folders: [".grok/bin"],
    env: options.env ?? {},
  });
}

/** GitHub Copilot CLI, through its own ACP server. */
export function copilot(options: BuiltinOptions = {}): AgentDefinition<"copilot"> {
  return acpAgent({
    id: "copilot",
    name: "Copilot",
    command: options.executable ?? "copilot",
    args: ["--acp", "--no-auto-update"],
    minVersion: "1.0.122",
    env: options.env ?? {},
  });
}

/** OpenCode, through its own ACP server. */
export function opencode(options: BuiltinOptions = {}): AgentDefinition<"opencode"> {
  return acpAgent({
    id: "opencode",
    name: "OpenCode",
    command: options.executable ?? "opencode",
    args: ["acp"],
    minVersion: "1.19.6",
    folders: [".opencode/bin"],
    env: { OPENCODE_DISABLE_AUTOUPDATE: "1", ...options.env },
  });
}

/** Google's Antigravity CLI, which runs the Gemini models, through its own ACP server. */
export function antigravity(options: BuiltinOptions = {}): AgentDefinition<"antigravity"> {
  return acpAgent({
    id: "antigravity",
    name: "Antigravity",
    command: options.executable ?? "agy",
    args: ["acp"],
    minVersion: "1.6.4",
    env: options.env ?? {},
  });
}
