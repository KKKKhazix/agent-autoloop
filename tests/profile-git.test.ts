// Shared branch tips, other authors and remote-only commits must not inflate this user's local activity.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { gitActivity } from "../cli/profile-git.ts";

const root = mkdtempSync(join(tmpdir(), "agent-autoloop-git-"));
after(() => rmSync(root, { recursive: true, force: true }));
const now = Date.parse("2026-12-01T00:00:00Z");
const day = 86400;
const me = "A.* B <mine+work@example.test>";

function repo(name: string, entries: string[]) {
  const cwd = join(root, name);
  mkdirSync(cwd);
  const git = (args: string[], input?: string) =>
    execFileSync("git", args, {
      cwd,
      input,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
  git(["init", "-q", "--template=", "-b", "main"]);
  git(["fast-import", "--quiet"], entries.join(""));
  return cwd;
}

function commit(age: number, subject: string, author = me, ref = "heads/main", file?: string) {
  const stamp = now / 1000 - age;
  return [
    `commit refs/${ref}`,
    `author ${author} ${stamp} +0000`,
    `committer Local <local@example.test> ${stamp} +0000`,
    `data ${Buffer.byteLength(subject)}`,
    subject,
    ...(file ? [`M 100644 inline ${file}`, "data 1", "a"] : []),
    "",
    "",
  ].join("\n");
}

test("only exact author names or email count, once per local commit, including the 30 and 90 day boundaries", () => {
  const cwd = repo("local", [
    commit(90 * day + 1, "feat: old"),
    commit(90 * day, "docs: private", me, "heads/main", "private.md"),
    commit(30 * day, "test: ETF"),
    "reset refs/heads/also-main\nfrom refs/heads/main\n\n",
    commit(day, "fix: unrelated", "Another B <someone@example.test>", "heads/main", "upstream.py"),
    commit(10, "修复缓存", me, "heads/topic", "secret.ts"),
    commit(0, "feat: remote", me, "remotes/origin/other"),
  ]);
  const result = gitActivity(cwd, "a.* b", now);
  assert.equal(result.matched, 3);
  assert.deepEqual(result, gitActivity(cwd, "MINE+work@EXAMPLE.TEST", now));
  const text = result.facts.join(" ");
  assert.match(text, /近 30 天 2 次.*此前 60 天 1 次/);
  for (const label of ["修复", "文档", "测试", "ETF"]) assert.ok(text.includes(label + " 1 次"), text);
  assert.match(text, /\.ts 1 次/);
  assert.match(text, /\.md 1 次/);
  assert.doesNotMatch(text, /private|secret|缓存|example|topic|A\.\*|功能|\.py/);
  assert.match(gitActivity(cwd, "mine", now).facts.join(" "), /未匹配/);
});

test("only the latest 25 matching subjects contribute to the bounded sample", () => {
  const entries = Array.from({ length: 401 }, (_, i) =>
    commit(401 - i, i >= 376 ? "fix: a" : "docs: b", me, "heads/main", i === 375 ? "private.py" : undefined),
  );
  const text = gitActivity(repo("many", entries), "a.* b", now).facts.join(" ");
  assert.match(text, /400.*上限/);
  assert.match(text, /修复 25 次/);
  assert.doesNotMatch(text, /文档|\.py/);
});

test("a nested folder or a linked .git directory cannot reveal another repository", () => {
  const cwd = repo("outside", [commit(1, "fix: outer")]);
  const nested = join(cwd, "nested");
  mkdirSync(nested);
  assert.ok(gitActivity(nested, "a.* b", now).skipped);
  symlinkSync(join(cwd, ".git"), join(nested, ".git"), process.platform === "win32" ? "junction" : "dir");
  assert.ok(gitActivity(nested, "a.* b", now).skipped);
});
