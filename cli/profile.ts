import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseRules } from "../protocol/rules.ts";
import { analyze, readBrief } from "./profile-analysis.ts";

const files = [
  "package.json",
  "tsconfig.json",
  "pyproject.toml",
  "go.mod",
  "Cargo.toml",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "README.md",
];
const perFile = 32 * 1024;
const total = 128 * 1024;

type Profile = {
  workspace: string[];
  user: string[];
  suggestions: string[];
  sources: string[];
  skipped: string[];
  filesRead: number;
  bytesRead: number;
  budget: number;
  truncated: boolean;
  modelTokens: number | null;
  analysis?: string;
  warning?: string;
};

class Blocked extends Error {}

function denied(error: unknown) {
  return ["EACCES", "EPERM", "ERR_ACCESS_DENIED"].includes((error as NodeJS.ErrnoException)?.code ?? "");
}

function localPath(name: string) {
  const resolved = path.resolve(name);
  if (process.platform === "win32" && !/^[a-z]:\\/i.test(resolved)) throw new Error("请指定本机目录");
  return resolved;
}

function directory(dir: string, scope: string) {
  if (process.permission && !process.permission.has("fs.read", dir)) throw new Blocked(scope);
  try {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && path.relative(dir, realpathSync.native(dir)) === "")
      return;
  } catch (error) {
    if (denied(error)) throw new Blocked(scope);
  }
  throw new Error("请指定实际目录，路径不能经过链接");
}

function read(file: string, report: Profile) {
  const name = path.basename(file);
  if (process.permission && !process.permission.has("fs.read", file)) throw new Blocked(name);
  const skip = (why: string) => {
    report.skipped.push(`${name}（${why}）`);
  };
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return skip("找不到");
    if (!stat.isFile() || stat.nlink !== 1) return skip("不是独立的普通文件");
    if (stat.size > perFile || report.bytesRead + stat.size > total) return skip("超出读取上限");
    const flags =
      process.platform === "win32"
        ? constants.O_RDONLY
        : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const fd = openSync(file, flags);
    try {
      const opened = fstatSync(fd);
      if (
        !opened.isFile() ||
        opened.nlink !== 1 ||
        opened.dev !== stat.dev ||
        opened.ino !== stat.ino ||
        opened.size !== stat.size
      )
        return skip("文件已变更");
      const data = Buffer.alloc(stat.size);
      const size = readSync(fd, data, 0, data.length, 0);
      report.bytesRead += size;
      if (size !== stat.size) return skip("读取不完整");
      report.filesRead++;
      return data.toString("utf8").replace(/^\uFEFF/, "");
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (denied(error)) throw new Blocked(name);
    return skip("无法读取");
  }
}

function habits(text: string, root: string) {
  const config = parseRules(text, Date.now(), Intl.DateTimeFormat().resolvedOptions().timeZone);
  const rules = config.rules.filter(({ cwd }) => {
    const dir = cwd.replace(/^~[\\/]/, () => homedir() + path.sep);
    return path.isAbsolute(dir) && path.relative(root, dir) === "";
  });
  if (!rules.length) return ["没有指向此目录的规则"];
  const count = rules.filter((rule) => "cron" in rule.when).length;
  const tools = new Set(rules.map((rule) => config.agents[rule.to].use));
  const known = ["codex", "claude", "acp", "dsh", "zcode", "command"].filter((name) => tools.has(name));
  const user = [`本项目共 ${rules.length} 条规则，定时 ${count} 条，事件触发 ${rules.length - count} 条`];
  if (known.length) user.push(`使用 ${known.join("、")}`);
  if (rules.some((rule) => rule.resume)) user.push("已启用会话续接");
  if (rules.some((rule) => rule.parallel)) user.push("按事项分开处理");
  if (rules.every((rule) => config.agents[rule.to].access === "read")) user.push("主 Agent 均配置为 read");
  if (rules.every((rule) => rule.tell === "needed")) user.push("只在有卡片时通知");
  return user;
}

function summarize(data: Map<string, string>, report: Profile) {
  const stack = new Set<string>();
  const checks = new Set<string>();
  const manifest = data.get("package.json");
  if (manifest !== undefined) {
    try {
      const pkg = JSON.parse(manifest);
      if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error();
      stack.add("Node.js");
      if (pkg.devDependencies?.typescript || pkg.dependencies?.typescript) stack.add("TypeScript");
      for (const script of ["format:check", "typecheck", "lint", "test:quick", "test"]) {
        const command = pkg.scripts?.[script];
        if (typeof command === "string" && command.trim() && !command.includes("no test specified")) checks.add(script);
      }
    } catch {
      data.delete("package.json");
      report.skipped.push("package.json（格式无效）");
    }
  }
  if (data.has("tsconfig.json")) stack.add("TypeScript");
  if (data.has("pyproject.toml")) stack.add("Python");
  if (data.has("go.mod")) stack.add("Go");
  if (data.has("Cargo.toml")) stack.add("Rust");
  const docs = ["AGENTS.md", "CONTRIBUTING.md", "README.md"]
    .map((name) => data.get(name) ?? "")
    .join("\n")
    .replace(/https?:\/\/\S+/gi, "");
  for (const match of docs.matchAll(
    /\b(?:npm|pnpm|yarn) (?:run )?(format:check|typecheck|lint|test:quick|test)(?![\w:-])/g,
  ))
    checks.add(match[1]);
  if (stack.size) report.workspace.push([...stack].join("、"));
  if (checks.size) {
    report.workspace.push(`检查项：${[...checks].join("、")}`);
    report.suggestions.push("提交前核对项目检查，只汇报未通过项");
  }
  if (/\b(?:pull requests?|PRs?)\b|合并请求/i.test(docs)) {
    report.workspace.push("文档提到合并请求");
    report.suggestions.push("跟进自己提交的 PR，汇总新增评审意见和 CI 失败");
  }
  if (stack.size && !checks.size) report.suggestions.push("整理项目的构建和测试步骤");
}

function render(report: Profile, json: boolean) {
  const skippedCount = report.skipped.length;
  const status =
    !report.sources.length && !report.analysis ? "empty" : skippedCount || report.warning ? "partial" : "complete";
  const line = (name: string, items: string[]) => (items.length ? `${name}：${items.join("；")}` : "");
  const format = () =>
    json
      ? JSON.stringify({ status, ...report, skippedCount })
      : [
          status === "empty"
            ? "没有可用资料，未生成画像"
            : status === "partial"
              ? "工作画像（资料不全）"
              : "工作画像（只读）",
          line("项目", report.workspace),
          line("当前规则", report.user),
          report.analysis && `模型建议：${report.analysis}`,
          report.warning,
          line("任务建议", report.suggestions),
          line("依据", report.sources),
          line("跳过", report.skipped),
          report.truncated ? "已按预算省略部分内容" : "",
          `已读 ${report.filesRead} 份（${report.bytesRead} 字节），跳过 ${skippedCount} 份，模型用量 ${report.modelTokens ?? "未知"} Token`,
        ]
          .filter(Boolean)
          .join("\n");
  const groups = [report.suggestions, report.sources, report.skipped, report.user, report.workspace];
  while (Buffer.byteLength(format()) + 1 > report.budget) {
    report.truncated = true;
    const items = groups.find((group) => group.length > 1) ?? groups.find((group) => group.length);
    const chars = [...(report.analysis ?? "")];
    if (chars.length > 30 || (!items && chars.length > 2)) {
      report.analysis = chars.slice(0, Math.floor(chars.length / 2)).join("") + "…";
      continue;
    }
    if (items) items.pop();
    else if (report.analysis) delete report.analysis;
    else if (report.warning && report.warning !== "未完成") report.warning = "未完成";
    else throw new Error("预算不够显示画像");
  }
  return format() + "\n";
}

type Options = {
  workspace: string;
  allow?: string;
  rules?: string;
  budget?: string;
  json?: boolean;
  dryRun?: boolean;
  model?: string;
  maxTokens?: string;
  brief?: boolean;
};

function preview(planned: string[], json: boolean, budget: number, maxTokens?: number) {
  if (json) {
    const choice = planned.length ? { planned } : { candidates: files };
    return JSON.stringify({
      status: "preview",
      ...choice,
      bytesRead: 0,
      modelTokens: 0,
      budget,
      maxTokens,
      provider: maxTokens ? "OpenAI" : undefined,
    });
  }
  const summary = planned.length
    ? `拟读（未访问）：${planned.join("、")}`
    : `候选（未访问）：${files.join("、")}\n用 --allow package.json,AGENTS.md 点名后才读取。`;
  const details = planned.length
    ? [summary, "去掉 --dry-run 后才会按顺序读取。遇到权限拒绝立即停止。"]
    : [
        "选择本次画像的依据（尚未访问工作区）",
        `技术栈与脚本  ${files.slice(0, 5).join("、")}`,
        `项目约定      ${files.slice(5).join("、")}`,
        "已有任务      用 --rules <rules.json 路径> 单独指定",
        "",
        "只读点名的文件，例如在原命令后加 --allow package.json,AGENTS.md",
        "想先核对清单，可同时加 --dry-run。",
      ];
  if (maxTokens) return `${summary}\n执行时会将特征和指定的说明发给 OpenAI，上限 ${maxTokens} Token。`;
  details.push(`不保存、不启动任务、不调用模型。输出上限 ${budget} 字节。`);
  const full = details.join("\n");
  return Buffer.byteLength(full) + 1 <= budget ? full : summary;
}

export async function profile({
  workspace,
  allow,
  rules,
  budget: limit = "2048",
  json = false,
  dryRun,
  model,
  maxTokens,
  brief,
}: Options) {
  const budget = Number(limit);
  if (!/^\d+$/.test(limit) || budget < 256 || budget > 8192) throw new Error("--budget 要写 256 到 8192 的整数");
  if (!model && (brief || maxTokens !== undefined))
    throw new Error("--brief-stdin 和 --max-tokens 需要 --openai-model");
  const tokens = Number(maxTokens ?? 1_000_000);
  if ((maxTokens && !/^\d+$/.test(maxTokens)) || tokens < 1 || tokens > 1_000_000)
    throw new Error("--max-tokens 要写 1 到 1000000 的整数");
  const selected = [...new Set(allow?.split(",").map((name) => name.trim()))];
  if (selected.some((name) => !files.includes(name)))
    throw new Error(`--allow 只能从以下文件选择：${files.join("、")}`);
  if (rules && path.basename(rules) !== "rules.json") throw new Error("--rules 只能指定 rules.json");
  const root = localPath(workspace);
  const rulesFile = rules && localPath(rules);
  const planned = [...selected];
  if (rulesFile) planned.push("rules.json");
  if (brief) planned.push("stdin");
  if (!planned.length || dryRun)
    return {
      output: preview(planned, json, budget, planned.length && model ? tokens : undefined) + "\n",
      blocked: false,
    };
  const report: Profile = {
    workspace: [],
    user: [],
    suggestions: [],
    sources: [],
    skipped: [],
    filesRead: 0,
    bytesRead: 0,
    budget,
    truncated: false,
    modelTokens: 0,
  };
  const data = new Map<string, string>();
  try {
    if (selected.length) directory(root, "workspace");
    for (const name of selected) {
      const text = read(path.join(root, name), report);
      if (text !== undefined) data.set(name, text);
    }
    if (rulesFile) {
      directory(path.dirname(rulesFile), "rules.json");
      const text = read(rulesFile, report);
      if (text !== undefined) {
        try {
          report.user = habits(text, root);
          report.sources.push("rules.json");
        } catch {
          report.skipped.push("rules.json（格式无效）");
        }
      }
    }
  } catch (error) {
    if (!(error instanceof Blocked)) throw error;
    const { bytesRead, filesRead } = report;
    const label = error.message === "workspace" ? "工作目录" : `「${error.message}」`;
    const next =
      error.message === "workspace"
        ? "请改用有权读取的目录。"
        : error.message === "rules.json"
          ? "只分析项目文件时，可去掉 --rules。"
          : "可用 --allow 只选择有权读取的文件。";
    const output = json
      ? JSON.stringify({ status: "blocked", denied: error.message, filesRead, bytesRead, modelTokens: 0, budget })
      : `无权读取${label}，已停止。已读 ${filesRead} 份（${bytesRead} 字节），未生成画像。\n${next}`;
    return { output: output + "\n", blocked: true };
  }
  summarize(data, report);
  report.sources.push(...data.keys());
  if (model) {
    const words = brief ? await readBrief() : undefined;
    if (words || report.workspace.length || report.user.length) {
      const result = await analyze(model, tokens, { workspace: report.workspace, user: report.user, brief: words });
      Object.assign(report, result);
      if (result.analysis) report.suggestions = [];
    }
  }
  if (data.size && !report.workspace.length) report.workspace.push("所选资料中未找到可确认的开发特征");
  return { output: render(report, json), blocked: false };
}
