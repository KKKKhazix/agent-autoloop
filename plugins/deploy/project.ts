// Read repository facts in the rule directory and check out the approved commit for commands.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { git, releaseRequired } from "../delivery/project.ts";

export class Refusal extends Error {}

export type Config = {
  preflight?: string[];
  deploy: string[];
  live: { file: string } | { url: string; field?: string; pattern?: string };
  checks: string[][];
  busy?: string[];
  rollback: string | null;
  feature: boolean;
  internal: string[];
};

const configPath = "ops/deploy.json";
const repo = (...args: string[]) => git(process.cwd(), ...args);
function invalid(reason: string): never {
  throw new Refusal(`部署配置写错了：${reason}`);
}

function fields(input: unknown, allowed: string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("应当是一个对象");
  for (const key of Object.keys(input)) if (!allowed.includes(key)) invalid(`不认识字段 ${key}`);
  return input as Record<string, unknown>;
}

const word = (s: unknown): s is string => typeof s === "string" && !!s.trim() && !s.includes("\0");
function command(argv: unknown, name: string): string[] {
  if (!Array.isArray(argv) || !word(argv[0]) || !argv.every((arg) => typeof arg === "string" && !arg.includes("\0")))
    invalid(`${name} 需要写成命令和参数的数组`);
  if (["{sha}", "{feature}", "{since}"].includes(argv[0])) invalid(`${name} 的程序名必须写死`);
  return argv;
}

function liveConfig(input: unknown): Config["live"] {
  const obj = fields(input, ["file", "url", "field", "pattern"]);
  if ("file" in obj) {
    if (!word(obj.file) || Object.keys(obj).length !== 1) invalid("live.file 只能单独填写文件名");
    return { file: obj.file };
  }
  if (!word(obj.url)) invalid("live 需要填写 file 或 url");
  const url = URL.parse(obj.url);
  if (
    !url ||
    url.username ||
    url.password ||
    !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
  )
    invalid("live.url 需要 HTTPS，本机可用 http://127.0.0.1");
  const { field, pattern } = obj;
  if (field !== undefined && !word(field)) invalid("live.field 应当是字段名");
  if (pattern !== undefined) {
    if (!word(pattern)) invalid("live.pattern 应当是正则表达式");
    // The empty alternative lets us count capture groups even when the real expression needs input.
    let groups;
    try {
      groups = new RegExp(new RegExp(pattern).source + "|").exec("")!.length - 1;
    } catch {
      invalid("live.pattern 的正则表达式写错了");
    }
    if (!groups) invalid("live.pattern 需要用第一组取提交号");
  }
  return { url: obj.url, field, pattern };
}

function settings(input: unknown): Config {
  const obj = fields(input, ["preflight", "deploy", "live", "checks", "busy", "rollback", "feature", "internal"]);
  if (obj.rollback !== null && !word(obj.rollback)) invalid("rollback 应当写回滚说明或 null");
  if (typeof obj.feature !== "boolean") invalid("feature 应当是 true 或 false");
  const internal = obj.internal === undefined ? [] : obj.internal;
  if (
    !Array.isArray(internal) ||
    !internal.every((path) => word(path) && !isAbsolute(path) && !path.split("/").includes(".."))
  )
    invalid("internal 应当是仓库相对路径的列表");
  const checks = obj.checks === undefined ? [] : obj.checks;
  if (!Array.isArray(checks)) invalid("checks 应当是命令列表");
  return {
    deploy: command(obj.deploy, "deploy"),
    live: liveConfig(obj.live),
    checks: checks.map((argv) => command(argv, "checks")),
    internal,
    feature: obj.feature,
    rollback: obj.rollback,
    preflight: obj.preflight === undefined ? undefined : command(obj.preflight, "preflight"),
    busy: obj.busy === undefined ? undefined : command(obj.busy, "busy"),
  };
}

export function readConfig(sha: string) {
  const entry = repo("ls-tree", sha, "--", configPath);
  if (!entry) throw new Refusal("这个项目还没配部署");
  if (!/^100(?:644|755) blob /.test(entry)) invalid(`${configPath} 应当是普通文件`);
  const source = repo("show", `${sha}:${configPath}`);
  let input;
  try {
    input = JSON.parse(source);
  } catch {
    invalid(`${configPath} 的 JSON 格式写错了`);
  }
  return { config: settings(input), configSha: entry.split(/[ \t]/)[2] };
}

export function requireWorktreeHead(branch: string, sha: string) {
  const head = repo("rev-parse", "--revs-only", "HEAD");
  if (head !== sha)
    throw new Refusal(`工作区现在不在 ${branch} 最新提交上（HEAD=${head.slice(0, 8) || "无提交"}），先切回再申请`);
}

// Resolve existing symlinks even when the per-project directory has not been created yet.
function physicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error;
    return join(physicalPath(parent), basename(path));
  }
}

export function cleanTree(folder: string, sha: string) {
  const root = physicalPath(resolve(folder));
  const inside = relative(realpathSync.native(repo("rev-parse", "--show-toplevel")), root);
  if (!isAbsolute(inside) && inside !== ".." && !inside.startsWith(".." + sep))
    throw new Refusal("部署副本要放在项目仓库外，请调整中台数据目录");
  mkdirSync(root, { recursive: true });
  const cwd = join(root, "tree-" + sha.slice(0, 12) + "-" + randomUUID());
  repo("worktree", "add", "--detach", cwd, sha);
  return {
    cwd,
    [Symbol.dispose]() {
      // Remove this checkout and its Git registration together. A global prune would affect unrelated trees.
      // A leftover copy must not turn a finished deployment into a failure or a redispatch.
      try {
        repo("worktree", "remove", "--force", cwd);
      } catch (error) {
        console.error("部署副本没删掉：" + cwd + "：" + (error as Error).message);
      }
    },
  };
}

export function snapshot(branch: string) {
  const ref = `refs/heads/${branch}`;
  try {
    repo("check-ref-format", ref);
  } catch (error) {
    if ((error as { status?: number }).status === 1) throw new Refusal("规则里的部署分支名写错了");
    throw error;
  }
  let remote;
  try {
    remote = repo("config", "--get", `branch.${branch}.remote`);
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
  }
  let upstream;
  if (remote !== undefined) {
    // Read the named ref on the server. FETCH_HEAD and the tracking ref can both be overwritten by a concurrent fetch.
    try {
      repo("fetch", "--no-tags", "--no-recurse-submodules", "--refmap=", "--", remote, ref);
    } catch (error) {
      if (!repo("ls-remote", "--refs", "--", remote, ref)) throw new Refusal("先合进主线并推送");
      throw error;
    }
    upstream = repo("ls-remote", "--refs", "--", remote, ref).split("\t")[0];
  }
  let sha;
  try {
    sha = repo("rev-parse", "--verify", "--quiet", ref);
  } catch (error) {
    if ((error as { status?: number }).status === 1) throw new Refusal("本地找不到规则指定的部署分支");
    throw error;
  }
  requireWorktreeHead(branch, sha);
  if (upstream !== undefined && upstream !== sha) throw new Refusal("先合进主线并推送");
  return { sha, pushed: remote !== undefined, ...readConfig(sha) };
}

export async function liveVersion({ live }: Config): Promise<string | null> {
  try {
    let value: unknown;
    if ("file" in live) {
      value = readFileSync(live.file, "utf8").split(/\r?\n/, 1)[0].trim().split(/\s+/, 1)[0];
    } else {
      const response = await fetch(live.url, {
        signal: AbortSignal.timeout(15000),
        redirect: "error",
        cache: "no-store",
        headers: { "cache-control": "no-cache" },
      });
      if (!response.ok) return null;
      value = live.field ? (await response.json())?.[live.field] : await response.text();
      if (typeof value === "string" && live.pattern) value = new RegExp(live.pattern).exec(value)?.[1];
    }
    const version = typeof value === "string" ? value.trim().toLowerCase() : "";
    return /^[0-9a-f]{7,64}$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

function repoPath(path: string) {
  const name = relative(process.cwd(), resolve(path)).split(sep).join("/");
  return name && name !== ".." && !name.startsWith("../") && !isAbsolute(name) ? name : null;
}

const commandFiles = (config: Config) => [
  configPath,
  ...config.deploy,
  ...(config.preflight ?? []),
  ...(config.busy ?? []),
  ...config.checks.flat(),
];
function scripts(sha: string, args: string[]) {
  const result = new Set<string>();
  let pending = args
    .filter((arg) => !isAbsolute(arg))
    .map(repoPath)
    .filter((p) => p !== null);
  while (pending.length) {
    const entries = repo("--literal-pathspecs", "ls-tree", "-z", sha, "--", ...new Set(pending)).split("\0");
    pending = [];
    for (const entry of entries) {
      const match = /^(\d+) blob (\w+)\t([\s\S]+)$/.exec(entry);
      if (!match) continue;
      const [, mode, id, name] = match;
      if (result.has(name)) continue;
      result.add(name);
      if (mode === "120000") {
        const target = repoPath(resolve(dirname(name), repo("cat-file", "blob", id)));
        if (target && !result.has(target)) pending.push(target);
      }
    }
  }
  return result;
}

function ancestor(live: string, sha: string) {
  try {
    const base = repo("rev-parse", "--quiet", "--verify", `${live}^{commit}`);
    repo("merge-base", "--is-ancestor", base, sha);
    return base;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return null;
    throw error;
  }
}

export function inspect(sha: string, live: string | null, config: Config) {
  const date = `这版代码写于：${repo("show", "-s", "--format=%cd", "--date=format:%Y-%m-%d %H:%M", sha)}`;
  const base = live && ancestor(live, sha);
  if (!base)
    return {
      docsOnly: false,

      description: `${date}\n🔴 ${live ? "线上的版本不在这条分支上" : "读不到线上的版本"}，列不出这次改了什么。`,
    };
  const range = `${base}..${sha}`;
  const changed = repo("diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", base, sha, "--")
    .split("\0")
    .filter(Boolean);
  const counts = new Map<string, number>();
  for (const path of changed) {
    const dir = path.includes("/") ? path.split("/")[0] : "根目录";
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  const titles = repo("log", "-15", "--format=%s", range, "--")
    .split("\n")
    .map((title) => Array.from(title).slice(0, 65).join(""));
  const tracked = scripts(sha, commandFiles(config));
  const methodChanged = changed.some((name) => tracked.has(name));
  const docsOnly = !releaseRequired(process.cwd(), base, sha, ["**/*.md", "docs/**", ...config.internal]);
  const description = [
    date,
    ...(methodChanged ? ["🔴 **这次连「怎么部署」的设置本身也改了，请多看一眼**"] : []),
    `改到的文件夹（后面是文件数）：${Array.from(counts, ([dir, n]) => `${dir} ${n}`)
      .join("、")
      .slice(0, 500)}`,
    `这次带上去的改动（共 ${repo("rev-list", "--count", range)} 条，最多列 15 条）：`,
    ...titles.map((title) => "· " + title),
  ].join("\n");
  return { docsOnly, description };
}
