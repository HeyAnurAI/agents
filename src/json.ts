/** Answers as JSON of a given shape: asked for in words, so any agent can, and checked here. @internal */
import { fromJSONSchema } from "zod";
import { AgentError } from "./errors.ts";
import type { Raw } from "./types.ts";

export type Shape = {
  /** What is added to the message. */
  ask: string;
  /** The answer's value, or what is wrong with it, for its agent to put right. */
  read: (text: string) => { value: unknown } | { wrong: string };
};

export function shapeOf(schema: Raw): Shape {
  let checker: ReturnType<typeof fromJSONSchema>;
  try {
    checker = fromJSONSchema(schema);
  } catch (e) {
    throw new AgentError("unsupported", `That JSON schema can't be checked: ${String(e)}`, {
      cause: e,
    });
  }
  return {
    ask:
      "Your last message must be only JSON that matches this JSON Schema, with nothing before " +
      `or after it:\n${JSON.stringify(schema)}`,
    read: (text) => {
      const value = parsed(text);
      if (value === undefined) return { wrong: "It isn't JSON." };
      const { error } = checker.safeParse(value);
      if (!error) return { value };
      return {
        wrong: error.issues
          .slice(0, 10)
          .map((i) => `${i.path.length > 0 ? i.path.join(".") : "The whole"}: ${i.message}`)
          .join("\n"),
      };
    },
  };
}

/** The JSON in a message: all of it, or fenced as code, or with words around it. */
function parsed(text: string): unknown {
  const whole = text.trim();
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n\s*```/.exec(whole)?.[1];
  const from = whole.search(/[[{]/);
  const to = Math.max(whole.lastIndexOf("}"), whole.lastIndexOf("]"));
  for (const part of [whole, fenced, from >= 0 ? whole.slice(from, to + 1) : undefined])
    if (part !== undefined)
      try {
        return JSON.parse(part);
      } catch {
        // The next way of reading it.
      }
  return undefined;
}
