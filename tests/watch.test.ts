// Failure mode: fs.watch omits a filename and the hub ignores a rules change that may never be reported again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { changedFile } from "../host/watch.ts";

test("a directory change without a filename may be the file being watched", () => {
  assert.equal(changedFile(null, "rules.json"), true);
  assert.equal(changedFile("rules.json", "rules.json"), true);
  assert.equal(changedFile("config.json", "rules.json"), false);
});
