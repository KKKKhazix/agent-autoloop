import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { eventRule, typeMatches, type Rules } from "../kernel/rules.ts";
import { parseRules } from "../protocol/rules.ts";
import { analyze, readBrief, type Evidence } from "./profile-analysis.ts";
import { gitActivity } from "./profile-git.ts";
import { publicPRs, skillsInventory, attemptHistory } from "./profile-sources.ts";

const files = [
  "package.json",
  "tsconfig.json",
  "pyproject.toml",
  "go.mod",
  "Cargo.toml",
  "requirements.txt",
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
  activity?: string[];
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
    if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && path.relative(dir, realpathSync(dir)) === "")
      return;
  } catch (error) {
    if (denied(error)) throw new Blocked(scope);
  }
  throw new Error("请指定实际目录，路径不能经过链接");
}

function read(file: string, report: Profile, prefix = "") {
  const name = prefix + path.basename(file);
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

function habits(config: Rules, root: string) {
  const rules = config.rules.filter(({ cwd }) => {
    const dir = cwd.replace(/^~[\\/]/, () => homedir() + path.sep);
    return path.isAbsolute(dir) && path.relative(root, dir) === "";
  });
  if (!rules.length) return [];
  const count = rules.filter((rule) => "cron" in rule.when).length;
  const tools = new Set(rules.map((rule) => config.agents[rule.to].use));
  const known = ["codex", "claude", "acp", "dsh", "zcode", "command"].filter((name) => tools.has(name));
  const user = [`本项目共 ${rules.length} 条规则，定时 ${count} 条，事件触发 ${rules.length - count} 条`];
  if (known.length) user.push(`使用 ${known.join("、")}`);
  if (rules.some((rule) => rule.resume)) user.push("已启用会话续接");
  if (rules.some((rule) => rule.parallel)) user.push("有按事项分开处理的任务");
  if (rules.every((rule) => config.agents[rule.to].access === "read")) user.push("主 Agent 均配置为 read");
  if (rules.every((rule) => rule.tell === "needed")) user.push("只在有卡片时通知");
  return user;
}

function ruleSummary(config: Rules) {
  const rules = config.rules;
  const cron = rules.filter((rule) => !eventRule(rule)).length;
  const facts = [`全部 ${rules.length} 条规则，定时 ${cron} 条、事件 ${rules.length - cron} 条，仅表示配置`];
  const paths: string[] = [];
  for (const [i, { emits }] of rules.entries()) {
    if (!emits) continue;
    for (const [j, rule] of rules.entries()) {
      if (!eventRule(rule) || rule.when.source !== emits.source) continue;
      const types = rule.when.types;
      if (emits.types.some((t) => typeMatches(types, t) || types.some((pattern) => typeMatches([t], pattern))))
        paths.push(`${i + 1}→${j + 1}`);
      if (paths.length === 20) return [...facts, "可能的触发关系（前 20 条，按配置顺序编号）：" + paths.join("、")];
    }
  }
  if (paths.length) facts.push("可能的触发关系（按配置顺序编号）：" + paths.join("、"));
  return facts;
}

function history(text: string) {
  try {
    const { runs } = JSON.parse(text);
    if (!Array.isArray(runs) || runs.length > 20) throw new Error();
    const seen = new Set<number>();
    let done = 0;
    for (const run of runs) {
      if (!Number.isSafeInteger(run.id) || run.id < 1 || seen.has(run.id) || !["done", "cancelled"].includes(run.state))
        throw new Error();
      seen.add(run.id);
      if (run.state === "done") done++;
    }
    return [`本页 ${runs.length} 轮，完成 ${done} 轮、取消 ${runs.length - done} 轮，不能据此判断全部历史或通知送达`];
  } catch {
    throw new Error("请通过管道传入一页 agent-autoloop runs --json 的结果");
  }
}

function summarize(data: Map<string, string>, skipped: string[], prefix: string) {
  const facts: string[] = [];
  const suggestions: string[] = [];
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
      skipped.push(prefix + "package.json（格式无效）");
    }
  }
  if (data.has("tsconfig.json")) stack.add("TypeScript");
  if (data.has("pyproject.toml") || data.has("requirements.txt")) stack.add("Python");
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
  if (stack.size) facts.push([...stack].join("、"));
  if (checks.size) {
    facts.push(`检查项：${[...checks].join("、")}`);
    suggestions.push("提交前核对项目检查，只汇报未通过项");
  }
  if (/\b(?:pull requests?|PRs?)\b|合并请求/i.test(docs)) {
    facts.push("文档提到合并请求");
    suggestions.push("跟进自己提交的 PR，汇总新增评审意见和 CI 失败");
  }
  const topics = Object.entries({
    任务调度: /任务调度|定时任务|task schedul/i,
    接口集成: /\bMCP\b|接口集成|webhooks?/i,
    金融时间序列: /financial markets|k-line|k 线|金融时间序列|行情预测/i,
    量化研究: /回测|因子研究|quantitative (?:research|investment)|backtest/i,
    ETF: /\bETF\b/i,
    滚动或样本外验证: /样本外|滚动验证|滚动研究|out.of.sample|\bOOS\b/i,
    数据时点: /未来函数|时点可得|\bPIT\b|point.in.time|收盘前.*可见/i,
    交易成本: /交易成本|交易费率|滑点|扣成本|transaction costs/i,
    预测和训练: /训练模型|模型训练|finetun|forecasting|训练输入/i,
    部署: /自动部署|发布流程|deployment|CI\/CD/i,
    数据处理: /数据清洗|数据管道|ETL|data pipeline/i,
  })
    .filter(([, pattern]) => pattern.test(docs))
    .map(([topic]) => topic);
  if (topics.length) facts.push("项目资料涉及：" + topics.join("、"));
  if (stack.size && !checks.size) suggestions.push("整理项目的构建和测试步骤");
  return { facts, suggestions };
}

function render(report: Profile, json: boolean) {
  const skippedCount = report.skipped.length;
  let status =
    !report.sources.length && !report.analysis ? "empty" : skippedCount || report.warning ? "partial" : "complete";
  const line = (name: string, items: string[]) => (items.length ? name + "：\n  " + items.join("\n  ") : "");
  const format = () =>
    json
      ? JSON.stringify({ status, ...report, skippedCount })
      : [
          status === "empty"
            ? "没有可用资料，未生成画像"
            : status === "partial"
              ? "工作画像（资料不全）"
              : "工作画像（只读）",
          report.analysis,
          line("项目", report.workspace),
          line("当前规则", report.user),
          line("其他证据", report.activity ?? []),
          report.warning,
          line("任务建议", report.suggestions),
          report.sources.length ? "依据：" + report.sources.join("、") : "",
          line("跳过", report.skipped),
          report.truncated ? "已按预算省略部分内容" : "",
          `已读 ${report.filesRead} 份（${report.bytesRead} 字节），跳过 ${skippedCount} 份，模型用量 ${report.modelTokens ?? "未知"} Token`,
        ]
          .filter(Boolean)
          .join("\n");
  const groups = [
    report.sources,
    report.skipped,
    report.suggestions,
    report.user,
    report.workspace,
    report.activity ?? [],
  ];
  while (Buffer.byteLength(format()) + 1 > report.budget) {
    report.truncated = true;
    const items = groups.find((group) => group.length > 1) ?? groups.find((group) => group.length);
    if (items) items.pop();
    else if (report.activity) delete report.activity;
    else if (report.analysis) {
      const lines = report.analysis.split("\n");
      lines.pop();
      if (lines.length) report.analysis = lines.join("\n");
      else {
        delete report.analysis;
        status = "partial";
        report.warning = "预算不足，画像已省略";
      }
    } else if (report.warning && report.warning !== "未完成") report.warning = "未完成";
    else throw new Error("预算不够显示画像");
  }
  return format() + "\n";
}

type Options = {
  workspace: string | string[];
  allow?: string;
  rules?: string;
  allRules?: boolean;
  gitAuthor?: string;
  githubUser?: string;
  skills?: string[];
  attempts?: string;
  runs?: boolean;
  budget?: string;
  json?: boolean;
  dryRun?: boolean;
  model?: string;
  maxTokens?: string;
  brief?: boolean;
};

function preview(planned: string[], json: boolean, budget: number, projects: number, maxTokens?: number) {
  const choice = planned.length ? { planned } : { candidates: files };
  const summary = planned.length
    ? `拟读（未访问）：${planned.join("、")}`
    : `候选（未访问）：${files.join("、")}\n用 --allow 点名后才读取。`;
  const details = planned.length
    ? [summary, "去掉 --dry-run 后才会读取。遇到权限拒绝立即停止。"]
    : [
        "选择本次画像的依据（尚未访问工作区）",
        `技术栈与脚本  ${files.slice(0, 6).join("、")}`,
        `项目约定      ${files.slice(6).join("、")}`,
        "按需另选本地 Git、规则、运行统计、技能目录或 GitHub 公开 PR。",
        "只读点名的文件，例如在原命令后加 --allow package.json,AGENTS.md",
        "想先核对清单，可同时加 --dry-run。",
      ];
  details.push(`不保存、不启动任务。输出上限 ${budget} 字节。`);
  let result = json
    ? JSON.stringify({
        status: "preview",
        ...choice,
        bytesRead: 0,
        modelTokens: 0,
        budget,
        maxTokens,
        provider: maxTokens ? "OpenAI" : undefined,
        projects: projects > 1 ? projects : undefined,
      })
    : [
        projects > 1 ? `共 ${projects} 个工作区，按指定顺序编号。` : "",
        maxTokens ? summary : details.join("\n"),
        maxTokens ? `执行时会将特征和指定的说明发给 OpenAI，上限 ${maxTokens} Token。` : "",
      ]
        .filter(Boolean)
        .join("\n");
  if (!json && !maxTokens && projects === 1 && Buffer.byteLength(result) + 1 > budget) result = summary;
  if (Buffer.byteLength(result) + 1 > budget) throw new Error("预算无法完整显示授权范围，请调大 --budget");
  return { output: result + "\n", blocked: false };
}

function rootsOf(paths: string[]) {
  if (paths.length > 16 || paths.some((d) => !d.trim())) throw new Error("每类目录最多 16 个，路径不能为空");
  const roots = paths.map(localPath);
  if (roots.some((root, i) => roots.slice(0, i).some((other) => path.relative(root, other) === "")))
    throw new Error("同一目录请只指定一次");
  return roots;
}

export async function profile(options: Options, generate = analyze) {
  const {
    workspace,
    allow,
    rules,
    allRules,
    gitAuthor,
    githubUser,
    skills = [],
    attempts,
    runs,
    model,
    maxTokens,
    brief,
    dryRun,
    json = false,
    budget: limit = "2048",
  } = options;
  const budget = Number(limit);
  if (!/^\d+$/.test(limit) || budget < 256 || budget > 8192) throw new Error("--budget 要写 256 到 8192 的整数");
  if (!model && (brief || maxTokens !== undefined))
    throw new Error("--brief-stdin 和 --max-tokens 需要 --openai-model");
  if (runs && brief) throw new Error("--runs-stdin 和 --brief-stdin 不能同时读标准输入");
  if (allRules && !rules) throw new Error("--all-rules 需要 --rules");
  if (gitAuthor !== undefined && !gitAuthor.trim()) throw new Error("--git-author 需要明确的作者名或邮箱");
  if (githubUser !== undefined && (githubUser.length > 39 || !/^[a-z0-9](?:-?[a-z0-9])*$/i.test(githubUser)))
    throw new Error("请指定有效的 GitHub 用户名");
  const tokens = Number(maxTokens ?? 1_000_000);
  if ((maxTokens && !/^\d+$/.test(maxTokens)) || tokens < 1 || tokens > 1_000_000)
    throw new Error("--max-tokens 要写 1 到 1000000 的整数");
  const selected = [...new Set(allow?.split(",").map((name) => name.trim()))];
  if (selected.some((name) => !files.includes(name)))
    throw new Error(`--allow 只能从以下文件选择：${files.join("、")}`);
  if (rules && path.basename(rules) !== "rules.json") throw new Error("--rules 只能指定 rules.json");
  const roots = rootsOf(Array.isArray(workspace) ? workspace : [workspace]);
  if (!roots.length) throw new Error("需要 --workspace");
  const skillRoots = rootsOf(skills);
  const runsDir = attempts && localPath(attempts);
  const rulesFile = rules && localPath(rules);
  const planned = [...selected];
  if (gitAuthor) planned.push("Git 作者统计");
  if (rulesFile) planned.push(allRules ? "rules.json（含全局统计）" : "rules.json");
  if (skillRoots.length) planned.push(`${skillRoots.length} 个技能目录`);
  if (runsDir) planned.push("Worker 尝试目录");
  if (runs) planned.push("runs 标准输入");
  if (brief) planned.push("stdin");
  if (githubUser) planned.push("GitHub 公开 PR（联网）");
  if (!planned.length || dryRun)
    return preview(planned, json, budget, roots.length, planned.length && model ? tokens : undefined);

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
  const facts: Evidence = { evidence: {}, active: [] };
  const now = Date.now();
  const multiple = roots.length > 1;
  const record = (id: string, values: string[], list: string[]) => {
    if (!values.length) return;
    facts.evidence[id] = values;
    list.push(`[${id}] ${values.join("；")}`);
  };
  const extra = (id: string, source: { facts: string[]; skipped?: string; matched?: number; recent?: number }) => {
    if (source.skipped) report.skipped.push(`${id}（${source.skipped}）`);
    if (!source.facts.length) return;
    report.sources.push(id);
    record(id, source.facts, (report.activity ??= []));
    if (source.recent ?? source.matched) facts.active.push(id);
  };
  let scope = "workspace";
  try {
    for (const [i, root] of roots.entries()) {
      const id = `W${i + 1}`;
      const prefix = multiple ? id + "/" : "";
      scope = multiple ? id : "workspace";
      if (selected.length || gitAuthor) directory(root, scope);
      const data = new Map<string, string>();
      for (const name of selected) {
        const text = read(path.join(root, name), report, prefix);
        if (text !== undefined) data.set(name, text);
      }
      const { facts: project, suggestions } = summarize(data, report.skipped, prefix);
      report.sources.push(...[...data.keys()].map((name) => prefix + name));
      if (data.size && !project.length) report.workspace.push(`[${id}] 所选资料中未找到可确认的开发特征`);
      record(id, project, report.workspace);
      for (const note of suggestions) report.suggestions.push(`[${id}] ${note}`);
      if (gitAuthor) {
        scope = "G" + (i + 1);
        extra(scope, gitActivity(root, gitAuthor, now));
      }
    }
    if (rulesFile) {
      scope = "rules.json";
      directory(path.dirname(rulesFile), scope);
      const text = read(rulesFile, report);
      if (text !== undefined) {
        try {
          const config = parseRules(text, now, Intl.DateTimeFormat().resolvedOptions().timeZone);
          for (const [i, root] of roots.entries()) record("R" + (i + 1), habits(config, root), report.user);
          if (allRules) record("R", ruleSummary(config), report.user);
          if (!report.user.length) report.user.push("没有指向所选目录的规则");
          report.sources.push("rules.json");
        } catch {
          report.skipped.push("rules.json（格式无效）");
        }
      }
    }
    if (skillRoots.length) {
      scope = "skills";
      for (const dir of skillRoots) directory(dir, scope);
      extra("S", skillsInventory(skillRoots));
    }
    if (runsDir) {
      scope = "attempts";
      directory(runsDir, scope);
      extra("A", attemptHistory(runsDir));
    }
    if (runs) extra("H", { facts: history(await readBrief("--runs-stdin")) });
    if (brief) facts.evidence.U = [await readBrief()];
    if (githubUser) {
      scope = "GitHub";
      extra("PR", await publicPRs(githubUser, now));
    }
  } catch (error) {
    if (!(error instanceof Blocked) && !denied(error)) throw error;
    const target = error instanceof Blocked ? error.message : scope;
    const { bytesRead, filesRead } = report;
    const label = target === "workspace" ? "工作目录" : `「${target}」`;
    const output = json
      ? JSON.stringify({ status: "blocked", denied: target, filesRead, bytesRead, modelTokens: 0, budget })
      : `无权读取${label}，已停止。已读 ${filesRead} 份（${bytesRead} 字节），未生成画像。\n请只选择有权读取的来源。`;
    return { output: output + "\n", blocked: true };
  }
  if (model && Object.keys(facts.evidence).length) {
    const result = await generate(model, tokens, facts);
    Object.assign(report, result);
    if (result.analysis) report.suggestions = [];
  }
  return { output: render(report, json), blocked: false };
}
