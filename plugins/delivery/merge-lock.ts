// Per-repository advisory merge lock on the local host: lets multiple PRs review, run initial checks, and wait for
// Ship concurrently, while serializing only the brief final sync -> check -> merge gate for the same repository.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

const STALE_MS = 40 * 60_000;
const RETRY_MS = 500;

type Owner = { pid?: number; at?: number; token?: string };

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function ownerOf(ownerFile: string): Owner | undefined {
  try {
    return JSON.parse(readFileSync(ownerFile, "utf8")) as Owner;
  } catch {
    return undefined;
  }
}

function isStale(lockDir: string, ownerFile: string, now: number): boolean {
  const info = ownerOf(ownerFile);
  if (info) {
    if (typeof info.at === "number" && now - info.at > STALE_MS) return true;
    if (typeof info.pid === "number" && !alive(info.pid)) return true;
    return false;
  }
  try {
    // Lock directory created without a readable owner file (e.g. abrupt crash before writeFileSync).
    return now - statSync(lockDir).mtimeMs > 10_000;
  } catch {
    return false;
  }
}

function reclaim(lockDir: string, ownerFile: string): void {
  // Recheck after winning the EEXIST race. Another waiter may already have replaced the stale lock.
  if (!isStale(lockDir, ownerFile, Date.now())) return;
  const quarantined = `${lockDir}.stale-${process.pid}-${randomUUID()}`;
  try {
    // Renaming the directory elects one reclaimer without exposing a delete-then-create window.
    renameSync(lockDir, quarantined);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  rmSync(quarantined, { recursive: true, force: true });
}

export function createMergeLock(repo: string, root = join(homedir(), ".cache/agent-autoloop-delivery-locks")) {
  const safe = repo.toLowerCase().replace(/[^a-z0-9._-]+/g, "--");
  const lockDir = join(root, `${safe}.lock`);
  const ownerFile = join(lockDir, "owner.json");
  return async <T>(fn: () => Promise<T>, signal?: { deadline?: number }): Promise<T> => {
    mkdirSync(root, { recursive: true });
    const token = randomUUID();
    let acquired = false;
    while (!acquired) {
      try {
        mkdirSync(lockDir, { mode: 0o700 });
        writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, at: Date.now(), token }), { mode: 0o600 });
        acquired = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (isStale(lockDir, ownerFile, Date.now())) {
          reclaim(lockDir, ownerFile);
          continue;
        }
        if (signal?.deadline && Date.now() > signal.deadline) {
          throw new Error("等待同仓库合并队列超时，稍后重试");
        }
        await setTimeout(RETRY_MS);
      }
    }
    try {
      return await fn();
    } finally {
      // A timed-out owner may finish after another process reclaimed its lock.
      if (ownerOf(ownerFile)?.token === token) rmSync(lockDir, { recursive: true, force: true });
    }
  };
}
