// Deploy only the branch named by the rule and only once for a particular approval.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Job } from "../../protocol/job.ts";
import { fit } from "../../worker/contract.ts";
import { receiptBlock } from "../delivery/input.ts";
import { git } from "../delivery/project.ts";
import { execute, lastLines, type Args, type Execution } from "./commands.ts";
import {
  cleanTree,
  inspect,
  liveVersion,
  readConfig,
  Refusal,
  requireWorktreeHead,
  snapshot,
  type Config,
} from "./project.ts";

type Context = Job["context"];
type About = {
  v: 1;
  project: string;
  branch: string;
  sha: string;
  live: string | null;
  feature: string;
  configSha: string;
};
const projectName = /^[a-z0-9][a-z0-9-]{0,39}$/;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const isLive = (value: string | null, sha: string) => !!value && value.length >= 7 && sha.startsWith(value);
const sameLive = (a: string | null, b: string | null) => a === b || (!!a && !!b && (isLive(a, b) || isLive(b, a)));
const titleOf = (project: string, sha: string) => `${project} 部署审批：${sha.slice(0, 8)}`;
const receipt = (summary: string, body: object) => `${summary}\n${receiptBlock(body)}`;
function notice(title: string, text = title, fyi = false) {
  const headline = fit(title.split(/\r?\n/)[0], 200);
  return receipt(headline, { notice: [{ title: headline, text: fit(text, 4000), ...(fyi && { fyi }) }] });
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const rollback = (config: Config) =>
  config.rollback === null ? "**本项目不能回滚，确认无误再批**" : fit(config.rollback, 500);
const validFeature = (value: string) =>
  !!value && !value.startsWith("-") && [...value].length <= 80 && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value);

function approved(answer: Context["answers"][number]): About | undefined {
  try {
    const a = JSON.parse(answer.about);
    if (
      a?.v === 1 &&
      typeof a.project === "string" &&
      projectName.test(a.project) &&
      typeof a.branch === "string" &&
      typeof a.sha === "string" &&
      oid.test(a.sha) &&
      typeof a.configSha === "string" &&
      oid.test(a.configSha) &&
      (a.live === null || (typeof a.live === "string" && /^[a-f0-9]{7,64}$/.test(a.live))) &&
      typeof a.feature === "string" &&
      (!a.feature || validFeature(a.feature)) &&
      Number.isSafeInteger(answer.card) &&
      answer.card > 0 &&
      answer.title === titleOf(a.project, a.sha) &&
      answer.options?.[0] === "批准部署 " + a.sha.slice(0, 8)
    )
      return a;
  } catch {
    /* Other agents can have cards in the same scope. */
  }
}

async function prepare(
  context: Context,
  about: About,
  state: ReturnType<typeof snapshot>,
  folder: string,
  notes: string,
  reason: string,
) {
  const { sha, project, branch, live, feature } = about;
  const { config, pushed } = state;
  if (config.feature && !validFeature(feature)) throw new Refusal("特征串不合格");
  const why = reason ? "原审批作废：" + reason + "。" : "";
  if (isLive(live, sha)) return notice(why + "生产已是这个版本", sha, true);
  const scope = inspect(sha, live, config);
  if (scope.docsOnly) return notice(why + "只改文档，不用部署", scope.description, true);
  const args = { sha, feature, since: new Date().toISOString() };
  let preflight, busy;
  if (config.preflight || config.busy) {
    using tree = cleanTree(folder, sha);
    if (config.preflight) {
      preflight = await execute(config.preflight, args, tree.cwd);
      if (!preflight.ok) return notice(why + "部署预检没通过", lastLines(preflight.output, 20, 3900));
    }
    if (config.busy) busy = await execute(config.busy, args, tree.cwd);
  }
  requireWorktreeHead(branch, sha);
  // Open cards carry neither their key nor their about. Match our title AND the full SHA on the first line.
  const resolve = [];
  let duplicate = false;
  for (const old of context.open ?? []) {
    const found = /^提交：([a-f0-9]{40}|[a-f0-9]{64})\n/.exec(old.text)?.[1];
    if (!found || old.title !== titleOf(project, found)) continue;
    if (found === sha) duplicate = true;
    else resolve.push({ card: old.card, reason: "被 " + sha.slice(0, 8) + " 取代" });
  }
  const retire = resolve.length ? { resolve: resolve.slice(0, 50) } : {};
  if (duplicate) return receipt(why + "已有待批卡", retire);
  const text = [
    "提交：" + sha,
    why,
    "目录：" + fit(process.cwd(), 300),
    "分支：" + fit(branch, 200) + "；" + (pushed ? "已推送" : "没配远端"),
    "生产现在：" + (live ?? "生产版本读不到"),
    "特征串：" + (feature || "无"),
    fit(scope.description, 1500),
    "预检：" + (preflight ? "通过\n" + lastLines(preflight.output, 4, 240) : "未配置"),
    "会打断什么：" + (busy ? (busy.ok ? "" : "查询失败\n") + lastLines(busy.output, 10, 440) : "未配置占用查询"),
    "回滚：" + rollback(config),
    "\n申请人说明\n" + fit(notes.replaceAll("```", "'''"), 700),
  ]
    .filter(Boolean)
    .join("\n");
  const title = titleOf(project, sha);
  return receipt(why + title, {
    ...retire,
    ask: [
      {
        key: "deploy-" + sha.slice(0, 12),
        title,
        text: fit(text, 4000),
        options: ["批准部署 " + sha.slice(0, 8), "先不部署"],
        about: JSON.stringify(about),
      },
    ],
  });
}

async function verify(
  config: Config,
  args: Args,
  before: string | null,
  log: string,
  cwd: string,
  deployment?: Execution,
  repeated = false,
) {
  const live = await liveVersion(config);
  // Checks expect the new version; when the deploy stopped before touching production, their failures are noise.
  const untouched = !!deployment && !deployment.ok && !!live && sameLive(live, before);
  const checks = [];
  const failed = [];
  for (const [index, command] of untouched ? [] : config.checks.entries()) {
    const check = await execute(command, args, cwd);
    if (!check.ok) failed.push(index + 1);
    checks.push(`检查 ${index + 1} ${check.ok ? "通过" : "失败"}：${lastLines(check.output, 4, 240)}`);
  }
  const info = [
    "生产现在：" + (live ?? "读不到"),
    ...(!isLive(live, args.sha) ? ["期望提交：" + args.sha] : []),
    ...(deployment && !deployment.ok ? ["部署命令失败：" + lastLines(deployment.output, 8, 700)] : []),
    ...(failed.length ? ["没过的检查：" + fit(failed.join("、"), 400)] : []),
    "回滚：" + rollback(config),
    existsSync(log) ? "报告文件：" + log : "尚无部署日志：" + log,
    fit(checks.join("\n") || (untouched ? "生产没动，没跑验活" : "未配置额外检查"), 2000),
  ].join("\n");
  if (repeated) return notice("这张卡已经执行过，请核实线上", info + "\n交主控处理");
  if (untouched) return notice("没部署，生产还是 " + live, info);
  if (!isLive(live, args.sha) || failed.length || (deployment && !deployment.ok))
    return notice("部署异常", info + "\n交主控处理");
  const title = deployment ? "已部署 " + args.sha.slice(0, 8) + "，三层验活通过" : "生产已是这个版本，验活通过";
  return notice(title, info + "\n界面可操作性和这张卡的业务验收没验，由主控收尾", true);
}

async function run(branch: string, context: Context) {
  const answers = (context.answers ?? [])
    .map((answer) => ({ answer, about: approved(answer) }))
    .filter((item) => item.about);
  const { answer, about: old } = answers.at(-1) ?? {};
  if (context.answers?.length && !old) return notice("没部署，回答没有对应的部署审批卡");
  if (answer && answer.choice !== 0) return notice("没部署", "已收到你的决定。", true);
  // An answer-only turn carries no copy of the original request. Its validated feature travels in about.
  const event = context.events.filter((e) => e.type.startsWith("deploy.")).at(-1);
  const project = event ? /^deploy\.([a-z0-9][a-z0-9-]{0,39})\.requested$/.exec(event.type)?.[1] : old?.project;
  if (!project) return notice("没部署，事件里的项目名或类型不合格");
  const notes = event ? [event.summary, event.detail].filter(Boolean).join("\n") : "原申请见上一张审批卡。";
  const home = process.env.AGENT_AUTOLOOP_HOME;
  if (!home) throw new Error("读不到中台数据目录");
  const folder = join(home, "deploy", old?.project ?? project);
  const ledger = join(folder, `card-${answer?.card}.started`);
  const log = join(folder, `card-${answer?.card}.log`);
  async function replay(a: About) {
    try {
      const { config } = readConfig(a.sha);
      let since = "";
      try {
        since = JSON.parse(readFileSync(ledger, "utf8")).since ?? "";
      } catch {
        /* A crashed writer can leave an empty marker. */
      }
      using tree = cleanTree(folder, a.sha);
      return await verify(config, { sha: a.sha, feature: a.feature, since }, a.live, log, tree.cwd, undefined, true);
    } catch (error) {
      return notice("这张卡已经执行过，请核实线上", message(error) + "\n报告文件：" + log + "，交主控处理");
    }
  }
  if (old && existsSync(ledger)) return replay(old);
  let reason = "";
  try {
    const state = snapshot(branch);
    const { sha, configSha, config } = state;
    const row = event?.detail?.split(/\r?\n/).find((line) => line.startsWith("feature:"));
    const feature = event ? (row?.slice(8).trim() ?? "") : (old?.feature ?? "");
    if ((row !== undefined || config.feature) && !validFeature(feature)) throw new Refusal("特征串不合格");
    const live = await liveVersion(config);
    const about: About = { v: 1, project, branch, sha, live, feature, configSha };
    if (old) {
      if (old.sha !== sha) reason = "分支提交变了";
      else if (old.project !== project || old.branch !== branch) reason = "项目或分支变了";
      else if (old.configSha !== configSha) reason = "部署配置变了";
      else if (old.feature !== feature) reason = "特征串变了";
      else if (!sameLive(old.live, live) && !isLive(live, sha)) reason = "生产版本变了";
    }
    if (!old || reason) return await prepare(context, about, state, join(home, "deploy", project), notes, reason);
    let started = false;
    try {
      using tree = cleanTree(folder, sha);
      const args = { sha, feature, since: new Date().toISOString() };
      if (isLive(live, sha)) return await verify(config, args, live, log, tree.cwd);
      // The health request can take seconds. Never spend the approval if the branch moved while it was in flight.
      if (git(process.cwd(), "rev-parse", "--verify", "refs/heads/" + branch) !== sha) {
        const current = snapshot(branch);
        return await prepare(
          context,
          { ...about, sha: current.sha, configSha: current.configSha, live: await liveVersion(current.config) },
          current,
          folder,
          notes,
          "分支提交变了",
        );
      }
      requireWorktreeHead(branch, sha);
      try {
        writeFileSync(ledger, JSON.stringify({ sha, since: args.since }), { flag: "wx", mode: 0o600, flush: true });
        started = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return await replay(old);
        if (existsSync(ledger))
          return notice("部署异常，交主控处理", "落账时出错：" + message(error) + "\n报告文件：" + log);
        throw error;
      }
      const result = await execute(config.deploy, args, tree.cwd, { project, log });
      return await verify(config, args, live, log, tree.cwd, result);
    } catch (error) {
      if (!started && !existsSync(ledger)) throw error;
      return notice(
        "部署异常，交主控处理",
        `生产现在：${(await liveVersion(config)) ?? "读不到"}\n原因：${message(error)}\n报告文件：${log}\n回滚：${rollback(config)}`,
      );
    }
  } catch (error) {
    if (error instanceof Refusal) return notice((old ? "原审批作废：" : "") + error.message);
    throw error;
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { branch: { type: "string" } } });
    if (!values.branch) throw new Refusal("规则缺少部署分支");
    const context = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_CONTEXT!, "utf8"));
    console.log(await run(values.branch, context));
  } catch (error) {
    if (error instanceof Refusal) console.log(notice(error.message));
    else if ((error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS"))
      console.log(notice("部署规则参数写错了，请填写 --branch 和分支名"));
    else {
      console.error("没跑成：" + message(error));
      process.exitCode = 1;
    }
  }
}
