// Failure modes: the AI card is built with the wrong template fields or delivered to the wrong space (robot single
// chat or group); a card call that answers 200 with a failed delivery counts as sent; an option click is read from
// the card editor's node id instead of params.id, or a click on some other card answers ours; a settled card still
// shows buttons. Only a local fake DingTalk API is called: no real message is sent and no Stream connection is
// opened.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import dingtalk, { markdown, parseCallback, previewOf, render, trackOf } from "../plugins/dingtalk/channel.ts";

const base: any = {
  id: 7,
  version: 1,
  ref: null,
  kind: "ask",
  state: "open",
  title: "要发布吗",
  text: "今晚 8 点发版。",
  options: ["发", "不发"],
  recommend: 0,
  choice: null,
  answer: null,
  result: null,
  link: null,
  rule: "发布检查",
};

test("dingtalk render: the open card keeps its options as buttons; an answered card drops them and says so", () => {
  const open = render(base);
  assert.equal(open.msgTitle, "要发布吗");
  assert.equal(open.msgContent, open.staticMsgContent, "the streaming and settled text are the same words");
  assert.equal(open.flowStatus, "3", "a card that already has its words is in the finished state");
  assert.deepEqual(JSON.parse(open.config), { autoLayout: true }, "the card follows a wide desktop window");
  assert.equal(open.logo, undefined, "no logo unless one is configured");
  assert.match(open.msgContent, /今晚 8 点发版/);
  assert.match(open.msgContent, /来源：发布检查/);
  assert.match(
    open.msgContent,
    /<font sizeToken=common_footnote_text_style__font_size .*>请点击下方按钮选择：<\/font>/,
  );
  const buttons = JSON.parse(open.sys_full_json_obj).msgButtons;
  assert.deepEqual(
    buttons.map((b: any) => [b.id, b.text, b.color, b.request]),
    [
      ["opt_0", "发", "blue", true],
      ["opt_1", "不发", "gray", true],
    ],
    "the recommended option is blue, every option calls back",
  );

  const logo = render(base, "https://example.com/logo.png");
  assert.equal(logo.logo, "https://example.com/logo.png");

  const decided = render({ ...base, state: "decided", choice: 0 });
  assert.equal(JSON.parse(decided.sys_full_json_obj).msgButtons, undefined);
  assert.match(decided.msgContent, /\*\*\*/, "a divider sets the answer apart from the question");
  assert.match(decided.msgContent, /\*\*你选了「发」/);

  const done = render({ ...base, state: "done", choice: 1, result: "已通知发布" });
  assert.match(done.msgContent, /已执行：已通知发布/);

  const notice = { ...base, kind: "notice", state: "closed", options: ["已处理"], choice: 0, answer: "看过了" };
  assert.match(markdown(notice), /处理说明：看过了/);
  assert.match(render(notice).msgContent, /处理说明：看过了/);

  const openNotice = { ...base, id: 8, kind: "notice", options: ["已处理"], recommend: null };
  assert.deepEqual(
    JSON.parse(render(openNotice).sys_full_json_obj).msgButtons.map((b: any) => [b.text, b.color, b.request]),
    [["已处理", "blue", true]],
    "a notice has a single blue button to say it was handled",
  );
});

test("dingtalk render: a card with a link gets a second button that opens its page instead of answering", () => {
  const open = render({ ...base, link: "https://hub.example/c/abc" });
  const buttons = JSON.parse(open.sys_full_json_obj).msgButtons;
  assert.equal(buttons.length, 3);
  assert.deepEqual(buttons[2], {
    text: "在网页中打开",
    color: "gray",
    url: "https://hub.example/c/abc",
    iosUrl: "https://hub.example/c/abc",
  });
  assert.equal("request" in buttons[2], false, "a link button opens a page, it does not call back");
  assert.equal(
    JSON.parse(render({ ...base, state: "closed", choice: 0, link: "https://hub.example/c/abc" }).sys_full_json_obj)
      .msgButtons.length,
    1,
    "the link stays after the card is answered; the option buttons go",
  );
});

test("dingtalk preview: the chat list says whether the card is waiting on you, done, or closed", () => {
  assert.equal(previewOf(base), "待你决定：要发布吗");
  assert.equal(previewOf({ ...base, kind: "notice", title: "早报" }), "早报");
  assert.equal(previewOf({ ...base, state: "decided" }), "已回复：要发布吗");
  assert.equal(previewOf({ ...base, state: "done" }), "已完成：要发布吗");
  assert.equal(previewOf({ ...base, state: "closed" }), "已结束：要发布吗");
  assert.ok([...previewOf({ ...base, title: "很".repeat(80) })].length <= 40);
});

test("dingtalk callback: the card comes from the instance id and the option from params.id", () => {
  const ref = trackOf({ id: 12 });
  assert.match(ref, /^agent-autoloop-card-12-[0-9a-f]{8}$/);
  const clicked = parseCallback({
    outTrackId: ref,
    userId: "staff-1",
    content: JSON.stringify({
      cardPrivateData: { actionIds: ["single_button_node_ocltl6e6foq"], params: { id: "opt_1" } },
    }),
  });
  assert.deepEqual(clicked, { id: 12, choice: 1, by: "staff-1", ref });
  assert.equal(
    parseCallback({ outTrackId: "someone-elses-card", content: { cardPrivateData: { params: { id: "opt_0" } } } }),
    null,
    "a card we did not send is not ours to answer",
  );
  assert.equal(
    parseCallback({ outTrackId: ref, content: { cardPrivateData: { actionIds: ["single_button_node_x"] } } }),
    null,
    "the node id is not the option id",
  );
});

test("dingtalk channel: one call creates and delivers the card, later updates change it in place, and each answer is reported", async () => {
  const calls: { method: string; path: string; body: any }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (b) => (raw += b));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ method: req.method!, path: req.url!, body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1.0/oauth2/accessToken") {
        res.end(JSON.stringify({ accessToken: "tk", expireIn: 7200 }));
      } else if (req.method === "POST" && req.url === "/v1.0/gateway/connections/open") {
        res.statusCode = 500;
        res.end(JSON.stringify({ code: "X", message: "no stream in this test" }));
      } else if (req.url === "/v1.0/card/instances/createAndDeliver") {
        res.end(
          JSON.stringify({
            success: true,
            result: { deliverResults: [{ spaceType: "IM_ROBOT", success: true }] },
          }),
        );
      } else res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stop = new AbortController();
  const delivered: unknown[][] = [];
  const failed: unknown[][] = [];
  let turn = 0;
  let sentRef = "";
  const hub = {
    async nextCard() {
      turn++;
      if (turn === 1) return { card: { ...base } };
      if (turn === 2) {
        sentRef = calls.find((c) => c.path === "/v1.0/card/instances/createAndDeliver")?.body.outTrackId ?? "";
        return { card: { ...base, version: 2, ref: sentRef, state: "decided", choice: 0 } };
      }
      stop.abort();
      return { card: null };
    },
    async delivered(...args: unknown[]) {
      delivered.push(args);
    },
    async failed(...args: unknown[]) {
      failed.push(args);
    },
    async answer() {
      return { changed: true, state: "decided" };
    },
  };
  try {
    await dingtalk({
      hub: hub as any,
      options: { clientId: "app-key", clientSecret: "secret", userId: "staff-1", apiBase },
      log: () => {},
      signal: stop.signal,
    });
    assert.deepEqual(failed, []);
    const created = calls.find((c) => c.method === "POST" && c.path === "/v1.0/card/instances/createAndDeliver")!;
    assert.equal(created.body.cardTemplateId, "382e4302-551d-4880-bf29-a30acfab2e71.schema");
    assert.equal(created.body.callbackType, "STREAM");
    assert.equal(created.body.openSpaceId, "dtv1.card//IM_ROBOT.staff-1");
    assert.deepEqual(created.body.imRobotOpenDeliverModel, { spaceType: "IM_ROBOT" });
    assert.equal(created.body.userIdType, 1);
    assert.deepEqual(created.body.imRobotOpenSpaceModel.lastMessageI18n, { ZH_CN: "待你决定：要发布吗" });
    assert.deepEqual(created.body.imRobotOpenSpaceModel.notification, { alertContent: "待你决定：要发布吗" });
    assert.equal(created.body.imRobotOpenSpaceModel.supportForward, false);
    const first = created.body.cardData.cardParamMap;
    assert.equal(first.msgTitle, "要发布吗");
    assert.equal(first.flowStatus, "3");
    assert.deepEqual(JSON.parse(first.config), { autoLayout: true });
    assert.equal(JSON.parse(first.sys_full_json_obj).msgButtons.length, 2);
    assert.equal(
      calls.filter((c) => c.method === "POST" && c.path === "/v1.0/card/instances").length,
      0,
      "the separate create call is no longer needed",
    );
    assert.equal(
      calls.filter((c) => c.path === "/v1.0/card/instances/deliver").length,
      0,
      "delivery is part of createAndDeliver",
    );
    const updates = calls.filter((c) => c.method === "PUT" && c.path === "/v1.0/card/instances");
    assert.equal(updates.length, 1, "the answered card is updated in place");
    assert.equal(updates[0].body.outTrackId, sentRef);
    assert.equal(updates[0].body.cardData.cardParamMap.flowStatus, "3");
    assert.equal(JSON.parse(updates[0].body.cardData.cardParamMap.sys_full_json_obj).msgButtons, undefined);
    assert.match(updates[0].body.cardData.cardParamMap.staticMsgContent, /你选了「发」/);
    assert.deepEqual(delivered, [
      [7, 1, sentRef],
      [7, 2, sentRef],
    ]);
  } finally {
    stop.abort();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("dingtalk channel: a group card is delivered with the robot code, and a delivery that failed is reported", async () => {
  const calls: { method: string; path: string; body: any }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (b) => (raw += b));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ method: req.method!, path: req.url!, body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1.0/oauth2/accessToken") {
        res.end(JSON.stringify({ accessToken: "tk", expireIn: 7200 }));
      } else if (req.method === "POST" && req.url === "/v1.0/gateway/connections/open") {
        res.statusCode = 500;
        res.end(JSON.stringify({ code: "X", message: "no stream in this test" }));
      } else if (req.url === "/v1.0/card/instances/createAndDeliver") {
        res.end(
          JSON.stringify({
            success: true,
            result: {
              deliverResults: [{ spaceType: "IM_GROUP", success: false, errorMsg: "robot is not in the group" }],
            },
          }),
        );
      } else res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stop = new AbortController();
  const delivered: unknown[][] = [];
  const failed: unknown[][] = [];
  let turn = 0;
  try {
    await dingtalk({
      hub: {
        async nextCard() {
          turn++;
          if (turn === 1) return { card: { ...base, link: "https://hub.example/c/abc" } };
          stop.abort();
          return { card: null };
        },
        async delivered(...args: unknown[]) {
          delivered.push(args);
        },
        async failed(...args: unknown[]) {
          failed.push(args);
        },
        async answer() {
          return { changed: true, state: "decided" };
        },
      } as any,
      options: { clientId: "app-key", clientSecret: "secret", conversationId: "cid-group", apiBase },
      log: () => {},
      signal: stop.signal,
    });
    const created = calls.find((c) => c.path === "/v1.0/card/instances/createAndDeliver")!;
    assert.equal(created.body.openSpaceId, "dtv1.card//IM_GROUP.cid-group");
    assert.deepEqual(created.body.imGroupOpenDeliverModel, { robotCode: "app-key" });
    assert.deepEqual(created.body.imGroupOpenSpaceModel.notification, { alertContent: "待你决定：要发布吗" });
    assert.equal(JSON.parse(created.body.cardData.cardParamMap.sys_full_json_obj).msgButtons.length, 3);
    assert.deepEqual(delivered, [], "a card no one received is not reported as sent");
    assert.equal(failed.length, 1);
    assert.equal(failed[0][0], 7);
    assert.match(String(failed[0][2]), /robot is not in the group/);
    assert.ok(
      calls.every((c) => c.path !== "/v1.0/card/instances" || c.method !== "PUT"),
      "no update to a card that was never received",
    );
  } finally {
    stop.abort();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
