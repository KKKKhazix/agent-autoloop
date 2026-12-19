// Failure modes: a read-only route plugin answers without the owner's key or stays up after removal; an installed copy
// reaches back into engine source files and breaks outside the repository; cumulative totals or per-source event counts
// drift from /v1/state after retries, merged runs, or restarts; the plugin falls back to full-table GROUP BY or COUNT(*).
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { PluginRoute } from "../host/plugins.ts";
import summaryPlugin from "../plugins/summary/route.ts";
import { at, setup } from "./helpers.ts";

const home = setup("summary-plugin");
const { serve } = await import("../host/http.ts");
const hub = await import("./hub.ts");

// The shipped plugin must satisfy the host's route contract and also run from an installed folder without engine imports.
const typedRoute: PluginRoute = summaryPlugin;
const installed = join(home, "plugins", "standalone-summary");
mkdirSync(installed, { recursive: true });
cpSync(join(import.meta.dirname, "../plugins/summary/route.ts"), join(installed, "route.ts"));

const keys = {
  owner: hub.addKey("owner", "owner"),
  worker: hub.addKey("worker", "w1"),
};
const server = serve(0, "127.0.0.1", { commit: "test" });
let base = "";
before(async () => {
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

async function get(path: string, key = keys.owner) {
  const response = await fetch(`${base}${path}`, key ? { headers: { authorization: `Bearer ${key}` } } : {});
  return { status: response.status, json: await response.json() };
}

const zeroUsage = () => ({ input: 0, output: 0, cost: 0 });

function seed(now: number) {
  hub.ingest("app", { id: `s:${now}:1`, type: "feedback.new", subject: "#1" }, now);
  hub.ingest("app", { id: `s:${now}:2`, type: "feedback.new", subject: "#2" }, now);
  hub.ingest("ops", { id: `s:${now}:3`, type: "alert.raised", subject: "#cpu" }, now);

  const first = hub.claimNext("w1", `c:${now}:1`, now)!;
  hub.finish(
    first.run,
    first.token,
    { outcome: "done", usage: { input: 100, output: 20, cached: 5, cost: 0.25 } },
    now + 1,
  );

  const second = hub.claimNext("w1", `c:${now}:2`, now + 2)!;
  hub.finish(second.run, second.token, { outcome: "failed", error: "quota", usage: { input: 40, output: 5 } }, now + 3);
  hub.execute("tick", [], now + 10 * 60_000);
  const retried = hub.claimNext("w1", `c:${now}:3`, now + 11 * 60_000)!;
  assert.equal(retried.run, second.run, "a failed attempt is retried on the same run");
  hub.finish(
    retried.run,
    retried.token,
    { outcome: "done", usage: { input: 60, output: 10, cost: 0.1 } },
    now + 12 * 60_000,
  );

  const third = hub.claimNext("w2", `c:${now}:4`, now + 13 * 60_000)!;
  hub.finish(third.run, third.token, { outcome: "nothing", usage: { input: 10 } }, now + 14 * 60_000);
}

test("read-only plugin routes require the owner's key and return 404 when absent", async () => {
  assert.equal((await get("/v1/plugins/summary", "")).status, 401);
  assert.equal((await get("/v1/plugins/summary", keys.worker)).status, 401);
  assert.equal((await get("/v1/plugins/missing-plugin")).status, 404);
});

test("standalone summary plugin matches /v1/state across runs, retries, pauses and incremental reads", async () => {
  const t0 = Date.now() - 3600_000;
  seed(t0);
  hub.ingest("ops", { id: "paused:1", type: "alert.raised", subject: "#disk" }, t0 + 30 * 60_000);
  hub.execute("pauseRule", ["告警", "owner", "downstream", null], t0 + 31 * 60_000);
  hub.ingest("ops", { id: "paused:2", type: "alert.raised", subject: "#disk2" }, t0 + 32 * 60_000);

  hub.createCard(
    {
      key: "summary:ask",
      kind: "ask",
      title: "确认摘要",
      text: "测试卡片",
      options: ["好"],
      recommend: 0,
      rule: "意见",
      lane: "#1",
    },
    t0 + 33 * 60_000,
  );
  const first = await get("/v1/plugins/standalone-summary");
  assert.equal(first.status, 200);
  assert.equal(first.json.version, 1);
  const state = (await get("/v1/state")).json;
  assert.equal(state.totals.attention >= 0, true);
  assert.deepEqual({ ...first.json.totals, attention: 0 }, { ...state.totals, attention: 0 });
  assert.equal(first.json.cards.length > 0, true);
  assert.deepEqual(first.json.spending, state.spending);
  assert.deepEqual(first.json.rules, state.lines);
  assert.deepEqual(first.json.agents, state.agents);
  assert.deepEqual(first.json.channels, state.channels);
  assert.deepEqual(first.json.sources, state.sources);
  assert.deepEqual(first.json.pauses, state.pauses);
  assert.deepEqual(first.json.skipped, state.skipped);
  const mergedRuns = new Map<number, unknown>();
  for (const run of [...state.runs, ...first.json.activeRuns, ...first.json.recentRuns] as { id: number }[]) {
    mergedRuns.set(run.id, run);
  }
  assert.deepEqual([...mergedRuns.values()], state.runs);
  assert.equal(first.json.hasMore, state.hasMore);
  assert.equal(first.json.nextBefore, state.nextBefore);

  const cache = JSON.parse(readFileSync(join(home, "state", "summary.json"), "utf8"));
  assert.equal(cache.seq, first.json.seq);

  // More facts arrive: only the delta is replayed, and the checkpoint advances.
  const t1 = t0 + 40 * 60_000;
  hub.ingest("app", { id: "later:1", type: "feedback.new", subject: "#later" }, t1);
  const job = hub.claimNext("w1", "later-claim", t1)!;
  hub.finish(job.run, job.token, { outcome: "done", usage: { input: 7, output: 3 } }, t1 + 1000);
  const second = await get("/v1/plugins/standalone-summary");
  const state2 = (await get("/v1/state")).json;
  assert.deepEqual({ ...second.json.totals, attention: 0 }, { ...state2.totals, attention: 0 });
  assert.deepEqual(second.json.sources, state2.sources);
  assert.ok(second.json.seq >= first.json.seq && second.json.seq <= state2.seq);
  assert.equal(JSON.parse(readFileSync(join(home, "state", "summary.json"), "utf8")).seq, state2.seq);
});

test("the summary plugin answers from the log delta and active indexes without GROUP BY or COUNT(*)", async () => {
  hub.ingest("app", { id: "delta-only", type: "nobody.takes", subject: "#delta" }, at(60 * 24 + 50));
  const seenSql: string[] = [];
  const result = await typedRoute({
    home,
    now: () => at(60 * 24 + 50),
    all: (sql, params) => {
      seenSql.push(sql);
      assert.doesNotMatch(sql, /GROUP\s+BY|COUNT\s*\(/i, `full-table aggregate leaked into summary: ${sql}`);
      return hub.all(sql, params);
    },
    snapshot: (read) => hub.snapshot(read),
    rules: () => hub.rules,
    cardView: (card) => hub.view(card),
    runView: (run, tags) => hub.runView(run, hub.all, tags),
    spending: (now, timezone) => hub.spendingOf(hub.all, now, timezone),
    readSummaryBase: (now, cumulative) =>
      hub.snapshot(() =>
        hub.summaryStateOf(
          now,
          hub.rules,
          { all: hub.all, view: hub.view, blocked: hub.blocked, unrouted: hub.unrouted },
          cumulative,
        ),
      ),
  });
  assert.equal((result as { totals: { done: number } }).totals.done, hub.stateOf().totals.done);
  assert.ok(
    seenSql.some((sql) => sql.includes("FROM facts WHERE seq >")),
    "reads the fact log from the checkpoint",
  );
});
