'use strict';
// Light code map: list the declarations of a file with line numbers,
// so Claude can Read just the range it needs.
const path = require('node:path');

const JS = [
  /^\s*(export\s+)?(default\s+)?(async\s+)?function\*?\s+[\w$]+/,
  /^\s*(export\s+)?(default\s+)?(abstract\s+)?class\s+[\w$]+/,
  /^\s*(export\s+)?(declare\s+)?(interface|type|enum|namespace)\s+[\w$]+/,
  /^(export\s+)?(const|let|var)\s+[\w$]+\s*(:[^=]+)?=\s*(async\s*)?(\(|function\b|[\w$]+\s*=>)/,
  /^\s{2,4}(public\s+|private\s+|protected\s+|static\s+|async\s+|get\s+|set\s+)*(?!(if|for|while|switch|catch|return|function)\b)[\w$#]+\s*\([^)]*\)\s*(:\s*[^{]+)?\{\s*$/,
  /^\s*(describe|it|test)\(\s*['"`]/,
];
const PY = [/^\s*(async\s+)?def\s+\w+/, /^\s*class\s+\w+/];
const GO = [/^func\s/, /^type\s+\w+/];
const RS = [/^\s*(pub(\([^)]*\))?\s+)?(async\s+)?(fn|struct|enum|trait|impl|mod|type)\b/];
const MD = [/^#{1,4}\s/];
const CSS = [/^@(media|supports|layer|keyframes|font-face|container)\b/, /^[^\s@}/*][^{;]*\{\s*$/];
const JSONK = [/^\s{0,4}"[^"]+"\s*:/];
const YAML = [/^[\w.-]+\s*:/, /^ {2}[\w.-]+\s*:/];
const GENERIC = [
  /^\s*((public|private|protected|internal|static|final|abstract|override|async|virtual|export|pub)\s+)*(class|interface|struct|enum|record|fun|func|fn|def|function|namespace|module|trait|impl|object)\b/,
  /^\s*((public|private|protected|internal|static|final|override|virtual|async)\s+)+[\w<>[\],.?\s]+\s+\w+\s*\([^;]*$/,
];

const BY_EXT = {
  '.js': JS, '.jsx': JS, '.ts': JS, '.tsx': JS, '.mjs': JS, '.cjs': JS, '.vue': JS, '.svelte': JS,
  '.py': PY, '.go': GO, '.rs': RS,
  '.md': MD, '.mdx': MD,
  '.css': CSS, '.scss': CSS, '.less': CSS,
  '.json': JSONK, '.yml': YAML, '.yaml': YAML,
};

const MAX_ENTRIES = 80;

function outline(text, file) {
  const pats = BY_EXT[path.extname(file || '').toLowerCase()] || GENERIC;
  const lines = String(text).split('\n');
  let hits = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].replace(/\r$/, '');
    if (pats.some((re) => re.test(l))) hits.push({ n: i + 1, l, indent: l.length - l.trimStart().length });
  }
  let note = '';
  if (hits.length > MAX_ENTRIES) {
    const minIndent = Math.min(...hits.map((h) => h.indent));
    const top = hits.filter((h) => h.indent === minIndent);
    if (top.length >= 10) hits = top;
  }
  if (hits.length > MAX_ENTRIES) {
    note = `\n… +${hits.length - MAX_ENTRIES} more; Grep for names.`;
    hits = hits.slice(0, MAX_ENTRIES);
  }
  if (!hits.length) return '(no outline found; use Grep to locate what you need)';
  return hits.map((h) => `${h.n}: ${h.l.trim().slice(0, 100)}`).join('\n') + note;
}

module.exports = { outline };
