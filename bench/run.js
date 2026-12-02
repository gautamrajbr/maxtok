#!/usr/bin/env node
'use strict';
// maxtok bench: runs the same tasks with and without the plugin and compares
// cost, tokens, turns and pass rate. Uses real Claude Code runs (costs tokens).
//
//   node bench/run.js [--arms plain,maxtok] [--tasks all|a,b] [--model sonnet]
//                     [--reps 1] [--level full] [--caveman <plugin dir>]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execSync } = require('node:child_process');
const { TASKS } = require('./fixtures');

const ROOT = path.resolve(__dirname, '..');

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

function claudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  if (process.platform === 'win32') {
    try {
      const root = execSync('npm root -g', { encoding: 'utf8' }).trim();
      const exe = path.join(root, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
      if (fs.existsSync(exe)) return exe;
    } catch {
      /* fall through */
    }
  }
  return 'claude';
}

const arms = arg('arms', 'plain,maxtok').split(',');
const taskArg = arg('tasks', 'easy');
const taskNames =
  taskArg === 'all'
    ? Object.keys(TASKS)
    : taskArg === 'easy' || taskArg === 'hard'
      ? Object.keys(TASKS).filter((n) => (TASKS[n].group || 'easy') === taskArg)
      : taskArg.split(',');
const model = arg('model', 'sonnet');
const reps = Number(arg('reps', '1'));
const level = arg('level', 'full');
const cavemanDir = arg('caveman', process.env.CAVEMAN_DIR || '');
const BIN = claudeBin();

// Tools the "lean" profile removes from context (measured ~21k fewer fixed tokens).
const LEAN_DENY = ['Agent', 'Skill', 'WebFetch', 'WebSearch', 'NotebookEdit', 'TodoWrite', 'PowerShell'];

// Arm definitions. plugin = load maxtok; env = extra env; deny = tools removed via
// --settings; model = override the --model flag.
const ARMS = {
  plain: {},
  maxtok: { plugin: true },
  tuned: { plugin: true, env: { SLASH_COMMAND_TOOL_CHAR_BUDGET: '4000' } },
  lean: { plugin: true, deny: LEAN_DENY },
  'lean-high': { plugin: true, deny: LEAN_DENY, effort: 'high' },
  'plain-haiku': { model: 'haiku' },
  'lean-haiku': { plugin: true, deny: LEAN_DENY, model: 'haiku' },
  caveman: { caveman: true },
  'maxtok-haiku': { plugin: true, model: 'haiku' },
  // = "maxtok tune max": Haiku works, Opus advisor on call, ultra level.
  max: {
    plugin: true,
    model: 'haiku',
    deny: ['Skill', 'WebFetch', 'WebSearch', 'NotebookEdit', 'TodoWrite'],
    env: { MAXTOK_LEVEL: 'ultra', MAXTOK_ADVISOR: '1' },
  },
  'caveman-haiku': { caveman: true, model: 'haiku' },
};

// tune-<profile> arms = exactly what "maxtok tune <profile>" writes, so bench and product can't drift.
for (const [name, p] of Object.entries(require('../scripts/cli').PROFILES)) {
  const m = p.set && p.set.model;
  ARMS[`tune-${name}`] = {
    plugin: true,
    deny: p.deny.length ? p.deny : undefined,
    settingsEnv: Object.keys(p.env).length ? p.env : undefined,
    model: m,
    effort: p.effort,
    env: {
      ...(p.level ? { MAXTOK_LEVEL: p.level } : {}),
      ...(/haiku/.test(m || '') ? { MAXTOK_ADVISOR: '1' } : {}), // the hook can't see --model
    },
  };
}

function runOne(taskName, arm) {
  const task = TASKS[taskName];
  const spec = ARMS[arm];
  if (!spec) throw new Error(`unknown arm ${arm}; known: ${Object.keys(ARMS).join(', ')}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `maxtok-bench-${taskName}-`));
  task.setup.call(task, dir);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'maxtok-home-'));
  const args = [
    '-p',
    '--output-format', 'json',
    '--model', spec.model || model,
    '--permission-mode', 'acceptEdits',
    '--max-turns', '40',
    '--no-session-persistence',
    '--allowedTools', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash(node:*)', 'Bash(node *)', 'PowerShell(node:*)', 'PowerShell(node *)',
  ];
  const extraEnv = { ...(spec.env || {}) };
  if (spec.plugin) args.push('--plugin-dir', ROOT);
  if (spec.effort) args.push('--effort', spec.effort);
  if (spec.deny || spec.settingsEnv) {
    const sf = path.join(home, 'bench-settings.json');
    const s = {};
    if (spec.deny) s.permissions = { deny: spec.deny };
    if (spec.settingsEnv) s.env = spec.settingsEnv;
    fs.writeFileSync(sf, JSON.stringify(s));
    args.push('--settings', sf);
  }
  if (spec.caveman) {
    if (!cavemanDir) throw new Error('caveman arm needs --caveman <plugin dir>');
    args.push('--plugin-dir', cavemanDir);
  }
  const t0 = Date.now();
  const r = spawnSync(BIN, args, {
    cwd: dir,
    input: task.prompt,
    encoding: 'utf8',
    timeout: 15 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MAXTOK_HOME: home, MAXTOK_LEVEL: level, ...extraEnv },
  });
  let out = {};
  try {
    out = JSON.parse(r.stdout);
  } catch {
    out = { is_error: true, result: (r.stdout || r.stderr || String(r.error)).slice(0, 500) };
  }
  const u = out.usage || {};
  return {
    task: taskName,
    arm,
    pass: !out.is_error && task.check.call(task, dir),
    cost: out.total_cost_usd || 0,
    turns: out.num_turns || 0,
    input: u.input_tokens || 0,
    cacheWrite: u.cache_creation_input_tokens || 0,
    cacheRead: u.cache_read_input_tokens || 0,
    output: u.output_tokens || 0,
    seconds: Math.round((Date.now() - t0) / 1000),
    denials: (out.permission_denials || []).length,
    subagents: (out.subagent_stats && out.subagent_stats.spawned) || 0,
    dir,
    error: out.is_error ? String(out.result || out.subtype || '').slice(0, 300) : undefined,
  };
}

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function main() {
  console.log(`maxtok bench â€” model ${model}, level ${level}, arms ${arms.join('/')}, tasks ${taskNames.join(',')}, reps ${reps}`);
  console.log(`claude: ${BIN}\n`);
  const results = [];
  for (let rep = 0; rep < reps; rep++) {
    for (const t of taskNames) {
      for (const a of arms) {
        process.stdout.write(`  ${pad(t, 12)} ${pad(a, 8)} â€¦ `);
        const res = runOne(t, a);
        results.push(res);
        console.log(`${res.pass ? 'PASS' : 'FAIL'} $${res.cost.toFixed(4)} ${res.turns} turns ${res.seconds}s${res.error ? ` [${res.error}]` : ''}`);
      }
    }
  }

  console.log(`\n${pad('task', 12)} ${pad('arm', 8)} ${lpad('pass', 4)} ${lpad('cost$', 8)} ${lpad('turns', 5)} ${lpad('cacheRd', 8)} ${lpad('cacheWr', 8)} ${lpad('out', 6)}`);
  for (const r of results) {
    console.log(
      `${pad(r.task, 12)} ${pad(r.arm, 8)} ${lpad(r.pass ? 'âœ“' : 'âœ—', 4)} ${lpad(r.cost.toFixed(4), 8)} ${lpad(r.turns, 5)} ${lpad(k(r.cacheRead), 8)} ${lpad(k(r.cacheWrite), 8)} ${lpad(k(r.output), 6)}`,
    );
  }

  const summary = {};
  for (const a of arms) {
    const rs = results.filter((r) => r.arm === a);
    summary[a] = {
      runs: rs.length,
      passed: rs.filter((r) => r.pass).length,
      cost: rs.reduce((s, r) => s + r.cost, 0),
      turns: rs.reduce((s, r) => s + r.turns, 0),
      output: rs.reduce((s, r) => s + r.output, 0),
      cacheRead: rs.reduce((s, r) => s + r.cacheRead, 0),
    };
  }
  console.log('\nper arm:');
  const base = summary.plain;
  for (const [a, s] of Object.entries(summary)) {
    const ratio = base && base.cost ? ` â†’ ${(s.cost / base.cost).toFixed(2)}Ã— plain cost` : '';
    const cpp = s.passed ? `$${(s.cost / s.passed).toFixed(4)}/pass` : 'no passes';
    console.log(`  ${pad(a, 8)} pass ${s.passed}/${s.runs}  $${s.cost.toFixed(4)}  ${cpp}  turns ${s.turns}  out ${k(s.output)}  cacheRd ${k(s.cacheRead)}${ratio}`);
  }

  const outDir = path.join(__dirname, 'results');
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const clean = results.map(({ dir, ...r }) => r); // no local paths in shareable results
  fs.writeFileSync(file, JSON.stringify({ model, level, arms, tasks: taskNames, reps, results: clean, summary }, null, 2));
  console.log(`\nsaved ${path.relative(ROOT, file)}`);
}

main();
