# Security

## Reporting a vulnerability

Please report it privately, through
[GitHub's private vulnerability reporting](https://github.com/HeyAnurAI/agents/security/advisories/new),
not in a public issue. Say what it affects, how to reproduce it, and what it lets someone do.

## Supported versions

Fixes go into the latest release, the only supported version.

## What the library guards, and what it doesn't

- An agent runs as the person, with whatever they can reach. The library is not a sandbox.
- A permission request is refused unless your app allows it. An agent asks only what its own
  settings and mode make it ask.
- The team's tool server listens on 127.0.0.1, needs a key made for each session, and refuses web
  pages and names pointed at it from outside. The agent is given that key, so whatever the agent
  runs can use it: it reaches only that session's own teammates.
- Only calls to that server skip your permission function. They are known by its random name, in
  fields the agent's program fills in, never by a title or a command's text.
