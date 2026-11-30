// Prevents a model outage from being treated as one agent's problem: every agent on that model is held, and after the
// cooldown only one probe run goes out; a failed probe re-arms the hold instead of releasing the rest.
import assert from "node:assert/strict";
import { test } from "node:test";
import { at, setup } from "./helpers.ts";

setup("model-limit", "rules.model-limit.fixture.json");
const { execute, ingest, claimNext, heartbeat, finish, stateOf } = await import("./hub.ts");
const { run } = await import("./storage.ts");

const clean = () => {
  for (const table of ["run_events", "runs", "events", "seen", "cards", "deliveries", "timers", "schedules", "limits"])
    run(`DELETE FROM ${table}`);
};
const limited = (until: number) => ({
  outcome: "failed",
  error: "API Error: 503 requested model has no available parent in this Key's group",
  limitedUntil: new Date(until).toISOString(),
});
const event = (type: string, subject: string, now: number) => ingest("app", { id: subject, type, subject }, now);
const held = (id: string, now: number) => stateOf(now).agents.find((agent: any) => agent.id === id)?.limited ?? null;

test("a model outage holds every agent on that model, and one probe releases the rest", () => {
  clean();
  for (const worker of ["w1", "w2", "w3"]) heartbeat(worker, [], at(0));
  event("one.new", "#1", at(0));
  event("two.new", "#2", at(0));
  event("three.new", "#3", at(0));

  const first = claimNext("w1", "c1", at(1))!;
  const second = claimNext("w2", "c2", at(1))!;
  const third = claimNext("w3", "c3", at(1))!;
  assert.deepEqual([first.agent.id, second.agent.id, third.agent.id], ["a1", "a2", "a3"]);

  finish(first.run, first.token, limited(at(60)), at(2));
  assert.ok(held("a1", at(3)), "the agent that hit the outage is held");
  assert.ok(held("a2", at(3)), "the other agent on the same model is held too");
  assert.equal(held("a3", at(3)), null, "an agent on another model is untouched");
  assert.equal(claimNext("w2", "c2b", at(4)), null, "the other agent's new work waits");
  event("two.new", "#4", at(4));

  // A different model can still run while the shared one is down.
  finish(third.run, third.token, { outcome: "done", summary: "ok" }, at(4));

  // The cooldown ends: one run goes out as the probe, and the rest stay held until it reports.
  const probe = claimNext("w1", "probe", at(61))!;
  assert.equal(probe.agent.id, "a1");
  assert.equal(claimNext("w2", "c2c", at(61)), null, "only one probe goes out");
  finish(probe.run, probe.token, { outcome: "done", summary: "back" }, at(62));
  assert.equal(held("a1", at(63)), null, "a successful probe lifts the model hold");
  assert.equal(held("a2", at(63)), null);
  const rest = claimNext("w2", "rest", at(63))!;
  assert.equal(rest.agent.id, "a2");
});

test("a failed probe re-arms the model hold instead of releasing the rest", () => {
  clean();
  for (const worker of ["w1", "w2"]) heartbeat(worker, [], at(0));
  event("one.new", "#1", at(0));
  event("two.new", "#2", at(0));
  event("two.new", "#4", at(0));
  const first = claimNext("w1", "c1", at(1))!;
  claimNext("w2", "c2", at(1));
  finish(first.run, first.token, limited(at(60)), at(2));
  const probe = claimNext("w1", "probe", at(61))!;
  finish(probe.run, probe.token, limited(at(120)), at(62));
  assert.ok(held("a1", at(63)), "the failed probe re-arms the hold");
  assert.ok(held("a2", at(63)));
  assert.equal(claimNext("w2", "c2b", at(63)), null, "the queued work waits for the new cooldown");
});
