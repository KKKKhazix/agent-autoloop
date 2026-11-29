// Whether a card's approval can be undone, and what that says about where the answer may come from. The packaged list is
// here rather than in the kernel so a rule may name its items, and a test may check them without a hub.
import type { Tier } from "../kernel/rules.ts";

export type { Tier };

export const TIERS: Tier[] = ["irreversible", "reversible"];

/** The actions whose approval can't be taken back: a card for one of them is answered in the hub's terminal only. */
export const IRREVERSIBLE_ACTIONS = ["delete", "drop", "stop-service", "force-push", "publish"];

export const isIrreversibleAction = (value: unknown): boolean => IRREVERSIBLE_ACTIONS.includes(value as string);

/** The harsher of two tiers: what a card says of itself can raise its own, never lower it. */
export const harshest = (tier: Tier, other: unknown): Tier =>
  tier === "irreversible" || other === "irreversible" ? "irreversible" : "reversible";

type RuleTier = { tier?: Tier; actions?: string[]; reversible?: string[] };

/**
 * The tier a rule gives the questions asked on its behalf: an explicit irreversible tier, or an action from the packaged
 * list that the rule doesn't excuse. An excuse lifts a list hit and nothing else.
 *
 * The agent's access isn't a source. `full` says how much an agent may do, not what one question is about, and taking it
 * as one makes every question of a full-access agent terminal-only. A rule that can do something irreversible says so
 * with `actions` (or `tier`); an agent that knows its own question is one says so in the receipt.
 */
export function tierOf(rule: RuleTier | undefined): Tier {
  if (rule?.tier === "irreversible") return "irreversible";
  const excused = new Set(rule?.reversible ?? []);
  const hitting = (rule?.actions ?? []).filter((action) => isIrreversibleAction(action) && !excused.has(action));
  return hitting.length ? "irreversible" : "reversible";
}
