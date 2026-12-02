'use strict';
// Shrinks long command output before Claude sees it.
// Keeps: head, tail, errors (+context), summary lines. Collapses repeats.
// JSON gets a structure peek. The full output is always saved to disk.

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]/g;

const ERR =
  /\b(errors?|err!|fail|failed|failing|failure|exception|traceback|panic|fatal|assert|assertion|expected|received|cannot|can't|unable|not found|denied|refused|segmentation fault|aborted|invalid|missing|unexpected|undefined is not|is not defined|no such file)\b|[✗✖×❌]|\bFAIL\b|^\s*●\s/i;
const WARN = /\b(warn|warning|deprecated)\b/i;
const SUMMARY =
  /\b(pass(ed|es|ing)?|fail(ed|s|ing)?|skip(ped)?|todo|tests?|suites?|total|summary|errors?|warnings?|done|finished|exit(ed)?( code| with)?|took|duration|elapsed|compiled|built)\b|^#\s*(pass|fail|tests|suites|ok)\b|^ok\b|^not ok\b/i;
const NOISE = [
  /^\s*[[(]?[=#>\-.\s]{8,}[\])]?\s*\d{1,3}(\.\d+)?\s*%/, // progress bars
  /^\s*\d{1,3}(\.\d+)?\s*%\s*$/, // bare percentages
  /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷|/\\-]\s*$/, // spinner frames
];

// Commands whose output IS the content Claude asked for: leave them alone
// unless they are really huge.
const READ_CMDS = new Set([
  'cat', 'type', 'get-content', 'gc', 'head', 'tail', 'sed', 'awk', 'nl', 'less', 'more', 'bat',
  'jq', 'yq', 'diff', 'grep', 'egrep', 'rg', 'findstr', 'select-string', 'sls', 'wc', 'ls', 'dir',
]);
const READ_GIT = new Set(['show', 'diff', 'blame']);
const READ_PASS_LIMIT = 30000;
const MAX_LINE = 400;

function cleanLines(text) {
  return String(text)
    .replace(ANSI, '')
    .split('\n')
    .map((l) => {
      l = l.replace(/\r+$/, '');
      const i = l.lastIndexOf('\r'); // progress redraws: keep the final frame
      return i >= 0 ? l.slice(i + 1) : l;
    });
}

function isContentRead(command) {
  const segments = String(command || '').split(/&&|\|\||;|\n/);
  for (const seg of segments) {
    for (const part of seg.split('|')) {
      const words = part.trim().split(/\s+/);
      const w = (words[0] || '').toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
      if (READ_CMDS.has(w)) return true;
      if (w === 'git' && READ_GIT.has((words[1] || '').toLowerCase())) return true;
    }
  }
  return false;
}

const norm = (l) =>
  l
    .replace(/0x[0-9a-f]+/gi, 'h')
    .replace(/\b[0-9a-f]{7,40}\b/gi, 'h')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();

// Collapse runs of lines that only differ in numbers/hashes.
function collapseRepeats(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const key = norm(lines[i]);
    let j = i + 1;
    while (j < lines.length && norm(lines[j]) === key) j++;
    const run = j - i;
    if (run <= 2 || key === '') {
      if (key === '') out.push(''); // many blank lines -> one
      else for (let k = i; k < j; k++) out.push(lines[k]);
    } else {
      out.push(lines[i], `  … ×${run - 1} more like above`);
    }
    i = j;
  }
  return out;
}

const cost = (l) => Math.min(l.length, MAX_LINE) + 1;
const clip = (l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l);

// Pick the most useful lines under a char budget, keep original order.
function selectLines(lines, budget) {
  const n = lines.length;
  const pri = new Int8Array(n); // 0 = filler
  const bump = (i, p) => {
    if (i >= 0 && i < n && pri[i] < p) pri[i] = p;
  };
  const head = Math.min(8, n);
  const tail = Math.min(15, n);
  for (let i = 0; i < head; i++) bump(i, 5);
  for (let i = n - tail; i < n; i++) bump(i, 5);
  for (let i = 0; i < n; i++) {
    const l = lines[i];
    if (ERR.test(l)) {
      bump(i, 4);
      for (let k = i - 2; k <= i + 6; k++) bump(k, 2);
    } else if (WARN.test(l)) bump(i, 1);
    if (i >= n - 60 && SUMMARY.test(l)) bump(i, 3);
  }
  const order = [];
  for (const p of [5, 4, 3, 2, 1]) for (let i = 0; i < n; i++) if (pri[i] === p) order.push(i);
  const keep = new Uint8Array(n);
  let used = 0;
  for (const i of order) {
    const c = cost(lines[i]);
    if (used + c > budget) continue;
    keep[i] = 1;
    used += c;
  }
  const out = [];
  let gap = 0;
  for (let i = 0; i < n; i++) {
    if (keep[i]) {
      if (gap) out.push(`… [${gap} lines omitted]`);
      gap = 0;
      out.push(clip(lines[i]));
    } else gap++;
  }
  if (gap) out.push(`… [${gap} lines omitted]`);
  return out;
}

function peek(v, depth = 0) {
  if (v === null) return 'null';
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    if (depth >= 3) return `array[${v.length}]`;
    return `array[${v.length}] of ${peek(v[0], depth + 1)}`;
  }
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    if (depth >= 3) return `{${keys.length} keys}`;
    const shown = keys.slice(0, 25).map((k) => `${k}: ${peek(v[k], depth + 1)}`);
    if (keys.length > 25) shown.push(`…+${keys.length - 25} keys`);
    return `{${shown.join(', ')}}`;
  }
  if (typeof v === 'string') return JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}…` : v);
  return String(v);
}

function jsonPeek(text, budget) {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return null;
  let v;
  try {
    v = JSON.parse(t);
  } catch {
    return null;
  }
  let s = `JSON shape: ${peek(v)}`;
  const sample = Array.isArray(v) ? v.slice(0, 2) : null;
  if (sample) s += `\nFirst items: ${JSON.stringify(sample).slice(0, 600)}`;
  if (s.length > budget) s = `${s.slice(0, budget)}…`;
  return `${s}\n(Query the full JSON with node/jq on the saved log.)`;
}

function shrinkText(text, budget) {
  if (!text) return text;
  const json = jsonPeek(text, budget);
  if (json) return json;
  let lines = cleanLines(text).filter((l) => !NOISE.some((re) => re.test(l)));
  lines = collapseRepeats(lines);
  const joined = lines.map(clip).join('\n');
  if (joined.length <= budget) return joined;
  return selectLines(lines, budget).join('\n');
}

// Main entry. Returns null when nothing should change.
function shrinkOutput({ stdout = '', stderr = '', command = '', shrinkAt, budget }) {
  const before = stdout.length + stderr.length;
  if (before < shrinkAt) return null;
  if (isContentRead(command) && before < READ_PASS_LIMIT) return null;
  let outBudget = budget;
  let errBudget = 0;
  if (stderr && stdout) {
    errBudget = Math.max(600, Math.round((budget * stderr.length) / before));
    outBudget = Math.max(600, budget - errBudget);
  } else if (stderr) {
    errBudget = budget;
    outBudget = 0;
  }
  const so = stdout ? shrinkText(stdout, outBudget) : stdout;
  const se = stderr ? shrinkText(stderr, errBudget) : stderr;
  const after = so.length + se.length;
  if (after >= before * 0.9) return null; // not worth it
  return { stdout: so, stderr: se, before, after };
}

module.exports = { shrinkOutput, shrinkText, isContentRead, collapseRepeats, selectLines, jsonPeek, cleanLines };
