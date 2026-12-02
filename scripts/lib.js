'use strict';
// Shared helpers: state, per-level knobs, stats log, raw-output store.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const HOME = process.env.MAXTOK_HOME || path.join(os.homedir(), '.maxtok');
const LEVELS = ['off', 'lite', 'full', 'ultra'];
const DEFAULT_LEVEL = 'full';

// shrinkAt: Bash output (chars) above this gets shrunk.
// budget:   target size (chars) after shrinking.
// readLines: full Read of a file longer than this is answered with an outline first.
const KNOBS = {
  lite: { shrinkAt: 8000, budget: 6000, readLines: 800 },
  full: { shrinkAt: 4000, budget: 3000, readLines: 400 },
  ultra: { shrinkAt: 2500, budget: 1800, readLines: 250 },
};

function ensureDir(d) {
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJSON(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

const STATE_FILE = path.join(HOME, 'state.json');

function getState() {
  const saved = readJSON(STATE_FILE, {});
  const env = String(process.env.MAXTOK_LEVEL || '').toLowerCase();
  let level = DEFAULT_LEVEL;
  if (LEVELS.includes(env)) level = env;
  else if (LEVELS.includes(saved.level)) level = saved.level;
  return { ...saved, level };
}

function setState(patch) {
  const next = { ...readJSON(STATE_FILE, {}), ...patch };
  writeJSON(STATE_FILE, next);
  return next;
}

function knobs(level) {
  return KNOBS[level] || KNOBS[DEFAULT_LEVEL];
}

function logStat(rec) {
  try {
    ensureDir(HOME);
    fs.appendFileSync(path.join(HOME, 'stats.jsonl'), `${JSON.stringify({ t: Date.now(), ...rec })}\n`);
  } catch {
    /* stats are best effort */
  }
}

function saveRaw(text, tag) {
  const dir = ensureDir(path.join(HOME, 'raw'));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `${stamp}-${tag}-${process.pid}.log`);
  fs.writeFileSync(file, text);
  return file;
}

// Drop raw logs and per-session files older than maxAgeDays.
function cleanup(maxAgeDays = 3) {
  const cutoff = Date.now() - maxAgeDays * 86400000;
  for (const sub of ['raw', 'sessions']) {
    const dir = path.join(HOME, sub);
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const f = path.join(dir, name);
      try {
        if (fs.statSync(f).mtimeMs < cutoff) fs.unlinkSync(f);
      } catch {
        /* ignore */
      }
    }
  }
}

function sessionFile(sessionId) {
  const safe = String(sessionId || 'nosession').replace(/[^\w-]/g, '_').slice(0, 80);
  return path.join(HOME, 'sessions', `${safe}.json`);
}

const estTokens = (chars) => Math.round(chars / 4);
const fmt = (n) => Number(n).toLocaleString('en-US');

module.exports = {
  HOME,
  LEVELS,
  DEFAULT_LEVEL,
  ensureDir,
  readJSON,
  writeJSON,
  getState,
  setState,
  knobs,
  logStat,
  saveRaw,
  cleanup,
  sessionFile,
  estTokens,
  fmt,
};
