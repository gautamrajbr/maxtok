'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { shrinkOutput, isContentRead, cleanLines } = require('../scripts/shrink');
const { outline } = require('../scripts/outline');

const HOOK = path.join(__dirname, '..', 'scripts', 'hook.js');
const KN = { shrinkAt: 4000, budget: 3000 };

function runHook(event, payload, home) {
  const r = spawnSync(process.execPath, [HOOK, event], {
    input: JSON.stringify(payload),
    env: { ...process.env, MAXTOK_HOME: home, MAXTOK_LEVEL: '' },
    encoding: 'utf8',
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout.startsWith('{') ? r.stdout : JSON.stringify({ text: r.stdout })) : null;
}

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'maxtok-test-'));

function noisyTestLog() {
  const lines = ['> app@1.0.0 test', '> node --test', ''];
  for (let i = 0; i < 3000; i++) lines.push(`✓ case ${i} passed (${i % 7}ms)`);
  lines.push('✖ parseDuration handles minutes (3ms)');
  lines.push('  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:');
  lines.push('  + actual - expected');
  lines.push('  + 60');
  lines.push('  - 60000');
  lines.push('      at TestContext.<anonymous> (test/big.test.js:12:10)');
  for (let i = 0; i < 500; i++) lines.push(`✓ other ${i} passed (1ms)`);
  lines.push('ℹ tests 3501', 'ℹ pass 3500', 'ℹ fail 1', 'ℹ duration_ms 812');
  return lines.join('\n');
}

test('small output is left alone', () => {
  assert.strictEqual(shrinkOutput({ stdout: 'ok\n'.repeat(100), ...KN }), null);
});

test('noisy test log keeps the failure and the summary, fits budget', () => {
  const log = noisyTestLog();
  const r = shrinkOutput({ stdout: log, command: 'npm test', ...KN });
  assert.ok(r, 'should shrink');
  assert.ok(r.stdout.length <= KN.budget + 200, `too big: ${r.stdout.length}`);
  for (const must of ['parseDuration handles minutes', 'AssertionError', '- 60000', 'ℹ fail 1', 'ℹ duration_ms']) {
    assert.ok(r.stdout.includes(must), `missing: ${must}`);
  }
  assert.ok(r.before / r.after > 20, `ratio only ${(r.before / r.after).toFixed(1)}`);
});

test('explicit content reads pass through unless huge', () => {
  assert.ok(isContentRead('cd src && cat big.js'));
  assert.ok(isContentRead('git diff HEAD~1'));
  assert.ok(isContentRead('npm test | tail -50'));
  assert.ok(!isContentRead('npm test'));
  assert.strictEqual(shrinkOutput({ stdout: 'x'.repeat(10000), command: 'cat big.txt', ...KN }), null);
  assert.ok(shrinkOutput({ stdout: 'line\n'.repeat(20000), command: 'cat huge.txt', ...KN }));
});

test('big JSON becomes a shape peek', () => {
  const data = Array.from({ length: 2000 }, (_, i) => ({ id: i, name: `user${i}`, balance: i * 3 }));
  const r = shrinkOutput({ stdout: JSON.stringify(data), command: 'node api.js', ...KN });
  assert.ok(r.stdout.includes('array[2000] of {id: number'.replace('number', '0')) || r.stdout.includes('array[2000]'));
  assert.ok(r.stdout.includes('First items'));
  assert.ok(r.stdout.length < 1500);
});

test('progress redraws keep only the final frame, ANSI stripped', () => {
  const lines = cleanLines('\x1b[32mgreen\x1b[0m\r\nDownloading 10%\rDownloading 100%\r\n');
  assert.deepStrictEqual(lines.slice(0, 2), ['green', 'Downloading 100%']);
});

test('outline lists JS declarations with line numbers', () => {
  const src = ['const a = 1;', 'export function foo(x) {', '  return x;', '}', 'class Bar {', '  baz(y) {', '  }', '}'].join('\n');
  const o = outline(src, 'x.js');
  assert.match(o, /^2: export function foo/m);
  assert.match(o, /^5: class Bar/m);
  assert.match(o, /^6: baz\(y\)/m);
});

test('hook: session-start injects rules', () => {
  const home = tmpHome();
  const out = runHook('session-start', { hook_event_name: 'SessionStart' }, home);
  assert.match(out.hookSpecificOutput.additionalContext, /\[maxtok full\]/);
});

test('hook: shrink rewrites Bash output and saves the raw log', () => {
  const home = tmpHome();
  const out = runHook(
    'shrink',
    {
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
      tool_response: { stdout: noisyTestLog(), stderr: '', interrupted: false, isImage: false },
    },
    home,
  );
  const u = out.hookSpecificOutput.updatedToolOutput;
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.strictEqual(u.interrupted, false);
  const m = u.stdout.match(/Full output: (.+)\]$/);
  assert.ok(m, 'footer with path');
  assert.ok(fs.readFileSync(m[1], 'utf8').includes('case 2999 passed'));
});

test('hook: zero-token commands, and normal prompts pass', () => {
  const home = tmpHome();
  const a = runHook('prompt', { prompt: 'maxtok ultra' }, home);
  assert.strictEqual(a.decision, 'block');
  assert.match(a.reason, /full → ultra/);
  const b = runHook('prompt', { prompt: 'fix the login bug' }, home);
  assert.match(b.hookSpecificOutput.additionalContext, /\[maxtok ultra\]/, 'one-time level notice');
  const c = runHook('prompt', { prompt: 'fix the login bug' }, home);
  assert.strictEqual(c, null, 'notice only once');
  const d = runHook('prompt', { prompt: 'maxtok should also handle yaml' }, home);
  assert.strictEqual(d, null, 'normal prompt starting with maxtok is not eaten');
});

test('tune apply/undo only touches its own keys', () => {
  const home = tmpHome();
  const cfg = path.join(home, 'cfg');
  fs.mkdirSync(cfg);
  const sf = path.join(cfg, 'settings.json');
  fs.writeFileSync(sf, JSON.stringify({ model: 'opus', env: { KEEP: '1' } }));
  const env0 = { ...process.env };
  process.env.CLAUDE_CONFIG_DIR = cfg;
  try {
    const r = spawnSync(process.execPath, [HOOK, 'prompt'], {
      input: JSON.stringify({ prompt: 'maxtok tune apply' }),
      env: { ...process.env, MAXTOK_HOME: home, MAXTOK_LEVEL: '' },
      encoding: 'utf8',
    });
    assert.match(JSON.parse(r.stdout).reason, /tune applied/);
    let s = JSON.parse(fs.readFileSync(sf, 'utf8'));
    assert.strictEqual(s.env.SLASH_COMMAND_TOOL_CHAR_BUDGET, '4000');
    assert.strictEqual(s.env.KEEP, '1');
    spawnSync(process.execPath, [HOOK, 'prompt'], {
      input: JSON.stringify({ prompt: 'maxtok tune undo' }),
      env: { ...process.env, MAXTOK_HOME: home, MAXTOK_LEVEL: '' },
      encoding: 'utf8',
    });
    s = JSON.parse(fs.readFileSync(sf, 'utf8'));
    assert.deepStrictEqual(s, { model: 'opus', env: { KEEP: '1' } });
  } finally {
    process.env = env0;
  }
});

test('hook: read-guard outlines a big file once, then allows', () => {
  const home = tmpHome();
  const file = path.join(home, 'big.js');
  const body = [];
  for (let i = 0; i < 600; i++) body.push(`export function fn${i}(a, b) {`, `  return a + b + ${i};`, '}');
  fs.writeFileSync(file, body.join('\n'));
  const ev = { session_id: 's1', tool_name: 'Read', tool_input: { file_path: file } };
  const first = runHook('read-guard', ev, home);
  assert.strictEqual(first.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(first.hookSpecificOutput.permissionDecisionReason, /1: export function fn0/);
  assert.strictEqual(runHook('read-guard', ev, home), null, 'second full read allowed');
  const ranged = { ...ev, session_id: 's2', tool_input: { file_path: file, offset: 10, limit: 20 } };
  assert.strictEqual(runHook('read-guard', ranged, home), null, 'ranged read allowed');
});
