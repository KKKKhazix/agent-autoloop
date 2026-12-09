// Failure modes: the OpenAI-compatible runner doesn't pass the model's tool call to the filesystem, loses usage across
// tool turns, ignores a rule's model, sends the API key without the bearer prefix, or never reports a session as started;
// the adapter doesn't turn the runner's lines into a reading the worker can use.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import adapter from "../plugins/openai-compatible/agent.ts";

const root = path.resolve(import.meta.dirname, "..");
const work = mkdtempSync(path.join(tmpdir(), "agent-autoloop-api-"));
const home = path.join(work, "home");
const cwd = path.join(work, "project");
mkdirSync(home);
mkdirSync(cwd);
const contextFile = path.join(home, "context.json");
writeFileSync(contextFile, JSON.stringify({ events: [] }));

const requests: { authorization?: string; body: any }[] = [];
let calls = 0;
const server = createServer((request, response) => {
  let raw = "";
  request.on("data", (chunk) => (raw += chunk));
  request.on("end", () => {
    calls += 1;
    requests.push({ authorization: request.headers.authorization, body: JSON.parse(raw) });
    response.setHeader("content-type", "application/json");
    if (calls === 1) {
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "write_file", arguments: JSON.stringify({ path: "out.txt", content: "hello" }) },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: "完成" } }],
        usage: { prompt_tokens: 12, completion_tokens: 2 },
      }),
    );
  });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = (server.address() as AddressInfo).port;

after(() => {
  server.close();
  rmSync(work, { recursive: true, force: true });
});

test("the OpenAI-compatible agent writes the file the model asks for and reports text, usage and session", async () => {
  const turn = {
    prompt: "把 hello 写进 out.txt",
    session: "session-1",
    resume: null,
    cwd,
    model: "rule-model",
    access: "edit",
    contextFile,
    folder: home,
  };
  // The fake API runs in this process, so the child has to be awaited instead of blocking the event loop with spawnSync.
  const child = spawn(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      path.join(root, "plugins/openai-compatible/runner.ts"),
      JSON.stringify(turn),
    ],
    {
      env: {
        ...process.env,
        AGENT_AUTOLOOP_HOME: home,
        AUTOLOOP_API_KEY: "test-key",
        AUTOLOOP_API_BASE: `http://127.0.0.1:${port}/v1`,
        AUTOLOOP_API_MODEL: "env-model",
        AUTOLOOP_API_MAX_STEPS: "5",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const status = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve(null);
    }, 30_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  assert.equal(status, 0, stderr || stdout);
  const lines = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(lines.find((line) => line.started)?.session, "session-1");
  const final = lines.at(-1);
  assert.equal(final.text, "完成");
  assert.deepEqual(final.usage, { input: 22, output: 7, cached: 0 });
  assert.equal(readFileSync(path.join(cwd, "out.txt"), "utf8"), "hello");
  assert.equal(requests.length, 2);
  assert.equal(requests[0].authorization, "Bearer test-key");
  assert.equal(requests[0].body.model, "rule-model");
  assert.match(requests[0].body.messages.at(-1).content, /本轮资料/);
  assert.ok(requests[0].body.tools.some((tool: any) => tool.function.name === "write_file"));
  assert.ok(
    requests[1].body.messages.some((message: any) => message.role === "tool" && message.content.includes("已写入")),
  );
});

test("the adapter turns runner lines into the reading the worker waits for", () => {
  const reading = adapter.read(
    '{"session":"s","started":true}\n{"session":"s","text":"完成","usage":{"input":3,"output":2},"finished":true}\n',
    0,
    "",
  );
  assert.equal(reading.session, "s");
  assert.equal(reading.started, true);
  assert.equal(reading.finished, true);
  assert.equal(reading.text, "完成");
  assert.deepEqual(reading.usage, { input: 3, output: 2 });
});
