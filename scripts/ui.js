#!/usr/bin/env node
'use strict';
// maxtok ui: a small, exact view of a running web page, so Claude does not have to
// curl whole HTML pages or read whole CSS files to "see" a UI bug.
//
//   node ui.js <url> [css-selector] [--mobile] [--width N --height N] [--max N] [--wait ms]
//
// Prints: console/HTTP errors, layout problems (sideways overflow, cut-off text, broken
// images, covered buttons), a compact element map, and for a selector: its box, key
// computed styles, React/Vue component and the CSS rules that hit it with source file:line.
// Zero deps: drives the Chrome/Edge already installed, over the DevTools protocol.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const USAGE = 'usage: node ui.js <url> [css-selector] [--mobile] [--width N --height N] [--max N] [--wait ms]';

// ---------- browser ----------
function findBrowser() {
  if (process.env.MAXTOK_BROWSER) return process.env.MAXTOK_BROWSER;
  const c = [];
  const env = process.env;
  if (process.platform === 'win32') {
    for (const base of [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean)) {
      c.push(
        path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(base, 'Chromium', 'Application', 'chrome.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    c.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    );
  } else {
    for (const n of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser']) {
      const r = spawnSync('which', [n], { encoding: 'utf8' });
      if (r.status === 0 && r.stdout.trim()) c.push(r.stdout.trim());
    }
  }
  return c.find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

function launch(exe, width, height) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maxtok-ui-'));
  const proc = spawn(exe, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, `--window-size=${width},${height}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', '--mute-audio', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const ready = new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('browser did not start within 20s')), 20000);
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(t);
        resolve(m[1]);
      }
    });
    proc.on('error', (e) => { clearTimeout(t); reject(e); });
    proc.on('exit', (code) => { clearTimeout(t); reject(new Error(`browser exited early (code ${code})`)); });
  });
  return { proc, dir, ready };
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    const handlers = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data));
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message));
        else p.resolve(m.result);
      } else if (m.method) {
        for (const h of handlers) h(m.method, m.params);
      }
    };
    ws.onerror = () => reject(new Error('DevTools connection failed'));
    ws.onopen = () => resolve({
      send: (method, params = {}) => new Promise((res, rej) => {
        const i = ++id;
        pending.set(i, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id: i, method, params }));
      }),
      on: (fn) => handlers.push(fn),
      close: () => { try { ws.close(); } catch { /* already closed */ } },
    });
  });
}

// ---------- source maps (CSS rule → original file:line) ----------
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function vlq(str) {
  const out = [];
  let val = 0;
  let shift = 0;
  for (const ch of str) {
    let d = B64.indexOf(ch);
    if (d < 0) break;
    const more = d & 32;
    d &= 31;
    val += d * 2 ** shift;
    if (more) shift += 5;
    else {
      out.push(val % 2 ? -Math.floor(val / 2) : Math.floor(val / 2));
      val = 0;
      shift = 0;
    }
  }
  return out;
}

// 0-based generated line/column → { source, line (1-based) } or null. Handles index maps.
function lookup(map, line, col) {
  if (!map) return null;
  if (Array.isArray(map.sections)) {
    let sec = null;
    for (const s of map.sections) {
      const o = s.offset || { line: 0, column: 0 };
      if (o.line < line || (o.line === line && o.column <= col)) sec = s;
      else break;
    }
    if (!sec) return null;
    const o = sec.offset || { line: 0, column: 0 };
    return lookup(sec.map, line - o.line, o.line === line ? col - o.column : col);
  }
  if (typeof map.mappings !== 'string') return null;
  const lines = map.mappings.split(';');
  let src = 0;
  let oLine = 0;
  let best = null;
  for (let i = 0; i < lines.length && i <= line; i++) {
    let gCol = 0;
    for (const seg of lines[i].split(',')) {
      if (!seg) continue;
      const v = vlq(seg);
      gCol += v[0];
      if (v.length < 4) continue;
      src += v[1];
      oLine += v[2];
      if (i === line && (gCol <= col || !best)) best = { src, oLine };
    }
  }
  if (!best || !map.sources || map.sources[best.src] == null) return null;
  return { source: (map.sourceRoot || '') + map.sources[best.src], line: best.oLine + 1 };
}

function cleanSource(src, cwd = process.cwd()) {
  let s = String(src);
  try { s = decodeURIComponent(s); } catch { /* keep raw */ }
  s = s
    .replace(/\\/g, '/')
    .replace(/^(webpack|turbopack):\/\/\/?(_N_E\/)?/, '')
    .replace(/^\[project\]\//, '')
    .replace(/^file:\/\/\/?/, '')
    .replace(/^\.\//, '')
    .replace(/\?.*$/, '');
  const base = cwd.replace(/\\/g, '/').replace(/\/$/, '');
  if (s.toLowerCase().startsWith(`${base.toLowerCase()}/`)) s = s.slice(base.length + 1);
  return s;
}

function shortUrl(u) {
  try {
    const x = new URL(u);
    u = x.protocol.startsWith('http') ? x.pathname + x.search : u;
  } catch { /* not a URL */ }
  return u.length > 80 ? `…${u.slice(-79)}` : u;
}

// ---------- in-page inspection (runs inside the browser) ----------
function inspect(o) {
  // On a phone a too-wide element makes the browser zoom out (innerWidth grows past the
  // screen). Measure against the real screen width so that overflow is still caught.
  const vw = Math.min(innerWidth, o.screen || innerWidth);
  const vh = innerHeight;
  const de = document.documentElement;
  const out = { title: document.title, vw, vh, docW: de.scrollWidth, docH: de.scrollHeight, map: [], more: 0, lint: [], target: null, count: 0 };
  const one = (s, n) => {
    s = String(s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? `${s.slice(0, n - 1)}…` : s;
  };
  const label = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += `#${el.id}`;
    const cls = (el.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean);
    return s + cls.slice(0, 3).map((c) => `.${c}`).join('') + (cls.length > 3 ? '…' : '');
  };
  const SKIP = /(Boundary|Router|Handler|Provider|Context|Template|Segment|Root|Scripts|Wrapper)$|^(Hot|Server|AppRouter|Head$|Html$|Body$)/;
  const comp = (el) => {
    const names = [];
    const k = Object.keys(el).find((x) => x.startsWith('__reactFiber$'));
    for (let f = k ? el[k] : null; f && names.length < 2; f = f.return) {
      const t = f.type;
      if (!t || typeof t === 'string') continue;
      const n = t.displayName || t.name || (t.render && (t.render.displayName || t.render.name)) || (t.type && (t.type.displayName || t.type.name));
      if (n && n.length > 2 && !SKIP.test(n) && names[names.length - 1] !== n) names.push(n);
    }
    for (let v = el.__vueParentComponent; v && names.length < 2; v = v.parent) {
      const n = v.type && (v.type.__name || v.type.name);
      if (n && names[names.length - 1] !== n) names.push(n);
    }
    return names.join(' › ');
  };
  const box = (r) => `@${Math.round(r.left + scrollX)},${Math.round(r.top + scrollY)} ${Math.round(r.width)}x${Math.round(r.height)}`;
  const ownText = (el) => {
    let t = '';
    for (const n of el.childNodes) if (n.nodeType === 3) t += n.nodeValue;
    return one(t, 50);
  };
  const SKIPTAG = /^(script|style|noscript|template|link|meta|head)$/;
  const withComp = (el) => {
    const c = comp(el);
    return label(el) + (c ? ` (${c})` : '');
  };

  // Layout lint.
  const lint = out.lint;
  if (out.docW > vw + 1) lint.push(`page scrolls sideways: content ${out.docW}px wide, viewport ${vw}px`);
  const clippedBy = (el) => {
    for (let p = el.parentElement; p && p !== document.body && p !== de; p = p.parentElement) {
      if (getComputedStyle(p).overflowX !== 'visible') return true;
    }
    return false;
  };
  let over = 0;
  let cut = 0;
  let cover = 0;
  let broken = 0;
  for (const el of document.body ? document.body.querySelectorAll('*') : []) {
    const tag = el.tagName.toLowerCase();
    if (SKIPTAG.test(tag)) continue;
    if (tag === 'img' && broken < 5 && el.complete && el.naturalWidth === 0 && el.getAttribute('src')) {
      broken++;
      lint.push(`broken image: ${one(el.getAttribute('src'), 80)}`);
    }
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
    // Straddles the left/right screen edge (fully off-screen = intentional off-canvas, ignored).
    const sticks = (r.right > vw + 1 && r.left < vw) || (r.left < -1 && r.right > 0);
    if (over < 5 && sticks && !clippedBy(el)) {
      const pr = el.parentElement && el.parentElement.getBoundingClientRect();
      const parentSticks = pr && ((pr.right > vw + 1 && pr.left < vw) || (pr.left < -1 && pr.right > 0));
      if (!parentSticks) {
        over++;
        const by = r.right > vw + 1 ? `right by ${Math.round(r.right - vw)}px` : `left by ${Math.round(-r.left)}px`;
        lint.push(`sticks out ${by}: ${withComp(el)}`);
      }
    }
    // Text cut off by its own box.
    if (cut < 5 && (/^(hidden|clip)$/.test(cs.overflowX) || /^(hidden|clip)$/.test(cs.overflowY))) {
      const t = ownText(el);
      const hx = el.scrollWidth - el.clientWidth;
      const hy = el.scrollHeight - el.clientHeight;
      if (t && (hx > 1 || hy > 1)) {
        cut++;
        const why = cs.textOverflow === 'ellipsis' ? ' (ellipsis)' : cs.webkitLineClamp && cs.webkitLineClamp !== 'none' ? ' (line-clamp)' : '';
        lint.push(`text cut off${why} ${hx > 1 ? `${hx}px wide` : `${hy}px tall`}: ${withComp(el)} "${t}"`);
      }
    }
    // A clickable thing that something else sits on top of.
    if (cover < 5 && cs.pointerEvents !== 'none' && (/^(a|button|input|select|textarea)$/.test(tag) || el.getAttribute('role') === 'button')) {
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx >= 0 && cy >= 0 && cx < vw && cy < vh) {
        const hit = document.elementFromPoint(cx, cy);
        if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
          cover++;
          lint.push(`covered by ${label(hit)}: ${withComp(el)} "${ownText(el) || el.getAttribute('aria-label') || ''}"`);
        }
      }
    }
  }

  // Element map.
  const LAND = /^(header|nav|main|footer|section|article|aside|form|dialog|ul|ol|table|iframe)$/;
  const LEAF = /^(a|button|input|select|textarea|img|video|svg|canvas|label|h[1-6]|p|li|td|th)$/;
  const walk = (el, d) => {
    for (const c of el.children) {
      const tag = c.tagName.toLowerCase();
      if (SKIPTAG.test(tag)) continue;
      const cs = getComputedStyle(c);
      if (cs.display === 'none') continue;
      const r = c.getBoundingClientRect();
      const vis = cs.visibility !== 'hidden' && cs.opacity !== '0' && (r.width > 0 || r.height > 0);
      let text;
      if (tag === 'img') text = one(c.getAttribute('alt') || (c.getAttribute('src') || '').split('/').pop(), 50);
      else if (/^(input|select|textarea)$/.test(tag)) text = one(`${c.type || tag}${c.placeholder ? ` ${c.placeholder}` : ''}${c.value ? ` =${c.value}` : ''}`, 50);
      else text = ownText(c);
      const inc = vis && (LAND.test(tag) || LEAF.test(tag) || text || c.getAttribute('role'));
      if (inc) {
        if (out.map.length < o.max) out.map.push(`${'  '.repeat(Math.min(d, 8))}${label(c)}${text ? ` "${text}"` : ''} ${box(r)}`);
        else out.more++;
      }
      if (tag !== 'svg' && tag !== 'select') walk(c, d + (inc ? 1 : 0));
    }
  };

  if (o.selector) {
    let list;
    try {
      list = document.querySelectorAll(o.selector);
    } catch (e) {
      out.badSelector = String(e.message || e);
      return out;
    }
    out.count = list.length;
    const el = list[0];
    if (!el) return out;
    const cs = getComputedStyle(el);
    const keys = ['display', 'position', 'box-sizing', 'width', 'height', 'min-width', 'max-width', 'margin', 'padding', 'border-width',
      'font-size', 'line-height', 'font-weight', 'color', 'background-color', 'overflow-x', 'overflow-y', 'white-space', 'text-overflow',
      'z-index', 'transform', 'opacity', 'visibility', 'pointer-events'];
    if (/flex/.test(cs.display)) keys.push('flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'gap');
    if (/grid/.test(cs.display)) keys.push('grid-template-columns', 'grid-template-rows', 'gap');
    const p = el.parentElement;
    const pcs = p && getComputedStyle(p);
    if (pcs && /flex|grid/.test(pcs.display)) keys.push('flex', 'align-self', 'min-width');
    // Drop default-looking values: they cost tokens and rarely explain a bug.
    const DEF = new Set(['none', 'normal', 'auto', '0px', 'visible', 'static', 'rgba(0, 0, 0, 0)', 'content-box', '1']);
    const styles = [...new Set(keys)]
      .map((k) => [k, cs.getPropertyValue(k)])
      .filter(([k, v]) => v && !DEF.has(v) && !(k === 'text-overflow' && v === 'clip'))
      .map(([k, v]) => `${k}:${v}`)
      .join('; ');
    let parent = '';
    if (p) {
      parent = `${label(p)} display:${pcs.display}`;
      if (/flex/.test(pcs.display)) parent += ` ${pcs.flexDirection}${pcs.flexWrap !== 'nowrap' ? ` ${pcs.flexWrap}` : ''}`;
      if (/grid/.test(pcs.display)) parent += ` cols:${pcs.gridTemplateColumns}`;
      parent += ` ${box(p.getBoundingClientRect())}`;
    }
    out.target = { label: label(el), comp: comp(el), box: box(el.getBoundingClientRect()), text: ownText(el), styles, parent };
    walk(el, 0);
  } else if (document.body) {
    walk(document.body, 0);
  }
  return out;
}

// ---------- CSS rules for the selector ----------
function decls(style) {
  const byName = new Map();
  for (const p of (style && style.cssProperties) || []) {
    if (!p.range || p.disabled || p.parsedOk === false) continue;
    byName.set(p.name, { name: p.name, value: p.value, important: !!p.important });
  }
  return [...byName.values()];
}

// Mark which declarations win the cascade (later wins, !important beats normal).
function markWinners(entries) {
  const win = new Map();
  entries.forEach((e, i) => e.props.forEach((p) => {
    const w = win.get(p.name);
    if (!w || p.important || !w.important) win.set(p.name, { i, important: p.important });
  }));
  for (const [i, e] of entries.entries()) for (const p of e.props) p.wins = win.get(p.name).i === i;
  return entries;
}

function formatRule(e) {
  const props = e.props.map((p) => `${p.wins ? '' : '-'}${p.name}: ${p.value}${p.important ? ' !important' : ''}`).join('; ');
  return `${e.where}${e.media ? ` @media ${e.media}` : ''}${e.sel ? ` ${e.sel}` : ''} { ${props} }`;
}

async function cssRules(s, selector, sheets) {
  const doc = await s.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await s.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
  if (!nodeId) return [];
  const m = await s.send('CSS.getMatchedStylesForNode', { nodeId });
  const maps = new Map();
  const mapFor = (id, h) => {
    if (!maps.has(id)) {
      maps.set(id, (async () => {
        try {
          const u = new URL(h.sourceMapURL, h.sourceURL || undefined);
          const r = await fetch(u, { signal: AbortSignal.timeout(5000) });
          return r.ok ? await r.json() : null;
        } catch {
          return null;
        }
      })());
    }
    return maps.get(id);
  };
  const locate = async (rule) => {
    const h = sheets.get(rule.styleSheetId);
    const sel0 = rule.selectorList && rule.selectorList.selectors && rule.selectorList.selectors[0];
    const range = (sel0 && sel0.range) || (rule.style && rule.style.range);
    if (!h || !range) return '?';
    if (h.sourceMapURL) {
      const hit = lookup(await mapFor(rule.styleSheetId, h), range.startLine, range.startColumn);
      if (hit) return `${cleanSource(hit.source)}:${hit.line}`;
    }
    if (h.isInline) return `<style>:${(h.startLine || 0) + range.startLine + 1}`;
    return `${shortUrl(h.sourceURL || '?')}:${range.startLine + 1}`;
  };
  const entries = [];
  for (const { rule } of m.matchedCSSRules || []) {
    if (rule.origin !== 'regular') continue;
    const props = decls(rule.style);
    if (!props.length) continue;
    const media = (rule.media || []).map((x) => x.text).filter(Boolean)[0];
    entries.push({ where: await locate(rule), sel: rule.selectorList.text, media, props });
  }
  const inline = decls(m.inlineStyle);
  if (inline.length) entries.push({ where: 'style=""', sel: '', props: inline });
  return markWinners(entries).slice(-20).map(formatRule);
}

// ---------- main ----------
function parseArgs(argv) {
  const o = { url: null, selector: null, width: 1280, height: 800, mobile: false, max: null, wait: 30000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mobile') Object.assign(o, { mobile: true, width: 375, height: 812 });
    else if (a === '--width') o.width = Number(argv[++i]) || o.width;
    else if (a === '--height') o.height = Number(argv[++i]) || o.height;
    else if (a === '--max') o.max = Number(argv[++i]) || null;
    else if (a === '--wait') o.wait = Number(argv[++i]) || o.wait;
    else if (!o.url) o.url = /^[a-z]+:/i.test(a) ? a : `http://${a.replace(/^\/\//, '')}`;
    else if (!o.selector) o.selector = a;
  }
  if (o.max == null) o.max = o.selector ? 40 : 80;
  return o;
}

async function run(o) {
  const exe = findBrowser();
  if (!exe) throw new Error('no Chrome/Edge/Chromium found. Install one or set MAXTOK_BROWSER to its path.');
  const b = launch(exe, o.width, o.height);
  let browser;
  let page;
  try {
    const wsUrl = await b.ready;
    browser = await connect(wsUrl);
    const { targetInfos } = await browser.send('Target.getTargets');
    const t = targetInfos.find((x) => x.type === 'page');
    if (!t) throw new Error('browser has no page');
    page = await connect(`${wsUrl.replace(/\/devtools\/browser\/.*/, '')}/devtools/page/${t.targetId}`);

    const issues = new Set();
    const reqs = new Map();
    const sheets = new Map();
    let loaded;
    const onLoad = new Promise((r) => (loaded = r));
    const one = (s) => String(s || '').split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 200);
    page.on((m, p) => {
      if (m === 'Page.loadEventFired') loaded();
      else if (m === 'CSS.styleSheetAdded') sheets.set(p.header.styleSheetId, p.header);
      else if (m === 'Runtime.exceptionThrown') {
        const d = p.exceptionDetails || {};
        issues.add(`uncaught: ${one((d.exception && d.exception.description) || d.text)}`);
      } else if (m === 'Runtime.consoleAPICalled' && p.type === 'error') {
        issues.add(`console.error: ${one(p.args.map((a) => a.value ?? a.description ?? '').join(' '))}`);
      } else if (m === 'Network.requestWillBeSent') reqs.set(p.requestId, p.request.url);
      else if (m === 'Network.responseReceived' && p.response.status >= 400 && !/favicon\.ico/.test(p.response.url)) {
        issues.add(`HTTP ${p.response.status} ${shortUrl(p.response.url)}`);
      } else if (m === 'Network.loadingFailed' && !p.canceled && p.errorText !== 'net::ERR_ABORTED') {
        issues.add(`request failed ${p.errorText}: ${shortUrl(reqs.get(p.requestId) || '?')}`);
      }
    });
    await Promise.all(['Page.enable', 'Runtime.enable', 'Network.enable', 'DOM.enable'].map((x) => page.send(x)));
    await page.send('CSS.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width: o.width, height: o.height, deviceScaleFactor: 1, mobile: o.mobile });
    const nav = await page.send('Page.navigate', { url: o.url });
    if (nav.errorText) throw new Error(`cannot open ${o.url}: ${nav.errorText} (is the dev server running?)`);
    const timedOut = await Promise.race([onLoad.then(() => false), new Promise((r) => setTimeout(() => r(true), o.wait))]);
    await new Promise((r) => setTimeout(r, 800)); // let hydration / late renders settle

    const ev = await page.send('Runtime.evaluate', {
      expression: `(${inspect})(${JSON.stringify({ selector: o.selector, max: o.max, screen: o.width })})`,
      returnByValue: true,
    });
    if (ev.exceptionDetails) throw new Error(`page inspect failed: ${one(ev.exceptionDetails.text)}`);
    const r = ev.result.value;
    const css = o.selector && r.target ? await cssRules(page, o.selector, sheets).catch((e) => [`(css rules unavailable: ${e.message})`]) : [];

    const lines = [];
    lines.push(`page ${o.url}${r.title ? ` "${r.title}"` : ''}; viewport ${r.vw}x${r.vh}${o.mobile ? ' mobile' : ''}; page ${r.docW}x${r.docH}${timedOut ? `; load event not seen within ${o.wait}ms` : ''}`);
    const iss = [...issues].slice(0, 15);
    lines.push(iss.length ? `errors (${issues.size}):` : 'errors: none');
    for (const x of iss) lines.push(`  ${x}`);
    lines.push(r.lint.length ? `layout (${r.lint.length}):` : 'layout: no problems found');
    for (const x of r.lint) lines.push(`  ${x}`);
    if (o.selector) {
      if (r.badSelector) lines.push(`target ${o.selector}: invalid selector (${r.badSelector})`);
      else if (!r.target) lines.push(`target ${o.selector}: no match`);
      else {
        const t = r.target;
        lines.push(`target ${o.selector}${r.count > 1 ? ` (${r.count} matches, first shown)` : ''}: ${t.label}${t.comp ? ` in ${t.comp}` : ''} ${t.box}${t.text ? ` "${t.text}"` : ''}`);
        if (t.styles) lines.push(`  computed: ${t.styles}`);
        if (t.parent) lines.push(`  parent: ${t.parent}`);
        if (css.length) {
          lines.push('css (later wins; "-" = overridden):');
          for (const x of css) lines.push(`  ${x}`);
        } else lines.push('css: no author rules match');
      }
    }
    if (r.map.length) {
      lines.push(`map${o.selector ? ' (inside target)' : ''} (x,y w x h px):`);
      for (const x of r.map) lines.push(`  ${x}`);
      if (r.more) lines.push(`  … ${r.more} more (raise --max or pass a selector)`);
    }
    return lines.join('\n');
  } finally {
    if (page) page.close();
    if (browser) {
      await Promise.race([browser.send('Browser.close').catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
      browser.close();
    }
    if (b.proc.exitCode === null) {
      await new Promise((r) => {
        const t = setTimeout(() => { try { b.proc.kill(); } catch { /* gone */ } r(); }, 3000);
        b.proc.once('exit', () => { clearTimeout(t); r(); });
      });
    }
    try { fs.rmSync(b.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temp dir, OS cleans it */ }
  }
}

if (require.main === module) {
  const o = parseArgs(process.argv.slice(2));
  if (!o.url) {
    console.log(USAGE);
    process.exit(2);
  }
  const guard = setTimeout(() => { console.log('maxtok ui: timed out after 90s'); process.exit(1); }, 90000);
  run(o)
    .then((txt) => { clearTimeout(guard); console.log(txt); process.exit(0); })
    .catch((e) => { clearTimeout(guard); console.log(`maxtok ui: ${e.message}`); process.exit(1); });
}

module.exports = { vlq, lookup, cleanSource, parseArgs, markWinners, formatRule, findBrowser, run };
