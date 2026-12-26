export type AgentErrorCode =
  /** The agent's program isn't on this computer. */
  | "not-installed"
  /** It is installed, in a version this library can't run. */
  | "too-old"
  /** The npm package that speaks ACP for the agent isn't installed. */
  | "adapter-missing"
  | "sign-in-required"
  /** The person's plan is used up; `resetsAt` says until when, if the agent did. */
  | "usage-limit"
  /** Asked for JSON of a shape, the agent twice answered something else. */
  | "invalid-answer"
  /** The session to continue couldn't be opened. Nothing was sent. */
  | "resume-failed"
  /** The agent can't do what was asked of it, such as running with no tools. */
  | "unsupported"
  /** A turn is running in the session already. */
  | "busy"
  /** The agent's process ended. */
  | "stopped"
  /** The session, or the whole `Agents`, was closed by the app. */
  | "closed"
  | "failed";

/** Everything this library throws: a sentence for a person, and a `code` for the app. */
export class AgentError extends Error {
  override readonly name = "AgentError";
  readonly code: AgentErrorCode;
  /** When a used-up plan can be used again, as an ISO date. */
  readonly resetsAt: string | null;

  constructor(
    code: AgentErrorCode,
    message: string,
    more: { cause?: unknown; resetsAt?: string | null } = {},
  ) {
    super(message, more.cause === undefined ? undefined : { cause: more.cause });
    this.code = code;
    this.resetsAt = more.resetsAt ?? null;
  }
}

/** ACP's own error numbers. */
const AUTH_REQUIRED = -32000;
const NOT_FOUND = -32002;
const QUOTA = -32003;

const codeOf = (e: unknown): unknown =>
  typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;

/** The agent no longer has the session a request named. */
export const sessionGone = (e: unknown): boolean => codeOf(e) === NOT_FOUND;

/** What an agent answered with, as an `AgentError`. */
export function agentError(
  e: unknown,
  fallback: "failed" | "resume-failed" = "failed",
): AgentError {
  if (e instanceof AgentError) return e;
  const message = e instanceof Error ? e.message : String(e);
  const data = (e as { data?: { resetsAt?: unknown; message?: unknown } } | null)?.data;
  if (codeOf(e) === AUTH_REQUIRED)
    return new AgentError("sign-in-required", "The agent isn't signed in.", { cause: e });
  if (codeOf(e) === QUOTA || /usage limit has been reached/i.test(message)) {
    const at = data?.resetsAt;
    return new AgentError("usage-limit", "The agent's usage limit is reached.", {
      cause: e,
      resetsAt: typeof at === "string" && !Number.isNaN(Date.parse(at)) ? at : null,
    });
  }
  // "Internal error" says nothing: agents put the reason in its data.
  const said = typeof data?.message === "string" ? data.message : null;
  return new AgentError(fallback, said && said !== message ? `${message}: ${said}` : message, {
    cause: e,
  });
}
