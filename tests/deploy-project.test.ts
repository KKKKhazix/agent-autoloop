// Failure modes: a version is read from the wrong field, or a redirect supplies another service's version.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { liveVersion, type Config } from "../plugins/deploy/project.ts";

const config: Config = {
  deploy: ["node", "go.cjs"],
  live: { file: "live" },
  rollback: null,
  feature: false,
  checks: [],
  internal: [],
};

async function endpoint(t: TestContext) {
  const server = createServer((req, res) => {
    if (req.url === "/redirect") res.writeHead(302, { location: "/live" });
    res.end(JSON.stringify({ version: "build-abc1234-stable" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

test("the configured JSON field and first capture select the running commit", async (t) => {
  const url = (await endpoint(t)) + "/live";
  assert.equal(
    await liveVersion({ ...config, live: { url, field: "version", pattern: "build-([0-9a-f]+)-stable" } }),
    "abc1234",
  );
});

test("a redirect cannot supply another endpoint's version", async (t) => {
  const url = (await endpoint(t)) + "/redirect";
  assert.equal(
    await liveVersion({ ...config, live: { url, field: "version", pattern: "build-([0-9a-f]+)-stable" } }),
    null,
  );
});
