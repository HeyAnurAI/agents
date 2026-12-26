/** The scripted agent as a program of its own, speaking ACP on stdin and stdout. */
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { scriptedAgent } from "../../src/testing/index.ts";

if (process.argv.includes("--version")) {
  console.log("fixture 1.2.3");
  process.exit(0);
}
if (process.argv.includes("login")) {
  console.log("Open https://example.com/login?code=1 to sign in");
  process.exit(process.env.FIXTURE_LOGIN_FAILS ? 1 : 0);
}
const signIn = process.env.FIXTURE_SIGN_IN;
const agent = scriptedAgent({
  authMethods: signIn
    ? [{ type: "terminal", id: "own", name: "Own", args: JSON.parse(signIn) as string[] }]
    : [],
  reply: ({ prompt }) => {
    if (prompt === "crash") {
      console.error("out of memory");
      process.exit(7);
    }
    if (prompt.startsWith("env ")) return process.env[prompt.slice(4)] ?? "(unset)";
    return `heard: ${prompt}`;
  },
});
const launch = await agent.launch();
if (!("stream" in launch)) throw new Error("It has a stream.");
const out = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
void out.readable.pipeTo(launch.stream.writable);
await launch.stream.readable.pipeTo(out.writable);
