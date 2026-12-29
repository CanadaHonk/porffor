// which names a program has, for deciding what of the language it could use
import { keysOf } from './walk.js';
const NUMBERS = new Set([ 'BigInt', 'BigInt64Array', 'BigUint64Array', 'getBigInt64', 'getBigUint64' ]);
const BIGINT = /\d[\d_]*n\b/;
const isGlobal = x => x?.type === 'ThisExpression' || x?.type === 'Identifier' && x.name === 'globalThis';
const pathOf = x => {
  if (x?.type === 'Identifier') return x.name;
  const key = x?.type === 'MemberExpression' ? x.computed ? x.property.value : x.property.name : null, p = typeof key === 'string' && x.property.type !== 'PrivateIdentifier' ? pathOf(x.object) : null;
  return p && `${p}.${key}`;
};
const library = path => '__' + path.replace(/^globalThis\./, '').replaceAll('.', '_');
const textOf = x => x.value ?? x.quasis?.map(q => q.value.cooked).join('') ?? '';

export default (program, functions) => {
  const out = {
    // keys, members, strings
    keys: new Set(),
    // looked for on something of the language, or on the global object
    members: new Set(), globals: new Set(),
    bigints: false,
    arrayIterator: false,
    iterator: false,
    // functions of the library it replaces
    replaced: new Set(),
    replaceGlobal(name) {
      if (functions.has(name)) { out.replaced.add(name); out.globals.add(name); }
    },
    replace(name) {
      out.replaced.add(name);
      if (name.startsWith('__String_prototype_')) out.replaced.add('__Byte' + name.slice(2));
    }
  };
  const { keys, members, globals } = out;
  let evaluates = false, written = false;
  const replaces = x => {
    if (x?.type === 'Identifier') out.replaceGlobal(x.name);
    if (x?.type !== 'MemberExpression') return;
    if (x.computed && /^(globalThis\.)?console$/.test(pathOf(x.object) ?? '')) for (const f of functions) if (f.startsWith('__console_')) out.replaced.add(f);
    const path = pathOf(x), own = path?.replace(/^globalThis\./, '');
    if (own?.includes('.')) out.replace(library(path)); else if (own !== path) out.replaceGlobal(own);
  };
  // Math.x = Math.x || ..., Math.x ||= ... keep what is there
  const keeps = ({ operator, left, right }) => {
    const path = pathOf(left);
    if (!path?.includes('.') || !functions.has('__' + path.replaceAll('.', '_'))) return false;
    return operator === '||=' || operator === '??=' || operator === '=' && right.type === 'LogicalExpression' && right.operator !== '&&' && pathOf(right.left) === path;
  };
  const names = (x, path) => pathOf(x) === path || x?.type === 'Identifier' && x.name === library(path);
  const walk = (x, called) => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (const y of x) walk(y, false); return; }
    let changed = null;
    switch (x.type) {
      case 'Literal':
        if (typeof x.value === 'string') { keys.add(x.value); if (BIGINT.test(x.value)) written = true; }
        if (x.bigint != null || NUMBERS.has(x.value)) out.bigints = true;
        if (x.value === 'Proxy') keys.add('Proxy');
        break;
      case 'Identifier':
        if (NUMBERS.has(x.name)) out.bigints = true;
        if (x.name === 'Iterator') out.iterator = true;
        if (x.name === 'eval' || x.name === 'Function') evaluates = true;
        if (x.name === 'Proxy' || x.name === '__Proxy_revocable') keys.add('Proxy');
        break;
      case 'VariableDeclarator':
        if (x.id.type === 'ObjectPattern' && isGlobal(x.init)) for (const p of x.id.properties) if (p.key?.name) globals.add(p.key.name);
        break;
      case 'CallExpression':
        if (isGlobal(x.arguments[0])) for (const y of x.arguments) if (typeof y.value === 'string') globals.add(y.value);
        // verifyProperty(o, 'key'), for (const k of ['a', 'b']) o[k]
        if (x.arguments.length > 1 ? typeof x.arguments[0].value !== 'string' : /^(hasOwnProperty|propertyIsEnumerable)$/.test(x.callee.property?.name))
          for (const y of x.arguments) if (typeof y.value === 'string') members.add(y.value);
        // falls through
      case 'NewExpression':
        if (x.callee.name === 'Function') for (const y of x.arguments) for (const w of textOf(y).match?.(/[\w$]+/g) ?? []) keys.add(w);
        break;
      case 'ArrayExpression':
        for (const y of x.elements) if (typeof y?.value === 'string') members.add(y.value);
        break;
      case 'TemplateElement': keys.add(x.value.cooked); if (BIGINT.test(x.value.cooked)) written = true; break;
      case 'Property': case 'MethodDefinition': case 'PropertyDefinition':
        if (!x.computed) keys.add(x.key.name ?? String(x.key.value));
        break;
      case 'MemberExpression':
        if (!x.computed && !called) keys.add(x.property.name);
        break;
      case 'AssignmentExpression': changed = x.left; if (!keeps(x)) replaces(changed); break;
      case 'UpdateExpression': replaces(x.argument); break;
      case 'UnaryExpression': if (x.operator === 'delete') replaces(changed = x.argument); break;
    }
    if (changed?.type === 'MemberExpression' && names(changed.object, 'Array.prototype') && names(changed.property, 'Symbol.iterator')) out.arrayIterator = true;
    if (names(x, 'Symbol.hasInstance')) keys.add('#hasInstance');
    if (x.type === 'CallExpression') { walk(x.callee, true); walk(x.arguments, false); }
      else for (const k of keysOf(x)) walk(x[k], false);
  };
  walk(program, false);
  if (evaluates && written) out.bigints = true;
  return out;
};
