// An inventory must not follow links or expose names. A search must not count someone else's PRs or retry a refusal.
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { attemptHistory, publicPRs, skillsInventory } from "../cli/profile-sources.ts";

const root = mkdtempSync(join(tmpdir(), "profile-sources-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("skill candidates and attempts come only from top-level directory names", () => {
  const a = join(root, "skills-a");
  const b = join(root, "skills-b");
  const runs = join(root, "runs");
  for (const dir of [a, b, runs]) mkdirSync(dir);
  for (const name of ["private-backtest-1.0.1", "code-review", "daily-automation", ".hidden"]) mkdirSync(join(a, name));
  mkdirSync(join(b, "private-backtest-2.0.0"));
  mkdirSync(join(a, "code-review", "nested"));
  writeFileSync(join(a, "not-a-folder"), "");
  for (const name of ["17-1", "17-2", "20-3", "other"]) mkdirSync(join(runs, name));
  mkdirSync(join(runs, "17-1", "19-1"));
  writeFileSync(join(runs, "18-1"), "");
  for (const dir of [a, runs]) symlinkSync(b, join(dir, "99-1"), process.platform === "win32" ? "junction" : "dir");
  const skills = skillsInventory([a, b]);
  assert.match(skills.facts.join(" "), /3 个.*安装候选.*使用记录/);
  assert.match(skills.facts.join(" "), /研究与回测 1/);
  assert.doesNotMatch(JSON.stringify(skills), /private|review|hidden|nested/);
  assert.match(attemptHistory(runs).facts.join(" "), /2 轮.*3 次尝试.*后续尝试 2 次/);
});

test("an access denial stops the directory scan before the next root", (t) => {
  const opened = t.mock.method(fs, "opendirSync", () => {
    throw Object.assign(new Error("private"), { code: "EPERM" });
  });
  assert.throws(() => skillsInventory([root, join(root, "another")]), { code: "EPERM" });
  assert.equal(opened.mock.callCount(), 1);
});

const now = Date.parse("2026-12-12T12:00:00Z");
test("only distinct public PRs by this author count, by creation date and title prefix", async (t) => {
  const pr = {
    repository_url: "https://api.github.com/repos/example/private-name",
    user: { login: "Sample" },
    title: "fix(cli): private text",
    number: 1,
    created_at: "2026-12-01T00:00:00Z",
    state: "open",
    pull_request: { merged_at: null },
  };
  const closed = { ...pr, number: 2, title: "docs: private", created_at: "2026-10-01T00:00:00Z", state: "closed" };
  const merged = {
    ...closed,
    repository_url: "https://api.github.com/repos/example/another",
    created_at: "2026-01-01T00:00:00Z",
    pull_request: { merged_at: "2026-01-02T00:00:00Z" },
  };
  const request = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    const target = new URL(url);
    assert.equal(target.origin + target.pathname, "https://api.github.com/search/issues");
    assert.equal(target.searchParams.get("q"), "is:pr is:public author:sample");
    assert.equal(target.searchParams.get("per_page"), "100");
    assert.equal(target.searchParams.get("sort"), "created");
    assert.equal(target.searchParams.get("order"), "desc");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal);
    assert.equal(new Headers(options.headers).has("Authorization"), false);
    return Response.json({
      items: [
        pr,
        pr,
        closed,
        merged,
        { ...pr, number: 3, user: { login: "other" } },
        { ...pr, number: 4, repository: { private: true } },
        { ...pr, number: 5, pull_request: undefined },
      ],
    });
  });
  await assert.rejects(publicPRs("sample org:other", now));
  const result = await publicPRs("sample", now);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(result.matched, 3);
  const summary = result.facts.join(" ");
  assert.match(summary, /100.*3 个.*2 个仓库/);
  assert.match(summary, /30 天.*1 个.*90 天.*2 个/);
  assert.match(summary, /合并 1.*开放 1.*关闭 1/);
  assert.match(summary, /修复 1.*文档 2/);
  assert.doesNotMatch(JSON.stringify(result), /sample|private|example|github\.com/i);
  request.mock.mockImplementation(async () =>
    Response.json({ items: Array.from({ length: 101 }, (_, index) => ({ ...pr, number: index + 1 })) }),
  );
  assert.equal((await publicPRs("sample", now)).matched, 100);
});

test("the public search stops on denial, excessive data or network failure without retrying", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  await assert.rejects(publicPRs("sample", now), { code: "EACCES" });
  request.mock.mockImplementation(
    async () => new Response(JSON.stringify({ items: [], text: " ".repeat(4 * 1024 * 1024) })),
  );
  assert.ok((await publicPRs("sample", now)).skipped);
  request.mock.mockImplementation(async () => {
    throw new Error("private");
  });
  const result = await publicPRs("sample", now);
  assert.ok(result.skipped);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(request.mock.callCount(), 3);
});
