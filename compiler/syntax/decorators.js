// results are kept in variables of the class's scope, $$ names can't clash with the program's
import parse from './parse.js';
import { keysOf } from './walk.js';

const RUNTIME = `
function $$fn(v) {
  if (typeof v !== 'function') throw new TypeError('Decorators must return a function');
  return v;
}
function $$key(k) { return typeof k === 'symbol' ? k : \`\${k}\`; }
// pairs of what they are called on and themselves
function $$apply(decorators, kind, value, name, access, metadata, extra, place) {
  const accessor = kind === 'accessor', inits = [];
  for (let i = decorators.length - 2; i >= 0; i -= 2) {
    const context = { kind, name };
    if (kind !== 'class') {
      context.static = place > 1;
      context.private = place % 2 === 1;
      context.access = access;
    }
    let done = false;
    context.addInitializer = f => {
      if (done) throw new TypeError('Cannot add initializers after decoration has completed');
      extra.push($$fn(f));
    };
    context.metadata = metadata;
    const r = decorators[i + 1].call(decorators[i], accessor ? { get: value.get, set: value.set } : value, context);
    done = true;
    if (r === undefined) continue;
    if (accessor) {
      if (r === null || typeof r !== 'object' && typeof r !== 'function') throw new TypeError('Accessor decorators must return an object or undefined');
      const { get, set, init } = r;
      if (get !== undefined) value.get = $$fn(get);
      if (set !== undefined) value.set = $$fn(set);
      if (init !== undefined) inits.unshift($$fn(init));
    } else if (kind === 'field') inits.unshift($$fn(r));
      else if (kind === 'class') { if (!__ecma262_IsConstructor(r)) throw new TypeError('Class decorators must return a constructor'); value = r; }
      else value = $$fn(r);
  }
  return kind === 'field' || accessor ? inits : value;
}
function $$init(inits, self, value) {
  for (const f of inits) value = f.call(self, value);
  return value;
}
function $$extra(list, self) { for (const f of list) f.call(self); }
function $$method(on, kind, name, decorators, access, metadata, extra, place) {
  const d = Object.getOwnPropertyDescriptor(on, name), slot = kind === 'getter' ? 'get' : kind === 'setter' ? 'set' : 'value';
  d[slot] = $$apply(decorators, kind, d[slot], name, access, metadata, extra, place);
  Object.defineProperty(on, name, d);
}
function $$pair(on, name, { get, set }) { Object.defineProperty(on, name, { get, set, enumerable: false, configurable: true }); }
function $$meta(cls, metadata) { Object.defineProperty(cls, Symbol.metadata, { value: metadata, configurable: true }); }
function $$metadata(cls) { return Object.create(Object.getPrototypeOf(cls)?.[Symbol.metadata] ?? null); }
`;

const rename = x => {
  if (Array.isArray(x)) { x.forEach(rename); return x; }
  if (!x || typeof x !== 'object') return x;
  if ((x.type === 'Identifier' || x.type === 'PrivateIdentifier') && x.name.startsWith('$$')) x.name = '%' + x.name.slice(2);
  for (const k in x) if (typeof x[k] === 'object') rename(x[k]);
  return x;
};
// nodes go where it says $0, $1...
const fill = (x, nodes) => {
  if (Array.isArray(x)) return x.map(y => fill(y, nodes));
  if (!x || typeof x !== 'object') return x;
  if (x.type === 'Identifier' && /^\$\d+$/.test(x.name)) return nodes[x.name.slice(1)];
  for (const k in x) if (typeof x[k] === 'object') x[k] = fill(x[k], nodes);
  return x;
};
const privates = text => [ ...new Set(text.match(/(?<!["'])#[\p{ID_Continue}$]+/gu) ?? []) ].map(x => x + ';').join(' ');
const block = (text, ...nodes) => fill(rename(parse(`class A { ${privates(text)} f() { ${text} } }`).body[0].body.body.at(-1).value.body.body), nodes);
const expr = (text, ...nodes) => block(`(${text});`, ...nodes)[0].expression;
const member = (text, ...nodes) => fill(rename(parse(`class A { ${text} }`).body[0].body.body[0]), nodes);

const lower = node => {
  const vars = node._hidden = [], body = node.body.body;
  let n = 0;
  const slot = name => { vars.push('%' + name); return '$$' + name; };
  const md = slot('md'), xs = slot('xs'), xi = slot('xi'), xc = slot('xc');
  let waiting = [];
  const pairs = list => ({
    type: 'ArrayExpression',
    elements: list.flatMap(({ expression: x, _parenthesized }) => {
      if (x.type !== 'MemberExpression' || _parenthesized) return [ expr('undefined'), x ];
      const t = slot('t' + n++);
      return x.object.type === 'Super' ? [ { type: 'ThisExpression' }, x ] : [ expr(`${t} = $0`, x.object), { ...x, object: expr(t) } ];
    })
  });
  const out = [], groups = [ [], [], [], [] ];
  const cd = node.decorators.length ? slot('cd') : null;
  if (cd) {
    const e = expr(`${cd} = $0`, pairs(node.decorators));
    if (node.superClass) node.superClass = { type: 'SequenceExpression', expressions: [ e, node.superClass ] }; else waiting.push(e);
  }
  const extras = isStatic => ({ type: 'RunBlock', static: isStatic, body: [] });
  const first = [ extras(true), extras(false) ];
  let any = false;
  for (const x of body) {
    if (x.type === 'StaticBlock' || !x.key) { out.push(x); continue; }
    const list = x.decorators ?? [], isPrivate = x.key.type === 'PrivateIdentifier', id = n++;
    let dec = null;
    if (list.length) { dec = slot('d' + id); waiting.push(expr(`${dec} = $0`, pairs(list))); }
    x.decorators = [];
    let key = null;
    if (!isPrivate && (dec || waiting.length) && x.kind !== 'constructor') {
      key = x.computed ? x.key : { type: 'Literal', value: x.key.type === 'Identifier' ? x.key.name : String(x.key.value) };
      const k = slot('k' + id);
      const e = expr(`${k} = $$key($0)`, key);
      x.key = waiting.length ? { type: 'SequenceExpression', expressions: [ ...waiting, e ] } : e;
      x.computed = true;
      waiting = [];
      key = k;
    }
    if (!dec) { out.push(x); continue; }
    any = true;
    const p = isPrivate ? '#' + x.key.name : null, place = (x.static ? 2 : 0) + (isPrivate ? 1 : 0);
    const kind = x.type === 'PropertyDefinition' ? 'field' : x.type === 'AccessorProperty' ? 'accessor' : x.kind === 'method' ? 'method' : x.kind === 'get' ? 'getter' : 'setter';
    const has = isPrivate ? `has: o => ${p} in o` : `has: o => ${key} in o`;
    const get = isPrivate ? `get: o => o.${p}` : `get: o => o[${key}]`, set = isPrivate ? `set: (o, v) => { o.${p} = v; }` : `set: (o, v) => { o[${key}] = v; }`;
    const access = `{ ${[ has, ...(kind === 'setter' ? [] : [ get ]), ...(kind === 'setter' || kind === 'field' || kind === 'accessor' ? [ set ] : []) ].join(', ')} }`;
    const name = isPrivate ? JSON.stringify(p) : key, extra = x.static ? xs : xi;
    const group = groups[(kind === 'field' ? 2 : 0) + (x.static ? 0 : 1)];
    if (x.type === 'MethodDefinition') {
      if (isPrivate) group.push(...block(`$0 = $$apply(${dec}, '${kind}', $1, ${name}, ${access}, ${md}, ${extra}, ${place});`, { type: 'Holder', x }, { type: 'Holder', x }));
        else group.push(...block(`$$method(${x.static ? 'this' : 'this.prototype'}, '${kind}', ${name}, ${dec}, ${access}, ${md}, ${extra}, ${place});`));
      out.push(x);
      continue;
    }
    const inits = slot('i' + id), after = slot('x' + id), v = x.value ?? expr('undefined');
    const value = expr(`$$init(${inits}, this, $0)`, v);
    if (v.type === 'ClassExpression' || v.type === 'FunctionExpression' || v.type === 'ArrowFunctionExpression') if (!v.id && !key) v._name ??= isPrivate ? p : name;
    const run = { type: 'RunBlock', static: x.static, body: block(`$$extra(${after}, this);`) };
    if (kind === 'field') {
      group.push(...block(`${inits} = $$apply(${dec}, 'field', undefined, ${name}, ${access}, ${md}, ${after} = [], ${place});`));
      x.value = value;
      out.push(x, run);
      continue;
    }
    const g = slot('g' + id), st = x.static ? 'static ' : '';
    const early = block(`${g} = { get() { return this.#$$s${id}; }, set(v) { this.#$$s${id} = v; } };`);
    group.push(...early, ...block(`${inits} = $$apply(${dec}, 'accessor', ${g}, ${name}, ${access}, ${md}, ${after} = [], ${place});`));
    if (isPrivate) out.push(member(`${st}get ${p}() { return ${g}.get.call(this); }`), member(`${st}set ${p}(v) { ${g}.set.call(this, v); }`));
      else {
        group.push(...block(`$$pair(${x.static ? 'this' : 'this.prototype'}, ${key}, ${g});`));
        out.push({ ...member(`${st}get [0]() {}`), key: x.key });
      }
    out.push({ ...member(`${st}#$$s${id} = 0;`), value }, run);
  }
  if (any) {
    first[0].body = block(`$$extra(${xs}, this);`);
    first[1].body = block(`$$extra(${xi}, this);`);
  }
  const name = node.id || node._name ? JSON.stringify((node.id?.name ?? node._name).split('#')[0]) : 'undefined';
  node._decorate = [
    ...block(`${md} = $$metadata(this); ${xs} = []; ${xi} = []; ${xc} = [];`),
    ...(cd && waiting.length ? waiting.map(expression => ({ type: 'ExpressionStatement', expression })) : waiting.map(expression => ({ type: 'ExpressionStatement', expression }))),
    ...groups.flat(),
    ...(cd ? block(`const c = $$apply(${cd}, 'class', this, ${name}, null, ${md}, ${xc}, 0); $$meta(c, ${md}); return c;`) : block(`$$meta(this, ${md}); return this;`))
  ];
  node.body.body = [ ...(any ? first : []), ...out, ...(cd ? [ { type: 'RunBlock', static: true, body: block(`$$extra(${xc}, this);`) } ] : []) ];
  node.decorators = [];
};

// accessor x = v is a private field with a getter and a setter
const accessors = node => {
  let n = 0, keys = false;
  node.body.body = node.body.body.flatMap(x => {
    if (x.type !== 'AccessorProperty') return [ x ];
    const st = x.static ? 'static ' : '', field = '#$$a' + n++, isPrivate = x.key.type === 'PrivateIdentifier';
    let first = x.key, second = x.key;
    if (x.computed) {
      keys = true;
      const k = '$$ak' + n;
      (node._hidden ??= []).push('%' + k.slice(2));
      first = expr(`${k} = $$key($0)`, x.key);
      second = expr(k);
    }
    return [
      { ...member(`${st}get [0]() { return this.${field}; } ${field};`), key: first, computed: x.computed },
      { ...member(`${st}set [0](v) { this.${field} = v; } ${field};`), key: second, computed: x.computed },
      { ...member(`${st}${field} = 0;`), value: x.value, _named: x.computed ? undefined : isPrivate ? '#' + x.key.name : String(x.key.name ?? x.key.value) }
    ];
  });
  return keys;
};

export default program => {
  let found = false;
  const visit = x => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (const y of x) visit(y); return; }
    let to = null, given = null;
    switch (x.type) {
      case 'VariableDeclarator': to = x.id; given = x.init; break;
      case 'AssignmentExpression': case 'AssignmentPattern': to = x.left; given = x.right; break;
      case 'Property': if (!x.computed) { to = x.key; given = x.value; } break;
    }
    if (given?.type === 'ClassExpression' && !given.id) given._name = to.type === 'Identifier' ? to.name : to.type === 'Literal' ? String(to.value) : undefined;
    if (x.decorators) visit(x.decorators);
    for (const k of keysOf(x)) if (k !== 'decorators') visit(x[k]);
    if ((x.type === 'ClassDeclaration' || x.type === 'ClassExpression') && (x.decorators?.length || x.body.body.some(y => y.decorators?.length))) { found = true; lower(x); }
    if ((x.type === 'ClassDeclaration' || x.type === 'ClassExpression') && x.body.body.some(y => y.type === 'AccessorProperty') && accessors(x)) found = true;
  };
  visit(program.body);
  if (found) program.body = [ ...rename(parse(RUNTIME).body), ...program.body ];
  return program;
};
