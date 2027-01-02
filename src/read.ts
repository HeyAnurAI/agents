/** ACP's session updates as this library's events. @internal */
import type { Command, Raw, SessionEvent, ToolCall, ToolStatus, Usage } from "./types.ts";

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

const object = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

/** `over` laid on `under`, objects inside them too. */
export function merge(under: Raw, over: Raw): Raw {
  const merged: Raw = { ...under };
  for (const [k, v] of Object.entries(over)) {
    const was = merged[k];
    merged[k] = object(was) && object(v) ? merge(was, v) : v;
  }
  return merged;
}

/** A tool call's messages so far as one: ACP sends only what changed. */
export function mergeCall(before: Raw | undefined, update: Raw): Raw {
  const merged: Raw = { ...before };
  for (const [k, v] of Object.entries(update)) if (v !== undefined && v !== null) merged[k] = v;
  if (object(before?._meta) && object(update._meta))
    merged._meta = merge(before._meta, update._meta);
  return merged;
}

const STATUSES: readonly string[] = ["pending", "in_progress", "completed", "failed"];

export function toolOf(call: Raw): ToolCall {
  const claude = (call._meta as { claudeCode?: { toolName?: unknown } } | undefined)?.claudeCode;
  return {
    id: str(call.toolCallId) ?? "",
    title: str(call.title) ?? "",
    kind: str(call.kind),
    status: (STATUSES.includes(String(call.status)) ? call.status : "pending") as ToolStatus,
    name: str(call.name) ?? str(claude?.toolName),
    input: call.rawInput ?? null,
    output: call.rawOutput ?? null,
    content: list(call.content),
    files: list(call.locations).flatMap((l) => str((l as Raw | null)?.path) ?? []),
  };
}

/** Every update but a tool call's and a change of choices, which the session keeps track of. */
export function eventOf(u: Raw): SessionEvent {
  switch (u.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const text = str((u.content as Raw | null | undefined)?.text);
      if (text === null) break;
      return u.sessionUpdate === "agent_thought_chunk"
        ? { type: "thought", text, raw: u }
        : { type: "text", text, messageId: str(u.messageId), raw: u };
    }
    case "plan":
      return {
        type: "plan",
        entries: list(u.entries).map((e) => {
          const { content, status, priority } = (e ?? {}) as Raw;
          return {
            content: str(content) ?? "",
            status: str(status) ?? "pending",
            priority: str(priority) ?? "medium",
          };
        }),
        raw: u,
      };
    case "usage_update":
      if (typeof u.used === "number" && typeof u.size === "number" && u.size > 0)
        return { type: "context", used: u.used, size: u.size, raw: u };
      break;
    case "compaction_update":
      return {
        type: "compaction",
        id: str(u.compactionId) ?? "",
        status:
          u.status === "completed"
            ? "completed"
            : u.status === "failed" || u.status === "cancelled"
              ? "failed"
              : "in_progress",
        raw: u,
      };
  }
  return { type: "other", raw: u };
}

/** The commands an agent lists, each once, by what runs it. */
export function commandsOf(
  listed: unknown,
  own: (command: Command) => Command | null = (c) => c,
): readonly Command[] {
  const commands = new Map<string, Command>();
  for (const raw of list(listed)) {
    if (!object(raw)) continue;
    // ACP names them without the slash; an agent that writes it means the same.
    const name = str(raw.name)?.replace(/^\//, "");
    if (!name) continue;
    const command = own({
      name,
      invoke: `/${name}`,
      description: str(raw.description) || null,
      hint: str((raw.input as Raw | null | undefined)?.hint) || null,
      kind: null,
      from: null,
      raw,
    });
    if (command && !commands.has(command.invoke)) commands.set(command.invoke, command);
  }
  return [...commands.values()];
}

/** A prompt's token counts. No stable part of ACP has them yet; agents send them all the same. */
export function usageOf(response: unknown): Usage | null {
  const u = (response as { usage?: Raw | null } | null)?.usage;
  if (!u) return null;
  const n = (k: string): number => (typeof u[k] === "number" ? u[k] : 0);
  return {
    input: n("inputTokens"),
    output: n("outputTokens"),
    cacheRead: n("cachedReadTokens"),
    cacheWrite: n("cachedWriteTokens"),
  };
}

export const addUsage = (a: Usage | null, b: Usage | null): Usage | null =>
  a && b
    ? {
        input: a.input + b.input,
        output: a.output + b.output,
        cacheRead: a.cacheRead + b.cacheRead,
        cacheWrite: a.cacheWrite + b.cacheWrite,
      }
    : (a ?? b);
