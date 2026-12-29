// what a program is put together from: functions, static data and variables
import { C, piece, convert, packedList, undef } from './emit/c.js';
import { addFunction, definition, names } from './library/index.js';
import describeObjects, { TYPED_ARRAY_NAMES } from './library/objects.js';
import { library } from './compile.js';
import { TYPES, TYPE_NAMES, TYPED_ARRAY_TYPES, ITERATOR_TYPES } from './types.js';
import { hashOf, ownerOf, oneByte } from './emit/general.js';
import { declared } from './library/annotations.js';
import './prefs.js';

// 16 words, then the hash of a key and what looking for it said
const SITE = 80, SITES = 256;
const ERRORS = Object.values(TYPES).filter(x => x >= TYPES.error && x <= TYPES.suppressederror);
const ITERATED = [ TYPES.__porffor_generator, TYPES.__porffor_asyncgenerator, ...ITERATOR_TYPES ];
const BOXED = { __proto__: null, [TYPES.boolean]: TYPES.booleanobject, [TYPES.number]: TYPES.numberobject, [TYPES.string]: TYPES.stringobject, [TYPES.bytestring]: TYPES.stringobject };
const typesOf = owner => {
  if (owner === 'TypedArray') return TYPED_ARRAY_TYPES;
  if (owner === 'Error') return ERRORS;
  if (owner === 'Iterator') return [ TYPES.object, TYPES.__porffor_generator, ...ITERATOR_TYPES ];
  if (owner === 'Porffor_AsyncIterator') return [ TYPES.object, TYPES.__porffor_asyncgenerator ];
  const t = TYPES[owner.toLowerCase()] ?? TYPES['__' + owner.toLowerCase()];
  return t == null ? [] : [ t ];
};
const valueText = v => v === undefined ? 'JV_UNDEFINED' : v === null ? `porf_box(0.0, ${TYPES.object})` :
  `porf_box_num(${v !== v ? 'NAN' : v === Infinity ? 'INFINITY' : v === -Infinity ? '-INFINITY' : /[.e]/.test(String(v)) ? String(v) : `${v}.0`})`;

// the same for every program
let language = null;
const describe = () => {
  if (language) return language;
  const functions = new Set(names()), { objects, constants } = describeObjects([ ...functions ]);
  const methods = new Map(), getters = new Map(), statics = new Map(), add = (map, key, x) => { if (map.has(key)) map.get(key).push(x); else map.set(key, [ x ]); };
  for (const x of functions) {
    const at = x.indexOf('_prototype_');
    if (x.startsWith('__') && at !== -1) {
      const key = x.slice(at + '_prototype_'.length);
      if (key.endsWith('$get')) add(getters, key.slice(0, -4), x); else if (!key.endsWith('$set')) add(methods, key, x);
    } else if (/^__(?!Porffor_)[A-Z][A-Za-z0-9]*_[A-Za-z$][A-Za-z0-9$]*$/.test(x)) add(statics, x.slice(x.indexOf('_', 2) + 1), x);
  }
  return language = { functions, objects, constants, methods, getters, statics, prototypes: [ ...objects.keys() ].filter(x => x.startsWith('__') && x.endsWith('_prototype')) };
};

const FLAGS = new Map();
export class Linker {
  constructor(mentions, { entryName, modular }) {
    Object.assign(this, describe());
    this.functions = new Set(this.functions);
    this.mentions = mentions;
    this.entryName = entryName;
    this.modular = modular;
    this.funcs = [];
    this.included = new Map();
    this.types = new Set([ TYPES.undefined, TYPES.number, TYPES.boolean, TYPES.function ]);
    if (mentions.bigints) this.types.add(TYPES.bigint);
    if (mentions.keys.has('Proxy')) this.types.add(TYPES.proxy);
    this.data = [];
    this.units = [];
    this.segments = new Map();
    this.sites = new Map();
    this.variables = [];
    this.variableIds = new Map();
    // constants, symbols, then what functions make
    this.setup = [ [], [], [] ];
    this.head = [];
    this.headUnits = [];
    this.libraries = new Set();
    this.demanded = new Set(mentions.members);
    this.demandedGlobals = new Set(mentions.globals);
    this.demandedIterators = new Set();
    this.full = new Set();
    this.lazy = [];
    this.queue = [];
    this.waiting = [];
    this.signatures = new Map();
    this.coroutines = false;
    this.standIn = null;
    this.ask = () => {};
    this.entry = null;
    this.jobs = { text: '' };
    this.emitter = null;
    this.own = null;
  }

  // bytes: or a function that makes them
  segment(unit = 'main', key = null, bytes = [ 0 ]) {
    if (!this.modular) unit = 'main';
    if (key !== null) {
      // the library's copy too, so keys match by address
      const found = this.segments.get(unit + '\0' + key) ?? (key.startsWith('#str:') ? this.segments.get('builtins\0' + key) : undefined);
      if (found !== undefined) return found;
    }
    const id = this.data.push(typeof bytes === 'function' ? bytes() : bytes) - 1;
    this.units[id] = unit;
    if (key !== null) this.segments.set(unit + '\0' + key, id);
    return id;
  }
  setSegment(id, bytes) { this.data[id] = bytes; }
  unitOf(f) { return f?.internal ? 'builtins' : f?.unit ?? 'main'; }
  string(s, f = this.entry) {
    // big tables only for strings that could ask for them
    if (/scx?=|Script/.test(s)) this.include('__Porffor_regex_ucdScUsed');
    if (s.includes('Emoji')) this.include('__Porffor_regex_ucdStrsUsed');
    if (s.includes('v') && /^[dgimsuvy]*$/.test(s)) this.include('__Porffor_regex_vUsed');
    const narrow = oneByte(s), type = narrow ? TYPES.bytestring : TYPES.string;
    this.uses(type);
    if (!s.length) return [ type, null ];
    return [ type, this.segment(this.unitOf(f), `#str:${narrow ? 'b' : 's'}:${s}`, () => {
      const bytes = new Uint8Array(4 + s.length * (narrow ? 1 : 2)), view = new DataView(bytes.buffer);
      view.setUint32(0, s.length, true);
      for (let i = 0; i < s.length; i++) if (narrow) bytes[4 + i] = s.charCodeAt(i); else view.setUint16(4 + i * 2, s.charCodeAt(i), true);
      return bytes;
    }) ];
  }
  text(s, f) { const [ type, at ] = this.string(s, f); return piece(C.jsval, at === null ? `porf_box(0.0, ${type})` : `porf_box((f64)\x01D${at}\x01, ${type})`); }
  message(s) { return `\x01D${this.segment('main', `#msg:${s}`, [ s.length & 0xff, s.length >>> 8, 0, 0, ...[ ...s ].map(c => c.charCodeAt(0) & 0xff) ])}\x01`; }
  staticArray(f, items) {
    const make = items => ({ length: 16 + items.length * 8, staticArray: items.map(x => x.items ? { arr: this.staticArray(f, x.items) } : x) });
    return this.segment(this.unitOf(f), null, make(items));
  }
  scratch(f) { return piece(C.u32, `\x01D${this.segment(this.unitOf(f), '#shapescratch', { zero: true, length: 4 })}\x01`); }
  site(f) {
    if (!Prefs.ic) return null;
    const unit = this.unitOf(f);
    let s = this.sites.get(unit);
    if (!s) this.sites.set(unit, s = { count: 0, segment: null });
    const at = s.count++ % SITES;
    if (at === 0) s.segment = this.segment(unit, `#ic:${unit}:${s.count}`, { zero: true, length: SITES * SITE });
    return piece(C.u32, at === 0 ? `\x01D${s.segment}\x01` : `(\x01D${s.segment}\x01 + ${at * SITE}u)`);
  }

  variable(name, type) {
    let id = this.variableIds.get(name);
    if (id === undefined) this.variableIds.set(name, id = this.variables.push({ name, type }) - 1);
    return piece(type, `\x01G${id}\x01`);
  }
  // stage: which of the others init needs
  libraryVariable(name, type, init, stage = 0) {
    const known = this.variableIds.has(name), v = this.variable(name, type);
    if (!known) this.setup[stage].push(`${v.text} = ${convert(type, init())};`);
    return v;
  }
  wellKnown(name) { return this.libraryVariable(`#wellknown_${name}`, C.jsval, () => this.call('Symbol', [ undef, undef, this.text(`Symbol.${name}`, { internal: true }) ]), 1); }
  prototypeAddress(name) { return this.variable(`getptr___${name}_prototype`, C.ptr); }

  newFunc({ name, params, retType, program, ...rest }) {
    // one shape
    const f = {
      jsName: undefined, strict: undefined, async: undefined, generator: undefined, arrow: undefined, constr: undefined, onlyConstr: undefined, method: undefined, unit: undefined, part: undefined, keepsThis: undefined,
      indirect: undefined, loops: undefined, once: undefined, cold: undefined, huge: undefined, hasAwait: undefined, coroFrame: undefined, coroInit: undefined, guard: undefined,
      ...rest, name: program ? this.entryName : name, topLevel: !!program || !!rest.part, index: this.funcs.length, params, retType, internal: !!rest.internal, body: [],
      jsLength: rest.jsLength ?? 0, returnType: program ? TYPES.undefined : undefined
    };
    this.funcs.push(f);
    if (program) this.entry = f;
    this.starts(f);
    return f;
  }
  starts(f) {
    if (f.async) this.types.add(TYPES.promise);
    if (f.generator) this.types.add(f.async ? TYPES.__porffor_asyncgenerator : TYPES.__porffor_generator);
  }
  useFunction(f, dynamic = true) { if (dynamic) f.indirect = true; }

  isFunction(name) { return this.functions.has(name); }
  isName(name) { return this.functions.has(name) || this.objects.has(name) || this.constants.has(name); }
  allFunctions() { return [ ...this.functions ]; }
  prototypeFunctions(key) { return this.methods.get(key) ?? []; }
  prototypeGetters(key) { return this.getters.get(key) ?? []; }
  signatureOf(name) {
    let s = this.signatures.get(name);
    if (s === undefined) {
      const d = this.functions.has(name) ? definition(name) : null;
      this.signatures.set(name, s = d && { params: d.params, ret: d.retType, type: d.returnType ?? null });
    }
    return s;
  }
  // null for anything, undefined when there is none
  resultOf(name) {
    if (!this.functions.has(name)) return undefined;
    const { result, returnType: t } = definition(name);
    return result ?? (t == null ? null : [ t === TYPES.number ? [ 'number' ] : t === TYPES.object ? [ 'object' ] : [ 'type', t ] ]);
  }
  write(name, source) {
    if (this.functions.has(name)) return;
    addFunction(name, source);
    this.functions.add(name);
    this.signatures.delete(name);
  }
  has(name) { return this.included.has(name) || !!this.standIn?.(name, true); }
  include(name) {
    const other = this.standIn?.(name);
    if (other) return other;
    let f = this.included.get(name);
    if (f) return f;
    if (!this.functions.has(name)) throw new Error(`the library has no ${name}`);
    const d = definition(name);
    f = this.newFunc({ name, params: d.params.map(([ name, type ]) => ({ name, type })), retType: d.retType, internal: true, strict: true, constr: !!d.constr, async: !!d.async, hasAwait: !!d.async, jsLength: d.jsLength });
    f.returnType = d.returnType;
    this.included.set(name, f);
    this.queue.push(f);
    for (const t of d.returnTypes ?? (d.returnType != null ? [ d.returnType ] : [])) this.uses(t);
    if (d.returnType === TYPES.regexp || name === 'RegExp') { this.uses(TYPES.regexp); this.object('__RegExp_prototype'); }
    // calls of proxies go through theirs
    if (name === 'Proxy') this.include('__Porffor_proxy_call').indirect = true;
    if (name === '__Porffor_setFatalHook') this.include('__Porffor_fatal');
    if (/^__(Porffor_iterator_(flattenable|getSync)|Iterator_concat)$/.test(name)) this.demanded.add('Symbol_iterator');
    return f;
  }
  call(name, args) {
    const f = this.include(name);
    if (!f.internal) {
      const given = [], hidden = {};
      const { params } = this.signatureOf(name);
      args.forEach((x, i) => { const p = params[i]?.[0]; if (p?.[0] === '#') hidden[p] = x; else given.push(x); });
      const list = values => piece(C.jsval, `porf_box((f64)${values.length ? `porf_arr_of(${values.length}, (jsval[]){ ${values.map(x => convert(C.jsval, x)).join(', ')} })` : 'porf_arr_new(0, 2)'}, ${TYPES.array})`);
      let n = 0;
      args = [];
      for (const p of f.params) args.push(p.name === '#env' ? piece(C.ptr, '0u') : p.name === '#callee' ? this.functionValue(f) : p.name === '#allargs' ? list(given) : p.name === '#rest' ? list(given.slice(n)) : p.name[0] === '#' ? hidden[p.name] ?? undef : given[n++] ?? undef);
    }
    const texts = args.map((x, i) => convert(f.params[i].type, x));
    if (f.async) { const at = n => { const i = f.params.findIndex(p => p.name === n); return i === -1 ? null : args[i]; }; return this.start(f, { self: at('#this'), args: args.filter((x, i) => f.params[i].name[0] !== '#') }); }
    return piece(f.retType, name === '__Porffor_object_get_ic' ? `porf_ic_get(${texts.join(', ')})` : `\x01F${f.index}\x01(${texts.join(', ')})`);
  }
  // list: an array with all arguments
  start(f, { callee = null, env = null, self = null, target = null, args = [], list = null }) {
    const of = callee ? convert(C.jsval, callee) : f.generator ? `porf_box((f64)\x01R${f.index}\x01, ${TYPES.function})` : 'JV_UNDEFINED';
    const given = list ? `*(i32*)(MEM + ${list}), (jsbits*)(MEM + *(u32*)(MEM + ${list} + 4))` : `${args.length}, ${packedList(args)}`;
    return piece(C.jsval, `\x01S${f.index}\x01${of}, ${env ? convert(C.ptr, env) : '0'}, ${self ? convert(C.jsval, self) : 'JV_UNDEFINED'}, ${target ? convert(C.jsval, target) : 'JV_UNDEFINED'}, ${given})`);
  }
  functionValue(f) {
    if (typeof f === 'string') f = this.include(f);
    this.useFunction(f);
    this.starts(f);
    return piece(C.jsval, `porf_box((f64)\x01R${f.index}\x01, ${TYPES.function})`);
  }

  value(f, name) {
    if (name === '__JSON_parse') this.include('__Porffor_json_reviverUsed');
    if (this.objects.has(name)) {
      const o = this.objects.get(name);
      // only a program can ask for names it does not say
      if (o.kind === 'prototype' && !f.internal) { this.full.add(name); if (TYPED_ARRAY_NAMES.includes(name.slice(2, -'_prototype'.length))) this.full.add('__TypedArray_prototype'); }
      return this.object(name);
    }
    if (this.constants.has(name)) {
      if (name.startsWith('__Symbol_') && !f.internal) { this.demanded.add(name.slice(2)); this.demandedIterators.add(name.slice(2)); }
      return this.constant(this.constants.get(name), f);
    }
    return this.functions.has(name) ? this.functionValue(name) : undef;
  }
  constant(d, f) {
    if (d.object) return this.object(d.object);
    if (d.function) return this.functionValue(d.function);
    if (d.wellKnown) return this.wellKnown(d.wellKnown);
    if (d.made) return this.call(d.made, []);
    if (d.c) return piece(C.f64, d.c);
    return typeof d.value === 'string' ? this.text(d.value, f) : piece(C.jsval, valueText(d.value));
  }
  globalGet(f, name) {
    const hash = hashOf(name), key = this.text(name, f);
    return this.call('__Porffor_global_get', [ key, hash === null ? this.call('__Porffor_object_hash', [ key ]) : piece(C.i32, String(hash)) ]);
  }

  hasObject(name) { return this.included.has('#object_' + name); }
  object(name) {
    const o = this.objects.get(name), id = '#object_' + name;
    let f = this.included.get(id);
    if (!f) {
      f = this.newFunc({ name: id, params: [], retType: C.ptr, internal: true, strict: true });
      this.included.set(id, f);
      const chunk = { text: '' }, make = () => { chunk.text = this.makeObject(o, f); };
      f.body.push(chunk);
      if (o.kind && Prefs.lazyObjects) this.lazy.push(make); else make();
    }
    return piece(C.jsval, `porf_box((f64)\x01F${f.index}\x01(), ${o.function ? TYPES.function : TYPES.object})`);
  }
  needs(o, p) {
    if (!o.kind || !Prefs.lazyObjects || this.full.has(o.name) && o.kind !== 'prototype') return true;
    const of = p.function ?? (this.functions.has(p.object) ? p.object : null);
    if (o.kind === 'prototype') {
      if (of && this.full.has(o.name)) return true;
      return !of || this.has(of);
    }
    if (of) return p.symbol || p.accessor || this.has(of);
    return !p.object || p.key === 'prototype' || p.object === o.name || this.hasObject(p.object);
  }
  makeObject(o, f) {
    const self = { internal: true }, obj = piece(C.jsval, 'o'), lines = [], own = o.function ? this.functionValue(o.name) : null;
    const made = o.function ? this.variable(`made_${o.name}`, C.i32).text : this.variable(`getptr_${o.name}`, C.ptr).text;
    const line = x => lines.push(`  ${x.text};`), found = `  if (${made}) return ${own ? convert(C.ptr, own) : made};`;
    f.guard ??= { params: [], body: [ { text: found } ] };
    lines.push(found);
    if (own) lines.push(`  ${made} = 1;`, `  const jsval o = ${this.call('__Porffor_object_underlying', [ own ]).text};`);
      else lines.push(`  const jsval o = ${this.call('__Porffor_object_new', [ piece(C.i32, String(o.props.length)) ]).text};`, `  ${made} = (u32)o.val;`);
    // names like 0 on these show through holes of arrays
    if (/^__(Object|Array)_prototype$/.test(o.name)) lines.push(`  *(u8*)(MEM + ${made} + 4) = 2;`);
    if (o.proto !== undefined) line(this.call('__Porffor_object_setPrototype', [ obj, this.constant(o.proto === null ? { value: null } : { object: o.proto }) ]));
    const add = own ? '__Porffor_object_define' : '__Porffor_object_fastAdd';
    for (const p of o.props) {
      if (!this.needs(o, p)) continue;
      const key = p.symbol ? this.wellKnown(p.key) : this.text(p.key, self), value = p.object === o.name ? obj : this.constant(p, self), flags = piece(C.i32, String(p.flags));
      line(p.accessor ? this.call('__Porffor_object_defineAccessor', [ obj, key, value, p.set ? this.functionValue(p.set) : undef, flags ]) : this.call(add, [ obj, key, value, flags ]));
    }
    lines.push(`  return ${own ? convert(C.ptr, own) : made};`);
    return lines.join('\n');
  }

  wantAll(name) {
    if (!this.objects.has(name) || this.objects.get(name).kind === 'global') return;
    this.full.add(name);
    this.askAll?.(name);
  }
  uses(type) { if (type != null && (type !== TYPES.bigint || this.mentions.bigints)) this.types.add(type); }
  usesType(name) { return this.types.has(TYPES[/^__(\w+?)_prototype_/.exec(name)?.[1].toLowerCase()]); }
  // global: maybe from the global object, iterator: maybe from an iterator
  demand(name, global = false, iterator = false) {
    this.demanded.add(name);
    if (global && !name.startsWith('__')) this.demandedGlobals.add(name);
    if (iterator) this.demandedIterators.add(name);
  }
  demandIterator(name) { this.demandedIterators.add(name); }
  resolveDemands() {
    const used = t => this.types.has(t) || this.types.has(BOXED[t]) || t === TYPES.string && this.types.has(TYPES.bytestring);
    for (const t of ITERATED) {
      const proto = TYPE_NAMES[t] + '_prototype';
      if (!this.types.has(t) || !this.objects.has(proto)) continue;
      if (t === TYPES.__porffor_asyncgenerator) { if (this.hasObject(proto)) this.full.add(proto); continue; }
      if (t === TYPES.__porffor_generator && !this.included.has('__Porffor_iterator_direct') && !this.hasObject(proto)) continue;
      this.full.add(proto);
      this.object(proto);
      this.include('__Iterator_prototype_Symbol_iterator');
    }
    if (this.hasObject('globalThis')) for (const x of this.demandedGlobals) if (this.objects.has(x)) this.object(x); else if (this.functions.has(x)) this.include(x);
    for (const key of this.demanded) {
      for (const x of this.statics.get(key) ?? []) if (this.hasObject(x.slice(2, x.indexOf('_', 2)))) this.include(x);
      if (key === 'constructor') {
        for (const x of this.prototypes) {
          const owner = ownerOf(x);
          if (owner === 'TypedArray' || !typesOf(owner).some(used)) continue;
          this.object(x);
          if (owner === 'Function') this.include(owner);
        }
      } else for (const x of [ ...this.prototypeFunctions(key), ...this.prototypeGetters(key) ]) {
        const owner = ownerOf(x);
        // any object can inherit from it
        if (owner === 'Iterator' && !this.demandedIterators.has(key) && !(this.mentions.iterator && this.mentions.members.has(key))) continue;
        const types = typesOf(owner).filter(used);
        if (!types.length && !this.included.has('__' + owner)) continue;
        this.include(x);
        if (this.objects.has(`__${owner}_prototype`)) this.object(`__${owner}_prototype`);
        if (owner === 'TypedArray') for (const t of types) this.object(`__${TYPE_NAMES[t]}_prototype`);
      }
      if (key === 'name' || key === 'message' || key === 'constructor' || this.prototypeFunctions(key).some(x => ownerOf(x) === 'Error')) for (const t of ERRORS) {
        if (!this.types.has(t)) continue;
        this.object('__Error_prototype');
        this.object(`__${TYPE_NAMES[t]}_prototype`);
        if (key === 'constructor') this.include(TYPE_NAMES[t]);
      }
      for (const x of this.prototypeGetters(key)) if (this.hasObject(`__${ownerOf(x)}_prototype`)) this.include(x);
      if (this.functions.has('__TypedArray_' + key) && TYPED_ARRAY_TYPES.some(t => this.included.has(TYPE_NAMES[t]))) this.include('__TypedArray_' + key);
    }
  }
  flag(text) {
    let flag = FLAGS.get(text);
    if (!flag) FLAGS.set(text, flag = text.split('.'));
    const [ kind, name ] = flag;
    if (kind === 'hasType') return this.types.has(/^\d/.test(name) ? +name : TYPES[name]);
    return kind === 'hasObject' ? this.hasObject(name) : this.has(name);
  }
  whenFlag(text, write) { this.waiting.push([ text, write ]); }
  writeLibrary() {
    for (;;) {
      const now = this.waiting.filter(x => this.flag(x[0]));
      this.waiting = this.waiting.filter(x => !now.includes(x));
      for (const [ , write ] of now) write();
      if (!this.queue.length) { if (!now.length && !this.own?.startup()) return; continue; }
      const f = this.queue.pop();
      this.own ??= library(this, this.emitter);
      try { this.own.compile(f.name, f); } catch (e) { e.message += ` (in ${f.name})`; throw e; }
    }
  }
  finish(emitter) {
    this.emitter = emitter;
    if (this.funcs.some(f => f.async)) { this.include('__Porffor_promise_resolve'); this.include('__ecma262_RejectPromise'); }
    for (let n = 0;; n++) {
      if (n === 64) throw new Error('the library keeps asking for more');
      const before = this.funcs.length + this.types.size;
      this.resolveDemands();
      for (const make of this.lazy) make();
      if (this.hasPromises()) this.jobs.text = `(void)${this.call('__Porffor_promise_runJobs', []).text};`;
      this.writeLibrary();
      if (this.funcs.length + this.types.size === before) break;
    }
    this.own?.finish();
    emitter.finish();
    for (const s of this.sites.values()) this.data[s.segment].length = ((s.count - 1) % SITES + 1) * SITE;
    this.entry.body.unshift({ text: this.setup.flat().join('\n') });
  }

  hasPromises() { return this.funcs.some(f => f.async) || [ 'Promise', '__Porffor_promise_create', '__Promise_resolve', '__Promise_reject' ].some(x => this.included.has(x)); }
  errorType(name) { const t = TYPES[name.toLowerCase()]; this.uses(t); return t; }
  bigints() { return this.mentions.bigints; }
  ownArrayIterator() { return this.mentions.arrayIterator; }
  patchArrayIterator() { this.mentions.arrayIterator = true; }
  proxies() { return this.mentions.keys.has('Proxy'); }
  definesKey(key) { return this.mentions.keys.has(key); }
  replaced(name) { return this.mentions.replaced.has(name); }
  replace(name) { this.mentions.replace(name); }
  cTypeOf(binding) { return binding?.type ? declared(binding.type)?.ir ?? C.jsval : C.jsval; }
  // alone: without any of its values
  rawC(f, kind, text, alone) {
    if (Prefs.safe) throw new Error(`Porffor.${kind} is not allowed in --safe`);
    if (kind === 'link') { this.libraries.add(text.trim()); return null; }
    if (alone && (f.topLevel || /^\s*(?:static\s+)?(?:[A-Za-z_][A-Za-z0-9_]*\s+)+(?:\*\s*)?[A-Za-z_][A-Za-z0-9_]*\s*\([^;]*\)\s*\{/.test(text))) { this.head.push(text); this.headUnits.push(this.unitOf(f)); return null; }
    return text;
  }
}
