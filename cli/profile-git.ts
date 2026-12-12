import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, relative, sep } from "node:path";
import { findOnPath } from "../host/command.ts";

const day = 86_400_000;
const topics: [string, RegExp][] = [
  ["修复", /\b(?:fix(?:es|ed)?|bugfix|hotfix)\b|修复|修正/i],
  ["测试", /\btests?\b|测试/i],
  ["文档", /\b(?:docs?|readme)\b|文档/i],
  ["功能", /\b(?:feat|feature)\b|新增|新功能/i],
  ["重构", /\brefactor\b|重构/i],
  ["ETF", /\bETF\b/i],
];

function readLog(root: string, args: string[]) {
  const outside = (entry: string) => {
    const rel = relative(root, entry);
    return isAbsolute(entry) && (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep));
  };
  const search = (process.env.PATH ?? "").split(delimiter).filter(outside).join(delimiter);
  const program = process.platform === "win32" ? findOnPath("git", [".exe"]) : "git";
  if (!search || !program || (process.platform === "win32" && !outside(program))) return null;
  const result = spawnSync(
    program,
    [
      "--git-dir=" + join(root, ".git"),
      "--no-pager",
      "--no-replace-objects",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "log",
      "--no-ext-diff",
      "--no-textconv",
      "--no-notes",
      "--no-show-signature",
      ...args,
      "--",
    ],
    {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: search,
        SystemRoot: process.env.SystemRoot,
        LC_ALL: "C",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
  if (/permission denied|operation not permitted|access is denied|dubious ownership/i.test(result.stderr ?? ""))
    throw Object.assign(new Error(), { code: "EACCES" });
  if (result.error) throw result.error;
  return result.status === 0 ? result.stdout : null;
}

function changes(root: string, hashes: string[]) {
  const stats = readLog(root, [
    "--no-walk=unsorted",
    "--numstat",
    "--no-renames",
    "--root",
    "--format=",
    "-z",
    ...hashes,
  ]);
  if (stats === null) return "文件变更未统计";
  const counts = new Map<string, number>();
  for (const row of stats.split("\0")) {
    const file = /^\s*(?:\d+|-)\t(?:\d+|-)\t(.*)$/s.exec(row)?.[1];
    if (!file) continue;
    const ext = extname(file).toLowerCase();
    const label = [".ts", ".tsx", ".js", ".jsx", ".py", ".rs", ".go", ".md", ".json", ".yml", ".yaml"].includes(ext)
      ? ext
      : "其他";
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  if (!counts.size) return "样本中没有文件变更";
  return `最近 ${hashes.length} 条匹配提交的文件变更次数：${[...counts].map(([key, n]) => key + " " + n + " 次").join("、")}`;
}

type Activity = { facts: string[]; skipped?: string; matched?: number };

export function gitActivity(root: string, author: string, now: number): Activity {
  try {
    return inspect(root, author.toLowerCase(), now);
  } catch (error) {
    if (["EACCES", "EPERM", "ERR_ACCESS_DENIED"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw Object.assign(new Error("Git 访问被拒绝"), { code: "EACCES" });
    return { facts: [], skipped: "无法读取本地 Git 历史或超过读取上限" };
  }
}

function inspect(root: string, who: string, now: number): Activity {
  if (!who.trim()) return { facts: [], skipped: "未指定 Git 作者" };
  const dir = join(root, ".git");
  const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });
  if (!stat(dir)?.isDirectory()) return { facts: [], skipped: "未找到独立的 .git 目录" };
  if (
    ["HEAD", "config", "packed-refs", "refs", "refs/heads", "objects", "objects/info", "objects/pack"].some((file) =>
      stat(join(dir, file))?.isSymbolicLink(),
    ) ||
    stat(join(dir, "commondir")) ||
    stat(join(dir, "objects/info/alternates"))
  )
    return { facts: [], skipped: "Git 使用链接或外部对象库" };

  const log = readLog(root, [
    "--no-merges",
    "--no-patch",
    "--max-count=400",
    "--since-as-filter=@" + Math.floor((now - 90 * day) / 1000),
    "--until=@" + Math.floor(now / 1000),
    "--format=%H%x00%ct%x00%an%x00%ae%x00%s",
    "--branches",
    "--ignore-missing",
    "HEAD",
  ]);
  if (log === null) return { facts: [], skipped: "无法读取本地 Git 历史" };
  const lines = log.split(/\r?\n/).filter(Boolean);
  const matches = [];
  for (const line of lines) {
    const [hash, timestamp, name, email, title] = line.split("\0");
    const age = now - Number(timestamp) * 1000;
    if (
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(hash) &&
      age >= 0 &&
      age <= 90 * day &&
      (name?.toLowerCase() === who || email?.toLowerCase() === who)
    )
      matches.push({ hash, age, title });
  }
  const recent = matches.filter(({ age }) => age <= 30 * day).length;
  const facts = [
    "Git 近 90 天本地分支（含工作分支）及 HEAD，按提交哈希去重，不含合并，提交次数不等于独立成果",
    matches.length
      ? `匹配 ${matches.length} 次，近 30 天 ${recent} 次，此前 60 天 ${matches.length - recent} 次`
      : "未匹配该作者的提交",
  ];
  if (lines.length === 400) facts.push("已达 400 条采样上限，统计可能不完整");
  const sample = matches.sort((a, b) => a.age - b.age).slice(0, 25);
  const counts = [];
  for (const [label, pattern] of topics) {
    const n = sample.filter(({ title }) => pattern.test(title)).length;
    if (n) counts.push(`${label} ${n} 次`);
  }
  if (counts.length) facts.push(`最近 ${sample.length} 条匹配提交的标题提及：${counts.join("、")}`);

  const hashes = sample.map((entry) => entry.hash);
  if (hashes.length) facts.push(changes(root, hashes));
  return { facts, matched: matches.length };
}
