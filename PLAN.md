# maxtok — plan

Claude Code plugin. Goal: the most token-efficient setup possible, with no loss of power.

## Target

**Cost per finished task ≤ 1/4 of plain Claude Code, same pass rate.**
Reference: caveman reports ~0.57x (42.9% cheaper, own bench, n=1/task).

## Core idea

Each turn re-reads the whole context:

    cost ≈ turns × context per turn

Halve both → 1/2 × 1/2 = 1/4. Existing tools hit one lever each; maxtok stacks all.

| Tool      | Lever                          | Claimed | Independent |
|-----------|--------------------------------|---------|-------------|
| caveman   | output voice + tool-output trim (proxy) | −42.9% session cost | — |
| graphify  | input: graph lookup vs file reads | ~70x on big repos | small gain on small repos |
| ponytail  | output/turns: reuse, write less | −20% cost | −10.3% cost (JetBrains, 80 tasks) |

## Levers

| Lever        | What                                                         | Hits |
|--------------|--------------------------------------------------------------|------|
| Diet         | `/max audit`: find + disable unused plugins/MCP/skills; tiny rules | context (fixed) |
| Shrink       | PreToolUse hook rewrites noisy cmds (tests, builds, logs, JSON) to summaries | context (grows) |
| Range reads  | big files read by range; symbol lookup before full read      | context |
| Code map     | light local index (graphify idea) for "where is X"           | context + turns |
| Batch        | parallel tool calls, plan first, verify-and-stop             | turns |
| Reuse        | reuse existing code/stdlib first (ponytail idea), few lines  | output + turns |
| Route        | cheap model for search subagents; thinking cap               | price/token |
| Voice        | caveman-style output, rules ≤ ~200 tokens, levels lite/max/ultra | output |

## Phases

0. **Bench** — fixed task set, run via `claude -p --output-format json`, log tokens/cost/pass. Arms: plain, caveman, maxtok. Plus audit of current setup.
1. **Diet** — `/max audit` command.
2. **Voice** — tiny rule set, 3 levels.
3. **Input hooks** — shrink + range reads.
4. **Limits + routing** — presets, PreCompact keep-list, subagent model.
5. **Code map** — light index, optional.
6. **Ship** — plugin manifest, `/max on|off|level|stats`, README with honest bench numbers, LICENSE, NOTICE.

## Findings (2026-12-02)

- Fixed load before any work: ~42k tokens (Sonnet, this machine). Skill list ~12k (capped by Claude Code; `SLASH_COMMAND_TOOL_CHAR_BUDGET=4000` → −7k), Agent tool ~4.5k, Web/Notebook/Todo/PowerShell ~4.7k. Settings `permissions.deny` on a whole tool removes it from context; denying single skills barely helps.
- Sonnet already uses grep/tail/ranged reads on easy tasks, so shrink/outline fire less than expected. Rules cut turns.
- Bench round 2 (5 tasks, n=1): maxtok 0.76×, maxtok+tune 0.61×, 5/5 pass everywhere.

## Next, toward 4×

1. More reps (≥3) + an Opus arm at the user's real effort (thinking is billed as output).
2. Long-session tasks (30+ turns) where shrunk output compounds.
3. Opt-in lean-tools profile in `tune` (deny unused tools per project), measured.
4. Effort guidance/routing: `high` for routine work.
5. Caveman arm for a head-to-head.

## Rules

- Measure, don't guess. Every claim backed by bench.
- Pass rate must not drop. Over-shrinking that hides facts = fail.
- Borrowed code keeps its license + credit (caveman: Apache-2.0/MIT, check LICENSING.md; graphify: Apache-2.0; ponytail: MIT). Don't use their names in branding.
- Local only. No proxy, no cloud, no telemetry.
