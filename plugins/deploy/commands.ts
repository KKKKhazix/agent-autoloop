// Keep the full deployment output on disk and only its tail in the receipt.
import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export type Args = { sha: string; since: string; feature: string };
export type Execution = { ok: boolean; output: string };

function systemdRun() {
  if (process.platform !== "linux") return;
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(isAbsolute)) {
    const file = join(dir, "systemd-run");
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      /* Try the next PATH entry. */
    }
  }
}

export async function execute(
  command: string[],
  args: Args,
  cwd: string,
  deployment?: { project: string; log: string },
): Promise<Execution> {
  const runner = deployment && systemdRun();
  const argv = command.map((word) => {
    const value =
      word === "{sha}" ? args.sha : word === "{since}" ? args.since : word === "{feature}" ? args.feature : word;
    // A transient service expands dollar signs again after systemd-run hands it the arguments.
    return runner ? value.replaceAll("$", () => "$$") : value;
  });
  if (runner)
    argv.unshift(
      runner,
      "--user",
      "--unit=agent-autoloop-deploy-" + deployment!.project,
      "--wait",
      "--pipe",
      "--collect",
      "--same-dir",
      "--",
    );
  const log = deployment && openSync(deployment.log, "w+", 0o600);
  try {
    // The service keeps these descriptors even if the worker and its pipe readers have stopped.
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      stdio: ["ignore", log ?? "pipe", log ?? "pipe"],
      windowsHide: true,
    });
    let output = "";
    let streamError: Error | undefined;
    for (const pipe of [child.stdout, child.stderr]) {
      pipe?.setEncoding("utf8");
      pipe?.on("data", (chunk: string) => {
        output = (output + chunk).slice(-16000);
      });
      pipe?.on("error", (error) => {
        streamError = error;
      });
    }
    let spawnError: Error | undefined;
    child.on("error", (error) => {
      spawnError = error;
    });
    const status = await new Promise<number | string | null>((resolve) =>
      child.once("close", (code, signal) => resolve(code ?? signal)),
    );
    if (streamError) throw streamError;
    if (log !== undefined) {
      if (spawnError) writeSync(log, spawnError.message);
      const size = fstatSync(log).size;
      const tail = Buffer.alloc(Math.min(size, 16000));
      const length = readSync(log, tail, 0, tail.length, size - tail.length);
      output = tail.toString("utf8", 0, length);
    } else if (spawnError) output += spawnError.message;
    const ok = !spawnError && status === 0;
    if (!ok && runner && /(?:unit .*already exists|unit .*already loaded)/i.test(output))
      output = "上一次部署还在跑\n" + output;
    return { ok, output: output.trim() || (ok ? "无输出" : `退出码 ${status}`) };
  } finally {
    if (log !== undefined) closeSync(log);
  }
}

export function lastLines(text: string, count: number, limit: number) {
  return [...text.trim().split(/\r?\n/).slice(-count).join("\n")].slice(-limit).join("");
}
