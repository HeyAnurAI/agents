/**
 * A small MCP server on this computer, for the tools this library gives a session. It
 * listens on 127.0.0.1 alone; a call needs the key its session was given. @internal
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Tool = { name: string; description: string; inputSchema: object; annotations?: object };

export type ToolSet = {
  instructions: string;
  tools: readonly Tool[];
  /** The agent asked what tools there are: it has found the server. */
  listed(): void;
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; error?: boolean }>;
};

const MAX_BODY = 4 * 1024 * 1024;
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/** Keys are looked up by hash, so how long a wrong one takes says nothing about a right one. */
const hash = (key: string): string => createHash("sha256").update(key).digest("hex");

type Rpc = { id?: string | number | null; method?: string; params?: Record<string, unknown> };

export class LoopbackMcp {
  readonly #sets = new Map<string, ToolSet>();
  #server: Server | null = null;
  #starting: Promise<void> | null = null;
  #port = 0;

  /** Listening, once this resolves: started by the first to ask. */
  start(): Promise<void> {
    this.#starting ??= this.#start().catch((e: unknown) => {
      this.#starting = null;
      throw e;
    });
    return this.#starting;
  }

  async #start(): Promise<void> {
    const server = createServer((req, res) => {
      this.#handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    // Its agents keep the app running, not this.
    server.unref();
    this.#port = (server.address() as AddressInfo).port;
    this.#server = server;
  }

  /** Where a session reaches these tools, until `remove`. */
  add(set: ToolSet): { url: string; headers: Record<string, string>; remove: () => void } {
    const key = randomBytes(32).toString("base64url");
    this.#sets.set(hash(key), set);
    return {
      url: `http://127.0.0.1:${String(this.#port)}/mcp`,
      headers: { Authorization: `Bearer ${key}` },
      remove: () => this.#sets.delete(hash(key)),
    };
  }

  close(): void {
    this.#sets.clear();
    this.#server?.close();
    this.#server?.closeAllConnections();
    this.#server = null;
    this.#starting = null;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const refuse = (status: number): void => {
      res.writeHead(status, { connection: "close" }).end();
    };
    // A web page has an Origin, and a name pointed at this computer has another Host.
    if (
      req.headers.origin !== undefined ||
      req.headers.host !== `127.0.0.1:${String(this.#port)}`
    ) {
      refuse(403);
      return;
    }
    const key = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    const set = this.#sets.get(hash(key));
    if (!set) {
      refuse(401);
      return;
    }
    if (req.method !== "POST") {
      refuse(405);
      return;
    }
    let size = 0;
    const parts: Buffer[] = [];
    for await (const part of req as AsyncIterable<Buffer>) {
      size += part.length;
      if (size > MAX_BODY) {
        refuse(413);
        return;
      }
      parts.push(part);
    }
    let m: Rpc | null;
    try {
      m = JSON.parse(Buffer.concat(parts).toString("utf8")) as Rpc | null;
    } catch {
      refuse(400);
      return;
    }
    if (typeof m !== "object" || m === null || Array.isArray(m)) {
      refuse(400);
      return;
    }
    if (m.id === undefined || m.id === null) {
      res.writeHead(202).end();
      return;
    }
    const answer = await this.#answer(set, m);
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...answer }));
  }

  async #answer(set: ToolSet, m: Rpc): Promise<object> {
    const p = m.params ?? {};
    switch (m.method) {
      case "initialize": {
        const asked = String(p.protocolVersion);
        return {
          result: {
            protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: "heyanurai-agents", version: "1" },
            instructions: set.instructions,
          },
        };
      }
      case "ping":
        return { result: {} };
      case "tools/list":
        set.listed();
        return { result: { tools: set.tools } };
      case "tools/call": {
        const args = p.arguments;
        const said = await set
          .call(
            String(p.name),
            typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {},
          )
          .catch((e: unknown) => ({
            text: e instanceof Error ? e.message : String(e),
            error: true,
          }));
        return {
          result: {
            content: [{ type: "text", text: said.text }],
            ...(said.error ? { isError: true } : {}),
          },
        };
      }
      default:
        return { error: { code: -32601, message: `No method ${String(m.method)}.` } };
    }
  }
}
