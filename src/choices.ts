/** An agent's models, modes and efforts, read from ACP's session config options. */
import { AgentError } from "./errors.ts";
import type { Choice, Picks, Raw } from "./types.ts";

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function valuesOf(options: unknown): Choice["values"] {
  if (!Array.isArray(options)) return [];
  return (options as (Raw | null)[]).flatMap((o) => {
    if (typeof o !== "object" || o === null) return [];
    // Values may come in groups, each with a name of its own.
    if (Array.isArray(o.options)) return valuesOf(o.options);
    const value = str(o.value);
    return value === null
      ? []
      : [{ value, name: str(o.name) ?? value, description: str(o.description), raw: o }];
  });
}

/** `models`: the only ones to offer, where the agent's own list says which it can run. */
export function choicesOf(raw: unknown, models: readonly string[] | null = null): Choice[] {
  if (!Array.isArray(raw)) return [];
  return (raw as (Raw | null)[]).flatMap((o) => {
    if (typeof o !== "object" || o === null) return [];
    const id = str(o.id);
    const toggle = o.type === "boolean";
    const current = toggle ? String(o.currentValue === true) : str(o.currentValue);
    if (id === null || current === null) return [];
    const category = str(o.category);
    const values = toggle
      ? ["true", "false"].map((v) => ({
          value: v,
          name: v === "true" ? "On" : "Off",
          description: null,
          raw: {},
        }))
      : valuesOf(o.options);
    return [
      {
        id,
        name: str(o.name) ?? id,
        category,
        current,
        values:
          category === "model" && models?.length
            ? values.filter((v) => models.includes(v.value))
            : values,
        raw: o,
      },
    ];
  });
}

const CATEGORY: Record<string, string> = {
  model: "model",
  effort: "thought_level",
  mode: "mode",
};

export const choiceFor = (choices: readonly Choice[], name: string): Choice | undefined =>
  choices.find((c) => c.category === (CATEGORY[name] ?? name)) ??
  choices.find((c) => c.id === name);

/** A model menu of one at most: an agent with `lateModels` hasn't listed them yet. */
export const modelsPending = (choices: readonly Choice[]): boolean => {
  const model = choiceFor(choices, "model");
  return !!model && model.values.length <= 1;
};

/** `next`, keeping the models known before where an agent with `lateModels` now names one alone. */
export function keepModels(before: readonly Choice[], next: readonly Choice[]): readonly Choice[] {
  const known = choiceFor(before, "model");
  if (!known || known.values.length <= 1 || !modelsPending(next)) return next;
  return next.map((c) => (c.category === "model" ? { ...c, values: known.values } : c));
}

/** Picks in the order to set them: the model first, since it brings its own efforts. */
export const ordered = (picks: Picks): [string, string][] =>
  Object.entries(picks)
    .filter((p): p is [string, string] => p[1] !== undefined)
    .sort(([a], [b]) => Number(b === "model") - Number(a === "model"));

/** The choice a pick means, or an `AgentError`: naming what is offered, where the value isn't. */
export function picked(
  choices: readonly Choice[],
  name: string,
  value: string,
  agent: string,
): Choice {
  const choice = choiceFor(choices, name);
  if (!choice) throw new AgentError("unsupported", `${agent} offers no choice of "${name}" here.`);
  if (choice.current !== value && !choice.values.some((v) => v.value === value))
    throw new AgentError(
      "unsupported",
      `${agent} has no ${name} "${value}". It offers: ${choice.values.map((v) => v.value).join(", ")}.`,
    );
  return choice;
}
