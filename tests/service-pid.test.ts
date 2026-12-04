// Who a saved up.pid is allowed to name. Failure cases: a reused PID or another command is taken for this install's hub
// and stopped; an old numeric record cannot stop the process that wrote it, or trusts one that started after the file.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { processIdentitySync } from "../host/command.ts";

const home = mkdtempSync(join(tmpdir(), "agent-autoloop-service-pid-"));
process.env.AGENT_AUTOLOOP_HOME = home;
const { runningUp, stopUp } = await import("../host/service.ts");
const file = join(home, "up.pid");
const children: ChildProcess[] = [];
after(() => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true });
});

const start = (up = true) => {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)", ...(up ? ["agent-autoloop", "up"] : [])],
    { stdio: "ignore" },
  );
  children.push(child);
  assert.notEqual(child.pid, undefined);
  return child as ChildProcess & { pid: number };
};

test("a matching saved identity is found and stopped", async () => {
  const child = start();
  writeFileSync(file, JSON.stringify(processIdentitySync(child.pid)));
  assert.equal(runningUp(), child.pid);
  const ended = once(child, "exit");
  stopUp();
  await ended;
  assert.equal(runningUp(), null);
});

test("a reused identity or another command is never stopped", () => {
  const reused = start();
  const identity = processIdentitySync(reused.pid);
  writeFileSync(file, JSON.stringify({ ...identity, startedAt: identity.startedAt - 1_000 }));
  assert.equal(runningUp(), null);
  stopUp();
  assert.equal(reused.exitCode, null);

  const other = start(false);
  writeFileSync(file, JSON.stringify(processIdentitySync(other.pid)));
  assert.equal(runningUp(), null);
  stopUp();
  assert.equal(other.exitCode, null);

  writeFileSync(file, "{not json");
  assert.equal(runningUp(), null);
});

test("a legacy PID is trusted only when its process predates the file", async () => {
  const oldUp = start();
  processIdentitySync(oldUp.pid);
  writeFileSync(file, String(oldUp.pid));
  assert.equal(runningUp(), oldUp.pid);
  const ended = once(oldUp, "exit");
  stopUp();
  await ended;

  const reused = start();
  writeFileSync(file, String(reused.pid));
  const beforeItStarted = new Date(processIdentitySync(reused.pid).startedAt - 1_000);
  utimesSync(file, beforeItStarted, beforeItStarted);
  assert.equal(runningUp(), null);
  stopUp();
  assert.equal(reused.exitCode, null);
});
