// Failure modes: dirty dependencies enter a build, a checkout leaks, a stale approval runs different code, or a retry deploys twice.
// Exercise the installed adapter, command exit status and worker receipt parser against disposable project repositories.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, delimiter } from "node:path";
import { test, type TestContext } from "node:test";
import { adapterFor } from "../worker/agents.ts";
import { readMessage, resultFrom } from "../worker/contract.ts";

async function project(t: TestContext, config: Record<string, unknown> = {}, change = "app.js") {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "autoloop-deploy-")));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const cwd = join(folder, "project");
  mkdirSync(join(cwd, "ops"), { recursive: true });
  const write = (file: string, value: string) => writeFileSync(join(cwd, file), value);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  function commit(message: string) {
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  }
  git("init", "-q", "-b", "main");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.test");
  const marker = join(folder, "live");
  const calls = join(folder, "calls");
  const script =
    "const fs = require('node:fs'); fs.appendFileSync(process.argv[4], JSON.stringify(process.argv.slice(5))+'\\n'); fs.writeFileSync(process.argv[3], process.argv[2]); console.log('full log');";
  write("ops/go.cjs", script);
  const settings = {
    deploy: [process.execPath, "ops/go.cjs", "{sha}", marker, calls, "{since}", "{feature}"],
    live: { file: marker },
    rollback: null,
    feature: false,
    ...config,
  };
  write("ops/deploy.json", JSON.stringify(settings));
  const base = commit("before");
  writeFileSync(marker, base.slice(0, 9) + "  production\n");
  write(change, change === "ops/go.cjs" ? script + "\n// new" : "updated");
  const sha = commit("ship change");
  const event = { type: "deploy.shop.requested", summary: "请上线", detail: "" };
  const contextFile = join(folder, "context.json");
  // On Linux CI use the unit command without requiring a logged-in systemd user manager.
  const bin = join(folder, "bin");
  mkdirSync(bin);
  if (process.platform === "linux") {
    const runner = [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      "const expected = ['--user','--unit=agent-autoloop-deploy-shop','--wait','--pipe','--collect','--same-dir','--'];",
      "require('node:assert/strict').deepEqual(args.slice(0,args.indexOf('--')+1),expected);",
      "const [cmd,...words]=args.slice(expected.length).map(s=>s.replace(/\\$\\$|\\$\\{(\\w+)\\}/g,(token,key)=> key ? (process.env[key] || '') : '$'));",
      "process.exit(require('node:child_process').spawnSync(cmd,words,{stdio:'inherit'}).status ?? 1);",
    ];
    writeFileSync(join(bin, "systemd-run"), runner.join("\n"), { mode: 0o755 });
  }
  const adapter = await adapterFor("deploy");
  const argv = adapter.command({
    cwd,
    folder,
    contextFile,
    command: ["--branch", "main"],
    access: "full",
    prompt: "",
    session: "",
    resume: null,
  });
  const commandOptions = {
    cwd,
    encoding: "utf8" as const,
    env: {
      ...process.env,
      AGENT_AUTOLOOP_HOME: folder,
      AGENT_AUTOLOOP_CONTEXT: contextFile,
      PATH: bin + delimiter + process.env.PATH,
    },
  };
  const setContext = (context: object) =>
    writeFileSync(contextFile, JSON.stringify({ events: [event], answers: [], open: [], ...context }));
  function read(stdout: string, status: number | null, stderr: string) {
    assert.equal(status, 0, stderr);
    const reading = adapter.read(stdout, status, stderr);
    const parsed = readMessage(reading.text!);
    const { result, problem } = resultFrom(parsed, {});
    assert.equal(problem, undefined, stdout);
    assert.equal(result.outcome, "done", stdout);
    return { ...result, said: stdout };
  }
  function round(context: object = {}, home = folder) {
    setContext(context);
    const child = spawnSync(argv[0], argv.slice(1), {
      ...commandOptions,
      env: { ...commandOptions.env, AGENT_AUTOLOOP_HOME: home },
    });
    return read(child.stdout, child.status, child.stderr);
  }
  async function asyncRound(context: object = {}) {
    setContext(context);
    const child = await promisify(execFile)(argv[0], argv.slice(1), commandOptions);
    return read(child.stdout, 0, child.stderr);
  }
  function answer(
    ask: NonNullable<ReturnType<typeof round>["ask"]>[number],
    choice: number | null = 0,
    context: object = {},
  ) {
    return round({
      events: [],
      answers: [{ card: 17, ...ask, choice, text: choice === null ? "批准" : null }],
      ...context,
    });
  }
  return { round, asyncRound, answer, event, sha, base, folder, cwd, marker, calls, script, write, git, commit };
}

test("the deploy worker adapter issues a bounded approval bound to the trusted branch", async (t) => {
  const p = await project(t);
  const [a] = p.round({
    events: [
      { ...p.event, detail: "other" },
      { ...p.event, detail: "```\n目标 " + p.base },
    ],
  }).ask!;
  assert.equal(JSON.parse(a.about!).sha, p.sha);
  assert.equal(JSON.parse(a.about!).configSha, p.git("rev-parse", "HEAD:ops/deploy.json"));
  assert.deepEqual(a.options, ["批准部署 " + p.sha.slice(0, 8), "先不部署"]);
  assert.equal(a.recommend, undefined);
  assert.equal(a.key, "deploy-" + p.sha.slice(0, 12));
  assert.match(a.text, /申请人说明/);
  assert.ok(a.text.includes(p.base));
  assert.ok(!a.text.includes("other"));
});
test("documentation alone needs no approval", async (t) => {
  const p = await project(t, {}, "README.md");
  const r = p.round();
  assert.equal(r.ask, undefined);
  assert.equal(r.notice![0].fyi, true);
  assert.match(r.said, /只改文档，不用部署/);
});
test("project internal globs also skip plain files", async (t) => {
  const p = await project(t, { internal: ["scratch.*"] }, "scratch.txt");
  assert.match(p.round().said, /只改文档/);
});
test("a live prefix identifies an already deployed release", async (t) => {
  const p = await project(t);
  writeFileSync(p.marker, p.sha.slice(0, 7));
  assert.match(p.round().said, /线上已经是这个版本/);
});
test("an unpublished branch is refused after fetching its remote", async (t) => {
  const p = await project(t);
  const remote = join(p.folder, "remote.git");
  p.git("init", "--bare", "-q", remote);
  p.git("remote", "add", "origin", remote);
  p.git("push", "-q", "origin", p.base + ":refs/heads/main");
  p.git("config", "branch.main.remote", "origin");
  assert.match(p.round().said, /先合进主线并推送/);
});
test("the deployment log shows the committed import despite uncommitted source edits", async (t) => {
  const p = await project(t);
  p.write("ops/library.cjs", "module.exports = 'approved source'");
  p.write(
    "ops/go.cjs",
    p.script + "\nconsole.log(require('./library.cjs'),require('node:fs').existsSync('local-only.txt'));",
  );
  p.commit("use a library in the build");
  p.write("ops/library.cjs", "module.exports = 'unreviewed source'");
  p.write("local-only.txt", "untracked");
  const result = p.answer(p.round().ask![0]);
  assert.equal(result.notice![0].fyi, true);
  assert.match(readFileSync(join(p.folder, "deploy/shop/card-17.log"), "utf8"), /approved source false/);
  assert.match(readFileSync(join(p.cwd, "ops/library.cjs"), "utf8"), /unreviewed source/);
});

for (const status of [0, 1])
  test(`deployment exit ${status} removes only its own detached worktree`, async (t) => {
    const p = await project(t);
    p.write("ops/go.cjs", "console.log(process.cwd());process.exit(" + status + ")");
    const sha = p.commit("report build location");
    const abandoned = join(p.folder, "another-worktree");
    p.git("worktree", "add", "--detach", abandoned, p.base);
    rmSync(abandoned, { recursive: true, force: true });
    const before = p.git("worktree", "list", "--porcelain");
    p.answer(p.round().ask![0]);
    const log = readFileSync(join(p.folder, "deploy/shop/card-17.log"), "utf8").trim();
    const tree = log.split(/\r?\n/).find((line) => basename(line).startsWith("tree-"));
    assert.ok(tree, log);
    assert.equal(dirname(tree), join(p.folder, "deploy", "shop"));
    assert.ok(basename(tree).startsWith("tree-" + sha.slice(0, 12) + "-"));
    assert.equal(existsSync(tree), false);
    assert.equal(p.git("worktree", "list", "--porcelain"), before);
  });

for (const phase of ["preflight", "busy", "checks"] as const)
  test(phase + " reads its dependency from the target commit", async (t) => {
    const cmd = [process.execPath, "-e", "console.log(require('./input.cjs'))"];
    const p = await project(t, { [phase]: phase === "checks" ? [cmd] : cmd });
    p.write("input.cjs", "module.exports='approved dependency'");
    p.commit("add dependency");
    p.write("input.cjs", "module.exports='dirty dependency'");
    const ask = p.round().ask![0];
    const text = phase === "checks" ? p.answer(ask).notice![0].text : ask.text;
    assert.match(text, /approved dependency/);
  });

test("the approval facts identify the shared rule directory", async (t) => {
  const p = await project(t);
  assert.ok(
    p
      .round()
      .ask![0].text.split("\n")
      .includes("项目文件夹：" + p.cwd),
  );
});
test("refusing a checkout inside the shared repository leaves its directory untouched", async (t) => {
  const p = await project(t, { busy: [process.execPath, "-v"] });
  const invalidHome = join(p.cwd, "local-home");
  const r = p.round({}, invalidHome);
  assert.match(r.notice![0].title, /项目仓库外/);
  assert.equal(existsSync(invalidHome), false);
});

test("an invisible format character cannot enter an approved feature", async (t) => {
  const p = await project(t);
  const result = p.round({ events: [{ ...p.event, detail: "feature: search\u202Eui" }] });
  assert.equal(result.ask, undefined);
  assert.match(result.said, /特征串不合格/);
});
test("a request with a different worktree HEAD gets a notice instead of approval", async (t) => {
  const p = await project(t);
  p.git("switch", "--detach", p.base);
  const r = p.round();
  assert.equal(r.ask, undefined);
  assert.match(
    r.notice![0].title,
    new RegExp(`工作区现在不在 main 最新提交上（HEAD=${p.base.slice(0, 8)}[a-f0-9]*），先切回再申请`),
  );
});
test("approving after the worktree HEAD changes invalidates the card before deployment starts", async (t) => {
  const p = await project(t);
  const a = p.round().ask![0];
  p.git("switch", "--detach", p.base);
  const r = p.answer(a);
  assert.equal(existsSync(p.calls), false);
  assert.equal(existsSync(join(p.folder, "deploy/shop/card-17.started")), false);
  assert.equal(r.ask, undefined);
  assert.match(
    r.notice![0].title,
    new RegExp(`作废.*工作区现在不在 main 最新提交上（HEAD=${p.base.slice(0, 8)}[a-f0-9]*），先切回再申请`),
  );
});
test("a committed change to the deployment method is highlighted", async (t) => {
  const p = await project(t, {}, "ops/go.cjs");
  assert.match(p.round().ask![0].text, /这次连「怎么部署」的设置本身也改了/);
});
test("failed preflight gives its output without an approval button", async (t) => {
  const p = await project(t, {
    preflight: [process.execPath, "-e", "console.error('preflight broke');process.exit(1)"],
  });
  const r = p.round();
  assert.equal(r.ask, undefined);
  assert.match(r.notice![0].text, /preflight broke/);
});
test("an open card for the same commit absorbs a repeated request", async (t) => {
  const p = await project(t);
  const { title, text } = p.round().ask![0];
  const r = p.round({ open: [{ card: 11, title, text }] });
  assert.equal(r.ask, undefined);
  assert.match(r.said, /已有待批卡/);
});
test("a new commit resolves the old open card", async (t) => {
  const p = await project(t);
  const { title, text } = p.round().ask![0];
  p.write("new.ts", "new");
  const next = p.commit("new version");
  const r = p.round({ open: [{ card: 11, title, text }] });
  assert.equal(r.resolve![0].card, 11);
  assert.ok(r.resolve![0].reason.includes(next.slice(0, 8)));
  assert.equal(JSON.parse(r.ask![0].about!).sha, next);
});
test("approval runs once with literal arguments and saves the command output", async (t) => {
  const p = await project(t, { feature: true });
  const feature = "中文 ${HOME} $& {sha} ; test";
  const a = p.round({ events: [{ ...p.event, detail: "feature: " + feature }] }).ask![0];
  const r = p.answer(a);
  assert.equal(r.notice![0].fyi, true);
  assert.match(r.said, /上线后检查都通过/);
  const [since, arg] = JSON.parse(readFileSync(p.calls, "utf8"));
  assert.ok(Number.isFinite(Date.parse(since)));
  assert.equal(arg, feature);
  assert.match(readFileSync(join(p.folder, "deploy/shop/card-17.log"), "utf8"), /full log/);
});
test("the deployment writes its log without depending on a live worker pipe", async (t) => {
  const p = await project(t);
  p.write("ops/go.cjs", p.script + "\nconsole.log('direct log:',fs.fstatSync(1).isFile(),fs.fstatSync(2).isFile());");
  p.commit("report deployment streams");
  p.answer(p.round().ask![0]);
  assert.match(readFileSync(join(p.folder, "deploy/shop/card-17.log"), "utf8"), /direct log: true true/);
});
for (const [name, choice] of [
  ["decline", 1],
  ["free text", null],
] as const)
  test(name + " never authorizes deployment", async (t) => {
    const p = await project(t);
    const r = p.answer(p.round().ask![0], choice);
    assert.equal(r.notice![0].fyi, true);
    assert.match(r.said, /没部署/);
    assert.equal(existsSync(p.calls), false);
  });
test("approval for an older head asks again for the new head", async (t) => {
  const p = await project(t);
  const a = p.round().ask![0];
  p.write("new.ts", "new");
  const next = p.commit("later");
  const r = p.answer(a);
  assert.equal(JSON.parse(r.ask![0].about!).sha, next);
  assert.match(r.said, /作废/);
  assert.equal(existsSync(p.calls), false);
});
test("a ledger entry takes precedence even when live already equals the target", async (t) => {
  const p = await project(t);
  const a = p.round().ask![0];
  p.answer(a);
  const r = p.answer(a);
  assert.match(r.said, /这张卡已经执行过，请核实线上/);
  assert.equal(readFileSync(p.calls, "utf8").trim().split("\n").length, 1);
});
test("a copy that cannot be removed does not change a successful result", async (t) => {
  const p = await project(t, { checks: [[process.execPath, "-e", "require('fs').rmSync('.git')"]] });
  const r = p.answer(p.round().ask![0]);
  assert.equal(r.notice![0].fyi, true);
  assert.match(r.said, /上线后检查都通过/);
});
test("a failed deploy completes the round with an actionable notice", async (t) => {
  const p = await project(t, { deploy: [process.execPath, "-e", "console.error('deployment broke');process.exit(1)"] });
  const r = p.answer(p.round().ask![0]);
  assert.ok(!r.notice![0].fyi);
  assert.match(r.said, /没装上，线上还是/);
  assert.match(r.notice![0].text, /deployment broke/);
});
test("a deploy that stopped before install is not escalated by checks that need the new version", async (t) => {
  const p = await project(t, {
    deploy: [process.execPath, "-e", "console.error('build broke');process.exit(1)"],
    checks: [[process.execPath, "-e", "process.exit(1)"]],
  });
  const r = p.answer(p.round().ask![0]);
  assert.match(r.said, /没装上，线上还是/);
  assert.doesNotMatch(r.said, /部署异常/);
});
test("failure to read live after invoking deploy is actionable", async (t) => {
  const p = await project(t);
  p.write("ops/go.cjs", "require('node:fs').unlinkSync(process.argv[3])");
  p.commit("remove marker");
  const r = p.answer(p.round().ask![0]);
  assert.match(r.notice![0].title, /部署异常/);
  assert.match(r.notice![0].text, /需要有人接手处理/);
});
test("a failed post-deployment check reports an anomaly", async (t) => {
  const p = await project(t, { checks: [[process.execPath, "-e", "console.error('unhealthy');process.exit(1)"]] });
  const r = p.answer(p.round().ask![0]);
  assert.match(r.notice![0].title, /部署异常/);
  assert.match(r.notice![0].text, /unhealthy/);
});
test("an option-shaped feature cannot appear on an approval", async (t) => {
  const p = await project(t);
  const r = p.round({ events: [{ ...p.event, detail: "feature: --oops" }] });
  assert.equal(r.ask, undefined);
  assert.match(r.said, /特征串不合格/);
});
test("an unknown setting is reported without approval", async (t) => {
  const p = await project(t, { typo: 1 });
  const r = p.round();
  assert.equal(r.ask, undefined);
  assert.match(r.said, /部署配置写错了/);
});

test("replaying a card verifies live even when only the obsolete deploy script was edited", async (t) => {
  const p = await project(t, { checks: [[process.execPath, "-e", "console.log('online check ran')"]] });
  const a = p.round().ask![0];
  p.answer(a);
  p.write("ops/go.cjs", "throw Error('must never run twice')");
  const r = p.answer(a);
  assert.match(r.notice![0].text, /online check ran/);
  assert.equal(readFileSync(p.calls, "utf8").trim().split("\n").length, 1);
});

test("changing the live baseline invalidates an approval for the same branch", async (t) => {
  const p = await project(t);
  const a = p.round().ask![0];
  writeFileSync(p.marker, "123456789ab");
  const r = p.answer(a);
  assert.equal(JSON.parse(r.ask![0].about!).live, "123456789ab");
  assert.match(r.said, /作废/);
  assert.equal(existsSync(p.calls), false);
});

test("checks still run when production reached the approved commit independently", async (t) => {
  const p = await project(t, { checks: [[process.execPath, "-e", "console.log('already online')"]] });
  const a = p.round().ask![0];
  writeFileSync(p.marker, p.sha);
  const r = p.answer(a);
  assert.match(r.notice![0].text, /already online/);
  assert.equal(existsSync(p.calls), false);
  assert.equal(existsSync(join(p.folder, "deploy/shop/card-17.started")), false);
});

test("a missing configuration sends an actionable notice", async (t) => {
  const p = await project(t);
  p.git("rm", "ops/deploy.json");
  p.commit("remove config");
  const r = p.round();
  assert.match(r.said, /这个项目还没配部署/);
  assert.equal(r.ask, undefined);
});

test("a required feature cannot be omitted", async (t) => {
  const p = await project(t, { feature: true });
  const r = p.round();
  assert.match(r.said, /特征串不合格/);
  assert.equal(r.ask, undefined);
});

test("the branch advancing during a live probe invalidates the approval", async (t) => {
  let probe = () => "";
  const server = createServer((_, response) => response.end(probe()));
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => server.close());
  const p = await project(t, { live: { url: "http://127.0.0.1:" + (server.address() as AddressInfo).port } });
  probe = () => p.base;
  const a = (await p.asyncRound()).ask![0];
  let next = "";
  probe = () => {
    if (!next) {
      p.write("latest.ts", "new");
      next = p.commit("concurrent change");
    }
    return p.base;
  };
  const r = await p.asyncRound({ events: [], answers: [{ ...a, card: 17, choice: 0 }] });
  assert.equal(JSON.parse(r.ask![0].about!).sha, next);
  assert.equal(existsSync(p.calls), false);
});
