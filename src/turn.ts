import type { AgentError } from "./errors.ts";
import type { SessionEvent, Usage } from "./types.ts";

export type TurnResult = {
  /** The agent's last message: its answer, after whatever it said while working. */
  text: string;
  /** Everything it said. */
  allText: string;
  /** "end_turn", "cancelled", "max_tokens", "max_turn_requests" or "refusal". */
  stopReason: string;
  /** The tokens the turn took, when the agent says. */
  usage: Usage | null;
  /**
   * The answer, checked against the `json` schema given to `send`. Null without one, or when the
   * turn ended before its answer, as `stopReason` says.
   */
  json: unknown;
};

/**
 * One message to an agent and what came of it. Read its events, await `result`, or both.
 * Events are kept for as long as the turn is, so each reader has them all from the start.
 */
export class Turn implements AsyncIterable<SessionEvent> {
  /** What the turn came to. Rejects with the `AgentError` its events end with. */
  readonly result: Promise<TurnResult>;
  readonly #control: TurnControl;

  /** @internal */
  constructor(control: TurnControl, result: Promise<TurnResult>) {
    this.#control = control;
    this.result = result;
    // Someone reading only the events has the failure there: unread here, it isn't a crash.
    result.catch(() => undefined);
  }

  /** Stop it: it ends as usual, with `stopReason: "cancelled"`. Again, or once over, does nothing. */
  cancel(): void {
    this.#control.cancel();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SessionEvent, void, undefined> {
    const c = this.#control;
    for (let i = 0; ;) {
      const event = c.events[i];
      if (event) {
        i++;
        yield event;
      } else if (c.over) {
        if (c.error) throw c.error;
        return;
      } else await c.more();
    }
  }
}

/** The session's side of a turn. @internal */
export class TurnControl {
  readonly turn: Turn;
  readonly events: SessionEvent[] = [];
  /** Aborts when the turn is cancelled or over: whatever was asked in it no longer matters. */
  readonly #ending = new AbortController();
  readonly signal = this.#ending.signal;
  /** Resolves once it is over, however it ended. */
  readonly settled: Promise<void>;
  error: AgentError | null = null;
  over = false;
  cancelled = false;
  /** Whether its message went to the agent. */
  sent = false;
  /** What cancelling does once the message is with the agent. */
  onCancel: (() => void) | null = null;

  #resolve!: (r: TurnResult) => void;
  #reject!: (e: AgentError) => void;
  #next = Promise.withResolvers<undefined>();
  #all = "";
  #last = "";
  #lastId: string | null = null;
  #broken = false;

  constructor(signal?: AbortSignal) {
    const result = new Promise<TurnResult>((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    this.settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.turn = new Turn(this, result);
    if (!signal) return;
    if (signal.aborted) this.cancelled = true;
    const stop = (): void => {
      this.cancel();
    };
    signal.addEventListener("abort", stop, { once: true });
    void this.settled.then(() => {
      signal.removeEventListener("abort", stop);
    });
  }

  /** `cancelled`, asked again after a wait: it may have changed meanwhile. */
  isCancelled(): boolean {
    return this.cancelled;
  }

  /** `work`, or null as soon as the turn is cancelled. */
  async unlessCancelled<T>(work: Promise<T>): Promise<T | null> {
    const stopped = new Promise<null>((resolve) => {
      this.signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    // Left behind by a cancel, it may still fail with no one listening.
    work.catch(() => undefined);
    return Promise.race([work, stopped]);
  }

  more(): Promise<undefined> {
    return this.#next.promise;
  }

  #wake(): void {
    const { resolve } = this.#next;
    this.#next = Promise.withResolvers();
    resolve(undefined);
  }

  /** The agent's last message so far. */
  get last(): string {
    return this.#last;
  }

  /** What it says next is a message of its own. */
  startAnother(): void {
    this.#broken = true;
    this.#last = "";
  }

  push(event: SessionEvent): void {
    if (this.over) return;
    if (event.type === "text") {
      // A new message: after a tool ran, or as the agent numbers them.
      const next = event.messageId !== null && event.messageId !== this.#lastId;
      if (this.#broken || (next && this.#lastId !== null)) this.#last = "";
      this.#broken = false;
      this.#lastId = event.messageId ?? this.#lastId;
      this.#last += event.text;
      this.#all += event.text;
    } else if (event.type === "tool") this.#broken = true;
    this.events.push(event);
    this.#wake();
  }

  cancel(): void {
    if (this.over || this.cancelled) return;
    this.cancelled = true;
    this.#ending.abort();
    this.onCancel?.();
  }

  end(stopReason: string, usage: Usage | null = null, json: unknown = null): void {
    if (this.over) return;
    this.over = true;
    this.#ending.abort();
    this.#resolve({ text: this.#last, allText: this.#all, stopReason, usage, json });
    this.#wake();
  }

  fail(error: AgentError): void {
    if (this.over) return;
    this.over = true;
    this.error = error;
    this.#ending.abort();
    this.#reject(error);
    this.#wake();
  }
}
