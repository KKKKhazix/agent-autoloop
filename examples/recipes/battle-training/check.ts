// Read-only Streamable HTTP MCP watcher for battle.training (Node 24+, zero external dependencies).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_ALLOWED_TOOLS = new Set(["get_ladder", "get_rules", "get_started", "controller_api"]);

export type ArenaConfig = {
  id: string;
  name: string;
  mcpUrl: string;
  botName: string;
  minRatingDelta: number;
  allowedTools?: string[];
};

export type LadderEntry = {
  rank: number;
  rank_delta: number;
  bot: string;
  version?: string;
  handle?: string;
  score?: number;
  rating: number;
};

export type LadderPayload = {
  updated_at: number;
  snapshot_at?: number;
  entries: LadderEntry[];
};

export type ArenaObservation = {
  ok: boolean;
  mode: "mock" | "live";
  serverName: string;
  toolCount: number;
  updatedAt: number;
  topBots: LadderEntry[];
  trackedBot: LadderEntry | null;
  reason: string;
};

export type Context = {
  events: { id: string }[];
  open: { card: number; title: string }[];
};

export type AutoloopEvent = {
  id: string;
  type: "arena.rank_changed" | "arena.ladder_snapshot";
  subject: string;
  summary: string;
  detail: string;
  link: string;
};

export type Receipt = {
  notice?: { key: string; title: string; text: string }[];
  events?: AutoloopEvent[];
};

type JsonRpcResponse = {
  jsonrpc?: string;
  id?: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

export function validateConfig(config: ArenaConfig): void {
  const url = new URL(config.mcpUrl);
  if (
    !/^[A-Za-z0-9_.-]{1,60}$/.test(config.id) ||
    !config.name ||
    config.name.length > 100 ||
    !config.botName ||
    config.botName.length > 100 ||
    typeof config.minRatingDelta !== "number" ||
    !Number.isFinite(config.minRatingDelta) ||
    config.minRatingDelta < 0 ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Invalid arena.json: require valid id, name, botName, non-negative minRatingDelta, and clean https:// mcpUrl",
    );
  }
}

export function assertReadOnlyTool(toolName: string, allowedTools?: string[]): void {
  const configured = allowedTools ? new Set(allowedTools) : DEFAULT_ALLOWED_TOOLS;
  if (!DEFAULT_ALLOWED_TOOLS.has(toolName) || !configured.has(toolName)) {
    throw new Error(`Blocked MCP tool "${toolName}": not in read-only allowlist`);
  }
}

export function parseMcpPayload(rawText: string): JsonRpcResponse {
  const trimmed = rawText.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as JsonRpcResponse;
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((line) => line.length > 0 && line !== "[DONE]");
  if (dataLines.length === 0) {
    throw new Error("MCP response contained no JSON or SSE data payload");
  }
  return JSON.parse(dataLines[dataLines.length - 1]) as JsonRpcResponse;
}

async function mcpRequest(
  mcpUrl: string,
  id: number,
  method: string,
  params: Record<string, unknown>,
  sessionId: string | null,
  request: typeof fetch,
): Promise<{ payload: JsonRpcResponse; sessionId: string | null }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "user-agent": "agent-autoloop-battle-training/1.0",
  };
  if (sessionId) {
    headers["mcp-session-id"] = sessionId;
  }

  const response = await request(mcpUrl, {
    method: "POST",
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

  if (response.status !== 200) {
    throw new Error(`MCP ${method} returned HTTP ${response.status}`);
  }

  const nextSession = response.headers.get("mcp-session-id") ?? sessionId;
  const payload = parseMcpPayload(await response.text());
  if (payload.error) {
    throw new Error(`MCP ${method} error ${payload.error.code}: ${payload.error.message}`);
  }
  return { payload, sessionId: nextSession };
}

export function mockObservation(config: ArenaConfig): ArenaObservation {
  const entries: LadderEntry[] = [
    { rank: 1, rank_delta: 0, bot: "apex-v4", version: "apex-v4-101", rating: 2210, score: 2180 },
    { rank: 2, rank_delta: 2, bot: config.botName, version: `${config.botName}-mock`, rating: 2165, score: 2120 },
    { rank: 3, rank_delta: -1, bot: "ironclad", version: "ironclad-88", rating: 2095, score: 2050 },
  ];
  const trackedBot = entries.find((entry) => entry.bot === config.botName) ?? null;
  return {
    ok: true,
    mode: "mock",
    serverName: "battle.training",
    toolCount: 21,
    updatedAt: 1797735641191,
    topBots: entries.slice(0, 3),
    trackedBot,
    reason: `mock snapshot: 21 tools, tracked bot ${config.botName} at rank #2 (delta +2, rating 2165)`,
  };
}

export async function probeLive(config: ArenaConfig, request: typeof fetch = fetch): Promise<ArenaObservation> {
  validateConfig(config);
  assertReadOnlyTool("get_ladder", config.allowedTools);

  const init = await mcpRequest(
    config.mcpUrl,
    1,
    "initialize",
    {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "agent-autoloop-battle-training", version: "1.0.0" },
    },
    null,
    request,
  );
  const serverInfo = (init.payload.result?.serverInfo ?? {}) as { name?: string };
  const serverName = typeof serverInfo.name === "string" ? serverInfo.name : "battle.training";

  const list = await mcpRequest(config.mcpUrl, 2, "tools/list", {}, init.sessionId, request);
  const tools = Array.isArray(list.payload.result?.tools) ? list.payload.result.tools : [];

  const ladderRes = await mcpRequest(
    config.mcpUrl,
    3,
    "tools/call",
    { name: "get_ladder", arguments: {} },
    list.sessionId,
    request,
  );

  const content = Array.isArray(ladderRes.payload.result?.content)
    ? (ladderRes.payload.result.content as { type?: string; text?: string }[])
    : [];
  const textBlock = content.find((item) => item.type === "text" && typeof item.text === "string");
  if (!textBlock?.text) {
    throw new Error("MCP get_ladder returned no text content");
  }

  const ladder = JSON.parse(textBlock.text) as LadderPayload;
  const entries = Array.isArray(ladder.entries) ? ladder.entries : [];
  const trackedBot = entries.find((entry) => entry.bot === config.botName) ?? null;
  const trackedSummary = trackedBot
    ? `${trackedBot.bot} #${trackedBot.rank} (delta ${trackedBot.rank_delta}, rating ${trackedBot.rating})`
    : `${config.botName} not in top ${entries.length}`;

  return {
    ok: true,
    mode: "live",
    serverName,
    toolCount: tools.length,
    updatedAt: typeof ladder.updated_at === "number" ? ladder.updated_at : Date.now(),
    topBots: entries.slice(0, 5),
    trackedBot,
    reason: `live snapshot: ${tools.length} tools, ${entries.length} ladder entries, ${trackedSummary}`,
  };
}

export function buildReceipt(config: ArenaConfig, observation: ArenaObservation, context: Context): Receipt {
  const rankMoved =
    observation.trackedBot !== null &&
    (observation.trackedBot.rank_delta !== 0 || Math.abs(observation.trackedBot.rank_delta) >= config.minRatingDelta);
  const eventType: AutoloopEvent["type"] = rankMoved ? "arena.rank_changed" : "arena.ladder_snapshot";

  const id = createHash("sha256")
    .update(
      JSON.stringify([
        config.id,
        eventType,
        observation.updatedAt,
        observation.trackedBot?.rank ?? null,
        observation.trackedBot?.rating ?? null,
      ]),
    )
    .digest("hex");

  if (context.events.some((event) => event.id === id)) {
    return {};
  }

  const event: AutoloopEvent = {
    id,
    type: eventType,
    subject: config.botName,
    summary: rankMoved
      ? `${config.botName} rank changed to #${observation.trackedBot?.rank}`
      : `${config.name} ladder snapshot (${observation.toolCount} MCP tools)`,
    detail: observation.reason,
    link: new URL(config.mcpUrl).href,
  };

  const title = `${config.name}: ${config.botName} rank changed`;
  const hasOpen = context.open.some((card) => card.title === title);

  return {
    ...(rankMoved && !hasOpen
      ? {
          notice: [
            {
              key: `arena-${config.id}-${config.botName}`,
              title,
              text: observation.reason,
            },
          ],
        }
      : {}),
    events: [event],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const isMock = args.includes("--mock");
  const configArg = args.find((arg) => !arg.startsWith("--"));
  const defaultConfigPath = join(dirname(fileURLToPath(import.meta.url)), "arena.json");
  const config = JSON.parse(readFileSync(configArg ?? defaultConfigPath, "utf8")) as ArenaConfig;
  validateConfig(config);

  const context: Context = process.env.AGENT_AUTOLOOP_CONTEXT
    ? (JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_CONTEXT, "utf8")) as Context)
    : { events: [], open: [] };

  const observation = isMock ? mockObservation(config) : await probeLive(config);
  const receipt = buildReceipt(config, observation, context);

  if (process.env.AGENT_AUTOLOOP_CONTEXT) {
    console.log(`${observation.reason}\n\n\`\`\`agent-autoloop\n${JSON.stringify(receipt)}\n\`\`\``);
  } else {
    console.log(JSON.stringify({ observation, receipt }, null, 2));
  }
}
