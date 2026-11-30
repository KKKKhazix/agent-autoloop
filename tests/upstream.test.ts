// Prevents a dead upstream model from being retried for hours: a round that ended on 503/no-channel/risk-guard is held
// for a short cooldown, while a turn that is still running, a normal task failure, and a quota's own reset time are left
// alone.
import test from "node:test";
import assert from "node:assert/strict";
import { isUpstreamDown, withUpstreamCooldown, UPSTREAM_COOLDOWN_MS } from "../worker/upstream.ts";

const at = Date.parse("2026-11-29T16:19:00.000Z");

test("a finished 503 no-available-parent reading is held for the cooldown", () => {
  const reading = withUpstreamCooldown(
    {
      error: "API Error: 503 requested model has no available parent in this Key's group",
      finished: true,
    },
    1,
    at,
  );
  assert.equal(reading.limitedUntil, new Date(at + UPSTREAM_COOLDOWN_MS).toISOString());
});

test("a running turn's transient error and a normal task failure get no cooldown", () => {
  assert.equal(withUpstreamCooldown({ error: "503 no available parent" }, null, at).limitedUntil, undefined);
  assert.equal(
    withUpstreamCooldown({ error: "测试失败：期望 1，实际 2", finished: true }, 1, at).limitedUntil,
    undefined,
  );
});

test("a quota's own reset time is kept instead of being shortened to the cooldown", () => {
  const reading = withUpstreamCooldown(
    { error: "You've hit your 5-hour limit", limitedUntil: "2026-11-09T05:50:00.000Z" },
    1,
    at,
  );
  assert.equal(reading.limitedUntil, "2026-11-09T05:50:00.000Z");
});

test("risk guard, missing channel, and upstream gateway failures are recognized", () => {
  assert.equal(isUpstreamDown("500 key `sk-xxx` is braked by risk guard (key_refusal_fast)"), true);
  assert.equal(isUpstreamDown("503 当前分组 default 下对于模型 sonnet 无可用渠道"), true);
  assert.equal(isUpstreamDown("503 upstream gateway unavailable"), true);
  assert.equal(isUpstreamDown("测试失败：期望 1，实际 2"), false);
});
