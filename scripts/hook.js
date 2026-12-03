#!/usr/bin/env node
'use strict';
// Single entry point for every maxtok hook. Usage: node hook.js <event>
// Fails open: any internal error = no output = Claude Code carries on as normal.
const fs = require('node:fs');
const path = require('node:path');
const lib = require('./lib');
const { rules } = require('./rules');
const { shrinkOutput } = require('./shrink');
const { outline } = require('./outline');
const cli = require('./cli');

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

const emit = (obj) => process.stdout.write(JSON.stringify(obj));

// --- SessionStart: inject the tiny rule set (also after /clear and compaction).
function sessionStart() {
  lib.cleanup();
  const st = lib.getState();
  if (st.level === 'off') return;
  // Agent denied (tune lean/eco): drop agent hints. Cheap main model: point at the Opus advisor.
  const settingsFile = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(require('node:os').homedir(), '.claude'), 'settings.json');
  const settings = lib.readJSON(settingsFile, {}) || {};
  const deny = (settings.permissions || {}).deny || [];
  const model = String(process.env.ANTHROPIC_MODEL || settings.model || '');
  const opts = { noAgent: deny.includes('Agent'), advisor: /haiku/i.test(model) || process.env.MAXTOK_ADVISOR === '1' };
  const out = {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: rules(st.level, opts) },
  };
  // One-time tip for the user (systemMessage is shown to the user, not sent to Claude).
  if (!st.welcomed) {
    lib.setState({ welcomed: true });
    out.systemMessage = 'maxtok is on. Type "maxtok tune" to cut much more (e.g. "maxtok tune opus": ~3× cheaper on Opus), "maxtok help" for commands (0 tokens).';
  }
  emit(out);
}

// --- UserPromptSubmit: zero-token commands ("maxtok stats") + one-time level notice.
function prompt(ev) {
  const text = String(ev.prompt || '').trim();
  // Only exact commands, so a normal prompt that starts with "maxtok" still reaches Claude.
  const m = text.match(/^\/?maxtok(?:\s+(status|lite|full|ultra|off|on|stats|audit|help|tune)(?:\s+(\d{1,3}|apply|undo|safe|lean|opus|sonnet|eco|max))?)?$/i);
  if (m) {
    const reply = cli.run([m[1], m[2]].filter(Boolean), { cwd: ev.cwd });
    emit({ decision: 'block', reason: reply });
    return;
  }
  const st = lib.getState();
  const out = {};
  if (st.notice) {
    lib.setState({ notice: null });
    out.hookSpecificOutput = { hookEventName: 'UserPromptSubmit', additionalContext: st.notice };
  }
  if (st.level !== 'off') {
    const warn = contextWarning(ev);
    if (warn) out.systemMessage = warn; // shown to the user only, costs 0 model tokens
  }
  if (Object.keys(out).length) emit(out);
}

// Every prompt resends the whole chat, so a big context makes every prompt expensive.
// Read the real context size from the last assistant usage in the transcript and tell the
// user once per step (80k, 160k, 320k, ...). Shown to the user only, never to the model.
const WARN_START = 80000;
function contextSize(transcriptPath) {
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"usage"')) continue;
      let u;
      try {
        u = JSON.parse(lines[i]).message.usage;
      } catch {
        continue; // first line may be cut in half
      }
      if (u) return (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    }
  } catch {
    /* no transcript: no warning */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return 0;
}

function contextWarning(ev) {
  if (!ev.transcript_path) return null;
  const tokens = contextSize(ev.transcript_path);
  if (tokens < WARN_START) return null;
  const step = WARN_START * 2 ** Math.floor(Math.log2(tokens / WARN_START));
  const file = lib.sessionFile(ev.session_id);
  const s = lib.readJSON(file, {}) || {};
  if ((s.ctxWarned || 0) >= step) return null;
  lib.writeJSON(file, { ...s, ctxWarned: step });
  return `maxtok: this chat is ~${Math.round(tokens / 1000)}k tokens, and every prompt resends all of it. New task → /clear. Same task → /compact.`;
}

// --- PreToolUse(Read): a full read of a big file gets an outline first.
const SKIP_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.pdf', '.ipynb',
  '.zip', '.gz', '.tar', '.exe', '.dll', '.so', '.dylib', '.wasm', '.woff', '.woff2', '.ttf',
]);

function readGuard(ev) {
  const input = ev.tool_input || {};
  const file = input.file_path;
  if (!file || input.offset != null || input.limit != null || input.pages != null) return;
  const { level } = lib.getState();
  if (level === 'off') return;
  if (SKIP_EXT.has(path.extname(file).toLowerCase())) return;
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return;
  }
  if (!stat.isFile() || stat.size > 5 * 1024 * 1024 || stat.size < 4000) return;
  const text = fs.readFileSync(file, 'utf8');
  if (text.slice(0, 8000).includes('\0')) return; // binary
  const lines = text.split('\n');
  const max = lib.knobs(level).readLines;
  if (lines.length <= max) return;

  // Second full read of the same file in this session = Claude really needs it. Allow.
  const sf = lib.sessionFile(ev.session_id);
  const seen = lib.readJSON(sf, {}) || {};
  seen.reads = Array.isArray(seen.reads) ? seen.reads : [];
  const key = path.resolve(file).toLowerCase();
  if (seen.reads.includes(key)) return;
  seen.reads.push(key);
  lib.writeJSON(sf, seen);

  const wouldRead = lines.slice(0, 2000).reduce((a, l) => a + Math.min(l.length, 2000) + 8, 0);
  const reason =
    `maxtok: ${path.basename(file)} has ${lib.fmt(lines.length)} lines (~${lib.fmt(lib.estTokens(wouldRead))} tokens). ` +
    'Read only what you need: Read with offset/limit, or Grep. To read it all anyway, repeat the same Read.\n' +
    `Outline (line: symbol):\n${outline(text, file)}`;
  lib.logStat({ kind: 'read', before: wouldRead, after: reason.length });
  emit({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
}

// --- PostToolUse(Bash|PowerShell): shrink long output, keep the full copy on disk.
function shrink(ev) {
  const r = ev.tool_response;
  if (!r || typeof r !== 'object' || r.isImage) return;
  if (typeof r.stdout !== 'string' && typeof r.stderr !== 'string') return;
  const { level } = lib.getState();
  if (level === 'off') return;
  const k = lib.knobs(level);
  const command = String((ev.tool_input && ev.tool_input.command) || '');
  const res = shrinkOutput({
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    command,
    shrinkAt: k.shrinkAt,
    budget: k.budget,
  });
  if (!res) return;
  const rawFile = lib.saveRaw(`$ ${command}\n--- stdout ---\n${r.stdout || ''}\n--- stderr ---\n${r.stderr || ''}\n`, 'cmd');
  const footer = `\n[maxtok: output shortened ${lib.fmt(res.before)}→${lib.fmt(res.after)} chars. Full output: ${rawFile}]`;
  lib.logStat({ kind: 'shrink', before: res.before, after: res.after + footer.length });
  const updated = { ...r };
  if (typeof r.stdout === 'string') updated.stdout = res.stdout + footer;
  if (typeof r.stderr === 'string') updated.stderr = res.stderr;
  if (typeof r.stdout !== 'string') updated.stderr = res.stderr + footer;
  emit({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: updated } });
}

// --- PreCompact: tell the summarizer what to keep (stdout = instructions).
function preCompact() {
  const { level } = lib.getState();
  if (level === 'off') return;
  process.stdout.write(
    'maxtok compaction rules: Keep the user goal and constraints, decisions made, paths of files changed, ' +
      'exact unresolved errors, commands that worked, and open TODOs. Drop tool output bodies, superseded plans ' +
      'and chit-chat. Write the summary terse.',
  );
}

const HANDLERS = {
  'session-start': sessionStart,
  prompt,
  'read-guard': readGuard,
  shrink,
  precompact: preCompact,
};

(async () => {
  try {
    const raw = await readStdin();
    const ev = raw.trim() ? JSON.parse(raw) : {};
    const handler = HANDLERS[process.argv[2]];
    if (handler) handler(ev);
  } catch (e) {
    if (process.env.MAXTOK_DEBUG) process.stderr.write(String((e && e.stack) || e));
  }
  process.exitCode = 0;
})();
