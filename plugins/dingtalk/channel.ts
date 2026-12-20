// DingTalk, through the official Stream mode and AI card (AIMarkdown) APIs: the app's credentials hold a long
// connection that brings clicks back, so this machine needs no public address. Only one listener can hold an app's
// Stream connection, so run this in one place.
//   "channels": { "dingtalk": { "key": "…", "clientId": "…", "clientSecret": "…", "userId": "staff-xxx" } } in config.json
//   "channels": { "dingtalk": { "name": "钉钉", "answerers": ["staff-xxx"] } } in rules.json: who may answer.
// userId is a staffId for the robot's single chat; conversationId (openConversationId) sends to a group where the robot
// is a member instead. robotCode defaults to clientId; templateId defaults to DingTalk's AI Markdown card template;
// logo is an optional picture URL or mediaId shown in the card header.
// The AI Markdown card has buttons only: there is no text box, so an answer is one of the offered options. With
// "links": true in rules.json the card also carries a link button that opens the answer page in a browser.
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { Card, ChannelContext } from "../../host/channels.ts";
import { fit } from "../../worker/contract.ts";

const API_BASE = "https://api.dingtalk.com";
const CARD_CALLBACK_TOPIC = "/v1.0/card/instances/callback";
const AI_MARKDOWN_TEMPLATE = "382e4302-551d-4880-bf29-a30acfab2e71.schema";
// The AI Markdown template draws its sections in this order.
const ORDER = ["msgTitle", "msgContent", "staticMsgContent", "msgTextList", "msgImages", "msgSlider", "msgButtons"];
// AI card states: 1 processing, 2 streaming, 3 finished, 4 executing, 5 failed. The default template enables 1/2/3; a
// card that already has all its words (open with buttons, answered, closed) is finished. The answer itself is
// "decided", where the scheduler picks the rule up and moves the card on; 4 (executing) is not enabled on the default
// template, so sending it would leave the card on the template's default state instead.
const FLOW_FINISHED = "3";
// The template's Markdown supports <font> tokens: a footnote-sized gray note for hints, matching the card's own text.
const HINT_FONT = "<font sizeToken=common_footnote_text_style__font_size colorTokenV2=common_gray3_color>";

/** What became of the card, in the words the Feishu channel uses, so one option reads the same on every channel. */
function outcomeOf(card: Card) {
  const chosen = card.choice === null ? card.answer : card.options[card.choice];
  if (card.state === "decided") return `你选了「${chosen}」，已记录，等待处理。`;
  if (card.state === "done") return `你选了「${chosen}」。${card.result ? `已执行：${card.result}` : "已执行。"}`;
  if (card.state === "closed" && card.kind === "ask") return `不用决定了：${card.result ?? ""}`;
  return card.state === "closed" && card.result ? card.result : null;
}

/** The words on the card: where it came from, its text, the hint while it is open, and once answered, what became of
 * it. */
export function markdown(card: Card) {
  const lines: string[] = [];
  if (card.rule && card.rule !== card.title) lines.push(`来源：${card.rule}`);
  if (card.text) lines.push(card.text);
  if (card.state === "open") {
    if (card.options.length > 0) lines.push(`${HINT_FONT}请点击下方按钮选择：</font>`);
  } else {
    const outcome = outcomeOf(card);
    // A divider sets the result apart from what the agent wrote, the way the card's own sections are split.
    if (outcome) lines.push(`***\n\n**${outcome}**`);
  }
  if (card.kind === "notice" && card.answer) lines.push(`处理说明：${card.answer}`);
  return lines.join("\n\n");
}

/** Which AI card state the card is in: every card this channel sends already has its words, so it is finished. */
export function flowStatus(_card: Card) {
  return FLOW_FINISHED;
}

/** The buttons: the options while the card is open (the recommended one in blue, and a notice's sole option), and a
 * link button to the card's answer page when the channel is allowed to send links. A link button jumps with
 * url/iosUrl instead of calling back with request. */
export function buttonsOf(card: Card) {
  const buttons: Record<string, unknown>[] = [];
  if (card.state === "open") {
    for (const [index, option] of card.options.entries()) {
      buttons.push({
        id: `opt_${index}`,
        text: fit(option, 42),
        color: index === card.recommend || (card.kind === "notice" && card.options.length === 1) ? "blue" : "gray",
        request: true,
      });
    }
  }
  if (card.link) buttons.push({ text: "在网页中打开", color: "gray", url: card.link, iosUrl: card.link });
  return buttons;
}

/** What the chat list and a push notification show for this card. */
export function previewOf(card: Card) {
  const prefix =
    card.state === "open"
      ? card.kind === "ask"
        ? "待你决定："
        : ""
      : card.state === "decided"
        ? "已回复："
        : card.state === "done"
          ? "已完成："
          : "已结束：";
  return fit(prefix + card.title, 40);
}

/** One card as cardParamMap: the same words in msgContent (streaming) and staticMsgContent (settled), with the card's
 * state, the template config and the sys_full_json_obj holding layout order and buttons. */
export function render(card: Card, logo = "") {
  const words = markdown(card);
  const buttons = buttonsOf(card);
  const full: Record<string, unknown> = { order: ORDER };
  if (buttons.length > 0) full.msgButtons = buttons;
  const data: Record<string, string> = {
    msgTitle: fit(card.title, 64),
    msgContent: words,
    staticMsgContent: words,
    flowStatus: flowStatus(card),
    config: JSON.stringify({ autoLayout: true }),
    sys_full_json_obj: JSON.stringify(full),
  };
  if (logo) data.logo = logo;
  return data;
}

/** The instance id we give a card: the card number is in it, so a click still finds its card after a restart. */
export function trackOf(card: Pick<Card, "id">) {
  return `agent-autoloop-card-${card.id}-${randomUUID().slice(0, 8)}`;
}

/** What a click on an option carries: which card, which option, who clicked, and the instance it was sent as. */
export function parseCallback(data: any): { id: number; choice: number; by: string; ref: string } | null {
  if (!data || typeof data !== "object") return null;
  const ref = typeof data.outTrackId === "string" ? data.outTrackId : "";
  const found = /^agent-autoloop-card-(\d+)-/.exec(ref);
  if (!found) return null;
  let content = data.content ?? data.value ?? {};
  if (typeof content === "string") {
    try {
      content = JSON.parse(content);
    } catch {
      return null;
    }
  }
  const privateData = content?.cardPrivateData ?? {};
  // The option's id (opt_0…) travels in params.id; actionIds holds the node id the card editor made up.
  const action = String(privateData.params?.id ?? privateData.actionIds?.[0] ?? "");
  const option = /^opt_(\d+)$/.exec(action);
  if (!option) return null;
  return { id: Number(found[1]), choice: Number(option[1]), by: String(data.userId ?? ""), ref };
}

/** DingTalk's error body as one line: the code and what it says, which for a missing permission names it. */
function explain(text: string) {
  try {
    const body = JSON.parse(text);
    const said = [body?.code, body?.message].filter(Boolean).join("：");
    if (said) return fit(said.replace(/\s+/g, " "), 300);
  } catch {
    // Not JSON: fall through to the words themselves.
  }
  return fit(text.replace(/\s+/g, " ").trim(), 300) || "没有说明原因";
}

/** A card call that answered 200 can still say it failed, or that one of the places it should land did not get it. */
function failedDelivery(result: any) {
  const results = result?.result?.deliverResults;
  if (!Array.isArray(results)) return null;
  const bad = results.find((one: any) => one && one.success === false);
  return bad ? `${bad.spaceType ?? "投放"} ${bad.errorMsg ?? "没有说明原因"}` : null;
}

export default async function dingtalk({ hub, options, log, signal }: ChannelContext) {
  const apiBase = String(options.apiBase ?? API_BASE).replace(/\/+$/, "");
  const clientId = String(options.clientId ?? "");
  const clientSecret = String(options.clientSecret ?? "");
  if (!clientId || !clientSecret) {
    throw new Error("钉钉通道要在 config.json 写 clientId（AppKey）和 clientSecret（AppSecret）");
  }
  const robotCode = String(options.robotCode ?? clientId);
  const templateId = String(options.templateId ?? AI_MARKDOWN_TEMPLATE);
  const logo = typeof options.logo === "string" ? options.logo.trim() : "";
  const userId = typeof options.userId === "string" ? options.userId.trim() : "";
  const conversationId = typeof options.conversationId === "string" ? options.conversationId.trim() : "";
  if (!userId && !conversationId) {
    throw new Error(
      "钉钉通道要在 config.json 写 userId（机器人单聊的 staffId）或 conversationId（群聊的 openConversationId）",
    );
  }
  if (userId && conversationId) {
    throw new Error("钉钉通道的 userId 和 conversationId 只能写一个：单聊给 userId，群聊给 conversationId");
  }

  let token: { value: string; until: number } | null = null;
  async function accessToken(fresh = false) {
    if (!fresh && token && Date.now() < token.until) return token.value;
    const response = await fetch(`${apiBase}/v1.0/oauth2/accessToken`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok)
      throw new Error(`取钉钉 accessToken 失败（HTTP ${response.status}）：${explain(await response.text())}`);
    const body = (await response.json()) as { accessToken?: string; expireIn?: number };
    if (!body.accessToken) throw new Error("取钉钉 accessToken 的返回里没有 accessToken");
    token = { value: body.accessToken, until: Date.now() + Math.max(60, (body.expireIn ?? 7200) - 300) * 1000 };
    return token.value;
  }

  async function call(method: string, path: string, body: unknown) {
    let last = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(`${apiBase}${path}`, {
        method,
        headers: { "content-type": "application/json", "x-acs-dingtalk-access-token": await accessToken(attempt > 0) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) {
        const text = await response.text();
        let data: any = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          // A plain-text success or empty body: nothing more to check.
        }
        if (data && data.success === false) throw new Error(`钉钉接口 ${method} ${path} 失败：${explain(text)}`);
        return data;
      }
      last = await response.text();
      if (response.status === 401 && attempt === 0) continue;
      break;
    }
    throw new Error(`钉钉接口 ${method} ${path} 失败：${explain(last)}`);
  }

  async function putCard(outTrackId: string, card: Card) {
    await call("PUT", "/v1.0/card/instances", {
      outTrackId,
      cardData: { cardParamMap: render(card, logo) },
    });
  }

  /** Creates and delivers the card in one call, with its words and buttons already in place. Returns the instance id. */
  async function sendCard(card: Card) {
    const outTrackId = trackOf(card);
    const preview = previewOf(card);
    const target = userId ? `dtv1.card//IM_ROBOT.${userId}` : `dtv1.card//IM_GROUP.${conversationId}`;
    // The space model carries how the card shows in the chat list and in a push notification.
    const space = {
      ...(userId
        ? {
            imRobotOpenSpaceModel: {
              supportForward: false,
              lastMessageI18n: { ZH_CN: preview },
              notification: { alertContent: preview },
            },
            imRobotOpenDeliverModel: { spaceType: "IM_ROBOT" },
          }
        : {
            imGroupOpenSpaceModel: {
              supportForward: false,
              lastMessageI18n: { ZH_CN: preview },
              notification: { alertContent: preview },
            },
            imGroupOpenDeliverModel: { robotCode },
          }),
    };
    const result = await call("POST", "/v1.0/card/instances/createAndDeliver", {
      cardTemplateId: templateId,
      outTrackId,
      cardData: { cardParamMap: render(card, logo) },
      callbackType: "STREAM",
      userIdType: 1,
      openSpaceId: target,
      ...space,
    });
    // The call answers 200 even when the card only reached some of its places; a card nobody received is a failure.
    const notDelivered = failedDelivery(result);
    if (notDelivered) throw new Error(`钉钉卡片没投出去（${notDelivered}）`);
    return outTrackId;
  }

  async function deliver() {
    while (!signal.aborted) {
      let card: Card | null;
      try {
        ({ card } = await hub.nextCard(50));
      } catch (error) {
        log(`couldn't reach the hub: ${error}`);
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        continue;
      }
      if (!card) continue;
      try {
        let ref = card.ref;
        if (ref) {
          try {
            await putCard(ref, card);
          } catch (error) {
            // An open card keeps its buttons only as it was sent; if it can't be updated, report and let it be retried.
            // A settled card has nothing left to click: sending it again beats a card frozen before the answer.
            if (card.state === "open") throw error;
            log(`card ${card.id}: couldn't update ${ref} (${error}); sending it again`);
            ref = await sendCard(card);
          }
        } else ref = await sendCard(card);
        await hub.delivered(card.id, card.version, ref);
      } catch (error) {
        log(`card ${card.id} not sent: ${error}`);
        await hub.failed(card.id, card.version, String(error)).catch(() => {});
      }
    }
  }

  async function openStream() {
    const response = await fetch(`${apiBase}/v1.0/gateway/connections/open`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        clientId,
        clientSecret,
        ua: "agent-autoloop-dingtalk-channel",
        subscriptions: [{ type: "CALLBACK", topic: CARD_CALLBACK_TOPIC }],
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok)
      throw new Error(`开 Stream 连接失败（HTTP ${response.status}）：${explain(await response.text())}`);
    const body = (await response.json()) as { endpoint?: string; ticket?: string };
    if (!body.endpoint || !body.ticket) throw new Error("开 Stream 连接没拿到 endpoint/ticket");
    return { endpoint: body.endpoint, ticket: body.ticket };
  }

  async function frame(socket: WebSocket, raw: string) {
    let message: { type?: string; headers?: Record<string, string>; data?: unknown };
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    const headers = message.headers ?? {};
    if (message.type === "SYSTEM") {
      if (headers.topic === "ping") {
        // The gateway asks on the same socket; replying to it is what keeps the connection counted as alive.
        socket.send(JSON.stringify({ code: 200, headers, message: "OK", data: message.data }));
      } else if (headers.topic === "disconnect") {
        socket.close();
      }
      return;
    }
    if (message.type !== "CALLBACK") return;
    if (headers.topic === CARD_CALLBACK_TOPIC) {
      try {
        let data = message.data;
        if (typeof data === "string") data = JSON.parse(data);
        const clicked = parseCallback(data);
        if (clicked) {
          const answer = await hub.answer(clicked.id, { choice: clicked.choice, by: clicked.by, ref: clicked.ref });
          log(
            `card ${clicked.id}: chose ${clicked.choice} by ${clicked.by}, ${answer.changed ? "counted" : "already settled"}`,
          );
        }
      } catch (error) {
        log(`click not handled: ${error}`);
      }
    }
    // Acknowledge every callback, known or not, or the gateway retries it for about a minute.
    socket.send(
      JSON.stringify({
        code: 200,
        headers: { contentType: "application/json", messageId: headers.messageId },
        message: "OK",
        data: JSON.stringify({ response: "" }),
      }),
    );
  }

  async function listen() {
    let failures = 0;
    while (!signal.aborted) {
      try {
        const { endpoint, ticket } = await openStream();
        await new Promise<void>((resolve) => {
          const socket = new WebSocket(`${endpoint}?ticket=${encodeURIComponent(ticket)}`);
          const stop = () => {
            try {
              socket.close();
            } catch {
              // already closing
            }
          };
          signal.addEventListener("abort", stop, { once: true });
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            signal.removeEventListener("abort", stop);
            resolve();
          };
          socket.addEventListener("open", () => {
            failures = 0;
            log("钉钉 Stream 已连接");
          });
          socket.addEventListener("message", (event) => {
            void frame(socket, String(event.data)).catch((error) => log(`frame 处理失败：${error}`));
          });
          socket.addEventListener("close", finish);
          socket.addEventListener("error", finish);
        });
      } catch (error) {
        log(`钉钉 Stream 连接失败：${error}`);
      }
      if (signal.aborted) break;
      failures = Math.min(failures + 1, 6);
      await wait(Math.min(1_000 * 2 ** failures, 60_000), undefined, { signal }).catch(() => {});
    }
  }

  await Promise.all([deliver(), listen()]);
}
