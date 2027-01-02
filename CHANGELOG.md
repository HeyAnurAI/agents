# Changelog

What changed in each release. The project follows [semantic versioning](https://semver.org);
before 1.0, a minor release may change the interface, and says how here.

## Unreleased

## 0.5.0 (2027-01-02)

### Changed

- **The adapters for Claude Code and Codex come with this package**, in the versions it was tested
  with. Take `@agentclientprotocol/claude-agent-acp` and `@agentclientprotocol/codex-acp` out of your
  own dependencies, unless you use them yourself.

### Added

- `adapterFile("codex")` and `adapters`, for an app that is bundled into one file.
- The protocol's own types, as `acp`, for reading what comes as `raw`.

## 0.4.0 (2027-01-02)

### Changed

- **Needs Node 22.13 or newer**, or Electron or Bun of the same age; it was 22. cross-spawn 8, which
  starts the agents, asks for it.
- On Windows, a program whose path has a `^` or `%` in it fails with an error instead of being run.
- Tested with Claude Code's adapter 0.120.1.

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
