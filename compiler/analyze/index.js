// whole-program type analysis: runs all reachable code on abstract values until nothing changes
// loose: any code may do anything with it, so it keeps the general format
import { HObj, HOLE, FLAGS } from './interp.js';
import build, { TDZ as UNSET, reaching, tries } from './build.js';
import * as V from './value.js';
import { AV, BOT, U, N, T, F, S, I, D, NAN, NZ, ARGS, O, BIG, SYM, TDZ, BOOL, NUM, NIL, ANY, OBJECT, PRIMITIVE, UNDEF, NULL, STRING, BOOLEAN, LENGTH, join, objOf, constAV, constOf, isBot, isPrivate, isSymbolName, symbolName } from './value.js';
import { nativeCall, generalCall, SPREADS } from './natives.js';
import { COLLECTIONS, covers, instance } from './inline.js';
import { methodOfAny, fails, pairs, quiet, converts, taken } from './effects.js';
import { ERRORS } from './realm.js';
import { canMatch } from '../emit/regex.js';
import { SHARED, strings } from '../syntax/scope.js';
import { MEMBERS } from '../library/names.js';
import { known as knownAs } from '../emit/intrinsics.js';

let nextSlot = 0, nextSite = 0;
const EMPTY = [];
const CODE = new WeakMap(); // of functions, for every analysis of a program
const NONE = new Set();
const maker = f => f.single ?? f.fn;
const addReader = (slot, n) => {
  if (slot.readers === NONE) slot.readers = new Set(); else if (slot.readers.has(n)) return;
  slot.readers.add(n);
};
// where values flow through in memory
let slots = null;
export class Slot {
  constructor(name) {
    this.id = nextSlot++;
    this.name = name;
    this.av = BOT;
    this.readers = NONE;
    this.grows = 0;
    this.written = false; // at runtime
    this.loose = false; // part of something general
    this.leaked = false; // and seen by unknown code
    this.keep = false; // which cannot change it
    this.deep = this.open = false; // what is in it is general too, and what is in that
    // all are set here so objects have one shape
    this.given = this.nz = false;
    this.writers = this.env = this.binding = this.group = this.off = this.cls = this.of = this.part = this.starts = undefined;
    if (new.target === Slot) slots?.push(this);
  }
}
export class Field extends Slot {
  constructor(name, cls) {
    super(name);
    this.cls = cls;
    this.exists = false; // some instance has it
    this.absent = false; // some instance may not (yet)
    this.e = true;
    this.accessor = false;
    this.getter = this.setter = null;
    this.runtime = this.ro = this.redefined = this.fixed = this.stored = this.late = false;
    this.def = undefined;
    slots?.push(this);
  }
}

// objects made by one constructor or at one place, or one static object
export class Cls {
  constructor(id, kind, proto, name) {
    this.id = id;
    this.kind = kind; // object, array, func, native, regexp, error, date
    this.proto = proto;
    this.name = name;
    this.fields = new Map();
    this.insts = []; // static objects in it
    this.met = 0; // see gather
    this.single = null; // the only object, for singletons
    this.elem = null;
    this.at = null; // what each element can be, for small arrays never changed
    this.changed = false;
    this.anyName = false; // not only names that end in a number
    this.anyText = false;
    this.extra = null; // written under names only known at runtime
    this.fn = null;
    this.env = null;
    this.native = null;
    this.alloc = false; // allocated at runtime
    this.loose = false; // of the general form
    this.leaked = false; // and unknown code has it
    this.realm = false; // part of the language
    this.protoSlot = null; // for prototypes only known at runtime
    this.owner = null; // the class or version it is only there for
    // all are set here so objects have one shape
    this.linked = this.symbols = this.listed = this.named = this.anything = this.symbolRead = this.anyKey = this.anySymbol = this.resized = this.rewritten = this.stored = this.printed = this.opened = this.ctor = this.retired = this.match = this.asked = this.accessors = this.whole = this.strung = this.late = this.moved = this.going = false;
    this.key = this.why = this.up = this.askers = this.cid = this.header = this.taken = this.size = this.keys = this.enumerated = this.digits = this.unnamed = this.deleted = undefined;
    this.fieldsOf = this.instsSeen = this.instNames = this.numbered = this.anyAccess = this.added = this.lent = this.held = this.kept = this.over = undefined;
    this.how = this.callers = this.callable = this.bound = this.source = this.flags = this.type = this.ctx = this.site = this.by = this.crowd = this.gives = this.pairsAt = this.more = this.maker = this.value = undefined;
  }
}

export class EnvD {
  constructor(id, scope, parent, env) {
    this.id = id;
    this.scope = scope;
    this.parent = parent;
    this.env = env; // null for ones made at runtime
    this.vars = new Map();
    this.into = null; // the environment this one was merged into
    this.maker = null; // the version it is made by
    this.all = [ this ]; // it and the ones merged into it
    this.slots = this.size = this.cid = this.shared = undefined;
  }
}

export const COPIES = new Set([ 'refine', 'toprim', 'tdz' ]);
const numeric = x => x.op === 'const' ? typeof x.x === 'number' : x.op === 'bin' && /^([-*/%&|^]|\*\*|<<|>>>?)$/.test(x.x);
export const addsTo = i => {
  if (i.adds !== undefined) return i.adds;
  let x = i.a[2];
  if (x.op !== 'bin') return i.adds = false;
  let text = false;
  while (x.op === 'bin' && x.x === '+' || COPIES.has(x.op)) { if (x.op === 'bin') text ||= !numeric(x.a[1]); x = x.a[0]; }
  return i.adds = text && x.op === 'getelem' && x.a[0] === i.a[0] && x.a[1] === i.a[1];
};
export const added = i => {
  while (i.uses.length === 1) {
    const u = i.uses[0];
    if (u.op === 'setelem') return u.a[2] === i && addsTo(u);
    if (!COPIES.has(u.op) && !(u.op === 'bin' && u.x === '+' && u.a[0] === i)) return false;
    i = u;
  }
  return false;
};
export const tested = i => i.uses.some(u => u.op === 'refine' || u.op === 'br' || u.op === 'typeof' || (u.op === 'un' && u.x === '!') ||
  (u.op === 'bin' && u.x[1] === '=' && u.x !== '<=' && u.x !== '>='));

export const litOf = i => i.op === 'global' && !i.x.typeof && /^((Big)?(Int|Uint)\d+(Clamped)?|Float\d+)Array$/.test(i.x.name ?? i.x) ? 'global ' + (i.x.name ?? i.x) : i.op === 'const' && (i.x === null || typeof i.x !== 'object') ? `${typeof i.x} ${Object.is(i.x, -0) ? '-0' : i.x}` : null;

// what is made by a version for one callback
class Within {
  constructor(id, ctx) {
    this.id = id;
    this.ctx = ctx;
    this.site = this.by = undefined;
  }
}
export class Clone {
  constructor(id, cls, fn, ssa) {
    this.id = id;
    this.cls = cls;
    this.fn = fn;
    this.ssa = ssa;
    this.env = undefined;
    this.self = new Slot('self');
    this.newt = new Slot('new.target');
    this.rest = null; // arguments past the parameters
    this.merged = false;
    this.within = null; // see context
    this.thisv = new Slot('this');
    this.thisv.given = true;
    this.args = [];
    this.argc = null;
    this.ret = new Slot('ret');
    this.thrown = new Slot('thrown');
    this.caught = null; // what its try blocks throw
    this.callers = new Set(); // instructions that can call it
    this.rooted = false; // called by something else
    this.dropped = false; // others do what it did
    this.vals = new Array(ssa.instrs.length).fill(BOT);
    this.grows = new Uint16Array(ssa.instrs.length);
    this.reach = new Uint8Array(ssa.blocks.length);
    this.edges = new Uint8Array(ssa.edges); // by the first of a block and the predecessor's index
    this.nodes = new Array(ssa.instrs.length).fill(null);
    this.suspects = null; // see checkLayouts
    this.mem = new Map(); // binding -> slot, for variables kept in memory
    // all are set here so objects have one shape
    this.sees = null; // see signedZeros
    this.nz = this.fast = this.sig = this.custom = this.generic = this.slowFunc = this.sums = this.restCls = this.appends = this.wraps = this.general = this.checks = undefined;
    this.open = this.awake = this.all = this.sloppy = this.argcs = this.large = false;
  }
}

const LIBRARY = new Set([ 'cast', 'rawbin', 'rawlen', 'setrawlen', 'rawelem', 'anyelem', 'setrawelem', 'rawdyn', 'libget', 'libset', 'libcall', 'intrinsic', 'flag' ]);
export const isTyped = V.isTyped;
const LANGUAGE = new Set(Object.values(MEMBERS).flat().flatMap(x => x.split(' ')).concat([ 'toString', 'valueOf', 'toJSON', 'then', 'constructor', 'next', 'return', 'throw', 'get', 'set', 'message', 'name', 'stack' ]));
export const known = x => !x.leaked && !x.realm && (x.kind === 'object' || x.kind === 'array' || x.kind === 'func' || x.kind === 'regexp' || x.kind === 'error');
const general = o => (o.f & O) !== 0 || o.o.some(x => !isTyped(x) && !x.realm);

// what kind of thing arrays hold, roughly
const sortOf = av => av.o.length ? av.o.reduce((r, x) => { const k = x.ctor ? x.name : x.kind; return r === '' || k < r ? k : r; }, '') : av.f & S ? 'text' : av.f & NUM ? 'number' : '';
// the parameters a function calls, or a function in it can
const callsOf = ssa => {
  const out = [];
  if (ssa.instrs.length <= SMALL_CALLER) for (const i of ssa.instrs) if (i.op === 'param') {
    let x = [ i ], found = false;
    for (let k = 0; k < x.length && k < 8 && !found; k++) for (const u of x[k].uses) {
      if (u.op === 'call' && u.a[0] === x[k] || u.op === 'setvar') found = true; else if (u.op === 'refine') x.push(u);
    }
    if (found && !out.includes(+i.x)) out.push(+i.x);
  }
  return out;
};
const SMALL_CALLER = 150, CALLBACKS = 60;
const MAX_VERSIONS = 64, CONTEXTS = 32, MANY = 24, URGENT = 34;
export class NoClone extends Error {}
// what numbers and strings ending in one can name
const NUMBERED_NAME = /(\d|NaN|Infinity)$|^(undefined|null|true|false)$/;

const isDigit = c => c >= 48 && c <= 57;
const named = key => key !== null && !/^\d|^__proto__$/.test(key);
// primitives with an object for them
export const WRAPPED = S | NUM | NZ | BOOL | BIG | SYM;
export const SOME = 'some';
const CHECKED = new Set([ 'delete', 'bin', 'getprop', 'callm', 'getelem', 'setelem', 'setprop', 'new', 'instanceof', 'toprim', 'call', 'object', 'array' ]);
export class Analysis {
  constructor(it, root, rest, split) {
    // all are set here so objects have one shape
    this.standIns = this.now = this.root_ = this.natives = this.joining = this.settling = this.uncaught = this.steps = this.frozen = this.only = this.assume = this.hidden = this.at = this.crowd = undefined;
    slots = [];
    this.split = split; // constructors whose objects are told apart by where they are made
    this.contexts = new Map(); // how many places each has
    this.modes = new Map(); // functions with one version for all calls
    this.it = it;
    this.realm = it.realm;
    this.fixedSeen = 0; // properties found that can't be written
    this.root = root;
    this.absent = new Set(); // fields earlier rounds found to be read before they are set
    this.names = new Map(); // written to each name of loose objects
    this.lengths = new Slot('lengths'); // of arrays of the runtime
    this.lengths.av = LENGTH;
    this.wildNames = new Slot('realm[?]'); // given to the language's own objects under names only known at runtime
    this.wilds = new Map(); // the same by known name, '1' for numbered ones, '' for all
    this.wildSeen = new Slot('realm[?] seen'); // what runtime modules can see of those
    this.wildOn = new Set(); // objects those can be on
    this.programSize = 0;
    this.converted = new Set(); // classes made primitives
    this.cloned = 0; // instructions in all clones
    this.perFn = new Map();
    V.hooks.lost = list => { if (!this.frozen) for (const c of list) this.loosen(c); };
    V.hooks.room = (list, most) => this.room(list, most);
    this.nextId = 1;
    this.classes = [];
    this.byObj = new Map();
    this.byKey = new Map();
    this.envs = new Map();
    this.newEnvs = []; // without a layout yet
    this.clones = new Map();
    this.nextClone = 0;
    this.ssas = new Map();
    this.thrown = new Slot('thrown'); // by the runtime
    this.work = [];
    this.loosened = [];
    this.loosening = false;
    this.ownLibrary = false;
    this.loosenings = 0; // how often a class became one of the general form
    this.exposed = [];
    this.slots = []; // once it is done, see release
    this.crowds = []; // objects to make one kind of
    this.grouped = 0;
    this.mergeAt = 0;
    this.above = []; // indexes in what arrays inherit from
    this.exposing = false;

    // names of properties unknown code can see, and the calls of unknown methods by name
    this.defined = new Set();
    this.texts = root.texts ??= strings(root.node);
    this.renames = false; // functions are stored under names only known at runtime
    this.methodUsers = new Map();
    for (const keys of it.touched.values()) for (const k of keys) this.defined.add(k);
    // static objects by how they were made
    this.own = new Set(it.allocated);
    this.protos = new Set();
    this.made = new Map();
    for (const o of it.allocated) {
      if (o.proto) this.protos.add(o.proto);
      if (o.kind === 'function') { const p = o.props.get('prototype')?.v; if (p instanceof HObj) this.protos.add(p); }
    }
    for (const o of it.allocated) {
      if (!o.made || this.protos.has(o)) continue;
      const l = this.made.get(o.proto);
      if (l) l.push(o); else this.made.set(o.proto, [ o ]);
    }

    this.versions = new Map(); // constant arguments functions have versions for
    this.given_ = new Map(); // and the functions given to them
    this.givens = new Map(); // what is made for those versions, by their key
    this.implicit = new Slot('implicit');
    const known = this.realm.globals.get('Symbol').props;
    this.TO_PRIMITIVE = symbolName(known.get('toPrimitive').v);
    this.HAS_INSTANCE = symbolName(known.get('hasInstance').v);
    this.ITERATOR = symbolName(known.get('iterator').v);
    this.SPREADABLE = symbolName(known.get('isConcatSpreadable').v);
    this.TAG = symbolName(known.get('toStringTag').v);
    this.SPECIES = symbolName(known.get('species').v);
    this.lastIndexes = new Set();
    this.ObjectPrototype = this.clsOf(this.realm.ObjectPrototype);
    for (const o of [ this.realm.ArrayPrototype, this.realm.ObjectPrototype ]) for (const k of o.props.keys()) if (typeof k === 'string' && isDigit(k.charCodeAt(0))) this.field(this.clsOf(o), k);
    this.global = this.clsOf(this.realm.global);
    this.watched = it.watched && this.clsOf(this.realm.global); // the global object, while the program's names are not on it
    this.main = this.newClone('main', null, root, this.ssaOf(root, rest));
    this.main.env = this.envOf(it.rootEnv);
    this.main.newt.av = UNDEF;
    this.write(this.main.thisv, root.module ? UNDEF : this.avOf(this.realm.global));
    // given to the language's own objects, by name
    this.given = new Map();
    for (const [ o, keys ] of it.touched) for (const k of keys) {
      const p = o.props.get(k), l = p ? [ p.v, p.get, p.set ].filter(x => x instanceof HObj).map(v => ({ o, v })) : [];
      if (l.length) this.given.set(k, [ ...this.given.get(k) ?? [], ...l ]);
    }
    this.asked = new Map();
    this.holding = new Set([ ...this.given.values() ].flat().map(x => x.o));
    this.elsewhere = new Set([ ...this.holding ].filter(x => x !== this.realm.global));
    for (const k of [ ...this.given.keys() ]) if (LANGUAGE.has(k) || isSymbolName(k)) this.giveOut(k);
    if (this.given.size) for (const k of strings(root.node)) if (this.given.has(k)) this.ask(k);
    this.enter(this.main);
  }

  newCls(kind, proto, name) {
    const c = new Cls(this.nextId++, kind, proto, name);
    this.classes.push(c);
    if (kind === 'array') { c.elem = new Slot(name + '[]'); c.extra = new Slot(name + '[?]'); c.elem.cls = c.extra.cls = c; }
    return c;
  }
  clsOf(o) {
    let c = this.byObj.get(o);
    if (c) return c;
    if (o.kind === 'host') {
      this.byObj.set(o, c = this.collection(o, o.type));
      c.single = o;
      c.insts.push(o);
      for (const [ k, v ] of o.data) { this.write(c.held, this.avOf(k)); this.write(c.kept, this.avOf(v)); }
      if (o.props.size) this.loosen(c);
      return c;
    }
    if (o.made && o.proto && !this.protos.has(o)) {
      c = this.apart(o.proto) ? this.madeAs(o) : this.instanceOf(o.proto);
      this.byObj.set(o, c);
      return c;
    }
    const kind = o.kind === 'function' ? o.native ? 'native' : 'func' : String(o.kind);
    c = this.newCls(kind, null, kind + (o.fn?.name ? '_' + o.fn.name : ''));
    this.byObj.set(o, c);
    c.single = o;
    c.realm = !this.own.has(o);
    c.insts.push(o);
    c.proto = o.proto ? this.clsOf(o.proto) : null;
    if (kind === 'regexp' && !canMatch(o.source, o.flags)) this.expose(c);
    if (kind === 'func') {
      c.fn = o.fn;
      c.env = this.envOf(o.env);
    } else if (kind === 'native') c.native = o.native;
      // only general arrays tell holes from undefined
      else if (kind === 'array' && o.elems.includes(HOLE) && (o.holed || o.elems.includes(undefined))) { this.expose(c); for (const x of o.elems) this.write(c.elem, x === HOLE ? UNDEF : this.avOf(x)); }
      else if (kind === 'array') for (const x of o.elems) this.start(c.elem, x === HOLE ? UNDEF : this.avOf(x));
    if (this.ownLibrary && !c.realm && kind !== 'func') this.loosen(c);
    return c;
  }
  instanceOf(proto) {
    return this.keyed('new ' + proto.id, () => {
      const p = this.clsOf(proto);
      const c = this.newCls('object', p, proto.protoOf?.fn.name || 'object');
      c.key = 'new ' + proto.id;
      c.insts = this.apart(proto) ? [] : this.made.get(proto) ?? [];
      c.ctor = true;
      return c;
    });
  }
  apart(proto) { return this.split !== null && (this.split.has(proto.protoOf) || this.split.has(proto.protoOf?.fn)) && (this.made.get(proto)?.length ?? 0) <= CONTEXTS; }
  madeAs(o) {
    return this.keyed(`new ${o.proto.id} o${o.id}`, () => {
      const c = this.newCls('object', this.clsOf(o.proto), o.proto.protoOf.fn.name || 'object');
      c.insts = [ o ];
      c.ctor = true;
      c.site = `o${o.id}`;
      return c;
    });
  }
  // what a version makes belongs to the object it is there for
  context(c = this.now?.c ?? this.at) {
    if (!c) return null;
    if (c.within !== null) return c.within;
    return this.split !== null && c.custom && c.custom.site !== undefined ? c.custom : c.cls?.ctx ?? null;
  }
  within(c) { const x = this.context(c); return x === null ? '' : ' in ' + x.id; }
  keyed(key, make) {
    let c = this.byKey.get(key);
    if (!c) { this.byKey.set(key, c = make()); c.key = key; if (this.ownLibrary) this.loosen(c); }
    return c;
  }
  siteCls(kind, node, proto, name) {
    const c = this.keyed(`${kind} ${node._site ??= nextSite++} ${name ?? ''}${this.within()}`, () => this.newCls(kind, this.clsOf(proto), `${kind}_${name ?? node.start}`));
    c.alloc = true;
    return c;
  }
  site() { return nextSite++; }
  mix(c) {
    if (c.changed || this.frozen) return;
    c.changed = true;
    if (!c.at) return;
    for (const s of c.at) for (const r of s.readers) this.push(r);
    c.at = null;
  }
  // undefined, unless arrays inherit indexes
  gapOf() {
    let r = UNDEF;
    for (const f of this.above) { const v = this.read(f); r = join(r, f.accessor ? ANY : v); }
    return r;
  }
  nth(x, k) {
    const n = x.at && constOf(k)?.v;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) return null;
    if (n >= x.at.length) { this.read(x.at[0]); return this.gapOf(); }
    const v = this.read(x.at[n]);
    return v.f & U ? join(v, this.gapOf()) : v;
  }
  arrayAt(node, name) { return this.siteCls('array', node, this.realm.ArrayPrototype, name); }
  errorCls(name, node = null) {
    const c = this.keyed(`error ${name} ${node === null ? '' : node._site ??= nextSite++}`, () => {
      const c = this.newCls('error', this.clsOf(this.realm[name + 'Prototype']), name);
      for (const x of [ 'message', 'stack' ]) {
        const f = new Field(x, c);
        f.exists = true;
        f.e = false;
        f.av = STRING;
        c.fields.set(x, f);
      }
      return c;
    });
    c.alloc = true;
    this.expose(c);
    return c;
  }

  // objects of the runtime, loose but known
  host(name, key = name, loose = true) {
    const c = this.keyed('host ' + key, () => {
      const c = this.newCls('host', this.clsOf(this.realm[name + 'Prototype']), name);
      c.type = name;
      return c;
    });
    c.alloc = true;
    if (loose) this.loosen(c);
    return c;
  }

  // a runtime object whose contents are followed
  collection(site, type) {
    const c = this.keyed(`${type} ${site._site ??= nextSite++}${this.within()}`, () => {
      const c = this.newCls('host', this.clsOf(this.realm[type + 'Prototype']), type);
      c.type = type;
      c.held = new Slot(type + ' key');
      c.kept = new Slot(type + ' value');
      return c;
    });
    c.alloc = true;
    return c;
  }

  // anything can happen to it from here on
  loosen(c) {
    if (c === this.watched) throw SHARED;
    if ((c.realm ? c.loose : c.leaked) || this.frozen) return;
    if (!this.loosening) this.crowd = this.crowded();
    c.loose = true;
    this.loosenings++;
    if (!c.realm) c.leaked = true;
    this.retire(c);
    c.why = this.loosening ? this.root_ : this.root_ = this.now;
    c.crowd = this.crowd;
    this.loosened.push(c);
    if (this.loosening) return;
    this.loosening = true;
    while (this.loosened.length) {
      const c = this.loosened.pop();
      if (c.kind === 'func' && c.fn.constructs) this.field(c, 'prototype');
      if (!c.realm) for (const o of c.insts) for (const k of o.props.keys()) this.field(c, k);
      if (!c.realm) for (const f of c.fields.values()) if (f.exists) this.defines(f.name);
      if (!c.realm) for (const f of c.fields.values()) this.looseSlot(f, c.fn?.cls && f.name === 'prototype');
      if (c.elem) { this.mix(c); this.looseSlot(c.elem); this.looseSlot(c.extra); }
      if (c.value) this.looseSlot(c.value, true);
      if (c.anyAccess) for (const s of [ c.anyAccess.getter, c.anyAccess.setter ]) this.looseSlot(s, true);
      if (c.kept) this.looseSlot(c.kept, true);
      if (c.gives) this.looseSlot(c.gives, true);
      if (c.bound) for (const s of [ c.bound.f, c.bound.self, ...c.bound.args ]) this.looseSlot(s, true);
      if (c.kind === 'host' && c.held) this.looseSlot(c.held, true);
      if (c.enumerated) for (const n of c.enumerated) this.push(n);
      if (c.askers) for (const n of c.askers) this.push(n);
      if (c.numbered) for (const n of c.numbered) this.push(n);
      if (c.realm) continue;
      if (c.proto) this.loosen(c.proto);
      if (c.protoSlot) this.looseSlot(c.protoSlot, true);
      if (c.kind === 'func') this.enterGeneric(c);
    }
    this.loosening = false;
  }
  crowded() {
    if (!this.now) return false;
    const { c, i } = this.now, l = i.a.map(x => c.vals[x.id]).filter(v => v instanceof AV);
    return l.every(v => !(v.f & O) && v.o.every(x => !x.leaked || x.realm || x.crowd)) && l.some(v => v.o.length > 1);
  }
  // unknown code reading from it can run a getter with it as this
  fromUnknown(c) {
    for (; c; c = c.proto) if (c.protoSlot && c.protoSlot.av.f & O) return true;
    return false;
  }
  // general from here on, what is in it can keep a layout
  expose(c) {
    if (c === this.watched) throw SHARED;
    if (c.loose || this.frozen) return;
    // always are, whatever is in them
    if (c.kind === 'host' && !c.leaked && (c.held || c.gives || c.bound)) return;
    if (!known(c) || this.fromUnknown(c)) return this.loosen(c);
    c.loose = true;
    this.loosenings++;
    this.retire(c);
    this.exposed.push(c);
    if (this.exposing) return;
    this.exposing = true;
    while (this.exposed.length) {
      const c = this.exposed.pop();
      if (c.leaked) continue;
      if (c.kind === 'func' && c.fn.constructs) this.field(c, 'prototype');
      for (const o of c.insts) for (const k of o.props.keys()) this.field(c, k);
      for (const f of c.fields.values()) { this.exposeSlot(f, f.name === 'prototype' && c.kind === 'func'); for (const s of [ f.getter, f.setter ]) if (s) this.exposeSlot(s, true); }
      for (const s of [ c.elem, c.extra ]) if (s) this.exposeSlot(s);
      if (c.protoSlot) this.exposeSlot(c.protoSlot, true);
      for (const n of [ ...c.enumerated ?? [], ...c.askers ?? [], ...c.numbered ?? [] ]) this.push(n);
      if (c.proto && !c.proto.realm) this.expose(c.proto);
      const of = c.maker ?? (c.single?.protoOf ? this.clsOf(c.single.protoOf) : null);
      if (of) this.expose(of);
      if (c.kind === 'func') {
        const g = this.cloneFor(c, ANY, 0, null, true);
        for (const s of [ ...g.args, g.rest, g.thisv, g.newt, g.ret ]) if (s) this.exposeSlot(s);
      }
    }
    this.exposing = false;
  }
  // builtins written out only do objects with a layout
  retire(c) {
    if (!c.lent) return;
    for (const [ n, f ] of c.lent) {
      if (f.fn.goesOver && !c.leaked) continue;
      n.general = true;
      this.push(n);
      f.callers.delete(n);
      if (!f.callers.size) f.retired = true;
      c.lent.delete(n);
    }
  }
  exposeSlot(s, deep = false) {
    if (deep && !s.deep) { s.deep = true; for (const o of s.av.o) this.expose(o); }
    if (s.loose) return;
    s.loose = s.keep = true;
    for (const r of s.readers) this.push(r);
  }
  open(c) {
    if (c.realm || c.leaked || c.opened) return;
    c.opened = true;
    this.expose(c);
    if (!known(c)) return;
    for (const f of c.fields.values()) for (const s of [ f, f.getter, f.setter ]) if (s) this.openSlot(s);
    for (const s of [ c.elem, c.extra ]) if (s) this.openSlot(s);
  }
  openSlot(s) {
    if (s.open) return;
    s.open = true;
    for (const o of s.av.o) this.open(o);
  }
  // keep: others see what is in it but can't change it
  // finding the value can make the slot general before it is in it
  start(s, v) {
    s.av = join(s.av, v);
    if (s.leaked) this.escape(v);
  }
  looseSlot(s, keep = false) {
    if (s.leaked && (keep || !s.keep)) return;
    s.loose = s.leaked = true;
    this.escape(s.av);
    if (s.getter) this.looseSlot(s.getter, true);
    if (s.setter) this.looseSlot(s.setter, true);
    s.keep = keep;
    if (!keep) s.av = ANY;
    for (const r of s.readers) this.push(r);
  }
  escape(av) {
    for (const o of av.o) {
      if (o.realm && o.single && this.given?.size) this.giveOut(null, o.single);
      if (o.realm && !o.leaked && !this.frozen) {
        o.leaked = true;
        this.loosenings++;
        if (o.askers) for (const n of o.askers) this.push(n);
        this.seeWild();
      }
      this.loosen(o);
    }
  }
  // null when unknown
  holders(v) {
    if (v.f & O) return null;
    const out = new Set(), up = c => { for (; c; c = c.proto) if (c.single) out.add(c.single); };
    for (const x of v.o) up(x);
    for (const [ f, p ] of [ [ S, 'String' ], [ NUM, 'Number' ], [ BOOL, 'Boolean' ] ]) if (v.f & f) up(this.clsOf(this.realm[p + 'Prototype']));
    return out;
  }
  moved(x) {
    if (x.moved) return;
    x.moved = true;
    for (const f of x.fields.values()) for (const n of f.readers) this.push(n);
    for (const n of x.askers ?? []) this.push(n);
  }
  // one class can be many objects, so it can't inherit from itself
  loops(x, list, seen = new Set()) {
    for (const y of list) {
      if (y === x) return true;
      if (seen.has(y)) continue;
      seen.add(y);
      if (this.loops(x, y.protoSlot ? y.protoSlot.av.o : y.proto ? [ y.proto ] : EMPTY, seen)) return true;
    }
    return false;
  }
  reparent(o, p, fresh = false) {
    if (o.f || !o.o.every(known) || p.f & (O | U) || !p.o.every(x => known(x) || x.realm)) return false;
    const to = V.withFlags(p, N);
    if (o.o.some(x => this.loops(x, to.o))) return false;
    if (!isBot(to)) for (const x of o.o) {
      if (!x.protoSlot) {
        x.protoSlot = new Slot('prototype of ' + x.name);
        if (!fresh || p.f & ~N) x.protoSlot.av = x.proto ? objOf(x.proto) : NULL;
        for (const f of x.fields.values()) for (const n of f.readers) this.push(n);
        for (const n of x.askers ?? []) this.push(n);
      }
      this.write(x.protoSlot, to);
      this.expose(x);
      for (const y of to.o) if (!y.realm) this.expose(y);
    }
    return true;
  }
  // false when it can be more than that
  copyAll(to, from) {
    if (to.f || !to.o.every(x => x.kind === 'object' && known(x)) || from.f & (S | O) && !(from.f & O) || !from.o.every(x => x.kind === 'object' && known(x) && !x.accessors)) return false;
    for (const x of [ ...to.o, ...from.o ]) this.expose(x);
    if (from.f & O) { this.unknown(); for (const x of to.o) this.setAny(x, ANY, STRING); }
    for (const y of from.o) {
      if (this.now) (y.enumerated ??= new Set()).add(this.now);
      this.ownFields(y);
      for (const f of [ ...y.fields.values() ]) if (f.exists && f.e !== false && !isPrivate(f.name)) {
        const v = this.read(f);
        for (const x of to.o) this.writeField(this.field(x, f.name), v);
      }
      if (y.extra) { const v = this.read(y.extra); if (!isBot(v)) for (const x of to.o) this.setAny(x, v, STRING); }
    }
    return true;
  }
  givenAs(key, from) {
    let r = BOT;
    for (const { o, v } of this.given.get(key) ?? []) if (!from || from.has(o)) if (o.props.get(key)?.v === v) r = join(r, this.avOf(v)); else this.giveOut(key);
    return r;
  }
  // the program has the name as a string
  ask(key, from = null) {
    for (const { o } of this.given.get(key) ?? []) if (!from || from.has(o)) this.write(this.askedOf(o), this.givenAs(key, new Set([ o ])));
  }
  askedOf(o) {
    let s = this.asked.get(o);
    if (!s) this.asked.set(o, s = new Slot('asked'));
    return s;
  }
  askedFrom(c, from) {
    let r = BOT;
    for (const o of from ?? this.holding) if (this.holding.has(o) && (from || o !== this.realm.global)) r = join(r, this.read(this.askedOf(o)));
    if (c.ssa.ops.has('forinkeys')) for (const [ k, l ] of [ ...this.given ]) if (l.some(x => x.o.props.get(k)?.e)) r = join(r, this.givenAs(k, from));
    return r;
  }
  unasked() {
    return this.hidden ??= [ ...new Set([ ...this.given.values() ].flat().map(x => this.clsOf(x.v))) ].filter(isTyped);
  }
  // key: null for any, from: the object it comes from, but: one it does not
  giveOut(key = null, from = null, but = null) {
    if (this.frozen) return;
    for (const k of key === null ? [ ...this.given.keys() ] : this.given.has(key) ? [ key ] : []) {
      const l = this.given.get(k), rest = l.filter(x => from ? x.o !== from : x.o === but);
      if (rest.length === l.length) continue;
      if (rest.length) this.given.set(k, rest); else this.given.delete(k);
      for (const x of l) if (!rest.includes(x)) this.escape(this.avOf(x.v));
    }
  }
  genericClone(cls) { return this.clones.get(cls.id + 'g') ?? null; }
  enterGeneric(cls) {
    const c = this.cloneFor(cls, ANY, 0, null, true);
    c.open = true;
    this.awake(c);
    this.write(c.thisv, cls.fn.kind === 'constructor' ? OBJECT : ANY);
    this.write(c.newt, ANY);
    for (const s of c.args) this.write(s, ANY);
    if (c.rest) this.write(c.rest, ANY);
    this.looseSlot(c.ret, true);
    this.looseSlot(c.thrown, true);
  }
  nameSlot(key) {
    let s = this.names.get(key);
    if (!s) this.names.set(key, s = new Slot('.' + key));
    return s;
  }

  writeName(key, v) {
    this.defines(key);
    this.write(this.nameSlot(key), v);
    this.write(this.nameSlot('*'), v);
  }

  avOf(v) { return v instanceof HObj ? objOf(this.clsOf(v), v) : constAV(v); }

  field(c, key) {
    let f = c.fields.get(key);
    if (f) return f;
    if (c === this.watched && this.it.watched.has(key)) throw SHARED;
    f = new Field(key, c);
    c.fields.set(key, f);
    if (c.realm && (key === 'undefined' || key === 'NaN' || key === 'Infinity') && c.single === this.realm.global) f.ro = true;
    if (isSymbolName(key)) {
      c.symbols = true;
      if (c.symbolRead) this.expose(c);
    }
    // reading these throws for some
    if (c.kind === 'func' && (key === 'caller' || key === 'arguments')) this.loosen(c);
    if (c.kind === 'func' && key === 'prototype' && c.fn?.generator) this.loosen(c);
    if (typeof key === 'string' && isDigit(key.charCodeAt(0))) (c.digits ??= []).push(f);
    let has = 0;
    for (const o of c.insts) {
      const p = o.props.get(key);
      if (!p) continue;
      has++;
      if (p.get || p.set) {
        this.accessor(f);
        if (p.get) f.getter.av = join(f.getter.av, this.avOf(p.get));
        if (p.set) f.setter.av = join(f.setter.av, this.avOf(p.set));
        for (const x of [ f.getter, f.setter ]) if (x.loose || c.realm) this.escape(x.av);
        continue;
      }
      this.start(f, this.avOf(p.v));
      f.e = p.e;
      if (p.ro) f.ro = true;
      if (p.fixed) f.fixed = true;
    }
    if (has) if (c.realm) { f.exists = true; this.indexed(f); } else this.there(f);
    if (this.wild(c, key)) { f.absent = true; f.av = join(f.av, c.extra.av); }
    if (has < c.insts.length || this.absent.has(c.key + '.' + key)) f.absent = true;
    if (c.kind === 'func' && key === 'prototype' && !c.single && c.fn.constructs) {
      this.there(f);
      f.e = false;
      f.av = objOf(this.protoOf(c));
    }
    if (f.exists && (key === this.TO_PRIMITIVE || key === this.HAS_INSTANCE || key === this.TAG || key === this.ITERATOR)) for (const r of this.implicit.readers) this.push(r);
    if (!c.realm) if (c.leaked) this.looseSlot(f, c.fn?.cls && key === 'prototype'); else if (c.loose) { this.exposeSlot(f, key === 'prototype' && c.kind === 'func'); if (c.opened) this.openSlot(f); }
    return f;
  }
  ownFields(c) {
    if (c.fieldsOf === c.insts.length) return;
    c.fieldsOf = c.insts.length;
    for (const o of c.insts) for (const k of o.props.keys()) this.field(c, k);
  }
  // what is not in an array is looked for in these
  indexed(f) {
    if (!f.cls.realm || typeof f.name !== 'string' || !isDigit(f.name.charCodeAt(0)) || f.cls.single !== this.realm.ArrayPrototype && f.cls.single !== this.realm.ObjectPrototype || this.above.includes(f)) return;
    this.above.push(f);
    for (const x of new Set(this.clones.values())) for (const i of x.ssa.instrs) if (i.op === 'getelem' || i.op === 'callm') this.push(this.node(x, i));
  }
  there(f) {
    f.exists = true;
    this.indexed(f);
    this.maybeGone(f);
    if (f.cls.realm ? this.now : f.cls.leaked) this.defines(f.name);
  }
  gone(c, key) {
    (c.deleted ??= new Set()).add(key);
    const f = this.field(c, key);
    if (f.exists) { this.maybeGone(f); this.write(f, UNDEF); } else for (const n of f.readers) this.push(n);
  }
  // a runtime name can be any of them
  removes(c, key) {
    if (!c.realm) return;
    if (key !== null) return this.gone(c, key);
    for (const k of c.single?.props.keys() ?? []) if (!c.deleted?.has(k)) this.gone(c, k);
  }
  maybeGone(f) {
    const { deleted } = f.cls;
    if (!deleted || f.absent || !deleted.has(null) && !deleted.has(f.name)) return;
    f.absent = true;
    for (const r of f.readers) this.push(r);
  }
  defines(name) {
    if (this.defined.has(name)) return;
    this.defined.add(name);
    for (const n of this.methodUsers.get(name) ?? []) this.push(n);
  }
  // named after one of the language's symbols
  customizes(v, symbol) {
    const names = [ symbolName(this.realm.globals.get('Symbol').props.get(symbol).v), 'exec', 'flags' ];
    if (this.now) for (const x of names) { const l = this.methodUsers.get(x); if (l) l.add(this.now); else this.methodUsers.set(x, new Set([ this.now ])); }
    const says = p => names.some(x => {
      const f = this.field(p, x), av = this.read(f), given = p.realm && p.single.props.get(x);
      if (given && given.v?.native !== 'RegExp.prototype.exec') return true;
      return f.exists && !(p.realm && av.o.length === 1 && !av.f && av.o[0].native === 'RegExp.prototype.exec');
    });
    if (says(this.clsOf(this.realm.RegExpPrototype))) return true;
    for (const x of v.o) if (known(x)) for (let p = x; p && !p.realm; p = p.proto) if (p.protoSlot || (x.kind === 'regexp' ? says(p) : this.has(p, names[0]))) return true;
    return ((v.f & O) !== 0 || v.o.some(x => !known(x))) && this.defined.has(names[0]);
  }
  renamed(k, v) {
    if (this.renames || !(k.f & (S | O)) || k.f === S && k.s || !(v.f & O) && !v.o.some(x => x.kind === 'func' || x.kind === 'native' || x.kind === 'host')) return;
    this.renames = true;
    for (const [ name, l ] of this.methodUsers) if (this.texts.has(name)) for (const n of l) this.push(n);
  }
  onlyLanguage(name, on) {
    const l = this.methodUsers.get(name);
    if (this.now) if (l) l.add(this.now); else this.methodUsers.set(name, new Set([ this.now ]));
    if (this.defined.has(name) || this.renames && this.texts.has(name)) return false;
    if (!this.natives) {
      this.natives = new Map();
      const seen = new Set(), visit = (o, depth) => {
        if (!(o instanceof HObj) || seen.has(o)) return;
        seen.add(o);
        for (const [ k, p ] of o.props) {
          const n = p.v instanceof HObj && p.v.native;
          if (n) { const l = this.natives.get(k); if (l) l.push(n); else this.natives.set(k, [ n ]); }
          if (depth < 3) visit(p.v, depth + 1);
        }
      };
      for (const v of this.realm.globals.values()) visit(v, 0);
    }
    return this.natives.get(name)?.every(n => on.test(n)) ?? false;
  }
  accessor(f) {
    if (f.accessor) return;
    f.accessor = true;
    for (const n of f.readers) this.push(n);
    // the general implementation calls accessors for names only known at runtime
    if (!f.cls.accessors) for (const n of f.cls.askers ?? []) this.push(n);
    f.cls.accessors = true;
    if (!f.cls.realm && (isPrivate(f.name) || f.cls.kind === 'array' || f.cls.anyKey)) this.loosen(f.cls);
    f.getter = new Slot('get ' + f.name);
    f.setter = new Slot('set ' + f.name);
    if (f.loose) for (const x of [ f.getter, f.setter ]) { x.loose = x.keep = x.deep = true; x.leaked = f.leaked; }
    for (const r of f.readers) this.push(r);
  }
  has(c, key) {
    if (this.now) addReader(this.implicit, this.now);
    const list = this.protosOf(c), f = this.field(c, key);
    this.read(f);
    if (c.leaked && key === this.HAS_INSTANCE && this.customizes(OBJECT, 'hasInstance')) return true;
    return f.exists || c.anything && (key === this.ITERATOR || key === this.HAS_INSTANCE || key === this.TO_PRIMITIVE) || c.extra !== null && !isBot(c.extra.av) && c.anySymbol === true || list !== null && list.some(p => !p.realm && this.has(p, key));
  }
  spreads(v) { return v.o.some(x => { const r = this.lookup(x, this.SPREADABLE); return (r.f & ~U) !== 0 || r.o.length > 0; }); }
  decides(f) {
    let any = false;
    for (const x of f.o) if (this.has(x, this.HAS_INSTANCE)) { any = true; if (isTyped(x)) this.loosen(x); }
    return any;
  }
  // used with an unknown key, or gone through
  anyKey(x) {
    for (let p = x; p && !p.realm; p = p.proto) {
      if (p.anyKey) return;
      p.anyKey = true;
      if (p.accessors) this.loosen(p);
    }
  }
  protoOf(x) {
    if (x.loose && !x.fields.has('prototype') && !x.single) this.field(x, 'prototype');
    return this.keyed('proto of ' + x.id, () => {
      const p = this.newCls('object', this.ObjectPrototype, x.fn.name + '.prototype');
      p.maker = p.owner = x;
      p.alloc = p.late = true;
      const f = new Field('constructor', p);
      f.exists = true;
      f.e = false;
      f.av = objOf(x);
      p.fields.set('constructor', f);
      return p;
    });
  }
  // null when that can be anything
  protosOf(c) {
    if (!c.protoSlot) return c.proto ? [ c.proto ] : EMPTY;
    const v = this.read(c.protoSlot);
    return v.f & O ? null : v.o;
  }

  envOf(env) {
    // scopes nothing is captured from have none at runtime
    while (env?.parent && !env.scope.env.length) env = env.parent;
    if (!env) return null;
    let e = this.envs.get(env);
    if (!e) {
      this.envs.set(env, e = new EnvD(this.nextId++, env.scope, this.envOf(env.parent), env));
      this.newEnvs.push(e);
    }
    return e;
  }
  rootEnv(e) {
    if (!(e instanceof EnvD)) return null;
    while (e?.into) e = e.into;
    return e;
  }
  unify(x, y) {
    x = this.rootEnv(x); y = this.rootEnv(y);
    if (x === y || !x || !y) return x;
    if (x.scope !== y.scope) throw new Error('environments of different scopes');
    if (y.env && !x.env) [ x, y ] = [ y, x ];
    y.into = x;
    x.shared = true;
    x.all.push(...y.all);
    for (const [ b, t ] of x.vars) if (!y.vars.has(b)) for (const e of y.all) this.write(t, this.initial(e, b));
    for (const [ b, s ] of y.vars) {
      const t = this.varSlot(x, b);
      for (const r of s.readers) { addReader(t, r); this.push(r); }
      if (s.writers) { t.writers ??= new Set(); for (const w of s.writers) t.writers.add(w); }
      t.written ||= s.written;
      this.write(t, s.av);
    }
    x.parent = this.unify(x.parent, y.parent) ?? x.parent;
    return x;
  }
  varSlot(e, b) {
    if (!(e instanceof EnvD)) e = null;
    while (e && e.scope !== b.scope) e = e.parent;
    e = this.rootEnv(e);
    if (!e) throw new Error('no environment for ' + b.name);
    let s = e.vars.get(b);
    if (!s) {
      e.vars.set(b, s = new Slot(b.name));
      s.env = e;
      s.binding = b;
      for (const x of e.all) this.start(s, this.initial(x, b));
    }
    return s;
  }
  initial(e, b) {
    if (!e.env) return b.kind === 'var' && this.absent.has('var ' + b.id) ? UNDEF : BOT;
    const c = e.env.cells.get(b);
    return !c.tdz ? this.avOf(c.value) : b.early ? V.UNSET : BOT;
  }

  ssaOf(fn, body) {
    let s = this.ssas.get(fn);
    if (!s) {
      s = CODE.get(fn);
      if (!s) CODE.set(fn, s = build(fn, body, this.root.scope));
      this.ssas.set(fn, s);
      this.programSize += s.instrs.length;
      fn.argsObject ??= s.ops.has('arguments') && s.instrs.some(i => i.op === 'arguments' && i.uses.some(u => !(u.op === 'getprop' && u.x === 'length' || u.op === 'getelem' && u.a[1] !== i ||
        u.op === 'callm' && u.x.key === 'apply' && u.a[2] === i && u.a[0] !== i && u.a[1] !== i)));
    }
    return s;
  }
  newClone(key, cls, fn, ssa) {
    const c = new Clone(this.nextClone++, cls, fn, ssa);
    this.clones.set(key, c);
    return c;
  }
  literals(cls, lits) {
    const { fn } = cls;
    if (!lits || !lits.some((x, n) => x && n < fn.params.length)) return '';
    fn.loops ??= this.ssaOf(fn).blocks.some(b => b.preds.some(p => p.id >= b.id));
    if (!fn.loops || fn.usesArguments) return '';
    const key = 'l' + lits.slice(0, fn.params.length).map(x => x ?? '').join();
    let seen = this.versions.get(cls);
    if (!seen) this.versions.set(cls, seen = new Set());
    if (!seen.has(key)) {
      if (seen.size >= 4 || this.frozen) return '';
      seen.add(key);
    }
    return key;
  }
  // small functions get a version for each function they are given to call
  callbacks(cls, args) {
    const { fn } = cls;
    if (!args || !args.length || !fn.params.length || fn.usesArguments || cls.how !== undefined) return '';
    const ssa = this.ssaOf(fn), takes = ssa.calls ??= callsOf(ssa);
    if (!takes.length) return '';
    let key = `f${cls.id}`;
    for (const n of takes) {
      const v = args[n];
      if (v !== undefined && v.f === 0 && v.o.length === 1 && v.o[0].kind === 'func' && v.o[0].alloc) key += `c${n}:${v.o[0].id}`;
    }
    if (key === `f${cls.id}`) return '';
    let seen = this.given_.get(fn);
    if (!seen) this.given_.set(fn, seen = new Map([ [ '', 0 ] ])); // with how many there are
    let own = seen.get(key);
    if (own === undefined) {
      if (this.frozen) return '';
      // unknown code can call them with anything. the first call decides, later ones and the emitter get the same
      own = +(seen.get('') < CALLBACKS && !cls.leaked && takes.some(n => { const v = args[n]; return v !== undefined && v.f === 0 && v.o.length === 1 && !v.o[0].leaked; }));
      seen.set(key, own);
      seen.set('', seen.get('') + own);
    }
    return own ? key : '';
  }
  cloneFor(cls, thisv, argc, lits, generic = false, args = null) {
    const c = this.versionFor(cls, thisv, argc, lits, generic, args);
    if (this.frozen) return c;
    if (this.now) {
      c.callers.add(this.now);
      this.write(this.thrownBy(this.now), this.read(c.thrown));
    } else c.rooted = true;
    return c;
  }
  versionFor(cls, thisv, argc, lits, generic, args) {
    const fn = cls.fn, mode = generic ? null : this.modes.get(fn);
    if (mode === 'general') {
      const g = this.clones.get(cls.id + 'g');
      if (g && (g.open || this.frozen)) return g;
      if (this.frozen) throw new NoClone('no general version of ' + cls.name);
      this.enterGeneric(cls);
      return this.clones.get(cls.id + 'g');
    }
    if (mode === 'shared') {
      const per = this.perFn.get(fn);
      if (per?.shared) return this.frozen ? per.shared : this.join(per.shared, cls, argc);
    }
    const counted = fn.usesArguments && !fn.argsObject;
    let key = String(cls.id), custom = null;
    if (generic) {
      key += 'g';
      if (counted) { this.argsObject(fn); return this.cloneFor(cls, thisv, argc, lits, true); }
    } else {
      if ((fn.usesThis || fn.kind === 'derived') && !fn.arrow && thisv.o.length === 1 && thisv.f === 0) { custom = thisv.o[0]; key += 't' + custom.id; }
      if (counted) key += 'a' + argc;
    }
    const given = generic ? '' : this.callbacks(cls, args), lit = generic ? '' : this.literals(cls, lits) + given;
    key += lit;
    let c = this.clones.get(key);
    const shared = c || generic ? null : this.perFn.get(fn)?.shared;
    if (shared) return this.frozen ? shared : this.join(shared, cls, argc);
    if (!c && this.frozen) {
      // narrower than anything seen, the general version takes it
      const general = String(cls.id) + (counted ? 'a' + argc : '');
      c = this.clones.get(general + lit) ?? this.clones.get(general);
      if (!c) throw new NoClone('no clone for ' + key);
    }
    if (!c) {
      const ssa = this.ssaOf(fn);
      let per = this.perFn.get(fn);
      if (!per) this.perFn.set(fn, per = { list: [], shared: null });
      if (counted && fn.argsObject) return this.cloneFor(cls, thisv, argc, lits, generic);
      if (mode === 'shared') {
        per.shared = this.make(`s${fn.id}`, cls, ssa, null, argc, false);
        return this.join(per.shared, cls, argc);
      }
      // past this much code or this many versions, one takes the rest
      if (per.list.length && (per.list.length >= MAX_VERSIONS || this.cloned + ssa.instrs.length > this.programSize * 3 + 200000)) {
        if (!generic) {
          per.shared = this.make(`s${fn.id}`, cls, ssa, null, argc, false);
          return this.join(per.shared, cls, argc);
        }
        const g = per.generic;
        if (g) { this.join(g, cls, 0); this.clones.set(key, g); return g; }
      }
      c = this.make(key, cls, ssa, custom, argc, generic, given !== '');
      per.list.push(c);
      if (generic) per.generic ??= c;
    }
    return c;
  }
  argsObject(fn) {
    fn.argsObject = true;
    for (const c of this.perFn.get(fn)?.list ?? []) for (const r of c.ret.readers) this.push(r);
  }
  make(key, cls, ssa, custom, argc, generic, given = false) {
    const { fn } = cls, c = this.newClone(key, cls, fn, ssa);
    if (given) {
      let w = this.givens.get(key);
      if (!w) this.givens.set(key, w = new Within(`g${this.givens.size}`, this.split !== null && custom && custom.site !== undefined ? custom : cls.ctx ?? null));
      c.within = w;
    }
    this.cloned += ssa.instrs.length;
    c.env = cls.env;
    c.custom = custom;
    c.generic = generic;
    c.self.av = objOf(cls, cls.single);
    const counted = fn.usesArguments && !fn.argsObject && !generic;
    if (counted) c.argc = argc;
    const n = Math.max(fn.params.length, fn.node.params.length, counted ? argc : 0);
    for (let i = 0; i < n; i++) { const s = new Slot('arg' + i); s.given = true; c.args.push(s); }
    if (fn.rest !== null) c.rest = c.args[+fn.rest];
    if (fn.usesArguments && fn.argsObject) {
      c.all = true;
      for (const s of c.args) this.looseSlot(s, true);
    }
    if (!fn.strict && fn.usesThis && !fn.arrow) { c.sloppy = true; c.wraps = fn.wholeThis; }
    if (fn.generator) this.looseSlot(c.ret, true);
    if (fn.async) this.promised();
    if (fn.generator || fn.async) this.looseSlot(c.thrown, true);
    if (!generic || fn.generator || fn.async) this.awake(c);
    return c;
  }
  // what is thrown can reach a promise, and from there anything
  promised() {
    if (this.thrown.leaked || this.frozen) return;
    this.looseSlot(this.thrown, true);
    this.looseSlot(this.main.thrown, true);
    this.unknown();
  }
  thrownBy({ c, i }) {
    const mark = c.ssa.ops.has('trypush') && tries(c.ssa).get(i).at(-1);
    return mark ? this.caughtBy(c, mark) : c.thrown;
  }
  caughtBy(c, mark) {
    c.caught ??= new Map();
    let s = c.caught.get(mark);
    if (!s) c.caught.set(mark, s = new Slot('caught'));
    return s;
  }
  awake(c) {
    if (c.awake) return;
    c.awake = true;
    this.enter(c);
  }
  join(c, cls, argc) {
    c.merged = true;
    if (cls.env !== c.env) c.env = this.unify(c.env, cls.env);
    this.write(c.self, objOf(cls, cls.single));
    if (c.argc !== null && c.argc !== argc) {
      while (c.args.length < argc) c.args.push(new Slot('arg' + c.args.length));
      const known = c.argcs;
      c.argcs = true;
      for (let i = Math.min(c.argc, argc); i < c.args.length; i++) this.write(c.args[i], UNDEF);
      if (!known || c.argc < argc) {
        c.argc = Math.max(c.argc, argc);
        for (const i of c.ssa.instrs) if (i.a.some(x => c.vals[x.id] instanceof AV && c.vals[x.id].f & ARGS)) this.push(this.node(c, i));
      }
    }
    return c;
  }
  enter(c) {
    c.reach[0] = 1;
    this.pushBlock(c, 0);
  }

  // last: the slot it read last
  node(c, i) { return c.nodes[i.id] ??= { c, i, queued: false, general: false, last: null }; }
  push(n) {
    // the others are done and must not see what is assumed here
    if (this.only && n.c !== this.only) return;
    if (n.queued) return;
    n.queued = true;
    this.work.push(n);
  }
  pushBlock(c, id) {
    const b = c.ssa.blocks[id];
    for (let i = b.ins.length - 1; i >= 0; i--) this.push(this.node(c, b.ins[i]));
    for (let i = b.phis.length - 1; i >= 0; i--) this.push(this.node(c, b.phis[i]));
  }
  edge(c, from, to) {
    let fresh = false;
    const e = c.edges, { preds, first } = to;
    if (preds.length < 32) { for (let j = 0; j < preds.length; j++) if (preds[j] === from && !e[first + j]) { e[first + j] = 1; fresh = true; } }
    else {
      let at = from.places?.get(to);
      if (at === undefined) {
        at = [];
        for (let j = 0; j < preds.length; j++) if (preds[j] === from) at.push(j);
        (from.places ??= new Map()).set(to, at);
      }
      for (const j of at) if (!e[first + j]) { e[first + j] = 1; fresh = true; }
    }
    if (!fresh) return;
    if (!c.reach[to.id]) {
      c.reach[to.id] = 1;
      this.pushBlock(c, to.id);
    } else for (const p of to.phis) this.push(this.node(c, p));
  }

  read(slot) {
    const { now } = this;
    if (now && now.last !== slot && !this.frozen) {
      addReader(slot, now);
      now.last = slot;
    }
    return slot.av;
  }
  write(slot, av, first = false) {
    if (this.frozen) return;
    if (slot.of && !first) this.mix(slot.of);
    if (slot.loose) {
      if (slot.leaked) this.escape(av); else if (slot.open) for (const o of av.o) this.open(o); else if (slot.deep) for (const o of av.o) this.expose(o);
      if (!slot.keep) return;
    }
    if (this.now) {
      slot.written = true;
      (slot.writers ??= new Set()).add(this.now);
    }
    let n = join(slot.av, av);
    if (n === slot.av) return;
    if (n.o.length > MANY) this.gather(n.o);
    if (++slot.grows > 4) n = V.widen(slot.av, n);
    // each object can come and go once
    if (slot.grows > 2000 + 4 * this.classes.length) throw new Error('slot keeps growing ' + slot.name);
    slot.av = n;
    for (const r of slot.readers) this.push(r);
  }
  writeField(f, av, defined = false) {
    if (this.frozen) return;
    if (this.now) f.runtime = true;
    if (!f.exists) {
      this.there(f);
      if (f.cls.enumerated) for (const n of f.cls.enumerated) this.push(n);
      if (/^\d/.test(f.name)) for (const n of f.cls.numbered ?? []) this.push(n);
      if (f.cls.single || !defined && (f.cls.kind !== 'object' || f.cls.late)) f.absent = true;
      for (const r of f.readers) this.push(r);
    }
    this.write(f, av);
    if (f.cls.added) this.write(f.cls.added, f.av);
  }

  run() {
    let steps = this.mergeAt = 0;
    while (this.work.length || this.crowds.length) {
      if (this.crowds.length && (steps >= this.mergeAt || !this.work.length)) { this.now = null; this.mergeSites(); this.mergeAt = steps + (this.cloned >> 2); continue; }
      const n = this.work.pop();
      n.queued = false;
      const { c, i } = n;
      if (!c.reach[i.b.id] || c.dropped || c.cls?.retired) continue;
      steps++;
      // done after this
      if (i.op === 'const' || i.op === 'jmp') c.nodes[i.id] = null;
      this.now = n;
      c.suspects = null;
      const old = c.vals[i.id];
      let av = i.op === 'const' ? this.constant(i) : this.eval(c, i);
      if (av === undefined || av === null) continue;
      if (this.assume && av instanceof AV) av = this.assume(c, i, av);
      if (!(av instanceof AV)) {
        if (old !== av) { c.vals[i.id] = av; for (const u of i.uses) this.push(this.node(c, u)); }
        continue;
      }
      av = join(old, av);
      if (av === old) continue;
      if (av.o.length > MANY) this.gather(av.o);
      if (++c.grows[i.id] > 3 && i.op === 'phi' || c.grows[i.id] > 40) av = V.widen(old, av);
      c.vals[i.id] = av;
      for (const u of i.uses) this.push(this.node(c, u));
    }
    this.now = null;
    this.steps = (this.steps ?? 0) + steps;
  }

  addAbsent(keys) {
    for (const c of this.classes) if (c.key) for (const f of c.fields.values()) if (!f.absent && keys.has(c.key + '.' + f.name)) {
      f.absent = true;
      for (const n of f.readers) this.push(n);
    }
    for (const e of this.envs.values()) for (const [ b, slot ] of e.vars) if (keys.has('var ' + b.id)) this.write(slot, UNDEF);
  }

  settleAll() {
    if (this.ownLibrary) return this.run();
    for (;;) {
      this.run();
      const n = this.loosenings;
      this.checkLayouts();
      if (!this.work.length && n === this.loosenings) return;
    }
  }
  // values can mix typed objects with others, each operation has to handle both
  checkLayouts() {
    // once for each name of a class
    const asked = new Map(), reach = (x, key) => {
      if (!isTyped(x)) return;
      let l = asked.get(x);
      if (!l) asked.set(x, l = new Set());
      if (!l.has(key)) { l.add(key); this.reachable(x, key); }
    };
    for (const c of this.classes) if (isTyped(c) && c.accessors) for (const f of c.fields.values())
      if (f.accessor && (!isBot(f.av) || [ f.getter, f.setter ].some(s => !isBot(s.av) && !(V.isStatic(s.av) && s.av.o[0]?.kind === 'func')))) { this.loosen(c); break; }
    for (const c of this.classes) if (isTyped(c) && c.protoSlot) {
      const p = c.protoSlot.av;
      if (p.f || p.o.length !== 1) this.expose(c); else c.proto = p.o[0];
    }
    for (const c of new Set(this.clones.values())) {
      for (const i of c.suspects ??= (c.ssa.checked ??= c.ssa.instrs.filter(i => CHECKED.has(i.op) || i.op === 'rt' && i.x.name === 'superget')).filter(i => {
        if (!c.reach[i.b.id]) return false;
        const v = i.a.length ? c.vals[i.a[0].id] : null;
        return c.nodes[i.id]?.makes || i.op === 'bin' && (i.x === '==' || i.x === '!=') || v instanceof AV && v.o.some(isTyped);
      })) {
        const v = i.a.length ? c.vals[i.a[0].id] : null, n = c.nodes[i.id];
        if (n?.makes && !n.general && n.makes.some(x => x.loose && !x.realm)) { n.general = true; this.push(n); }
        if (i.op === 'bin') {
          if (i.x !== '==' && i.x !== '!=') continue;
          const w = c.vals[i.a[1].id];
          this.now = this.node(c, i);
          for (const [ x, y ] of [ [ v, w ], [ w, v ] ]) if (x.f & (NUM | BOOL | S | BIG | SYM)) for (const o of y.o) if (known(o)) this.loosen(o);
          continue;
        }
        if (!(v instanceof AV) || !v.o.some(isTyped)) continue;
        this.now = this.node(c, i);
        switch (i.op) {
          case 'getprop': for (const x of v.o) reach(x, i.x); break;
          case 'callm': for (const x of v.o) reach(x, i.x.key); break;
          case 'rt': {
            const k = constOf(c.vals[i.a[2].id]);
            for (const x of v.o) if (isTyped(x) && x.proto) {
              if (!x.proto.single && !this.link(x, x.proto)) this.expose(x);
              if (k) reach(x.proto, String(k.v));
            }
            break;
          }
          case 'getelem': {
            const k = c.vals[i.a[1].id];
            for (const x of v.o) {
              if (!isTyped(x) || x.kind === 'array') continue;
              if (this.keyStrings(V.without(k, NUM | NZ)) === null) {
                let p = x;
                while (p && isTyped(p)) p = p.proto;
                if (!this.named(x) || p && !p.single) this.expose(x);
                continue;
              }
              for (const s of this.indexes(x, k) ?? []) reach(x, s);
              for (const s of this.keyStrings(V.without(k, NUM | NZ)) ?? []) reach(x, s);
            }
            break;
          }
          case 'setelem': {
            const k = c.vals[i.a[1].id];
            for (const x of v.o) if (isTyped(x) && x.kind !== 'array' && this.keyStrings(k) === null && !this.named(x)) this.expose(x);
            break;
          }
          case 'setprop': for (const x of v.o) if (isTyped(x) && x.kind === 'func' && i.x === 'length') this.expose(x); break;
          case 'delete': {
            const k = c.vals[i.a[1].id], key = k.sym ? symbolName(k.sym) : constOf(k) ? String(constOf(k).v) : null;
            for (const x of v.o) if (isTyped(x) && (this.field(x, key).accessor || this.wild(x, key))) this.expose(x);
            break;
          }
          case 'new': for (const x of v.o) if (isTyped(x) && x.fn?.constructs && !isTyped(this.constructed(x, c, i))) this.expose(x); break;
          case 'instanceof': {
            const f = c.vals[i.a[1].id];
            for (const x of v.o) if (isTyped(x)) {
              const r = this.isInstance(x, f);
              if (r === null && this.decides(f)) this.loosen(x);
                else if (r === null || r === SOME && !f.o.every(y => this.link(x, this.read(this.field(y, 'prototype')).o[0]))) this.expose(x);
            }
            break;
          }
          case 'toprim': for (const x of v.o) if (isTyped(x)) {
            for (const m of [ 'toString', 'valueOf' ]) { const f = this.lookup(x, m); if (!V.isStatic(f) || f.f || this.toPrim(c, i, x, i.x).f & O) this.loosen(x); }
            break;
          }
        }
      }
    }
    for (const x of this.converted) if (isTyped(x)) for (const m of [ 'toString', 'valueOf' ]) { const f = this.lookup(x, m); if (!V.isStatic(f) || f.f) this.loosen(x); }
    for (const c of this.classes) if (c.kind === 'array' && !c.realm && !c.leaked && c.insts.some(x => x.props.size)) if (c.insts.some(x => x.props.has('constructor'))) this.loosen(c); else if (isTyped(c)) this.expose(c);
    // the language's method is there until it has its own
    for (const c of this.classes) if (isTyped(c) && c.proto && c.kind !== 'array') for (const f of c.fields.values())
      if (f.exists && f.absent && !f.accessor) { const d = this.find(c, c.proto, f.name); if (!V.isStatic(d) || !c.late && d.o.some(x => x.realm)) { this.expose(c); break; } }
    const { ArrayPrototype, ObjectPrototype } = this.realm;
    if ([ ArrayPrototype, ObjectPrototype ].some(o => this.clsOf(o).anyName || [ ...o.props.keys() ].some(k => /^\d+$/.test(k)) || this.clsOf(o).digits?.some(f => f.exists)) || this.lookup(this.clsOf(ArrayPrototype), 'join').o.some(x => x.native !== 'Array.prototype.join'))
      for (const c of this.classes) if (c.kind === 'array' && !c.realm) this.loosen(c);
    for (const c of this.classes) if (isTyped(c) && c.listed && (c.extra && !isBot(c.extra.av) || [ ...c.fields.values() ].some(f => f.exists && f.absent && f.e !== false && !isPrivate(f.name) && !isSymbolName(f.name)))) this.expose(c);
    this.now = null;
  }
  // finds the prototype at runtime, false when it can't
  link(x, to) {
    for (let p = x; p !== to; p = p.proto) if (!p.proto.single && !p.ctor && !p.late) return false;
    for (let p = x; p !== to; p = p.proto) if (!p.proto.single) p.linked = true;
    return true;
  }
  reachable(x, key) {
    if (!isTyped(x) || key === 'length' && x.kind === 'array') return;
    const av = this.lookup(x, key);
    if (V.isStatic(av)) return;
    for (let p = x, first = true; p; p = p.proto, first = false) {
      const f = this.field(p, key);
      if (!f.exists) continue;
      if (f.accessor) { if (!p.single || p.realm) this.expose(x); return; }
      if (!first && !p.single && !this.link(x, p)) return this.expose(x);
      if (!f.absent) return;
      // what is above it, for objects that do not have it yet
      if (p.proto && !V.isStatic(this.find(x, p.proto, key))) this.expose(x);
      return;
    }
  }

  constant(i) { return i.x === HOLE ? UNDEF : i.x === UNSET ? V.UNSET : constAV(i.x); }
  eval(c, i) {
    const val = n => c.vals[i.a[n].id];
    if (c.fn.library) {
      if (LIBRARY.has(i.op)) return i.t ? knownAs(i.t) : this.libraryOp(c, i);
      if (i.t && (i.op === 'param' || i.op === 'this' || i.op === 'phi' || i.op === 'refine' || i.op === 'toprim')) return knownAs(i.t);
    }
    switch (i.op) {
      case 'phi': {
        let r = BOT;
        const e = c.edges, { first } = i.b;
        for (let n = 0; n < i.a.length; n++) if (e[first + n]) {
          const v = val(n);
          if (!(v instanceof AV)) return v;
          r = join(r, v);
        }
        return r;
      }
      case 'jmp': this.edge(c, i.b, i.b.succs[0]); return;
      case 'br': {
        const v = val(0);
        if (V.mayTrue(v)) this.edge(c, i.b, i.b.succs[0]);
        if (V.mayFalse(v)) this.edge(c, i.b, i.b.succs[1]);
        return;
      }
      case 'trypush':
        // calls can always run out of stack
        this.throws('RangeError');
        this.throws('TypeError');
        for (const s of i.b.succs) this.edge(c, i.b, s);
        return;
      case 'trypop': return;
      case 'ret': this.write(c.ret, val(0)); return;
      case 'throw':
        // printed when nobody catches it
        for (const x of val(0).o) if (isTyped(x)) {
          (this.uncaught ??= new Set()).add(x);
          x.strung = true;
          this.toPrim(c, i, x, 'string');
        }
        this.write(this.thrownBy({ c, i }), val(0));
        return;
      case 'catch': return join(this.read(this.thrown), this.read(this.caughtBy(c, i.x)));

      case 'param': {
        if (i.x >= c.args.length) return UNDEF;
        return this.read(c.args[+i.x]);
      }
      case 'this': return this.read(c.thisv);
      case 'self': return this.read(c.self);
      case 'newtarget': return this.read(c.newt);
      case 'arguments': return c.argc === null ? OBJECT : V.ARGUMENTS;
      case 'tdz': {
        const v = val(0);
        if (v.f & TDZ && i.x !== null) this.throws('ReferenceError');
        return V.without(v, TDZ);
      }
      case 'env': return c.env;
      case 'newenv': {
        const p = this.rootEnv(val(0)), key = `${i.x.id} ${p?.id} ${c.id}`;
        const own = c.general?.vals[i.id] ?? c.vals[i.id];
        if (own instanceof EnvD) {
          if (!this.frozen && own.parent && p && this.rootEnv(own.parent) !== p) this.unify(own.parent, p);
          return this.rootEnv(own);
        }
        let e = this.envs.get(key);
        if (!e) {
          this.envs.set(key, e = new EnvD(this.nextId++, i.x, p, null));
          this.newEnvs.push(e);
        }
        e.maker ??= c;
        return e;
      }
      case 'copyenv': return val(0);
      case 'getvar': return val(0) === BOT ? BOT : this.read(this.varSlot(val(0), i.x));
      case 'setvar': if (val(0) !== BOT) this.write(this.varSlot(val(0), i.x), val(1)); return;
      case 'getmem': {
        const s = this.memSlot(c, i.x);
        this.read(s);
        // the fast version starts from what is known of the other one
        if (this.assume) return (c.general ?? c).vals[i.id];
        c.ssa.sees ??= reaching(c.ssa);
        return c.ssa.sees.get(i).reduce((r, w) => join(r, w ? c.reach[w.b.id] ? c.vals[w.a[0].id] : BOT : s.starts), BOT);
      }
      case 'setmem':
        this.write(this.memSlot(c, i.x), val(0));
        c.ssa.sees ??= reaching(c.ssa);
        i.seen ??= c.ssa.instrs.filter(x => x.op === 'getmem' && c.ssa.sees.get(x).includes(i));
        for (const x of i.seen) this.push(this.node(c, x));
        return;
      case 'closure': {
        const e = val(0);
        if (e === BOT) return BOT;
        const env = this.rootEnv(e);
        return objOf(this.keyed(`fn ${i.x.id} ${env?.id}`, () => {
          const f = this.newCls('func', this.clsOf(this.realm.FunctionPrototype), 'func_' + i.x.name);
          f.fn = i.x;
          f.env = e instanceof EnvD ? e : null;
          f.ctx = this.context(c);
          f.alloc = true;
          return f;
        }));
      }
      case 'global': {
        const name = i.x.name ?? i.x;
        if (name === 'Promise' || name === '__Porffor_setFatalHook') this.promised();
        const g = this.realm.globals, gc = this.clsOf(this.realm.global);
        const f = this.field(gc, name), v = this.read(f);
        if (f.accessor) { this.unknown(); return ANY; }
        if (g.has(name)) return join(this.avOf(g.get(name)), f.exists ? v : BOT);
        const named = this.read(this.nameSlot(name));
        if (f.exists && !gc.leaked && isBot(named)) { this.asking(gc); this.throws('ReferenceError'); return i.x.typeof ? join(v, UNDEF) : v; }
        if (this.realm.lacks(name)) return ANY;
        if (f.exists || gc.loose || !isBot(named)) {
          this.throws('ReferenceError');
          return isBot(named) ? join(v, UNDEF) : join(join(v, named), ANY);
        }
        if (i.x.typeof) return UNDEF;
        this.throws('ReferenceError');
        return BOT;
      }

      case 'un': {
        const v = val(0);
        if (isBot(v)) return BOT;
        if (i.x === '!') {
          const t = V.mayTrue(v), f = V.mayFalse(v);
          return t && f ? BOOLEAN : t ? V.FALSE : V.TRUE;
        }
        const n = V.toNumber(v);
        if (i.x === '+') return i.steps && v.f & BIG && this.root.bigints ? join(n, V.BIGINT) : n;
        const big = v.f & BIG ? V.BIGINT : BOT;
        if (big !== BOT) return isBot(n) ? big : join(big, V.NUMBER);
        if (i.x === '~') return V.arith('^', n, constAV(-1));
        const k = constOf(n);
        if (k) return constAV(-k.v);
        if (!(n.f & (I | D))) return n;
        return new AV(n.f | (n.lo <= 0 && n.hi >= 0 ? NZ : 0), -n.hi, -n.lo);
      }
      case 'typeof': {
        const v = val(0), out = [];
        if (v.f & U) out.push('undefined');
        if (v.f & (N | ARGS)) out.push('object');
        if (v.f & BOOL) out.push('boolean');
        if (v.f & NUM) out.push('number');
        if (v.f & S) out.push('string');
        if (v.f & BIG) out.push('bigint');
        if (v.f & SYM) out.push('symbol');
        if (v.f & O) out.push('object', 'function');
        for (const o of v.o) out.push(o.kind === 'func' || o.kind === 'native' || o.callable ? 'function' : 'object');
        return out.length ? V.strings(out) : BOT;
      }
      case 'toprim': {
        const v = val(0);
        if (v.f & O) this.unknown();
        if (v.o.length === 0) return v.f & O ? PRIMITIVE : v;
        let r = v.f & O ? PRIMITIVE : V.withFlags(v, -1, []);
        if (this.assume && v.f) return r;
        for (const o of v.o) r = join(r, this.toPrim(c, i, o, i.x));
        return r;
      }
      case 'bin': return i.steps && val(0).f & BIG ? join(V.BIGINT, this.binary(i.x, V.without(val(0), BIG), val(1))) : this.binary(i.x, val(0), val(1));
      case 'instanceof': {
        const v = val(0), f = val(1);
        if (isBot(v) || isBot(f)) return BOT;
        if (this.decides(f)) { this.escape(f); this.escape(v); this.unknown(); return BOOLEAN; }
        if (f.f || f.o.some(x => x.kind !== 'func' && x.kind !== 'native' || x.kind === 'func' && (this.read(this.field(x, 'prototype')).f & ~O || this.field(x, 'prototype').absent || isBot(this.field(x, 'prototype').av)))) this.throws('TypeError');
        let t = (v.f & O) !== 0 || (f.f & O) !== 0 && this.customizes(f, 'hasInstance'), no = v.f !== 0;
        for (const o of v.o) {
          const r = this.isInstance(o, f);
          if (r !== false) t = true;
          if (r !== true) no = true;
        }
        return t && no ? BOOLEAN : t ? V.TRUE : V.FALSE;
      }
      case 'refine': {
        const v = val(0);
        if (i.x === 'instanceof' || i.x === '!instanceof') {
          const f = val(1);
          if (isBot(f)) return BOT;
          if (this.decides(f)) return v;
          const keep = v.o.filter(o => this.isInstance(o, f) !== (i.x !== 'instanceof'));
          return V.withFlags(v, i.x === 'instanceof' ? O : -1, keep.length === v.o.length ? v.o : keep);
        }
        if (i.a.length > 1 && isBot(val(1))) return BOT;
        return V.refine(i.x, v, i.a.length > 1 ? val(1) : null);
      }

      case 'getprop': return this.getProp(c, i, this.recv(val(0), i), i.x);
      case 'setprop': this.setProp(c, i, this.recv(val(0), i), i.x, val(1)); return;
      case 'getelem': case 'setelem': if (this.watched && !constOf(val(1)) && val(0).o.includes(this.watched)) throw SHARED;
        if (val(1).sym) {
          const o = this.recv(val(0), i), k = symbolName(val(1).sym);
          if (i.op === 'getelem') return this.getProp(c, i, o, k);
          this.setProp(c, i, o, k, val(2));
          return;
        }
        if (i.op === 'getelem') return this.getElem(c, i, this.recv(val(0), i, val(1)), val(1), i.x === 'sure');
        {
          const o = this.recv(val(0), i, val(1)), from = this.sameKey(c, i);
          // text that is appended to only grows in general arrays
          if (val(2).f & S && addsTo(i)) for (const x of o.o) if (x.kind === 'array') this.expose(x);
          if (from) this.copyNames(c, i, o, val(1), from); else this.setElem(c, i, o, val(1), val(2));
        }
        return;
      case 'delete': {
        const o = val(0), k = val(1);
        if (isBot(o) || isBot(k)) return BOT;
        const key = k.sym ? symbolName(k.sym) : constOf(k) ? String(constOf(k).v) : null;
        this.escape(k);
        if (o.f & O) { this.unknown(); if (key !== null) this.gone(this.global, key); }
        if (o.f & (NIL | S) || o.o.some(x => x.kind !== 'object' || !known(x) || x.loose)) this.throws('TypeError');
        for (const x of o.o) if (known(x)) {
          this.asking(x);
          if (this.field(x, key ?? '').fixed) { this.expose(x); this.throws('TypeError'); }
          // reads as undefined in a layout, enough for most programs
          if (x.kind !== 'object' || !named(key)) this.expose(x);
          if (x.kind === 'func') for (const n of [ 'name', 'length' ]) if (key === null || key === n) this.redefined(x, n, constAV(n === 'name' ? '' : 0));
          if (x.kind === 'array') this.write(x.elem, UNDEF);
          (x.deleted ??= new Set()).add(key);
          for (const f of x.fields.values()) if (f.exists) this.maybeGone(f);
        } else {
          this.escape(objOf(x));
          if (key === this.ITERATOR && x === this.clsOf(this.realm.ArrayPrototype) && !this.noIterator) { this.noIterator = true; for (const n of this.implicit.readers) this.push(n); }
          this.removes(x, key);
        }
        return BOOLEAN;
      }
      case 'in': {
        const k = val(0), o = val(1);
        if (isBot(k) || isBot(o)) return BOT;
        const s = k.sym ? { v: symbolName(k.sym) } : constOf(k);
        let yes = (o.f & O) !== 0, no = yes;
        if (o.f & ~O) this.throws('TypeError');
        for (const x of o.o) {
          if (x.kind === 'array' && isTyped(x) && this.numbers(k) && o.o.every(y => y.kind === 'array') && isBot(this.read(x.extra))) { yes = no = true; continue; }
          const r = s && typeof s.v === 'string' && !/^\d|^__proto__$/.test(s.v) && !this.it.late.has(s.v) ? this.contains(x, s.v) : null;
          if (r === null) this.expose(x);
          if (r !== false) yes = true;
          if (r !== true) no = true;
        }
        this.escape(k);
        return yes && no ? BOOLEAN : yes ? V.TRUE : no ? V.FALSE : BOT;
      }
      case 'object': {
        const cls = this.siteCls('object', i.x.node, this.realm.ObjectPrototype);
        cls.keys ??= i.x.keys;
        let n = 0;
        for (const k of i.x.keys) {
          const f = this.field(cls, k);
          if (!f.exists) { this.there(f); for (const r of f.readers) this.push(r); }
          this.write(f, val(n++));
        }
        return objOf(cls);
      }
      case 'array': {
        const cls = this.arrayAt(i.x);
        cls.elem.of = cls;
        if (i.a.length > 8 || !i.a.length || cls.at && cls.at.length !== i.a.length || i.a.some(x => x.x === HOLE)) this.mix(cls);
        if (!cls.changed) cls.at ??= i.a.map((_, n) => { const s = new Slot(`${cls.name}[${n}]`); s.part = cls.elem; return s; });
        for (let n = 0; n < i.a.length; n++) {
          this.write(cls.elem, i.a[n].x === HOLE ? UNDEF : val(n), true);
          if (cls.at) this.write(cls.at[n], val(n));
        }
        // only general arrays know a hole from undefined
        if (i.a.some(x => x.x === HOLE)) this.loosen(cls);
        return objOf(cls);
      }
      case 'regexp': {
        const cls = this.siteCls('regexp', i.x, this.realm.RegExpPrototype);
        cls.source = i.x.regex.pattern;
        cls.flags = [ ...i.x.regex.flags ].sort().join('');
        if (!canMatch(cls.source, cls.flags) || this.root.matches) this.expose(cls);
        const f = this.field(cls, 'lastIndex');
        this.there(f);
        this.write(f, constAV(0));
        return objOf(cls);
      }
      case 'forinkeys': {
        const v = val(0), cls = this.arrayAt(i.x, 'keys');
        if (v.f & O) this.write(cls.elem, STRING);
        if (v.f & S) this.write(cls.elem, STRING);
        for (const o of v.o) {
          if (o.kind !== 'array' && o.kind !== 'object') this.expose(o);
          (o.enumerated ??= new Set()).add(this.now);
          const named = o.kind === 'array' && !o.loose && [ ...o.fields.values() ].some(f => f.exists && f.e !== false && !isPrivate(f.name) && !isSymbolName(f.name));
          if (o.loose || o.kind === 'array') { this.write(cls.elem, STRING); if (!o.loose && (named || this.keysOf(o.proto) === null)) this.expose(o); continue; }
          const keys = this.keysOf(o, [], i.x._own);
          if (keys) for (const k of keys) this.write(cls.elem, constAV(k));
            else { this.loosen(o); this.write(cls.elem, STRING); }
        }
        return objOf(cls);
      }
      case 'forinhas': {
        const v = val(0);
        if (isBot(v) || isBot(val(1))) return BOT;
        for (const o of v.o) (o.enumerated ??= new Set()).add(this.now);
        return v.f & O || v.o.some(o => o.loose || o.kind !== 'object') ? BOOLEAN : V.TRUE;
      }
      case 'rt': return this.helper(c, i, i.a.map(x => c.vals[x.id]));
      case 'intrinsic': {
        const list = i.a.map((_, n) => val(n));
        if (list.some(isBot)) return BOT;
        if (!/^fast/.test(i.x.path)) for (const v of list) this.escape(v);
        const r = i.t ? knownAs(i.t) : this.libraryOp(c, i);
        if (r.f & O) this.unknown();
        return r;
      }
      case 'rawc':
        for (const x of i.a) this.escape(c.vals[x.id]);
        this.unknown();
        for (const x of i.uses) this.push(this.node(c, x));
        return UNDEF;

      case 'class': {
        const f = val(0);
        if (isBot(f)) return BOT;
        if (i.a.length === 1) return f;
        const sup = val(1);
        if (isBot(sup)) return BOT;
        for (const x of f.o) {
          // the same code extends a class it made itself
          const again = this.loops(x, sup.o);
          if (again) { this.loosen(x); this.escape(sup); }
          const p = this.protoOf(x);
          x.protoSlot ??= new Slot('super');
          p.protoSlot ??= new Slot('super.prototype');
          for (const y of [ x, p ]) if (y.leaked) this.looseSlot(y.protoSlot, true); else if (y.loose) this.exposeSlot(y.protoSlot, true);
          let unknown = again || (sup.f & O) !== 0;
          if (!again) {
            if (sup.f & N) this.write(x.protoSlot, this.avOf(this.realm.FunctionPrototype));
            if (sup.f & ~(O | N)) this.throws('TypeError');
            for (const s of sup.o) {
              const q = this.lookup(s, 'prototype');
              // one class can be many made by the same code, what it extends can be another of those
              if (this.loops(x, [ s ]) || this.loops(p, q.o)) { unknown = true; continue; }
              this.write(x.protoSlot, objOf(s, s.single));
              this.write(p.protoSlot, q.f & (ANY.f & ~(O | N)) && !q.o.length ? OBJECT : V.withFlags(q, O));
            }
          }
          if (unknown && !(x.protoSlot.av.f & O)) {
            this.write(x.protoSlot, OBJECT);
            this.write(p.protoSlot, OBJECT);
            for (const y of this.classes) if (y.loose && this.fromUnknown(y)) this.loosen(y);
          }
        }
        return f;
      }
      case 'protoof': {
        let r = BOT;
        for (const x of val(0).o) r = join(r, objOf(this.protoOf(x)));
        return r;
      }
      case 'defprop': this.define(val(0), i.x, val(1), true); return;
      case 'defmethod': this.method(val(0), i.x, val(1)); return;

      case 'await': {
        const v = val(0);
        let r = V.withFlags(v, ~O, []);
        if (v.f & O) { this.unknown(); r = ANY; }
        for (const o of v.o) r = join(r, this.awaited(o));
        return r;
      }
      case 'yield': case 'yieldstar': this.escape(val(0)); this.unknown(); return isBot(val(0)) ? BOT : ANY;
      case 'genstart': return;

      case 'call': {
        const f = val(0);
        if (isBot(f)) return BOT;
        return this.invoke(c, i, f, val(1), i.a.slice(2).map(x => c.vals[x.id]), i.a.slice(2).map(litOf));
      }
      case 'callspread': return this.spreadCall(c, i, val(0), val(1), val(2));
      case 'callm': {
        const o = this.recv(val(0), i);
        if (isBot(o)) return BOT;
        if ((i.x.key === 'then' || i.x.key === 'catch' || i.x.key === 'finally') && (o.f & O || o.o.some(x => !isTyped(x)))) this.promised();
        const args = i.a.slice(1).map(x => c.vals[x.id]);
        if (args.some(isBot)) return BOT;
        let r = BOT;
        if (i.x.key === 'next' && !args.length && !(o.f & ~NIL) && o.o.length && o.o.every(x => x.gives && !x.leaked)) {
          this.node(c, i).outside = true;
          const x = this.siteCls('object', i.x.node, this.realm.ObjectPrototype, 'step');
          this.expose(x);
          this.writeField(this.field(x, 'value'), o.o.reduce((r, y) => join(r, this.read(y.gives)), UNDEF), true);
          this.writeField(this.field(x, 'done'), BOOLEAN, true);
          for (const y of o.o) this.asking(y);
          return objOf(x);
        }
        if (this.given.has(i.x.key) && general(o)) this.giveOut(i.x.key, null, this.realm.global);
        let known = o;
        if (o.f & O) {
          const own = methodOfAny(this, c, i, i.x.key, args);
          if (!this.frozen) this.node(c, i).byName = own !== null;
          r = own ?? this.callUnknown(args);
          this.throws('TypeError');
          for (const x of o.o) if (!isTyped(x)) r = join(r, this.methodOf(c, i, this.lookup(x, i.x.key, c, i), objOf(x, x.single), args, i.x.key));
          known = V.withFlags(o, 0, o.o.filter(isTyped));
        }
        let list = this.methods(c, known, i.x.key, i);
        if (this.mixedMethods(list)) {
          this.giveOut(i.x.key);
          const rest = list.filter(([ v ]) => !v.o.length || !isTyped(v.o[0])), all = rest.map(([ recv, f ]) => this.methodOf(c, i, f, recv, args, i.x.key));
          this.node(c, i).outside = true;
          r = all.reduce((x, y) => join(x, y), r);
          list = list.filter(x => !rest.includes(x));
        }
        for (const [ recv, f ] of list) r = join(r, this.invoke(c, i, f, recv, args, i.a.slice(1).map(litOf)));
        return r;
      }
      case 'new': {
        const f = val(0);
        if (isBot(f)) return BOT;
        const args = i.a.slice(1).map(x => c.vals[x.id]);
        if (args.some(isBot)) return BOT;
        return this.construct(c, i, f, args, i.a.slice(1).map(litOf));
      }
      case 'newspread': {
        const f = val(0), list = val(1);
        if (isBot(f) || isBot(list)) return BOT;
        const e = list.o.reduce((r, x) => join(r, this.read(x.elem)), UNDEF);
        for (const x of f.o) if (x.kind === 'native') this.escape(list);
        this.countless(f, e);
        for (const x of [ ...f.o, ...list.o ]) this.asking(x);
        if (!list.o.every(isTyped)) for (const x of f.o) if (x.kind === 'func') this.expose(x);
        return this.construct(c, i, f, this.manyArgs(f, e), null, true);
      }
      case 'super': case 'superspread': {
        const parent = val(0);
        if (isBot(parent)) return BOT;
        let args = i.a.slice(2).map(x => c.vals[x.id]), given = args;
        if (args.some(isBot)) return BOT;
        if (i.op === 'superspread') {
          if (this.callsAny(parent) || parent.o.some(x => x.kind === 'native')) this.escape(args[0]);
          const e = args[0].o.reduce((r, x) => join(r, this.read(x.elem)), UNDEF);
          this.countless(parent, e);
          args = this.manyArgs(parent, e);
          given = [ e, e ]; // builtins have no parameters to count
        }
        const made = V.withFlags(this.read(c.thisv), O), leak = () => { for (const x of made.o) this.loosen(x); };
        let r = BOT;
        if (this.callsAny(parent)) { this.escape(parent); this.callUnknown(args); leak(); r = made; }
        if (parent.f & ~O) this.throws('TypeError');
        for (const x of parent.o) {
          if (ERRORS.includes(x.native) && made.o.length && !(made.f & O) && made.o.every(known)) {
            const cause = fails(this, given);
            for (const y of made.o) {
              for (const k of [ 'message', 'stack' ]) this.writeField(this.field(y, k), STRING);
              if (given.length > 1) this.writeField(this.field(y, 'cause'), cause);
              this.expose(y);
            }
            r = join(r, made);
            continue;
          }
          if (x.kind === 'native') { this.callUnknown(args); leak(); r = join(r, made); continue; }
          if (x.kind !== 'func' || !x.fn.constructs) { this.throws('TypeError'); continue; }
          const list = i.op === 'superspread' ? val(2) : null;
          if (list && this.now) for (const y of list.o) (y.askers ??= new Set()).add(this.now);
          const general = list && !list.o.every(isTyped);
          if (general) this.expose(x);
          const ret = general ? this.callKnown([ x ], made, args, this.read(c.newt)) : this.invoke(c, i, objOf(x, x.single), made, args, null, this.read(c.newt));
          if (ret.f & ~O) r = join(r, made);
          // it can have its fields already, derived constructors handle that themselves
          if (x.fn.kind !== 'derived') for (const y of ret.o) this.expose(y);
          if (ret.o.length || ret.f & O) r = join(r, V.withFlags(ret, O));
        }
        return r;
      }
    }
    throw new Error('op ' + i.op);
  }

  // the fast version assumes an object, or a string when only those have the method
  recv(v, i, k) { return this.assume ? this.likely(v, i, k) : v; }
  likely(v, i, k) {
    if (!v.o.length || v.f & O || v.o.some(x => x.loose && !x.realm)) return v;
    const method = i.op === 'callm' ? i.x.key : null;
    if (method && v.f & S && v.o.every(x => !this.lookup(x, method).o.length)) return V.withFlags(v, S, []);
    let list = v.o;
    if (k) { if (k.f & NUM) list = v.o.filter(x => x.kind === 'array'); }
      else if (method) list = v.o.filter(x => this.lookup(x, method).o.length);
      else if (!tested(i)) list = v.o.filter(x => this.finds(x, i.x));
    // only typed ones can be told from the rest
    if (!(list.length ? list : v.o).every(isTyped)) return v;
    if (list.length && list.length < v.o.length) return V.withFlags(v, 0, list);
    return v.f & ~NIL ? V.withFlags(v, 0) : v;
  }
  listing(o) { if (this.now && !this.frozen) (o.enumerated ??= new Set()).add(this.now); return true; }
  finds(o, key) {
    if (key === 'length' && (o.kind === 'array' || o.kind === 'func')) return true;
    for (let p = o; p; p = p.proto) if (this.field(p, key).exists || p.anything) return true;
    return false;
  }

  memSlot(c, b) {
    let s = c.mem.get(b);
    if (!s) {
      c.mem.set(b, s = new Slot(b.name));
      if (b.kind !== 'param' && b.kind !== 'catch') s.av = UNDEF;
      s.starts = s.av;
    }
    return s;
  }

  throws(name) { this.write(this.thrown, objOf(this.errorCls(name))); }
  unknown() { this.write(this.thrown, ANY); }
  callUnknown(args) {
    for (const x of args) {
      this.escape(x);
      if (x.f === ARGS && !this.frozen) for (const s of this.now.c.args) this.escape(this.read(s));
    }
    this.unknown();
    return ANY;
  }

  constructed(x, at, i) {
    const f = this.field(x, 'prototype'), p = this.read(f);
    const none = p.f && !(p.f & O) && !p.o.length;
    if ((none || p.f === 0 && p.o.length === 1) && !(f.loose && !f.keep)) {
      const q = none ? this.ObjectPrototype : p.o[0];
      const own = this.split?.has(maker(x)) ? this.placed(x, q, at, i) : null;
      if (own) return own;
      if (p.inst instanceof HObj && q.single === p.inst) {
        const c = this.instanceOf(p.inst);
        c.alloc = true;
        return c;
      }
      const c = this.keyed('new ' + q.id + 'r', () => this.newCls('object', q, x.fn.name || 'object'));
      c.alloc = c.ctor = true;
      c.owner = q;
      return c;
    }
    const c = this.keyed('new of ' + x.id, () => {
      const c = this.newCls('object', null, x.fn.name || 'object');
      c.protoSlot = f;
      c.owner = x;
      return c;
    });
    c.alloc = c.ctor = true;
    if (f.loose && !f.keep || p.f & ~O) this.loosen(c); else if (f.loose) this.expose(c);
    return c;
  }
  // null when there are too many
  placed(x, q, c, i) {
    const site = `${c.fn.id} ${i.id}`;
    let ctx = this.context(c), depth = 0;
    // the same kind made at the same place inside itself is one
    for (let p = ctx; p; p = p.ctx, depth++) if (p.site === site && p.by === x) return p;
    if (depth > 4) ctx = null;
    const key = `new ${q.id} at ${site}${ctx ? ' in ' + ctx.id : ''}`;
    let k = this.byKey.get(key);
    if (k) return k;
    const n = this.contexts.get(maker(x)) ?? 0;
    if (n >= CONTEXTS || this.frozen) return null;
    this.contexts.set(maker(x), n + 1);
    k = this.keyed(key, () => this.newCls('object', q, x.fn.name || 'object'));
    k.alloc = k.ctor = true;
    k.site = site;
    k.by = x;
    k.ctx = ctx;
    if (!q.single) k.owner = q;
    return k;
  }
  construct(c, i, f, args, lits, many = false) {
    let r = BOT;
    const natives = !(f.f & O) && f.o.length > 1 && f.o.every(x => x.kind === 'native' && x.native !== '*');
    if (natives) for (const x of f.o) r = join(r, generalCall(this, c, i, x.native, UNDEF, args, true));
      else if (f.f & O || f.o.filter(x => !isTyped(x)).length > 1 || many && f.o.some(x => x.kind === 'func' && !isTyped(x))) {
        const rest = f.o.filter(x => !isTyped(x));
        if (f.f & O || !rest.every(x => x.kind === 'func')) { this.escape(f); this.callUnknown(args); r = OBJECT; }
          else for (const x of rest) if (x.fn.constructs) {
            const cls = this.constructed(x, c, i);
            this.expose(cls);
            const ret = this.callKnown([ x ], objOf(cls), args, objOf(x));
            r = join(r, objOf(cls));
            if (ret.o.length || ret.f & O) r = join(r, V.withFlags(ret, O));
          } else this.throws('TypeError');
      }
    if (f.f & ~O) this.throws('TypeError');
    if (!natives) for (const x of r !== BOT ? f.o.filter(isTyped) : f.o) {
      if (x.kind === 'native') { r = join(r, many ? (this.callUnknown(args), OBJECT) : this.native(c, i, x.native, UNDEF, args, true)); continue; }
      if (x.kind === 'host') { r = join(r, OBJECT); this.callUnknown([ objOf(x), ...args ]); continue; }
      if (x.kind !== 'func' || !x.fn.constructs) { this.throws('TypeError'); continue; }
      const cls = this.constructed(x, c, i);
      const ret = this.invoke(c, i, objOf(x, x.single), objOf(cls), args, lits, objOf(x, x.single));
      if (ret.f & ~O) r = join(r, objOf(cls));
      if (ret.o.length || ret.f & O) r = join(r, V.withFlags(ret, O));
    }
    return r;
  }
  // null when unknown, SOME when another of the class can be one
  isInstance(o, f) {
    if (f.f & O || o.leaked && o.kind === 'object' || f.o.some(x => this.has(x, this.HAS_INSTANCE))) return null;
    let any;
    for (const x of f.o) {
      if (x.kind !== 'func' && x.kind !== 'native') return null;
      const s = this.field(x, 'prototype'), p = this.read(s);
      if (p.f || p.o.length !== 1 || s.absent || s.loose && !s.keep) return null;
      const r = this.inherits(o, p.o[0]);
      if (r === null || any !== undefined && any !== r) return null;
      any = r;
    }
    return any ?? null;
  }
  inherits(o, target) {
    if (!o.realm) this.asking(o);
    const list = this.protosOf(o);
    if (list === null) return null;
    if (o.protoSlot && (!list.length || o.protoSlot.av.f & N)) return null;
    let any;
    for (const p of list) {
      const r = p === target ? target.single ? true : SOME : this.inherits(p, target);
      if (r === null || any !== undefined && any !== r) return null;
      any = r;
    }
    return any ?? false;
  }
  // null when it depends
  contains(o, key) {
    const f = this.field(o, key);
    this.read(f);
    if (o.leaked && !o.realm || (o.kind === 'array' || o.kind === 'func') && (key === 'length' || key === 'name')) return null;
    if (f.exists) return f.absent ? null : true;
    if (o.realm && (o.single?.unknown?.has(key) || isSymbolName(key) && o.single?.ownSymbols?.has(key))) return o.deleted ? null : true;
    if (o.realm && isSymbolName(key) && !o.single?.ownSymbols) return null;
    if (o === this.global && this.realm.globals.has(key) && !o.deleted?.has(key)) return true;
    if (o === this.global && this.realm.lacks(key)) return null;
    if (this.wild(o, key)) return null;
    if (o.realm) this.asking(o);
    if (o.realm && (o.anyName || !isBot(this.read(this.nameSlot(key))))) return null;
    const list = this.protosOf(o);
    if (list === null) return null;
    let any;
    for (const p of list) {
      const r = this.contains(p, key);
      if (r === null || any !== undefined && any !== r) return null;
      any = r;
    }
    return any ?? false;
  }
  numbers(k) { return (k.f & NUM) !== 0 && !(k.f & ~(NUM | NZ)) && !k.o.length; }
  // enumerable keys, own then inherited. null when unknown
  keysOf(o, out = [], own = false, hidden = new Set()) {
    this.anyKey(o);
    if (o === this.watched) throw SHARED;
    const from = out.length;
    const hides = k => out.includes(k) || hidden.has(k) || isPrivate(k) || isSymbolName(k);
    for (const x of o.insts) for (const [ k, q ] of x.props) if ((q.e || own === 'all') && !hides(k)) { if (q.at) return null; out.push(k); }
    if (o.keys) for (const k of o.keys) if (!hides(k)) out.push(k);
    for (const [ k, f ] of o.fields) if (f.exists && (f.e || own === 'all') && !hides(k)) {
      if (o.realm && f.absent) { o.listed = true; (o.enumerated ??= new Set()).add(this.now); return null; }
      out.push(k);
    }
    const more = out.splice(from), at = k => /^(0|[1-9]\d{0,9})$/.test(k) && +k < 4294967295;
    out.push(...more.filter(at).sort((x, y) => x - y), ...more.filter(k => !at(k)));
    if (this.now) (o.enumerated ??= new Set()).add(this.now);
    o.listed = true;
    if (o.realm) this.asking(o);
    if (o.realm ? o.anyName : o.loose) return null;
    if (own) return out;
    const list = this.protosOf(o);
    if (list === null) return null;
    // what is not enumerable hides inherited ones too
    for (const [ k, f ] of o.fields) if (f.exists && !f.e) hidden.add(k);
    for (const p of list) if (!this.keysOf(p, out, false, hidden)) return null;
    return out;
  }

  primitiveProto(f) {
    const out = [];
    if (f & S) out.push(this.clsOf(this.realm.StringPrototype));
    if (f & NUM) out.push(this.clsOf(this.realm.NumberPrototype));
    if (f & BOOL) out.push(this.clsOf(this.realm.BooleanPrototype));
    if (f & BIG) out.push(this.clsOf(this.realm.BigIntPrototype));
    if (f & SYM) out.push(this.clsOf(this.realm.SymbolPrototype));
    return out;
  }
  givesSelf(o) {
    if (o.kind !== 'func' || o.leaked) return false;
    for (let p = o; p; p = p.proto) {
      if (p.realm) return !!p.single?.ownSymbols?.has(this.SPECIES);
      if (p.protoSlot || this.field(p, this.SPECIES).exists) return false;
    }
    return false;
  }
  redefined(o, key, v) {
    const f = this.field(o, key);
    if (!f.exists) f.late = true;
    this.writeField(f, v, true);
  }
  // recv: what getters are called on
  lookup(o, key, c = null, i = null, recv = o) {
    if (o.moved) { this.unknown(); return ANY; }
    if (key === 'length') {
      if (o.kind === 'array') return o.leaked ? this.read(this.lengths) : LENGTH;
    }
    if (o.kind === 'func' && (key === 'name' || key === 'length')) {
      const f = this.field(o, key), own = key === 'name' ? STRING : constAV(o.fn.length);
      this.read(f);
      if (!f.exists) return own;
      if (f.late) return join(own, this.find(o, o, key, c, i, recv));
    }
    if (key === '__proto__') { this.loosen(o); return ANY; }
    if (o.match && !o.leaked && (key === 'index' || key === 'input')) { o.asked = true; return key === 'index' ? LENGTH : STRING; }
    if (o.match && isTyped(o)) {
      if (key === 'groups' && !o.named && this.now) (o.unnamed ??= new Set()).add(this.now);
      if (key === 'indices' || key === 'groups' && !o.named) return UNDEF;
      if (key === 'groups') this.expose(o);
    }
    if (o.gives) { this.loosen(o); this.unknown(); return ANY; }
    if (key === this.SPECIES && this.givesSelf(o)) return objOf(o, o.single);
    if (o.kind === 'regexp') this.asking(o);
    if (o.kind === 'regexp' && !o.leaked && (key === 'source' || key === 'flags' || FLAGS[key])) {
      const e = o.single ?? o;
      if (e.source === undefined) return FLAGS[key] ? BOOLEAN : STRING;
      return constAV(FLAGS[key] ? e.flags.includes(FLAGS[key]) : key === 'source' ? e.source : e.flags);
    }
    if (o.kind === 'native' && (key === 'name' || key === 'length')) { const f = this.field(o, key); this.read(f); if (!f.exists) return key === 'name' ? STRING : V.NUMBER; }
    if (o.bound && !o.leaked && (key === 'name' || key === 'length') && !this.field(o, key).exists) return key === 'name' ? STRING : V.NUMBER;
    return this.find(o, o, key, c, i, recv);
  }
  find(o, p, key, c, i, recv) {
    if (key === 'length' && p === o && p.kind === 'host' && p.type in V.ELEMENTS) return LENGTH;
    if (key === 'size' && p === o && p.kind === 'host' && (p.type === 'Map' || p.type === 'Set')) return LENGTH;
    const f = this.field(p, key);
    let r = this.read(f);
    if (p === o && this.inExtra(p, key)) return join(join(r, this.read(p.extra)), UNDEF);
    if (p.loose && p !== o && !p.realm && !o.realm) this.expose(o);
    if (p.realm) this.asking(p);
    if (p.loose && (p.realm || p.leaked)) {
      // a name only known at runtime can have been this one
      const any = p.anyName && (!f.exists || f.redefined);
      if (p.realm && p !== this.global && !p.leaked) {
        // logging is often wrapped method by method
        if (p.single === this.realm.globals.get('console') && !isBot(this.wildAt(key))) return ANY;
        if (any || !f.exists && p === o && p.kind !== 'object') { const v = this.wildAt(key); if (any || !isBot(v)) r = join(join(r, v), UNDEF); }
      } else if (p.realm) {
        // the language's methods are taken not to be replaced without naming them
        const n = any || !f.exists && p === o ? join(this.read(this.nameSlot(key)), this.wildAt(key)) : this.read(this.nameSlot(key));
        if (!f.exists && !isBot(n)) r = join(n, UNDEF);
          else r = join(r, n);
      } else {
        if (p === o && p.kind !== 'object' && p.proto?.realm && !p.protoSlot && !f.exists) {
          const q = this.find(o, p.proto, key, c, i, recv);
          if (q.o.length === 1 && q.f === 0 && q.o[0].kind === 'native') return join(q, this.read(this.nameSlot(key)));
        }
        this.unknown();
        return ANY;
      }
    }
    if (p === this.global && !f.exists) {
      const g = this.realm.globals;
      if (g.has(key)) return this.avOf(g.get(key));
      if (this.realm.lacks(key)) return ANY;
    }
    if (p.realm && !f.exists && isSymbolName(key) && (!p.single?.ownSymbols || p.single.ownSymbols.has(key))) return ANY;
    if (p.single?.unknown?.has(key)) return f.exists && !f.accessor ? join(ANY, r) : ANY;
    if (f.exists) {
      if (f.accessor) {
        const g = this.read(f.getter);
        if (!c) r = ANY;
          else r = join(r, isBot(g) ? UNDEF : recv.loose && known(recv) ? this.callBack(g, objOf(recv, recv.single), []) : this.invoke(c, i, g, objOf(recv, recv.single), []));
      }
      if (!f.absent) return r;
    } else r = p.loose && p.realm ? r : this.wild(p, key) ? this.read(p.extra) : BOT;
    if (p.anyAccess && this.wild(p, key)) { const g = this.read(p.anyAccess.getter); if (!isBot(g)) r = join(r, this.callBack(g, objOf(recv, recv.single), [])); }
    const list = this.protosOf(p);
    if (list === null) { this.unknown(); return ANY; }
    if (p.protoSlot && !list.length) return p.protoSlot.av.f & N ? join(r, UNDEF) : r;
    let up = list.length ? BOT : UNDEF;
    for (const q of list) up = join(up, this.find(o, q, key, c, i, recv));
    if (p.protoSlot && p.protoSlot.av.f & N) up = join(up, UNDEF);
    return join(r, up);
  }
  // key: null for any
  wildAt(key) {
    let r = this.read(this.wildNames);
    for (const k of key === null ? [ '' ] : NUMBERED_NAME.test(key) ? [ key, '1' ] : [ key ]) r = join(r, this.read(this.wildSlot(k)));
    return r;
  }
  wildSlot(key) {
    let s = this.wilds.get(key);
    if (!s) this.wilds.set(key, s = new Slot('realm.' + key));
    return s;
  }
  giveWild(k, v) {
    const n = constOf(k);
    this.write(typeof n?.v === 'string' ? this.wildSlot(n.v) : V.numberedKey(k) ? this.wildSlot('1') : this.wildNames, v);
    this.write(this.wildSlot(''), v);
  }
  anything(key = null) { return join(ANY, this.inRuntime() ? this.read(this.wildSeen) : this.wildAt(key)); }
  inRuntime() { return this.it.runtime.has(this.now?.c.fn.unit); }
  // runtime modules only see objects passed to them
  seeWild(x) {
    if (x) this.wildOn.add(x);
    const { av } = this.wildSlot('');
    if (isBot(av)) return;
    const seen = x => x.leaked || [ ...x.single?.props.values() ?? [] ].some(p => this.byObj.get(p.v)?.leaked);
    if ([ ...this.wildOn ].some(seen)) this.write(this.wildSeen, av);
  }
  getProp(c, i, o, key) {
    if (this.given.has(key) && general(o)) this.giveOut(key, null, this.realm.global);
    let r = BOT;
    if (o.f & O) { this.unknown(); r = this.anything(key); }
    if (o.f & ARGS) r = join(r, c.argcs ? LENGTH : constAV(c.argc));
    if (o.f & S && key === 'length') {
      if (o.s) for (const s of o.s) r = join(r, constAV(s.length));
        else r = join(r, LENGTH);
      if (o.f & (NUM | BOOL | BIG | SYM)) r = join(r, UNDEF);
    } else for (const p of this.primitiveProto(o.f)) r = join(r, this.lookup(p, key));
    if (o.f & NIL) this.throws('TypeError');
    if (isPrivate(key)) {
      if (o.f) this.throws('TypeError');
      for (const x of o.o) if (this.owns(x, key)) r = join(r, this.lookup(x, key, c, i)); else this.throws('TypeError');
      return r;
    }
    for (const x of o.o) r = join(r, this.lookup(x, key, c, i));
    return r;
  }
  owns(x, key) {
    const f = this.field(x, key);
    this.read(f);
    return f.exists || x.leaked;
  }
  setProp(c, i, o, key, v) {
    if (isBot(v)) return;
    if (isPrivate(key)) {
      this.throws('TypeError');
      const list = o.o.filter(x => this.owns(x, key));
      if (list.length < o.o.length) o = V.withFlags(o, -1, list);
    }
    if (o.f & NIL) this.throws('TypeError');
    if (o.f & O) { this.escape(v); this.writeName(key, v); this.unknown(); if (key === 'length') this.long(v); }
    if (o.f & (S | NUM | BOOL | BIG | SYM)) this.throws('TypeError');
    for (const x of o.o) if (x.kind === 'host' && !x.realm) this.loosen(x);
    for (const x of o.o) {
      if (x.kind === 'array' && key === 'length' && (v.f & ~(NUM | NZ) || v.o.length)) this.loosen(x);
      if (x.kind === 'array' && key === 'length') {
        this.stretch(x, v);
        x.resized = true; this.write(x.elem, UNDEF); this.escape(v); continue; }
      if (key === '__proto__') this.loosen(x);
      if (this.now && x.enumerated && !this.field(x, key).exists) for (const n of x.enumerated) this.push(n);
      if (x.loose && !x.realm && !known(x)) {
        const f = this.field(x, key);
        if (!f.exists && x.kind !== 'object') { this.there(f); for (const r of f.readers) this.push(r); }
        this.escape(v);
        this.unknown();
        continue;
      }
      if (x.native === '*') { this.setNative(v, constAV(key)); continue; }
      const own = this.field(x, key);
      this.read(own);
      if (own.accessor) { this.callSetter(c, i, own, x, v); continue; }
      if (x.anyAccess && this.wild(x, key)) { const f = this.read(x.anyAccess.setter); if (!isBot(f)) this.callBack(f, objOf(x, x.single), [ v ]); }
      if (x.loose) this.throws('TypeError');
      if (own.ro) { this.readOnly(x); if (x.realm && !own.redefined) continue; } // it can be written before that
      if (!own.exists || own.absent) {
        const set = this.setterFor(x, key);
        if (set === null) { this.loosen(x); this.escape(v); continue; }
        if (set) {
          this.callSetter(c, i, set, x, v);
          if (!own.exists && !set.maybe) continue;
        }
      }
      if (x.realm) this.escape(v);
      this.writeField(own, v);
      if (x.kind === 'array') {
        x.anyName = true;
        this.write(x.extra, v);
        if (key === 'constructor') { this.escape(v); this.loosen(x); }
      }
    }
  }
  readOnly(x) {
    this.throws('TypeError');
    if (!x.realm) this.expose(x);
  }
  callSetter(c, i, f, x, v) {
    const s = this.read(f.setter);
    if (isBot(s)) this.throws('TypeError'); else if (x.loose && known(x)) this.callBack(s, objOf(x, x.single), [ v ]); else this.invoke(c, i, s, objOf(x, x.single), [ v ]);
  }
  // false for none, null when unknown
  setterFor(x, key, seen = new Set()) {
    // a class can stand for several objects of one chain
    if (seen.has(x)) return false;
    seen.add(x);
    const list = this.protosOf(x);
    if (list === null) return null;
    let any = false;
    const before = this.fixedSeen;
    for (const p of list) {
      const f = this.field(p, key);
      this.read(f);
      if (p.loose && !p.realm && !known(p)) return null;
      if (f.ro) this.fixedSeen++;
      const r = f.accessor ? f : p.anyAccess && this.wild(p, key) ? p.anyAccess : f.exists && !f.absent ? false : this.setterFor(p, key, seen);
      if (r === null) return null;
      if (r) any = r;
    }
    if (this.fixedSeen !== before) this.readOnly(x);
    return any;
  }
  define(o, key, v, e) {
    if (isBot(v)) return;
    if (o.f & O) { this.escape(v); this.writeName(key, v); }
    for (const x of o.o) {
      if (x.kind === 'array' && key === 'length' || x.loose && !x.realm && !known(x)) { this.loosen(x); this.escape(v); continue; }
      if (this.now && x.enumerated && !this.field(x, key).exists) for (const n of x.enumerated) this.push(n);
      if (x.loose) this.throws('TypeError'); else this.asking(x);
      const f = this.field(x, key);
      if (!f.exists) f.e = e;
      if (x.realm) this.escape(v);
      this.writeField(f, v, x.kind === 'object');
    }
  }
  method(o, { key, kind, e }, fn) {
    if (kind !== 'get' && kind !== 'set') return this.define(o, key, fn, e);
    if (o.f & O) this.escape(fn);
    for (const x of o.o) {
      const f = this.field(x, key);
      this.accessor(f);
      if (!f.exists) { this.there(f); f.e = e; for (const r of f.readers) this.push(r); }
      this.write(kind === 'get' ? f.getter : f.setter, fn);
    }
  }
  // [ this, function ] for each kind of receiver
  gotten(x, key, seen = new Set()) {
    if (seen.has(x)) return false;
    seen.add(x);
    const f = this.field(x, key);
    return f.accessor || !(f.exists && !f.absent) && (this.protosOf(x) ?? EMPTY).some(p => this.gotten(p, key, seen));
  }
  methods(c, o, key, i = null) {
    const out = [];
    if (o.f & NIL) this.throws('TypeError');
    if (o.f & S) out.push([ V.withFlags(o, S, []), this.lookup(this.clsOf(this.realm.StringPrototype), key) ]);
    if (o.f & NUM) out.push([ V.withFlags(o, NUM | NZ, []), this.lookup(this.clsOf(this.realm.NumberPrototype), key) ]);
    if (o.f & BOOL) out.push([ V.withFlags(o, BOOL, []), this.lookup(this.clsOf(this.realm.BooleanPrototype), key) ]);
    if (o.f & BIG) out.push([ V.BIGINT, this.lookup(this.clsOf(this.realm.BigIntPrototype), key) ]);
    if (o.f & SYM) out.push([ V.SYMBOL, this.lookup(this.clsOf(this.realm.SymbolPrototype), key) ]);
    let recv = BOT, f = BOT;
    for (const x of o.o) {
      let m = x.gives && key === 'next' ? ANY : this.lookup(x, key, i && c, i);
      if (x.loose && known(x) && !(m.f & O) && this.gotten(x, key)) m = join(m, OBJECT);
      if (x.loose && known(x)) { recv = join(recv, objOf(x, o.inst)); f = join(f, m); } else out.push([ objOf(x, o.inst), m ]);
    }
    if (recv.o.length) out.push([ recv, f ]);
    return out;
  }

  // more than one function for a kind of value is left to general code
  mixedMethods(list) {
    list = list.filter(([ v ]) => !v.o.length || !isTyped(v.o[0]));
    if (list.length === 1 && list[0][0].o.length && known(list[0][0].o[0]) && !(list[0][1].f & O) && list[0][1].o.every(x => x.kind === 'func')) return false;
    if (list.some(([ , f ]) => !isBot(f) && !V.constOf(f) && (!V.isStatic(f) || f.o.length !== 1 || f.o[0].native === '*'))) return true;
    return list.some(([ v ]) => v.o.length || v.f & (BIG | SYM)) && list.some(([ , f ]) => f.o[0] !== list[0][1].o[0]);
  }

  keyOf(c, i, k) {
    if (k.f & O) this.unknown();
    let r = k.f & O ? new AV(k.f & ~O | S | SYM, k.lo, k.hi) : V.withFlags(k, -1, []);
    if (!k.o.length) return r;
    for (const o of k.o) r = join(r, this.toPrim(c, i, o, 'string'));
    return r;
  }
  getElem(c, i, o, k, sure = false) {
    if (isBot(k) || isBot(o)) return BOT;
    k = this.keyOf(c, i, k);
    if (isBot(k)) return BOT;
    this.anySymbol(o, k);
    if (!constOf(k)) for (const x of o.o) if (x.kind !== 'array') this.anyKey(x);
    let r = BOT;
    if (o.f & O) { this.escape(k); this.unknown(); r = this.anything(); }
    if (this.given.size && (k.f & (S | O) || k.o.length) && (o.f & (O | S) || o.o.some(x => !isTyped(x)))) {
      const names = this.keyStrings(k), from = this.holders(o);
      if (!names) r = join(r, this.askedFrom(c, from)); else for (const s of names) r = join(r, this.givenAs(s, from ?? this.elsewhere));
    }
    if (o.f & NIL) this.throws('TypeError');
    const numeric = k.f & (NUM | U), other = k.f & (O | SYM | BIG) || k.o.length, named = k.f & ~(NUM | NZ) || k.o.length;
    if (o.f & ARGS) {
      if (k.f & ~(I | D | NAN | NZ) || k.o.length) return ANY;
      c.args.forEach((s, n) => { if (n < c.argc && n >= k.lo && n <= k.hi) r = join(r, this.read(s)); });
      if (k.f & (D | NAN) || k.lo < 0 || k.hi >= c.argc) r = join(r, UNDEF);
    }
    if (o.f & S) {
      r = join(r, join(numeric || k.f & S || other ? STRING : BOT, UNDEF));
      if (named & ~U) r = join(r, LENGTH);
    }
    if (o.f & (NUM | BOOL | BIG | SYM)) r = join(r, UNDEF);
    if (named & ~U) for (const p of this.primitiveProto(o.f)) r = join(r, this.anyProp(p, k));
    for (const x of o.o) {
      if (x.kind === 'array') {
        const own = numeric ? this.nth(x, k) : null;
        if (own) r = join(r, own); else if (numeric) r = join(r, sure && !x.loose ? this.read(x.elem) : join(this.read(x.elem), this.gapOf()));
        if (named) r = join(r, join(this.read(x.extra), UNDEF));
        if (other || k.f & S && !(k.s && k.s.every(s => !/^\d/.test(s)))) { this.escape(k); r = join(r, this.anyProp(x, k)); }
          else if (k.f & S) for (const s of k.s) r = join(r, this.lookup(x, s, c, i));
        continue;
      }
      if (x.kind === 'host' && x.type in V.ELEMENTS && !(k.f & ~(NUM | NZ | U)) && !k.o.length) { r = join(r, join(V.ELEMENTS[x.type].av, UNDEF)); continue; }
      if (x.loose && !x.realm && !known(x)) { this.escape(k); this.unknown(); r = join(r, ANY); continue; }
      const numbered = this.indexes(x, k), names = numbered === null && this.keyStrings(k);
      if (names === null) { this.escape(k); r = join(r, this.anyProp(x, k)); continue; }
      if (numbered) {
        r = join(r, UNDEF);
        for (const n of numbered) r = join(r, this.lookup(x, n, c, i));
        for (let p = x; p; p = p.proto) if (p.extra) r = join(r, this.read(p.extra));
        if (!(named & ~U)) continue;
      }
      const more = names || this.keyStrings(V.without(k, NUM | NZ));
      if (more === null) { this.escape(k); r = join(r, this.anyProp(x, k)); continue; }
      for (const s of more) {
        r = join(r, this.lookup(x, s, c, i));
        if (this.it.late.has(s)) r = join(r, this.avOf(this.it.late.get(s)));
      }
    }
    return r;
  }
  // an unknown symbol can name any symbol property
  anySymbol(o, k) {
    if (k.f & (SYM | O)) for (const x of o.o) for (let p = x; p && !p.realm && !p.symbolRead; p = p.proto) {
      p.symbolRead = true;
      if (p.symbols) this.expose(p);
    }
  }
  anyProp(x, k) {
    let r = UNDEF;
    const numbered = k !== null && (k.f & S) !== 0 && V.numberedKey(k);
    const seen = new Set(), visit = p => {
      if (seen.has(p) || r.f & O) return;
      seen.add(p);
      if (this.now) (p.enumerated ??= new Set()).add(this.now);
      if (p.realm) {
        if (!numbered) r = join(r, objOf(this.keyed('some native', () => { const c = this.newCls('native', this.clsOf(this.realm.FunctionPrototype), 'native'); c.native = '*'; c.realm = c.loose = true; return c; })));
        if (!numbered && p === x) for (const { v } of p.single?.props.values() ?? []) if (!(v instanceof HObj)) r = join(r, constAV(v)); else if (!v.native) r = join(r, OBJECT);
        if (!p.added) {
          p.added = new Slot(p.name + '[*]');
          for (const f of p.fields.values()) if (f.runtime) p.added.av = join(p.added.av, f.av);
        }
        r = join(r, this.read(p.added));
        if (p.leaked || p === this.global) r = join(r, this.read(this.nameSlot('*')));
        const wild = this.wildAt(null);
        if (p.anyName || p.kind !== 'object' || !this.inRuntime()) r = join(r, wild);
        if (!numbered && !this.wildOn.has(p)) this.seeWild(p);
      } else if (p.loose && !known(p)) { r = this.anything(); return; }
      if (p.kind === 'array') r = join(r, join(join(this.read(p.elem), this.read(p.extra)), numbered ? BOT : this.read(this.lengths)));
        else if (p.extra) r = join(r, this.read(p.extra));
      if (p.kind === 'func' && !numbered) r = join(r, join(STRING, LENGTH));
      if (!p.realm) {
        this.ownFields(p);
        for (const f of p.fields.values()) if (f.exists && (!numbered || NUMBERED_NAME.test(f.name))) r = join(r, f.accessor ? ANY : this.read(f));
      }
      const list = this.protosOf(p);
      if (list === null) r = ANY; else for (const q of list) visit(q);
    };
    visit(x);
    if (r === ANY) this.unknown();
    return r;
  }
  // numbered properties a key can be, null for other keys
  indexes(x, k) {
    if (!(k.f & NUM) || constOf(V.withFlags(k, NUM | NZ, [])) || x.protoSlot) return null;
    const out = new Set();
    for (let p = x; p; p = p.proto) {
      if (p.instsSeen !== p.insts.length) {
        p.instsSeen = p.insts.length;
        p.instNames = [];
        for (const o of p.insts) for (const n of o.props.keys()) if (typeof n === 'string' && isDigit(n.charCodeAt(0))) p.instNames.push(n);
      }
      for (const n of p.instNames) out.add(n);
      if (p.digits) for (const f of p.digits) if (f.exists) out.add(f.name);
      if (this.now) (p.numbered ??= new Set()).add(this.now);
    }
    return [ ...out ];
  }
  // past what there is room for, left to the runtime
  stretch(x, k) {
    if (!(k.f & NUM) || k.lo <= V.MAX_LENGTH) return;
    this.loosen(x);
    this.long(k);
  }
  long(k) { if (k.f & NUM && k.lo > V.MAX_LENGTH && k.hi < 2 ** 32) this.write(this.lengths, V.int(0, 2 ** 32 - 1)); }
  inExtra(x, key) {
    return x.kind === 'array' && isTyped(x) && !this.field(x, key).exists && !isBot(this.read(x.extra)) && (x.anyText || /^(true|false|null|undefined|NaN|-|Infinity)/.test(key)) &&
      !isSymbolName(key) && ![ this.realm.ArrayPrototype, this.realm.ObjectPrototype ].some(x => x.props.has(key));
  }
  // null for any
  named(x) { return isTyped(x) && (x.kind === 'array' || !x.protoSlot && (x.kind === 'object' && x.ctor === true || x.kind === 'func')); }
  wild(x, key) { return x.extra !== null && x.kind !== 'array' && !(x.kind === 'func' && key === 'prototype') && (x.anyName || NUMBERED_NAME.test(key)); }
  anyAccessor(x, get, set) {
    this.expose(x);
    if (!x.anyAccess) {
      x.anyAccess = { getter: new Slot(x.name + '[get ?]'), setter: new Slot(x.name + '[set ?]'), maybe: true };
      for (const n of x.askers ?? []) this.push(n);
      for (const f of x.fields.values()) for (const n of f.readers) this.push(n);
      for (const s of [ x.anyAccess.getter, x.anyAccess.setter ]) { s.loose = s.keep = s.deep = true; s.leaked = x.leaked; }
    }
    this.setAny(x, UNDEF, STRING);
    this.write(x.anyAccess.getter, get);
    this.write(x.anyAccess.setter, set);
  }
  setAny(x, v, k) {
    if (x.loose) this.throws('TypeError'); else this.asking(x);
    if (x.kind === 'array') {
      if (!x.anyText) { x.anyText = true; for (const n of x.extra.readers) this.push(n); }
      this.write(x.elem, join(v, UNDEF)); this.write(x.extra, v);
      return;
    }
    for (let p = x; p; p = p.proto) { if (!p.realm) this.asking(p); if (p.anyAccess) { const f = this.read(p.anyAccess.setter); if (!isBot(f)) this.callBack(f, objOf(x, x.single), [ v ]); } }
    // the first version already handles the known names
    if (this.frozen && !x.extra) return;
    for (let p = x; p; p = p.proto) for (const f of p.fields.values()) if (f.accessor) { this.loosen(x); this.escape(v); return; }
    const named = !V.numberedKey(k);
    if (k.f & (SYM | O)) x.anySymbol = true;
    if (!x.extra || named && !x.anyName) {
      if (!x.extra) {
        x.extra = new Slot(x.name + '[?]');
        x.extra.cls = x;
        for (const n of x.numbered ?? []) this.push(n);
      }
      x.anyName = named;
      if (x.enumerated) for (const n of x.enumerated) this.push(n);
      for (const f of x.fields.values()) for (const n of f.readers) this.push(n);
    }
    this.write(x.extra, v);
    // prototype of functions stays as it is
    for (const f of x.fields.values()) if (f.exists && this.wild(x, f.name)) this.write(f, v);
  }
  namesOf(x, k) {
    for (let p = x; p; p = p.proto) if (p.extra && !constOf(k)) return null;
    const numbered = this.indexes(x, k), out = this.keyStrings(numbered === null ? k : V.without(k, NUM | NZ));
    return out && numbered ? [ ...numbered, ...out ] : out;
  }
  keyStrings(k) {
    if (k.f & (O | SYM | BIG) || k.o.length && !(k.f & NUM)) return null;
    const out = k.f & S && k.s ? k.s.slice() : [];
    if (k.f & S && !k.s) return null;
    if (k.f & NUM) {
      const v = constOf(V.withFlags(k, NUM | NZ, []));
      if (!v) return null;
      out.push(String(v.v));
    }
    if (k.f & U) out.push('undefined');
    if (k.f & N) out.push('null');
    if (k.f & T) out.push('true');
    if (k.f & F) out.push('false');
    return out;
  }
  copies(i) {
    if (i.op !== 'setelem') return false;
    const seen = new Set(), from = x => {
      if (seen.has(x)) return true;
      seen.add(x);
      return x.op === 'phi' ? x.a.every(from) : x.op === 'refine' ? from(x.a[0]) : x.op === 'const' || x.op === 'getelem' && x.a[1] === i.a[1];
    };
    return from(i.a[2]);
  }
  // to[k] = from[k]: what is read there when every way to the value uses the same key
  sameKey(c, i) {
    const k = i.a[1], from = [], seen = new Set();
    if (constOf(c.vals[k.id])) return null;
    let rest = BOT;
    const visit = x => {
      if (seen.has(x)) return true;
      seen.add(x);
      if (x.op === 'phi') return x.a.every((y, n) => !c.edges[x.b.first + n] || visit(y));
      if (x.op === 'refine' && x.a[0].op !== 'getelem') return visit(x.a[0]);
      if (x.op === 'getelem' && x.a[1] === k) {
        const o = c.vals[x.a[0].id];
        if (o.f & ~NIL || !o.o.every(y => known(y) && y.kind === 'object')) return false;
        from.push(...o.o);
        return true;
      }
      if (x.op !== 'const') return false;
      rest = join(rest, c.vals[x.id]);
      return true;
    };
    return visit(i.a[2]) && from.length ? { from, rest } : null;
  }
  listedIn(c, k, from) {
    while (k.op === 'refine') k = k.a[0];
    if (k.op !== 'getelem' || k.a[0].op !== 'forinkeys') return false;
    const v = c.vals[k.a[0].a[0].id];
    return !(v.f & (O | S)) && v.o.every(x => from.includes(x));
  }
  copyNames(c, i, o, k, { from, rest }) {
    const to = o.o, list = this.keyStrings(k);
    if (o.f & ~NIL || !to.every(x => known(x) && x.kind === 'object')) return this.setElem(c, i, o, k, c.vals[i.a[2].id]);
    const names = new Set(list ?? []);
    for (const x of from) {
      (x.enumerated ??= new Set()).add(this.now);
      for (const y of x.insts) for (const n of y.props.keys()) this.field(x, n);
      if (!list) for (let p = x; p; p = p.proto) for (const f of p.fields.values()) if (f.exists && !isPrivate(f.name) && !isSymbolName(f.name) && (p === x || f.e)) names.add(f.name);
    }
    for (const x of [ ...to, ...from ]) this.anyKey(x);
    let more = rest;
    for (const x of from) if (x.extra) more = join(more, this.read(x.extra));
    for (const n of names) {
      let v = rest;
      for (const x of from) v = join(v, this.lookup(x, n, c, i));
      for (const x of to) this.setProp(c, i, objOf(x), n, v);
    }
    if (!list && !(isBot(more) && this.listedIn(c, i.a[1], from))) this.setElem(c, i, o, k, join(more, UNDEF));
  }
  setElem(c, i, o, k, v) {
    if (isBot(k) || isBot(v)) return;
    if (!this.renames && !this.copies(i)) this.renamed(k, v);
    k = this.keyOf(c, i, k);
    if (isBot(k)) return;
    this.anySymbol(o, k);
    if (!constOf(k)) for (const x of o.o) if (x.kind !== 'array') this.anyKey(x);
    if (o.f & NIL) this.throws('TypeError');
    if (o.f & O) {
      this.escape(k); this.escape(v); this.unknown();
      if (k.f === S && k.s) for (const s of k.s) this.writeName(s, v);
      if (!V.numberedKey(k)) this.long(v);
    }
    if (o.f & (S | NUM | BOOL | BIG | SYM)) this.throws('TypeError');
    for (const x of o.o) {
      if (x.kind === 'array') {
        this.stretch(x, k);
        if (k.f & ~(NUM | NZ | NIL | BOOL) || k.o.length) {
          this.stretch(x, v);
          if (x.leaked) this.escape(k);
          this.setAny(x, v, k);
          x.stored = true;
          continue;
        }
        if (k.f & ~(I | NZ) || k.lo < 0 || k.hi >= 2 ** 32 - 1) this.write(x.extra, v);
        if (!(k.f & NUM)) continue;
        this.write(x.elem, v);
        if (i.x !== 'sure' && (!x.single || x.resized || !(k.hi < x.single.elems.length))) this.write(x.elem, UNDEF);
        x.stored = true;
        continue;
      }
      if (x.kind === 'host' && x.type in V.ELEMENTS && !(k.f & ~(NUM | NZ | U)) && !k.o.length && !(v.f & (O | BIG | SYM)) && !v.o.length) continue;
      const names = x.loose && !x.realm && !known(x) ? null : this.keyStrings(k);
      if (names === null) {
        if (this.named(x) || x.loose && known(x)) { this.setAny(x, v, k); continue; }
        if (known(x)) { this.expose(x); this.setAny(x, v, k); continue; }
        if (x.realm && x !== this.global) this.nameAny(x, v, k);
        if (x.realm && x.kind === 'native') { this.escape(k); this.setNative(v, k); continue; }
        this.loosen(x); this.escape(k); this.escape(v);
        continue;
      }
      for (const s of names) this.setProp(c, i, objOf(x), s, v);
    }
  }

  nameAny(x, v, k = STRING) {
    if (!x.anyName) { x.anyName = true; for (const n of [ ...x.askers ?? [], ...x.enumerated ?? [] ]) this.push(n); }
    this.giveWild(k, v);
    this.seeWild(x);
  }
  setNative(v, k) {
    // functions there can be called, other objects just come back
    for (const y of v.o) if (y.kind === 'func') this.loosen(y);
    this.giveWild(k, v);
    this.seeWild();
  }

  awaited(o) {
    if (o.value) return this.settle(this.read(o.value));
    if (o.leaked && !o.realm && o.kind === 'object' || o.kind === 'host') { this.unknown(); return ANY; }
    const t = this.lookup(o, 'then');
    if (t.f === U && !t.o.length) return objOf(o, o.single);
    this.loosen(o);
    this.unknown();
    return ANY;
  }
  settle(v) {
    let r = v.f & O ? ANY : V.withFlags(v, -1, []);
    for (const o of v.o) r = join(r, o.value ? this.settling?.has(o) ? BOT : this.settleOnce(o) : this.awaited(o));
    return r;
  }
  settleOnce(o) {
    this.settling ??= new Set();
    this.settling.add(o);
    const r = this.settle(this.read(o.value));
    this.settling.delete(o);
    return r;
  }

  iterated(v, at) {
    let r = BOT;
    if (at !== undefined && !(v.f & ~NIL) && v.o.length && v.o.every(x => x.at && !this.goneOver(x))) {
      if (v.f) this.throws('TypeError');
      return v.o.reduce((r, x) => join(r, this.nth(x, constAV(at))), BOT);
    }
    if (v.f & O) { this.unknown(); r = ANY; }
    if (v.f & S) r = join(r, STRING);
    if (v.f & ~(S | O)) this.throws('TypeError');
    for (const o of v.o) {
      if (o.kind === 'array' && this.goneOver(o)) { this.loosen(o); this.unknown(); r = join(r, ANY); }
        else if (o.kind === 'array') r = join(r, this.read(o.elem));
        else if (o.kind === 'host' && o.type === 'Set' && !o.loose) { this.asking(o); r = join(r, this.read(o.held)); }
        else if (o.kind === 'host' && o.type === 'Map' && !o.loose) { this.asking(o); r = join(r, pairs(this, o.pairsAt ??= { _site: undefined }, this.read(o.held), this.read(o.kept))); }
        else if (o.gives && !o.leaked) { this.asking(o); this.unknown(); r = join(r, this.read(o.gives)); }
        else if (known(o) && !this.has(o, this.ITERATOR) && !this.finds(o, this.ITERATOR)) { this.expose(o); this.throws('TypeError'); }
        else { this.loosen(o); this.unknown(); r = join(r, ANY); }
    }
    return r;
  }
  goneOver(o) {
    const all = this.field(this.clsOf(this.realm.ArrayPrototype), this.ITERATOR);
    this.read(all);
    if (!this.has(o, this.ITERATOR) && !all.exists && !this.noIterator) return false;
    this.ownIterators = true;
    this.escape(all.av);
    return true;
  }
  asking(o) { if (this.now && !this.frozen) (o.askers ??= new Set()).add(this.now); }
  helper(c, i, v) {
    const { name } = i.x;
    if (v.some(x => x instanceof AV && isBot(x))) return BOT;
    switch (name) {
      case 'getiter': case 'asynciter': {
        const cls = this.keyed(`iter ${i.id} ${c.id}`, () => {
          const x = this.newCls('iter', null, 'iter');
          x.over = new Slot('over');
          x.owner = c;
          return x;
        });
        if (name === 'asynciter') { this.escape(v[0]); this.write(cls.over, OBJECT); } else { this.write(cls.over, v[0]); this.iterated(v[0]); }
        return objOf(cls);
      }
      case 'iterstep': this.iterated(this.read(v[0].o[0].over)); return BOOLEAN;
      case 'itervalue': return this.iterated(this.read(v[0].o[0].over));
      case 'iternext': return join(this.iterated(this.read(v[0].o[0].over), i.x.at), UNDEF);
      case 'iterrest': {
        const cls = this.arrayAt(this.nodeOf(i));
        this.write(cls.elem, this.iterated(this.read(v[0].o[0].over)));
        return objOf(cls);
      }
      case 'iterclose': return;
      case 'asyncnext': case 'asyncclose': this.unknown(); return ANY;
      case 'asyncdone': return BOOLEAN;
      case 'objspread': {
        if (isBot(v[0]) || isBot(v[1])) return;
        const own = this.library(c, i, 'spread', UNDEF, v);
        if (own) { this.invoke(c, i, objOf(own), UNDEF, v); return; }
        const n = this.node(c, i);
        if (!n.general) { n.general = true; this.push(n); }
        for (const x of v) for (const o of x.o) if (known(o)) this.asking(o);
        if (!this.copyAll(v[0], v[1])) { this.escape(v[0]); this.escape(v[1]); this.unknown(); }
        return;
      }
      case 'setproto':
        if (this.reparent(v[0], v[1], true)) return;
        this.escape(v[0]); this.escape(v[1]); this.unknown(); return;
      case 'objrest': for (const x of v) this.escape(x); this.unknown(); return OBJECT;
      case 'intrinsic': if (i.x.callee.name === '__Porffor_module_namespace' && v[1].o.length === 1 && !v[1].f && known(v[1].o[0])) {
        // a namespace: names of exports, each with a getter
        const [ from ] = v[1].o, x = this.keyed(`namespace ${c.fn.id} ${i.id}`, () => this.newCls('object', null, 'namespace'));
        x.alloc = true;
        for (const o of from.insts) for (const k of o.props.keys()) this.field(from, k);
        (from.enumerated ??= new Set()).add(this.now);
        for (const f of [ ...from.fields.values() ]) if (f.accessor) this.writeField(this.field(x, f.name), this.callBack(this.read(f.getter), UNDEF, []), true);
        this.writeField(this.field(x, this.TAG), STRING, true);
        this.expose(x);
        this.expose(from);
        for (const y of v[0].o) this.expose(y);
        this.escape(v[2]);
        this.unknown();
        return objOf(x);
      }
      for (const x of v) this.escape(x); this.unknown(); return ANY;
      case 'tokey': {
        const k = constOf(v[0]);
        if (v[0].sym) return v[0];
        if (k) return constAV(String(k.v));
        if (v[0].f === S && !v[0].o.length) return v[0];
        if (v[0].o.length || v[0].f & O) { this.escape(v[0]); this.unknown(); }
        return v[0].f & (SYM | O) || v[0].o.length ? new AV(S | SYM) : STRING;
      }
      case 'defelem': case 'defmethod': {
        const k = v[1].sym ? { v: symbolName(v[1].sym) } : constOf(v[1]);
        if (k && !/^\d/.test(k.v)) {
          if (name === 'defelem') this.define(v[0], k.v, v[2], true); else this.method(v[0], { key: k.v, kind: i.x.kind, e: !!i.x.e }, v[2]);
        } else {
          for (const x of v[0].o) if (!x.anything) { x.anything = true; for (const n of this.implicit.readers) this.push(n); for (const n of x.askers ?? []) this.push(n); }
          for (const x of v) this.escape(x);
        }
        return;
      }
      case 'setname': return v[0];
      case 'push': for (const x of v[0].o) this.write(x.elem, v[1]); return;
      case 'pushhole': for (const x of v[0].o) this.loosen(x); return; // elements written as missing stay missing
      case 'pushall': { const e = this.iterated(v[1]); for (const x of v[0].o) this.write(x.elem, e); return; }
      case 'restargs': {
        const cls = this.arrayAt(i.x.node);
        this.write(cls.elem, this.read(c.rest));
        return objOf(cls);
      }
      case 'coercible': if (v[0].f & NIL) this.throws('TypeError'); return;
      case 'given': return;
      case 'constwrite': case 'badassign': case 'badprivate': this.throws('TypeError'); return;
      case 'setglobal': {
        const g = this.clsOf(this.realm.global);
        this.escape(v[0]);
        this.writeField(this.field(g, i.x.key), v[0]);
        if (i.x.strict) this.throws('ReferenceError');
        return;
      }
      case 'delglobal': this.loosen(this.clsOf(this.realm.global)); return BOOLEAN;
      case 'superget': {
        const [ home, self, k ] = v, s = constOf(k);
        let r = BOT;
        if (home.f || !s || self.f & O) {
          this.escape(self);
          this.escape(k);
          this.unknown();
          const up = (p, seen) => {
            for (const q of this.protosOf(p) ?? []) if (!seen.has(q)) {
              seen.add(q);
              for (const f of s ? [ this.field(q, String(s.v)) ] : q.fields.values()) if (f.accessor) this.escape(this.read(f.getter));
              up(q, seen);
            }
          };
          for (const h of home.o) up(h, new Set());
          if (!s) for (const h of home.o) if (known(h)) this.expose(h);
          return ANY;
        }
        for (const h of home.o) {
          const list = this.protosOf(h);
          if (list === null || h.leaked && !h.fn?.cls && !h.late) { this.unknown(); return ANY; }
          for (const p of list) for (const x of self.o) r = join(r, this.find(p, p, String(s.v), c, i, x));
        }
        return r;
      }
      case 'superset': for (const x of v) this.escape(x); this.unknown(); return;
      case 'protoget': {
        let r = v[0].f ? OBJECT : BOT;
        for (const x of v[0].o) { this.asking(x); r = join(r, x.moved ? OBJECT : x.protoSlot ? this.read(x.protoSlot) : x.proto ? objOf(x.proto, x.proto.single) : NULL); }
        return r;
      }
      case 'thisonce': if (!(v[0].f & TDZ)) this.throws('ReferenceError'); return;
      case 'ctorret': {
        let r = v[0].f & ~O ? V.without(v[1], TDZ) : BOT;
        if (v[0].f & ~(U | O)) this.throws('TypeError');
        if (v[1].f & TDZ) this.throws('ReferenceError');
        for (const y of v[0].o) this.expose(y);
        return v[0].o.length || v[0].f & O ? join(r, V.withFlags(v[0], O)) : r;
      }
      case 'privatein': return BOOLEAN;
      case 'template': { const cls = this.arrayAt(i.x.node); this.write(cls.elem, STRING); this.loosen(cls); return objOf(cls); }
      case 'toobject': this.escape(v[0]); return OBJECT;
      case 'import': case 'importmeta': this.unknown(); return ANY;
      case 'rawout': {
        const raw = i.a[0], { quasis, expressions } = raw.x.quasi, b = expressions[i.x.n]._b;
        if (this.realm.numeric(b)) return V.NUMBER;
        let r = STRING;
        for (let n = 0; n < expressions.length; n++) {
          if (expressions[n]._b !== b) continue;
          const next = quasis[n + 1].value.raw;
          r = join(r, c.vals[raw.a[n].id]);
          if (/^\s*=[^=]/.test(next) ? !/^\s*=\s*porf_(node_(str|cstr|utf16le)|bstr_of)\(/.test(next) : /^(\.\w+)?\s*([-+*/%|&^]|<<|>>)?=[^=]|^(\.\w+)?\s*(\+\+|--)/.test(next) || /(&|\+\+|--)\s*$/.test(quasis[n].value.raw)) r = ANY;
        }
        return r;
      }
      case 'unsupported': this.unknown(); return;
    }
    throw new Error('helper ' + name);
  }
  libraryOp(c, i) {
    switch (i.op) {
      case 'rawbin': case 'flag': return BOOLEAN;
      case 'rawdyn': {
        if (i.x !== '+') return BOOLEAN;
        const [ l, r ] = i.a.map(x => c.vals[x.id]), n = v => !v.o.length && !(v.f & ~(NUM | NZ));
        return isBot(l) || isBot(r) ? BOT : n(l) && n(r) ? V.NUMBER : PRIMITIVE;
      }
      case 'rawelem': case 'anyelem': return ANY;
      case 'libget': case 'libcall': return ANY;
      case 'intrinsic': return i.x.path === 'as' || i.x.path === 'get' || i.x.path === 'call' || /^coroutine/.test(i.x.path) || /^IR\.loadJv$/.test(i.x.path) ? ANY : /^(fast|array\.has|hasLength|isPrototype|object\.maybe)/.test(i.x.path) ? BOOLEAN : UNDEF;
    }
  }
  nodeOf(i) { return i.node ??= { start: i.id }; }

  toPrim(c, i, o, hint) {
    if (o.loose && !o.realm) { this.unknown(); if (!o.leaked && quiet(this, o)) { converts(this, objOf(o)); return STRING; } this.loosen(o); return PRIMITIVE; }
    if (o.kind === 'native') return STRING;
    this.converted.add(o);
    if (this.has(o, this.TO_PRIMITIVE)) { this.loosen(o); this.unknown(); return PRIMITIVE; }
    const order = hint === 'string' ? [ 'toString', 'valueOf' ] : [ 'valueOf', 'toString' ];
    let r = BOT;
    for (const m of order) {
      const f = this.lookup(o, m, c, i);
      if (!f.f && f.o.length === 1 && f.o[0].native === 'Object.prototype.valueOf' || !(f.f & O) && !f.o.length) continue;
      if (!f.f) {
        let object = false;
        for (const x of f.o) {
          const v = this.invoke(c, i, objOf(x, x.single), objOf(o), []);
          if (v.o.length || v.f & O) object = true;
          r = join(r, v);
        }
        if (!object) return r;
      }
      this.loosen(o);
      this.unknown();
      return PRIMITIVE;
    }
    this.throws('TypeError');
    return r;
  }

  binary(op, a, b) {
    if (isBot(a) || isBot(b)) return BOT;
    if ((a.f | b.f) & (BIG | SYM | O) && !(op.length > 1 && op[1] === '=') && op !== '<' && op !== '>') {
      if ((a.f | b.f) & (SYM | O) || a.f & BIG || b.f & BIG) this.throws('TypeError');
      let r = a.f & (BIG | O) && b.f & (BIG | O) ? V.BIGINT : BOT;
      // usual for something that can be a string, the result is no name
      if (op === '+' && (a.f | b.f) & (S | O | ARGS)) r = join(r, V.concat(b));
      const p = V.withFlags(a, ~(BIG | SYM | S), []), q = V.withFlags(b, ~(BIG | SYM | S), []);
      if (op === '+' ? !isBot(p) && !isBot(q) : a.f & ~BIG && b.f & ~BIG) r = join(r, V.arith(op, V.toNumber(op === '+' ? p : a), V.toNumber(op === '+' ? q : b)));
      return r;
    }
    switch (op) {
      case '===': case '!==': case '==': case '!=': case '<': case '>': case '<=': case '>=': {
        if (op === '==' || op === '!=') for (const [ x, y ] of [ [ a, b ], [ b, a ] ]) if ((x.f & O || x.o.length) && y.f & (NUM | BOOL | S | BIG | SYM)) this.unknown();
        const r = V.compare(op, a, b);
        return r === null ? BOOLEAN : r ? V.TRUE : V.FALSE;
      }
      case '+': {
        if ((a.f | b.f) & (S | ARGS)) {
          let r = BOT;
          if (a.s && b.s && a.f === S && b.f === S && a.s.length * b.s.length <= 32) {
            const all = [];
            for (const x of a.s) for (const y of b.s) all.push(x + y);
            return V.strings(all);
          }
          const ka = constOf(a), kb = constOf(b);
          if (ka && kb) return constAV(ka.v + kb.v);
          r = V.concat(b);
          const na = V.withFlags(a, ~(S | ARGS), []), nb = V.withFlags(b, ~(S | ARGS), []);
          if (!isBot(na) && !isBot(nb)) r = join(r, V.arith('+', V.toNumber(na), V.toNumber(nb)));
          return r;
        }
      }
    }
    return V.arith(op, V.toNumber(a), V.toNumber(b));
  }

  // calls
  callsAny(f) {
    if (f.f & O) return true;
    for (const x of f.o) this.asking(x);
    // objects that are no functions are only refused
    const rest = f.o.filter(x => !isTyped(x) && !(known(x) && x.kind !== 'func'));
    return rest.length > 1 || rest.some(x => x.kind !== 'func' && x.kind !== 'native' || x.native === '*');
  }
  invoke(c, i, f, thisv, args, lits, newt = UNDEF) {
    if (args.some(isBot) || (isBot(thisv))) return BOT;
    let r = BOT;
    const any = this.callsAny(f);
    if (any) {
      const list = f.o.filter(x => !isTyped(x) && !(known(x) && x.kind !== 'func'));
      if (list.length < f.o.length) this.throws('TypeError');
      if (!(f.f & O) && list.every(x => x.kind === 'func' || x.bound && !x.leaked)) r = this.callKnown(list.filter(x => !x.bound), thisv, args);
        else { this.escape(f); r = this.callUnknown([ thisv, ...args ]); }
    }
    if (f.f & ~O) this.throws('TypeError');
    for (const x of f.o) {
      if (x.kind === 'native') { r = join(r, this.native(c, i, x.native, thisv, args, false, lits)); continue; }
      if (x.bound && !x.leaked) { r = join(r, this.callBound(x, args)); continue; }
      if (x.kind === 'host') { r = join(r, this.callUnknown([ thisv, ...args ])); continue; }
      if (x.kind !== 'func') { this.throws('TypeError'); continue; }
      if (any && !isTyped(x)) continue;
      if (newt === UNDEF && x.fn.cls && (x.fn.kind === 'constructor' || x.fn.kind === 'derived')) { this.throws('TypeError'); continue; }
      const t = this.cloneFor(x, thisv, args.length, lits, false, args);
      r = join(r, this.calledWith(t, thisv, args, newt, +(x.fn.rest ?? t.args.length)));
    }
    return r;
  }
  // seen: how many arguments it has by name
  calledWith(t, thisv, args, newt, seen) {
    const { rest } = t.fn, n = +(rest ?? t.args.length);
    this.write(t.thisv, this.givenThis(t, thisv));
    this.write(t.newt, newt);
    for (let k = 0; k < n; k++) this.write(t.args[k], args[k] ?? UNDEF);
    if (rest !== null) for (let k = n; k < args.length; k++) this.write(t.rest, args[k]);
    if (t.all) for (let k = seen; k < args.length; k++) this.escape(args[k]);
    return this.result(t);
  }
  givenThis(t, v) {
    if (t.sloppy && v.f & NIL) v = join(V.without(v, NIL), this.avOf(this.realm.global));
    return t.wraps && v.f & WRAPPED ? join(V.without(v, WRAPPED), OBJECT) : v;
  }
  callBack(f, thisv, args) {
    if (f.f & O || f.o.some(x => x.kind !== 'func' && (x.kind !== 'native' || x.native === '*') && !(x.bound && !x.leaked))) { this.escape(f); return this.callUnknown([ thisv, ...args ]); }
    const own = f.o.filter(x => x.kind === 'func'), at = this.now;
    for (const x of own) this.expose(x);
    return f.o.reduce((r, x) => {
      if (x.kind === 'native') return join(r, at ? generalCall(this, at.c, at.i, x.native, thisv, taken(x.native, args), false) : ANY);
      return x.bound ? join(r, this.callBound(x, args)) : r;
    }, this.callKnown(own, thisv, args));
  }
  callBound(x, args) {
    this.asking(x);
    return this.callBack(this.read(x.bound.f), this.read(x.bound.self), [ ...x.bound.args.map(s => this.read(s)), ...args ]);
  }
  methodOf(c, i, f, recv, args, key) {
    if (f.f & O) return this.callUnknown([ recv, f, ...args ]);
    if (f.f || !f.o.length) this.throws('TypeError');
    let r = BOT;
    for (const y of f.o) {
      if (y.kind === 'object' || y.kind === 'array' || y.kind === 'regexp' || y.kind === 'error') { this.throws('TypeError'); continue; }
      const on = y.kind === 'native' && recv.o.length > 1 ? V.withFlags(recv, 0, recv.o.filter(x => this.lookup(x, key).o.includes(y))) : recv;
      r = join(r, y.kind === 'func' || y.bound && !y.leaked ? this.callBack(objOf(y), recv, args) : y.kind === 'native' && y.native !== '*' ? generalCall(this, c, i, y.native, on, args, false) : this.callUnknown([ recv, objOf(y), ...args ]));
    }
    return r;
  }
  callKnown(list, thisv, args, newt = UNDEF) {
    let r = BOT;
    for (const x of list) {
      if (newt === UNDEF && x.fn.cls && (x.fn.kind === 'constructor' || x.fn.kind === 'derived')) { this.throws('TypeError'); continue; }
      const t = this.cloneFor(x, ANY, 0, null, true);
      this.awake(t);
      r = join(r, this.calledWith(t, thisv, args, newt, 0));
    }
    return r;
  }
  // the general version already takes everything the dropped ones were called with
  unite(fns) {
    for (const fn of fns) {
      const per = this.perFn.get(fn);
      for (const c of per.list) if (!c.generic) c.dropped = true;
      // the one past the most versions a function gets
      if (per.shared && this.modes.get(fn) === 'general') { per.shared.dropped = true; per.shared = null; }
      per.list = per.list.filter(c => c.generic);
    }
    const gone = [ ...new Set(this.clones.values()) ].filter(c => c.dropped);
    this.forget();
    this.alike();
    for (const c of gone) for (const n of c.callers) if (!n.c.dropped) this.push(n);
  }
  // general functions keep their general version, called or not
  sweep() {
    const live = new Set(), by = new Map(), all = [ ...new Set(this.clones.values()) ];
    for (const c of all) for (const n of c.callers) { let l = by.get(n.c); if (!l) by.set(n.c, l = []); l.push(c); }
    const work = all.filter(c => !c.dropped && (c === this.main || c.rooted || c.open || c.generic && c.cls.loose));
    while (work.length) {
      const c = work.pop();
      if (live.has(c) || c.dropped) continue;
      live.add(c);
      for (const x of by.get(c) ?? []) work.push(x);
    }
    for (const c of all) if (!live.has(c)) c.dropped = true;
    this.forget();
  }
  replace(change, some, changed = null) {
    for (const x of some.keys()) x.going = true;
    const has = av => { if (av instanceof AV) for (const x of av.o) if (x.going) return true; return false; };
    for (const x of slots) if (x.av.o.length && has(x.av)) { x.av = change(x.av); if (changed) for (const n of x.readers) if (!n.c.dropped) this.push(n); }
    for (const c of new Set(this.clones.values())) for (let k = 0; k < c.vals.length; k++) if (c.vals[k].o?.length && has(c.vals[k])) {
      c.vals[k] = change(c.vals[k]);
      if (changed) for (const u of c.ssa.instrs[k].uses) this.push(this.node(c, u));
    }
    for (const x of some.keys()) x.going = false;
  }
  // similar arrays and objects in one variable become one kind
  gather(list) {
    if (this.frozen) return;
    const by = new Map();
    for (const x of list) if (x.alloc && known(x) && !x.insts.length && !x.match && !x.protoSlot && !x.accessors && (x.kind === 'array' && (!isBot(x.elem.av) || list.length > URGENT) || x.kind === 'object' && x.keys !== undefined && !x.ctor && !x.late)) {
      const k = (x.loose ? '~' : '') + (x.kind === 'array' ? `${x.changed || !x.at ? '' : x.at.length} ${sortOf(x.elem.av)}` : `${x.proto?.id} ${x.keys.map(k => `${k}:${sortOf(x.fields.get(k)?.av ?? BOT)}`).join()}`), l = by.get(k);
      if (l) l.push(x); else by.set(k, [ x ]);
    }
    for (const l of by.values()) {
      if (l.length < 4 || l[0].met !== 0 && l.every(x => x.met === l[0].met)) continue;
      const id = ++this.grouped;
      for (const x of l) x.met = id;
      this.crowds.push(l);
    }
  }
  // whether merging leaves few enough
  room(list, most) {
    if (this.frozen || list.length > most * 4) return false;
    this.gather(list);
    let left = list.length;
    const ids = new Set();
    for (const x of list) if (x.met !== 0) { if (ids.has(x.met)) left--; else ids.add(x.met); }
    if (left > most) return false;
    this.mergeAt = 0;
    return true;
  }
  mergeSites() {
    const into = new Map(), root = x => { while (into.has(x)) x = into.get(x); return x; };
    for (const l of this.crowds.splice(0)) for (const x of l) { x.met = 0; const p = root(l[0]), q = root(x); if (p !== q) into.set(q, p); }
    const same = new Map();
    for (const x of into.keys()) {
      const y = root(x);
      same.set(x, y);
      if (x.leaked) this.loosen(y); else if (x.loose) this.expose(y);
      if (x.opened) this.open(y);
      if (x.resized) y.resized = true;
      if (x.rewritten) y.rewritten = true;
      if (x.stored) y.stored = true;
      if (x.strung) y.strung = true;
      if (x.anything) y.anything = true;
      if (x.anyKey) y.anyKey = true;
      if (x.listed) y.listed = true;
      for (const k of new Set([ ...x.fields.keys(), ...y.fields.keys() ])) {
        const f = this.field(x, k), g = this.field(y, k);
        if (f.accessor) { this.loosen(y); break; }
        if (f.exists !== g.exists || f.absent) this.lacks(g);
        if (f.e === false && f.exists) g.e = false;
        if (f.exists) this.writeField(g, f.av, true);
      }
      if (x.kind === 'array') {
        if (x.at && y.at && x.at.length === y.at.length) for (let n = 0; n < x.at.length; n++) this.write(y.at[n], x.at[n].av);
          else { this.mix(x); this.mix(y); }
        this.write(y.elem, x.elem.av, true);
      }
      if (x.extra && !isBot(x.extra.av)) { this.write(y.extra ??= Object.assign(new Slot(y.name + '[?]'), { cls: y }), x.extra.av); }
    }
    if (!same.size) return;
    for (const [ k, x ] of this.byKey) if (same.has(x)) this.byKey.set(k, same.get(x));
    for (const c of new Set(this.clones.values())) {
      if (same.has(c.custom)) { c.dropped = true; for (const n of c.callers) if (!n.c.dropped) this.push(n); }
      for (const n of c.nodes) if (n?.makes?.some(x => same.has(x))) n.makes = n.makes.map(x => same.get(x) ?? x);
    }
    this.replace(av => av.o.reduce((r, x) => join(r, objOf(same.get(x) ?? x)), V.withFlags(av, -1, [])), same, true);
    this.classes = this.classes.filter(c => !same.has(c));
    for (const c of same.keys()) this.converted.delete(c);
    this.forget();
  }
  lacks(f) {
    if (f.absent) return;
    f.absent = true;
    for (const r of f.readers) this.push(r);
  }
  alike() {
    const first = new Map(), same = new Map();
    for (const c of this.classes) {
      if (c.kind !== 'func' || !c.alloc || !c.env || !c.fn) continue;
      const k = `${c.fn.id} ${this.rootEnv(c.env).id}`, x = first.get(k);
      if (!x) first.set(k, c); else if (!c.fields.size && !c.fn.constructs) same.set(c, x);
    }
    if (!same.size) return false;
    for (const [ c, x ] of same) {
      if (c.leaked) this.loosen(x); else if (c.loose) this.expose(x);
      this.byKey.set(c.key, x);
    }
    for (const c of new Set(this.clones.values())) if (same.has(c.cls) && !c.merged) c.dropped = true;
    this.replace(av => av.o.reduce((r, x) => join(r, objOf(same.get(x) ?? x)), V.withFlags(av, -1, [])), same, true);
    this.classes = this.classes.filter(c => !same.has(c));
    for (const c of same.keys()) this.converted.delete(c);
    this.forget();
    return true;
  }
  // who reads and writes what, once nothing changes
  forgetFlow() {
    for (const x of this.slots) { x.readers = NONE; x.writers = null; }
    this.slots = [];
    for (const c of this.clones.values()) for (const n of c.nodes) if (n) n.last = null;
  }
  // one word on the stack that looks like any of it would keep all of it
  release(again = false) {
    for (const c of this.clones.values()) {
      c.ssa = null;
      c.vals = [];
      c.nodes = [];
      c.args = [];
      c.callers.clear();
    }
    if (!again) for (const fn of this.ssas.keys()) CODE.delete(fn);
    this.ssas.clear();
    for (const c of this.classes) c.fields.clear();
    this.clones.clear();
    this.perFn.clear();
    this.byKey.clear();
    this.classes = [];
  }
  // forgets what only dropped versions make
  forget() {
    const envs = new Map(), lost = e => {
      e = this.rootEnv(e);
      let r = envs.get(e);
      if (r === undefined) envs.set(e, r = e.all.every(x => x.maker?.dropped));
      return r;
    };
    const dead = new Set(), gone = c => dead.has(c) || (c.owner ? c.owner instanceof Clone ? c.owner.dropped : dead.has(c.owner) : c.kind === 'func' && c.alloc && !!c.env && lost(c.env));
    for (let more = true; more;) {
      more = false;
      envs.clear();
      for (const c of this.classes) if (!dead.has(c) && !c.realm && gone(c)) { dead.add(c); more = true; }
      for (const c of new Set(this.clones.values())) if (!c.dropped && c.cls && dead.has(c.cls) && c.self.av.o.every(x => dead.has(x))) { c.dropped = true; more = true; }
    }
    for (const [ k, c ] of this.clones) if (c.dropped) { this.clones.delete(k); this.cloned -= c.ssa.instrs.length; }
    for (const per of this.perFn.values()) {
      per.list = per.list.filter(c => !c.dropped);
      if (per.shared?.dropped) per.shared = null;
      if (per.generic?.dropped) per.generic = null;
    }
    if (!dead.size) return;
    this.replace(av => V.withFlags(av, -1, av.o.filter(x => !dead.has(x))), dead);
    for (const [ k, c ] of this.byKey) if (dead.has(c)) this.byKey.delete(k);
    this.classes = this.classes.filter(c => !dead.has(c));
    for (const c of dead) this.converted.delete(c);
  }
  result(t) {
    const { fn } = t;
    if (fn.generator) return OBJECT;
    if (!fn.async) return this.read(t.ret);
    const p = this.keyed('host promise ' + t.id, () => {
      const p = this.newCls('host', this.clsOf(this.realm.PromisePrototype), 'Promise');
      p.type = 'Promise';
      p.value = t.ret;
      p.alloc = true;
      p.owner = t;
      return p;
    });
    if (p.loose) this.looseSlot(t.ret, true);
    return objOf(p);
  }
  native(c, i, name, thisv, args, isNew, lits) {
    args = taken(name, args);
    if (/^(RegExp|JSON\.parse|BigInt|String\.prototype\.(match|matchAll|search))$/.test(name)) this.throws('SyntaxError');
      else if (/^(en|de)codeURI/.test(name)) this.throws('URIError');
    if (name === 'Function.prototype.call') return this.invoke(c, i, thisv, args[0] ?? UNDEF, args.slice(1), lits?.slice(1));
    if (name === 'Function.prototype.apply') {
      const a = args[1] ?? UNDEF;
      if (a.f === ARGS && !c.argcs) return this.invoke(c, i, thisv, args[0] ?? UNDEF, c.args.slice(0, c.argc).map(s => this.read(s)));
      if (a.f === ARGS) { for (const s of c.args) this.escape(this.read(s)); return this.callUnknown([ thisv, args[0] ]); }
      return this.applyTo(c, i, thisv, args[0] ?? UNDEF, a);
    }
    const own = this.library(c, i, name, thisv, args, isNew);
    return own ? this.invoke(c, i, objOf(own), thisv, args, lits) : nativeCall(this, c, i, name, thisv, args, isNew);
  }
  // a builtin written out for one call, null when left to the runtime
  library(c, i, name, thisv, args, isNew = false) {
    if (!c.fn || !i || isNew !== COLLECTIONS.has(name)) return null;
    const ctx = this.context(c), key = `library ${name} ${args.length} ${c.fn.id} ${i.id}${ctx ? ' in ' + ctx.id : ''}`;
    if (this.frozen) return c.nodes[i.id]?.general ? null : this.byKey.get(key) ?? null;
    const n = this.node(c, i);
    if (n.general) return null;
    let f = this.byKey.get(key);
    const how = covers(this, name, thisv, args);
    if (!how || f && f.how !== how) {
      if (name === 'Array.from' && f?.callers?.has(n)) { n.general = true; f.callers.delete(n); if (!f.callers.size) f.retired = true; }
      return null;
    }
    if (!f) {
      const fn = instance(how === true ? name : how, args.length, c.fn.unit);
      if (!fn) return null;
      f = this.keyed(key, () => this.newCls('func', this.clsOf(this.realm.FunctionPrototype), 'func_' + fn.name));
      f.fn = fn;
      f.how = how;
      f.ctx = ctx;
    }
    (f.callers ??= new Set()).add(n);
    f.retired = false;
    for (const x of [ thisv, ...args ]) for (const o of x.o) if (!o.realm) { (o.askers ??= new Set()).add(n); (o.lent ??= new Map()).set(n, f); }
    return f;
  }
  manyArgs(f, e) {
    let n = 0;
    for (const x of f.o) if (x.fn) n = Math.max(n, +x.fn.node.params.length);
    const r = [];
    while (n-- > 0) r.push(e);
    return r;
  }
  applyTo(c, i, f, thisv, list) {
    if (list.f & ~(NIL | O | ARGS)) this.throws('TypeError');
    if (!list.o.length && !(list.f & O)) return list.f & ~(NIL | ARGS) ? this.callMany(c, i, f, thisv, UNDEF, OBJECT) : this.invoke(c, i, f, thisv, EMPTY);
    if (list.f & O || list.o.some(x => x.kind !== 'array')) {
      this.escape(list);
      return this.callMany(c, i, f, thisv, ANY, list);
    }
    let e = UNDEF;
    for (const x of list.o) e = join(e, this.read(x.elem));
    return this.callMany(c, i, f, thisv, e, list);
  }
  spreadCall(c, i, f, thisv, list) {
    if (isBot(f) || isBot(list) || isBot(thisv)) return BOT;
    return this.applyTo(c, i, f, thisv, list);
  }
  callMany(c, i, f, thisv, e, list) {
    let r = BOT;
    for (const x of list.o) this.asking(x);
    const any = this.callsAny(f) || !f.o.some(isTyped) && ((list.f & ~ARGS) !== 0 || !list.o.every(isTyped)), rest = f.o.filter(x => !isTyped(x));
    if (any) if (!(f.f & O) && rest.every(x => x.kind === 'func')) {
      for (const x of list.o) this.expose(x);
      r = this.callKnown(rest, thisv, this.manyArgs(f, join(e, UNDEF)));
    } else { this.escape(f); this.escape(list); r = this.callUnknown([ thisv, e ]); }
    if (f.f & ~O) this.throws('TypeError');
    for (const x of any ? f.o.filter(x => isTyped(x) || x.kind === 'native') : f.o) {
      const one = objOf(x, x.single);
      if (x.kind === 'native') {
        if (SPREADS.has(x.native) && !isBot(e)) r = join(r, nativeCall(this, c, i, x.native, thisv, [ e, e ], false));
          else { this.escape(list); r = join(r, this.callUnknown([ thisv ])); }
        continue;
      }
      this.countless(one, e);
      r = join(r, this.invoke(c, i, one, thisv, this.manyArgs(one, e)));
    }
    return r;
  }
  countless(f, e) {
    for (const x of f.o) if (x.fn?.usesArguments) {
      if (!x.fn.argsObject) this.argsObject(x.fn);
      this.escape(e);
    }
  }
}

// finds fields and variables that can be read before they are set
const checkInit = a => {
  const found = new Set();
  const runs = new Map();
  const all = null; // every field set
  const meet = (x, y) => x === all ? y : y === all ? x : new Set([ ...x ].filter(k => y.has(k)));
  const same = (x, y) => x === y || (x !== all && y !== all && x.size === y.size);

  // how a function leaves the fields of the this it constructs
  const analyze = (c, cls, before) => {
    const key = c.id + ':' + cls.id;
    let run = runs.get(key);
    if (run) {
      const m = meet(run.before, before);
      if (same(m, run.before) && (run.done || run.active)) return run.after;
      run.before = m;
      if (run.active) { run.again = true; return run.after; }
    } else runs.set(key, run = { before, after: all, active: false, done: false, again: false });
    run.active = true;
    do {
      run.again = false;
      run.after = body(c, cls, run.before);
    } while (run.again);
    run.active = false;
    run.done = true;
    return run.after;
  };
  const absent = (cls, k) => found.add(cls.key + '.' + k);
  const escape = (cls, set) => { for (const [ k, f ] of cls.fields) if (f.exists && set !== all && !set.has(k)) absent(cls, k); };

  // closures with the object can read it any time
  const construct = (list, cls, before) => {
    if (list.some(t => t.custom !== cls && (t.fn.usesThis || t.fn.kind === 'derived') || (t.fn.kind === 'derived' ? t.fn.thisBinding.captured || t.fn.thisBinding.inTry : t.fn.thisBinding))) { escape(cls, before); return before; }
    return list.map(t => t.custom === cls ? analyze(t, cls, before) : before).reduce(meet);
  };

  const body = (c, cls, before) => {
    const ssa = c.ssa, out = new Array(ssa.blocks.length).fill(undefined);
    let after = all;
    const isThis = new Set();
    for (const x of ssa.instrs) if (x.op === 'this' || x.op === 'super' || x.op === 'superspread' || (x.op === 'refine' || x.op === 'tdz') && isThis.has(x.a[0])) isThis.add(x);
    for (let changed = true, first = true; changed; first = false) {
      changed = false;
      for (const b of ssa.blocks) {
        if (!c.reach[b.id]) continue;
        let s = b.id === 0 ? before : undefined;
        b.preds.forEach((p, n) => {
          if (!c.edges[b.first + n] || out[p.id] === undefined) return;
          s = s === undefined ? out[p.id] : meet(s, out[p.id]);
        });
        if (s === undefined) continue;
        for (const p of b.phis) if (p.a.some(x => isThis.has(x))) escape(cls, s);
        for (const x of b.ins) {
          const uses = x.a.some(y => isThis.has(y));
          if (x.op === 'super' || x.op === 'superspread') {
            const parent = c.vals[x.a[0].id], made = c.vals[x.id], list = x.op === 'superspread' ? c.vals[x.a[2].id] : null;
            if (parent.f || made.f || made.o.length !== 1 || made.o[0] !== cls || !parent.o.every(f => f.kind === 'func' && f.fn.constructs) || list && !list.o.every(isTyped)) { escape(cls, s); continue; }
            const args = list ? a.manyArgs(parent, list.o.reduce((r, y) => join(r, a.read(y.elem)), UNDEF)) : x.a.slice(2).map(y => c.vals[y.id]);
            s = construct(parent.o.map(f => a.cloneFor(f, made, args.length, null, false, args)), cls, s);
            continue;
          }
          if (x.op === 'ret') { after = meet(after, s); if (uses) continue; }
          if (!uses) continue;
          switch (x.op) {
            case 'refine': case 'tdz': case 'typeof': case 'instanceof': case 'br': case 'un': continue;
            case 'rt': if (x.x.name === 'ctorret') continue; break;
            case 'bin': if (x.x.length > 1 && x.x[1] === '=') continue; break;
            case 'getprop': if (s !== all && !s.has(x.x)) absent(cls, x.x); continue;
            case 'setprop':
              if (isThis.has(x.a[1])) escape(cls, s);
              if (isThis.has(x.a[0]) && s !== all && !s.has(x.x)) s = new Set(s).add(x.x);
              continue;
            // declared fields
            case 'defprop':
              if (isThis.has(x.a[1])) escape(cls, s);
              if (isThis.has(x.a[0]) && s !== all && !s.has(x.x)) s = new Set(s).add(x.x);
              continue;
            case 'callm': case 'call': {
              const from = x.op === 'callm' ? 0 : 1;
              let targets = [], ok = true;
              const args = x.a.slice(from + 1).map(y => c.vals[y.id]);
              const passed = x.a.slice(from + 1).map(y => isThis.has(y)), literal = x.a.slice(from + 1).map(litOf);
              const add = (f, thisv, own, args, passed, lits) => {
                for (const t of f.o) {
                  if (t.kind === 'native') {
                    if (t.native === 'Function.prototype.call') add(thisv, args[0] ?? UNDEF, passed[0], args.slice(1), passed.slice(1), lits.slice(1));
                      else if (t.native === 'Function.prototype.apply') {
                        if (passed[1]) ok = false;
                        const list = args[1] ?? UNDEF;
                        add(thisv, args[0] ?? UNDEF, passed[0], list.f === ARGS ? c.args.slice(0, c.argc).map(s => s.av) : a.manyArgs(thisv, UNDEF), [], []);
                      } else if (own || passed.includes(true)) ok = false;
                    continue;
                  }
                  if (t.kind !== 'func') { ok = false; continue; }
                  if (passed.includes(true)) ok = false;
                  if (own) {
                    if (thisv.o.length !== 1 || thisv.f || t.fn.thisBinding) ok = false;
                      else targets.push(a.cloneFor(t, thisv, args.length, lits, false, args));
                  }
                }
              };
              const o = c.vals[x.a[0].id];
              if (x.op === 'callm') {
                if (isThis.has(x.a[0]) && s !== all && !s.has(x.x.key) && a.field(cls, x.x.key).exists) absent(cls, x.x.key);
                for (const [ recv, f ] of a.methods(c, o, x.x.key)) add(f, recv, isThis.has(x.a[0]), args, passed, literal);
              } else add(o, c.vals[x.a[1].id], isThis.has(x.a[1]), args, passed, literal);
              if (!ok || isThis.has(x.a[0]) && x.op === 'call') { escape(cls, s); continue; }
              let r = undefined;
              for (const t of targets) {
                const q = analyze(t, cls, s);
                r = r === undefined ? q : meet(r, q);
              }
              if (targets.length && r !== undefined) s = r === all ? s : new Set([ ...(s ?? []), ...r ]);
              continue;
            }
          }
          escape(cls, s);
        }
        const old = out[b.id];
        if (old === undefined || !same(old, s)) { out[b.id] = s; changed = true; }
      }
      if (first && !changed) break;
    }
    return after;
  };

  for (const c of a.clones.values()) for (const x of c.ssa.makes ??= c.ssa.instrs.filter(x => x.op === 'new' || x.op === 'object')) {
    if (!c.reach[x.b.id]) continue;
    a.at = c;
    if (x.op === 'new') {
      for (const f of c.vals[x.a[0].id].o) {
        if (f.kind !== 'func' || !f.fn.constructs) continue;
        const cls = a.constructed(f, c, x);
        if (cls.leaked) continue;
        const t = a.cloneFor(f, objOf(cls), x.a.length - 1, x.a.slice(1).map(litOf), false, x.a.slice(1).map(y => c.vals[y.id]));
        const after = construct([ t ], cls, new Set());
        if (after !== all) escape(cls, after);
      }
    } else if (x.op === 'object') {
      const cls = a.siteCls('object', x.x.node, a.realm.ObjectPrototype), keys = new Set(x.x.keys);
      for (const u of x.uses) {
        const from = u.op === 'rt' && u.x.name === 'objspread' && u.a[0] === x && u.b === x.b ? c.vals[u.a[1].id] : null;
        if (from && !from.f && from.o.length) for (const f of from.o[0].fields.values()) if (from.o.every(y => { const g = y.fields.get(f.name); return g?.exists && !g.absent && g.e !== false; })) keys.add(f.name);
      }
      if (!cls.leaked) escape(cls, keys);
    }
  }
  for (const c of a.classes) if (c.kind === 'object' && !c.leaked && c.key?.startsWith('object ') && !c.ctor && !c.keys) escape(c, new Set());

  return found;
};

const checkVars = (a, found) => {
  // undefined is seen when a read can come before every write
  const need = new Set();
  for (const c of a.clones.values()) {
    for (const x of c.ssa.scopes ??= c.ssa.ops.has('newenv') ? c.ssa.instrs.filter(x => x.op === 'newenv') : []) if (c.reach[x.b.id]) {
      const vars = x.x.env.filter(b => b.kind === 'var' && !need.has(b)), early = new Set(), seen = new Map();
      const stack = [ [ x.b, x.b.ins.indexOf(x) + 1, new Set(vars) ] ];
      while (stack.length) {
        const [ blk, from, open ] = stack.pop();
        for (let n = from; n < blk.ins.length && open.size; n++) {
          const y = blk.ins[n];
          if (y.op === 'setvar') open.delete(y.x);
          else if (y.op === 'getvar') { if (open.delete(y.x)) early.add(y.x); }
          else if (y.op === 'closure') {
            const read = y.x.outer;
            if (read) for (const b of open.size < read.size ? open : read) if (open.has(b) && read.has(b)) { open.delete(b); early.add(b); }
          }
        }
        for (const s of blk.succs) if (c.reach[s.id]) {
          if (open.size === 0) break;
          if (s.preds.length === 1 && blk.succs.length === 1) { stack.push([ s, 0, open ]); break; }
          let had = seen.get(s);
          if (!had) seen.set(s, had = new Set());
          const next = new Set();
          for (const b of open) if (!had.has(b) && !early.has(b)) { had.add(b); next.add(b); }
          if (next.size) stack.push([ s, 0, next ]);
        }
      }
      for (const b of vars) if (early.has(b)) need.add(b);
    }
  }
  for (const b of need) found.add('var ' + b.id);
};

// versions are for known arguments, larger functions get fewer
const SMALL = 60, MUCH = 2000, WIDE = 20000;
const oneVersion = (a, modes) => {
  const knows = av => av instanceof AV && av.o.some(x => isTyped(x) || x.kind === 'native' && x.native in V.ELEMENTS), tells = av => av instanceof AV && !(av.f & O) && ((av.f & ~NIL) !== 0 || av.o.length > 0);
  const given = c => c.fn.usesThis && !c.fn.arrow ? [ c.thisv, ...c.args ] : c.args;
  let found = false;
  for (const [ fn, per ] of a.perFn) {
    if (modes.has(fn) || fn.program || fn.cls && fn.constructs || fn.async || fn.generator || !per.list.length) continue;
    const own = new Set(per.list.filter(c => !c.generic)), size = per.list[0].ssa.instrs.length;
    const open = per.list.some(c => c.generic && c.cls.leaked);
    // a version of a function is one of everything in it too
    const wide = open && fn.node.end - fn.node.start > WIDE;
    if (!wide && (!own.size || size <= SMALL && own.size < 3)) continue;
    let mode;
    if (wide) mode = 'general';
    else if ([ ...own ].some(c => given(c).some(s => knows(s.av)))) {
      if (own.size === 1 || size * (own.size - 1) <= ([ ...own ].some(c => c.within !== null) ? 4 * MUCH : MUCH)) continue;
      mode = 'shared';
    } else if (open) {
      if (own.size === 1 && [ ...own ].some(c => given(c).some(s => tells(s.av)))) continue;
      mode = 'general';
    }
      else if (own.size > 1) mode = 'shared';
      else continue;
    modes.set(fn, mode);
    found = true;
  }
  return found;
};

// not worth telling apart when most end up in the same variables
const PASSES = new Set([ 'phi', ...COPIES ]);
const meet = (a, cls, places, written) => {
  const owner = new Map(), up = places.map((_, n) => n), size = places.map(() => 1), root = n => { while (up[n] !== n) n = up[n]; return n; };
  const has = av => av instanceof AV && av.o.includes(cls);
  for (let n = 0; n < places.length; n++) {
    const seen = new Set(), work = [ places[n] ];
    const reach = (x, passing) => {
      if (seen.has(x)) return;
      seen.add(x);
      if (!passing) {
        const o = owner.get(x);
        if (o !== undefined) {
          const p = root(o), q = root(n);
          if (p !== q) { up[q] = p; size[p] += size[q]; }
          return;
        }
        owner.set(x, n);
      }
      work.push(x);
    };
    while (work.length) {
      const x = work.pop();
      if (x instanceof Slot) { for (const r of x.readers) if (has(r.c.vals[r.i.id])) reach(r, r.i.op === 'param' || r.i.op === 'this'); continue; }
      const { c, i } = x;
      const into = node => { for (const s of written.get(node) ?? []) reach(s, s.given === true); };
      if (i.op === 'new') into(x);
      for (const u of i.uses) {
        const node = c.nodes[u.id];
        if (!node) continue;
        if (PASSES.has(u.op) && has(c.vals[u.id])) reach(node, u.op !== 'phi');
        into(node);
      }
    }
  }
  return Math.max(...size) * 2 > places.length;
};
// constructors whose objects hold different things in different places, like lists
const holders = a => {
  const places = new Map(), within = new Map(), protos = new Map(), split = new Set();
  const note = (map, k, v) => { const l = map.get(k); if (l) l.add(v); else map.set(k, new Set([ v ])); };
  for (const c of new Set(a.clones.values())) for (const x of c.ssa.instrs) if (x.op === 'new' && c.reach[x.b.id]) {
    for (const f of c.vals[x.a[0].id].o) if (f.kind === 'func' && f.fn.constructs) {
      const cls = a.constructed(f, c, x);
      note(places, maker(f), c.nodes[x.id]);
      note(protos, maker(f), cls);
      if (c.custom?.ctor) note(within, maker(f), c.custom);
    }
  }
  const mixed = (av, depth = 0) => {
    const kinds = new Set();
    for (const x of av.o) if (!x.realm) kinds.add(x.kind === 'func' ? x.fn : x);
    if (kinds.size + ((av.f & (NUM | BOOL)) !== 0) + ((av.f & S) !== 0) > 1) return true;
    return depth < 2 && av.o.some(x => x.kind === 'array' && !x.leaked ? mixed(x.elem.av, depth + 1) : x.held !== undefined && x.held !== null && (mixed(x.held.av, depth + 1) || mixed(x.kept.av, depth + 1)));
  };
  const made = new Map();
  for (const [ fn, l ] of protos) for (const cls of l) made.set(cls, fn);
  for (const [ fn, l ] of protos) for (const cls of l) if (cls.leaked ? cls.crowd : [ ...cls.fields.values() ].some(f => f.exists && !f.accessor && mixed(f.av))) split.add(fn);
  const written = new Map(), some = new Set([ ...split ].flatMap(fn => [ ...protos.get(fn) ]));
  for (const s of slots) if (s.writers && s.av.o.some(x => some.has(x))) for (const n of s.writers) { const l = written.get(n); if (l) l.push(s); else written.set(n, [ s ]); }
  for (const fn of split) if (places.get(fn).size > 1 && [ ...protos.get(fn) ].some(cls => meet(a, cls, [ ...places.get(fn) ], written))) split.delete(fn);
  for (let more = true; more;) {
    more = false;
    for (const fn of split) for (const c of within.get(fn) ?? []) { const by = made.get(c); if (by && !split.has(by)) { split.add(by); more = true; } }
  }
  // analyzing twice is only for programs these are a good part of
  return split.size * 10 > protos.size && [ ...split ].some(fn => places.get(fn).size > 1) ? split : null;
};

export default (it, root, rest) => {
  let a = understand(new Analysis(it, root, rest, null), it, root);
  const split = holders(a);
  if (split !== null) {
    a.slots = slots;
    a.forgetFlow();
    a.release(true);
    a = understand(new Analysis(it, root, rest, split), it, root);
  }
  a.slots = slots;
  slots = null;
  return a;
};
const understand = (a, it, root) => {
  const { absent, modes } = a;
  a.standIns = new Map();
  for (const x of root.node.body) if (x._builtinShadow) {
    const c = a.clsOf(it.rootEnv.cells.get(x.id._b).value);
    a.standIns.set(x.id.name, c);
    a.loosen(c);
  }
  a.settleAll();
  // versions are chosen once, by what was found so far
  if (oneVersion(a, modes)) {
    a.unite(modes.keys());
    a.settleAll();
    a.sweep();
    while (a.alike()) { a.settleAll(); a.sweep(); }
  }
  for (;;) {
    const found = checkInit(a);
    checkVars(a, found);
    const fresh = [ ...found ].filter(k => !absent.has(k));
    if (!fresh.length) return a;
    for (const k of fresh) absent.add(k);
    a.addAbsent(new Set(fresh));
    a.settleAll();
  }
};
