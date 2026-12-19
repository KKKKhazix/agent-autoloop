// Read-only state summary route: GET /v1/plugins/summary (owner key only).
// All-time run totals and per-source event counts come from replaying the append-only fact log once into a local
// checkpoint, then only the facts after that checkpoint. Live counts and the recent page use the hub's read indexes,
// so polling never runs a full-table GROUP BY or a per-source COUNT(*).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Usage = { input: number; output: number; cost: number };
type RuleCumulative = { done: number; nothing: number; usage: Usage };
type SummaryCumulative = {
  rules: Record<string, Record<string, RuleCumulative>>;
  sources: Record<string, number>;
};
type ActiveRun = { rule: string; agent: string; usage: Usage };
type FactChange = { table: string; key: string; row: Record<string, any> | null };
type Fact = { seq: number; changes: FactChange[] };
type Checkpoint = SummaryCumulative & { version: 1; seq: number };

const BATCH = 500;

type RouteContext = {
  home: string;
  now(): number;
  all<T>(sql: string, params?: (string | number | null)[]): T[];
  readSummaryBase(now: number, cumulative: SummaryCumulative): Record<string, unknown>;
};
const emptyUsage = (): Usage => ({ input: 0, output: 0, cost: 0 });
const parseUsage = (raw: string | null): Usage => {
  const parsed = raw ? JSON.parse(raw) : null;
  return {
    input: Number(parsed?.input) || 0,
    output: Number(parsed?.output) || 0,
    cost: Number(parsed?.cost) || 0,
  };
};

function bump(cache: SummaryCumulative, rule: string, agent: string, delta: Partial<RuleCumulative & Usage>) {
  const agents = (cache.rules[rule] ??= {});
  const entry = (agents[agent] ??= { done: 0, nothing: 0, usage: emptyUsage() });
  entry.done += delta.done ?? 0;
  entry.nothing += delta.nothing ?? 0;
  entry.usage.input += delta.input ?? 0;
  entry.usage.output += delta.output ?? 0;
  entry.usage.cost += delta.cost ?? 0;
}

function loadCheckpoint(file: string): Checkpoint {
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (
        parsed?.version === 1 &&
        Number.isSafeInteger(parsed.seq) &&
        parsed.seq >= 0 &&
        parsed.rules &&
        typeof parsed.rules === "object" &&
        parsed.sources &&
        typeof parsed.sources === "object"
      )
        return parsed as Checkpoint;
    }
  } catch {
    // A cut-short or outdated checkpoint is rebuilt from the log below.
  }
  return { version: 1, seq: 0, rules: {}, sources: {} };
}

function saveCheckpoint(file: string, cache: Checkpoint) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
  renameSync(tmp, file);
}

async function catchUp(context: RouteContext): Promise<SummaryCumulative> {
  const file = join(context.home, "state", "summary.json");
  const cache = loadCheckpoint(file);
  const latest = context.all<{ max: number | null }>("SELECT MAX(seq) AS max FROM facts")[0]?.max ?? 0;
  if (cache.seq > latest) {
    cache.seq = 0;
    cache.rules = {};
    cache.sources = {};
  }
  if (cache.seq === latest) return cache;

  // Active rows are the only ones that can still change state or be merged away; terminal rows are immutable.
  const active = new Map<string, ActiveRun>();
  for (const row of context.all<{ id: number; rule: string; agent: string; usage: string | null }>(
    "SELECT id, rule, agent, usage FROM runs WHERE state IN ('queued', 'claimed', 'unknown')",
  )) {
    active.set(String(row.id), { rule: row.rule, agent: row.agent, usage: parseUsage(row.usage) });
  }

  for (;;) {
    const rows = context.all<{ seq: number; fact: string }>(
      "SELECT seq, fact FROM facts WHERE seq > ? ORDER BY seq LIMIT ?",
      [cache.seq, BATCH],
    );
    for (const { seq, fact } of rows) {
      const parsed = JSON.parse(fact) as Fact;
      // A transaction can write the same row several times; evolve keeps only the final change per key.
      const pending = new Map<string, FactChange>();
      for (const change of parsed.changes) pending.set(`${change.table}:${change.key}`, change);
      for (const change of pending.values()) {
        if (change.table === "events" && change.row) {
          const source = String(change.row.source);
          cache.sources[source] = (cache.sources[source] ?? 0) + 1;
        } else if (change.table === "runs") {
          const prev = active.get(change.key);
          if (prev) {
            bump(cache, prev.rule, prev.agent, {
              input: -prev.usage.input,
              output: -prev.usage.output,
              cost: -prev.usage.cost,
            });
            active.delete(change.key);
          }
          const row = change.row;
          if (!row) continue;
          const usage = parseUsage(row.usage ?? null);
          if (row.state === "done" || row.state === "nothing")
            bump(cache, row.rule, row.agent, { [row.state]: 1, ...usage });
          else {
            bump(cache, row.rule, row.agent, usage);
            if (row.state === "queued" || row.state === "claimed" || row.state === "unknown")
              active.set(change.key, { rule: row.rule, agent: row.agent, usage });
          }
        }
      }
      cache.seq = seq;
    }
    if (rows.length < BATCH) break;
    // First-time indexing of a long log yields between batches so live requests keep flowing.
    await new Promise((resolve) => setImmediate(resolve));
  }
  saveCheckpoint(file, cache);
  return cache;
}

let inFlight: Promise<SummaryCumulative> | null = null;

export default async function summaryRoute(context: RouteContext) {
  inFlight ??= catchUp(context).finally(() => {
    inFlight = null;
  });
  const cumulative = await inFlight;
  return { version: 1, ...context.readSummaryBase(context.now(), cumulative) };
}
