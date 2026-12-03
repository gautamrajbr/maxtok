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
  const original = {
    model: 'opus',
    effortLevel: 'xhigh',
    modelSettings: { 'claude-opus-5-5': { effortLevel: 'xhigh' } },
    env: { KEEP: '1' },
    permissions: { deny: ['WebFetch', 'Bash(rm:*)'] },
  };
  fs.writeFileSync(sf, JSON.stringify(original));
  const say = (prompt) => {
    const r = spawnSync(process.execPath, [HOOK, 'prompt'], {
      input: JSON.stringify({ prompt }),
      env: { ...process.env, MAXTOK_HOME: home, MAXTOK_LEVEL: '', CLAUDE_CONFIG_DIR: cfg },
      encoding: 'utf8',
    });
    return JSON.parse(r.stdout).reason;
  };
  const read = () => JSON.parse(fs.readFileSync(sf, 'utf8'));

  assert.match(say('maxtok tune apply'), /tune "safe" applied/);
  let s = read();
  assert.strictEqual(s.env.SLASH_COMMAND_TOOL_CHAR_BUDGET, '4000');
  assert.strictEqual(s.env.KEEP, '1');
  assert.match(say('maxtok tune lean'), /Run "maxtok tune undo" first/);
  assert.match(say('maxtok tune undo'), /undone/);
  assert.deepStrictEqual(read(), original);

  assert.match(say('maxtok tune lean'), /tune "lean" applied/);
  s = read();
  assert.ok(s.permissions.deny.includes('Skill') && s.permissions.deny.includes('Agent'));
  assert.strictEqual(s.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false', 'trim: connectors off');
  assert.ok(s.permissions.deny.includes('mcp__claude-artifacts__publish_files'), 'trim: eager artifact tools');
  assert.ok(!s.permissions.deny.includes('mcp__claude-artifacts'), 'never the whole server (turns tool search off)');
  assert.strictEqual(s.permissions.deny.filter((d) => d === 'WebFetch').length, 1, 'no duplicate deny');
  say('maxtok tune undo');
  assert.deepStrictEqual(read(), original, 'undo keeps the user\'s own deny rules');

  assert.match(say('maxtok tune eco'), /tune "eco" applied/);
  assert.strictEqual(read().model, 'haiku');
  say('maxtok tune undo');
  assert.deepStrictEqual(read(), original, 'undo restores the previous model');

  assert.match(say('maxtok tune max'), /tune "max" applied/);
  s = read();
  assert.strictEqual(s.model, 'haiku');
  assert.ok(!s.permissions.deny.includes('Agent'), 'max keeps Agent for the advisor');
  assert.match(say('maxtok'), /level: ultra/);
  say('maxtok tune undo');
  assert.deepStrictEqual(read(), original);
  assert.match(say('maxtok'), /level: full/, 'undo restores the level');

  assert.match(say('maxtok tune opus'), /tune "opus" applied/);
  s = read();
  assert.strictEqual(s.effortLevel, 'high');
  assert.strictEqual(s.modelSettings['claude-opus-5-5'].effortLevel, 'high', 'per-model effort overridden too');
  say('maxtok tune undo');
  assert.deepStrictEqual(read(), original, 'undo restores both effort levels');
});

test('rules: advisor hint only for a cheap main model, none when Agent is denied', () => {
  const { rules } = require('../scripts/rules');
  assert.match(rules('full', { advisor: true }), /maxtok:advisor/);
  assert.doesNotMatch(rules('full', {}), /maxtok:advisor/);
  const lean = rules('full', { noAgent: true, advisor: true });
  assert.doesNotMatch(lean, /maxtok:(advisor|scout)/);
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

// ---------- maxtok ui ----------
const ui = require('../scripts/ui');

test('rules: point Claude at the ui tool with a real path', () => {
  const { rules } = require('../scripts/rules');
  const m = rules('full', {}).match(/node "([^"]+ui\.js)"/);
  assert.ok(m, 'ui rule present');
  assert.ok(fs.existsSync(m[1]), 'path in rule exists');
});

test('ui: source map lookup (plain + index map) and path cleanup', () => {
  assert.deepStrictEqual(ui.vlq('yBAEA'), [25, 0, 2, 0]);
  const map = { sources: ['webpack://_N_E/./src/a.css'], mappings: 'AAUA;AAUA;AAUA,yBAEA' };
  assert.deepStrictEqual(ui.lookup(map, 1, 0), { source: 'webpack://_N_E/./src/a.css', line: 21 });
  assert.strictEqual(ui.lookup(map, 2, 30).line, 33, 'later segment on the same line');
  assert.strictEqual(ui.lookup(map, 2, 3).line, 31);
  const index = { sections: [{ offset: { line: 0, column: 0 }, map: { sources: ['x'], mappings: 'AAAA' } }, { offset: { line: 5, column: 0 }, map }] };
  assert.strictEqual(ui.lookup(index, 6, 0).line, 21);
  assert.strictEqual(ui.cleanSource('webpack://_N_E/./src/a.css'), 'src/a.css');
  assert.strictEqual(ui.cleanSource('turbopack:///[project]/src/b.css'), 'src/b.css');
  assert.strictEqual(ui.cleanSource('file:///C:/repo/src/c.css', 'C:\\repo'), 'src/c.css');
});

test('ui: cascade marks overridden declarations', () => {
  const e = ui.markWinners([
    { where: 'a.css:1', sel: '.x', props: [{ name: 'color', value: 'red', important: true }, { name: 'width', value: '1px' }] },
    { where: 'a.css:9', sel: '.y .x', props: [{ name: 'color', value: 'blue' }, { name: 'width', value: '2px' }] },
  ]).map(ui.formatRule);
  assert.deepStrictEqual(e, ['a.css:1 .x { color: red !important; -width: 1px }', 'a.css:9 .y .x { -color: blue; width: 2px }']);
});

test('ui: live page check finds the planted bugs', { skip: !ui.findBrowser() && 'no Chrome/Edge installed', timeout: 60000 }, async () => {
  const http = require('node:http');
  const dir = path.join(__dirname, 'fixtures', 'ui');
  const server = http.createServer((q, s) => {
    const f = path.join(dir, q.url === '/' ? 'index.html' : q.url.slice(1));
    if (!fs.existsSync(f)) return s.writeHead(404).end();
    s.writeHead(200, { 'content-type': f.endsWith('.css') ? 'text/css' : f.endsWith('.map') ? 'application/json' : 'text/html' });
    s.end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const out = await ui.run(ui.parseArgs([`http://127.0.0.1:${server.address().port}/`, '.price', '--mobile']));
    for (const want of [
      /console\.error: boom test/,
      /HTTP 404 \/missing\.png/,
      /page scrolls sideways: content 500px wide, viewport 375px/,
      /sticks out right by 125px: span\.price/,
      /covered by div\.cover: button#buy "Buy"/,
      /text cut off 124px wide: div\.cut/,
      /broken image: \/missing\.png/,
      /src\/styles\/app\.css:21 \.price \{ width: 500px; white-space: nowrap \}/,
      /src\/styles\/app\.css:33 @media \(max-width: 600px\) \.price \{ color: red \}/,
    ]) assert.match(out, want);
  } finally {
    server.close();
  }
});

test('hook: big-chat warning once per step, user-only, read-guard still works after', () => {
  const home = tmpHome();
  const tr = path.join(home, 't.jsonl');
  const usage = (n) => JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: n } } });
  fs.writeFileSync(tr, `${usage(10000)}\n`);
  const ev = { session_id: 'w1', prompt: 'hi', transcript_path: tr };
  assert.strictEqual(runHook('prompt', ev, home), null, 'small chat: no warning');
  fs.appendFileSync(tr, `${usage(90000)}\n{"type":"user"}\n`);
  const w = runHook('prompt', ev, home);
  assert.match(w.systemMessage, /~91k tokens/);
  assert.strictEqual(w.hookSpecificOutput, undefined, 'nothing sent to the model');
  assert.strictEqual(runHook('prompt', ev, home), null, 'same step: warned once');
  fs.appendFileSync(tr, `${usage(170000)}\n`);
  assert.match(runHook('prompt', ev, home).systemMessage, /~171k/);
  const big = path.join(home, 'big.js');
  fs.writeFileSync(big, Array.from({ length: 600 }, (_, i) => `export function fn${i}(a, b) { return a + b + ${i}; }`).join('\n'));
  const rg = runHook('read-guard', { session_id: 'w1', tool_name: 'Read', tool_input: { file_path: big } }, home);
  assert.strictEqual(rg.hookSpecificOutput.permissionDecision, 'deny', 'shared session file did not break read-guard');
});
