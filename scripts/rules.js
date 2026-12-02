'use strict';
// The always-on rules injected at session start. Kept tiny on purpose:
// these tokens ride along on every turn, so every word must pay for itself.

const WORK = [
  '- Batch independent tool calls in one turn. Plan, then act; no aimless exploring.',
  '- Find before read: Grep/Glob first, then Read only the needed line ranges. Do not re-read files you just wrote.',
  '- Reuse existing code, stdlib and deps before writing new. Smallest diff that works. No unasked refactors or docs.',
  '- Verify with the narrowest check that proves it, then stop.',
  '- maxtok shortens long tool output; the footer gives the full log path. Grep that file if you need more.',
  '- For broad "where is X / how does Y work" sweeps, use the maxtok:scout agent.',
  '- Security warnings and destructive steps: full, clear sentences.',
].join('\n');

const TALK = {
  lite: '- Concise. No filler, praise, hedging, or recap of the ask. Code, paths, commands, errors exact.',
  full: '- Terse. Fragments OK. No filler, praise, hedging, restating the ask, or closing summaries. Code, paths, commands, errors exact.',
  ultra: '- Telegraphic. Max ~3 lines of prose unless code is needed. Symbols OK (→ = ✓ ✗). No explanations unless asked. Code, paths, commands, errors exact.',
};

function rules(level, opts = {}) {
  if (level === 'off' || !TALK[level]) return '';
  const work = opts.noAgent ? WORK.split('\n').filter((l) => !l.includes('maxtok:scout')).join('\n') : WORK;
  return `[maxtok ${level}] Rules for every reply:\n${TALK[level]}\n${work}`;
}

function switchNotice(level) {
  if (level === 'off') return '[maxtok] Turned off by the user. Ignore earlier maxtok rules from now on.';
  return `[maxtok] Level changed by the user. These rules replace earlier maxtok rules.\n${rules(level)}`;
}

module.exports = { rules, switchNotice };
