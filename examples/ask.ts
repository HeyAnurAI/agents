/** Ask one agent one question: `node examples/ask.ts "What does this project do?"` */
import { Agents, claudeCode, codex, kiro } from "../src/index.ts";

const agents = new Agents({ agents: [claudeCode(), codex(), kiro()] });
try {
  const ready = (await agents.list()).find((a) => a.error === null);
  if (!ready) throw new Error("None of these agents is installed here.");
  console.log(`${ready.name} ${ready.version ?? ""}\n`);
  const session = await agents.open({ agent: ready.id });
  for await (const event of session.send(process.argv[2] ?? "What does this project do?"))
    if (event.type === "text") process.stdout.write(event.text);
  console.log();
} finally {
  await agents.close();
}
