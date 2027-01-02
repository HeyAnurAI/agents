# Contributing

```sh
pnpm install
pnpm test       # builds, type-checks, and runs every test on a scripted agent
pnpm lint       # builds, then ESLint with type information
pnpm test:real  # the same promises on the agents installed here; spends your own plan
pnpm eval       # how often each agent keeps them, over several runs; spends your own plan
```

A change to what an agent is sent, or to how its messages are read, runs `pnpm test:real` and
`pnpm eval` before it is merged. The description says which agents they ran on.

The public interface rarely changes: add an option to an options object, never a positional
argument. What only one agent does goes in that agent's definition (`src/builtin.ts`), never in
the session or the connection.

What belongs here: whatever an app that runs agents would want, whoever wrote it. What to do with
an agent, such as roles, workflows or prompts, is the app's.

## Upgrading packages

On a branch: `pnpm upgrade:list` shows what's newer, `pnpm upgrade:latest` updates everything but
TypeScript (it stays on 6 until typescript-eslint supports 7), and `pnpm upgrade:test` installs,
checks and tests. A newer adapter or ACP SDK also runs `pnpm test:real`.

## Releasing

From a clean `main` that's up to date, `pnpm release patch`, `minor` or `major` works out the next
version, tests it, dates the changelog's Unreleased section, and pushes the commit and its tag.
The tag's workflow (`.github/workflows/release.yml`) tests it again, publishes it to npm, and makes
its GitHub Release. Before 1.0, a minor release may break what came before.

## Reporting

Bugs and ideas go in [issues](https://github.com/HeyAnurAI/agents/issues); security issues are
reported privately (see [SECURITY.md](SECURITY.md)).
