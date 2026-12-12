import fs from "node:fs";

type Evidence = { facts: string[]; skipped?: string };

function checkAccess(error: unknown) {
  for (const reason of [error, (error as Error)?.cause]) {
    if (["EACCES", "EPERM", "ERR_ACCESS_DENIED"].includes((reason as NodeJS.ErrnoException)?.code ?? "")) throw reason;
  }
}

function folders(roots: string[], add: (name: string) => void) {
  if (roots.length > 16) return "目录超过 16 个";
  let count = 0;
  try {
    for (const root of new Set(roots)) {
      if (!fs.lstatSync(root).isDirectory()) return "不是普通目录";
      const dir = fs.opendirSync(root);
      try {
        for (let entry; (entry = dir.readSync());) {
          if (++count > 4096) return "目录项超过 4096 条";
          if (entry.isDirectory() && !entry.name.startsWith(".")) add(entry.name);
        }
      } finally {
        dir.closeSync();
      }
    }
  } catch (error) {
    checkAccess(error);
    return "无法列出目录";
  }
}

function categories(names: Iterable<string>, groups: Record<string, RegExp>) {
  const labels = Object.keys(groups);
  const counts = new Map<string, number>();
  for (const name of names) {
    const label = labels.find((label) => groups[label].test(name)) ?? "其他";
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...labels, "其他"]
    .filter((key) => counts.has(key))
    .map((key) => `${key} ${counts.get(key)}`)
    .join("、");
}

export function skillsInventory(roots: string[]): Evidence {
  const names = new Set<string>();
  const skipped = folders(roots, (name) => names.add(name.toLowerCase().replace(/[-_@]v?\d+(?:\.\d+)*$/, "")));
  if (skipped) return { facts: [], skipped };
  const summary = categories(names, {
    研究与回测: /research|backtest|quant|stock|etf|paper|研究|回测/,
    自动化: /automat|scheduler|workflow|autoloop|cron|自动化/,
    代码: /code|develop|programming|frontend|backend|git|debug|testing|代码/,
    办公: /document|spreadsheet|presentation|excel|\bword\b|pdf|feishu|office|办公/,
    创作: /writing|writer|content|video|image|design|创作/,
  });
  return { facts: [`按目录名去重后有 ${names.size} 个技能安装候选，未核对使用记录`, summary].filter(Boolean) };
}

export function attemptHistory(root: string): Evidence {
  const runs = new Set<string>();
  let attempts = 0;
  let later = 0;
  const skipped = folders([root], (name) => {
    const match = /^([1-9]\d*)-([1-9]\d*)$/.exec(name);
    if (!match) return;
    runs.add(match[1]);
    attempts++;
    if (match[2] !== "1") later++;
  });
  if (skipped) return { facts: [], skipped };
  return { facts: [`Worker 目录可见 ${runs.size} 轮、${attempts} 次尝试，其中后续尝试 ${later} 次，结果未知`] };
}

async function search(login: string) {
  const query = new URLSearchParams({
    q: `is:pr is:public author:${login}`,
    sort: "created",
    order: "desc",
    per_page: "100",
  });
  const response = await fetch(`https://api.github.com/search/issues?${query}`, {
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
    credentials: "omit",
  });
  if (response.status === 401 || response.status === 403)
    throw Object.assign(new Error("GitHub 拒绝访问"), { code: "EACCES" });
  if (!response.ok || !response.body) throw new Error();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 4 * 1024 * 1024) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function publicPRs(login: string, now: number): Promise<Evidence & { matched?: number; recent?: number }> {
  if (login.length > 39 || !/^[a-z0-9](?:-?[a-z0-9])*$/i.test(login)) throw new Error("请指定有效的 GitHub 用户名");
  let data;
  try {
    data = await search(login);
    if (!Array.isArray(data?.items)) throw new Error();
  } catch (error) {
    checkAccess(error);
    return { facts: [], skipped: "未能取得公开 PR" };
  }
  const repos = new Set<string>();
  const seen = new Set<string>();
  const titles: string[] = [];
  let month = 0,
    quarter = 0,
    merged = 0,
    open = 0;
  for (const item of data.items.slice(0, 100)) {
    if (
      !item?.pull_request ||
      typeof item.user?.login !== "string" ||
      item.user.login.toLowerCase() !== login.toLowerCase()
    )
      continue;
    const visibility = item.repository?.visibility ?? item.visibility ?? "public";
    if (item.private || item.repository?.private || visibility !== "public") continue;
    const repo = /^https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)$/i
      .exec(item.repository_url)?.[1]
      .toLowerCase();
    if (!repo || !Number.isSafeInteger(item.number) || item.number < 1 || !["open", "closed"].includes(item.state))
      continue;
    const key = `${repo}#${item.number}`;
    const age = (now - Date.parse(item.created_at)) / 86_400_000;
    if (seen.has(key) || !Number.isFinite(age) || age < 0) continue;
    seen.add(key);
    repos.add(repo);
    if (age <= 30) month++;
    if (age <= 90) quarter++;
    if (item.pull_request.merged_at) merged++;
    else if (item.state === "open") open++;
    titles.push(typeof item.title === "string" ? item.title : "");
  }
  const summary = categories(titles, {
    修复: /^(?:fix|bugfix|hotfix)\b/i,
    功能: /^feat\b/i,
    文档: /^docs?\b/i,
    测试: /^tests?\b/i,
    维护: /^(?:refactor|ci|build|chore|perf)\b/i,
  });
  const facts = [
    `公开 PR（按创建时间取最近 100 个）核实 ${seen.size} 个，涉及 ${repos.size} 个仓库`,
    `样本中近 30 天创建 ${month} 个，近 90 天创建 ${quarter} 个`,
    `已合并 ${merged}、开放 ${open}、未合并关闭 ${seen.size - merged - open}`,
  ];
  if (summary) facts.push(`按标题前缀分组，${summary}`);
  return {
    facts,
    matched: seen.size,
    recent: quarter,
    ...(data.incomplete_results && { skipped: "GitHub 搜索结果不完整" }),
  };
}
