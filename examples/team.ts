/** Claude Code with Codex to ask for a second opinion: `node examples/team.ts "Your question"` */
import { createInterface } from "node:readline/promises";
import { Agents, claudeCode, codex } from "../src/index.ts";

const terminal = createInterface({ input: process.stdin, output: process.stdout });
const agents = new Agents({
  agents: [claudeCode(), codex()],
  permission: async ({ tool, teammate, signal }) => {
    const who = teammate ?? "The lead";
    const said = await terminal.question(`\n${who} wants to: ${tool.title}. Allow? (y/n) `, {
      signal,
    });
    return said.trim().toLowerCase() === "y" ? "allow" : "reject";
  },
});
try {
  const lead = await agents.open({
    agent: "claude-code",
    team: { critic: { agent: "codex", about: "Gives a second opinion and finds mistakes." } },
  });
  const ask = process.argv[2] ?? "What is the riskiest file here? Ask critic if it agrees.";
  for await (const event of lead.send(ask)) {
    if (event.type === "text") process.stdout.write(event.text);
    if (event.type === "teammate" && event.event.type === "asked")
      console.log(`\n→ ${event.name}: ${event.event.task}`);
    if (event.type === "teammate" && event.event.type === "answered")
      console.log(`\n← ${event.name}: ${event.event.text}\n`);
  }
} finally {
  terminal.close();
  await agents.close();
}
