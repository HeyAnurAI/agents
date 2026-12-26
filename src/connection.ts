/** One agent's running process, and the ACP connection to it. @internal */
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { AgentError } from "./errors.ts";
import { end, start, type AgentProcess } from "./process.ts";
import type { AgentDefinition, Launch, Raw } from "./types.ts";

/** A session's ears: its updates, in order, and the questions its agent asks. */
export type Sink = {
  update(update: Raw): void;
  permission(params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse>;
};

/** What the `Agents` hear of it, beside its sessions' own updates. */
type Heard = {
  notification: (method: string, params: unknown) => void;
  ended: (e: AgentError) => void;
};

export type SignInMethod = {
  id: string;
  name: string;
  description: string | null;
  /** Its own command's arguments; null when the agent signs in by itself, asked over ACP. */
  args: string[] | null;
};

/** How long a process may take to exit once its output has ended. */
const EXIT_MS = 2000;

/** Updates kept for a session the agent has named before its own answer did. */
const UNCLAIMED_SESSIONS = 16;
const UNCLAIMED_UPDATES = 100;

export class Connection {
  version: string | null = null;
  capabilities: acp.AgentCapabilities = {};
  signIns: SignInMethod[] = [];
  models: readonly string[] | null = null;
  /** Why it ended, once it has. */
  ended: AgentError | null = null;

  readonly #sinks = new Map<string, Sink>();
  readonly #unclaimed = new Map<string, Raw[]>();
  readonly #waiting = new Set<(e: AgentError) => void>();
  readonly #stop: () => Promise<void>;
  #conn!: acp.ClientConnection;

  readonly definition: AgentDefinition;
  readonly launch: Launch;
  readonly #heard: Heard;

  private constructor(
    definition: AgentDefinition,
    launch: Launch,
    stop: () => Promise<void>,
    heard: Heard,
  ) {
    this.definition = definition;
    this.launch = launch;
    this.#stop = stop;
    this.#heard = heard;
  }

  /** Start the agent and shake hands. Throws an `AgentError` when it can't. */
  static async start(
    definition: AgentDefinition,
    client: string,
    heard: Heard,
    /** Aborts, with an `AgentError`, to end it while it is still starting. */
    signal: AbortSignal,
    again = false,
  ): Promise<Connection> {
    const launch = await orAborted(Promise.resolve(definition.launch()), signal);
    let stream: acp.Stream;
    let child: AgentProcess | null = null;
    if ("stream" in launch) stream = launch.stream;
    else {
      child = start(launch.command, launch.args ?? [], launch.env);
      stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
    }
    const c = new Connection(
      definition,
      launch,
      async () => {
        if (child) await end(child);
        else if ("stream" in launch) launch.stop?.();
      },
      heard,
    );
    if (child) c.#watch(child);
    c.#conn = acp
      .client({ name: client })
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
        const sink = c.#sinks.get(params.sessionId);
        return sink?.permission(params) ?? { outcome: { outcome: "cancelled" as const } };
      })
      .connect(c.#tapped(stream));
    // A process says why as it exits, just after its output ends; one that lives on without
    // any is no use, and is ended.
    void c.#conn.closed.then(async () => {
      if (child) await new Promise((r) => setTimeout(r, EXIT_MS).unref());
      if (c.ended) return;
      c.#end(new AgentError("stopped", `${definition.name} stopped.`));
      await c.#stop();
    });
    const stop = (): void => {
      c.#quiet();
      c.#end(signal.reason as AgentError);
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      const init = (await c.ask("initialize", {
        protocolVersion: acp.PROTOCOL_VERSION,
        // No files or terminal of the app's: the agent uses its own tools.
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          auth: { terminal: true },
          session: { compaction: {} },
          ...(definition.clientMeta ? { _meta: definition.clientMeta } : {}),
        },
      })) as acp.InitializeResponse;
      c.capabilities = init.agentCapabilities ?? {};
      c.version = launch.version ?? init.agentInfo?.version ?? null;
      c.signIns = (init.authMethods ?? []).map((m) => ({
        id: m.id,
        name: m.name,
        description: m.description ?? null,
        args: "type" in m ? (m.args ?? []) : null,
      }));
      const ready = definition.ready?.(c.ask);
      if (ready && (await orAborted(ready, signal)) === "again") {
        if (again)
          throw new AgentError("failed", `${definition.name} asked to be started again, twice.`);
        c.#quiet();
        await c.#stop();
        return await Connection.start(definition, client, heard, signal, true);
      }
      // A failure only means its choices are shown as it gives them.
      c.models = (await definition.models?.(c.ask).catch(() => null)) ?? null;
      return c;
    } catch (e) {
      const why = c.ended ?? e;
      c.#quiet();
      await c.#stop();
      throw why;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  #silent = false;
  /** From here on its end is this library's doing, and no news. */
  #quiet(): void {
    this.#silent = true;
  }

  #watch(child: AgentProcess): void {
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    // Written to as it ends: its exit says so.
    child.stdin.on("error", () => undefined);
    const name = this.definition.name;
    child.on("error", (e) => {
      this.#end(new AgentError("failed", `${name} didn't start: ${e.message}`, { cause: e }));
    });
    child.on("exit", (code, signal) => {
      const last = stderr.trim().split("\n").at(-1) ?? "";
      const how = code === null ? String(signal) : `exit ${String(code)}`;
      this.#end(new AgentError("stopped", `${name} stopped (${how}).${last ? ` ${last}` : ""}`));
    });
  }

  /**
   * The agent's messages with its notifications taken out and handled here, each before the
   * next message is read. So a turn's last words are in before its end, and an update the
   * protocol library doesn't know yet still arrives.
   */
  #tapped(stream: acp.Stream): acp.Stream {
    const readable = stream.readable.pipeThrough(
      new TransformStream<acp.AnyMessage, acp.AnyMessage>({
        transform: (message, out) => {
          if (!("method" in message) || "id" in message || message.method.startsWith("$/"))
            out.enqueue(message);
          else
            try {
              this.#notified(message.method, message.params);
            } catch {
              // One message that can't be read mustn't end every session on this agent.
            }
        },
      }),
    );
    return { writable: stream.writable, readable };
  }

  #notified(method: string, params: unknown): void {
    if (method !== "session/update") {
      this.#heard.notification(method, params);
      return;
    }
    const { sessionId, update } = (params ?? {}) as { sessionId?: unknown; update?: unknown };
    if (typeof sessionId !== "string" || typeof update !== "object" || update === null) return;
    const sink = this.#sinks.get(sessionId);
    if (sink) {
      sink.update(update as Raw);
      return;
    }
    const kept = this.#unclaimed.get(sessionId) ?? [];
    kept.push(update as Raw);
    if (kept.length > UNCLAIMED_UPDATES) kept.shift();
    this.#unclaimed.set(sessionId, kept);
    if (this.#unclaimed.size > UNCLAIMED_SESSIONS)
      for (const oldest of this.#unclaimed.keys()) {
        this.#unclaimed.delete(oldest);
        break;
      }
  }

  /** Hear a session from now on; what it said before it was claimed comes back, to be read first. */
  claim(id: string, sink: Sink): Raw[] {
    this.#sinks.set(id, sink);
    const early = this.#unclaimed.get(id) ?? [];
    this.#unclaimed.delete(id);
    return early;
  }

  release(id: string): void {
    this.#sinks.delete(id);
  }

  /** Ask the agent something. Rejects at once if its process ends first. */
  readonly ask = (method: string, params: unknown = {}): Promise<unknown> => {
    if (this.ended) return Promise.reject(this.ended);
    return new Promise((resolve, reject) => {
      this.#waiting.add(reject);
      this.#conn.agent
        .request(method, params as Record<string, unknown>)
        .then(resolve, (e: unknown) => {
          // Cut off with its connection: rejected with the reason, once that is known.
          if (!this.#conn.signal.aborted || this.ended) reject(this.ended ?? (e as Error));
        })
        .finally(() => {
          if (!this.#conn.signal.aborted) this.#waiting.delete(reject);
        });
    });
  };

  tell(method: string, params: Raw): void {
    if (!this.ended) this.#conn.agent.notify(method, params).catch(() => undefined);
  }

  #end(e: AgentError): void {
    if (this.ended) return;
    this.ended = e;
    for (const reject of this.#waiting) reject(e);
    this.#waiting.clear();
    this.#sinks.clear();
    this.#unclaimed.clear();
    if (!this.#silent) this.#heard.ended(e);
  }

  async stop(why: AgentError): Promise<void> {
    this.#end(why);
    await this.#stop();
  }
}

function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (): void => {
      reject(signal.reason as Error);
    };
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", stop);
    });
  });
}
