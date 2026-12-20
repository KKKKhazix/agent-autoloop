// Failure modes: the AI card is built with the wrong template fields or delivered to the wrong space (robot single
// chat or group); an option click is read from the card editor's node id instead of params.id, or a click on some other
// card answers ours; a settled card still shows buttons. Only a local fake DingTalk API is called: no real message is
// sent and no Stream connection is opened.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import dingtalk, { markdown, parseCallback, render, trackOf } from "../plugins/dingtalk/channel.ts";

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
  assert.match(open.msgContent, /今晚 8 点发版/);
  assert.match(open.msgContent, /来源：发布检查/);
  assert.match(open.msgContent, /请点击下方按钮选择/);
  const buttons = JSON.parse(open.sys_full_json_obj).msgButtons;
  assert.deepEqual(
    buttons.map((b: any) => [b.id, b.text, b.color, b.request]),
    [
      ["opt_0", "发", "blue", true],
      ["opt_1", "不发", "gray", true],
    ],
    "the recommended option is blue, every option calls back",
  );

  const decided = render({ ...base, state: "decided", choice: 0 });
  assert.equal(JSON.parse(decided.sys_full_json_obj).msgButtons, undefined);
  assert.match(decided.msgContent, /你选了「发」/);

  const done = render({ ...base, state: "done", choice: 1, result: "已通知发布" });
  assert.match(done.msgContent, /已执行：已通知发布/);

  const notice = { ...base, kind: "notice", state: "closed", options: ["已处理"], choice: 0, answer: "看过了" };
  assert.match(markdown(notice), /处理说明：看过了/);
  assert.match(render(notice).msgContent, /处理说明：看过了/);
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

test("dingtalk channel: creates, delivers to the robot chat, updates in place, and reports what was sent", async () => {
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
        sentRef = calls.find((c) => c.path === "/v1.0/card/instances/deliver")?.body.outTrackId ?? "";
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
    const created = calls.find((c) => c.method === "POST" && c.path === "/v1.0/card/instances")!;
    assert.equal(created.body.cardTemplateId, "382e4302-551d-4880-bf29-a30acfab2e71.schema");
    assert.equal(created.body.callbackType, "STREAM");
    assert.equal(created.body.cardData.cardParamMap.flowStatus, 1);
    const delivery = calls.find((c) => c.path === "/v1.0/card/instances/deliver")!;
    assert.equal(delivery.body.openSpaceId, "dtv1.card//IM_ROBOT.staff-1");
    assert.deepEqual(delivery.body.imRobotOpenDeliverModel, { spaceType: "IM_ROBOT" });
    assert.equal(delivery.body.userIdType, 1);
    const updates = calls.filter((c) => c.method === "PUT" && c.path === "/v1.0/card/instances");
    assert.equal(updates.length, 2, "one update to fill the new card, one to settle it in place");
    assert.equal(updates[0].body.outTrackId, sentRef);
    assert.equal(JSON.parse(updates[0].body.cardData.cardParamMap.sys_full_json_obj).msgButtons.length, 2);
    assert.equal(updates[1].body.cardData.cardParamMap.flowStatus, 3);
    assert.equal(JSON.parse(updates[1].body.cardData.cardParamMap.sys_full_json_obj).msgButtons, undefined);
    assert.match(updates[1].body.cardData.cardParamMap.staticMsgContent, /你选了「发」/);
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
