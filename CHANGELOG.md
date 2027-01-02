# Changelog

What changed in each release. The project follows [semantic versioning](https://semver.org);
before 1.0, a minor release may change the interface, and says how here.

## Unreleased

## 0.3.0 (2027-01-02)

### Added

- The commands and skills an agent offers: `session.commands`, a `commands` event when they change, and
  `agents.commands("codex", { cwd })` for a menu before any session. They used to arrive as `other`.
- `session.run("review", { input, context })` runs one in the agent's own way, with what the agent
  should know for it kept apart from its input.

## 0.2.0 (2026-12-26)

### Added

- `open({ save: false })` keeps a session out of its agent's history: nothing of it is written to
  disk, and it can't be resumed. Claude Code and Codex. Its team saves nothing either.
- `open({ thinking: "off" })` has Claude Code answer without thinking first, on Haiku 4.5.
- `open({ tools: "read" })` lets an agent read and search the files in its folder and nothing else: no
  writing, commands or web, and nothing outside the folder. Claude Code.
- `send(message, { json: schema })` gives the answer as `result.json`, checked against a JSON Schema,
  with any agent. One that doesn't match is sent back once.
- The README says what an agent keeps on disk, and what Claude Code tells the model about the person.

## 0.1.1 (2026-12-26)

### Fixed

- An agent that lists its models late (Kiro) no longer loses the list when it then names one alone.

## 0.1.0 (2026-12-26)

The first version: run Claude Code, Codex, Kiro, Grok, Copilot, OpenCode, Antigravity or any agent
that speaks ACP through one interface, with sessions, permissions, models, sign-in and teams.
