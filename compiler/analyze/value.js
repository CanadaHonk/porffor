export const U = 1, N = 2, T = 4, F = 8, S = 16, I = 32, D = 64, NAN = 128, NZ = 256, ARGS = 512, O = 1024, BIG = 2048, SYM = 4096, TDZ = 8192;
export const BOOL = T | F, NUM = I | D | NAN, NIL = U | N;
export const MAX_INT = 2 ** 53;

const NO_OBJS = [];
// larger sets are just some object
const MAX_CLASSES = 48;
const MAX_FUNCTIONS = 100;
const MAX_MIXED = 40;
export const hooks = { lost: null, room: null };

export class AV {
  constructor(f, lo = 0, hi = 0, s = null, o = NO_OBJS, inst = null, numbered = false) {
    this.f = f;
    this.lo = lo === 0 ? 0 : lo; // with I or D. never -0, NZ says that
    this.hi = hi === 0 ? 0 : hi;
    this.s = s; // the possible strings, null for any
    this.o = o; // classes, by id
    this.inst = inst; // the one static object, with a single class
    this.numbered = numbered; // strings all end in a number: x + 1
    this.sym = null; // the one symbol it is
  }
}

// non-numbers in these keep engines from boxing each
new AV(0, null, null);
export const BOT = new AV(0);
export const UNDEF = new AV(U), NULL = new AV(N), TRUE = new AV(T), FALSE = new AV(F), BOOLEAN = new AV(BOOL);
export const STRING = new AV(S), ARGUMENTS = new AV(ARGS), OBJECT = new AV(O), BIGINT = new AV(BIG), SYMBOL = new AV(SYM), UNSET = new AV(TDZ);
export const PRIMITIVE = new AV(U | N | T | F | S | I | D | NAN | NZ | BIG | SYM, -Infinity, Infinity);
export const ANY = new AV(PRIMITIVE.f | O, -Infinity, Infinity);
export const NUMBER = new AV(I | D | NAN | NZ, -Infinity, Infinity);
export const int = (lo, hi) => new AV(I, lo, hi);
export const INT32 = int(-(2 ** 31), 2 ** 31 - 1), UINT32 = int(0, 2 ** 32 - 1), LENGTH = int(0, 2 ** 30);
export const strings = list => new AV(S, 0, 0, list.length > 32 ? null : [ ...new Set(list) ].sort());
export const NUMBERED = new AV(S, 0, 0, null, NO_OBJS, null, true);
const NUMBER_END = /(\d|NaN|Infinity)$/;
export const endInNumber = a => a.s ? a.s.every(x => NUMBER_END.test(x)) : a.numbered;
export const numberedKey = k => !k.o.length && !(k.f & (O | SYM | BIG)) && (!(k.f & S) || endInNumber(k));
export const concat = b => !b.o.length && !(b.f & ~(NUM | NZ | S)) && (!(b.f & S) || endInNumber(b)) ? NUMBERED : STRING;
export const objOf = (cls, inst = null) => new AV(0, 0, 0, null, [ cls ], inst);
export const isBot = a => a.f === 0 && a.o.length === 0;

export const num = x => {
  const v = +x;
  if (v !== v) return new AV(NAN);
  if (Object.is(v, -0)) return new AV(I | NZ, 0, 0);
  return new AV(Number.isInteger(v) && Math.abs(v) <= 2 ** 52 ? I : D, v, v);
};

const constCache = new Map();
export const constAV = v => {
  if (v === undefined) return UNDEF;
  if (v === null) return NULL;
  if (v === true) return TRUE;
  if (v === false) return FALSE;
  if (typeof v === 'bigint') return BIGINT;
  if (typeof v === 'number' && Object.is(v, -0)) return num(v);
  let a = constCache.get(v);
  if (!a) {
    constCache.set(v, a = typeof v === 'string' ? strings([ v ]) : typeof v === 'symbol' ? new AV(SYM) : num(v));
    if (typeof v === 'symbol') a.sym = v;
  }
  return a;
};

const IS_UNDEFINED = { v: undefined }, IS_NULL = { v: null }, IS_TRUE = { v: true }, IS_FALSE = { v: false };
// null when it varies
export const constOf = a => {
  if (a.o.length) return null;
  switch (a.f) {
    case U: return IS_UNDEFINED;
    case N: return IS_NULL;
    case T: return IS_TRUE;
    case F: return IS_FALSE;
    case S: return a.s?.length === 1 ? { v: a.s[0] } : null;
    case I: case D: return a.lo === a.hi ? { v: a.lo } : null;
    case NAN: return { v: NaN };
  }
  return null;
};

export const isStatic = a => !isBot(a) && (constOf(a) !== null || a.sym !== null || a.f === 0 && a.o.length === 1 && (a.inst ?? a.o[0].single) != null);

// names of private elements start with \0, a program's can too
export const isPrivate = key => typeof key === 'string' && key[0] === '\0' && key[1] !== '@' && /^\0\d+#/.test(key);
const symbolNames = new Map(), namedSymbols = new Map();
export const symbolName = s => {
  let k = symbolNames.get(s);
  if (!k) {
    symbolNames.set(s, k = `\0@${symbolNames.size} ${s.description ?? ''}`);
    namedSymbols.set(k, s);
  }
  return k;
};
export const isSymbolName = key => typeof key === 'string' && key[0] === '\0' && key[1] === '@' && namedSymbols.has(key);
export const nameOf = key => !isSymbolName(key) ? key : symbolOf(key).description ? `[${symbolOf(key).description}]` : '';
export const symbolOf = key => namedSymbols.get(key);
export const isTyped = c => !c.loose && !c.realm && c.kind !== 'native' && c.kind !== 'host' && c.kind !== 'error';
const unseen = c => !c.leaked && !c.realm;
const apart = o => o.every(unseen) ? o : o.filter(unseen);

const joinObjs = (a, b) => {
  if (a === b || b.length === 0) return a;
  if (a.length === 0) return b;
  const out = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (j >= b.length || (i < a.length && a[i].id < b[j].id)) out.push(a[i++]);
      else if (i >= a.length || b[j].id < a[i].id) out.push(b[j++]);
      else { out.push(a[i++]); j++; }
  }
  return out.length === a.length ? a : out.length === b.length ? b : out;
};

// mostly functions of a table
const tableOf = (o, most) => o.length <= MAX_FUNCTIONS && o.reduce((n, x) => x.kind === 'func' ? n : n + 1, 0) <= most;
// least upper bound, a itself when it covers b
export const join = (a, b) => {
  if (a === b || isBot(b)) return a;
  if (isBot(a)) return b;
  if (a.sym) a = SYMBOL;
  if (b.sym) b = SYMBOL;
  let f = a.f | b.f;
  let lo = 0, hi = 0;
  const an = a.f & (I | D), bn = b.f & (I | D);
  if (an && bn) { lo = Math.min(a.lo, b.lo); hi = Math.max(a.hi, b.hi); }
    else if (an) { lo = a.lo; hi = a.hi; }
    else if (bn) { lo = b.lo; hi = b.hi; }
  let s = null;
  if (a.f & S && b.f & S) {
    if (a.s && b.s) {
      if (a.s === b.s) s = a.s;
      else {
        const all = new Set(a.s);
        for (const x of b.s) all.add(x);
        s = all.size === a.s.length ? a.s : all.size > 32 ? null : [ ...all ].sort();
      }
    }
  } else s = a.f & S ? a.s : b.s;
  const numbered = s === null && (f & S) !== 0 && (!(a.f & S) || endInNumber(a)) && (!(b.f & S) || endInNumber(b));
  let o = f & O ? joinObjs(apart(a.o), apart(b.o)) : joinObjs(a.o, b.o);
  const most = f & O ? MAX_MIXED : MAX_CLASSES;
  if (o.length > most && !tableOf(o, most) && !hooks.room(o, most)) {
    const rest = o.filter(x => x.kind !== 'error');
    if (rest.length < o.length - 1 && rest.length <= MAX_MIXED) {
      hooks.lost(o.filter(x => x.kind === 'error'));
      o = rest;
    } else {
      // others met later can still be told apart
      hooks.lost(o);
      o = NO_OBJS;
    }
    f |= O;
  }
  const inst = o.length !== 1 ? null : a.o.length === 0 ? b.inst : b.o.length === 0 ? a.inst : a.inst === b.inst ? a.inst : null;
  if (f === a.f && lo === a.lo && hi === a.hi && s === a.s && o === a.o && inst === a.inst && numbered === a.numbered) return a;
  return new AV(f, lo, hi, s, o, inst, numbered);
};

const HIGH = [ 0, 1, 2 ** 8, 2 ** 16, 2 ** 28, 2 ** 30, 2 ** 31 - 1, 2 ** 32 - 1, MAX_INT, Infinity ];
const LOW = [ 0, -1, -(2 ** 16), -(2 ** 31), -MAX_INT, -Infinity ];
// jumps to the next of these, so fixpoints end
export const widen = (old, a) => {
  if (!(old.f & a.f & (I | D))) return a;
  const lo = a.lo < old.lo ? LOW.find(x => x <= a.lo) : a.lo;
  const hi = a.hi > old.hi ? HIGH.find(x => x >= a.hi) : a.hi;
  return lo === a.lo && hi === a.hi ? a : new AV(a.f, lo, hi, a.s, a.o, a.inst, a.numbered);
};

export const withFlags = (a, keep, objs = a.o) => {
  const f = a.f & keep;
  if (f === a.f && objs === a.o) return a;
  if (f === 0 && objs.length === 0) return BOT;
  const n = f & (I | D);
  return new AV(f, n ? a.lo : 0, n ? a.hi : 0, f & S ? a.s : null, objs, objs.length === 1 ? a.inst : null, (f & S) !== 0 && a.numbered);
};
const ALL = -1;
export const without = (a, flags) => withFlags(a, ALL & ~flags);

export const mayTrue = a => a.o.length > 0 || (a.f & (T | ARGS | O | BIG | SYM)) !== 0 ||
  ((a.f & (I | D)) !== 0 && (a.lo !== 0 || a.hi !== 0)) || ((a.f & S) !== 0 && (!a.s || a.s.some(x => x !== '')));
export const mayFalse = a => (a.f & (NIL | F | NAN | BIG)) !== 0 || ((a.f & (I | D)) !== 0 && a.lo <= 0 && a.hi >= 0) || ((a.f & S) !== 0 && (!a.s || a.s.includes('')));

export const toNumber = a => {
  let out = withFlags(a, NUM | NZ, NO_OBJS);
  if (a.f & U || a.f & ARGS) out = join(out, num(NaN));
  if (a.f & (N | F)) out = join(out, num(0));
  if (a.f & T) out = join(out, num(1));
  if (a.f & S) {
    if (a.s) for (const x of a.s) out = join(out, num(Number(x)));
      else out = join(out, NUMBER);
  }
  if (a.o.length || a.f & O) out = join(out, NUMBER);
  return out;
};

const range = (lo, hi, f) => {
  if (lo !== lo || hi !== hi) { lo = -Infinity; hi = Infinity; }
  return new AV(f, lo, hi);
};
const isInt = a => (a.f & D) === 0;
const PRACTICAL = 16;
// keeps counting away from 2^53
const NEAR = MAX_INT - 2 ** 48;
const near = (lo, hi) => hi > NEAR && hi <= MAX_INT || lo < -NEAR && lo >= -MAX_INT ? D : 0;
const nextMask = x => 2 ** (32 - Math.clz32(x)) - 1;
const toInt32 = a => {
  if (a.f & (I | D) && a.lo >= -(2 ** 31) && a.hi <= 2 ** 31 - 1) {
    const r = int(Math.trunc(a.lo) + 0, Math.trunc(a.hi) + 0);
    return a.f & NAN ? join(r, num(0)) : r;
  }
  return a.f & (I | D) ? INT32 : num(0);
};

export const arith = (op, a, b) => {
  const ca = constOf(a), cb = constOf(b);
  if (ca && cb) return constAV(fold(op, ca.v, cb.v));
  const nan = (a.f | b.f) & NAN;
  switch (op) {
    case '&': case '|': case '^': case '<<': case '>>': case '>>>': {
      const x = toInt32(a), y = toInt32(b);
      const cx = constOf(x), cy = constOf(y);
      if (cx && cy) return constAV(fold(op, cx.v, cy.v));
      switch (op) {
        case '&':
          if (x.lo >= 0 && y.lo >= 0) return int(0, Math.min(x.hi, y.hi));
          if (x.lo >= 0) return int(0, x.hi);
          if (y.lo >= 0) return int(0, y.hi);
          return INT32;
        case '|': case '^':
          return x.lo >= 0 && y.lo >= 0 ? int(0, nextMask(x.hi | y.hi)) : INT32;
        case '<<': {
          if (!cy) return INT32;
          const m = 2 ** (cy.v & 31), lo = x.lo * m, hi = x.hi * m;
          return lo >= -(2 ** 31) && hi <= 2 ** 31 - 1 ? int(lo, hi) : INT32;
        }
        case '>>':
          if (cy) return int(x.lo >> cy.v, x.hi >> cy.v);
          return x.lo >= 0 ? int(0, x.hi) : INT32;
        case '>>>':
          if (x.lo >= 0) return cy ? int(x.lo >>> cy.v, x.hi >>> cy.v) : int(0, x.hi);
          return cy && (cy.v & 31) ? int(0, (2 ** 32 - 1) / 2 ** (cy.v & 31) | 0) : UINT32;
      }
    }
  }
  if (!(a.f & (I | D)) || !(b.f & (I | D))) return num(NaN);
  const ints = isInt(a) && isInt(b);
  const kind = ints ? I : I | D;
  const inf = !Number.isFinite(a.lo) || !Number.isFinite(a.hi) || !Number.isFinite(b.lo) || !Number.isFinite(b.hi);
  switch (op) {
    case '+': case '-': {
      let lo = op === '+' ? a.lo + b.lo : a.lo - b.hi, hi = op === '+' ? a.hi + b.hi : a.hi - b.lo;
      // counting past 2^53 takes days
      const steps = ints && (Math.max(Math.abs(b.lo), Math.abs(b.hi)) <= PRACTICAL || Math.max(Math.abs(a.lo), Math.abs(a.hi)) <= PRACTICAL);
      if (steps) {
        if (lo >= -MAX_INT - PRACTICAL && hi > -MAX_INT) lo = Math.max(lo, -MAX_INT);
        if (hi <= MAX_INT + PRACTICAL && lo < MAX_INT) hi = Math.min(hi, MAX_INT);
      }
      return range(lo, hi, kind | (steps ? 0 : near(lo, hi)) | nan | (inf ? NAN : 0) | (a.f & NZ && (op === '-' || b.f & NZ) ? NZ : 0));
    }
    case '*': {
      const c = [ a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi ];
      const zero = x => x.lo <= 0 && x.hi >= 0;
      const nz = (a.f | b.f) & NZ || zero(a) && b.lo < 0 || zero(b) && a.lo < 0;
      const lo = Math.min(...c), hi = Math.max(...c);
      return range(lo, hi, kind | near(lo, hi) | nan | (inf ? NAN : 0) | (nz || !ints ? NZ : 0));
    }
    case '/': {
      const z = b.lo <= 0 && b.hi >= 0;
      if (!z && !inf) {
        const c = [ a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi ];
        return range(Math.min(...c), Math.max(...c), I | D | nan | NZ);
      }
      return range(-Infinity, Infinity, I | D | NAN | NZ);
    }
    case '%': {
      const m = Math.max(Math.abs(b.lo), Math.abs(b.hi)) - (ints ? 1 : 0);
      const z = (b.lo <= 0 && b.hi >= 0) || !Number.isFinite(a.lo) || !Number.isFinite(a.hi);
      return range(a.lo < 0 ? Math.max(a.lo, -m) : 0, a.hi > 0 ? Math.min(a.hi, m) : 0, kind | nan | (z ? NAN : 0) | (a.lo < 0 || a.f & NZ ? NZ : 0));
    }
    case '**': return NUMBER;
  }
  throw new Error(op);
};

export const fold = (op, a, b) => {
  switch (op) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/': return a / b;
    case '%': return a % b;
    case '**': return a ** b;
    case '&': return a & b;
    case '|': return a | b;
    case '^': return a ^ b;
    case '<<': return a << b;
    case '>>': return a >> b;
    case '>>>': return a >>> b;
    case '<': return a < b;
    case '>': return a > b;
    case '<=': return a <= b;
    case '>=': return a >= b;
    case '===': return a === b;
    case '!==': return a !== b;
    case '==': return a == b;
    case '!=': return a != b;
  }
  throw new Error(op);
};

// null for either
export const compare = (op, a, b) => {
  const ca = constOf(a), cb = constOf(b);
  if (ca && cb) return fold(op, ca.v, cb.v);
  if (op === '===' || op === '!==' || op === '==' || op === '!=') {
    const r = equal(op.length === 2, a, b);
    return r === null ? null : r === (op[0] === '=');
  }
  if ((a.f | b.f) & (S | O | BIG | SYM) || a.o.length || b.o.length) return null;
  const x = toNumber(a), y = toNumber(b);
  if (!(x.f & (I | D)) || !(y.f & (I | D))) return false;
  let r = null;
  switch (op) {
    case '<': r = x.hi < y.lo ? true : x.lo >= y.hi ? false : null; break;
    case '>': r = x.lo > y.hi ? true : x.hi <= y.lo ? false : null; break;
    case '<=': r = x.hi <= y.lo ? true : x.lo > y.hi ? false : null; break;
    case '>=': r = x.lo >= y.hi ? true : x.hi < y.lo ? false : null; break;
  }
  return r === true && (x.f | y.f) & NAN ? null : r;
};
const equal = (loose, a, b) => {
  const f = a.f | b.f;
  if (f & (O | BIG | SYM)) {
    if (loose) return null;
    const obj = x => x.f & O || x.o.length;
    if (f & O && obj(a) && obj(b) || a.f & b.f & (BIG | SYM)) return null;
  }
  if (a.o.length === 1 && b.o.length === 1 && !a.f && !b.f && a.inst && a.inst === b.inst) return true;
  if (!a.o.length && !b.o.length && a.f === b.f && (a.f === U || a.f === N || a.f === T || a.f === F)) return true;
  if (loose) {
    if ((a.f & ~NIL) === 0 && !a.o.length && (b.f & ~NIL) === 0 && !b.o.length) return true;
    if (a.f & NIL && b.f & NIL) return null;
    if ((a.f & ~NIL) === 0 && !a.o.length) return false; // null against no null
    if ((b.f & ~NIL) === 0 && !b.o.length) return false;
    const prims = f => f & (NUM | BOOL | S);
    if (prims(a.f) || prims(b.f)) {
      if (prims(a.f) & (NUM) && prims(b.f) & NUM && prims(a.f) === (prims(a.f) & NUM) && prims(b.f) === (prims(b.f) & NUM) && !a.o.length && !b.o.length) return a.hi < b.lo || a.lo > b.hi ? false : null;
      if (prims(a.f) === S && prims(b.f) === S && !a.o.length && !b.o.length && a.s && b.s && !a.s.some(x => b.s.includes(x))) return false;
      return null;
    }
  } else {
    if (a.f & b.f & (NIL | BOOL)) return null;
    if (a.f & (I | D) && b.f & (I | D) && !(a.hi < b.lo || a.lo > b.hi)) return null;
    if (a.f & b.f & S && !(a.s && b.s && !a.s.some(x => b.s.includes(x)))) return null;
  }
  if (a.o.length && b.o.length) {
    const ids = new Set(a.o);
    if (b.o.some(x => ids.has(x))) return a.inst && b.inst && a.inst !== b.inst ? false : null;
  }
  return false;
};

export const refine = (how, a, b) => {
  switch (how) {
    case 'truthy': {
      let r = without(a, NIL | F | NAN | NZ);
      if (r.f & S && r.s?.includes('')) r = new AV(r.f, r.lo, r.hi, r.s.filter(x => x !== ''), r.o, r.inst);
      if (r.f & (I | D) && r.f & I && !(r.f & D)) {
        if (r.lo === 0 && r.hi === 0) return without(r, I | D);
        if (r.lo === 0) r = new AV(r.f, 1, r.hi, r.s, r.o, r.inst);
          else if (r.hi === 0) r = new AV(r.f, r.lo, -1, r.s, r.o, r.inst);
      }
      return r;
    }
    case 'falsy': {
      let r = withFlags(a, ~(T | O | SYM | ARGS), NO_OBJS);
      if (r.f & S) r = r.s && !r.s.includes('') ? without(r, S) : new AV(r.f, r.lo, r.hi, [ '' ], NO_OBJS);
      if (r.f & (I | D)) r = r.lo > 0 || r.hi < 0 ? without(r, I | D) : new AV(r.f & ~D | I, 0, 0, r.s, NO_OBJS);
      return r;
    }
    case '===': case '==': {
      const loose = how === '==';
      if ((b.f & ~NIL) === 0 && !b.o.length) return withFlags(a, loose ? NIL : b.f, NO_OBJS);
      if (loose) return a;
      const objs = b.f & O ? a.o : a.o.filter(x => b.o.includes(x));
      let keep = b.f & NUM ? b.f | NUM | NZ : b.f;
      if (b.o.length) keep |= O;
      if (!(b.f & NAN)) keep &= ~NAN;
      let r = withFlags(a, keep & ~NAN, objs.length === a.o.length ? a.o : objs);
      if (r.f & (I | D)) {
        const lo = Math.max(r.lo, b.lo), hi = Math.min(r.hi, b.hi);
        r = lo > hi ? without(r, I | D | NZ) : new AV(r.f, lo, hi, r.s, r.o, r.inst);
      }
      if (r.f & S && b.s) r = new AV(r.f, r.lo, r.hi, r.s ? r.s.filter(x => b.s.includes(x)) : b.s, r.o, r.inst);
      if (r.o.length === 1 && b.inst) r = new AV(r.f, r.lo, r.hi, r.s, r.o, b.inst);
      return r;
    }
    case '!==': case '!=': {
      if ((b.f & ~NIL) === 0 && !b.o.length) return without(a, how === '!=' ? NIL : b.f === U || b.f === N ? b.f : 0);
      if (how === '!==' && !b.o.length && (b.f === T || b.f === F)) return without(a, b.f);
      const c = constOf(b);
      if (c && typeof c.v === 'number' && a.f & I && !(a.f & D) && a.lo < a.hi) {
        if (a.lo === c.v) return new AV(a.f, a.lo + 1, a.hi, a.s, a.o, a.inst);
        if (a.hi === c.v) return new AV(a.f, a.lo, a.hi - 1, a.s, a.o, a.inst);
      }
      return a;
    }
    case '<': case '<=': case '>': case '>=': case '!<': case '!<=': case '!>': case '!>=': {
      const other = toNumber(b);
      if (b.f & S || b.o.length || !(other.f & (I | D))) return a;
      const neg = how[0] === '!';
      let r = a;
      if (!neg) {
        if (a.f & (S | ARGS | O | BIG | SYM) || a.o.length) return a;
        r = without(a, U | NAN);
      } else if ((a.f & ~(I | D | NZ)) !== 0 || other.f & NAN || a.o.length) return a;
      if (!(r.f & (I | D))) return r;
      let op = neg ? { '!<': '>=', '!<=': '>', '!>': '<=', '!>=': '<' }[how] : how;
      const one = isInt(r) && isInt(other) ? 1 : 0;
      let { lo, hi } = r;
      if (op === '<') hi = Math.min(hi, other.hi - one);
      if (op === '<=') hi = Math.min(hi, other.hi);
      if (op === '>') lo = Math.max(lo, other.lo + one);
      if (op === '>=') lo = Math.max(lo, other.lo);
      if (lo > hi) return without(r, I | D | NZ);
      return new AV(lo > 0 || hi < 0 ? r.f & ~NZ : r.f, lo, hi, r.s, r.o, r.inst);
    }
    case 'typeof': case '!typeof': {
      const c = constOf(b);
      if (!c) return a;
      const is = { undefined: U, boolean: BOOL, number: NUM | NZ, string: S, bigint: BIG, symbol: SYM, object: N | O | ARGS, function: O }[c.v] ?? 0;
      const fn = x => x.kind === 'func' || x.kind === 'native' || x.kind === 'host' && x.callable;
      const objs = c.v === 'object' ? a.o.filter(x => !fn(x)) : c.v === 'function' ? a.o.filter(fn) : NO_OBJS;
      if (how === 'typeof') return withFlags(a, is, objs.length === a.o.length ? a.o : objs);
      const rest = a.o.filter(x => !objs.includes(x));
      return withFlags(a, ~is | O, rest.length === a.o.length ? a.o : rest);
    }
  }
  return a;
};

// the C type and size, what it can be and how it is kept
const element = (c, size, lo, hi, rep = 'i32') => ({ c, size, av: lo === undefined ? NUMBER : new AV(I, lo, hi), rep });
export const C_TYPES = { __proto__: null, u8: 'unsigned char', i8: 'signed char', u16: 'unsigned short', i16: 'short', u32: 'u32', i32: 'i32', f32: 'float', f64: 'double' };
export const MAX_LENGTH = 4e8;
export const ELEMENTS = {
  __proto__: null,
  Uint8Array: element('u8', 1, 0, 255), Uint8ClampedArray: element('u8', 1, 0, 255), Int8Array: element('i8', 1, -128, 127),
  Uint16Array: element('u16', 2, 0, 65535), Int16Array: element('i16', 2, -32768, 32767),
  Int32Array: element('i32', 4, -(2 ** 31), 2 ** 31 - 1), Uint32Array: element('u32', 4, 0, 2 ** 32 - 1, 'i64'),
  Float32Array: element('f32', 4, undefined, undefined, 'f64'), Float64Array: element('f64', 8, undefined, undefined, 'f64')
};
export const buffers = av => av.f & ~NIL || !av.o.length || !av.o.every(x => x.kind === 'host' && x.type in ELEMENTS) ? null : [ ...new Set(av.o.map(x => x.type)) ];
