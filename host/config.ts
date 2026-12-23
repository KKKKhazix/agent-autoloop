// What this machine is in the system: config.json, private to its owner. On a machine that runs everything it has all
// of these; a machine that only does work has the hub's address and a worker's key.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HOME } from "./home.ts";
import { privateDirectory } from "./files.ts";

export type ChannelConfig = { use?: string; key: string; [option: string]: unknown };
export type Config = {
  url: string;
  hub?: { listen: string; publicUrl?: string };
  worker?: { name: string; key: string; capacity?: number; unreachable?: string[] };
  channels?: Record<string, ChannelConfig>;
  source?: { name: string; key: string };
  owner?: string;
};

export const CONFIG_FILE = path.join(HOME, "config.json");

const item = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const words = (value: unknown) => typeof value === "string" && value.trim() !== "";
function wrong(field: string, expected: string): never {
  throw new Error(`config.json 的 ${field} ${expected}`);
}
function requiredWords(value: unknown, field: string) {
  if (!words(value)) wrong(field, "要是非空文字");
}
function optionalWords(value: unknown, field: string) {
  if (value !== undefined) requiredWords(value, field);
}
function httpUrl(value: unknown, field: string) {
  requiredWords(value, field);
  try {
    const url = new URL(value as string);
    if (url.protocol !== "http:" && url.protocol !== "https:") wrong(field, "要是 http(s) 地址");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("config.json")) throw error;
    wrong(field, "要是 http(s) 地址");
  }
}

export function parseConfig(value: unknown): Config {
  if (!item(value)) wrong("根", "要是对象");
  httpUrl(value.url, "url");
  optionalWords(value.owner, "owner");
  if (value.hub !== undefined) {
    if (!item(value.hub)) wrong("hub", "要是对象");
    requiredWords(value.hub.listen, "hub.listen");
    parseListen(value.hub.listen as string);
    if (value.hub.publicUrl !== undefined) httpUrl(value.hub.publicUrl, "hub.publicUrl");
  }
  if (value.worker !== undefined) {
    if (!item(value.worker)) wrong("worker", "要是对象");
    requiredWords(value.worker.name, "worker.name");
    requiredWords(value.worker.key, "worker.key");
    if (
      value.worker.capacity !== undefined &&
      (!Number.isSafeInteger(value.worker.capacity) || (value.worker.capacity as number) < 0)
    )
      wrong("worker.capacity", "要是非负整数");
    if (
      value.worker.unreachable !== undefined &&
      (!Array.isArray(value.worker.unreachable) || !value.worker.unreachable.every(words))
    )
      wrong("worker.unreachable", "要是非空文字列表");
  }
  if (value.channels !== undefined) {
    if (!item(value.channels)) wrong("channels", "要是对象");
    for (const [name, channel] of Object.entries(value.channels)) {
      if (!item(channel)) wrong(`channels.${name}`, "要是对象");
      requiredWords(channel.key, `channels.${name}.key`);
      optionalWords(channel.use, `channels.${name}.use`);
    }
  }
  if (value.source !== undefined) {
    if (!item(value.source)) wrong("source", "要是对象");
    requiredWords(value.source.name, "source.name");
    requiredWords(value.source.key, "source.key");
  }
  return value as Config;
}

/** The hub's address: host:port, or [host]:port for an IPv6 address. A bare port is a mistake, not every interface. */
export function parseListen(listen: string) {
  const match = /^\[([0-9a-fA-F:.]+)\]:([0-9]+)$/.exec(listen) ?? /^([^:\s]+):([0-9]+)$/.exec(listen);
  if (!match) throw new Error(`hub.listen 要写成 主机:端口（IPv6 用 [地址]:端口）：${listen}`);
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`hub.listen 的端口要在 1 到 65535 之间：${listen}`);
  }
  return { host: match[1], port };
}

/** What `up` says when it can't take its port. */
export function cantListen(error: NodeJS.ErrnoException, platform = process.platform) {
  const said = `can't listen: ${error}`;
  if (platform !== "win32" || error.code !== "EACCES") return said;
  return (
    `${said}。这个端口可能在 Windows 的系统保留范围里（Hyper-V、WSL 常占一段，重启后还会变），` +
    "运行 netsh int ipv4 show excludedportrange protocol=tcp 查看；" +
    `换一个范围外的端口：改 ${CONFIG_FILE} 里的 url 和 hub.listen（hub.publicUrl 是本机地址时也改），再重启中台`
  );
}

export function readConfig(): Config {
  if (!existsSync(CONFIG_FILE)) throw new Error("还没装好：先运行 agent-autoloop init");
  return parseConfig(JSON.parse(readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, "")));
}

export function writeConfig(config: Config) {
  privateDirectory(HOME);
  writeFileSync(`${CONFIG_FILE}.tmp`, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${CONFIG_FILE}.tmp`, CONFIG_FILE);
}
