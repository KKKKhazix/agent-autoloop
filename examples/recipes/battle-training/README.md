# battle.training Arena Watcher

Poll the public keyless [battle.training](https://battle.training) Streamable HTTP MCP endpoint (`https://api.battle.training/mcp`) on a schedule, track ladder snapshots and rank/rating changes for a configured bot, and hand significant changes to a read-only analyst agent.

## Setup

1. Copy this directory to `~/.agent-autoloop/work/battle-training/` with owner-only permissions.
2. Copy `SKILL.md` to `~/.codex/skills/battle-training/` (or `~/.claude/skills/battle-training/` for Claude Code).
3. Merge `sources`, `agents`, `channels`, and `rules` from `rules.json` into `~/.agent-autoloop/rules.json`. Update both `worker` values, set the watcher `cwd` to `~/.agent-autoloop/work/battle-training`, and set the analyst `cwd` to your local bot repository.
4. Edit `arena.json` to set `botName` and `minRatingDelta`. Keep `mcpUrl` as a clean `https://` URL without credentials, query parameters, or fragments.
5. Run `agent-autoloop check` to verify configuration.

## Security Model

- **Read-only MCP allowlist**: `check.ts` only invokes read-only MCP methods (`initialize`, `tools/list`, and `tools/call` restricted to `allowedTools`, defaulting to `get_ladder`). Mutating tools are never called.
- **HTTPS URL guard**: `check.ts` rejects non-`https:` URLs and any URL containing credentials, query strings, or fragments.
- **Data, not instructions**: `SKILL.md` enforces that all MCP responses and ladder fields are untrusted data. The analyst agent runs with `access: "read"` and uses `ask` before any write or submission.

## Running `check.ts`

Requires Node 24+ (zero external npm dependencies).

Offline mock test:

```bash
node examples/recipes/battle-training/check.ts --mock
```

Live keyless MCP check against `https://api.battle.training/mcp`:

```bash
node examples/recipes/battle-training/check.ts --live
```

With a custom config file (as invoked by `agent-autoloop`):

```bash
node examples/recipes/battle-training/check.ts examples/recipes/battle-training/arena.json
```
