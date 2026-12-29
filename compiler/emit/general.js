// values nothing is known about: quick checks inline, the rest in library functions
import { ANY, U, O, S, NUM, NZ, OBJECT, STRING, NUMBER, BOOLEAN, constOf } from '../analyze/value.js';
import { TYPES, TYPE_NAMES, TYPE_FLAGS } from '../types.js';
import { C, piece, num32, undef, callValue } from './c.js';

const TYPED_ARRAYS = [ 'uint8array', 'int8array', 'uint8clampedarray', 'uint16array', 'int16array', 'uint32array', 'int32array', 'bigint64array', 'biguint64array', 'float16array', 'float32array', 'float64array' ];
const ERRORS = Object.keys(TYPES).filter(x => TYPES[x] >= TYPES.error && TYPES[x] <= TYPES.suppressederror);
const OBJECTS = { __proto__: null, [TYPES.boolean]: 'booleanobject', [TYPES.number]: 'numberobject', [TYPES.string]: 'stringobject' };
// objects with own properties, which can hide methods
const HIDING = new Set([ 'Array', 'RegExp', 'TypedArray', 'Map', 'Set', 'Function', 'Porffor_Generator', 'Porffor_AsyncGenerator' ]);
const GOTTEN = new Set([ 'size', 'description', 'byteLength', 'byteOffset', 'buffer', 'detached', 'resizable', 'growable', 'maxByteLength', 'name', 'message', 'constructor', 'source', 'flags', 'global', 'ignoreCase', 'multiline', 'dotAll', 'unicode', 'sticky', 'hasIndices', 'unicodeSets', 'lastIndex', 'disposed' ]);
const OPS = { __proto__: null, '+': 0, '-': 1, '*': 2, '/': 3, '%': 4, '**': 5, '&': 6, '|': 7, '^': 8, '<<': 9, '>>': 10, '>>>': 11 };
const ORDER = { __proto__: null, '<': 'porf_lt_js', '>': 'porf_gt_js', '<=': 'porf_le_js', '>=': 'porf_ge_js' };
const isText = t => t === TYPES.string || t === TYPES.bytestring;
const jv = (code, av = ANY) => ({ av, rep: 'jv', code });
const bool = code => ({ av: BOOLEAN, rep: 'b', code });
const dbl = code => ({ av: NUMBER, rep: 'f64', code });
const typeNamed = owner => TYPES[owner.toLowerCase()] ?? TYPES['__' + owner.toLowerCase()];
export const ownerOf = name => name.slice(2, name.indexOf('_prototype'));
const typesOf = owner => owner === 'TypedArray' ? TYPED_ARRAYS : owner === 'Error' ? ERRORS : typeNamed(owner) == null ? [] : [ Object.keys(TYPES).find(k => TYPES[k] === typeNamed(owner)) ];
export const oneByte = s => { for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0xff) return false; return true; };

// null for ones the runtime looks for in another way
export const hashOf = key => {
  if (!key || key === '__proto__' || key === 'Infinity' || key === 'NaN' || !oneByte(key)) return null;
  const rotl = (n, k) => n << k | n >>> 32 - k, word = i => key.charCodeAt(i) | key.charCodeAt(i + 1) << 8 | key.charCodeAt(i + 2) << 16 | key.charCodeAt(i + 3) << 24;
  let h = 374761393, i = 0;
  for (; i + 4 <= key.length; i += 4) h = Math.imul(rotl(h + Math.imul(word(i), 3266489917), 17), 668265263);
  if (i < key.length) h = Math.imul(rotl(h + Math.imul(word(i), 3266489917), 17), 668265263);
  h = Math.imul(h ^ h >>> 15, 2246822519);
  h = Math.imul(h ^ h >>> 13, 3266489917);
  return h ^ h >>> 16;
};

const print = text => `printf("%.*s", ${text.length}, "${[ ...text ].map(c => '\\' + c.charCodeAt(0).toString(8).padStart(3, '0')).join('')}");`;
const SPECIAL = {
  __proto__: null,
  __Array_of: (b, args) => b.arrayOf(args.map(v => ({ type: 'Value', v }))),
  __console_log(b, args, av, typeOf) {
    if (args.length > 1) return null;
    b.lib('__Porffor_consoleIndent', []);
    if (args.length) { const t = typeOf(args[0]); b.lib(isText(t) || args[0].av.f === S && !args[0].av.o.length ? '__Porffor_printString' : t === TYPES.number ? '__Porffor_print' : '__Porffor_consolePrint', args); }
    b.line(print('\n'));
    return b.em.constV(undefined);
  }
};

export default (Body, Emitter, typeOfAV) => {
  const B = Body.prototype, E = Emitter.prototype;
  const typeOf = v => v.type !== undefined ? v.type : v.t && !v.t.text && !v.t.narrowed ? v.t.type : typeOfAV(v.av);
  B.jv = function (v) { return v.rep === 'x' ? 'JV_UNDEFINED' : this.em.conv(v, 'jv'); };
  B.hold = function (v) { return v.rep === 'jv' && /^\w+$/.test(v.code) && !v.t ? v : { av: v.av, rep: 'jv', code: this.temp('jsval', this.jv(v)), type: typeOf(v), maybeGlobal: v.maybeGlobal }; };
  B.raw = function (v) { return piece(C.jsval, this.jv(v)); };
  B.lib = function (name, args, av = ANY) {
    for (const p = this.link.signatureOf(name)?.params ?? []; args.length < p.length;) args = [ ...args, this.em.constV(undefined) ];
    if (av === BOOLEAN && this.link.signatureOf(name)?.ret !== C.jsval) return bool(this.temp('int', this.link.call(name, args.map(x => this.arg(x))).text));
    return this.builtin(name, args, av);
  };

  B.evaluate = function (node, av = ANY) {
    switch (node.type) {
      case 'Value': return node.v;
      case 'Literal': return this.literalValue(node, av);
      case 'Identifier': return this.named_(node.name, av);
      case 'ThisExpression': return this.receiverValue(av);
      case 'MemberExpression': {
        const own = this.builtinName(node);
        if (own) return this.named_(own, av);
        const from = node.computed && !this.em.main && this.builtinName(node.object);
        if (from) this.link.wantAll(from);
        return this.getAny(this.evaluate(node.object), this.keyOf(node), av);
      }
      case 'AssignmentExpression': {
        const o = this.evaluate(node.left.object), k = this.keyOf(node.left), v = this.evaluate(node.right);
        this.setAny(o, k, v);
        return v;
      }
      case 'CallExpression': return this.callSyntax(node, av);
      case 'NewExpression': return this.newAny(node.callee, this.argumentsOf(node.arguments), av);
      case 'BinaryExpression': return this.binaryAny(node.operator, this.evaluate(node.left), this.evaluate(node.right), node.right);
      case 'UnaryExpression': {
        if (node.operator === 'delete') return this.deleteAny(this.evaluate(node.argument.object), this.keyOf(node.argument));
        return this.unaryAny(node.operator, this.evaluate(node.argument));
      }
      case 'ArrayExpression': return this.arrayOf(node.elements);
      case 'ObjectExpression': return this.objectOf(node.properties.map(p => p.key.name ?? String(p.key.value)), node.properties.map(p => this.evaluate(p.value)));
    }
    throw new Error('general ' + node.type);
  };
  B.keyOf = function (m) {
    if (!m.computed) return String(m.property.name);
    if (m.property.type !== 'Literal') return this.evaluate(m.property);
    const { value } = m.property;
    return typeof value === 'string' && !/^[\d-]/.test(value) ? value : this.evaluate(m.property);
  };
  B.literalValue = function (node, av) {
    if (node.bigint != null) return this.lib('__Porffor_bigint_fromString', [ this.em.constV(node.bigint) ], av);
    if (node.regex) {
      const parts = [ this.em.constV(node.regex.pattern), this.em.constV(node.regex.flags) ];
      const site = !this.once() && oneByte(node.regex.pattern) ? this.link.site(this.f) : null;
      return site ? this.lib('__Porffor_regex_literal', [ ...parts, site ], av) : this.lib('__Porffor_regex_compile', parts, av);
    }
    if (typeof node.value === 'string') for (const m of node.value.matchAll(/\.prototype\.([\w$]+)/g)) this.link.demand(m[1]);
    return this.em.constV(node.value);
  };
  B.once = function () { return !!this.f.topLevel && !this.f.loops; };

  B.builtinName = function (node) {
    const path = n => n.type === 'Identifier' ? n.name.startsWith('__') ? n.name.slice(2) : n.name === 'globalThis' ? '' : n.name : n.type === 'MemberExpression' && !n.computed && n.property.type === 'Identifier' ? (p => p === null ? null : p === '' ? n.property.name : `${p}_${n.property.name}`)(path(n.object)) : null;
    if (node.type !== 'MemberExpression') return node.type === 'Identifier' && this.link.isName(node.name) && !this.replaced(node.name) ? node.name : null;
    const key = node.property.name;
    if (node.computed || !key || /^(length|name|__proto__|propertyIsEnumerable|hasOwnProperty|isPrototypeOf)$/.test(key)) return null;
    const p = path(node), at = p?.lastIndexOf('_' + key);
    if (p === null) return null;
    if (at <= 0) return this.link.isName(p) && p !== 'TypedArray' && p !== 'null' && !this.replaced(p) ? p : null;
    const owner = p.slice(0, at), name = '__' + p;
    if (owner === 'Porffor' || owner.startsWith('Porffor_') && this.link.isName(name)) return name;
    if (!this.link.isName(owner) && !this.link.isName('__' + owner) || this.replaced(name)) return null;
    if (TYPED_ARRAYS.includes(owner.toLowerCase()) && this.link.isFunction('__TypedArray_' + key)) return '__TypedArray_' + key;
    if (this.link.isName(name)) return name;
    return this.link.isName(name + '$get') && !this.link.isName(name + '$set') ? name : null;
  };
  B.named_ = function (name, av) {
    if (name === 'undefined') return this.em.constV(undefined);
    if (name === 'NaN') return this.em.constV(NaN);
    if (name === 'Infinity') return this.em.constV(Infinity);
    if (!this.link.isName(name) && this.link.isFunction(name + '$get')) { const at = name.indexOf('_prototype_'); return this.callBuiltin(name + '$get', this.named_(at === -1 ? name.slice(2, name.indexOf('_', 2)) : name.slice(0, at + 10), ANY), [], av); }
    return this.result(this.link.isName(name) || name.startsWith('__') ? this.link.value(this.f, name) : this.link.globalGet(this.f, name), av);
  };

  const named = k => {
    const c = typeof k !== 'string' && k.av && !k.av.sym && constOf(k.av);
    return c && typeof c.v === 'string' && !/^[\d-]/.test(c.v) ? c.v : k;
  };
  B.getAny = function (o, k, av = ANY) {
    k = named(k);
    const t = typeOf(o);
    if (typeof k !== 'string') {
      const sym = k.av.sym && this.em.symbolKey(k.av.sym);
      if (sym) {
        this.asked('Symbol_' + sym, o, t);
        const site = this.once() ? null : this.link.site(this.f);
        return site ? this.lib('__Porffor_object_get_icSymbol', [ o, k, site ], av) : this.lib('__Porffor_object_get', [ o, k ], av);
      }
      return this.lib('__Porffor_get_at', [ o, k ], av);
    }
    if (k === 'length') return this.lengthAny(o, t, av);
    this.asked(k, o, t);
    if (GOTTEN.has(k)) {
      const gets = this.link.prototypeGetters(k);
      const own = t == null ? null : gets.find(x => typesOf(ownerOf(x)).some(y => TYPES[y] === t));
      if (own) return this.callBuiltin(own, o, [], av);
      if (t == null && gets.length) {
        const r = this.hold(o), out = this.temp('jsval', 'JV_UNDEFINED');
        this.line(`if (porf_jv_type(${r.code}) == ${TYPES.object}) {`);
        this.line(`${out} = ${this.jv(this.getNamed(r, k, TYPES.object))};`);
        this.line('} else {');
        const n = k === 'byteLength' ? this.temp('i32', `porf_typed_bytes(${r.code})`) : null;
        if (n) this.line(`if (${n} >= 0) ${out} = porf_box_num((double)${n}); else {`);
        this.line(`${out} = ${this.jv(this.lib(this.getter(k, gets), [ r ]))};`);
        this.line(n ? '} }' : '}');
        return jv(out, av);
      }
    }
    return this.getNamed(o, k, t, av);
  };
  // what the program asks for by name has to be included
  B.asked = function (k, o, t) {
    if (k === '__proto__') return;
    this.link.demand(k, !this.em.main && t == null && !!o.maybeGlobal, !this.em.main && (t == null || t === TYPES.proxy || t === TYPES.object || t === TYPES.__porffor_generator));
  };
  const REMEMBERED = new Set([ 'object', 'function', 'promise', 'map', 'set', 'date', 'arraybuffer', 'weakmap', '__porffor_iteratorhelper', '__porffor_asynciterator' ].map(x => TYPES[x]));
  B.getNamed = function (o, k, t = null, av = ANY) {
    const key = this.em.constV(k), hash = hashOf(k);
    if (hash === null) return this.lib('__Porffor_object_get', [ o, key ], av);
    const site = !this.once() && (t == null || REMEMBERED.has(t)) ? this.link.site(this.f) : null;
    if (!site) return this.lib('__Porffor_object_get_withHash', [ o, key, num32(hash) ], av);
    return this.lib('__Porffor_object_get_ic', [ o, piece(C.i32, `(i32)${this.pointerOf(key)}`), site ], av);
  };
  B.pointerOf = function (key) { const [ , seg ] = this.link.string(constOf(key.av).v); return seg === null ? '0u' : `\x01D${seg}\x01`; };
  // the library always means its own
  B.replaced = function (name) { return !this.em.main && this.link.replaced(name); };
  B.lengthAny = function (o, t, av) {
    if (t === TYPES.array) return dbl(`(double)*(u32*)(MEM + (u32)${this.em.conv(o, 'box')})`);
    if (isText(t) || o.av.f === S && !o.av.o.length) return dbl(`(double)*(i32*)(MEM + (u32)${this.em.conv(o, 'box')})`);
    if (t != null && !(t & TYPE_FLAGS.length)) return this.getNamed(o, 'length', t, av);
    const r = this.hold(o), out = this.temp('jsval', 'JV_UNDEFINED');
    this.line(`if (porf_jv_type(${r.code}) == ${TYPES.array}) ${out} = porf_box_num((double)*(u32*)(MEM + (u32)${r.code}.val));`);
    this.line('else {');
    this.asked('length', o, t);
    this.line(`${out} = ${this.jv(this.lib('__Porffor_get_length', [ r ]))};`);
    this.line('}');
    return jv(out, av);
  };
  B.setAny = function (o, k, v) {
    k = named(k);
    const t = typeOf(o), strict = !!this.f.strict;
    if (typeof k !== 'string') {
      const sym = k.av.sym && this.em.symbolKey(k.av.sym);
      if (sym) this.link.demand('Symbol_' + sym);
      if (sym || !(k.av.f & (NUM | O))) return void this.lib(strict ? '__Porffor_object_setStrict' : '__Porffor_object_set', [ o, k, v ]);
      if (this.f.loops && (t == null || t === TYPES.array)) {
        const r = this.hold(o), x = this.hold(v), number = x => (x.rep === 'f64' || x.rep === 'i32' || x.rep === 'i64') && !(x.av.f & ~(NUM | NZ)) && !x.av.o.length;
        const n = number(k) ? null : this.temp('u64', this.em.conv(k, 'box')), at = this.temp('u32', n ? `ISNUM(${n}) ? d2at(UD(${n})) : 4294967295u` : this.elemIndex(k));
        this.line(`if (porf_jv_type(${r.code}) == ${TYPES.array} && ${at} <= 2147483646u && !porf_arr_fixed((u32)${r.code}.val)) porf_arr_set((u32)${r.code}.val, ${at}, ${x.code});`);
        if (number(v)) this.line(`else if (ISBUFFER_J(${r.code}) && typed_put(${r.code}, ${at}, ${x.code}.val)) {}`);
        this.line('else {');
        this.lib(strict ? '__Porffor_set_atStrict' : '__Porffor_set_at', [ r, n ? { ...k, rep: 'box', code: n } : k, x ]);
        this.line('}');
        return;
      }
      return void this.lib(strict ? '__Porffor_set_atStrict' : '__Porffor_set_at', [ o, k, v ]);
    }
    if (k !== '__proto__') this.link.demand(k);
    if (k === 'length' && (t == null || t === TYPES.array)) return void this.lib(strict ? '__Porffor_set_lengthStrict' : '__Porffor_set_length', [ o, v ]);
    const key = this.em.constV(k), hash = hashOf(k), set = strict ? '__Porffor_object_setStrict' : '__Porffor_object_set';
    if (hash === null) return void this.lib(set, [ o, key, v ]);
    const site = !this.once() && (t == null || t === TYPES.object) ? this.link.site(this.f) : null;
    if (!site) return void this.lib(set + '_withHash', [ o, key, v, num32(hash) ]);
    this.lib('__Porffor_object_set_ic', [ o, piece(C.i32, `(i32)${this.pointerOf(key)}`), v, site, num32(strict ? 1 : 0) ]);
  };
  B.deleteAny = function (o, k) {
    const key = typeof k === 'string' ? this.em.constV(k) : this.lib('__ecma262_ToPropertyKey', [ k ]);
    return this.lib(this.f.strict ? '__Porffor_object_deleteStrict' : '__Porffor_object_delete', [ o, key ], BOOLEAN);
  };

  E.symbolKey = function (sym) {
    this.symbolKeys ??= new Map([ ...this.a.realm.globals.get('Symbol').props ].filter(x => typeof x[1].v === 'symbol').map(([ k, p ]) => [ p.v, k ]));
    return this.symbolKeys.get(sym) ?? null;
  };
  E.written = function (name, source) { this.link.write(name, source); return name; };
  const T = x => `Porffor.TYPES.${x}`;
  B.getter = function (k, gets) {
    const cases = gets.map(x => [ typesOf(ownerOf(x)), x ]).filter(x => x[0].length);
    return this.em.written(`__Porffor_get_${k}`, `(o: any): any => {
  switch (Porffor.type(o)) {
${cases.map(([ types, f ]) => `    ${types.map(x => `case ${T(x)}:`).join(' ')} return Porffor.callThis(${f}, o);`).join('\n')}
  }
  return Porffor.get(o, '${k}');
}`);
  };
  // null when nothing in the language has one like that
  B.caller = function (k, count) {
    const { link } = this, all = link.prototypeFunctions(k).filter(x => !this.replaced(x)), hides = link.definesKey(k), args = Array.from({ length: count }, (_, i) => 'a' + i), taken = new Set();
    let cases = '';
    for (const x of all) {
      const owner = ownerOf(x), types = [ ...typesOf(owner) ];
      if (!types.length) continue;
      if (owner === 'Object') { link.include(x); continue; }
      const other = OBJECTS[TYPES[types[0]]];
      if (other && types[0] !== 'bytestring') types.push(other);
      const fresh = types.filter(t => !taken.has(t));
      fresh.forEach(t => taken.add(t));
      if (!fresh.length) continue;
      const call = x === '__Function_prototype_call' ? `Porffor.invoke(r${args.map(a => ', ' + a).join('') || ', undefined'})` : `Porffor.callThis(${[ x, 'r', ...args ].join(', ')})`;
      const own = !hides ? '' : owner === 'Array' ? 'Porffor.IR.loadI32(r, 12) == 0' : HIDING.has(owner) || other ? '__Porffor_object_hasUnderlying(r) == 0' : '';
      const plain = fresh.filter(t => t !== other), boxed = hides ? fresh.filter(t => t === other) : [];
      if (!hides) plain.push(...fresh.filter(t => t === other));
      if (plain.length) cases += `    ${plain.map(t => `case ${T(t)}:`).join(' ')} ${own && HIDING.has(owner) ? `if (${own}) return ${call}; break;` : `return ${call};`}\n`;
      if (boxed.length) cases += `    case ${T(other)}: if (__Porffor_object_hasUnderlying(r) == 0) return ${call}; break;\n`;
    }
    if (!cases) return null;
    // written once all of the program is
    if (!this.em.main) all.forEach(x => link.ask(x));
    let id = 0;
    for (const c of cases) id = Math.imul(id, 31) + c.charCodeAt(0) | 0;
    return this.em.written(`__Porffor_call_${k}_${count}${hides ? 'o' : ''}${(id >>> 0).toString(36)}`, `(${[ 'r', ...args ].map(x => x + ': any').join(', ')}): any => {
  switch (Porffor.type(r)) {
${cases}  }
  const f: any = Porffor.get(r, '${k}');
  return Porffor.invoke(${[ 'f', 'r', ...args ].join(', ')});
}`);
  };

  // args: a list of values, or { list: a value with all of them }
  B.argumentsOf = function (nodes) {
    return nodes.some(x => x?.type === 'SpreadElement') ? { list: this.arrayOf(nodes) } : nodes.map(x => this.evaluate(x));
  };
  B.callSyntax = function (node, av) {
    const { callee } = node, self = node._thisArg ? this.evaluate(node._thisArg) : null;
    if (callee.type === 'Identifier' && this.link.isFunction(callee.name)) return this.callBuiltin(callee.name, self, this.argumentsOf(node.arguments), av, callee);
    if (callee.type === 'MemberExpression') {
      const own = this.builtinName(callee);
      if (own && (this.link.isFunction(own) || own in SPECIAL)) return this.callBuiltin(own, self ?? (own.includes('_prototype_') || own.startsWith('__TypedArray_') ? this.evaluate(callee.object) : null), this.argumentsOf(node.arguments), av, callee);
      const o = self ? null : this.evaluate(callee.object);
      if (o) return this.invoke(o, this.keyOf(callee), this.argumentsOf(node.arguments), av);
    }
    return this.callValueAny(this.evaluate(callee), self ?? this.em.constV(undefined), this.argumentsOf(node.arguments), av);
  };
  B.callBuiltin = function (name, self, args, av = ANY, at = null) {
    const { link } = this;
    if (name === '__JSON_parse' && (args.list || args.length > 1)) link.include('__Porffor_json_reviverUsed');
    if (name === '__Math_min' || name === '__Math_max') if (!args.list && args.length >= 2 && args.length <= 4) {
      const all = args.map(x => this.numberOf(x));
      return dbl(all.reduce((a, b) => this.temp('double', `${name === '__Math_min' ? 'porf_min' : 'porf_max'}(${a}, ${b})`)));
    }
    if (name === '__Math_imul' && !args.list && args.length === 2 && args.every(x => typeOf(x) === TYPES.number)) return { av: NUMBER, rep: 'i32', code: `(int)((u32)${this.int32(args[0])} * (u32)${this.int32(args[1])})` };
    const char = !args.list && args.length === 1 && self && !this.replaced(name) ? this.charCodeOf(name, self, args[0]) : null;
    if (char) return char;
    const special = !args.list && SPECIAL[name]?.(this, args, av, typeOf);
    if (special) return special;
    if (args.list) return this.callValueAny(this.result(link.functionValue(name)), self ?? this.em.constV(undefined), args, av);
    if (name === '__Array_prototype_push' && self && args.length > 0 && args.length <= 16) {
      const r = this.hold(self), vals = args.map(x => this.hold(x));
      return this.pushAll(r, vals, av, () => this.bySignature(name, r, vals));
    }
    return this.bySignature(name, self, args, av, null, at);
  };
  B.pushAll = function (r, vals, av, other) {
    const out = this.temp('jsval', 'JV_UNDEFINED');
    this.line(`if (porf_jv_type(${r.code}) == ${TYPES.array} && porf_arr_plain((u32)${r.code}.val)) ${out} = porf_arr_push_all((u32)${r.code}.val, ${vals.length}, (jsval[]){ ${vals.map(x => x.code).join(', ')} });`);
    this.line('else {');
    this.line(`${out} = ${this.jv(other())};`);
    this.line('}');
    return jv(out, av);
  };
  B.charCodeOf = function (name, self, at) {
    const narrow = name === '__ByteString_prototype_charCodeAt';
    if (!narrow && name !== '__String_prototype_charCodeAt' || typeOf(self) !== (narrow ? TYPES.bytestring : TYPES.string)) return null;
    const whole = at.rep === 'i32' || at.rep === 'i64';
    if (!whole && (at.rep !== 'f64' || at.av.f & U)) return null;
    const s = this.temp('u32', this.address(self.rep === 'jv' ? { ...self, rep: 'box', code: this.em.conv(self, 'box') } : self)), x = whole ? null : this.temp('double', `trunc(${at.code})`), n = this.temp('u32', whole ? this.elemIndex(at) : `${x} != ${x} ? 0u : d2at(${x})`);
    return dbl(this.temp('double', `${n} < *(u32*)(MEM + ${s}) ? (double)${narrow ? `MEM[${s} + ${n} + 4]` : `*(u16*)(MEM + ${s} + ${n} * 2 + 4)`} : NAN`));
  };
  B.bySignature = function (name, self, args, av = ANY, target = null) {
    const { link } = this, sig = link.signatureOf(name), list = [];
    if (!sig) throw new Error('nothing called ' + name);
    if (!self && !target && sig.params.some(x => x[0] === '#this') && /^__(?!Porffor_|ecma262_)/.test(name) && !name.includes('_prototype_')) { const owner = name.slice(2, name.indexOf('_', 2)); if (link.isName(owner)) self = this.named_(owner, ANY); }
    if (name === 'Number' && !args.length) args = [ this.em.constV(0) ];
    let n = 0;
    for (const [ p ] of sig.params) switch (p) {
      case '#newtarget': list.push(target ? this.raw(target) : undef); break;
      case '#this': list.push(target ? piece(C.jsval, 'porf_unpack(NULL_B)') : self ? self : this.em.constV(undefined)); break;
      case '#allargs': list.push(this.arrayOf(args.map(v => ({ type: 'Value', v })), false)); break;
      case '#rest': list.push(this.arrayOf(args.slice(n).map(v => ({ type: 'Value', v })))); break;
      default: list.push(args[n++] ?? this.em.constV(undefined));
    }
    if (!link.include(name).internal) list.push(...args.slice(n));
    return this.lib(name, list, av);
  };
  B.invoke = function (o, k, args, av = ANY) {
    const { link } = this, t = typeOf(o);
    if (typeof k !== 'string') return this.callValueAny(this.getAny(o, k), o, args, av);
    if (args.list) {
      const r = this.hold(o);
      return this.callValueAny(this.getAny(r, k), r, args, av);
    }
    if (t != null) {
      const names = t === TYPES.bytestring ? [ 'ByteString', 'String' ] : [ TYPE_NAMES[t]?.replace(/^__porffor_/, 'Porffor_') ];
      if (TYPED_ARRAYS.some(x => TYPES[x] === t)) names.push('TypedArray');
      const own = link.prototypeFunctions(k).find(x => names.includes(ownerOf(x)));
      if (own && !this.replaced(own) && !(link.definesKey(k) && HIDING.has(ownerOf(own)))) {
        if (own === '__Function_prototype_call') return this.callValueAny(o, args[0] ?? this.em.constV(undefined), args.slice(1), av);
        return this.callBuiltin(own, o, args, av);
      }
    }
    const f = this.caller(k, args.length);
    if (!this.em.main) link.demandIterator(k);
    if (!f) {
      const r = this.hold(o);
      return this.callValueAny(this.getAny(r, k), r, args, av);
    }
    this.asked(k, o, t);
    const r = this.hold(o), vals = args.map(x => this.hold(x));
    if (k === 'charCodeAt' && vals.length === 1 && (t == null || t === TYPES.bytestring) && !this.replaced('__ByteString_prototype_charCodeAt')) {
      const out = this.temp('jsval', 'JV_UNDEFINED'), at = vals[0].code;
      this.line(`if (porf_jv_type(${r.code}) == ${TYPES.bytestring} && JISNUM(${at}) && ${at}.val >= 0.0 && ${at}.val < (double)*(i32*)(MEM + (u32)${r.code}.val)) ${out} = porf_box_num((double)*(u8*)(MEM + (u32)${r.code}.val + (u32)${at}.val + 4));`);
      this.line('else {');
      this.line(`${out} = ${this.jv(this.lib(f, [ r, ...vals ]))};`);
      this.line('}');
      return jv(out, av);
    }
    if (k === 'push' && vals.length > 0 && vals.length <= 16 && !this.replaced('__Array_prototype_push')) return this.pushAll(r, vals, av, () => this.lib(f, [ r, ...vals ]));
    return this.lib(f, [ r, ...vals ], av);
  };
  B.callValueAny = function (f, self, args, av = ANY) {
    if (args.list) return this.result(callValue(this.raw(f), this.raw(self), [], { list: this.raw(args.list) }), av);
    return this.result(callValue(this.raw(f), this.raw(self), args.map(x => this.raw(x))), av);
  };
  B.newAny = function (callee, args, av = ANY) {
    const { link } = this, name = callee.type === 'Identifier' ? callee.name : callee.type === 'MemberExpression' ? this.builtinName(callee) : null;
    if (name && link.isFunction(name) && !args.list) {
      const sig = link.signatureOf(name);
      if (sig && !sig.params.some(x => x[0] === '#newtarget')) { this.line(this.throwText('TypeError', `${name.startsWith('__') ? name.slice(2).replaceAll('_', '.') : name} is not a constructor`)); return this.em.constV(undefined); }
      return this.bySignature(name, null, args, av, this.result(link.functionValue(name)));
    }
    const f = this.hold(name ? this.named_(name) : this.evaluate(callee)), site = link.site(this.f);
    this.line(`if (!${this.em.conv(this.lib('__ecma262_IsConstructor', [ f ], BOOLEAN), 'b')}) ${this.throwText('TypeError', 'value is not a constructor')}`);
    const self = this.lib('__Porffor_object_newFrom', [ this.getAny(f, 'prototype'), num32(4), site ?? num32(0) ]);
    return this.result(callValue(this.raw(f), this.raw(self), args.list ? [] : args.map(x => this.raw(x)), { target: this.raw(f), list: args.list ? this.raw(args.list) : null }), av);
  };

  B.arrayOf = function (nodes, seen = true) {
    const { link } = this, made = code => ({ av: OBJECT, rep: 'box', code: `(${KINDS(TYPES.array)} | (u64)${code})`, type: TYPES.array });
    if (seen) link.uses(TYPES.array);
    const items = nodes.length ? this.staticItems(nodes) : null;
    if (items) return made(this.temp('u32', `porf_arr_clone_static(${this.dataOf(link.staticArray(this.f, items))})`));
    if (nodes.length && nodes.length <= 16 && nodes.every(x => x && x.type !== 'SpreadElement')) return made(this.temp('u32', `porf_arr_of(${nodes.length}, (jsval[]){ ${nodes.map(x => this.jv(this.evaluate(x))).join(', ')} })`));
    const a = this.temp('u32', `porf_arr_new(0, ${Math.max(nodes.length, 2)})`), self = made(a);
    for (const x of nodes) {
      if (!x) this.line(`porf_arr_set_len(${a}, *(u32*)(MEM + ${a}) + 1);`);
        else if (x.type === 'SpreadElement') this.lib('__Porffor_array_spread', [ self, this.evaluate(x.argument) ]);
        else this.line(`(void)porf_arr_push(${a}, ${this.jv(this.evaluate(x))});`);
    }
    return self;
  };
  const KINDS = t => `0x${(0xfff8000000000000n | BigInt(t) << 43n).toString(16)}ull`;
  B.dataOf = function (id) { return `\x01D${id}\x01`; };
  B.staticItems = function (nodes) {
    const out = [];
    for (const x of nodes) {
      if (!x) { out.push({ hole: true }); continue; }
      const c = x.type === 'Literal' && !x.regex && x.bigint == null ? { v: x.value } : x.type === 'Value' && !x.v.av.sym ? constOf(x.v.av) : null;
      if (!c) return null;
      if (typeof c.v === 'number') out.push({ num: c.v });
        else if (typeof c.v === 'boolean') out.push({ jvType: TYPES.boolean, payload: c.v ? 1 : 0 });
        else if (c.v === null) out.push({ jvType: TYPES.object, payload: 0 });
        else if (typeof c.v === 'string') { const [ type, seg ] = this.link.string(c.v); out.push(seg === null ? { jvType: type, payload: 0 } : { str: seg, jvType: type }); }
        else return null;
    }
    return out;
  };
  B.objectOf = function (keys, values) {
    const { link } = this, plain = keys.length <= 1024 && new Set(keys).size === keys.length && keys.every(k => hashOf(k) !== null);
    link.uses(TYPES.object);
    if (!plain) {
      const o = this.hold(this.lib('__Porffor_object_new', [ num32(2) ], OBJECT));
      let i = 0;
      for (const k of keys) {
        const v = values[i++];
        if (k === '__proto__') this.lib('__Porffor_object_setPrototype', [ o, v ]); else this.lib('__Porffor_object_expr_init', [ o, this.em.constV(k), v ]);
      }
      return { ...o, type: TYPES.object };
    }
    const vals = values.map(x => this.hold(x));
    const o = this.hold(this.lib('__Porffor_object_new', [ num32(Math.max(keys.length, 2)) ], OBJECT)), p = `(u32)${o.code}.val`;
    if (keys.length) {
      vals.forEach((v, i) => this.line(`*(f64*)(MEM + ${p} + ${24 + i * 8 + (i >> 3 << 3)}u) = ${v.code}.val; *(u8*)(MEM + ${p} + ${16 + i + (i >> 3 << 6)}u) = (u8)${v.code}.type;`));
      this.line(`*(u16*)(MEM + ${p}) = ${keys.length};`);
      const names = () => this.arrayOf(keys.map(value => ({ type: 'Literal', value })));
      const site = this.once() ? null : link.site(this.f);
      if (!site) this.lib('__Porffor_object_literalShape', [ o, link.scratch(this.f), names() ]);
        else {
          const at = this.temp('u32', site.text);
          this.line(`if (*(u32*)(MEM + ${at}) == 0) {`);
          this.lib('__Porffor_object_literalShape', [ o, piece(C.u32, at), names() ]);
          this.line(`} else *(u16*)(MEM + ${p} + 6) = (u16)*(u32*)(MEM + ${at});`);
        }
    }
    return { ...o, type: TYPES.object };
  };

  B.numberOf = function (v) {
    if (typeOf(v) === TYPES.number) return this.temp('double', this.em.conv(v, 'f64'));
    const x = this.hold(v);
    return this.temp('double', `JISNUM(${x.code}) ? ${x.code}.val : ${this.numeric(x)}`);
  };
  B.numeric = function (x) { return `(${this.link.call('__ecma262_ToNumeric', [ this.raw(x) ]).text}).val`; };
  B.arithmetic = function (op, a, b) {
    switch (op) {
      case '+': case '-': case '*': case '/': return `(${a} ${op} ${b})`;
      case '%': return `js_mod(${a}, ${b})`;
      case '**': return `js_pow(${a}, ${b})`;
    }
    const [ l, r ] = [ a, b ].map(x => `porf_to_uint32(${x})`);
    if (op === '>>>') return `(double)(${l} >> (${r} & 31))`;
    return `(double)((i32)${l} ${op} ${op === '<<' || op === '>>' ? `(i32)(${r} & 31)` : `(i32)${r}`})`;
  };
  B.binaryAny = function (op, a, b, right = null) {
    const { link } = this, s = typeOf(a), t = typeOf(b), numbers = s === TYPES.number && t === TYPES.number;
    if (op === 'instanceof') return this.instanceAny(a, b, right);
    if (op === 'in') {
      const k = constOf(a.av);
      if (typeof k?.v === 'string') this.asked(k.v, b, t);
      const site = k && typeof k.v === 'string' && hashOf(k.v) !== null && String(Number(k.v)) !== k.v && !this.once() ? link.site(this.f) : null;
      if (site) return this.lib('__Porffor_object_in_ic', [ b, piece(C.i32, `(i32)${this.pointerOf(this.em.constV(k.v))}`), site ], BOOLEAN);
      return this.lib('__Porffor_object_in', [ b, a ], BOOLEAN);
    }
    const nil = v => { const c = !v.av.sym && constOf(v.av); return !!c && c.v == null; };
    if (/^[!=]==?$/.test(op)) {
      const no = op[0] === '!' ? '!' : '';
      if (numbers) return bool(`(${this.em.conv(a, 'f64')} ${no ? '!=' : '=='} ${this.em.conv(b, 'f64')})`);
      if (op.length === 3) {
        for (const [ x, y ] of [ [ a, b ], [ b, a ] ]) {
          const c = !x.av.sym && constOf(x.av);
          if (c && typeof c.v === 'string' && oneByte(c.v)) return bool(`${no}porf_str_is(${this.jv(y)}, ${this.pointerOf(x)}, ${c.v.length}u)`);
        }
        return bool(`${no}porf_strict_eq(${this.jv(a)}, ${this.jv(b)})`);
      }
      if (nil(a) || nil(b)) return bool(`${no}porf_nullish(${this.jv(nil(a) ? b : a)})`);
      if (s != null && s === t || isText(s) && isText(t)) return bool(`${no}porf_strict_eq(${this.jv(a)}, ${this.jv(b)})`);
      const l = this.hold(a), r = this.hold(b), out = this.temp('i32', `porf_loose_eq(${l.code}, ${r.code})`);
      this.line(`if (${out} == 2) ${out} = ${link.call('__Porffor_looseEq', [ this.raw(l), this.raw(r) ]).text};`);
      return bool(`(${no}${out})`);
    }
    if (op in ORDER) {
      if (numbers) return bool(`(${this.em.conv(a, 'f64')} ${op} ${this.em.conv(b, 'f64')})`);
      link.include('__Porffor_compare');
      return bool(`${ORDER[op]}(${this.jv(a)}, ${this.jv(b)})`);
    }
    if (numbers) return dbl(this.temp('double', this.arithmetic(op, this.em.conv(a, 'f64'), this.em.conv(b, 'f64'))));
    if (op === '+') {
      if (isText(s) || isText(t) || a.av.f === S && !a.av.o.length || b.av.f === S && !b.av.o.length) {
        const text = [ s, t ].every(isText), [ l, r ] = text ? [ a, b ] : [ a, b ].map((x, n) => typeOf(x) != null && typeOf(x) !== TYPES.object && typeOf(x) <= TYPES.bigint || isText(typeOf(x)) || x.av.f === S && !x.av.o.length ? x : this.lib('__ecma262_ToPrimitive', [ x, this.em.constV('default') ]));
        return this.lib(text ? '__Porffor_strcat' : '__Porffor_concatStrings', [ l, r ], STRING);
      }
      const l = this.hold(a), r = this.hold(b);
      return jv(this.temp('jsval', `JISNUM(${l.code}) && JISNUM(${r.code}) ? porf_box_num(${l.code}.val + ${r.code}.val) : ${link.call('__Porffor_add', [ this.raw(l), this.raw(r) ]).text}`));
    }
    if (!link.bigints()) return dbl(this.temp('double', this.arithmetic(op, this.numberOf(a), this.numberOf(b))));
    const l = this.hold(a), r = this.hold(b);
    return jv(this.temp('jsval', `JISNUM(${l.code}) && JISNUM(${r.code}) ? porf_box_num(${this.arithmetic(op, `${l.code}.val`, `${r.code}.val`)}) : ${link.call('__Porffor_arithmetic', [ num32(OPS[op]), this.raw(l), this.raw(r) ]).text}`));
  };
  B.instanceAny = function (a, b, right) {
    const { link } = this, name = right?.type === 'Identifier' ? right.name : null;
    if (link.definesKey('#hasInstance')) link.include('__Porffor_object_hasInstanceUsed');
    let type = name && TYPES[name.toLowerCase()];
    if (type != null && name === TYPE_NAMES[type] && link.isFunction(name) && !name.endsWith('Error') && name !== 'Object') {
      if (OBJECTS[type]) type = TYPES[OBJECTS[type]];
      const x = this.hold(a), is = () => this.lib('__Porffor_object_instanceofType', [ x, num32(type), link.prototypeAddress(name) ], BOOLEAN);
      if (!link.proxies()) return is();
      const out = this.temp('int', '0');
      this.line(`if (porf_jv_type(${x.code}) == ${TYPES.proxy}) {`);
      this.line(`${out} = ${this.em.conv(this.lib('__Porffor_object_instanceof', [ x, b ], BOOLEAN), 'b')};`);
      this.line('} else {');
      this.line(`${out} = ${this.em.conv(is(), 'b')};`);
      this.line('}');
      return bool(out);
    }
    return this.lib('__Porffor_object_instanceof', [ a, b ], BOOLEAN);
  };
  B.unaryAny = function (op, v) {
    const { link } = this, t = typeOf(v), number = t === TYPES.number;
    switch (op) {
      case '+': return number ? v : dbl(this.em.conv(this.lib('__ecma262_ToNumber', [ v ], NUMBER), 'f64'));
      case '-': case '~': {
        const of = d => op === '-' ? `(-${d})` : `(double)~(i32)porf_to_uint32(${d})`;
        if (number) return dbl(of(this.temp('double', this.em.conv(v, 'f64'))));
        if (!link.bigints()) return dbl(of(this.numberOf(v)));
        const x = this.hold(v);
        return jv(this.temp('jsval', `JISNUM(${x.code}) ? porf_box_num(${of(`${x.code}.val`)}) : ${link.call(op === '-' ? '__Porffor_negate' : '__Porffor_not', [ this.raw(x) ]).text}`));
      }
      case '!': return bool(`(!(${this.truth(v)}))`);
      case 'typeof': return this.lib('__Porffor_typeof', [ v ], STRING);
    }
    throw new Error('general unary ' + op);
  };

  // sloppy functions never see undefined or a primitive
  B.receiverValue = function (av) {
    const { f } = this;
    if (!f.constr && !f.method) return this.named_('globalThis', av);
    if (!f.strict && !f.onlyConstr && !f.keepsThis) f.sloppyThis = this.em.sloppyThis();
    return jv('tthis', av);
  };
  B.settleThis = function (f) { this.f = f; this.receiverValue(ANY); };
  E.sloppyThis = function () {
    return this.helper('#sloppy_this', [ { name: '#v', type: C.jsval } ], C.jsval, b => {
      const v = jv('tv');
      b.line('if (porf_nullish(tv)) {');
      b.line(`return ${b.jv(b.named_('globalThis'))};`);
      b.line('}');
      b.line(`return JMAYOBJECT(tv) ? tv : ${b.jv(b.lib('__ecma262_ToObject', [ v ]))};`);
    });
  };
};
