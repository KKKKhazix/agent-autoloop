// DingTalk, through the official Stream mode and AI card (AIMarkdown) APIs: the app's credentials hold a long
// connection that brings clicks back, so this machine needs no public address. Only one listener can hold an app's
// Stream connection, so run this in one place.
//   "channels": { "dingtalk": { "key": "…", "clientId": "…", "clientSecret": "…", "userId": "staff-xxx" } } in config.json
//   "channels": { "dingtalk": { "name": "钉钉", "answerers": ["staff-xxx"] } } in rules.json: who may answer.
// userId is a staffId for the robot's single chat; conversationId (openConversationId) sends to a group where the robot
// is a member instead. robotCode defaults to clientId; templateId defaults to DingTalk's AI Markdown card template.
// The AI Markdown card has buttons only: there is no text box, so an answer is one of the offered options.
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { Card, ChannelContext } from "../../host/channels.ts";
import { fit } from "../../worker/contract.ts";

const API_BASE = "https://api.dingtalk.com";
const CARD_CALLBACK_TOPIC = "/v1.0/card/instances/callback";
const AI_MARKDOWN_TEMPLATE = "382e4302-551d-4880-bf29-a30acfab2e71.schema";
// The AI Markdown template draws its sections in this order; msgButtons is filled while the card is open.
const ORDER = ["msgTitle", "msgContent", "staticMsgContent", "msgTextList", "msgImages", "msgSlider", "msgButtons"];

/** What became of the card, in the words the Feishu channel uses, so one option reads the same on every channel. */
function outcomeOf(card: Card) {
  const chosen = card.choice === null ? card.answer : card.options[card.choice];
  if (card.state === "decided") return `你选了「${chosen}」，已记录，等待处理。`;
  if (card.state === "done") return `你选了「${chosen}」。${card.result ? `已执行：${card.result}` : "已执行。"}`;
  if (card.state === "closed" && card.kind === "ask") return `不用决定了：${card.result ?? ""}`;
  return card.state === "closed" && card.result ? card.result : null;
}

/** The words on the card: its text, where it came from, and once answered, what became of it. */
export function markdown(card: Card) {
  const lines: string[] = [];
  if (card.rule && card.rule !== card.title) lines.push(`来源：${card.rule}`);
  if (card.text) lines.push(card.text);
  if (card.state === "open") {
    if (card.options.length > 0) lines.push("请点击下方按钮选择：");
  } else {
    const outcome = outcomeOf(card);
    if (outcome) lines.push(`**${outcome}**`);
  }
  if (card.kind === "notice" && card.answer) lines.push(`处理说明：${card.answer}`);
  return lines.join("\n\n");
}

/** One card as cardParamMap: the same words in msgContent (streaming) and staticMsgContent (settled), buttons while open. */
export function render(card: Card) {
  const words = markdown(card);
  const buttons =
    card.state === "open"
      ? card.options.map((option, index) => ({
          id: `opt_${index}`,
          text: fit(option, 30),
          color: index === card.recommend ? "blue" : "gray",
          request: true,
        }))
      : [];
  return {
    msgTitle: fit(card.title, 64),
    msgContent: words,
    staticMsgContent: words,
    sys_full_json_obj: JSON.stringify({ order: ORDER, ...(buttons.length > 0 ? { msgButtons: buttons } : {}) }),
  };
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

export default async function dingtalk({ hub, options, log, signal }: ChannelContext) {
  const apiBase = String(options.apiBase ?? API_BASE).replace(/\/+$/, "");
  const clientId = String(options.clientId ?? "");
  const clientSecret = String(options.clientSecret ?? "");
  if (!clientId || !clientSecret) {
    throw new Error("钉钉通道要在 config.json 写 clientId（AppKey）和 clientSecret（AppSecret）");
  }
  const robotCode = String(options.robotCode ?? clientId);
  const templateId = String(options.templateId ?? AI_MARKDOWN_TEMPLATE);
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
      if (response.ok) return;
      last = await response.text();
      if (response.status === 401 && attempt === 0) continue;
      break;
    }
    throw new Error(`钉钉接口 ${method} ${path} 失败：${explain(last)}`);
  }

  async function putCard(outTrackId: string, card: Card) {
    await call("PUT", "/v1.0/card/instances", {
      outTrackId,
      cardData: { cardParamMap: { ...render(card), flowStatus: 3 } },
    });
  }

  /** Creates the card instance, delivers it to the configured chat, then fills in its words. Returns the instance id. */
  async function sendCard(card: Card) {
    const outTrackId = trackOf(card);
    await call("POST", "/v1.0/card/instances", {
      cardTemplateId: templateId,
      outTrackId,
      cardData: { cardParamMap: { flowStatus: 1 } },
      callbackType: "STREAM",
      imGroupOpenSpaceModel: { supportForward: false },
      imRobotOpenSpaceModel: { supportForward: false },
    });
    const target = userId ? `dtv1.card//IM_ROBOT.${userId}` : `dtv1.card//IM_GROUP.${conversationId}`;
    const space = userId
      ? { imRobotOpenDeliverModel: { spaceType: "IM_ROBOT" } }
      : { imGroupOpenDeliverModel: { robotCode } };
    await call("POST", "/v1.0/card/instances/deliver", { outTrackId, userIdType: 1, openSpaceId: target, ...space });
    await putCard(outTrackId, card);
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
