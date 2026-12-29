// regular expressions as C backtracking matchers, for latin1 and utf16
// a choice is only kept when another way could still match after it
import { bail } from '../syntax/scope.js';
import { TYPES } from '../types.js';

const norm = r => {
  r = r.filter(x => x[0] <= x[1]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [ a, b ] of r) {
    const l = out.at(-1);
    if (l && a <= l[1] + 1) l[1] = Math.max(l[1], b); else out.push([ a, b ]);
  }
  return out;
};
const invert = (r, max = 0xffff) => {
  const out = [];
  let at = 0;
  for (const [ a, b ] of norm(r)) { if (a > at) out.push([ at, a - 1 ]); at = b + 1; }
  if (at <= max) out.push([ at, max ]);
  return out;
};
const overlaps = (x, y) => x.some(([ a, b ]) => y.some(([ c, d ]) => a <= d && c <= b));
const ALL = [ [ 0, 0xffff ] ];
const DIGIT = [ [ 48, 57 ] ], WORD = [ [ 48, 57 ], [ 65, 90 ], [ 95, 95 ], [ 97, 122 ] ];
const SPACE = norm([ [ 9, 13 ], [ 32, 32 ], [ 160, 160 ], [ 0x1680, 0x1680 ], [ 0x2000, 0x200a ], [ 0x2028, 0x2029 ], [ 0x202f, 0x202f ], [ 0x205f, 0x205f ], [ 0x3000, 0x3000 ], [ 0xfeff, 0xfeff ] ]);
let cases = null;
const folded = new Map();
const foldCase = r => {
  const key = r.join(';');
  if (folded.has(key)) return folded.get(key);
  if (!cases) {
    const upper = new Map();
    for (let c = 0; c <= 0xffff; c++) {
      const s = String.fromCharCode(c).toUpperCase(), u = s.length === 1 && (c < 128 || s.charCodeAt(0) >= 128) ? s.charCodeAt(0) : c;
      if (upper.has(u)) upper.get(u).push(c); else upper.set(u, [ c ]);
    }
    cases = [ ...upper.values() ].filter(x => x.length > 1);
  }
  const all = norm(r.concat(cases.filter(x => x.some(c => r.some(([ a, b ]) => a <= c && c <= b))).flat().map(c => [ c, c ])));
  folded.set(key, all);
  return all;
};

// asked of the engine the compiler runs on
const properties = new Map();
const property = name => {
  let r = properties.get(name);
  if (r) return r;
  let is;
  try { is = new RegExp(`^\\p{${name}}$`, 'u'); } catch { bail('unicode property ' + name); }
  r = [];
  for (let c = 0; c <= 0x10ffff; c++) if (is.test(String.fromCodePoint(c))) { const l = r.at(-1); if (l && l[1] === c - 1) l[1] = c; else r.push([ c, c ]); }
  properties.set(name, r);
  return r;
};
// null when it varies
const catches = n => n.t === 'rep' && n.max !== 1 && n.max !== 0 && n.g1 > n.g0 || (n.list ?? [ n.b ]).some(x => x && typeof x === 'object' && !Array.isArray(x) && x.t && catches(x));
const width = n => {
  switch (n.t) {
    case 'set': return n.full ? null : 1;
    case 'seq': return n.list.reduce((w, x) => { const y = w === null ? null : width(x); return y === null ? null : w + y; }, 0);
    case 'alt': { const l = n.list.map(width); return l.every(x => x === l[0]) ? l[0] : null; }
    case 'group': return width(n.b);
    case 'rep': { const w = n.min === n.max ? width(n.b) : null; return w === null ? null : w * n.min; }
    case 'back': return null;
  }
  return 0;
};

export const parse = (src, flags) => {
  let at = 0, groups = 0;
  if (/[vd]/.test(flags)) bail('regexp flags ' + flags);
  const ci = flags.includes('i'), unicode = flags.includes('u'), top = unicode ? 0x10ffff : 0xffff, names = new Map();
  if (ci && unicode) bail('regexp flags ' + flags);
  const not = r => invert(r, top);
  // what a character can start with in utf16 when some take two
  const make = r => {
    r = norm(r);
    const pairs = unicode && r.some(x => x[1] > 0xffff);
    return pairs ? { t: 'set', r: norm([ ...r.filter(x => x[0] <= 0xffff).map(([ a, b ]) => [ a, Math.min(b, 0xffff) ]), [ 0xd800, 0xdbff ] ]), full: r } : { t: 'set', r };
  };
  const total = (() => { let n = 0, cls = false; for (let i = 0; i < src.length; i++) { const c = src[i]; if (c === '\\') i++; else if (c === '[') cls = true; else if (c === ']') cls = false; else if (c === '(' && !cls && (src[i + 1] !== '?' || src[i + 2] === '<' && src[i + 3] !== '=' && src[i + 3] !== '!')) n++; } return n; })();
  const set = r => make(ci ? foldCase(norm(r)) : r);
  const alt = () => {
    const list = [ seq() ];
    while (src[at] === '|') { at++; list.push(seq()); }
    return list.length === 1 ? list[0] : { t: 'alt', list };
  };
  const escape = inClass => {
    const c = src[at++];
    switch (c) {
      case 'd': return DIGIT;
      case 'D': return not(DIGIT);
      case 'w': return WORD;
      case 'W': return not(WORD);
      case 's': return SPACE;
      case 'S': return not(SPACE);
      case 'n': return 10; case 'r': return 13; case 't': return 9; case 'v': return 11; case 'f': return 12;
      case '0': if (!/\d/.test(src[at] ?? '')) return 0; bail('octal escape'); break;
      case 'x': { const m = /^[\da-fA-F]{2}/.exec(src.slice(at)); if (!m) return 120; at += 2; return parseInt(m[0], 16); }
      case 'p': case 'P': if (unicode) {
        const m = /^\{([\w=]+)\}/.exec(src.slice(at));
        if (!m) bail('unicode property');
        at += m[0].length;
        return c === 'p' ? property(m[1]) : not(property(m[1]));
      } break;
      case 'u': { const x = unicode && /^\{([\da-fA-F]+)\}/.exec(src.slice(at)); if (x) { at += x[0].length; const v = parseInt(x[1], 16); if (v >= 0xd800 && v <= 0xdfff) bail('surrogate escape'); return v; } const m = /^[\da-fA-F]{4}/.exec(src.slice(at)); if (!m) return 117; at += 4; const v = parseInt(m[0], 16); if (unicode && v >= 0xd800 && v <= 0xdfff) bail('surrogate escape'); return v; }
      case 'c': bail('control escape'); break;
      case 'b': if (inClass) return 8;
    }
    return c.charCodeAt(0);
  };
  const klass = () => {
    let neg = false;
    const r = [];
    if (src[at] === '^') { neg = true; at++; }
    const one = () => { if (src[at] === '\\') { at++; return escape(true); } const v = unicode ? src.codePointAt(at) : src.charCodeAt(at); at += v > 0xffff ? 2 : 1; return v; };
    while (src[at] !== ']') {
      if (at >= src.length) bail('regexp class');
      const a = one();
      if (src[at] === '-' && src[at + 1] !== ']') {
        at++;
        const b = one();
        if (typeof a === 'number' && typeof b === 'number') { r.push([ a, b ]); continue; }
        r.push([ 45, 45 ]);
        for (const x of [ a, b ]) if (typeof x === 'number') r.push([ x, x ]); else r.push(...x);
        continue;
      }
      if (typeof a === 'number') r.push([ a, a ]); else r.push(...a);
    }
    at++;
    let s = norm(r);
    if (ci) s = foldCase(s);
    return make(neg ? not(s) : s);
  };
  const seq = () => {
    const list = [];
    while (at < src.length && src[at] !== '|' && src[at] !== ')') {
      const c = unicode ? String.fromCodePoint(src.codePointAt(at)) : src[at], g0 = groups;
      at += c.length;
      let n;
      if (c === '^') n = { t: 'bol' };
        else if (c === '$') n = { t: 'eol' };
        else if (c === '.') n = make(flags.includes('s') ? [ [ 0, top ] ] : not([ [ 10, 10 ], [ 13, 13 ], [ 0x2028, 0x2029 ] ]));
        else if (c === '[') n = klass();
        else if (c === '(') {
          if (src[at] === '?') {
            const kind = /^(?:[:=!]|<[=!]|<([\w$]+)>)/.exec(src.slice(at + 1));
            if (!kind) bail('regexp group (?' + src[at + 1]);
            at += 1 + kind[0].length;
            if (kind[1]) {
              const i = ++groups;
              if (names.has(kind[1])) bail('two groups of a name');
              names.set(kind[1], i);
              n = made[i] = { t: 'group', i, b: alt() };
            } else {
              n = alt();
              if (kind[0][0] === '<') {
                // repeats would start at another place than from the end
                if (catches(n)) bail('repeated groups looking behind');
                n = { t: 'alt', list: (n.t === 'alt' ? n.list : [ n ]).map(x => { const w = width(x); if (w === null) bail('lookbehind'); return { t: 'seq', list: [ { t: 'move', w }, x ] }; }) };
              }
              if (kind[0] !== ':') n = { t: 'look', b: n, neg: kind[0].endsWith('!'), groups: groups > g0 };
            }
          } else {
            const i = ++groups;
            n = made[i] = { t: 'group', i, b: alt() };
          }
          if (src[at++] !== ')') bail('regexp group');
        } else if (c === '\\') {
          if (src[at] === 'b') { at++; n = { t: 'word' }; }
            else if (src[at] === 'B') { at++; n = { t: 'nword' }; }
            else if (src[at] === 'k' && /\(\?<[\w$]/.test(src)) {
              const m = /^k<([\w$]+)>/.exec(src.slice(at));
              if (!m) bail('named reference');
              at += m[0].length;
              n = { t: 'back', name: m[1] };
              refs.push(n);
            } else if (/[1-9]/.test(src[at])) {
              const m = /^\d+/.exec(src.slice(at))[0];
              if (+m > total) bail('octal escape');
              at += m.length;
              n = { t: 'back', i: +m };
              refs.push(n);
            } else { const x = escape(false); n = set(typeof x === 'number' ? [ [ x, x ] ] : x); }
        } else n = set([ [ c.codePointAt(0), c.codePointAt(0) ] ]);
      const q = /^(?:([*+?])|\{(\d+)(,?)(\d*)\})(\??)/.exec(src.slice(at));
      if (q) {
        at += q[0].length;
        const min = q[1] ? q[1] === '+' ? 1 : 0 : +q[2];
        const max = q[1] ? q[1] === '?' ? 1 : Infinity : q[3] ? q[4] ? +q[4] : Infinity : min;
        n = { t: 'rep', b: n, min, max, greedy: !q[5], g0, g1: groups };
      }
      list.push(n);
    }
    return { t: 'seq', list };
  };
  const refs = [], made = [], ast = alt();
  if (at < src.length) bail('regexp');
  for (const x of refs) if (!(x.i ??= names.get(x.name))) bail('named reference');
  const wide = n => n.t === 'set' ? n.r.at(-1)?.[1] > 255 : (n.list ?? [ n.b ]).some(x => x?.t && wide(x));
  if (ci && refs.some(x => wide(made[x.i]))) bail('reference to letters past latin1');
  return { ast, groups, multiline: flags.includes('m'), ci, unicode, names };
};

// eps: it can match nothing
const first = n => {
  switch (n.t) {
    case 'set': return { r: n.r, eps: false };
    case 'seq': {
      let r = [];
      for (const x of n.list) { if (x.t === 'move') return { r: ALL, eps: true }; const f = first(x); r = r.concat(f.r); if (!f.eps) return { r: norm(r), eps: false }; }
      return { r: norm(r), eps: true };
    }
    case 'alt': { const l = n.list.map(first); return { r: norm(l.flatMap(x => x.r)), eps: l.some(x => x.eps) }; }
    case 'group': return first(n.b);
    case 'rep': { const f = first(n.b); return { r: f.r, eps: f.eps || n.min === 0 }; }
    case 'back': return { r: ALL, eps: true };
  }
  return { r: [], eps: true };
};
// which characters can be at the first positions of a match
const AHEAD = 8;
const ahead = ast => {
  const sets = Array.from({ length: AHEAD }, () => []);
  let end = AHEAD;
  // from and the result: positions as bits
  const walk = (n, from) => {
    switch (n.t) {
      case 'set': for (let k = 0; k < AHEAD; k++) if (from >> k & 1) sets[k].push(...n.r); return from << 1 & (1 << AHEAD + 1) - 1 | (from >> AHEAD & 1) << AHEAD;
      case 'seq': return n.list.reduce((f, x) => walk(x, f), from);
      case 'alt': return n.list.reduce((r, x) => r | walk(x, from), 0);
      case 'group': return walk(n.b, from);
      case 'rep': {
        let at = from, out = 0;
        for (let k = 0; k < Math.min(n.min, AHEAD); k++) at = walk(n.b, at);
        out = at;
        for (let k = n.min; k < Math.min(n.max, n.min + AHEAD); k++) { at = walk(n.b, at); out |= at; }
        return out;
      }
      case 'back': { let r = from; for (let k = 0; k < AHEAD; k++) if (from >> k & 1) { sets[k].push(...ALL); r |= (1 << AHEAD + 1) - (1 << k); } return r; }
    }
    return from;
  };
  const ends = walk(ast, 1);
  for (let k = 0; k < AHEAD; k++) if (ends >> k & 1) { end = k; break; }
  return sets.slice(0, end).map(norm);
};
// a guess at how much of ordinary text is in a set
const SHARES = [ 0 ]; // of the characters before each
for (let c = 0; c < 256; c++) SHARES.push(SHARES[c] + (c === 32 ? 1200 : c >= 97 && c <= 122 ? 300 : c >= 48 && c <= 57 ? 100 : c >= 65 && c <= 90 ? 60 : c > 32 && c < 127 ? 50 : 5));
const share = r => Math.min(1, r.reduce((p, [ a, b ]) => a > 255 ? p : p + SHARES[Math.min(b, 255) + 1] - SHARES[a], 0) / 10000);
const anchored = n => n.t === 'bol' || (n.t === 'seq' && n.list.length > 0 && anchored(n.list[0])) || (n.t === 'alt' && n.list.every(anchored)) || (n.t === 'group' && anchored(n.b));

export class RegexCompiler {
  constructor() {
    this.sets = new Map();
    this.ranges = new Map();
    this.done = new Map();
    this.text = [];
  }

  groups(source, flags) { return parse(source, flags).groups + 1; }
  named(source, flags) { return parse(source, flags).names.size > 0; }

  test(r, wide, c, max = wide ? 0xffff : 0xff) {
    r = r.filter(x => x[0] <= max).map(([ a, b ]) => [ a, Math.min(b, max) ]);
    if (!r.length) return '0';
    if (r.length === 1 && r[0][0] === 0 && r[0][1] === max) return '1';
    const range = ([ a, b ]) => a === b ? `${c} == ${a}` : a === 0 ? `${c} <= ${b}` : b === max ? `${c} >= ${a}` : `(u32)${c} - ${a}u <= ${b - a}u`;
    const inv = invert(r, max).filter(x => x[0] <= max).map(([ a, b ]) => [ a, Math.min(b, max) ]);
    if (r.length === 1 || r.length === 2 && r.every(x => x[0] === x[1])) return `(${r.map(range).join(' || ')})`;
    if (inv.length === 1 || inv.length === 2 && inv.every(x => x[0] === x[1])) return `!(${inv.map(range).join(' || ')})`;
    const low = r.filter(x => x[0] < 256).map(([ a, b ]) => [ a, Math.min(b, 255) ]), high = r.filter(x => x[1] > 255).map(([ a, b ]) => [ Math.max(a, 256), b ]);
    const key = JSON.stringify(low);
    let k = this.sets.get(key);
    if (k === undefined) { k = this.sets.size; this.sets.set(key, k); }
    const t = `(rx_set${k >> 3}[(u8)${c}] & ${1 << (k & 7)})`;
    return wide ? `(${c} < 256 ? ${t} != 0 : (${high.length > 12 ? this.search(high, c) : high.map(range).join(' || ') || '0'}))` : t;
  }
  search(list, c) {
    const key = JSON.stringify(list);
    let k = this.ranges.get(key);
    if (k === undefined) { k = this.ranges.size; this.ranges.set(key, k); }
    return `rx_in(rx_ranges${k}, ${list.length}, ${c})`;
  }
  tables() {
    const out = [ ...this.ranges ].map(([ key, k ]) => `static const u32 rx_ranges${k}[][2] = {${JSON.parse(key).map(x => `{${x}}`).join(',')}};`);
    const n = Math.ceil(this.sets.size / 8), t = Array.from({ length: n }, () => new Uint8Array(256));
    for (const [ key, k ] of this.sets) for (const [ a, b ] of JSON.parse(key)) for (let c = a; c <= b; c++) t[k >> 3][c] |= 1 << (k & 7);
    t.forEach((x, i) => out.push(`static const u8 rx_set${i}[256] = {${x.join(',')}};`));
    return out.join('\n');
  }

  // int name(u32 str, u32 from), leaves captures in rx_cap
  compile(source, flags, caps) {
    const key = `${flags.replace(/[gy]/g, '')}${flags.includes('y') ? 'y' : ''}/${caps ? 1 : 0}/${source}`;
    let name = this.done.get(key);
    if (name) return name;
    name = 'rx' + this.done.size;
    this.done.set(key, name);
    const re = parse(source, flags);
    const body = wide => new Matcher(this, re, wide, caps, flags.includes('y')).write(`${name}_${wide ? 2 : 1}`);
    this.text.push(body(false), body(true), `static NOINLINE int ${name}(u64 s, u32 from) { const u32 n = SLEN(s); return !SWIDE(s) ? ${name}_1(SCHARS(s), n, from) : ${name}_2((const u16*)SCHARS(s), n, from); }`);
    return name;
  }
}

class Matcher {
  constructor(rc, re, wide, caps, sticky) {
    this.rc = rc;
    this.re = re;
    this.wide = wide;
    this.sticky = sticky;
    this.out = [];
    this.labels = 0;
    this.resume = [];
    this.vars = 0;
    this.restored = new Set();
    const back = n => n.t === 'back' || (n.b && back(n.b)) || (n.list ?? []).some(back);
    this.caps = caps || back(re.ast);
    this.pushes = false;
  }
  line(s) { this.out.push(s); }
  label() { return 'L' + this.labels++; }
  push(pos, extra, code) {
    this.pushes = true;
    const id = this.resume.push(code) - 1;
    this.line(`RX_PUSH(${id}, ${pos}, ${extra});`);
    return id;
  }
  test(r, c = 's[i]') { return this.rc.test(r, this.wide, c); }

  pairs(n) { return this.wide && !!n.full; }

  // next: what can come after, { r, eps } with eps when the match can end there
  gen(n, next) {
    switch (n.t) {
      case 'set':
        if (this.pairs(n)) this.line(`{ if (i >= n) goto bt; u32 c = s[i], l = 1; if ((c & 0xFC00) == 0xD800 && i + 1 < n && (s[i + 1] & 0xFC00) == 0xDC00) { c = 0x10000 + ((c - 0xD800) << 10) + (s[i + 1] - 0xDC00); l = 2; } if (!${this.rc.test(n.full, true, 'c', 0x10ffff)}) goto bt; i += l; }`);
          else this.line(`if (i >= n || !${this.test(n.r)}) goto bt; i++;`);
        return;
      case 'move': this.line(n.w ? `if (i < ${n.w}) goto bt; i -= ${n.w};` : ''); return;
      case 'bol': this.line(this.re.multiline ? 'if (i && !RX_NL(s[i - 1])) goto bt;' : 'if (i) goto bt;'); return;
      case 'eol': this.line(this.re.multiline ? 'if (i < n && !RX_NL(s[i])) goto bt;' : 'if (i < n) goto bt;'); return;
      case 'word': case 'nword': this.line(`if ((${this.wordAt('i - 1', 'i')} != ${this.wordAt('i', 'i < n')}) ${n.t === 'word' ? '==' : '!='} 0) goto bt;`); return;
      case 'group': {
        if (!this.caps) return this.gen(n.b, next);
        const v = 'g' + this.vars++;
        // the start is only kept once the group has matched
        this.line(`RX_SAVE_VAR(${this.varSlot(v)}); ${v} = i;`);
        this.gen(n.b, next);
        this.line(`RX_SAVE(${n.i * 2}); RX_SAVE(${n.i * 2 + 1}); cap[${n.i * 2}] = ${v}; cap[${n.i * 2 + 1}] = i;`);
        return;
      }
      case 'back':
        this.line(`{ int a = cap[${n.i * 2}], l = a < 0 ? 0 : cap[${n.i * 2 + 1}] - a; if (l > (int)(n - i)) goto bt; for (int k = 0; k < l; k++) if (${this.re.ci ? 'rx_lower(s[a + k]) != rx_lower(s[i + k])' : 's[a + k] != s[i + k]'}) goto bt; i += l; }`);
        return;
      case 'look': return this.look(n);
      case 'seq': return this.seq(n.list, next);
      case 'alt': return this.alt(n, next);
      case 'rep': return this.rep(n, next);
    }
  }
  // only once: other choices are dropped when it matched
  look(n) {
    const at = 'g' + this.vars++, depth = 'g' + this.vars++, after = this.label(), any = { r: [], eps: true, done: true };
    this.pushes = true;
    this.line(`${at} = i; ${depth} = sp - rx_stack;`);
    if (n.neg) this.push('i', 0, `goto ${after};`);
    this.gen(n.b, any);
    const keep = this.caps && n.groups;
    if (n.neg) {
      this.line(keep ? `while (sp > rx_stack + ${depth}) { sp--; if (sp->id == 1000) cap[sp->extra] = (int)sp->pos; }` : `sp = rx_stack + ${depth};`);
      this.line('goto bt;');
      this.line(`${after}:;`);
    } else {
      this.line(keep ? `{ struct rx_entry *e = rx_stack + ${depth}, *q = e; for (; e < sp; e++) if (e->id >= 1000) *q++ = *e; sp = q; }` : `sp = rx_stack + ${depth};`);
      this.line(`i = ${at};`);
    }
  }
  wordAt(at, cond) { return `(${cond} && ${this.rc.test(WORD, this.wide, `s[${at}]`)} ? 1 : 0)`; }

  then(list, from, next) {
    if (from === list.length) return next;
    let r = [];
    for (let k = from; k < list.length; k++) {
      const f = first(list[k]);
      // a position check does not use up a character
      r = r.concat(f.r);
      if (!f.eps) return { r: norm(r), eps: false };
      if (list[k].t === 'eol' && !this.re.multiline) return { r: norm(r), eps: false, end: true };
    }
    return { r: norm(r.concat(next.r)), eps: next.eps, end: next.end };
  }
  seq(list, next) {
    for (let k = 0; k < list.length; k++) {
      let m = k;
      while (m < list.length && list[m].t === 'set' && !list[m].full && list[m].r.length === 1 && list[m].r[0][0] === list[m].r[0][1]) m++;
      if (m - k >= 2) {
        const c = list.slice(k, m).map(x => x.r[0][0]);
        if (!this.wide && c.some(x => x > 255)) { this.line('goto bt;'); return; }
        const tests = [];
        const w = this.wide ? 2 : 1;
        for (let p = 0; p < c.length;) {
          const left = (c.length - p) * w, size = left >= 8 ? 8 : left >= 4 ? 4 : left >= 2 ? 2 : 1;
          let v = 0n;
          for (let q = 0; q < size / w; q++) v |= BigInt(c[p + q]) << BigInt(q * w * 8);
          tests.push(`RX_LOAD${size}(s + i + ${p}) != 0x${v.toString(16)}ull`);
          p += size / w;
        }
        this.line(`if (n - i < ${c.length} || ${tests.join(' || ')}) goto bt; i += ${c.length};`);
        k = m - 1;
        continue;
      }
      this.gen(list[k], this.then(list, k + 1, next));
    }
  }
  clash(r, next) { return next.eps || overlaps(r, next.r); }

  alt(n, next) {
    const end = this.label(), fs = n.list.map(x => { const f = this.then([ x ], 0, next); return f; });
    n.list.forEach((x, k) => {
      const f = fs[k], last = k === n.list.length - 1;
      if (last) { this.gen(x, next); return; }
      const skip = this.label();
      // skipped when the next character rules it out, not kept when it rules the others out
      if (!f.eps && !f.end) this.line(`if (i >= n || !${this.test(f.r)}) goto ${skip};`);
      const others = fs.slice(k + 1).some(g => f.eps || f.end || g.eps || g.end || overlaps(f.r, g.r));
      if (others) this.push('i', 0, `goto ${skip};`);
      this.gen(x, next);
      this.line(`goto ${end};`);
      this.line(`${skip}:;`);
    });
    this.line(`${end}:;`);
  }

  rep(n, next) {
    const { b, min, max } = n;
    if (max === 0) return;
    let inner = b;
    while (inner.t === 'seq' && inner.list.length === 1) inner = inner.list[0];
    if (inner.t === 'set' && !this.pairs(inner)) return this.repSet(inner, n, next);
    if (max === 1 && min === 0) {
      const f = first(b), end = this.label(), v = f.eps ? 'g' + this.vars++ : null;
      if (n.greedy) {
        if (!f.eps) this.line(`if (i >= n || !${this.test(f.r)}) goto ${end};`);
        if (f.eps || this.clash(f.r, next)) this.push('i', 0, `goto ${end};`);
      } else {
        const body = this.label();
        this.push('i', 0, `goto ${body};`);
        this.line(`goto ${end};`);
        this.line(`${body}:;`);
      }
      if (v) this.line(`RX_SAVE_VAR(${this.varSlot(v)}); ${v} = i;`);
      this.clear(n);
      this.gen(b, next);
      if (v) this.line(`if (i == ${v}) goto bt;`);
      this.line(`${end}:;`);
      return;
    }
    if (min > 8 || max !== Infinity && (max > 8 || max > 1 && first(b).eps)) return this.counted(n, next);
    for (let k = 0; k < min; k++) { if (k) this.clear(n); this.gen(b, { r: ALL, eps: true }); }
    if (max !== Infinity) {
      if (max > min) this.rep({ ...n, min: 0, max: 1, b: max - min === 1 ? b : { t: 'seq', list: [ b, { ...n, min: 0, max: max - min - 1 } ] } }, next);
      return;
    }
    const loop = this.label(), end = this.label(), f = first(b), again = { r: norm(f.r.concat(next.r)), eps: next.eps || f.eps, end: next.end };
    let v = null;
    if (f.eps) v = 'g' + this.vars++;
    this.line(`${loop}:;`);
    if (n.greedy) {
      if (!f.eps) this.line(`if (i >= n || !${this.test(f.r)}) goto ${end};`);
      if (f.eps || this.clash(f.r, next)) this.push('i', 0, `goto ${end};`);
      if (v) this.line(`RX_SAVE_VAR(${this.varSlot(v)}); ${v} = i;`);
      this.clear(n);
      this.gen(b, again);
      if (v) this.line(`if (i == ${v}) goto bt;`);
      this.line(`goto ${loop};`);
    } else {
      const body = this.label();
      this.push('i', 0, `goto ${body};`);
      this.line(`goto ${end};`);
      this.line(`${body}:;`);
      if (v) this.line(`RX_SAVE_VAR(${this.varSlot(v)}); ${v} = i;`);
      this.clear(n);
      this.gen(b, again);
      if (v) this.line(`if (i == ${v}) goto bt;`);
      this.line(`goto ${loop};`);
    }
    this.line(`${end}:;`);
  }
  counted(n, next) {
    const { b, min, max } = n, loop = this.label(), end = this.label(), f = first(b), again = { r: norm(f.r.concat(next.r)), eps: next.eps || f.eps, end: next.end };
    const c = 'g' + this.vars++, v = f.eps ? 'g' + this.vars++ : null, most = max === Infinity ? '' : `if (${c} >= ${max}) goto ${end};`;
    this.line(`RX_SAVE_VAR(${this.varSlot(c)}); ${c} = 0;`);
    this.line(`${loop}:;`);
    this.line(`if (${c} >= ${min}) {`);
    this.line(most);
    if (n.greedy) {
      if (!f.eps) this.line(`if (i >= n || !${this.test(f.r)}) goto ${end};`);
      this.push('i', 0, `goto ${end};`);
      this.line('}');
    } else {
      const body = this.label();
      this.push('i', 0, `goto ${body};`);
      this.line(`goto ${end}; }`);
      this.line(`${body}:;`);
    }
    this.line(`RX_SAVE_VAR(${this.varSlot(c)}); ${c}++;`);
    if (v) this.line(`RX_SAVE_VAR(${this.varSlot(v)}); ${v} = i;`);
    this.clear(n);
    this.gen(b, again);
    if (v) this.line(`if (${c} > ${min} && i == ${v}) goto bt;`);
    this.line(`goto ${loop};`);
    this.line(`${end}:;`);
  }
  // groups inside a repetition start each round unset
  clear(n) { if (this.caps) for (let g = n.g0 + 1; g <= n.g1; g++) this.line(`if (cap[${g * 2}] >= 0) { RX_SAVE(${g * 2}); RX_SAVE(${g * 2 + 1}); cap[${g * 2}] = cap[${g * 2 + 1}] = -1; }`); }

  repSet(set, n, next) {
    const { min, max } = n, v = 'at', t = this.test(set.r), after = this.label();
    this.line('{ const u32 at = i;');
    if (n.greedy) {
      const limit = max === Infinity ? 'n' : `(n - i > ${max} ? i + ${max} : n)`;
      if (max === 1) this.line(`if (i < n && ${t}) i++;`);
        else this.line(`{ u32 e = ${limit}; ${t === '1' ? 'i = e;' : `while (i < e && ${t}) i++;`} }`);
      if (min) this.line(`if (i - ${v} < ${min}) goto bt;`);
      // giving characters back only helps when what follows can match one
      if (next.done || !next.eps && !overlaps(set.r, next.r)) return this.line('}');
      const back = !next.eps && !next.end ? this.test(next.r) : null;
      const id = this.resume.length;
      this.resume.push(null);
      this.pushes = true;
      this.resume[id] = back ? `while (i > x && !${back.replaceAll('s[i]', 's[i - 1]')}) i--; if (i <= x) goto bt; i--; if (i > x) RX_PUSH(${id}, i, x); goto ${after};` : `i--; if (i > x) RX_PUSH(${id}, i, x); goto ${after};`;
      this.line(`if (i > ${v} + ${min}) RX_PUSH(${id}, i, ${v} + ${min});`);
    } else {
      for (let k = 0; k < min; k++) this.line(`if (i >= n || !${t}) goto bt; i++;`);
      if (max === min) return this.line('}');
      const id = this.resume.length;
      this.pushes = true;
      this.resume.push(null);
      this.resume[id] = `if (i >= n || !${t}${max === Infinity ? '' : ` || i - x >= ${max}`}) goto bt; i++; RX_PUSH(${id}, i, x); goto ${after};`;
      this.line(`RX_PUSH(${id}, i, ${v});`);
    }
    this.line(`}\n${after}:;`);
  }
  varSlot(v) { const k = +v.slice(1); this.restored.add(k); return k; }

  write(name) {
    const { ast, groups } = this.re;
    const f = first(ast), anchor = anchored(ast) && !this.re.multiline;
    this.gen(ast, { r: [], eps: true, done: true });
    const body = this.out.join('\n');
    const CH = this.wide ? 'u16' : 'u8';
    const vars = [ ...Array(this.vars).keys() ].map(k => 'g' + k + ' = 0');
    let s = `static ${this.wide ? 'PORF_COLD ' : ''}int ${name}(const ${CH} *s, u32 n, u32 from) {\nu32 i, start = from; int *cap = rx_cap;${vars.length ? ` u32 ${vars.join(', ')};` : ''}\n`;
    if (this.pushes) s += 'struct rx_entry *sp = rx_stack;\n';
    const vector = !anchor && !this.sticky && !f.eps ? this.vector(ast) : null;
    if (vector) s += 'u32 base = 0; u64 mask = 0;\n';
    s += `goto first;\n`;
    s += this.pushes ? `bt:\nif (sp != rx_stack) {\nsp--; i = sp->pos; u32 x = sp->extra;\nswitch (sp->id) {\n${this.resume.map((c, k) => `case ${k}: ${c}`).join('\n')}\n${`case 1000: cap[x] = (int)i; goto bt;\n${[ ...this.restored ].map(k => `case ${1001 + k}: g${k} = i; goto bt;`).join('\n')}\n`}}\nfull: porf_throw_new(${TYPES.rangeerror}, 0);\n__builtin_unreachable();\n}\n` : 'bt:\n';
    const scalar = f.eps ? '' : `while (start < n && !${this.rc.test(f.r, this.wide, 's[start]')}) start++;\n`;
    if (anchor || this.sticky) s += 'return 0;\nfirst:\n' + (anchor ? 'if (start) return 0;\n' : '');
      else if (vector) {
        // reads past the end of a string stay inside the heap
        s += `#if RX_VECTOR\nwhile (!mask) {\nif (0) { first: base = start; } else base += 16;\nif (base >= n) return 0;\nmask = RX_MASK(${vector});\nif (n - base < 16) mask &= (1ull << (n - base) * RX_LANE) - 1;\n}\nstart = base + __builtin_ctzll(mask) / RX_LANE; mask &= mask - 1;\n#else\nstart++;\nfirst:\n${scalar}if (start >= n) return 0;\n#endif\n`;
      } else s += `start++;\nfirst:\n${scalar}if (start ${f.eps ? '>' : '>='} n) return 0;\n`;
    s += 'i = start;\n';
    // not in the middle of a character
    if (this.wide && this.re.unicode) s += 'if (start && start < n && (s[start] & 0xFC00) == 0xDC00 && (s[start - 1] & 0xFC00) == 0xD800) goto bt;\n';
    if (this.caps) s += `for (int k = 2; k < ${groups * 2 + 2}; k++) cap[k] = -1;\n`;
    s += body.replace(/RX_SAVE(_VAR)?\([^)]*\);/g, x => this.pushes ? x : '') + `\ncap[0] = start; cap[1] = i; return 1;\n}`;
    return s;
  }
  vector(ast) {
    const list = ahead(ast).map((r, k) => {
      const low = r.filter(x => x[0] < 256).map(([ a, b ]) => [ a, Math.min(b, 255) ]);
      // wide characters are narrowed to 0 or 255
      if (this.wide && r.some(x => x[1] > 255)) low.push([ 0, 0 ], [ 255, 255 ]);
      return { k, r: norm(low) };
    }).map(x => {
      const p = share(x.r), v = `RX_V${this.wide ? 2 : 1}(s + base + ${x.k})`, c = y => `RX_SET(${y})`;
      let r = x.r, not = false;
      const inv = invert(r).filter(y => y[0] < 256).map(([ a, b ]) => [ a, Math.min(b, 255) ]);
      if (inv.length < r.length) { r = inv; not = true; }
      let tests = r.map(([ a, b ]) => a === b ? `RX_EQ(${v}, ${c(a)})` : `RX_MOST(RX_SUB(${v}, ${c(a)}), ${c(b - a)})`);
      if (r.length === 2 && r.every(y => y[0] === y[1]) && r[1][0] - r[0][0] === 32 && (r[0][0] & 96) === 64) tests = [ `RX_EQ(RX_OR(${v}, ${c(32)}), ${c(r[1][0])})` ];
      if (!tests.length) return { p: 1 };
      let code = tests.reduce((q, t) => `RX_OR(${q}, ${t})`);
      if (not) code = `RX_NOT(${code})`;
      return { p, code, cost: tests.length };
    }).filter(x => x.p < 0.6 && x.cost <= 4).sort((x, y) => x.p * (8 + x.cost) - y.p * (8 + y.cost));
    if (!list.length) return null;
    const out = [ list[0] ];
    let p = list[0].p;
    for (const x of list.slice(1)) if (out.length < 3 && p * (1 - x.p) > 0.004 * x.cost) { out.push(x); p *= x.p; }
    return out.map(x => x.code).reduce((q, t) => `RX_AND(${q}, ${t})`);
  }
}

export const hasNames = source => /\(\?<[\w$]/.test(source);
const compilable = new Map();
export const canMatch = (source, flags) => {
  const key = flags + '/' + source;
  let r = compilable.get(key);
  if (r === undefined) {
    try {
      const re = parse(source, flags);
      new Matcher(new RegexCompiler(), re, true, true, flags.includes('y')).write('x');
      r = new RegexCompiler().groups(source, flags) < 128;
    } catch { r = false; }
    compilable.set(key, r);
  }
  return r;
};

export const REGEX = `
struct rx_entry { u32 id, pos, extra; };
#define RX_DEPTH 2000000
static struct rx_entry rx_stack[RX_DEPTH + 8];
static int rx_cap[256];
#define RX_PUSH(k, p, e) do { if (UNLIKELY(sp >= rx_stack + RX_DEPTH)) goto full; sp->pos = (p); sp->extra = (e); sp->id = (k); sp++; } while (0)
#define RX_SAVE(k) RX_PUSH(1000, (u32)cap[k], k)
#define RX_SAVE_VAR(k) RX_PUSH(1001 + k, g##k, 0)
#define RX_NL(c) ((c) == 10 || (c) == 13 || ((c) >> 1) == 0x1014)
#if defined(__SSE2__) && !defined(__TINYC__)
#define RX_VECTOR 1
#define RX_LANE 1
#define RX_V1(p) _mm_loadu_si128((const __m128i*)(p))
#define RX_V2(p) _mm_packus_epi16(RX_V1(p), RX_V1((p) + 8))
#define RX_SET(x) _mm_set1_epi8((char)(x))
#define RX_EQ(a, b) _mm_cmpeq_epi8(a, b)
#define RX_SUB(a, b) _mm_sub_epi8(a, b)
#define RX_MOST(a, b) _mm_cmpeq_epi8(_mm_min_epu8(a, b), a)
#define RX_OR(a, b) _mm_or_si128(a, b)
#define RX_AND(a, b) _mm_and_si128(a, b)
#define RX_NOT(a) _mm_andnot_si128(a, _mm_set1_epi8(-1))
#define RX_MASK(a) (u32)_mm_movemask_epi8(a)
#elif defined(__aarch64__) && !defined(__TINYC__)
#include <arm_neon.h>
#define RX_VECTOR 1
#define RX_LANE 4
#define RX_V1(p) vld1q_u8((const u8*)(p))
#define RX_V2(p) vcombine_u8(vqmovn_u16(vld1q_u16(p)), vqmovn_u16(vld1q_u16((p) + 8)))
#define RX_SET(x) vdupq_n_u8(x)
#define RX_EQ(a, b) vceqq_u8(a, b)
#define RX_SUB(a, b) vsubq_u8(a, b)
#define RX_MOST(a, b) vcleq_u8(a, b)
#define RX_OR(a, b) vorrq_u8(a, b)
#define RX_AND(a, b) vandq_u8(a, b)
#define RX_NOT(a) vmvnq_u8(a)
#define RX_MASK(a) (vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(a), 4)), 0) & 0x8888888888888888ull)
#endif
#define RX_LOAD1(p) (*(const u8*)(p))
#define RX_LOAD2(p) ({ u16 _v; memcpy(&_v, (p), 2); _v; })
#define RX_LOAD4(p) ({ u32 _v; memcpy(&_v, (p), 4); _v; })
#define RX_LOAD8(p) ({ u64 _v; memcpy(&_v, (p), 8); _v; })
static inline __attribute__((always_inline)) u32 rx_lower(u32 c) { return (c >= 'A' && c <= 'Z') || (c >= 0xC0 && c <= 0xDE && c != 0xD7) ? c | 32 : c; }
static int rx_in(const u32 (*r)[2], u32 n, u32 c) { if (c > r[n - 1][1]) return 0; u32 lo = 0; while (lo < n) { const u32 m = (lo + n) / 2; if (r[m][1] < c) lo = m + 1; else n = m; } return r[lo][0] <= c && r[lo][1] >= c; }
typedef int (*rx_fn)(u64 s, u32 from);
static u64 rx_group(u64 s, int k) { return rx_cap[k * 2] < 0 ? JV_UNDEFINED_BITS : str_sub(s, rx_cap[k * 2], rx_cap[k * 2 + 1]); }
static NOINLINE u32 rx_array(u64 s, u32 cid, u32 size, u32 kind, u32 n) {
  int cap[256];
  memcpy(cap, rx_cap, n * 8);
  u32 a = arr_new(cid, size, kind, n, (n + 1) & ~1u);
  if (size > 16) { M(Any_int, a, 16) = cap[0]; M(Raw8, a, 24) = s; WB(a, 24, 0); }
  for (u32 k = 0; k < n; k++) {
    const u64 x = cap[k * 2] < 0 ? JV_UNDEFINED_BITS : str_sub(s, cap[k * 2], cap[k * 2 + 1]);
    const u32 e = ELS(a);
    M(Raw8, e, 8 + k * 8) = x; WB(e, 8 + k * 8, 0);
  }
  return a;
}
static u32 (*rx_parts)[3], rx_part_cap;
static NOINLINE void rx_more(void) { rx_part_cap = rx_part_cap ? rx_part_cap * 2 : 1024; rx_parts = realloc(rx_parts, rx_part_cap * sizeof *rx_parts); if (!rx_parts) porf_throw_new(${TYPES.rangeerror}, 0); }
#define RX_PART(w, a, b) do { if ((a) < (b)) { if (UNLIKELY(np == rx_part_cap)) rx_more(); rx_parts[np][0] = (w); rx_parts[np][1] = (a); rx_parts[np][2] = (b); np++; total += (b) - (a); } } while (0)
// expand: the new text can refer to groups
static NOINLINE u64 rx_replace(rx_fn f, u64 s, u64 to, int global, int groups, int expand) {
  u32 at = 0, from = 0, n = SLEN(s), tn = SLEN(to), np = 0;
  u64 total = 0;
  int any = 0;
  while (from <= n && f(s, from)) {
    any = 1;
    u32 a = rx_cap[0], b = rx_cap[1];
    RX_PART(0, at, a);
    if (!expand) RX_PART(1, 0, tn);
      else for (u32 i = 0, k = 0; i <= tn; i++) {
        if (i == tn) { RX_PART(1, k, i); break; }
        if (str_unit(to, i) != '$' || i + 1 >= tn) continue;
        u32 c = str_unit(to, i + 1), l = 2;
        int x = 0, y = 0;
        if (c == '$') { RX_PART(1, k, i + 1); k = i + 2; i++; continue; }
        if (c == '&') { x = a; y = b; }
          else if (c == '\`') { x = 0; y = a; }
          else if (c == '\\'') { x = b; y = n; }
          else if (c >= '0' && c <= '9') {
            u32 d = c - '0', e = i + 2 < tn ? str_unit(to, i + 2) - '0' : 99;
            if (e < 10 && d * 10 + e >= 1 && d * 10 + e < (u32)groups) { d = d * 10 + e; l = 3; }
            if (!d || d >= (u32)groups) continue;
            x = rx_cap[d * 2]; y = rx_cap[d * 2 + 1];
          } else continue;
        RX_PART(1, k, i);
        if (x >= 0) RX_PART(0, (u32)x, (u32)y);
        k = i + l; i = k - 1;
      }
    at = b;
    from = b == a ? b + 1 : b;
    if (!global) break;
  }
  if (!any) return s;
  RX_PART(0, at, n);
  if (total > 0x1FFFFFE8) porf_throw_new(${TYPES.rangeerror}, 0);
  if (!total) return EMPTY_B;
  const int wide = SWIDE(s) || SWIDE(to);
  const u32 r = str_new((u32)total, wide);
  u32 o = 0;
  for (u32 k = 0; k < np; k++) {
    const u64 t = rx_parts[k][0] ? to : s;
    const u32 a = rx_parts[k][1], l = rx_parts[k][2] - a;
    if (!wide) memcpy(MEM + r + 4 + o, SCHARS(t) + a, l);
      else if (SWIDE(t)) memcpy(MEM + r + 4 + o * 2, SCHARS(t) + a * 2, l * 2);
      else for (u32 j = 0; j < l; j++) ((u16*)(MEM + r + 4))[o + j] = SCHARS(t)[a + j];
    o += l;
  }
  return STR_B(r, wide);
}
static NOINLINE void rx_each(rx_fn f, u64 s, int global) {
  u32 from = 0, n = SLEN(s);
  while (from <= n && f(s, from) && global) from = rx_cap[1] == rx_cap[0] ? rx_cap[1] + 1 : rx_cap[1];
}
static void arr_add(u32 a, u32 kind, u64 x) {
  const u32 k = LEN(a);
  arr_grow(a, kind, k);
  const u32 e = ELS(a);
  M(Raw8, e, 8 + k * 8) = x; WB(e, 8 + k * 8, 0);
}
static NOINLINE u32 rx_all(rx_fn f, u64 s, u32 cid, u32 size, u32 kind) {
  u32 a = 0, from = 0, n = SLEN(s);
  while (from <= n && f(s, from)) {
    int p = rx_cap[0], q = rx_cap[1];
    if (!a) a = arr_new(cid, size, kind, 0, 4);
    arr_add(a, kind, str_sub(s, p, q));
    from = q == p ? q + 1 : q;
  }
  return a;
}
static NOINLINE u32 rx_split(rx_fn f, u64 s, u32 cid, u32 size, u32 kind, u32 groups) {
  u32 a = arr_new(cid, size, kind, 0, 8), at = 0, from = 0, n = SLEN(s);
  if (!n) { if (!f(s, 0)) arr_add(a, kind, s); return a; }
  while (from < n && f(s, from)) {
    int p = rx_cap[0], q = rx_cap[1];
    if (p >= (int)n) break;
    if (q == p && p == (int)at) { from = p + 1; if (f(s, from) && rx_cap[0] >= (int)from) { p = rx_cap[0]; q = rx_cap[1]; if (p >= (int)n) break; } else break; }
    int cap[256];
    memcpy(cap, rx_cap, groups * 8);
    arr_add(a, kind, str_sub(s, at, p));
    for (u32 k = 1; k < groups; k++) arr_add(a, kind, cap[k * 2] < 0 ? JV_UNDEFINED_BITS : str_sub(s, cap[k * 2], cap[k * 2 + 1]));
    at = q;
    from = q == p ? q + 1 : q;
  }
  arr_add(a, kind, str_sub(s, at, n));
  return a;
}
`;
