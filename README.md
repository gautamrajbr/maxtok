<p align="center"><img src=".claude-plugin/icon.png" width="96" alt="maxtok"></p>

<h1 align="center">maxtok</h1>
<p align="center"><b>Cut Claude Code token cost without losing power.</b><br>
Local only. No proxy, no account, no telemetry. Zero dependencies (Node ≥ 18).</p>

---

## Why

Every turn, Claude Code re-reads **everything**: system prompt, tools, skills, chat history and every old tool output. So:

```
cost ≈ turns × context per turn   (+ output, which is priced higher)
```

Short replies (caveman-style voice) only touch the last part. maxtok goes after all three:

| Lever | What maxtok does | Hits |
|---|---|---|
| **Shrink** | Long Bash/PowerShell output is cut down to head, tail, errors (with context) and summary lines; repeats are collapsed; big JSON becomes a shape peek. The full output is saved to disk and its path is shown, so nothing is lost. | context, and it compounds: old tool output is re-read every later turn |
| **Outline first** | A full `Read` of a big file (>400 lines) first returns an outline with line numbers. Claude then reads just the range it needs. Repeating the same read gets the whole file, so it never blocks real work. | context |
| **Lean rules** | ~200-token always-on rules: terse replies, batch tool calls, find before read, reuse before writing, narrowest check then stop. | turns + output |
| **Scout** | `maxtok:scout` agent on Haiku for broad codebase sweeps, so file dumps don't land in the main context. | price per token |
| **Compaction** | A PreCompact keep-list, so summaries keep goals, decisions, errors and TODOs, and drop output bodies. | context after compaction |
| **Tune** | `maxtok tune apply` caps the skill list Claude Code sends every turn (measured: 42k → 35k fixed tokens). | fixed context |
| **Audit** | `maxtok audit` shows what rides along on every turn (memory files, plugins, skills, MCP, effort) and what to cut. | fixed context |

## Install

In Claude Code:

```
/plugin marketplace add OWNER/maxtok
/plugin install maxtok@maxtok
```

Restart Claude Code. That's it. It's on at level `full`.

Try it from a local clone: `claude --plugin-dir /path/to/maxtok`.

## Commands (0 tokens)

Type these as a normal message. A hook answers them before they reach the model, so they cost nothing.

```
maxtok                    status
maxtok lite|full|ultra    set level
maxtok off | on           pause / resume
maxtok stats [days]       tokens kept out of context
maxtok audit              what loads every turn, and what to cut
maxtok tune [apply|undo]  settings a plugin can't set itself
maxtok help
```

| Level | Replies | Shrink output above | Outline files above |
|---|---|---|---|
| `lite` | concise | 8,000 chars | 800 lines |
| `full` | terse | 4,000 chars | 400 lines |
| `ultra` | telegraphic | 2,500 chars | 250 lines |

`MAXTOK_LEVEL=lite` (env var) overrides the saved level.

## Benchmarks

Same 5 tasks, same model (Sonnet 5.5, Claude Code 2.1.334), each arm run headless with `claude -p`. Cost is Claude Code's own `total_cost_usd`.

| Task | plain | maxtok | maxtok + tune |
|---|---|---|---|
| noisy-test (chatty suite, 1 bug) | $0.154 · 9 turns | $0.124 · 7 | $0.101 · 7 |
| big-file (bug in a 1,300-line file) | $0.200 · 6 | $0.128 · 6 | $0.097 · 7 |
| log-hunt (130 KB build log) | $0.150 · 8 | $0.154 · 10 | $0.128 · 9 |
| multi-bug (3 bugs, 3 files) | $0.244 · 13 | $0.146 · 11 | $0.115 · 11 |
| json-query (160 KB JSON) | $0.127 · 5 | $0.110 · 3 | $0.093 · 5 |
| **Total** | **$0.875 · 5/5 pass** | **$0.661 · 5/5 (0.76×)** | **$0.534 · 5/5 (0.61×)** |

**Read this honestly:**
- n = 1 run per task per arm. Run-to-run noise is real: an earlier round of 4 tasks gave maxtok 0.90×. Treat these as early numbers, not a promise.
- We wrote the tasks, and they target the places tokens leak (noisy output, big files, big JSON). Clean, short tasks will save less.
- The floor is Claude Code's fixed load: about 42k tokens of system prompt, tools and skills before any work (35k after `tune`). On short tasks that dominates, and no plugin can remove it. Longer, noisier sessions save more, because shrunk output is re-read on every later turn.
- No quality loss seen: every arm passed every task.

Run it yourself (uses real Claude Code runs, so it costs tokens):

```
node bench/selfcheck.js                       # free: proves every task fails before / passes after a fix
node bench/run.js --arms plain,maxtok,tuned   # real runs
```

## Safety and honesty

- **Nothing is lost.** Every shrunk output is saved under `~/.maxtok/raw/` (kept 3 days) and its path is in the footer Claude sees.
- **Permissions are untouched.** Output is shrunk *after* a command runs. The read guard can only say "outline first", never allow something your rules block.
- **Fails open.** Any internal error means maxtok steps aside and Claude Code works as normal.
- **Content reads pass through.** `cat`, `git diff`, `grep`, `head` and similar are left alone unless huge (>30k chars).
- Savings depend on the work. Noisy test suites, logs and large JSON save the most. Short, clean tasks save little, because then the fixed system prompt dominates. See the bench.

## Layout

```
.claude-plugin/   plugin.json, marketplace.json, icon
hooks/hooks.json  SessionStart, UserPromptSubmit, PreToolUse(Read), PostToolUse(Bash|PowerShell), PreCompact
scripts/          hook.js (entry), shrink.js, outline.js, rules.js, cli.js, lib.js
agents/scout.md   cheap search agent
bench/            fixtures, runner, self-check, results
test/             node --test suite
```

## Credits

The idea space was mapped by other open-source projects; maxtok is written from scratch, with no code copied:
[caveman](https://github.com/JuliusBrussee/caveman) (terse output, trimming tool output),
[graphify](https://github.com/safishamsi/graphify) (code maps instead of whole-file reads),
[ponytail](https://github.com/DietrichGebert/ponytail) (reuse before writing).

## License

MIT
