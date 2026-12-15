// What's waiting for delivery, as events: each labelled item, with an id that stays the same until something changes.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "../../host/home.ts";
import { pagesTogether, readTogether } from "./github.ts";
import { hasLabel, unattendedFailure } from "./handoff.ts";
import { pendingEvents, receiptBlock } from "./input.ts";

// Every question goes out with the others it doesn't depend on: one at a time took over twenty seconds for four
// repositories, which each handed-over change then waited behind.
export async function poll(repo: string, dispatch = false) {
  const order = dispatch ? "&sort=created&direction=asc" : "";
  const labelled = async (label: string) => {
    const issues = await pagesTogether(repo, `issues?state=all&labels=${label}&per_page=100${order}`);
    const rows = await Promise.all(
      issues.map(async (issue) => {
        if (!issue.pull_request && issue.state !== "open") return null;
        const [events, pr] = await Promise.all([
          pagesTogether(repo, `issues/${issue.number}/events?per_page=100`),
          issue.pull_request ? readTogether(repo, `pulls/${issue.number}`) : null,
        ]);
        if (!dispatch && pr?.state === "closed" && !pr.merged_at) return null;
        const marked = events.filter((event) => event.event === "labeled" && event.label?.name === label).at(-1);
        return {
          number: issue.number as number,
          head: (pr?.head.sha ?? "") as string,
          // One item without a readable record must not hold up the others.
          labelEvent: (marked?.id ?? 0) as number,
          kind: pr ? "pull_request" : "issues",
        };
      }),
    );
    return rows.filter((row) => row !== null);
  };
  const unacknowledged = async () => {
    const issues = await pagesTogether(repo, "issues?state=all&labels=deliver-attended&per_page=100");
    const found = await Promise.all(
      issues.map(async (issue) => {
        if (!issue.pull_request || hasLabel(issue, "deliver")) return null;
        const pr = await readTogether(repo, `pulls/${issue.number}`);
        if (pr.state === "closed" && !pr.merged_at) return null;
        if (!hasLabel(pr, "deliver-attended") || hasLabel(pr, "deliver")) return null;
        const { statuses } = await readTogether(repo, `commits/${pr.head.sha}/status?per_page=100`);
        const failure = statuses.find((item: any) => item.context === "delivery");
        if (!unattendedFailure(pr.labels, failure)) return null;
        return {
          id: `${repo}#${issue.number}:unacknowledged:${failure.id}:${pr.head.sha}`,
          type: `${prefix}.unacknowledged`,
          subject: `${repo}#${issue.number}`,
          link: pr.html_url as string,
        };
      }),
    );
    return found.filter((event) => event !== null);
  };
  const prefix = `delivery.${repo.toLowerCase().replace("/", ".")}`;
  const [delivering, asking, unread] = await Promise.all([
    labelled("deliver"),
    labelled("ask-owner"),
    dispatch ? unacknowledged() : [],
  ]);
  const events = pendingEvents(repo, [...delivering, ...asking]);
  if (!dispatch) return events;
  const pending = events.map((event) => ({
    ...event,
    type: `${prefix}.${event.type === "pull_request.labeled" ? "pr" : "issue"}`,
  }));
  return [...pending, ...unread];
}

const LIMIT = 100;

function* interleave<T>(batches: T[][]) {
  for (let i = 0; batches.length; i++) {
    batches = batches.filter((batch) => i < batch.length);
    for (const batch of batches) yield batch[i];
  }
}

// Interleaving alone would still omit the same tail on every poll. Cycle through pages across
// invocations so even a lost receipt comes around again. The hub deduplicates by event id.
function selectPage<T>(repos: string[], batches: T[][]) {
  if (repos.length === 1) return { events: batches[0].slice(0, LIMIT) };
  const total = batches.reduce((n, batch) => n + batch.length, 0);
  if (total <= LIMIT) return { events: batches.flat() };

  const dir = join(HOME, "worker", "delivery-poll");
  const file = join(dir, createHash("sha256").update(JSON.stringify(repos)).digest("hex"));
  const pages = Math.ceil(total / LIMIT);
  let page = 0;
  try {
    const saved = Number(readFileSync(file, "utf8"));
    if (Number.isSafeInteger(saved) && saved >= 0 && saved < pages) page = saved;
  } catch {
    // First poll or a lost position: starting over is safe because event ids are stable.
  }
  const events = interleave(batches)
    .drop(page * LIMIT)
    .take(LIMIT)
    .toArray();
  const advance = () => {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        writeFileSync(tmp, String((page + 1) % pages), { mode: 0o600 });
        renameSync(tmp, file);
      } finally {
        rmSync(tmp, { force: true });
      }
    } catch {
      console.error("无法保存交付轮询进度，下轮可能重复这一页");
    }
  };
  return { events, advance };
}

if (import.meta.main) {
  const [, , first, ...rest] = process.argv;
  const dispatch = first === "--dispatch";
  const repos = dispatch ? rest : [first];
  if (!repos.length) throw new Error("请指定至少一个 owner/name 仓库");
  const results = await Promise.allSettled(repos.map((repo) => poll(repo, dispatch)));
  const batches = results.map((result, index) => {
    if (result.status === "fulfilled") return result.value;
    if (!dispatch) throw result.reason;
    console.error(`${repos[index]} 的交付标签暂时读不到，下轮再查`);
    return [];
  });
  const { events, advance } = selectPage(repos, batches);
  process.stdout.write(`看过了，${events.length} 件待处理\n${receiptBlock({ events })}\n`, (error) => {
    if (!error) advance?.();
  });
}
