/** An agent that does as a test says: no program, model or sign-in, and every part of the library real. */
import * as acp from "@agentclientprotocol/sdk";
import type { AgentDefinition, Raw } from "../types.ts";

export type ScriptedTurn = {
  /** The message it was sent, its text parts joined. */
  prompt: string;
  /** Those text parts, each on its own. */
  parts: readonly string[];
  sessionId: string;
  /** Aborts when the turn is cancelled. */
  signal: AbortSignal;
  /** What its session was opened with, as ACP has it: MCP servers, instructions, `_meta`. */
  session: Raw;
  /** Send any ACP update, such as a tool call's. */
  update: (update: Raw) => Promise<void>;
  /** Ask permission for a tool call; true when allowed. */
  ask: (title: string, toolCall?: Raw) => Promise<boolean>;
};

export type ScriptedAgentOptions<Id extends string> = {
  /** "scripted" when left out. Give a real agent's to stand in for it. */
  id?: Id;
  name?: string;
  /**
   * Answers each message: text at once, or piece by piece from an async generator. Throw to
   * fail the turn; an error's `code` is sent as ACP's.
   */
  reply: (turn: ScriptedTurn) => AsyncIterable<string> | string | Promise<string>;
  /** Its models, modes and efforts, as ACP's `configOptions`. */
  configOptions?: Raw[];
  /** The commands it lists once a session opens, as ACP's `availableCommands`. */
  commands?: Raw[];
  capabilities?: acp.AgentCapabilities;
  /** The sign-ins it offers, as ACP's `authMethods`. */
  authMethods?: acp.AuthMethod[];
  /** Changes to the definition itself, such as `opened`. */
  definition?: Partial<AgentDefinition<Id>>;
};

export type ScriptedAgent<Id extends string> = AgentDefinition<Id> & {
  /** Each request it was sent, in order. */
  requests: { method: string; params: Raw }[];
  /** End its process, as a crash would. */
  crash: () => void;
  /** Forget its open sessions, as an agent does that loses one without saying so. */
  forget: () => void;
};

export function scriptedAgent<const Id extends string = "scripted">(
  options: ScriptedAgentOptions<Id>,
): ScriptedAgent<Id> {
  const requests: { method: string; params: Raw }[] = [];
  /** Its open sessions, and every one it ever had, which it can open again. */
  const open = new Map<string, Raw>();
  const known = new Set<string>();
  let crash = (): void => undefined;
  let count = 0;

  const launch = (): { stream: acp.Stream; version: string; stop: () => void } => {
    const config = structuredClone(options.configOptions ?? []);
    const running = new Map<string, AbortController>();
    const there = (id: string): Raw => {
      const s = open.get(id);
      if (!s) throw acp.RequestError.resourceNotFound(id);
      return s;
    };
    const heard = <P>(method: string, params: P): P => {
      requests.push({ method, params: params as Raw });
      return params;
    };
    const reopen = (method: string, params: { sessionId: string }) => {
      heard(method, params);
      if (!known.has(params.sessionId)) throw acp.RequestError.resourceNotFound(params.sessionId);
      open.set(params.sessionId, params);
      return { configOptions: config as never };
    };
    const { agent: a } = acp.methods;
    const app = acp
      .agent({ name: "scripted" })
      .onRequest(a.initialize, ({ params }) => {
        heard("initialize", params);
        return {
          protocolVersion: acp.PROTOCOL_VERSION,
          agentInfo: { name: "scripted", version: "1.0.0" },
          authMethods: options.authMethods ?? [],
          agentCapabilities: options.capabilities ?? {
            loadSession: true,
            mcpCapabilities: { http: true, sse: false },
            sessionCapabilities: {
              resume: {},
              close: {},
              delete: {},
              additionalDirectories: {},
              systemPrompt: { mode: { override: {} } },
            },
          },
        };
      })
      .onRequest(a.session.new, ({ params, client }) => {
        heard("session/new", params);
        const sessionId = `session-${String(++count)}`;
        open.set(sessionId, params);
        known.add(sessionId);
        // A moment after it opens, as real agents do.
        if (options.commands)
          setTimeout(() => {
            void client
              .notify(acp.methods.client.session.update, {
                sessionId,
                update: {
                  sessionUpdate: "available_commands_update",
                  availableCommands: options.commands as never,
                },
              })
              .catch(() => undefined);
          }, 5);
        return { sessionId, configOptions: config as never };
      })
      .onRequest(a.session.resume, ({ params }) => reopen("session/resume", params))
      .onRequest(a.session.load, ({ params }) => reopen("session/load", params))
      .onRequest(a.session.close, ({ params }) => {
        heard("session/close", params);
        open.delete(params.sessionId);
        return {};
      })
      .onRequest(a.session.delete, ({ params }) => {
        heard("session/delete", params);
        open.delete(params.sessionId);
        known.delete(params.sessionId);
        return {};
      })
      .onRequest(a.session.setConfigOption, ({ params }) => {
        heard("session/set_config_option", params);
        const option = config.find((o) => o.id === params.configId);
        if (option) option.currentValue = params.value;
        return { configOptions: config as never };
      })
      .onNotification(a.session.cancel, ({ params }) => {
        heard("session/cancel", params);
        running.get(params.sessionId)?.abort();
      })
      .onRequest(a.session.prompt, async ({ params, client }) => {
        heard("session/prompt", params);
        const { sessionId } = params;
        const session = there(sessionId);
        const stop = new AbortController();
        running.set(sessionId, stop);
        const update = (u: Raw): Promise<void> =>
          client.notify(acp.methods.client.session.update, { sessionId, update: u as never });
        const say = (text: string): Promise<void> =>
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
        try {
          const parts = params.prompt.flatMap((b) => (b.type === "text" ? [b.text] : []));
          const said = options.reply({
            prompt: parts.join("\n"),
            parts,
            sessionId,
            signal: stop.signal,
            session,
            update,
            ask: async (title, toolCall = {}) => {
              const { outcome } = await client.request(
                acp.methods.client.session.requestPermission,
                {
                  sessionId,
                  toolCall: { toolCallId: `ask-${String(++count)}`, title, ...toolCall },
                  options: [
                    { optionId: "yes", name: "Allow", kind: "allow_once" },
                    { optionId: "always", name: "Always allow", kind: "allow_always" },
                    { optionId: "no", name: "Deny", kind: "reject_once" },
                  ],
                },
              );
              return outcome.outcome === "selected" && outcome.optionId !== "no";
            },
          });
          if (typeof said === "object" && Symbol.asyncIterator in said) {
            for await (const text of said) {
              if (stop.signal.aborted) break;
              await say(text);
            }
          } else {
            const text = await said;
            if (!stop.signal.aborted) await say(text);
          }
          return { stopReason: stop.signal.aborted ? "cancelled" : "end_turn" };
        } catch (e) {
          if (stop.signal.aborted) return { stopReason: "cancelled" };
          const { code, data } = e as { code?: unknown; data?: unknown };
          throw new acp.RequestError(
            typeof code === "number" ? code : -32603,
            e instanceof Error ? e.message : String(e),
            data,
          );
        } finally {
          running.delete(sessionId);
        }
      });
    const up = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
    const down = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
    const conn = app.connect({ readable: up.readable, writable: down.writable });
    crash = () => {
      open.clear();
      for (const s of running.values()) s.abort();
      conn.close();
      void down.writable.abort().catch(() => undefined);
    };
    return {
      stream: { readable: down.readable, writable: up.writable },
      version: "1.0.0",
      stop: crash,
    };
  };

  return {
    id: (options.id ?? "scripted") as Id,
    name: options.name ?? "Scripted",
    launch,
    strict: {
      noTools: {},
      readOnly: { meta: {}, mode: "ask" },
      noPersonalSettings: {},
      noSaving: {},
      noThinking: () => ({}),
    },
    ...options.definition,
    requests,
    crash: () => {
      crash();
    },
    forget: () => {
      open.clear();
    },
  };
}
