// An agent that calls an OpenAI-compatible chat-completions API itself, with file and shell tools, so no CLI is needed.
// Configuration comes from secrets.env: AUTOLOOP_API_KEY, AUTOLOOP_API_BASE, AUTOLOOP_API_MODEL (or the OPENAI_* names).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "../../host/home.ts";
import { stablePath } from "../../host/node-path.ts";
import { tail, type Adapter, type Reading } from "../../worker/agents.ts";

/** The CLI process running `doctor` hasn't loaded secrets.env, so the file itself is read as well. */
function keyPresent() {
  if (process.env.AUTOLOOP_API_KEY || process.env.OPENAI_API_KEY) return true;
  try {
    const text = readFileSync(join(HOME, "secrets.env"), "utf8");
    return /^\s*(?:export\s+)?(?:AUTOLOOP_API_KEY|OPENAI_API_KEY)\s*=\s*\S/m.test(text);
  } catch {
    return false;
  }
}

export default {
  command: (turn) => [
    stablePath(process.execPath),
    "--disable-warning=ExperimentalWarning",
    join(import.meta.dirname, "runner.ts"),
    JSON.stringify(turn),
  ],
  read(stdout, code, stderr) {
    let reading: Reading = {};
    for (const line of stdout.split("\n")) {
      try {
        const said = JSON.parse(line);
        if (typeof said?.session === "string") reading.session = said.session;
        if (said?.started === true) reading.started = true;
        if (said?.finished === true) reading.finished = true;
        if (typeof said?.text === "string") reading.text = said.text;
        if (said?.usage) reading.usage = said.usage;
        if (typeof said?.error === "string") reading.error = said.error;
      } catch {
        // A line that is only half written while the runner is still going.
      }
    }
    if (code === null) return reading;
    if (code !== 0) return { ...reading, error: reading.error || tail(stderr) || `退出码 ${code}` };
    return reading.text || reading.error ? reading : { ...reading, error: "没留下结果" };
  },
  check() {
    return keyPresent() ? null : "没有配置 API key：在 secrets.env 写 AUTOLOOP_API_KEY（或 OPENAI_API_KEY），重启中台";
  },
} satisfies Adapter;
