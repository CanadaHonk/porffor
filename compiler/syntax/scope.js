// resolves identifiers to bindings and finds what closures capture

// something the compiler can not do yet
export class Bail extends Error {}
export const bail = (reason, node) => { throw new Bail(node?.start != null ? `${reason} (at ${node.start})` : reason); };

import parse from './parse.js';
import { children, ident } from './walk.js';
import unwrap from './wrappers.js';

let nextId = 0;

const UNSET = { type: 'Literal', value: 0 };
export class Binding {
  constructor(name, kind, scope) {
    this.id = nextId++;
    this.name = name;
    this.kind = kind; // var, let, const, param, function, catch, class
    this.scope = scope;
    this.captured = false;
    this.inTry = false; // assigned in a try block, kept in memory so a handler sees the last value
    this.writes = 0;
    this.sets = null; // null for something not known
    this.at = -1; // where a lexical one is declared
    this.early = false; // may be used before that
    this.init = this.set = this.type = this.from = undefined;
  }
}

export class Scope {
  constructor(func, parent, node) {
    this.id = nextId++;
    this.func = func;
    this.parent = parent;
    this.node = node;
    this.names = new Map();
    this.bindings = [];
    this.loop = false;
    this.tries = parent?.func === func ? parent.tries : 0; // try blocks of the function around it
    this.privates = null; // private names of a class
    this.object = null; // the binding of a with statement's object
    this._env = this.cases = undefined;
    this.global = false; // code from a string, which only sees what is global
    this.home = this; // where its variables are kept
    this.strict = !!parent?.strict; // in a strict function that became part of a sloppy top level
  }
  declare(name, kind, id = null) {
    let b = this.names.get(name);
    if (b) {
      b.type ??= id?.typeAnnotation;
      if (kind === 'function') b.kind = b.kind === 'param' ? 'param' : 'function';
      return b;
    }
    b = new Binding(name, kind, this.home);
    b.type = id?.typeAnnotation; // written in the source
    this.names.set(name, b);
    this.home.bindings.push(b);
    return b;
  }
  get env() { return this._env ??= this.bindings.filter(b => b.captured); }
}

export class FuncInfo {
  // without what the linker made it unique with
  get jsName() { return this.name.replace(/(?<=.)#m[0-9a-z]+$/, '').replace(/^__[A-Z][A-Za-z]+_prototype_(?=\w)/, ''); }
  constructor(node, parent, kind = '') {
    this.id = nextId++;
    this.node = node;
    this.parent = parent;
    this.kind = kind; // method, get, set, constructor, derived, fields, static
    this.arrow = node.type === 'ArrowFunctionExpression';
    this.program = node.type === 'Program';
    this.name = node.id?.name ?? node._name ?? '';
    this.async = !!node.async;
    this.generator = !!node.generator;
    this.strict = false;
    this.params = [];
    this.rest = null; // index of a rest parameter
    this.length = 0;
    this.usesThis = false;
    this.wholeThis = false; // used for more than properties
    this.usesArguments = false;
    this.usesNewTarget = false;
    this.scope = null;
    this.selfBinding = null;
    this.cls = null; // the class a constructor or its fields belong to
    // all are set here so objects have one shape
    this.module = this.bigints = this.hasTry = this.texts = this.argsObject = this.made = this.unit = this.isStatic = this.inParams = this.loops = this.home = this.thisBinding = this.label = this._writes = undefined;
    this.outer = null; // variables of functions around it used in it
    this.inner = this.copies = this.library = this.thisType = this.shared = this.constructed = this.method = undefined;
  }
  get constructs() { return !this.node._builtinShadow && !this.arrow && !this.async && !this.generator && (this.kind === '' || this.kind === 'constructor' || this.kind === 'derived'); }
}

const FUNC = new Set([ 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression' ]);
export const isFunc = node => FUNC.has(node?.type);
export const isClass = node => node?.type === 'ClassDeclaration' || node?.type === 'ClassExpression';

export const within = (node, test) => { let r = test(node); if (!r) children(node, x => { r ||= within(x, test); }); return r; };

export const makesFunctions = node => within(node, x => isFunc(x) || isClass(x));
const declares = (node, name) => {
  if (isFunc(node) || isClass(node)) return false;
  if (node.type === 'VariableDeclaration' && node.kind === 'var' && node.declarations.some(d => patternIds(d.id).some(x => x.name === name))) return true;
  let yes = false;
  children(node, x => yes ||= declares(x, name));
  return yes;
};
export const hasStrict = body => {
  for (const x of body) {
    if (x.type !== 'ExpressionStatement' || x.expression.type !== 'Literal' || typeof x.expression.value !== 'string') return false;
    if (x.expression.value === 'use strict') return true;
  }
  return false;
};

// modules of the runtime can come before its directives
export const isStrict = program => hasStrict(program.body) || program.body.some(x => x.directive === 'use strict');

export const patternIds = (p, out = []) => {
  switch (p?.type) {
    case 'Identifier': out.push(p); break;
    case 'AssignmentPattern': patternIds(p.left, out); break;
    case 'RestElement': patternIds(p.argument, out); break;
    case 'ArrayPattern': for (const x of p.elements) patternIds(x, out); break;
    case 'ObjectPattern': for (const x of p.properties) patternIds(x.type === 'RestElement' ? x : x.value, out); break;
  }
  return out;
};

export const TRANSPARENT = new Set([ 'TSAsExpression', 'TSTypeAssertion', 'TSNonNullExpression', 'TSSatisfiesExpression', 'TSInstantiationExpression', 'ParenthesizedExpression' ]);
const TYPE_ONLY = new Set([ 'TSTypeAliasDeclaration', 'TSInterfaceDeclaration', 'TSDeclareFunction', 'TSEnumDeclaration', 'TSModuleDeclaration' ]);
const fnNode = (body, extra = {}) => ({ type: 'FunctionExpression', id: null, params: [], body: { type: 'BlockStatement', body }, async: false, generator: false, ...extra });

// top level names of a script the program could ask the global object for
export const globalNames = (program, taken) => {
  const names = new Set(), keys = new Set(), strict = isStrict(program);
  let used = false;
  const vars = node => {
    if (node.type === 'FunctionDeclaration') names.add(node.id.name);
    if (isFunc(node) || isClass(node)) return;
    if (node.type === 'VariableDeclaration' && node.kind === 'var') for (const d of node.declarations) for (const id of patternIds(d.id)) names.add(id.name);
    children(node, vars);
  };
  children(program, vars);
  // own: whether this can be the global object
  const visit = (node, own) => {
    if (node.type === 'ThisExpression' && own || node.type === 'Identifier' && node.name === 'globalThis') used = true;
    if (node.type === 'MemberExpression' && !node.computed) keys.add(node.property.name);
    if (node.type === 'Property' && !node.computed && node.key.type === 'Identifier') keys.add(node.key.name); // a pattern
    if (node.type === 'Literal' && typeof node.value === 'string') { keys.add(node.value); if (/\breturn this\b|\bglobalThis\b/.test(node.value)) used = true; } // Function('return this')
    if (isClass(node) || isFunc(node) && node.type !== 'ArrowFunctionExpression' && (strict || hasStrict(node.body?.body ?? []))) own = false;
    children(node, x => visit(x, own));
  };
  visit(program, true);
  return new Set(used ? [ ...names ].filter(x => keys.has(x) && !taken(x)) : []);
};
export const strings = (node, out = new Set()) => {
  if (node.type === 'Literal' && typeof node.value === 'string') out.add(node.value);
  children(node, x => strings(x, out));
  return out;
};
// thrown when the object is asked for one of them, or something unknown
export const SHARED = Symbol('shared');

// outside: gives undeclared variables, shared: names that are properties of the global object
export default (program, { module = false, outside = null, shared = null } = {}) => {
  const refs = [];
  let given = new Set(), evaluating = false;
  const isProperty = (scope, name) => {
    if (module || scope !== root.scope || !(evaluating ? !scope.names.has(name) : shared?.has(name))) return false;
    given.add(name);
    root.properties.add(name);
    return true;
  };

  // up: the blocks around, innermost first
  const hoistVars = (node, scope, inner = false, up = null) => {
    if (node.type === 'FunctionDeclaration' && inner && !scope.func.strict && !node.async && !node.generator && couldBeVar(node.id.name, scope, up)) {
      if (isProperty(scope, node.id.name)) node._global = true;
      else {
        const b = node._outer = scope.declare(node.id.name, 'var');
        b.writes++;
        (b.sets ??= []).push(null);
      }
    }
    if (isFunc(node) || isClass(node) || node.type === 'EvalCode') return;
    if (node.type === 'VariableDeclaration' && node.kind === 'var') for (const d of node.declarations) for (const id of patternIds(d.id)) {
      if (isProperty(scope, id.name)) continue;
      const own = id.name === 'arguments' && !scope.names.has(id.name) && !scope.func.program && !scope.func.arrow, b = scope.declare(id.name, 'var', id);
      if (own) { scope.func['%arguments'] = b; scope.func.usesArguments = true; }
    }
    // functions that are a branch by themselves get a block
    if (node.type === 'IfStatement') for (const x of [ 'consequent', 'alternate' ]) if (node[x]?.type === 'FunctionDeclaration') node[x] = { type: 'BlockStatement', start: node[x].start, end: node[x].end, body: [ node[x] ] };
    const block = inner || node.type !== 'LabeledStatement';
    if (/^(BlockStatement|SwitchStatement|For\w*Statement|CatchClause)$/.test(node.type)) up = { node, up };
    children(node, x => hoistVars(x, scope, block, up));
  };
  // not when a var there would clash
  const couldBeVar = (name, scope, up) => {
    const own = scope.names.get(name);
    if (own && own.kind !== 'var' && own.kind !== 'function') return false;
    const declares = (list, functions) => list.some(x => {
      while (x.type === 'LabeledStatement') x = x.body;
      return x.type === 'VariableDeclaration' && x.kind !== 'var' ? x.declarations.some(d => patternIds(d.id).some(y => y.name === name)) : (x.type === 'ClassDeclaration' || functions && x.type === 'FunctionDeclaration') && x.id.name === name;
    });
    for (let p = up, k = 0; p; p = p.up, k++) {
      const x = p.node;
      if (x.type === 'BlockStatement' || x.type === 'Body' ? declares(x.body, k > 0 && x.type !== 'Body') : x.type === 'SwitchStatement' ? declares(x.cases.flatMap(c => c.consequent), k > 0) : x.type === 'CatchClause' ? x.param && x.param.type !== 'Identifier' && patternIds(x.param).some(y => y.name === name) :
        [ x.init, x.left ].some(y => y && declares([ y ], false))) return false;
    }
    return true;
  };

  const lexical = (id, kind, scope) => {
    const b = scope.declare(id.name, kind, id);
    b.at = id.start ?? -1;
    return b;
  };
  const declareBlock = (body, scope) => {
    for (let x of body) {
      while (x.type === 'LabeledStatement') x = x.body;
      if (x.type === 'VariableDeclaration' && x.kind !== 'var') {
        for (const d of x.declarations) for (const id of patternIds(d.id)) {
          const b = lexical(id, x.kind === 'let' ? 'let' : 'const', scope);
          if (x.kind === 'const' && id === d.id && x._init === undefined) b.init = d.init;
        }
      } else if (x.type === 'FunctionDeclaration') { if (!x._var && !isProperty(scope, x.id.name)) scope.declare(x.id.name, 'function'); }
        else if (x.type === 'ClassDeclaration') lexical(x.id, 'class', scope);
    }
  };

  let unit = null; // the module being gone over
  const func = (node, parent, parentScope, kind = '', cls = null) => {
    const f = new FuncInfo(node, parent, kind);
    f.made = refs.length;
    f.unit = unit;
    node._f = f;
    f.cls = cls;
    f.isStatic = !!node._ofClass; // super is what the class itself inherits from
    f.strict = !!parent?.strict || parentScope.strict || cls !== null || (node.body.type === 'BlockStatement' && hasStrict(node.body.body));
    if (node.type === 'FunctionExpression' && node.id) {
      const self = new Scope(f, parentScope, node);
      f.selfBinding = self.declare(node.id.name, 'self');
      parentScope = self;
    }
    const scope = f.scope = new Scope(f, parentScope, node);
    if (kind === 'derived') {
      // set by super()
      f.thisBinding = scope.declare('%this', 'let');
      f.thisBinding.early = true;
    }
    let counting = true;
    node.params.forEach((p, i) => {
      if (p.type === 'TSParameterProperty') p = node.params[i] = p.parameter;
      if (p.type === 'RestElement') f.rest = i;
      if (p.type === 'AssignmentPattern' || p.type === 'RestElement') counting = false;
      if (counting) f.length++;
      const id = p.type === 'AssignmentPattern' ? p.left : p.type === 'RestElement' ? p.argument : p;
      const ids = patternIds(p);
      for (const x of ids) scope.declare(x.name, 'param', x);
      f.params.push(id.type === 'Identifier' ? scope.names.get(id.name) : scope.declare('%param' + i, 'param'));
    });
    // defaults and keys can use parameters not set yet
    const works = node.params.some(p => within(p, x => x.type === 'AssignmentPattern' || x.type === 'Property' && x.computed));
    if (works) for (const b of scope.bindings) if (b.kind === 'param') b.at = 0;
    f.inParams = !f.arrow;
    for (const p of node.params) if (p.type !== 'Identifier') pattern(p, scope, f, 0, true); else if (works) refs.push([ p, scope, f, false, 0, true ]);
    f.inParams = false;
    if (node.body.type !== 'BlockStatement') {
      visit(node.body, scope, f, 0);
      return f;
    }
    // closures among them see parameters, not the body's variables
    let inner = scope;
    const own = x => x.type === 'FunctionDeclaration' ? x.id.name === 'arguments' : x.type === 'VariableDeclaration' && x.kind !== 'var' && x.declarations.some(d => patternIds(d.id).some(y => y.name === 'arguments'));
    if (works && (node.params.some(makesFunctions) || node.body.body.some(own))) {
      inner = new Scope(f, scope, node.body);
      declareBlock(node.body.body, inner);
      for (const x of node.body.body) hoistVars(x, inner);
      if (!inner.bindings.length || inner.names.get('arguments')?.kind === 'var') inner = scope;
        else {
          f.inner = inner;
          f.copies = inner.bindings.filter(b => b.kind === 'var' && scope.names.get(b.name)?.kind === 'param').map(b => [ b, scope.names.get(b.name) ]);
        }
    }
    if (inner === scope) {
      declareBlock(node.body.body, scope);
      for (const x of node.body.body) hoistVars(x, scope);
    }
    for (const x of node.body.body) visit(x, inner, f, 0);
    return f;
  };

  const pattern = (p, scope, f, tries, binds) => {
    switch (p?.type) {
      case undefined: return;
      case 'Identifier': refs.push([ p, scope, f, true, tries, binds ]); return;
      case 'AssignmentPattern':
        visit(p.right, scope, f, tries);
        pattern(p.left, scope, f, tries, binds);
        return;
      case 'RestElement': pattern(p.argument, scope, f, tries, binds); return;
      case 'ArrayPattern': for (const x of p.elements) if (x) pattern(x, scope, f, tries, binds); return;
      case 'ObjectPattern':
        for (const x of p.properties) {
          if (x.type === 'RestElement') { pattern(x, scope, f, tries, binds); continue; }
          if (x.computed) visit(x.key, scope, f, tries);
          pattern(x.value, scope, f, tries, binds);
        }
        return;
    }
    while (TRANSPARENT.has(p.type)) p = p.expression;
    if (p.type === 'Identifier') { pattern(p, scope, f, tries, binds); return; }
    p._set ??= p;
    visit(p, scope, f, tries);
  };

  const outerThis = (f, node) => {
    let g = f;
    while (g.arrow) { g.usesThis = true; g = g.parent; }
    g.usesThis = true;
    if (!node?._part) g.wholeThis = true;
    if (g !== f || g.thisBinding) {
      // arrows read it from their function's environment
      const b = g.thisBinding ??= g.scope.declare('%this', 'const');
      if (g !== f) b.captured = true;
      if (node) node._b = b;
    }
    return g;
  };
  const outerValue = (f, node, flag, name, variable = false) => {
    let g = f;
    while (g.arrow) g = g.parent;
    if (g.program) return false;
    g[flag] = true;
    if (g === f && !variable) return true;
    const b = g['%' + name] ??= g.scope.declare('%' + name, 'const');
    if (g !== f) b.captured = true;
    node._b = b;
    return true;
  };
  const hidden = (scope, name, f) => {
    let s = scope, b;
    while (s && !(b = s.names.get(name))) s = s.parent;
    if (b && b.scope.func !== f) b.captured = true;
    return b;
  };

  const klass = (node, outer, f, tries) => {
    const s = node._scope = new Scope(f, outer, node);
    if (node.id) (node._inner = s.declare(node.id.name, 'const')).at = node.end ?? -1;
    node._home = s.declare('%proto', 'const');
    node._self = s.declare('%class', 'const');
    s.privates = new Map();
    for (const x of node._hidden ?? []) s.declare(x, 'var');
    const body = node.body.body.filter(x => !x.abstract && !x.declare && x.type !== 'TSIndexSignature' && x.type !== 'TSAbstractMethodDefinition' && !(x.type === 'MethodDefinition' && !x.value?.body));
    for (const x of body) if (x.key?.type === 'PrivateIdentifier') {
      let p = s.privates.get(x.key.name);
      if (!p) s.privates.set(x.key.name, p = { name: x.key.name, key: `\0${nextId++}#${x.key.name}`, method: x.type === 'MethodDefinition', static: !!x.static, get: false, set: false });
      if (x.kind === 'get') p.get = true;
      if (x.kind === 'set') p.set = true;
    }
    // classes made more than once are told apart by a brand
    let again = !f.program;
    for (let x = outer; x && !again; x = x.parent) again = x.loop;
    const brand = again && !node._decorate ? `\0${nextId++}#` : null;
    for (const p of s.privates.values()) { p.brand = brand; p.self = node._self; }
    if (node.superClass) visit(node.superClass, s, f, tries);
    for (const d of node.decorators ?? []) visit(d.expression, outer, f, tries);

    const fields = [], statics = [];
    let ctor = null, n = 0;
    node._methods = [];
    for (const x of body) {
      for (const d of x.decorators ?? []) visit(d.expression, s, f, tries);
      if (x.type === 'StaticBlock' || x.type === 'RunBlock') { (x.type === 'StaticBlock' || x.static ? statics : fields).push({ type: 'BlockStatement', body: x.body }); continue; }
      x._priv = x.key.type === 'PrivateIdentifier' ? s.privates.get(x.key.name) : null;
      if (x.computed) visit(x.key, s, f, tries);
      if (x.type === 'MethodDefinition') {
        if (x.kind === 'constructor') { ctor = x.value; continue; }
        node._methods.push(x);
        x.value._ofClass = x.static;
        func(x.value, f, s, x.kind === 'method' ? 'method' : x.kind, node);
        continue;
      }
      // computed keys are only evaluated once
      if (x.computed) (x._keyBinding = s.declare('%key' + n++, 'const'));
      (x.static ? statics : fields).push({ type: 'FieldInit', field: x, value: x.value ?? null });
    }

    fields.concat(statics).forEach((x, n, all) => {
      const later = new Set(all.slice(n).map(y => y.field?._priv).filter(y => y));
      const mark = y => {
        if (isFunc(y) || isClass(y)) return;
        if (y.type === 'MemberExpression' && y.object.type === 'ThisExpression' && y.property.type === 'PrivateIdentifier' && later.has(s.privates.get(y.property.name))) y._missing = true;
        children(y, mark);
      };
      if (later.size && x.value) mark(x.value);
    });
    if (brand) for (const [ list, st ] of [ [ fields, false ], [ statics, true ] ])
      if ([ ...s.privates.values() ].some(p => p.static === st)) list.unshift({ type: 'FieldInit', field: { type: 'PropertyDefinition', key: { type: 'PrivateIdentifier', name: '' }, _priv: { key: brand } }, value: ident('%class') });

    const privateMethods = node._methods.filter(x => x._priv && !x.static);
    if (node._decorate) {
      // those on the class wait for their decorators
      for (const x of node._methods) if (x._priv && x.static) x._holder = s.declare(`%${x.kind}${x._priv.key}`, 'const');
    }
    if (fields.length || privateMethods.length) {
      node._fields = fnNode([ ...(privateMethods.length ? [ { type: 'PrivateMethods', cls: node } ] : []), ...fields ]);
      for (const x of privateMethods) if (!x._priv.binding) x._priv.binding = s.declare('%method' + x._priv.key, 'const');
      for (const x of privateMethods) x._holder = s.declare(`%${x.kind}${x._priv.key}`, 'const');
      func(node._fields, f, s, 'fields', node);
      node._fieldsBinding = s.declare('%fields', 'const');
    }
    if (node._decorate) {
      node._decorate = fnNode(node._decorate);
      func(node._decorate, f, s, 'static', node);
    }
    if (statics.length) {
      node._static = fnNode(statics);
      func(node._static, f, s, 'static', node);
    }
    ctor ??= node.superClass
      ? fnNode([ { type: 'ExpressionStatement', expression: { type: 'CallExpression', _whole: true, callee: { type: 'Super' }, arguments: [ { type: 'SpreadElement', argument: ident('args') } ] } } ], { params: [ { type: 'RestElement', argument: ident('args') } ], _default: true })
      : fnNode([]);
    node._ctor = ctor;
    const g = func(ctor, f, s, node.superClass ? 'derived' : 'constructor', node);
    if (ctor._default) g.length = 0;
    g.name = node.id?.name ?? node._name ?? '';
    // a base constructor runs the fields first
    if (node._fields && !node.superClass) { g.usesThis = true; hidden(g.scope, '%fields', g); }
    g.usesNewTarget = true;
  };

  // only strings the program has as such can be run
  const lookup = (name, scope) => {
    for (let s = scope; s; s = s.global ? root.scope : s.parent) {
      const b = s.names.get(name);
      if (b) return b;
    }
    return null;
  };
  const UNKNOWN = Symbol();
  const known = (x, scope) => {
    if (!x) return undefined;
    if (x.type === 'Literal') return x.regex ? UNKNOWN : x.value;
    if (x.type === 'Identifier') { const b = lookup(x.name, scope); return b?.init ? known(b.init, b.scope) : UNKNOWN; }
    if (x.type === 'TemplateLiteral') {
      const parts = x.expressions.map(y => known(y, scope));
      return parts.includes(UNKNOWN) ? UNKNOWN : x.quasis.map((q, i) => q.value.cooked + (i < parts.length ? String(parts[i]) : '')).join('');
    }
    if (x.type === 'BinaryExpression' && x.operator === '+') {
      const l = known(x.left, scope), r = known(x.right, scope);
      return l === UNKNOWN || r === UNKNOWN ? UNKNOWN : l + r;
    }
    return UNKNOWN;
  };
  // depd builds a wrapper's parameters just for its length
  const DEPD = [ '"use strict"\nreturn function (', ') {log.call(deprecate, message, site)\nreturn fn.apply(this, arguments)\n}' ];
  const wrapper = (x, scope) => {
    const parts = [], flatten = y => y.type === 'BinaryExpression' && y.operator === '+' ? (flatten(y.left), flatten(y.right)) : parts.push(known(y, scope));
    flatten(x);
    const at = parts.indexOf(UNKNOWN);
    return at !== -1 && parts.slice(0, at).join('') === DEPD[0] && parts.slice(at + 1).join('') === DEPD[1] ? DEPD.join('') : UNKNOWN;
  };
  const failed = (node, e) => {
    if (e.name !== 'SyntaxError') throw e;
    return replace(node, { type: 'CompileError', message: e.message });
  };
  const replace = (node, to) => {
    for (const k in node) if (k !== 'start' && k !== 'end') delete node[k];
    Object.assign(node, to);
    return true;
  };
  // true when the node became what is in it
  const dynamic = (node, scope, f) => {
    let { callee } = node, direct = false, args = node.arguments;
    if (args.some(x => x.type === 'SpreadElement')) return false;
    if (callee.type === 'SequenceExpression' && callee.expressions.length === 2 && callee.expressions[0].type === 'Literal') callee = callee.expressions[1]; else direct = callee.name === 'eval' && !node.optional;
    const isEval = callee.type === 'Identifier' && callee.name === 'eval' && node.type === 'CallExpression';
    if (!isEval && !(node.callee.type === 'Identifier' && callee.name === 'Function') || lookup(callee.name, scope)) return false;
    const values = args.map(x => known(x, scope));
    if (!isEval) {
      if (values.at(-1) === UNKNOWN) values[values.length - 1] = wrapper(args.at(-1), scope);
      if (values.includes(UNKNOWN)) return false;
      const code = values.length ? String(values.pop()) : '';
      try {
        const fn = parse(`(function(${values.map(String).join(',')}\n) {\n${code}\n})`).body[0].expression;
        fn._name = 'anonymous';
        return replace(node, { type: 'GlobalCode', body: fn });
      } catch (e) { return failed(node, e); }
    }
    if (values[0] === UNKNOWN) return false;
    if (typeof values[0] !== 'string') return replace(node, args.length ? { type: 'SequenceExpression', expressions: args } : { type: 'EvalCode', body: { type: 'BlockStatement', body: [] } });
    let context = null, g = f;
    if (direct) {
      while (g.arrow) g = g.parent;
      const names = [];
      for (let s = scope; s; s = s.parent) if (s.privates) names.push(...s.privates.keys());
      context = { fieldInit: g.kind === 'fields' || g.kind === 'static', privateNames: names, superProperty: !!g.cls || /^(method|get|set)$/.test(g.kind), superCall: g.kind === 'derived', newTarget: !g.program };
    }
    try {
      const { body } = parse(values[0], null, context), strict = direct && f.strict || hasStrict(body);
      if (!strict && direct && f.inParams && body.some(x => x.type === 'FunctionDeclaration' ? x.id.name === 'arguments' : declares(x, 'arguments'))) return failed(node, new SyntaxError("Identifier 'arguments' has already been declared"));
      if (direct && strict && !f.strict)
        return replace(node, { type: 'CallExpression', arguments: [], optional: false, callee: { type: 'ArrowFunctionExpression', params: [], async: false, generator: false, expression: false,
          body: { type: 'BlockStatement', body: [ body[0], { type: 'ReturnStatement', argument: { type: 'EvalCode', body: { type: 'BlockStatement', body, _vars: true } } } ] } } });
      if (!strict) {
        const to = direct ? f.scope : root.scope, before = new Set(to.names.keys());
        given = new Set();
        evaluating = true;
        for (const x of body) {
          hoistVars(x, to, true, { node: { type: 'Body', body }, up: null });
          if (x.type === 'FunctionDeclaration') { x._outer = x._global = undefined; x._var = true; if (!isProperty(to, x.id.name)) to.declare(x.id.name, 'var'); }
        }
        evaluating = false;
        for (const [ name, b ] of to.names) if (!before.has(name)) b.from = refs.length;
        const fixed = to === root.scope && !module && body.find(x => x.type === 'FunctionDeclaration' && /^(undefined|NaN|Infinity)$/.test(x.id.name));
        if (fixed) return replace(node, { type: 'CompileError', kind: 'TypeError', message: `Cannot redefine property: ${fixed.id.name}` });
        body.unshift(...parse([ ...given ].map(x => `if (!Object.hasOwn(this, '${x}')) ${x} = undefined;`).join('\n')).body);
      }
      return replace(node, { type: direct ? 'EvalCode' : 'GlobalCode', body: { type: 'BlockStatement', body, _vars: strict } });
    } catch (e) { return failed(node, e); }
  };

  // tries: how many try blocks of this function are around the node
  const visit = (node, scope, f, tries) => {
    // without any of these there are no BigInts
    if (node.type === 'Identifier' ? /bigint/i.test(node.name) : node.type === 'Literal' ? node.bigint != null || typeof node.value === 'string' && /bigint/i.test(node.value) : node.type === 'MemberExpression' && !node.computed && /bigint/i.test(node.property.name)) root.bigints = true;
    switch (node.type) {
      case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression':
        if (!node.body) return;
        if (node.type === 'FunctionDeclaration') refs.push([ node.id, scope, f, true, tries, true ]);
        { const g = func(node, f, scope); if (node.type === 'FunctionDeclaration') node.id._declares = g; }
        return;

      case 'ClassDeclaration': case 'ClassExpression':
        if (node.type === 'ClassDeclaration') refs.push([ node.id, scope, f, true, tries, true ]);
        klass(node, scope, f, tries);
        return;
      case 'FieldInit': {
        outerThis(f, null);
        const { _keyBinding: k } = node.field;
        if (k && k.scope.func !== f) k.captured = true;
        if (node.value) visit(node.value, scope, f, tries);
        return;
      }
      case 'Holder':
        node.x._holder.captured = true;
        return;
      case 'PrivateMethods':
        outerThis(f, null);
        for (const x of node.cls._methods) if (x._holder) x._holder.captured = true;
        return;

      case 'Identifier':
        refs.push([ node, scope, f ]);
        return;

      case 'ThisExpression': outerThis(f, node); return;

      case 'Super': bail('super', node);

      case 'MemberExpression':
        if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string' && String(Number(node.property.value)) !== node.property.value) {
          node.computed = false;
          node.property = { ...ident(node.property.value), start: node.property.start, end: node.property.end };
        }
        if (node.object.type === 'ThisExpression') node.object._part = !node._set;
        // RegExp remembers the last match
        if (node.object.type === 'Identifier' && node.object.name === 'RegExp' && !node.computed && /^(\$[1-9_&+`']|input|last(Match|Paren)|(left|right)Context)$/.test(node.property.name)) root.matches = true;
        if (node.object.type === 'Super') {
          outerThis(f, node.object);
          let g = f;
          while (g.arrow) g = g.parent;
          node._home = hidden(scope, g.kind === 'static' ? '%class' : g.home ?? (g.cls ? g.isStatic ? '%class' : '%proto' : '%home'), f);
          if (!node._home) bail('super', node);
        } else visit(node.object, scope, f, tries);
        if (node.computed) visit(node.property, scope, f, tries);
          else if (node.property.type === 'PrivateIdentifier') node._priv = privateName(node.property, scope, f);
        return;

      case 'PrivateIdentifier': node._priv = privateName(node, scope, f); return;

      case 'ObjectExpression': {
        const s = new Scope(f, scope, node);
        node._home = s.declare('%home', 'const');
        for (const p of node.properties) {
          if (p.type === 'SpreadElement') { visit(p.argument, scope, f, tries); continue; }
          if (p.computed) visit(p.key, scope, f, tries);
          if (p.method || p.kind !== 'init') {
            const g = func(p.value, f, s, p.kind === 'init' ? 'method' : p.kind);
            g.home = '%home';
          } else visit(p.value, scope, f, tries);
        }
        node._scope = s;
        return;
      }

      case 'AssignmentExpression':
        while (TRANSPARENT.has(node.left.type)) node.left = node.left.expression;
        node.left._set = node.operator === '=' ? node.right : node;
        if (node.left.type === 'MemberExpression') visit(node.left, scope, f, tries);
          else pattern(node.left, scope, f, tries, false);
        visit(node.right, scope, f, tries);
        return;

      case 'UpdateExpression':
        while (TRANSPARENT.has(node.argument.type)) node.argument = node.argument.expression;
        node.argument._set = node;
        if (node.argument.type === 'Identifier') refs.push([ node.argument, scope, f, true, tries ]);
          else visit(node.argument, scope, f, tries);
        return;

      case 'VariableDeclaration':
        if (node.declare) return;
        for (const d of node.declarations) {
          if (d.init) visit(d.init, node._init === undefined ? scope : wrapped(node._init), f, tries);
          d.id._set = d.init ?? (node._loopLeft ? null : UNSET);
          if (d.id.type === 'Identifier') refs.push([ d.id, scope, f, d.init != null || node._loopLeft || node.kind !== 'var', tries, true ]);
            else pattern(d.id, scope, f, tries, true);
        }
        return;

      case 'BlockStatement': {
        const s = new Scope(f, scope, node);
        s.tries = tries;
        node._scope = s;
        const own = node._open ? scope : s;
        declareBlock(node.body, own);
        for (const x of node.body) visit(x, own, f, tries);
        return;
      }

      case 'WithStatement': {
        visit(node.object, scope, f, tries);
        const s = new Scope(f, scope, node);
        s.object = s.declare('%with', 'const');
        node._scope = s;
        visit(node.body, s, f, tries);
        return;
      }

      case 'ForStatement': case 'ForInStatement': case 'ForOfStatement': {
        const s = new Scope(f, scope, node);
        s.loop = true;
        node._scope = s;
        const init = node.init ?? node.left;
        if (init?.type === 'VariableDeclaration') {
          if (init.kind !== 'var') for (const d of init.declarations) for (const id of patternIds(d.id)) lexical(id, init.kind === 'let' ? 'let' : 'const', s);
          if (node.left) init._loopLeft = true;
        }
        if (node.right) visit(node.right, s, f, tries);
        if (node.left && init.type !== 'VariableDeclaration') pattern(init, s, f, tries, false);
          else if (init) visit(init, s, f, tries);
        for (const key of [ 'test', 'update', 'body' ]) if (node[key]) visit(node[key], s, f, tries);
        return;
      }

      case 'SwitchStatement': {
        visit(node.discriminant, scope, f, tries);
        const s = new Scope(f, scope, node);
        s.cases = true;
        node._scope = s;
        for (const c of node.cases) declareBlock(c.consequent, s);
        for (const c of node.cases) {
          if (c.test) visit(c.test, s, f, tries);
          for (const x of c.consequent) visit(x, s, f, tries);
        }
        return;
      }

      case 'TryStatement': {
        f.hasTry = true;
        visit(node.block, scope, f, tries + 1);
        if (node.handler) {
          const s = new Scope(f, scope, node.handler), inner = node.finalizer ? tries + 1 : tries;
          s.tries = inner;
          node.handler._scope = s;
          if (node.handler.param) {
            for (const id of patternIds(node.handler.param)) s.declare(id.name, 'catch');
            pattern(node.handler.param, s, f, node.handler.param.type === 'Identifier' ? 0 : inner, true);
          }
          visit(node.handler.body, s, f, inner);
        }
        if (node.finalizer) visit(node.finalizer, scope, f, tries);
        return;
      }

      case 'LabeledStatement':
        visit(node.body, scope, f, tries);
        return;
      case 'BreakStatement': case 'ContinueStatement': case 'DebuggerStatement': case 'TemplateElement': case 'EmptyStatement': return;

      case 'MetaProperty':
        if (node.meta.name === 'new') outerValue(f, node, 'usesNewTarget', 'newtarget');
        return;

      case 'CompileError': return;
      case 'EvalCode': {
        const s = new Scope(f, scope, node);
        node._scope = s;
        if (node.body._vars) for (const x of node.body.body) hoistVars(x, s);
        visit(node.body, s, f, tries);
        return;
      }
      case 'GlobalCode': {
        const s = new Scope(f, scope, node);
        s.global = true;
        node._scope = s;
        if (node.body.type === 'BlockStatement') node.body = { type: 'FunctionExpression', id: null, params: [], async: false, generator: false, body: { type: 'BlockStatement', body: [ { type: 'ReturnStatement', argument: { type: 'EvalCode', body: node.body } } ] }, _run: true };
        const strict = f.strict;
        f.strict = false;
        func(node.body, f, s);
        f.strict = strict;
        return;
      }

      case 'NewExpression':
        if (dynamic(node, scope, f)) { visit(node, scope, f, tries); return; }
        break;
      case 'CallExpression':
        if (dynamic(node, scope, f)) { visit(node, scope, f, tries); return; }
        if (node.callee.type === 'Super') {
          let g = f;
          while (g.arrow) g = g.parent;
          node.callee._cls = g.cls;
          node.callee._class = hidden(scope, '%class', f);
          node.callee._this = g.thisBinding;
          if (g !== f) g.thisBinding.captured = true;
          if (tries > 0) g.thisBinding.inTry = true;
          g.usesThis = true;
          outerValue(f, node.callee, 'usesNewTarget', 'newtarget');
          if (g.cls?._fieldsBinding) hidden(scope, '%fields', f);
          for (const x of node.arguments) visit(x, scope, f, tries);
          return;
        }
        break;
      case 'YieldExpression': case 'AwaitExpression': break;

      case 'ReturnStatement':
        f.returns = true;
        break;

      case 'ExpressionStatement': case 'IfStatement': case 'WhileStatement': case 'DoWhileStatement':
      case 'ThrowStatement': case 'SequenceExpression': case 'ConditionalExpression': case 'LogicalExpression':
      case 'BinaryExpression': case 'UnaryExpression': case 'ArrayExpression': case 'SpreadElement':
      case 'Literal': case 'TemplateLiteral': case 'TaggedTemplateExpression': case 'ChainExpression': case 'ImportExpression':
        break;

      default:
        if (TYPE_ONLY.has(node.type)) return;
        if (!TRANSPARENT.has(node.type)) bail(node.type, node);
    }
    children(node, x => visit(x, scope, f, tries));
  };
  const privateName = (node, scope, f) => {
    for (let s = scope; s; s = s.parent) if (s.privates?.has(node.name)) {
      const p = s.privates.get(node.name);
      if (p.brand && s.func !== f) p.self.captured = true;
      return p;
    }
    bail('private name', node);
  };

  unwrap(program, module);
  const root = new FuncInfo(program, null);
  program._f = root;
  root.strict = module || isStrict(program);
  root.module = module;
  root.scope = new Scope(root, null, program);
  root.properties = new Set();
  // functions keep their scope, their variables are top level
  const wrapped = w => {
    if (!w) return root.scope;
    if (!w.scope) { w.scope = new Scope(root, wrapped(w.up), program); w.scope.home = root.scope; w.scope.strict = w.strict; }
    return w.scope;
  };
  for (const w of new Set([ null, ...program.body.map(x => x._wrap ?? null) ])) {
    const list = program.body.filter(x => (x._wrap ?? null) === w);
    if (list[0]?._params) for (const d of list[0].declarations) wrapped(w).declare(d.id.name, 'param', d.id);
    declareBlock(list, wrapped(w));
    for (const x of list) hoistVars(x, wrapped(w));
  }
  const isShared = x => x.type === 'FunctionDeclaration' && given.has(x.id.name) && !x._wrap;
  const functions = program.body.filter(isShared).map(x => ({ type: 'ExpressionStatement', expression: { type: 'AssignmentExpression', operator: '=', left: x.id, right: { ...x, type: 'FunctionExpression', id: null, _name: x.id.name } } }));
  if (functions.length) program.body = program.body.filter(x => !isShared(x));
  program.body.unshift(...parse([ ...given ].map(x => `Object.defineProperty(this, '${x}', { writable: true, enumerable: true, configurable: false });`).join('\n') +
    (!module && [ 'undefined', 'NaN', 'Infinity' ].some(x => root.scope.names.get(x)?.at >= 0) ? 'throw new SyntaxError("Identifier has already been declared");' : '')).body, ...functions);
  for (const x of program.body) { unit = x._unit ?? x._hoistedUnit ?? null; visit(x, wrapped(x._wrap), root, 0); }

  // functions can run once something that can run names them
  const direct = (f, outer) => { while (f.parent !== outer) f = f.parent; return f; };
  const declared = new Map(), uses = [], after = new Map();
  const runsFrom = () => {
    const work = [], least = (g, t) => { if (t < g.made) { g.made = t; work.push(g); } };
    for (const [ b, g ] of declared) {
      g.made = Infinity;
      if (g.node._outer || b.kind !== 'function') least(g, -1);
    }
    for (const [ b, f, n ] of uses) {
      const g = declared.get(b);
      if (!g) continue;
      if (f === g.parent) { least(g, n); continue; }
      const k = direct(f, g.parent);
      if (k === g) continue;
      if (k.made < Infinity) least(g, k.made);
      const l = after.get(k);
      if (l) l.push(g); else after.set(k, [ g ]);
    }
    while (work.length) { const k = work.pop(); for (const g of after.get(k) ?? []) least(g, k.made); }
  };
  // node, scope, function, written, tries around it, is the declaration
  const lexicals = [], ownArguments = [];
  let order = 0;
  for (const [ node, scope, f, write, tries, binds ] of refs) {
    order++;
    let s = scope, b;
    while (s && (!(b = s.names.get(node.name)) || b.from >= order && b.scope.func === f)) {
      if (s.object && node.name[0] !== '#') {
        (node._with ??= []).push(s.object);
        if (s.object.scope.func !== f) s.object.captured = true;
      }
      s = s.global ? root.scope : s.parent;
    }
    if (!b && node.name === 'arguments' && outerValue(f, node, 'usesArguments', 'arguments', write)) {
      if (write) {
        node._b.kind = 'let';
        node._b.writes++;
        if (tries > 0) node._b.inTry = true;
      } else if (!node._b) ownArguments.push([ node, f ]);
      continue;
    }
    b ??= outside?.(node.name);
    node._b = b ?? null;
    if (!b) continue;
    if (b.scope.func !== f) {
      b.captured = true;
      if (b.kind === 'var') for (let g = f; g && g !== b.scope.func; g = g.parent) (g.outer ??= new Set()).add(b);
    }
    if (b.at >= 0) {
      if (binds) b.set ??= order; else lexicals.push([ node, b, f, order ]);
    } else if (b.kind === 'function' || declared.has(b)) {
      if (!binds) uses.push([ b, f, order ]);
        else if (node._declares) { if (declared.has(b)) node._declares.node._outer = true; declared.set(b, node._declares); }
    }
    if (write) {
      b.writes++;
      (b.sets ??= []).push(node._set ?? null);
      // no handler sees one declared in the same try block
      if (tries > (b.scope.func === f ? b.scope.tries : 0)) b.inTry = true;
    }
  }
  for (const [ node, f ] of ownArguments) if (f['%arguments']?.kind === 'let') node._b = f['%arguments']; else node._arguments = true;
  runsFrom();
  // used before their declaration, by functions running before it, or in another case
  for (const [ node, b, f, n ] of lexicals) {
    const outer = b.scope.func, k = f === outer ? null : direct(f, outer);
    const early = b.scope.cases || (b === b.scope.node._inner ? !k || k.cls !== b.scope.node : !((k ? k.made : n) > b.set));
    if (early) { b.early = true; node._early = true; }
  }
  return root;
};
