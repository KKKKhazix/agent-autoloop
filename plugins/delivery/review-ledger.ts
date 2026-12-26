import { createHash } from "node:crypto";
import type { Finding } from "./review.ts";

const SECTION = "## Codex 审查";
const ROUND = /^第 (\d+) 轮(复核)?（([^）\n]+)，([a-z]+(?: \+ [a-z]+)*)，审到 ([0-9a-f]{7,40})）：/gm;
const ITEM = /^(\d+)\. /;
const isRoundLine = (line: string) => /^第 \d+ 轮(?:复核)?（/.test(line);
const isLowHeader = (line: string) => /^(?:低风险|建议)（/.test(line);
/** How a 处理 reply opens when the code stays as it is. */
const KEPT_HANDLING =
  /^(?:不改|不修改|不采纳|保留|误报|不成立|不适用|无需|维持|设计如此|有意|不做|暂不|已知|代码不改|说明不改|按既有|按现有)/;
/** Include adding checks and removing code, even in replies opening with 接受. */
const FIX_CLAIM = /已(?:经)?(?:将|把|统一|修|改|补|重写|新增|增加|添加|加了|加入|删|移除|调整|替换|更新)|修好|改好/;
function keptHandling(text: string) {
  const reply = text.replaceAll("**", "").replaceAll("__", "");
  if (!reply.startsWith("接受")) return KEPT_HANDLING.test(reply);
  // Verification and evidence can describe earlier rounds. Read the decision alone.
  const decision = reply.split(/(?:经)?核实：|不做成检查：|(?:新增)?检查：|结构：/, 1)[0];
  // Only a whole-decision "no change" can turn an existing safeguard into context.
  // "Not changing the API" leaves changes to the implementation in scope.
  const unchanged =
    /^(?:这次|本轮|本次)?(?:不改|不修改|无需(?:重复|再)?(?:修改(?:代码)?|修复|改动|变动)|保留现状|维持原状)$/;
  const prior =
    /^(?:(?:因为|由于)?(?:上轮|上一轮|上次|之前|此前|原先)|原有|现有|既有).*?(?=[本这该]\s*(?:轮|次|[Pp][Rr]|合并请求|提交)|现在|但|另(?:外)?已|同时已|且已|$)/;
  // A ledger entry is not a change to the repository.
  const recorded = /^已(?:经)?(?:将|把)(?:风险|原因|理由)(?:写入|记入|记录在)(?:审查|评审)记录$/;
  let parts = decision.split(/[，。；,;\n]/).map((p) => p.trim());
  if (parts.some((p) => unchanged.test(p))) parts = parts.map((p) => p.replace(prior, ""));
  parts = parts.filter((p) => p && !recorded.test(p));
  if (parts.some((p) => FIX_CLAIM.test(p))) return false;
  // Bare acceptance and accepting a suggestion need evidence even with an unfamiliar verb.
  if (parts[0] === "接受" || decision.startsWith("接受建议"))
    return KEPT_HANDLING.test(
      parts
        .join("\n")
        .replace(/^接受(?:建议)?\s*(?:本次|本轮|这次)?/, "")
        .trimStart(),
    );
  return true;
}

function section(body: string) {
  return /^## Codex 审查[ \t]*(?:\n|$(?![\s\S]))([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(body);
}

/** Normalize editable 处理： answers (including multi-line replies and minor whitespace changes) while keeping every
 * finding's title, how, text, low-risk items, and round headers strictly bound to the digest. */
function normalizeForDigest(slice: string) {
  const lines = slice.split("\n");
  const out: string[] = [];
  let inHandling = false;
  for (const raw of lines) {
    const line = raw.replace(/[ \t]+$/g, "");
    if (inHandling) {
      if (ITEM.test(line) || isLowHeader(line) || isRoundLine(line)) {
        inHandling = false;
        out.push(line);
      }
      continue;
    }
    if (/^[ \t]+处理：/.test(line)) {
      out.push("   处理：");
      inHandling = true;
      continue;
    }
    out.push(line);
  }
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function ledger(description: string | null | undefined) {
  const body = (description ?? "").replaceAll("\r\n", "\n");
  const match = section(body);
  const record = match?.[1] ?? "";
  const matches = [...record.matchAll(ROUND)];
  const rounds = matches.map(([, number, recheck, signature, effort, head], index) => {
    const text = record.slice(matches[index].index, matches[index + 1]?.index).trim();
    const prefix = record.slice(0, matches[index + 1]?.index);
    const handlings = new Map<number, string>();
    const titles = new Map<number, string>();
    let itemNum: number | undefined;
    let inReply = false;
    for (const line of text.split("\n")) {
      const m = ITEM.exec(line);
      if (m) {
        itemNum = Number(m[1]);
        handlings.set(itemNum, "");
        titles.set(itemNum, line.slice(m[0].length));
        inReply = false;
      } else if (isRoundLine(line) || isLowHeader(line)) {
        itemNum = undefined;
        inReply = false;
      } else if (itemNum !== undefined) {
        const h = /^ +处理：(.*)$/.exec(line);
        if (h) {
          inReply = true;
          handlings.set(itemNum, h[1].trim());
        } else if (inReply && line.trim()) {
          handlings.set(itemNum, `${handlings.get(itemNum) ?? ""}\n${line.trim()}`.trim());
        }
      }
    }
    const claimedFixed = [...handlings]
      .filter(([, reply]) => reply.length > 0 && !keptHandling(reply))
      .map(([num]) => num);
    return {
      number: Number(number),
      kind: (recheck ? "recheck" : "review") as "review" | "recheck",
      signature,
      effort,
      head,
      text,
      // High and medium findings are numbered and require the lead agent's decision; low findings are bulleted only.
      actionable: handlings.size,
      // Items whose 处理： claims a code fix rather than an explicit 不改/保留/误报 decision.
      claimedFixed,
      // Each numbered item's heading line, as the record shows it: "**[中] path:line and the problem**".
      titles,
      // Bind all earlier rounds too. Removing or editing an old finding invalidates the latest proof, while
      // multi-line 处理： replies and trailing spaces do not trigger false tampering rejections.
      digest: createHash("sha256").update(normalizeForDigest(prefix)).digest("hex"),
      legacyDigest: createHash("sha256")
        .update(prefix.replace(/^   处理：[^\n]*$/gm, "   处理：").trim())
        .digest("hex"),
    };
  });
  const waiting = new Map<number, boolean>();
  let current: number | undefined;
  let readingHandling = false;
  for (const line of record.split("\n")) {
    const item = ITEM.exec(line);
    if (item) {
      current = Number(item[1]);
      waiting.set(current, true);
      readingHandling = false;
    } else if (isRoundLine(line) || isLowHeader(line)) {
      current = undefined;
      readingHandling = false;
    } else if (current !== undefined) {
      const handled = /^ +处理：(.*)$/.exec(line);
      if (handled) {
        readingHandling = true;
        if (handled[1].trim()) waiting.set(current, false);
      } else if (readingHandling && line.trim()) {
        waiting.set(current, false);
      }
    }
  }
  return {
    body,
    record: record.trim(),
    rounds,
    author: match ? (body.slice(0, match.index) + body.slice(match.index + match[0].length)).trim() : body.trim(),
    unhandled: [...waiting].filter(([, pending]) => pending).map(([item]) => item),
    numbered: Math.max(0, ...waiting.keys()),
    append(text: string) {
      if (!match) return `${body.trimEnd()}${body.trim() ? "\n\n" : ""}${SECTION}\n\n${text}\n`;
      const end = match.index + match[0].length;
      const rest = body.slice(end);
      return `${body.slice(0, end).trimEnd()}\n\n${text}\n${rest ? `\n${rest}` : ""}`;
    },
  };
}

/** A fix recheck has already run (or a legacy PR already went through two actionable rounds): no further review round. */
export const recheckDone = (current: ReturnType<typeof ledger>) =>
  current.rounds.some((round) => round.kind === "recheck") ||
  (current.rounds.length >= 2 && current.rounds.slice(-2).every((round) => round.actionable > 0));

const LEAD_DECIDES =
  "审查器只列风险清单、不作通过或拒绝裁决：请负责人逐条核实高、中风险条目，在每条下方写明修法或不改理由后再交付。";
const RECHECK_DONE =
  "复核清单已出，不再进行下一轮审查：请负责人逐条核实，修好或在每条下方写明不改理由后重交即可进入检查与合并。";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export function renderRound(
  current: ReturnType<typeof ledger>,
  signature: string,
  effort: string[],
  head: string,
  findings: Finding[],
  options: { recheck?: boolean } = {},
) {
  const kind = options.recheck ? "复核" : "";
  const header = `第 ${current.rounds.length + 1} 轮${kind}（${signature}，${effort.join(" + ")}，审到 ${head}）：`;
  if (!findings.length) return `${header}没有发现问题。`;
  const high = findings.filter((finding) => finding.level === "high");
  const medium = findings.filter((finding) => finding.level === "medium");
  const low = findings.filter((finding) => finding.level === "low");
  const actionable = [...high, ...medium];
  return [
    `${header}高风险 ${high.length} 条，中风险 ${medium.length} 条，低风险 ${low.length} 条。`,
    ...(actionable.length ? [`\n${options.recheck ? RECHECK_DONE : LEAD_DECIDES}`] : []),
    ...actionable.map(({ level, title, how, text }, index) => {
      const tag = level === "high" ? "高" : "中";
      const body = `怎么发生：${how}\n${text}`
        .replaceAll("\r\n", "\n")
        .split("\n")
        .map((line) => (line ? `   ${line}` : ""))
        .join("\n");
      return `\n${current.numbered + index + 1}. **[${tag}] ${oneLine(title)}**\n\n${body}\n\n   处理：`;
    }),
    ...(low.length
      ? [
          "\n低风险（仅供参考，不强制处理）：\n",
          ...low.map(
            ({ title, how, text }) =>
              `- **${oneLine(title)}**：${oneLine(how).replace(/[。.]$/, "")}。${oneLine(text)}`,
          ),
        ]
      : []),
  ].join("\n");
}
