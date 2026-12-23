// A UTF-8 BOM can prevent startup or rule changes. Removing it anywhere else can alter text inside a JSON string.
// A malformed config is trusted as Config and fails later with an unrelated TypeError instead of naming its bad field.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { parseRules, RulesError } from "../protocol/rules.ts";
import { setup } from "./helpers.ts";

setup("config-files");
const { CONFIG_FILE, parseConfig, readConfig } = await import("../host/config.ts");

test("config.json validates the fields each service reads", () => {
  const valid = {
    url: "http://localhost:3350/",
    hub: { listen: "localhost:3350", publicUrl: "https://hub.example" },
    worker: { name: "this", key: "worker-key", capacity: 0, unreachable: ["/work"] },
    channels: { desktop: { key: "channel-key" }, chat: { use: "webhook", key: "chat-key", url: "https://x" } },
    source: { name: "local", key: "source-key" },
    owner: "owner-key",
  };
  assert.equal(parseConfig(valid), valid);
  for (const [config, field] of [
    [{}, "url"],
    [{ url: "localhost:3350" }, "url"],
    [{ url: valid.url, hub: {} }, "hub.listen"],
    [{ url: valid.url, worker: { name: "this", key: "", capacity: 2 } }, "worker.key"],
    [{ url: valid.url, worker: { name: "this", key: "key", capacity: 1.5 } }, "worker.capacity"],
    [{ url: valid.url, channels: { chat: { use: "webhook" } } }, "channels.chat.key"],
    [{ url: valid.url, source: { name: "local" } }, "source.key"],
  ] as const) {
    assert.throws(() => parseConfig(config), new RegExp(field.replace(".", "\\.")));
  }
});

test("config.json reads the same with or without a UTF-8 BOM", () => {
  const config = { url: "http://localhost:3350", hub: { listen: "localhost:3350" } };
  for (const prefix of ["", "\uFEFF"]) {
    writeFileSync(CONFIG_FILE, prefix + JSON.stringify(config));
    assert.deepEqual(readConfig(), config);
  }
  writeFileSync(CONFIG_FILE, "\uFEFF{");
  assert.throws(readConfig, SyntaxError);
});

test("rules.json ignores a leading UTF-8 BOM but preserves one inside a value", () => {
  const askFirst = ["要\uFEFF确认"];
  const text = JSON.stringify({ sources: {}, agents: {}, rules: [], askFirst });
  const read = (json: string) => parseRules(json, 0, "UTC");
  const rules = read("\uFEFF" + text);
  assert.deepEqual(rules, read(text));
  assert.deepEqual(rules.askFirst, askFirst);
  assert.throws(() => read(text + "\uFEFF"), RulesError);
});
