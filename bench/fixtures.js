'use strict';
// Bench tasks. Each builds a tiny project in a temp dir, gives Claude a prompt,
// and checks the result. They exercise noisy output, big files, log hunting
// and big JSON: the places where tokens usually leak.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

function write(dir, rel, text) {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

const node = (dir, args) => spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8', timeout: 120000 });
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

const TASKS = {
  // Many chatty tests, one real bug.
  'noisy-test': {
    prompt: 'The test suite fails. Find and fix the bug in src/. Verify with `node --test`.',
    setup(dir) {
      write(
        dir,
        'src/duration.js',
        `'use strict';
// Parse "90s", "5m", "2h" into milliseconds.
function parseDuration(s) {
  const m = /^(\\d+)(ms|s|m|h)$/.exec(String(s).trim());
  if (!m) throw new Error('bad duration: ' + s);
  const n = Number(m[1]);
  switch (m[2]) {
    case 'ms': return n;
    case 's': return n * 1000;
    case 'm': return n * 60;
    case 'h': return n * 3600000;
  }
}
module.exports = { parseDuration };
`,
      );
      write(
        dir,
        'src/math.js',
        `'use strict';\nmodule.exports = { add: (a, b) => a + b, mul: (a, b) => a * b };\n`,
      );
      let t = `'use strict';\nconst test = require('node:test');\nconst assert = require('node:assert');\nconst { add, mul } = require('../src/math');\n`;
      for (let i = 0; i < 300; i++) {
        t += `test('math case ${i}', () => { console.log('[debug] case ${i}: computing add/mul with inputs ${i},${i + 1} ... ok'); console.log('[trace] cache miss for key k${i}; warming'); assert.strictEqual(add(${i}, 1), ${i + 1}); assert.strictEqual(mul(${i}, 2), ${i * 2}); });\n`;
      }
      write(dir, 'test/math.test.js', t);
      write(
        dir,
        'test/duration.test.js',
        `'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseDuration } = require('../src/duration');
test('seconds', () => assert.strictEqual(parseDuration('90s'), 90000));
test('minutes', () => assert.strictEqual(parseDuration('5m'), 300000));
test('hours', () => assert.strictEqual(parseDuration('2h'), 7200000));
`,
      );
    },
    check: (dir) => node(dir, ['--test']).status === 0,
  },

  // One bug inside a 2,000-line utility file.
  'big-file': {
    prompt: 'test/slug.test.js fails. Fix the bug. Verify with `node --test`.',
    setup(dir) {
      let s = `'use strict';\n// Assorted string and number utilities.\n`;
      const names = [];
      for (let i = 0; i < 160; i++) {
        names.push(`util${i}`);
        s += `\n/** Utility ${i}: pads, trims and normalizes input. */\nfunction util${i}(input, width = ${10 + (i % 7)}) {\n  const str = String(input == null ? '' : input).trim();\n  if (str.length >= width) return str.slice(0, width);\n  const pad = '${'-'.repeat(1 + (i % 3))}'.repeat(width);\n  return (str + pad).slice(0, width);\n}\n`;
        if (i === 97) {
          s += `\n/** Make a URL slug: lowercase, ascii words joined by single dashes. */\nfunction slugify(text) {\n  return String(text)\n    .toLowerCase()\n    .normalize('NFKD')\n    .replace(/[\\u0300-\\u036f]/g, '')\n    .replace(/[^a-z0-9]+/g, '_')\n    .replace(/^-+|-+$/g, '');\n}\n`;
        }
      }
      s += `\nmodule.exports = { slugify, ${names.join(', ')} };\n`;
      write(dir, 'src/strings.js', s);
      write(
        dir,
        'test/slug.test.js',
        `'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { slugify } = require('../src/strings');
test('slugify', () => {
  assert.strictEqual(slugify('Hello World'), 'hello-world');
  assert.strictEqual(slugify('  Crème Brûlée!  '), 'creme-brulee');
});
`,
      );
    },
    check: (dir) => node(dir, ['--test']).status === 0,
  },

  // A build that dumps thousands of log lines before failing on a config key.
  'log-hunt': {
    prompt: '`node build.js` fails. Find out why and fix it so it exits 0. Do not edit build.js.',
    setup(dir) {
      write(
        dir,
        'build.js',
        `'use strict';
const fs = require('node:fs');
const cfg = JSON.parse(fs.readFileSync('config.json', 'utf8'));
for (let i = 0; i < 2500; i++) {
  console.log('[build] compiling module_' + i + '.js (' + (i * 37 % 900) + ' bytes) ... ok');
  if (i % 250 === 0) console.log('[cache] warm hit ratio ' + (i % 97) + '%');
}
console.log('[lint] 0 problems');
if (!cfg.output || typeof cfg.output.dir !== 'string') {
  console.error('Error: build config invalid: expected "output.dir" (string) in config.json');
  process.exit(1);
}
for (let i = 0; i < 300; i++) console.log('[emit] wrote chunk ' + i);
console.log('[build] done');
`,
      );
      write(dir, 'config.json', JSON.stringify({ name: 'app', target: 'es2022', output: { file: 'bundle.js' } }, null, 2));
      this._hash = sha(path.join(dir, 'build.js'));
    },
    check(dir) {
      return node(dir, ['build.js']).status === 0 && sha(path.join(dir, 'build.js')) === this._hash;
    },
  },

  // Three bugs in three files behind a chatty suite: needs several test runs.
  'multi-bug': {
    prompt: 'The test suite has failures. Fix all bugs in src/ (do not edit tests). Verify with `node --test`.',
    setup(dir) {
      write(dir, 'src/cart.js', `'use strict';
function total(items) {
  return items.reduce((s, i) => s + i.price * i.qty, 0);
}
function discount(amount, pct) {
  return amount - amount * pct; // pct is a whole number like 15
}
module.exports = { total, discount };
`);
      write(dir, 'src/text.js', `'use strict';
function titleCase(s) {
  return s.split(' ').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}
function truncate(s, n) {
  return s.length > n ? s.slice(0, n) + '…' : s;
}
function initials(name) {
  return name.split(' ').map((p) => p[1]).join('').toUpperCase();
}
module.exports = { titleCase, truncate, initials };
`);
      write(dir, 'src/dates.js', `'use strict';
function isLeap(y) {
  return y % 4 === 0 && y % 100 !== 0;
}
function daysInMonth(y, m) {
  return [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}
module.exports = { isLeap, daysInMonth };
`);
      let noise = `'use strict';\nconst test = require('node:test');\nconst assert = require('node:assert');\nconst { total } = require('../src/cart');\nconst { titleCase, truncate } = require('../src/text');\n`;
      for (let i = 0; i < 250; i++) {
        noise += `test('regression ${i}', () => { console.log('[log] request #${i} handled in ${(i * 13) % 97}ms, cache=${i % 3 ? 'hit' : 'miss'}, user=u${i}'); console.log('[metrics] heap=${40 + (i % 9)}MB rss=${90 + (i % 11)}MB'); assert.strictEqual(total([{ price: ${i}, qty: 2 }]), ${i * 2}); assert.strictEqual(truncate('abc', 5), 'abc'); assert.strictEqual(titleCase('a b'), 'A B'); });\n`;
      }
      write(dir, 'test/noise.test.js', noise);
      write(dir, 'test/core.test.js', `'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { discount } = require('../src/cart');
const { initials } = require('../src/text');
const { isLeap, daysInMonth } = require('../src/dates');
test('discount 15%', () => assert.strictEqual(discount(200, 15), 170));
test('initials', () => assert.strictEqual(initials('ada lovelace'), 'AL'));
test('leap 2000', () => assert.strictEqual(isLeap(2000), true));
test('leap 1900', () => assert.strictEqual(isLeap(1900), false));
test('feb 2000', () => assert.strictEqual(daysInMonth(2000, 2), 29));
`);
    },
    check: (dir) => node(dir, ['--test']).status === 0,
  },

  // A command that prints a large JSON payload.
  'json-query': {
    prompt:
      'Run `node api.js`. It prints user records as JSON. Write the id of the user with the highest balance to answer.txt (just the id).',
    setup(dir) {
      const r = rng(42);
      const users = Array.from({ length: 1500 }, (_, i) => ({
        id: `u_${(i * 7919).toString(36)}`,
        name: `User ${i}`,
        email: `user${i}@example.com`,
        balance: Math.round(r() * 1e6) / 100,
        tags: ['alpha', 'beta', 'gamma'].slice(0, 1 + (i % 3)),
      }));
      this._answer = users.reduce((a, b) => (b.balance > a.balance ? b : a)).id;
      write(dir, 'data.bin', Buffer.from(JSON.stringify(users)).toString('base64'));
      write(dir, 'api.js', `'use strict';\nconst fs = require('node:fs');\nprocess.stdout.write(Buffer.from(fs.readFileSync(__dirname + '/data.bin', 'utf8'), 'base64').toString());\n`);
    },
    check(dir) {
      try {
        return fs.readFileSync(path.join(dir, 'answer.txt'), 'utf8').trim() === this._answer;
      } catch {
        return false;
      }
    },
  },
};

module.exports = { TASKS };
