// A model or channel that is down fails every round the same way, so retrying it with the ordinary backoff only burns
// time. This holds the agent for a cooldown through the same `limitedUntil` the kernel already uses for quota: queued
// work stays, the agent takes nothing new, and a successful manual run lifts it early.
import type { Reading } from "./agents.ts";

export const UPSTREAM_COOLDOWN_MS = 15 * 60_000;

const UPSTREAM_DOWN =
  /no available (?:parent|channel|node|model|provider)|无可用(?:渠道|节点|模型)|requested model.*?(?:not available|unavailable)|model.*?not found|braked by risk guard|key_refusal_fast|safeguards flagged|model_refusal|access to this model is restricted|\b503\b[^\n]{0,80}\b(?:model|channel|provider|upstream|gateway)\b/i;

export function isUpstreamDown(error: string): boolean {
  return UPSTREAM_DOWN.test(error);
}

/** A reading that ended on an upstream outage gets a cooldown; a turn still running may be reporting a transient error. */
export function withUpstreamCooldown(reading: Reading, code: number | null, now = Date.now()): Reading {
  if (reading.limitedUntil || !reading.error || !isUpstreamDown(reading.error)) return reading;
  if (code === null && !reading.finished) return reading;
  return { ...reading, limitedUntil: new Date(now + UPSTREAM_COOLDOWN_MS).toISOString() };
}
