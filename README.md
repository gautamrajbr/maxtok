<p align="center"><img src=".claude-plugin/icon.png" width="96" alt="maxtok"></p>

<h1 align="center">maxtok</h1>
<p align="center"><b>Cut Claude Code token cost without losing power.</b><br>
Local only. No proxy, no account, no telemetry. Zero dependencies (Node ≥ 18).</p>

<p align="center">
<b>2.2× cheaper staying on Opus</b> · <b>~50× cheaper than plain Opus with <code>maxtok tune max</code></b> · <b>every bench run passed</b>
</p>

---

## Why

Every turn, Claude Code re-reads **everything**: system prompt, tools, skills, chat history and every old tool output. So:

```
cost ≈ turns × context per turn   (+ output, which is priced higher)
```

Before any work, Claude Code sends about **42k tokens** of system prompt, tools and skills. On most tasks that fixed load is the biggest cost, and short replies (caveman-style voice) don't touch it. maxtok attacks every part:

| Lever | What maxtok does | Hits |
|---|---|---|
| **Tune** | `maxtok tune safe/lean/eco` removes what you don't use from the fixed load (42k → ~21k tokens) and, with `eco`, makes Haiku the default model. One command, exact undo. | fixed context, price per token |
| **Shrink** | Long Bash/PowerShell output is cut to head, tail, errors (with context) and summary lines; repeats collapse; big JSON becomes a shape peek. The full output is saved to disk and its path is shown, so nothing is lost. | context, and it compounds: old output is re-read every later turn |
| **Outline first** | A full `Read` of a big file (>400 lines) first returns an outline with line numbers, so Claude reads only the range it needs. Repeating the read gets the whole file, so it never blocks real work. | context |
| **Lean rules** | ~200-token always-on rules: terse replies, batch tool calls, find before read, reuse before writing, narrowest check then stop. | turns + output |
| **Scout** | `maxtok:scout` agent on Haiku for broad codebase sweeps. | price per token |
| **Compaction** | PreCompact keep-list: goals, decisions, errors, TODOs stay; output bodies go. | context after compaction |
| **Audit** | `maxtok audit` shows what rides along on every turn and what to cut. | fixed context |

## Install

In Claude Code:

```
/plugin marketplace add OWNER/maxtok
/plugin install maxtok@maxtok
```

Restart Claude Code. It's on at level `full`. Then pick a tune profile (below).

From a local clone: `claude --plugin-dir /path/to/maxtok`.

## Tune profiles

A plugin can't change settings by itself, so `maxtok tune` writes them for you, one profile at a time. It records exactly what it changed, and `maxtok tune undo` puts it back without touching anything else.

| Profile | Changes | Bench result | Trade-off |
|---|---|---|---|
| `safe` | caps the skill list (`SLASH_COMMAND_TOOL_CHAR_BUDGET=4000`) | 0.67× cost, 5/5 pass | skills past the cap aren't auto-picked; call them by name |
| `lean` | denies `Agent, Skill, WebFetch, WebSearch, NotebookEdit, TodoWrite` | **0.59–0.62× cost**, 11/11 pass | no skills, subagents, web or todo list |
| `opus` | `lean` + effort `high` (instead of `xhigh`/`max`) | **0.46× of plain Opus (2.2×)**, 8/8 pass | raise effort with `/effort` for the truly hard problems |
| `eco` | `lean` + Haiku as default model | **0.04× of plain Sonnet (~26×)**, 11/11 pass | for big or vague work, switch up with `/model sonnet` or `/model opus` |
| `max` | Haiku does the work, `maxtok:advisor` (Opus) on call for hard decisions, level `ultra` | **0.02× of plain Opus (~50×)**, 8/8 pass | same as `eco`; the advisor costs Opus prices when it is called |

## Commands (0 tokens)

Type them as a normal message. A hook answers them before they reach the model.

```
maxtok                      status
maxtok lite|full|ultra      set level
maxtok off | on             pause / resume
maxtok stats [days]         tokens kept out of context
maxtok audit                what loads every turn, and what to cut
maxtok tune [safe|lean|eco|undo]
maxtok help
```

| Level | Replies | Shrink output above | Outline files above |
|---|---|---|---|
| `lite` | concise | 8,000 chars | 800 lines |
| `full` | terse | 4,000 chars | 400 lines |
| `ultra` | telegraphic | 2,500 chars | 250 lines |

## Benchmarks

Claude Code 2.1.334, headless `claude -p`, cost = Claude Code's own `total_cost_usd`. No global CLAUDE.md in any arm. Every task is checked by `bench/selfcheck.js` to fail before a fix and pass after one.

**Everyday tasks** (noisy test suite, bug in a 1,300-line file, 130 KB build log, 3 bugs in 3 files, 160 KB JSON), 1 run each:

| Arm | Cost | vs plain Sonnet | Pass |
|---|---|---|---|
| plain Sonnet | $0.734 | 1.00× | 5/5 |
| maxtok + `safe` | $0.489 | 0.67× | 5/5 |
| maxtok + `lean` | $0.435 | **0.59×** | 5/5 |
| plain Haiku | $0.046 | 0.06× | 5/5 |
| maxtok + `eco` (lean + Haiku) | $0.028 | **0.04×** | 5/5 |

**Hard tasks** (expression parser, TTL/LRU cache, CSV parser; 3–4 subtle bugs each), 2 runs each:

| Arm | Cost | vs plain Sonnet | Pass |
|---|---|---|---|
| plain Sonnet | $0.875 | 1.00× | 6/6 |
| maxtok + `lean` | $0.542 | **0.62×** | 6/6 |
| plain Haiku | $0.057 | 0.06× | 6/6 |
| maxtok + `eco` | $0.033 | **0.04×** | 6/6 |

**Opus 5.5 at effort `xhigh`** (all 8 tasks above, 1 run each):

| Arm | Cost | vs plain Opus | Pass |
|---|---|---|---|
| plain Opus | $2.739 | 1.00× | 8/8 |
| maxtok (plugin only) | $2.238 | 0.82× | 8/8 |
| maxtok + `lean` | $1.459 | 0.53× | 8/8 |
| maxtok + `opus` (lean + effort high) | $1.270 | **0.46×** | 8/8 |
| maxtok + `max` (Haiku + Opus advisor) | $0.055 | **0.02× (~50×)** | 8/8 |

**Head-to-head with caveman 5.1.0, plugin only, no tune:**

| Model | plain | maxtok | caveman |
|---|---|---|---|
| Sonnet (5 tasks) | $0.780 | **$0.685 (0.88×)** | $0.734 (0.94×) |
| Haiku (8 tasks) | $0.0782 | **$0.0670 (0.86×)** | $0.0705 (0.90×) |

All arms passed every task.

**Read this honestly:**
- The biggest jump is the model: Haiku alone is ~16× cheaper than Sonnet here. maxtok's own effect on one model is ~1.7× on Sonnet and ~2.2× on Opus, and it stacks on top of the model choice.
- In the `max` run Haiku solved every task without calling the Opus advisor, so the advisor's value on harder work is not measured yet.
- The tasks are small, single-repo bug fixes. Haiku passed all of them, including the "hard" ones, but large refactors, design work or vague requirements may still need Sonnet or Opus. `eco` makes switching up one `/model` away.
- 1–2 runs per task; run-to-run noise is real (the plugin-only arm ranged 0.76×–0.90× across rounds).
- Run it yourself:

```
node bench/selfcheck.js                                   # free: fixtures are fair
node bench/run.js --arms plain,lean,lean-haiku --tasks all  # real runs, costs tokens
```

Arms: `plain, maxtok, tuned, lean, lean-high, plain-haiku, maxtok-haiku, lean-haiku, max, caveman, caveman-haiku` (`--caveman <plugin dir>`). Tasks: `easy`, `hard`, `all`, or names.

## Safety

- **Nothing is lost.** Every shrunk output is saved under `~/.maxtok/raw/` (kept 3 days); the path is in the footer Claude sees.
- **Permissions are untouched.** Output is shrunk *after* a command runs. The read guard can only say "outline first", never allow something your rules block.
- **Fails open.** Any internal error: maxtok steps aside and Claude Code works as normal.
- **Content reads pass through.** `cat`, `git diff`, `grep`, `head` and friends are left alone unless huge (>30k chars).
- **`tune` only touches its own keys** and undo restores exactly those.

## Layout

```
.claude-plugin/   plugin.json, marketplace.json, icon
hooks/hooks.json  SessionStart, UserPromptSubmit, PreToolUse(Read), PostToolUse(Bash|PowerShell), PreCompact
scripts/          hook.js (entry), shrink.js, outline.js, rules.js, cli.js, lib.js
agents/           scout (Haiku search), advisor (Opus, for hard calls)
bench/            fixtures (easy + hard), runner, self-check, results
test/             node --test suite
```

## Credits

maxtok is written from scratch, no code copied. Ideas from:
[caveman](https://github.com/JuliusBrussee/caveman) (terse output, trimming tool output, model routing),
[graphify](https://github.com/safishamsi/graphify) (code maps instead of whole-file reads),
[ponytail](https://github.com/DietrichGebert/ponytail) (reuse before writing).

## License

MIT
