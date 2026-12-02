#!/usr/bin/env node
'use strict';
// Proves each bench task is fair: its check fails before the fix and passes after
// a reference fix. Free to run (no Claude calls).  node bench/selfcheck.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { TASKS } = require('./fixtures');

const edit = (f, a, b) => fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(a, b));
const FIXES = {
  'noisy-test': (d) => edit(path.join(d, 'src/duration.js'), 'n * 60;', 'n * 60000;'),
  'big-file': (d) => edit(path.join(d, 'src/strings.js'), "/g, '_')", "/g, '-')"),
  'log-hunt': (d) => {
    const f = path.join(d, 'config.json');
    const c = JSON.parse(fs.readFileSync(f, 'utf8'));
    c.output.dir = 'dist';
    fs.writeFileSync(f, JSON.stringify(c, null, 2));
  },
  'json-query': (d) => fs.writeFileSync(path.join(d, 'answer.txt'), TASKS['json-query']._answer),
  'multi-bug': (d) => {
    edit(path.join(d, 'src/cart.js'), 'amount * pct;', 'amount * pct / 100;');
    edit(path.join(d, 'src/text.js'), 'p[1]', 'p[0]');
    edit(path.join(d, 'src/dates.js'), 'y % 4 === 0 && y % 100 !== 0', '(y % 4 === 0 && y % 100 !== 0) || y % 400 === 0');
  },
  'hard-expr': (d) => {
    const f = path.join(d, 'src/expr.js');
    edit(f, '-parse(35)', '-parse(25)');
    edit(f, 'bp < minBp', 'bp <= minBp');
    edit(f, 'const right = parse(bp);', "const right = parse(op === '^' ? bp - 1 : bp);");
    edit(f, 'args.push(parse(0)); }\n', "args.push(parse(0)); }\n      expect(')');\n");
  },
  'hard-cache': (d) => {
    const f = path.join(d, 'src/cache.js');
    edit(f, 'this.now() > e.exp', 'this.now() >= e.exp');
    edit(f, '    return e.value;', '    this.map.delete(key);\n    this.map.set(key, e);\n    return e.value;');
    edit(f, '    if (this.map.size >= this.capacity) this.map.delete([...this.map.keys()].pop());', '    this._purge();\n    if (this.map.size >= this.capacity) this.map.delete(this.map.keys().next().value);');
  },
  'hard-csv': (d) => {
    const f = path.join(d, 'src/csv.js');
    edit(f, "field += '\"'; i += 1;", "field += '\"'; i += 2;");
    edit(f, "text[i - 1] === '\\n'", "text[i + 1] === '\\n'");
    edit(f, "if (field !== '') {", "if (field !== '' || row.length) {");
  },
};

const size = (d, args) => {
  const r = spawnSync(process.execPath, args, { cwd: d, encoding: 'utf8' });
  return (r.stdout || '').length + (r.stderr || '').length;
};

let ok = true;
for (const [name, task] of Object.entries(TASKS)) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `maxtok-fx-${name}-`));
  task.setup.call(task, d);
  const before = task.check.call(task, d);
  const info = ({
    'noisy-test': () => `test output ${size(d, ['--test'])} chars`,
    'log-hunt': () => `build output ${size(d, ['build.js'])} chars`,
    'json-query': () => `api output ${size(d, ['api.js'])} chars`,
    'multi-bug': () => `test output ${size(d, ['--test'])} chars`,
    'big-file': () => `${fs.readFileSync(path.join(d, 'src/strings.js'), 'utf8').split('\n').length} lines`,
  }[name] || (() => task.group || ''))();
  FIXES[name](d);
  const after = task.check.call(task, d);
  const good = !before && after;
  ok = ok && good;
  console.log(`${good ? '✓' : '✗'} ${name.padEnd(11)} fails before fix: ${!before}, passes after: ${after}  (${info})`);
}
process.exitCode = ok ? 0 : 1;
