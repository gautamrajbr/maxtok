#!/usr/bin/env node
'use strict';
// maxtok commands. Typed in Claude Code as plain text ("maxtok stats"), they are
// answered by the UserPromptSubmit hook and never reach the model: zero tokens.
// Also runnable directly: node scripts/cli.js stats
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const lib = require('./lib');
const { switchNotice } = require('./rules');

const HELP = `maxtok commands (type them as a normal prompt, they cost 0 tokens):
  maxtok              status
  maxtok lite|full|ultra   set level (full = default)
  maxtok off | on     pause / resume
  maxtok stats [days] tokens saved so far
  maxtok audit        what loads into every turn, and what to cut
  maxtok tune [apply|undo]  settings a plugin can't set itself (skill-list cap)
  maxtok help`;

function setLevel(level) {
  const prev = lib.getState().level;
  const patch = { level, notice: switchNotice(level) };
  if (level !== 'off') patch.lastLevel = level;
  lib.setState(patch);
  const envNote = process.env.MAXTOK_LEVEL ? ` (note: MAXTOK_LEVEL=${process.env.MAXTOK_LEVEL} env var overrides this)` : '';
  return `maxtok: ${prev} → ${level}. Applies from your next message.${envNote}`;
}

function status() {
  const st = lib.getState();
  const k = lib.knobs(st.level);
  const s = summarize(1);
  return [
    `maxtok level: ${st.level}`,
    st.level === 'off' ? '' : `shrink output > ${lib.fmt(k.shrinkAt)} chars to ~${lib.fmt(k.budget)}; outline-first for files > ${k.readLines} lines`,
    `today: ~${lib.fmt(s.saved)} tokens saved (${s.events} events)`,
    'type "maxtok help" for commands',
  ]
    .filter(Boolean)
    .join('\n');
}

function summarize(days) {
  const since = Date.now() - days * 86400000;
  const byKind = {};
  let text = '';
  try {
    text = fs.readFileSync(path.join(lib.HOME, 'stats.jsonl'), 'utf8');
  } catch {
    /* no stats yet */
  }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r.t < since) continue;
    const b = (byKind[r.kind] ||= { n: 0, before: 0, after: 0 });
    b.n++;
    b.before += r.before || 0;
    b.after += r.after || 0;
  }
  let events = 0;
  let saved = 0;
  for (const b of Object.values(byKind)) {
    events += b.n;
    saved += lib.estTokens(Math.max(0, b.before - b.after));
  }
  return { byKind, events, saved };
}

function stats(daysArg) {
  const days = Math.max(1, Number(daysArg) || 30);
  const s = summarize(days);
  if (!s.events) return `maxtok: no savings logged in the last ${days} day(s) yet.`;
  const names = { shrink: 'command output shrunk', read: 'big-file reads outlined' };
  const rows = Object.entries(s.byKind).map(
    ([k, b]) =>
      `  ${names[k] || k}: ${b.n}× — ${lib.fmt(b.before)}→${lib.fmt(b.after)} chars (~${lib.fmt(lib.estTokens(b.before - b.after))} tokens)`,
  );
  return [
    `maxtok savings, last ${days} day(s):`,
    ...rows,
    `  total: ~${lib.fmt(s.saved)} tokens kept out of context`,
    'Each of those tokens would also have been re-read on every later turn, so the real saving is larger.',
  ].join('\n');
}

// ---------- audit: what loads into every turn ----------

function frontmatterCost(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return 0;
  }
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return 0;
  const fm = m[1];
  if (/^disable-model-invocation:\s*true\b/m.test(fm)) return 0; // hidden from the model's list
  const d = fm.match(/^description:[\s\S]*?(?=^\S[\w-]*:|$(?![\s\S]))/m);
  const n = fm.match(/^name:.*$/m);
  return lib.estTokens((d ? d[0].length : 0) + (n ? n[0].length : 0)) + 8;
}

function listFiles(dir, test, depth = 3) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const f = path.join(dir, e.name);
    if (e.isDirectory() && depth > 0) out.push(...listFiles(f, test, depth - 1));
    else if (e.isFile() && test(e.name)) out.push(f);
  }
  return out;
}

function pluginCost(root) {
  const skills = listFiles(path.join(root, 'skills'), (n) => n === 'SKILL.md');
  const agents = listFiles(path.join(root, 'agents'), (n) => n.endsWith('.md'), 1);
  const commands = listFiles(path.join(root, 'commands'), (n) => n.endsWith('.md'));
  const tokens = [...skills, ...agents, ...commands].reduce((a, f) => a + frontmatterCost(f), 0);
  const mcp = lib.readJSON(path.join(root, '.mcp.json'), null);
  return { skills: skills.length, agents: agents.length, commands: commands.length, tokens, mcp: mcp ? Object.keys(mcp.mcpServers || mcp).length : 0 };
}

function fileTokens(f) {
  try {
    return lib.estTokens(fs.statSync(f).size);
  } catch {
    return 0;
  }
}

function audit(cwd) {
  cwd = cwd || process.cwd();
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const settings = lib.readJSON(path.join(claudeDir, 'settings.json'), {});
  const enabled = settings.enabledPlugins || {};
  const installed = (lib.readJSON(path.join(claudeDir, 'plugins', 'installed_plugins.json'), {}) || {}).plugins || {};
  const lines = ['maxtok audit — what rides along on every turn (estimates):'];
  const tips = [];
  let total = 0;

  const mdFiles = [
    path.join(claudeDir, 'CLAUDE.md'),
    path.join(cwd, 'CLAUDE.md'),
    path.join(cwd, 'CLAUDE.local.md'),
    path.join(cwd, '.claude', 'CLAUDE.md'),
  ];
  for (const f of mdFiles) {
    const t = fileTokens(f);
    if (!t) continue;
    total += t;
    lines.push(`  memory  ${f}: ~${lib.fmt(t)} tokens`);
    if (t > 2000) tips.push(`Trim ${f} (~${lib.fmt(t)} tokens on every turn). Keep only rules Claude cannot infer.`);
  }

  for (const [id, entries] of Object.entries(installed)) {
    const on = enabled[id] === true;
    const root = entries && entries[0] && entries[0].installPath;
    if (!root) continue;
    const c = pluginCost(root);
    const mark = on ? 'ON ' : 'off';
    lines.push(
      `  plugin  [${mark}] ${id}: ${c.skills} skills, ${c.agents} agents, ${c.commands} commands${c.mcp ? `, ${c.mcp} MCP` : ''} ≈ ~${lib.fmt(c.tokens)} tokens`,
    );
    if (on) {
      total += c.tokens;
      if (c.tokens > 1500 && !id.startsWith('maxtok')) tips.push(`Plugin ${id} costs ~${lib.fmt(c.tokens)} tokens per turn. Turn it off in /plugin when you are not using it.`);
    }
  }

  // Standalone skills: user, synced from claude.ai, and project.
  const skillRoots = [
    ['user', path.join(claudeDir, 'skills')],
    ['synced', path.join(claudeDir, 'plugins', 'synced')],
    ['project', path.join(cwd, '.claude', 'skills')],
  ];
  const byName = new Map();
  for (const [where, dir] of skillRoots) {
    for (const f of listFiles(dir, (n) => n === 'SKILL.md', 4)) {
      const name = path.basename(path.dirname(f));
      const t = frontmatterCost(f);
      if (!byName.has(name) || byName.get(name).t < t) byName.set(name, { where, name, t });
    }
  }
  const skillRows = [...byName.values()];
  if (skillRows.length) {
    const sum = skillRows.reduce((a, r) => a + r.t, 0);
    const budget = Number((settings.env || {}).SLASH_COMMAND_TOOL_CHAR_BUDGET || process.env.SLASH_COMMAND_TOOL_CHAR_BUDGET || 0);
    total += budget ? Math.min(sum, lib.estTokens(budget)) : sum;
    lines.push(`  skills  ${skillRows.length} skill(s), descriptions ≈ ~${lib.fmt(sum)} tokens (Claude Code caps the list${budget ? ` at ${lib.fmt(budget)} chars` : ''})`);
    if (!budget && sum > 2000) {
      tips.push('The skill list costs up to ~7k tokens per turn here. "maxtok tune apply" caps it (measured: 42k → 35k fixed tokens). Trade-off: skills past the cap are not auto-picked; you can still call them by name.');
    }
  }

  const cj = lib.readJSON(path.join(os.homedir(), '.claude.json'), {});
  const userMcp = Object.keys(cj.mcpServers || {});
  const projects = cj.projects || {};
  const projKey = [cwd, cwd.replace(/\\/g, '/')].find((k) => projects[k]);
  const projMcp = projKey ? Object.keys(projects[projKey].mcpServers || {}) : [];
  const fileMcp = Object.keys((lib.readJSON(path.join(cwd, '.mcp.json'), {}) || {}).mcpServers || {});
  const allMcp = [...userMcp, ...projMcp, ...fileMcp];
  if (allMcp.length) {
    lines.push(`  mcp     ${allMcp.length} local server(s): ${allMcp.join(', ')}`);
    if (allMcp.length > 3) tips.push('Many MCP servers: disable the ones this project does not use (/mcp).');
  }
  lines.push('  note    claude.ai connectors (Drive, Figma, …) are not visible here; turn off unused ones in claude.ai settings → Connectors.');

  const effort = settings.effortLevel;
  lines.push(`  effort  ${effort || 'default'}${settings.model ? `, model ${settings.model}` : ''}`);
  if (effort === 'xhigh' || effort === 'max') {
    tips.push(`effortLevel is "${effort}": thinking is billed as output on every turn. Use "high" for routine work, raise it only for hard problems.`);
  }
  const env = settings.env || {};
  if (env.MAX_THINKING_TOKENS) lines.push(`  env     MAX_THINKING_TOKENS=${env.MAX_THINKING_TOKENS}`);
  if (env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) lines.push(`  env     CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=${env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE}`);

  lines.push(`  total from files above: ~${lib.fmt(total)} tokens (plus Claude Code's own system prompt and tools)`);
  if (tips.length) lines.push('', 'Cut list:', ...tips.map((t, i) => `  ${i + 1}. ${t}`));
  else lines.push('', 'Nothing big to cut. Lean setup.');
  return lines.join('\n');
}

// ---------- tune: settings a plugin cannot ship itself ----------
// Each entry was measured with bench-style runs; see README.
const TUNE_ENV = { SLASH_COMMAND_TOOL_CHAR_BUDGET: '4000' };

function settingsPath() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
}

function tune(sub) {
  const file = settingsPath();
  const s = lib.readJSON(file, null);
  const st = lib.getState();
  const plan = Object.entries(TUNE_ENV).map(([k, v]) => `  env.${k} = "${v}"`).join('\n');
  if (sub === 'apply') {
    if (!s) return `maxtok: cannot read ${file}; nothing changed.`;
    const prev = st.tuned || {};
    s.env = s.env || {};
    for (const [k, v] of Object.entries(TUNE_ENV)) {
      if (!(k in prev)) prev[k] = k in s.env ? s.env[k] : null;
      s.env[k] = v;
    }
    lib.writeJSON(file, s);
    lib.setState({ tuned: prev });
    return `maxtok tune applied to ${file}:\n${plan}\nRestart Claude Code to take effect. Undo: maxtok tune undo`;
  }
  if (sub === 'undo') {
    const prev = st.tuned;
    if (!prev || !s) return 'maxtok: nothing to undo.';
    s.env = s.env || {};
    for (const [k, v] of Object.entries(prev)) {
      if (s.env[k] !== TUNE_ENV[k]) continue; // changed by someone else since: leave it
      if (v === null) delete s.env[k];
      else s.env[k] = v;
    }
    if (!Object.keys(s.env).length) delete s.env;
    lib.writeJSON(file, s);
    lib.setState({ tuned: null });
    return `maxtok tune undone in ${file}. Restart Claude Code.`;
  }
  return [
    'maxtok tune — settings a plugin cannot set by itself:',
    plan,
    '  Caps the skill list Claude sees each turn: ~7k fewer tokens per turn (measured 42k → 35k).',
    '  Trade-off: skills past the cap are not auto-picked by Claude; you can still invoke them by name.',
    `Writes to ${file} (only these keys; undo restores them).`,
    'Run: maxtok tune apply   |   maxtok tune undo',
  ].join('\n');
}

function run(args, ctx = {}) {
  const [cmd = 'status', arg] = args.map((a) => a.toLowerCase());
  switch (cmd) {
    case 'status':
      return status();
    case 'lite':
    case 'full':
    case 'ultra':
    case 'off':
      return setLevel(cmd);
    case 'on':
      return setLevel(lib.getState().lastLevel || lib.DEFAULT_LEVEL);
    case 'stats':
      return stats(arg);
    case 'audit':
      return audit(ctx.cwd);
    case 'tune':
      return tune(arg);
    case 'help':
      return HELP;
    default:
      return `maxtok: unknown command "${cmd}".\n${HELP}`;
  }
}

module.exports = { run, audit, stats, status };

if (require.main === module) {
  process.stdout.write(`${run(process.argv.slice(2), { cwd: process.cwd() })}\n`);
}
