// What a card may let an agent do decides where it may be approved. A card that can't be undone is approved at the hub's
// terminal and nowhere else. Failure cases: a full-access agent's question stops being answerable from a channel (it
// never made the question irreversible); a notice from an irreversible rule becomes terminal-only; the tier is read from
// the caller's word rather than the shell's; a link, a channel's button, the hub's address reached over the network or an
// MCP tool approves what can't be undone, with or without a matching confirm; a channel is handed the options of a card
// it can't answer, or the owner and the terminal lose the options they must pick from; the command the card prints can't
// approve it; an old card without a tier becomes terminal-only; a second answer is refused instead of saying nothing
// changed; a reversible card suddenly needs a terminal and its link stops working; rules.json accepts an action nobody
// packaged or an excuse that excuses nothing; why hides the tier and where an approval came from.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { formatWhy } from "../cli/why.ts";
import { decide } from "../kernel/decide.ts";
import { cardHash, credential, digest } from "../kernel/credentials.ts";
import { empty, evolve, rows, type Fact } from "../kernel/evolve.ts";
import { createHandler, LOCAL_HEADER, type Services } from "../kernel/http.ts";
import { cardView } from "../kernel/query.ts";
import { parseRules, RulesError } from "../protocol/rules.ts";
import { checkSchema } from "../protocol/schema.ts";
import { harshest, tierOf } from "../protocol/tier.ts";
import type { Ask } from "../protocol/validate.ts";
import type { Job } from "../protocol/job.ts";

const environment = { secret: "confirm-tier-secret", publicUrl: "https://hub.test" };
const environmentOf = () => environment;
const FIXTURE = readFileSync(join(import.meta.dirname, "rules.fixture.json"), "utf8");
const rulesFrom = (change: (rules: any) => void = () => {}) => {
  const rules = JSON.parse(FIXTURE);
  change(rules);
  return parseRules(JSON.stringify(rules), 0, "UTC");
};

/** A hub in memory: what `decide` says about each input, applied at once, and the log it wrote. */
function hub(change: (rules: any) => void = () => {}) {
  const log: Fact[] = [];
  const seeded = decide(empty(), { type: "rules", args: [rulesFrom(change)] }, 1, environment);
  log.push(...seeded.facts);
  let view = evolve(empty(), seeded.facts);
  let clock = 1000;
  const apply = (type: string, args: any[], at: number) => {
    const decided = decide(view, { type, args }, at, environment);
    view = evolve(view, decided.facts);
    log.push(...decided.facts);
    return decided.value;
  };
  return {
    apply,
    act: (type: string, ...args: unknown[]) => apply(type, args, (clock += 1000)),
    /** Writes rows straight into the projection, as a log from an older version would have them. */
    inject: (changes: Fact["changes"]) => {
      view = evolve(view, [{ version: 1, seq: view.seq, at: 0, type: "fixture", changes }]);
    },
    now: () => clock,
    view: () => view,
    log,
    card: (id: number) => rows(view, "cards", { id })[0],
  };
}
type Hub = ReturnType<typeof hub>;

const question: Ask = {
  title: "要不要删旧表",
  text: "占了 10 GB。",
  options: ["删", "留着"],
  recommend: 1,
  about: "表名 old_x，删之前先备份",
  key: "drop-old-x",
};

/** A round on subject #n that ends by asking, and the card it asked with. */
function askedOn(h: Hub, n = 1, asked = question) {
  h.act("ingest", "app", { id: `feedback:${n}:new`, type: "feedback.new", subject: `#${n}` });
  const job = h.act("claimNext", "w1", `claim-${n}`) as Job;
  h.act("started", job.run, job.token, { session: `s-${n}` });
  h.act("finish", job.run, job.token, { outcome: "done", ask: [asked] });
  return { job, id: rows(h.view(), "cards", { run_id: job.run })[0].id as number };
}

/** The hub's doors, over the hub in memory: what a browser, a channel, a tool call or a terminal would reach. */
function doors(h: Hub) {
  const services: Services = {
    now: h.now,
    view: h.view,
    environment: environmentOf(),
    commit: "test",
    dispatch: h.apply,
    state: () => {
      throw new Error("not this door");
    },
    skipped: () => {
      throw new Error("not this door");
    },
    ruleRuns: () => {
      throw new Error("not this door");
    },
    why: () => {
      throw new Error("not this door");
    },
    card: (token: string) =>
      rows(h.view(), "cards").find((card) => cardHash(environmentOf(), card.id, card.created_at) === digest(token)),
    wait: async () => {},
    stream: () => {
      throw new Error("not this door");
    },
    adapt: async () => {
      throw new Error("not this door");
    },
  };
  const handle = createHandler(services);
  /** `local` is what the shell marks a request that came over this machine's loopback interface. */
  const send = (path: string, init: RequestInit = {}, local = false) => {
    const headers = new Headers(init.headers as HeadersInit);
    if (local) headers.set(LOCAL_HEADER, "1");
    return handle(new Request(`http://hub.test${path}`, { ...init, headers }));
  };
  const form = (path: string, body: string) =>
    send(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
  const post = (path: string, key: string, body: unknown, local = false) =>
    send(
      path,
      {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      local,
    );
  /** The link a card at this address would have had, whether or not one was handed out. */
  const linkOf = (id: number) => credential(environmentOf(), "card", id, h.card(id).created_at);
  return { send, form, post, linkOf };
}

/** The command a card's words give the owner, with the choices it leaves to the terminal. */
const commandIn = (text: string) => /agent-autoloop answer (\d+) --confirm (\d+)/.exec(text);

test("a card's tier comes from its rule and its own word, never from how much its agent may do", () => {
  assert.equal(tierOf(undefined), "reversible");
  assert.equal(tierOf({ tier: "irreversible" }), "irreversible");
  for (const action of ["delete", "drop", "stop-service", "force-push", "publish"]) {
    assert.equal(tierOf({ actions: [action] }), "irreversible", action);
  }
  assert.equal(tierOf({ actions: ["read-logs"] }), "reversible", "an action the list doesn't name changes nothing");
  // An excuse lifts a hit from the action list and nothing else.
  assert.equal(tierOf({ actions: ["delete"], reversible: ["delete"] }), "reversible");
  assert.equal(tierOf({ tier: "irreversible", actions: ["delete"], reversible: ["delete"] }), "irreversible");
  // A card may only raise its own tier.
  assert.equal(harshest("reversible", "irreversible"), "irreversible");
  assert.equal(harshest("irreversible", "reversible"), "irreversible");
});

test("every source reaches the card it makes, and what a full-access agent asks stays answerable", () => {
  const tierOfCard = (change: (rules: any) => void, asked = question) => {
    const h = hub(change);
    return h.card(askedOn(h, 1, asked).id).tier;
  };
  assert.equal(
    tierOfCard((rules) => (rules.rules[0].tier = "irreversible")),
    "irreversible",
  );
  assert.equal(
    tierOfCard((rules) => (rules.rules[0].actions = ["drop"])),
    "irreversible",
  );
  assert.equal(
    tierOfCard(() => {}, { ...question, tier: "irreversible" }),
    "irreversible",
  );
  // Saying it is reversible doesn't lower what the rule gave it.
  assert.equal(
    tierOfCard((rules) => (rules.rules[0].tier = "irreversible"), { ...question, tier: "reversible" }),
    "irreversible",
  );
  assert.equal(
    tierOfCard(() => {}),
    "reversible",
  );
  // 告警 runs as a2, which has full access: a level of permission is not what a question is about, so nothing changes.
  const h = hub();
  h.act("ingest", "ops", { id: "alert:1", type: "alert.raised", subject: "db" });
  const job = h.act("claimNext", "w2", "ops-1") as Job;
  h.act("finish", job.run, job.token, { outcome: "done", ask: [question] });
  const id = rows(h.view(), "cards", { run_id: job.run })[0].id as number;
  assert.equal(h.card(id).tier, "reversible");
  const chat = h.act("nextCard", "chat") as any;
  assert.deepEqual(chat.options, question.options, "still answered with a button");
  h.act("delivered", "chat", id, chat.version, "om_1");
  assert.equal(h.act("answer", id, { choice: 1, by: "me", channel: "chat", ref: "om_1" }).changed, true);
});

test("a notice from an irreversible rule is handled anywhere: it says something, it doesn't approve anything", () => {
  const h = hub((rules) => (rules.rules[0].actions = ["delete"]));
  h.act("ingest", "app", { id: "feedback:9:new", type: "feedback.new", subject: "#9" });
  const job = h.act("claimNext", "w1", "notice-1") as Job;
  h.act("finish", job.run, job.token, { outcome: "done", notice: [{ title: "删完了", text: "旧表已清" }] });
  const id = rows(h.view(), "cards", { run_id: job.run })[0].id as number;
  assert.equal(h.card(id).tier, "reversible");
  const chat = h.act("nextCard", "chat") as any;
  assert.deepEqual(chat.options, ["已处理"], "the button is still there");
  assert.doesNotMatch(chat.text, /不可逆/);
  h.act("delivered", "chat", id, chat.version, "om_1");
  assert.equal(h.act("answer", id, { by: "me", channel: "chat", ref: "om_1" }).changed, true);
});

test('actions: ["delete"] makes a card irreversible even with edit access, and a channel gets it without options', () => {
  const declare = (rules: any) => (rules.rules[0].actions = ["delete"]);
  assert.equal(
    rulesFrom(declare).agents.a1.access,
    "edit",
    "the agent may edit, and that says nothing about the question",
  );
  const h = hub(declare);
  const { id } = askedOn(h);
  assert.equal(h.card(id).tier, "irreversible");
  const plain = h.act("nextCard", "plain") as any;
  assert.deepEqual([plain.id, plain.link, plain.options], [id, null, []], "no link and no options");
  assert.match(plain.text, /终端/);
  const chat = h.act("nextCard", "chat") as any;
  assert.deepEqual([chat.kind, chat.options], ["ask", []], "a question that can't be answered with a button");
  assert.deepEqual(checkSchema("card", chat), [], "what a channel gets is still the card the schema describes");
  // The owner's own view keeps them: the terminal has to show a person what they are approving.
  const shown = cardView(h.card(id), environmentOf());
  assert.deepEqual([shown.tier, shown.options], ["irreversible", question.options]);
  assert.equal(shown.link, null);
});

test("a correct confirm doesn't turn a link, a channel, the hub's address or a tool call into a terminal", async () => {
  const h = hub((rules) => (rules.rules[0].actions = ["delete"]));
  const owner = "owner-key";
  const channel = "channel-key";
  h.act("key", "owner", "tester", digest(owner));
  h.act("key", "channel", "chat", digest(channel));
  const { id } = askedOn(h);
  // Every way in but the terminal, each carrying the card's own number: only the door it came through decides.
  for (const via of ["link", "channel", "http", "mcp"]) {
    assert.throws(() => h.act("answer", id, { choice: 0, by: "me", via, confirm: id }), /终端批准/, via);
  }
  assert.equal(h.card(id).state, "open", "nothing approved it");
  // The same through the door a channel reaches, with the confirm forwarded: the key is a channel, not a terminal.
  const { post } = doors(h);
  const chat = h.act("nextCard", "chat") as any;
  h.act("delivered", "chat", id, chat.version, "om_1");
  const byChannel = await post(`/v1/cards/${id}/answer`, channel, { choice: 0, by: "me", ref: "om_1", confirm: id });
  assert.equal(byChannel.status, 401);
  assert.equal(h.card(id).state, "open");
});

test("the card prints a command that approves it once a person picks, and the hub takes only the terminal's word", async () => {
  const h = hub((rules) => (rules.rules[0].actions = ["delete"]));
  const owner = "owner-key";
  const channel = "channel-key";
  h.act("key", "owner", "tester", digest(owner));
  h.act("key", "channel", "chat", digest(channel));
  const { id } = askedOn(h);
  const { send, form, post, linkOf } = doors(h);
  const shown = cardView(h.card(id), environmentOf());
  const command = commandIn(shown.text)!;
  assert.ok(command, shown.text);
  assert.deepEqual(command.slice(1).map(Number), [id, id], "the command names this card twice");
  // The card is still open through every door that can't be a terminal.
  assert.equal((await send(`/c/${linkOf(id)}`)).status, 401, "the page refuses it");
  assert.equal((await form(`/c/${linkOf(id)}`, "choice=0")).status, 401, "so does submitting its form");
  const chat = h.act("nextCard", "chat") as any;
  h.act("delivered", "chat", id, chat.version, "om_1");
  const refused = [
    ["a channel's button, with a confirm", channel, { choice: 0, by: "me", ref: "om_1", confirm: id }, false],
    ["the hub's address", owner, { choice: 0, by: "本人", confirm: id }, false],
    ["the hub's address claiming a terminal", owner, { choice: 0, by: "本人", via: "tty", confirm: id }, false],
    ["this machine's terminal without the number typed", owner, { choice: 0, by: "本人" }, true],
    ["an MCP call from this machine, with a confirm", owner, { choice: 0, by: "本人", via: "mcp", confirm: id }, true],
  ] as const;
  for (const [what, key, body, local] of refused) {
    assert.equal((await post(`/v1/cards/${id}/answer`, key, body, local)).status, 401, what);
  }
  assert.equal(h.card(id).state, "open", "nothing approved it");
  // What the command does once the person at the terminal has picked second: the choice goes with the confirmation.
  const approved = await post(`/v1/cards/${id}/answer`, owner, { choice: 1, confirm: id }, true);
  assert.equal(approved.status, 200);
  assert.deepEqual(await approved.json(), { changed: true, state: "decided" });
  assert.deepEqual([h.card(id).tier, h.card(id).via, h.card(id).choice], ["irreversible", "tty", 1]);
  // A second answer says nothing changed rather than refusing: the card is answered, not forbidden.
  const again = await post(`/v1/cards/${id}/answer`, owner, { choice: 0, confirm: id }, true);
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { changed: false, state: "decided" });
});

test("an old card with no tier on it is answered as it always was", () => {
  const h = hub();
  h.inject([
    {
      table: "cards",
      key: "1",
      row: {
        id: 1,
        version: 1,
        kind: "ask",
        state: "open",
        title: "旧卡片",
        text: "选一个",
        options: JSON.stringify(question.options),
        recommend: 0,
        about: "",
        fyi: 0,
        quiet: 0,
        choice: null,
        answer: null,
        by: null,
        result: null,
        rule: null,
        lane: "",
        grp: null,
        source: null,
        agent: null,
        session: null,
        run_id: null,
        answer_event: null,
        created_at: new Date(1000).toISOString(),
        decided_at: null,
        closed_at: null,
      },
    },
  ]);
  assert.equal(h.card(1).tier, undefined, "the row is from before tiers");
  const shown = cardView(h.card(1), environmentOf(), null, true);
  assert.deepEqual([shown.tier, shown.options], ["reversible", question.options]);
  assert.match(shown.link!, /^https:\/\/hub\.test\/c\//, "its link still works");
  assert.equal(h.act("answer", 1, { choice: 0, by: "本人" }).changed, true);
});

test("a reversible card is answered exactly as before, over the hub and over its link", async () => {
  const h = hub();
  const { id } = askedOn(h);
  const { send, form, linkOf } = doors(h);
  const plain = h.act("nextCard", "plain") as any;
  assert.match(plain.link!, /^https:\/\/hub\.test\/c\//);
  assert.deepEqual(plain.options, question.options);
  assert.equal(h.card(id).tier, "reversible");
  // The link still opens the page, and submitting it still answers the card.
  const page = await send(`/c/${linkOf(id)}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /要不要删旧表/);
  const answered = await form(`/c/${linkOf(id)}`, "choice=1");
  assert.equal(answered.status, 303);
  assert.deepEqual([h.card(id).state, h.card(id).via], ["decided", "link"]);
});

test("a rules file without the new fields still loads, and its cards follow the rule's declarations", () => {
  const alert = rulesFrom().rules.find((rule) => rule.name === "告警")!;
  assert.deepEqual(
    [alert.tier, alert.actions, alert.reversible],
    [undefined, undefined, undefined],
    "nothing written in",
  );
  const h = hub();
  assert.equal(h.card(askedOn(h, 2).id).tier, "reversible");
});

test("why tells what a card could do and where its approval came from", () => {
  const h = hub((rules) => (rules.rules[0].actions = ["force-push"]));
  const { job, id } = askedOn(h);
  h.act("answer", id, { choice: 0, by: "本人", via: "tty", confirm: id });
  const output = formatWhy(job.run, h.log);
  assert.match(output, /不可逆/);
  assert.match(output, /经终端/);
  assert.match(output, /本人/);
});

test("rules.json names only the packaged actions, and an excuse must excuse one the rule takes", () => {
  const withRule = (fields: object) => {
    const rules = JSON.parse(FIXTURE);
    Object.assign(rules.rules[0], fields);
    return JSON.stringify(rules);
  };
  const rule = (fields: object) => parseRules(withRule(fields), 0, "UTC").rules[0];
  assert.equal(rule({ tier: "irreversible" }).tier, "irreversible");
  assert.deepEqual(rule({ actions: ["delete", "publish"] }).actions, ["delete", "publish"]);
  assert.deepEqual(rule({ actions: ["drop"], reversible: ["drop"] }).reversible, ["drop"]);
  assert.throws(() => parseRules(withRule({ actions: ["delte"] }), 0, "UTC"), /只能用 delete、drop、stop-service/);
  assert.throws(() => parseRules(withRule({ tier: "dangerous" }), 0, "UTC"), /只能是 irreversible、reversible/);
  assert.throws(
    () => parseRules(withRule({ actions: ["drop"], reversible: ["delete"] }), 0, "UTC"),
    /reversible 里的 delete 不在 actions 里/,
  );
  assert.ok(parseRules(FIXTURE, 0, "UTC"), "the file as it is still loads");
  assert.throws(() => parseRules("{", 0, "UTC"), RulesError);
});
