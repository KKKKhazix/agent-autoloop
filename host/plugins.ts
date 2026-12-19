// A plugin in this install's folder wins over one that ships.
import { existsSync } from "node:fs";
import type { SQLInputValue } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Row } from "../kernel/evolve.ts";
import type { Rules } from "../kernel/rules.ts";
import { HOME } from "./home.ts";
import type { SummaryCumulative } from "./state.ts";

export async function loadPlugin(name: string, kind: "agent" | "channel" | "source" | "route") {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`插件名字不正确：${name}`);
  const entry = join(name, `${kind}.ts`);
  const file = [join(HOME, "plugins", entry), join(import.meta.dirname, "..", "plugins", entry)].find(existsSync);
  if (!file) throw new Error(`没有 ${name} 的插件（plugins/${name}/${kind}.ts）`);
  return (await import(pathToFileURL(file).href)).default;
}

export type PluginRouteContext = {
  home: string;
  now(): number;
  all<T>(sql: string, params?: SQLInputValue[]): T[];
  snapshot<T>(read: () => T): T;
  rules(): Rules;
  cardView(card: Row): Row;
  runView(run: Row, tags: string[]): Row;
  spending(now: number, timezone: string): unknown;
  readSummaryBase(now: number, cumulative: SummaryCumulative): Record<string, unknown>;
};

export type PluginRoute = (context: PluginRouteContext) => unknown | Promise<unknown>;
