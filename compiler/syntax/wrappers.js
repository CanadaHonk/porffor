// functions the top level calls once become top level code, so they can be evaluated ahead of time
// loops are faster in functions, unless it is a whole program
import { isClass, isFunc, hasStrict, isStrict, makesFunctions, patternIds, within } from './scope.js';
import { children, copyOf } from './walk.js';

const uncast = x => { while (x?.type === 'ParenthesizedExpression') x = x.expression; return x; };
const isLoop = x => /^(For|While|DoWhile)\w*Statement$/.test(x.type);
const isShort = x => x.type === 'ForStatement' && x.test?.type === 'BinaryExpression' && x.test.right.type === 'Literal' && x.test.right.value <= 1000 && !within(x.body, isLoop);

const ownly = (node, test) => { let r = test(node); if (!r && !isFunc(node) && !isClass(node)) children(node, x => { r ||= ownly(x, test); }); return r; };
const movable = (fn, args, sameThis) => {
  const { body } = fn.body, names = fn.params.map(x => x.name);
  if (fn.async || fn.generator || fn.type === 'FunctionExpression' && fn.id || fn.body.type !== 'BlockStatement' || !fn.params.every(x => x.type === 'Identifier') || args.length > names.length || args.some(x => x.type === 'SpreadElement')) return false;
  if (new Set(names).size < names.length || body.some(x => x.type === 'FunctionDeclaration' && names.includes(x.id.name))) return false;
  const whole = body.some(x => x.type === 'FunctionDeclaration' || x.type === 'ClassDeclaration' || x.type === 'VariableDeclaration' && x.declarations.some(d => d.init && (isFunc(d.init) || isClass(d.init))));
  let ok = true;
  const visit = (x, own, self) => {
    if (x.type === 'Identifier' && (own && (x.name === 'eval' || x.name === 'Porffor') || self && x.name === 'arguments') || x.type === 'WithStatement' || self && x.type === 'MetaProperty' || self && x.type === 'ThisExpression' && fn.type !== 'ArrowFunctionExpression' && !sameThis ||
      own && (!whole && isLoop(x) && !isShort(x) || x.type === 'ReturnStatement' && x !== body.at(-1))) ok = false;
    if (!ok) return;
    if (isFunc(x)) { own = false; self &&= x.type === 'ArrowFunctionExpression'; }
    if (isClass(x)) { for (const y of [ x.superClass, ...x.body.body.filter(y => y.computed).map(y => y.key) ]) if (y) visit(y, own, self); own = self = false; }
    const name = x.computed ? null : x.type === 'MemberExpression' ? x.property : x.type === 'Property' && !x.shorthand ? x.key : null;
    children(x, y => { if (y !== name) visit(y, own, self); });
  };
  for (const x of body) visit(x, true, true);
  return ok;
};

// const f = (...) => function () { ... }
const factory = x => x.type === 'VariableDeclaration' && x.declarations.length === 1 && x.declarations[0].init?.type === 'ArrowFunctionExpression' && isFunc(x.declarations[0].init.body) ? x.declarations[0] : null;

// _wrap: where a statement's names are, _init: where those of its values are
export default (program, module) => {
  const { body } = program;
  let strict = module || isStrict(program);
  let counts = null;
  const count = name => {
    if (!counts) {
      counts = new Map();
      const visit = x => {
        const k = x.type === 'Identifier' ? x.name : x.type === 'Literal' && typeof x.value === 'string' ? x.value : null;
        if (k !== null) counts.set(k, (counts.get(k) ?? 0) + 1);
        children(x, visit);
      };
      children(program, visit);
    }
    return counts.get(name);
  };
  let sets = null;
  const assigned = name => {
    if (!sets) {
      sets = new Map();
      const visit = x => {
        for (const y of x.type === 'AssignmentExpression' || x.type === 'ForInStatement' || x.type === 'ForOfStatement' ? patternIds(x.left) : x.type === 'UpdateExpression' ? patternIds(x.argument) : x.type === 'VariableDeclaration' ? x.declarations.flatMap(y => patternIds(y.id)) : []) sets.set(y.name, (sets.get(y.name) ?? 0) + 1);
        children(x, visit);
      };
      children(program, visit);
    }
    return sets.get(name) > 1;
  };
  const factories = new Map(); // by what they are in and name
  for (let i = 0; i < body.length; i++) {
    const x = body[i], up = x._wrap ?? null, makes = factory(x);
    if (makes) { if (!factories.has(up)) factories.set(up, new Map()); factories.get(up).set(makes.id.name, makes.init); continue; }
    if (x._init !== undefined) continue;
    const d = x.type === 'VariableDeclaration' && x.declarations.length === 1 && x.declarations[0].id.type === 'Identifier' ? x.declarations[0] : null;
    let call = uncast(d ? d.init : x.type === 'ExpressionStatement' ? x.expression : null);
    if (!d && call?.type === 'UnaryExpression' && (call.operator === '!' || call.operator === 'void')) call = uncast(call.argument);
    if (call?.type !== 'CallExpression' || call.optional) continue;
    let fn = uncast(call.callee), at = -1, args = call.arguments;
    // (function () { ... }).call(this)
    const sameThis = fn.type === 'MemberExpression' && !fn.computed && !fn.optional && fn.property.name === 'call' && args[0]?.type === 'ThisExpression';
    if (sameThis) { fn = uncast(fn.object); args = args.slice(1); }
    if (fn.type === 'Identifier') {
      // a copy for each call, so types in what it holds stay known
      const made = d && args.some(makesFunctions) && !assigned(fn.name) && factories.get(up)?.get(fn.name);
      if (made) {
        const body = copyOf(made.body);
        fn = { ...made, params: made.params.map(copyOf), body: { type: 'BlockStatement', start: body.start, end: body.end, body: [ { type: 'ReturnStatement', start: body.start, end: body.end, argument: body } ] } };
      }
    }
    if (fn.type === 'Identifier') {
      at = body.findIndex(y => y.type === 'FunctionDeclaration' && y.id.name === fn.name && (y._wrap ?? null) === up);
      if (at === -1 || count(fn.name) !== 2) continue;
      fn = body[at];
    } else if (fn.type !== 'FunctionExpression' && fn.type !== 'ArrowFunctionExpression') continue;
    // plain calls give sloppy functions the script's this
    if (!movable(fn, args, sameThis || fn.type !== 'ArrowFunctionExpression' && !strict && !up?.strict && !hasStrict(fn.body.body))) continue;
    // a program that is nothing else is as strict as it
    if (!strict && hasStrict(fn.body.body) && body.every(y => y === x || y === fn || y.type === 'VariableDeclaration' && !makesFunctions(y))) {
      strict = true;
      body.unshift(fn.body.body.find(y => y.directive === 'use strict'));
      i++;
      if (at !== -1) at++;
    }
    const stricter = !strict && !up?.strict && hasStrict(fn.body.body);
    if (stricter && fn.body.body.some(y => y.type !== 'FunctionDeclaration' && ownly(y, z => z.type === 'TryStatement' || z.type === 'FunctionDeclaration'))) continue;
    const wrap = { up, strict: stricter || !!up?.strict }, unit = (at === -1 ? x : fn)._unit ?? x._unit, list = fn.body.body.filter(y => !y.directive), last = list.at(-1)?.type === 'ReturnStatement' ? list.pop().argument : null;
    if (fn.params.length) list.unshift({ type: 'VariableDeclaration', kind: 'var', start: call.start, end: call.end, _init: up, _params: true, declarations: fn.params.map((id, n) => ({ type: 'VariableDeclarator', id, init: args[n] ?? null })) });
    if (last && !d) list.push({ type: 'ExpressionStatement', start: x.start, end: x.end, expression: last });
    for (const y of list) { y._wrap = wrap; if (unit !== undefined) y._unit = unit; }
    if (d) {
      d.init = last ?? { type: 'UnaryExpression', operator: 'void', prefix: true, argument: { type: 'Literal', value: 0, raw: '0' } };
      x._init = wrap;
      list.push(x);
    }
    body.splice(i, 1, ...list);
    if (at !== -1) body.splice(at < i ? at : at + list.length - 1, 1);
    i = at !== -1 && at < i ? i - 2 : i - 1;
  }
};
