// the language's own functions, each compiled once something uses it
import { TYPES } from '../types.js';
import sources from '../builtins/sources.js';
import parse from '../parser/index.js';
import resolve from '../syntax/scope.js';
import { keysOf } from '../syntax/walk.js';
import { resultOf, rawOf, typesOf } from './results.js';
import { Interp } from '../analyze/interp.js';
import { C, piece, undef } from '../emit/c.js';
import { ANY, UNDEF, OBJECT, constOf } from '../analyze/value.js';
import { declared, valueOf, kind } from './annotations.js';
import { known, repOf } from '../emit/intrinsics.js';
import { LIBRARY_LENGTHS } from './names.js';

export default Body => {
  const B = Body.prototype;
  B.libraryParam = function (what, n) {
    const p = this.c.sig.params.find(p => p.kind === what && (what !== 'arg' || p.n === n));
    if (!p) return { av: UNDEF, rep: 'box', code: 'JV_UNDEFINED_BITS' };
    if (p.type !== C.jsval) { const t = kind(p.type); return { av: known(t), rep: repOf(t), code: p.code, t }; }
    return { av: ANY, rep: 'box', code: `porf_pack(${p.code})` };
  };
  B.libraryReturn = function (v) {
    const { sig } = this.c;
    if (sig.ret === C.none) return this.line('return;');
    if (sig.ret !== C.jsval) return this.line(`return ${sig.ret === C.f64 ? this.payload(v) : this.integer(v, sig.ret)};`);
    const x = sig.type != null && sig.type !== TYPES.undefined && sig.type !== TYPES.number ? this.castTo(v, valueOf(sig.type)) : v;
    this.line(`return ${this.em.conv(x, 'jv')};`);
  };
  B.guard = function (f) {
    const { blocks } = this.c.ssa, pure = i => /^(param|const|rawbin|cast|rawlen|env|this|flagless)$/.test(i.op) || i.op === 'intrinsic' && /^(type|IR\.(load|ptr)|object\.maybe)/.test(i.x.path) || i.op === 'bin' && /^[!=]==?$/.test(i.x);
    const run = b => {
      const out = [];
      for (;;) {
        for (const i of b.ins.slice(0, -1)) { if (!pure(i)) return null; if (this.used.has(i) && !this.isConst(i) && !/^(param|cast|this)$/.test(i.op)) out.push(i); }
        if (b.last().op !== 'jmp') return { b, ins: b.ins.slice(0, -1), size: out.length, term: b.last() };
        if (b.succs[0].preds.length !== 1) return null;
        const next = run(b.succs[0]);
        return next && { ...next, ins: [ ...b.ins.slice(0, -1), ...next.ins ], size: out.length + next.size };
      }
    };
    const start = run(blocks[0]);
    if (!start || start.term.op !== 'br' || start.term.a[0].op === 'flag' || start.size > 6) return;
    for (const n of [ 0, 1 ]) {
      const end = run(start.b.succs[n]);
      if (!end || end.term.op !== 'ret' || end.size > 4 || start.b.succs[n].preds.length !== 1) continue;
      const g = this.apart(), to = { name: f.name, params: f.params, locals: Object.create(null), internal: true, strict: true };
      g.used = new Set([ ...start.ins, ...end.ins ].filter(i => this.used.has(i)));
      g.begin(to);
      for (const i of start.ins) g.instr(i);
      const t = g.truth(g.val(start.term.a[0]));
      g.line(`if (${n === 0 ? t : `!(${t})`}) {`);
      for (const i of end.ins) g.instr(i);
      g.ret(end.term);
      g.line('}');
      g.end('');
      if (!to.body.some(x => x.text.includes('\x01Q'))) f.guard = to;
      return;
    }
  };
  // blocks behind a flag are only written when it is on
  B.libraryBody = function () {
    this.shown = new Set();
    this.on = new Set();
    this.views = new Map();
    this.show(this.c.ssa.blocks[0]);
  };
  B.show = function (from) {
    const list = [], work = [ from ];
    while (work.length) {
      const b = work.pop();
      if (this.shown.has(b) || !this.v.reach[b.id]) continue;
      this.shown.add(b);
      list.push(b);
      if (b.last().op !== 'br' || b.last().a[0].op !== 'flag') { work.push(...b.succs); continue; }
      const on = this.link.flag(b.last().a[0].x);
      if (on) this.on.add(b);
      work.push(b.succs[on ? 0 : 1]);
    }
    list.sort((x, y) => x.id - y.id);
    for (const b of list) this.block(b);
  };
  B.flagged = function (b, flag) {
    if (this.on.has(b)) return this.line(this.jump(b, b.succs[0]));
    const jump = to => {
      const saved = this.lines;
      this.lines = [];
      this.line(this.jump(b, to));
      const text = this.lines.join('\n');
      this.lines = saved;
      return text;
    };
    this.flush();
    const at = { text: jump(b.succs[1]) };
    this.f.body.push(at);
    this.link.whenFlag(flag, () => {
      at.text = jump(b.succs[0]);
      this.show(b.succs[0]);
      this.end('goto Lb0;');
    });
  };
  B.madeFor = function (newt) {
    const proto = this.gen({ type: 'MemberExpression', object: this.operand(newt), property: { type: 'Identifier', name: 'prototype' }, computed: false, optional: false });
    return { av: OBJECT, rep: 'box', code: this.temp('u64', `porf_pack(${this.link.call('__Porffor_object_newFrom', [ this.arg(proto), piece(C.i32, '4'), this.link.site(this.f) ]).text})`) };
  };
  B.shared = function (name, type) {
    const init = this.em.inits.get(name);
    return this.link.libraryVariable(name, type, () => {
      if (init.call) return this.link.call(init.call, []);
      if (type !== C.jsval) return piece(type, String(Number(init.v)));
      const v = this.em.constV(init.v);
      return piece(type, `porf_unpack(${v.rep === 'box' ? v.code : this.em.conv(v, 'box')})`);
    }, init.call ? 2 : 0);
  };
  B.libraryOp = function (i) {
    switch (i.op) {
      case 'libget': {
        const g = this.shared(i.x, i.t?.ir ?? C.jsval).text;
        return this.assign(i, i.t && i.t.ir !== 'jsval' ? { av: known(i.t), rep: repOf(i.t), code: `(${i.t.ir})${g}` } : this.packed(g, null));
      }
      case 'libset': {
        const t = i.a[0].t, g = this.shared(i.x, t?.ir ?? C.jsval).text, v = this.val(i.a[0]);
        return this.line(`${g} = ${t && t.ir !== 'jsval' ? t.ir === 'f64' ? this.payload(v) : this.integer(v, t.ir) : `porf_unpack(${this.em.conv(v, 'box')})`};`);
      }
      case 'libcall': {
        if (/^__Porffor_(object_get|regex_getData)$/.test(i.x.name)) {
          const k = this.av(i.a[1]), name = k.sym ? [ ...this.a.realm.globals.get('Symbol').props ].find(x => x[1].v === k.sym)?.[0] : constOf(k)?.v;
          if (typeof name === 'string' && name !== 'constructor') this.link.demand((k.sym ? 'Symbol_' : '') + name);
        }
        if (i.a.length === 2 && i.x.name.endsWith('_charCodeAt')) {
          const r = this.charCodeOf(i.x.name, this.val(i.a[0]), this.val(i.a[1]));
          if (r) return this.assign(i, i.t ? this.castTo(r, i.t) : r);
        }
        const sig = this.link.signatureOf(i.x.name), args = [];
        let n = 0;
        if (i.x.thisv) n = 1;
        for (const [ name, type ] of sig.params) {
          if (name === '#rest') { args.push(this.arg(this.gen({ type: 'ArrayExpression', elements: i.a.slice(n).map(x => this.operand(this.val(x))) }))); continue; }
          if (name === '#allargs') { args.push(this.arg(this.gen({ type: 'ArrayExpression', elements: i.a.slice(i.x.thisv ? 1 : 0).map(x => this.operand(this.val(x))) }))); continue; }
          const v = name === '#this' ? i.x.thisv ? i.a[0] : null : name === '#newtarget' ? null : i.a[n++];
          args.push(v ? this.arg(this.val(v)) : undef);
        }
        if (!this.link.include(i.x.name).internal) for (const x of i.a.slice(n)) args.push(this.arg(this.val(x)));
        const call = this.link.call(i.x.name, args);
        let r = call.text;
        if (sig.ret !== C.jsval && call.type === C.jsval) r = `(${sig.ret === C.f64 ? 'f64' : sig.ret})(${r}).val`;
        if (!this.used.has(i) || sig.ret === C.none || !i.uses.length) { this.line(`(void)${r};`); if (this.used.has(i) && i.uses.length) this.assign(i, this.em.constV(undefined)); return; }
        if (i.t && i.t.ir !== 'jsval') return this.assign(i, { av: known(i.t), rep: repOf(i.t), code: `(${i.t.ir})${r}`, effect: true });
        return this.assign(i, sig.ret === C.jsval ? { ...this.packed(r, i.t), effect: true } : { av: known(i.t), rep: repOf(i.t), code: r, effect: true });
      }
    }
  };
};

let index = null;
export const forget = () => { index = null; };
const places = () => {
  if (index) return index;
  index = new Map();
  const alias = [];
  for (const source of sources) {
    const text = source.replace(/\becma262\.(\w+)(?:\.(Number|String)\b)?/g, (_, a, b) => `__ecma262_${a}${b ? '_' + b : ''}`);
    let last = null;
    for (const m of text.matchAll(/^(?:export )?(?:const|let) +([\w$]+)(?::[^=\n]*)? =( *(?:async )?(?:function|\(|<))?|^export \{ (\w+) as (\w+) \};$/gm)) {
      if (last) last.end = m.index;
      if (m[3]) { alias.push([ m[4], m[3] ]); last = null; continue; }
      index.set(m[1], last = { text, start: m.index, end: text.length, function: !!m[2], node: null });
    }
  }
  for (const [ to, from ] of alias) { index.set(to, index.get(from)); index.delete(from); }
  for (const [ name, x ] of [ ...index ]) if (!x.function) {
    const y = parse(x.text.slice(x.start, x.end), { module: true, ts: true }).body[0], { id, init } = (y.declaration ?? y).declarations[0];
    x.type = id.typeAnnotation;
    if (!init || init.type === 'Identifier' && init.name === 'undefined') x.init = { v: undefined };
      else if (init.type === 'Literal') x.init = { v: init.value };
      else if (init.type === 'UnaryExpression') x.init = { v: -init.argument.value };
      else {
        x.init = { call: `#init_${name}` };
        index.set(x.init.call, { function: true, node: { type: 'ArrowFunctionExpression', params: [], body: init, expression: true, async: false, generator: false, start: init.start, end: init.end } });
      }
  }
  return index;
};
const nodeOf = name => {
  const x = places().get(name);
  if (!x.node) {
    const y = parse(x.text.slice(x.start, x.end), { module: true, ts: true }).body[0];
    x.node = (y.declaration ?? y).declarations[0].init;
  }
  return x.node;
};

// the C type and which of TYPES, null for any
const INT_TYPES = { __proto__: null, i8: 'i32', u8: 'i32', i16: 'i32', u16: 'i32', u31: 'i32', i32: 'i32', u32: 'u32', i64: 'i64', u64: 'u64', f64: 'f64' };
const read = (a, promised = false) => {
  while (a?.typeAnnotation && !/^TS(Function|Constructor)Type$|^TSTypePredicate$/.test(a.type)) a = a.typeAnnotation;
  if (promised && a?.type === 'TSTypeReference' && a.typeName?.name === 'Promise') a = a.typeParameters?.params?.[0];
  if (!a) return { ir: null, types: null };
  if (a.type === 'TSUnionType') { const all = a.types.map(x => read(x).types); return { ir: null, types: [ ...new Set(all.flatMap(x => x ?? [])) ], union: true }; }
  const name = a.typeName ? a.typeName.name : /^TS(Function|Constructor)Type$/.test(a.type) ? 'function' : a.type === 'TSTypePredicate' ? a.asserts ? 'undefined' : 'boolean' :
    a.type === 'TSArrayType' ? 'array' : a.type.endsWith('Keyword') ? a.type.slice(2, -7).toLowerCase().replace('void', 'undefined') : null;
  const type = name === null ? null : name in INT_TYPES ? TYPES.number : TYPES[name.toLowerCase()] ?? null;
  return { ir: INT_TYPES[name] ?? null, types: type === null ? null : [ type ] };
};
const usesArguments = x => {
  if (!x || typeof x !== 'object') return false;
  if (Array.isArray(x)) return x.some(usesArguments);
  if (x.type === 'Identifier' && (x.name === 'arguments' || x.name === '_argc')) return true;
  if (x.type === 'MemberExpression' && !x.computed) return usesArguments(x.object);
  for (const k in x) if (k[0] !== '_' && k !== 'type' && k !== 'typeAnnotation' && k !== 'returnType' && x[k] && typeof x[k] === 'object') {
    if (/^Function/.test(x[k].type)) continue;
    if (usesArguments(x[k])) return true;
  }
  return false;
};
export const define = (name, node) => {
  const arrow = node.type === 'ArrowFunctionExpression', async = !!node.async, generator = !!node.generator;
  const self = !arrow && node.params[0]?.name === 'this' ? node.params[0] : null, own = node.params.filter(p => p !== self && p.name !== '_argc');
  const d = { params: [], retType: C.jsval, self: self?.typeAnnotation ? read(self.typeAnnotation).types?.[0] ?? null : null };
  const gives = node.returnType ? read(node.returnType, async && !generator) : null;
  let constructs = !arrow && !async && !generator && !self;
  if (gives?.ir) { d.retType = C[gives.ir]; constructs = false; }
  let types = gives?.types ?? [], all = gives !== null && gives.types !== null && !gives.union;
  if (gives && !/^__(Porffor|ecma262)_|^#/.test(name)) {
    d.result = resultOf(node.returnType, own.map(p => p.typeAnnotation ?? p.left?.typeAnnotation), (node.typeParameters?.params ?? []).map(x => x.name?.name ?? x.name));
    const raw = !async && !generator && rawOf(d.result);
    if (raw) { d.retType = C[raw]; constructs = false; }
    ({ types, all } = typesOf(d.result));
    types = [ ...types ];
  }
  if (types.length === 1 && all && !(d.result && async && !generator)) d.returnType = types[0];
    else if (types.length) d.returnTypes = types;
  if (constructs) d.params.push([ '#newtarget', C.jsval ], [ '#this', C.jsval ]);
    else if (self || !arrow && (async || generator)) d.params.push([ '#this', C.jsval ]);
  let length = null, n = 0;
  for (const p of own) {
    if (p.type === 'RestElement') { length ??= n; d.params.push([ '#rest', C.jsval ]); d.hasRestArgument = true; n++; continue; }
    if (p.type === 'AssignmentPattern') length ??= n;
    const a = p.type === 'AssignmentPattern' ? p.typeAnnotation ?? p.left.typeAnnotation : p.optional ? null : p.typeAnnotation;
    d.params.push([ (p.left ?? p).name, C[read(a).ir] ?? C.jsval ]);
    n++;
  }
  if (!arrow && (node.params.some(p => p.name === '_argc') || usesArguments(node.body))) { d.usesArguments = true; d.params.push([ '#allargs', C.jsval ]); }
  d.jsLength = LIBRARY_LENGTHS[name] ?? length ?? n;
  if (constructs) d.constr = true;
  if (async) d.async = true;
  if (generator) d.generator = true;
  return d;
};

const functionsIn = (x, fn) => {
  if (!x || typeof x !== 'object') return;
  if (Array.isArray(x)) { for (const y of x) functionsIn(y, fn); return; }
  if (/Function/.test(x.type) && x.params) fn(x);
  for (const k of keysOf(x)) functionsIn(x[k], fn);
};
// analyse: makes an analysis, emitter: writes functions with one
export const open = (link, realm, analyse, emitter) => {
  const root = resolve({ type: 'Program', body: [], sourceType: 'module' }, { module: true }), it = new Interp(realm, root);
  it.watched = null;
  it.run({ type: 'Program', body: [] });
  const a = analyse(it, root), em = emitter(a);
  em.inits = { get: name => places().get(name).init };
  const info = { variables: { has: name => places().get(name)?.function === false }, knows: name => link.signatureOf(name) !== null, gives: name => {
    const s = link.signatureOf(name);
    if (link.standIn?.(name, true) && s.ret === C.jsval) return null;
    return s.ret !== C.jsval && s.ret !== C.none ? kind(s.ret) : s.type != null ? valueOf(s.type) : null;
  } };
  const variables = new Map();
  const variable = name => {
    const x = places().get(name);
    if (x?.function !== false) return null;
    if (!variables.has(name)) variables.set(name, { name, type: x.type, kind: 'let', scope: root.scope });
    return variables.get(name);
  };
  return {
    layout: em.layout,
    startup: () => em.startup(),
    finish() { em.finish(); em.image.finish(); },
    compile(name, func, sig = link.signatureOf(name), node = null) {
      // what is known goes into its tree, so it is good for one program
      if (!node) { node = nodeOf(name); const x = places().get(name); if (x.text) x.node = null; else node = structuredClone(node); }
      const types = new Map();
      functionsIn(node, x => {
        if (x.params[0]?.name === 'this') types.set(x, declared(x.params.shift().typeAnnotation));
        if (x.params[0]?.name === '_argc') x.params.shift();
      });
      const program = { type: 'Program', sourceType: 'module', body: [ { type: 'VariableDeclaration', kind: 'const', declarations: [ { type: 'VariableDeclarator', id: { type: 'Identifier', name }, init: node } ] } ] };
      const own = resolve(program, { module: true, outside: variable });
      functionsIn(node, x => { x._f.library = info; x._f.thisType = types.get(x) ?? null; });
      const f = node._f;
      f.shared = true;
      if (/^__(?!Porffor_(?!Generator_))(.*)_prototype_/.test(name)) f.method = name.replace(/^__(Porffor_)?/, '').replace('_prototype_', '.prototype.');
      if (sig.params[0]?.[0] === '#newtarget' && sig.ret === C.jsval && !/^#|^(Symbol|BigInt)$/.test(name)) f.constructed = name;
      const cls = a.clsOf(it.declare(program, own, name));
      a.frozen = false;
      a.enterGeneric(cls);
      const c = a.genericClone(cls);
      a.settleAll();
      a.frozen = true;
      em.layout.environments();
      em.library(c, sig, func);
    }
  };
};

export const names = () => [ ...places() ].filter(x => x[1].function).map(x => x[0]);
export const addFunction = (name, source) => { if (!places().has(name)) index.set(name, { text: `const ${name} = ${source};`, start: 0, end: source.length + name.length + 10, function: true, node: null }); };
export const definition = name => { const x = places().get(name); return x.definition ??= define(name, nodeOf(name)); };
