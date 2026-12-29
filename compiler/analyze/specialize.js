// a second version of a function that assumes the likely: integers stay integers, indexes are in bounds
// where that fails it carries on in the general version
import { Clone, NoClone, added, tested, isTyped } from './index.js';
import { buffers, ELEMENTS, AV, U, S, O, T, F, I, D, NAN, NZ, NUM, BIG, NUMBER, STRING, MAX_INT, constOf, join, without } from './value.js';

const LOADS = new Set([ 'getprop', 'getelem', 'getvar', 'param', 'call', 'callm' ]);
const MIN32 = -(2 ** 31), MAX32 = 2 ** 31 - 1;

export const intish = av => (av.f & I) !== 0 && (av.f & ~(I | U | NAN | NZ)) === 0 && av.o.length === 0;
const clean = av => (av.f & (U | NAN)) === 0 && av.lo >= -MAX_INT && av.hi <= MAX_INT;
const ints = (c, i) => i.a.every(x => { const v = c.vals[x.id]; return v.f & I && !(v.f & ~(I | NZ)) && !v.o.length && clean(v); });

const COMPARE = new Set([ '<', '<=', '>', '>=' ]);
const under = x => { while (x.op === 'toprim' || x.op === 'refine' || x.op === 'un' && x.x === '+') x = x.a[0]; return x; };
const wantsInt = (c, i, av, depth = 0, seen = new Set()) => depth < 12 && seen.size < 60 && !seen.has(i) && seen.add(i) && i.uses.some(u => {
  if (!c.vals[u.id] && u.op !== 'setelem') return false;
  if (u.op === 'toprim' || u.op === 'refine' || u.op === 'tdz' || u.op === 'un' && u.x === '+') return wantsInt(c, u, av, depth, seen);
  if (u.op === 'phi') return (inLoop(c.ssa).has(u.b) || depth > 0) && wantsInt(c, u, av, depth || 1, seen);
  if ((u.op === 'getelem' || u.op === 'setelem') && u.a[1] === i) return c.vals[u.a[0].id].o.some(x => x.kind === 'array' || x.kind === 'host' && x.type in ELEMENTS);
  if (u.op !== 'bin') return false;
  const to = u.a[u.a[0] === i ? 1 : 0], other = c.vals[to.id];
  if (COMPARE.has(u.x) && other.f & I && !other.o.length && !(av.f & ~(NUM | NZ | U | S))) { const x = under(to); if (x.op === 'phi' && inLoop(c.ssa).has(x.b) && wantsInt(c, x, av, depth + 1, seen)) return true; }
  const whole = other.f === I && !other.o.length;
  if (other.f & I && !(other.f & ~(NUM | NZ | U)) && !other.o.length && /^[-+*%]$/.test(u.x) && wantsInt(c, u, av, depth + 1, seen)) return true;
  return !(av.f & D) && whole && (COMPARE.has(u.x) || u.x === '-' || u.x === '*');
});

const asked = (i, depth = 0) => i.uses.some(u => u.op === 'refine' && depth < 3 ? asked(u, depth + 1) : u.op === 'typeof' || u.op === 'bin' && u.x[1] === '=' && /^[=!]/.test(u.x) && (y => y.op === 'const' && y.x == null)(u.a[u.a[0] === i ? 1 : 0]));

const TEXT = new Set([ 'charCodeAt', 'codePointAt', 'charAt', 'substring', 'substr', 'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd', 'padStart', 'padEnd', 'split', 'replace', 'replaceAll', 'localeCompare', 'repeat' ]);
const wantsString = (c, i, av) => (av.f & (S | O)) === (S | O) && i.uses.some(u => u.op === 'callm' && u.a[0] === i && TEXT.has(u.x.key) && inLoop(c.ssa).has(u.b));

const MATH = new Set([ '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '>>>' ]);
const computed = (c, i, depth = 0) => depth < 5 && i.uses.some(u => {
  if (!c.vals[u.id]) return false;
  if (u.op === 'toprim' || u.op === 'refine') return computed(c, u, depth + 1);
  return u.op === 'un' ? u.x !== '!' && !u.steps : u.op === 'bin' && MATH.has(u.x) && c.vals[u.a[u.a[0] === i ? 1 : 0].id].f !== BIG;
});
const wantsNumber = (c, i, av) => (av.f & O) !== 0 && (av.f & NUM) !== 0 && inLoop(c.ssa).has(i.b) && computed(c, i);

const nearLoop = (ssa, i, seen = new Set()) => {
  const loops = inLoop(ssa);
  return loops.has(i.b) || seen.size < 40 && !seen.has(i) && !!seen.add(i) && i.uses.some(u => loops.has(u.b) || /^(toprim|refine|bin|un|phi|tdz)$/.test(u.op) && nearLoop(ssa, u, seen));
};

const assume = (c, i, av) => {
  // each assumption is a way out that keeps values alive
  if (c.large && !nearLoop(c.ssa, i)) return av;
  if (LOADS.has(i.op)) {
    if (wantsString(c, i, av)) return STRING;
    if (constOf(av) || av.lo > MAX32 || av.hi < MIN32) return av;
    // hashes and the like use all of the range
    if (i.op === 'getelem' && av.f === (I | U) && av.lo >= 0 && av.hi === 2 ** 32 - 1 && !av.o.length && !asked(i) && (l => l.length > 0 && l.every(x => x.type === 'Uint32Array'))(c.vals[i.a[0].id].o)) return without(av, U);
    if (intish(av) && !clean(av) && !(av.f & U && asked(i))) return new AV(I, Math.max(av.lo, MIN32), Math.min(av.hi, MAX32));
    if (av.f & I && (av.f & ~I || av.o.length) && !(av.f & (T | F)) && !(av.f & U && asked(i)) && c.general && wantsInt(c.general, i, av)) return new AV(I, MIN32, MAX32);
    if (c.general && wantsNumber(c.general, i, av)) {
      const kinds = i.op === 'getelem' ? c.vals[i.a[0].id].o.filter(x => x.kind === 'host' && x.type in ELEMENTS) : [];
      return kinds.length && kinds.every(x => intish(ELEMENTS[x.type].av) && ELEMENTS[x.type].av.hi <= MAX32) ? new AV(I, MIN32, MAX32) : NUMBER;
    }
    if (i.op === 'getelem' && av.f & S && added(i)) return av;
    if (i.op === 'getelem' && av.f & U && (av.f !== U || av.o.length)) {
      const recv = c.vals[i.a[0].id];
      if (buffers(recv)) return tested(i) ? av : without(av, U);
      if (!recv.o.length || recv.o.some(x => x.kind !== 'array')) return av;
      // numbers keep undefined as a NaN, only bounds are assumed
      const e = recv.o.reduce((r, x) => join(r, x.elem.av), new AV(0));
      if (av.f & D && !(av.f & ~(U | NUM | NZ)) && !av.o.length) return e.f & U ? av : without(av, U);
      // not a surprise when they are stored there
      if (!tested(i) && !(e.f & U)) return without(av, U);
    }
    return av;
  }
  if (i.op === 'tdz' && c.general && av.f & I && av.f & ~I && !(av.f & ~(NUM | NZ)) && !av.o.length && wantsInt(c.general, i, av)) return new AV(I, Math.max(av.lo, MIN32), Math.min(av.hi, MAX32));
  if (i.op === 'refine' && c.general && av.f & I && av.f & (D | NAN) && !(av.f & ~(NUM | NZ)) && !av.o.length && i.uses.some(u => u.op === 'phi') && wantsInt(c.general, i, av, 1)) return new AV(I, Math.max(av.lo, MIN32), Math.min(av.hi, MAX32));
  if (i.op === 'bin' && intish(av) && !clean(av) && ints(c, i)) {
    if (i.x === '+' || i.x === '-' || i.x === '*') return new AV(av.f & ~NAN, Math.max(av.lo, -MAX_INT), Math.min(av.hi, MAX_INT));
    if (i.x === '%') return without(av, NAN);
  }
  if (i.op === 'bin' && c.general && /^[-+*]$/.test(i.x) && av.f & I && av.f & D && !av.o.length && ints(c, i) && wantsInt(c.general, i, av, 1)) return new AV(I | av.f & NZ, Math.max(av.lo, -MAX_INT), Math.min(av.hi, MAX_INT));
  return av;
};

export default (a, c) => {
  try { return specialize(a, c); } catch (e) {
    // a call that would need a version nothing else does
    if (!(e instanceof NoClone)) throw e;
    return null;
  } finally {
    a.assume = a.only = null;
  }
};
const LARGE = 100;
const inLoop = ssa => {
  if (ssa.looped) return ssa.looped;
  const all = ssa.looped = new Set();
  for (const h of ssa.blocks) for (const p of h.preds) if (p.id >= h.id) {
    const seen = new Set([ h, p ]), work = p === h ? [] : [ p ];
    while (work.length) for (const q of work.pop().preds) if (!seen.has(q)) { seen.add(q); work.push(q); }
    for (const b of seen) all.add(b);
  }
  return all;
};
const repeated = c => { for (const n of c.callers) if (n.c !== c && inLoop(n.c.ssa).has(n.i.b)) return true; return false; };
const specialize = (a, c) => {
  if (c.fn.program || c.fn.hasTry || c.fn.async || c.fn.generator || c.ssa.ops.has('rt') && c.ssa.instrs.some(i => i.op === 'rt' && i.x.name === 'getiter')) return null;
  // compiled for size, and as fast without
  if (c.fn.unit === 'temporal') return null;
  if (c.ssa.instrs.length > (repeated(c) ? 3 * LARGE : LARGE) && !inLoop(c.ssa).size) return null;
  const f = new Clone(c.id, c.cls, c.fn, c.ssa);
  f.thisv = c.thisv; f.args = c.args; f.argc = c.argc; f.ret = c.ret; f.env = c.env; f.custom = c.custom;
  f.mem = c.mem; f.sloppy = c.sloppy; f.wraps = c.wraps; f.nz = c.nz; f.self = c.self; f.newt = c.newt;
  f.rest = c.rest; f.all = c.all; f.argcs = c.argcs; f.generic = c.generic; f.merged = c.merged; f.within = c.within;
  for (const n of c.nodes) if (n?.general) f.nodes[n.i.id] = { c: f, i: n.i, queued: false, general: true, last: null };
  f.general = c;
  f.large = c.ssa.instrs.length > (inLoop(c.ssa).size || !repeated(c) ? LARGE : 3 * LARGE);
  a.frozen = true;
  a.assume = assume;
  a.only = f;
  a.work = [];
  a.at = f;
  a.enter(f);
  a.run();
  if (f.reach.some((x, k) => x && !c.reach[k])) return null;
  if (f.vals.some(v => v instanceof AV && v.o.some(x => isTyped(x) && x.cid === undefined))) return null;
  // too many classes are just some object
  if (f.vals.some((v, k) => v instanceof AV && v.f & O && !(c.vals[k].f & O))) return null;
  f.checks = new Set();
  for (const i of c.ssa.instrs) {
    if (!f.reach[i.b.id]) continue;
    if (LOADS.has(i.op) || i.op === 'bin' || i.op === 'refine' || i.op === 'tdz') {
      const raw = a.eval(f, i);
      if (raw instanceof AV && join(f.vals[i.id], raw) !== f.vals[i.id]) f.checks.add(i);
    }
    if (/^([gs]et(prop|elem)|callm)$/.test(i.op)) {
      const v = f.vals[i.a[0].id];
      if (a.recv(v, i, /elem/.test(i.op) ? f.vals[i.a[1].id] : undefined) !== v) f.checks.add(i);
    }
    if (i.op === 'toprim') { const v = f.vals[i.a[0].id]; if (v.f && v.o.length) f.checks.add(i); }
  }
  // only worth its size in loops
  if (f.large && ![ ...f.checks ].some(i => inLoop(c.ssa).has(i.b) || f.vals[i.id].f === S)) return null;
  return f.checks.size ? f : null;
};
