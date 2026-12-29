// changes to a program's tree before it is compiled
import parse from './parse.js';
import { within } from './scope.js';
import { ident } from './walk.js';
import temporalSource from '../intl/temporal.js';
import intlSource from '../intl/intl.js';
import tzSource from '../intl/tz.js';
import desugarUsing, { desugarTopLevelUsing } from './using.js';
import { sawUsing } from '../parser/index.js';
import '../prefs.js';

const find = (node, f, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) find(node[i], f, out);
    return out;
  }
  if (f(node)) out.push(node);
  for (const k in node) if (k[0] !== '_') find(node[k], f, out);
  return out;
};

// specialize literal-arg calls to functions whose new Function sources use their params
const specializeFunctionSources = program => {
  const funcs = new Map();
  for (const x of program.body) {
    if (x.type !== 'FunctionDeclaration' || !x.params.every(p => p.type === 'Identifier')) continue;
    const names = x.params.map(p => p.name);
    if (!find(x.body, n => (n.type === 'CallExpression' || n.type === 'NewExpression') && n.callee.name === 'Function').length ||
      find(x.body, n => n.name === 'arguments' || names.includes(n.type === 'AssignmentExpression' ? n.left.name : n.type === 'UpdateExpression' && n.argument.name)).length) continue;
    // only names that are nothing but this declaration and its direct calls
    if (find(program, n => n.name === x.id.name).length === find(program, n => n.type === 'CallExpression' && n.callee.name === x.id.name).length + 1) funcs.set(x.id.name, x);
  }
  if (funcs.size === 0) return;

  for (const call of find(program, n => n.type === 'CallExpression' && funcs.has(n.callee.name))) {
    const func = funcs.get(call.callee.name);
    if (call.arguments.length !== func.params.length || !call.arguments.every(x => x.type === 'Literal')) continue;
    call.callee = { ...structuredClone(func), type: 'FunctionExpression', id: null, params: [] };
    call.callee.body.body.unshift({ type: 'VariableDeclaration', kind: 'const', declarations: func.params.map((p, i) => ({ type: 'VariableDeclarator', id: ident(p.name), init: call.arguments[i] })) });
    call.arguments = [];
  }
};

// node:ffi type codes, as runtime/node/ffi.js encodes signatures
const FFI_CODES = {
  __proto__: null,
  void: 0, int8: 1, i8: 1, uint8: 2, u8: 2, bool: 2, int16: 3, i16: 3, uint16: 4, u16: 4, int32: 5, i32: 5, uint32: 6, u32: 6,
  int64: 7, i64: 7, uint64: 8, u64: 8, float32: 9, f32: 9, float: 9, float64: 10, f64: 10, double: 10,
  pointer: 11, ptr: 11, string: 11, str: 11, buffer: 11, arraybuffer: 11, function: 11, char: 12
};

// a wrapper factory compiling a literal { arguments, return } signature to a typed call
const ffiWrapper = node => {
  if (node?.type !== 'ObjectExpression') return null;
  let ret = 'void', args = [];
  for (const x of node.properties) {
    const key = x.key?.name ?? x.key?.value;
    if (x.type !== 'Property' || x.computed) return null;
    if (key === 'return' && typeof x.value.value === 'string') ret = x.value.value;
      else if (key === 'arguments' && x.value.type === 'ArrayExpression' && x.value.elements.every(y => typeof y?.value === 'string')) args = x.value.elements.map(y => y.value);
      else return null;
  }
  if (!(ret in FFI_CODES) || args.length > 8 || !args.every(x => FFI_CODES[x])) return null;

  const codes = [ ret, ...args ].map(x => FFI_CODES[x]);
  let sig = codes.reduceRight((acc, x) => acc << 4n | BigInt(x), 0n);
  if (codes.some(x => x === 9 || x === 10)) sig |= 1n << 40n;

  const params = args.map((_, i) => 'a' + i).join(', ');
  const cArgs = Array.from({ length: 8 }, (_, i) => i < args.length ? '${a' + i + '}' : 'JV_UNDEFINED').join(', ');
  return parse(`(ptr, generic) => {
  let fn = ptr;
  return [ (${params}) => {
    const f = fn;
    let out, done = 0;
    Porffor.c\`\${done} = porf_ffi_direct((u64)\${f}.val, 0x${sig.toString(16)}ull, ${cArgs}, &\${out});\`;
    return done ? out : generic(${params});
  }, () => { fn = 0; } ];
}`).body[0].expression;
};

// literal signatures to dlopen, getFunctions and getFunction get a compiled wrapper as an extra argument
const specializeFfi = program => {
  if (Prefs.safe || !program.body.some(x => x.type === 'ClassDeclaration' && x.id?.name.startsWith('DynamicLibrary#m'))) return;
  for (const call of find(program, n => n.type === 'CallExpression')) {
    const callee = call.callee;
    const name = callee.type === 'Identifier' ? callee.name.split('#')[0] : callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : null;
    const args = call.arguments;
    if (name === 'getFunction' && args.length === 2) {
      const wrapper = ffiWrapper(args[1]);
      if (wrapper) args.push(wrapper);
      continue;
    }

    const defs = name === 'dlopen' && args.length === 2 ? args[1] : name === 'getFunctions' && args.length === 1 ? args[0] : null;
    if (defs?.type !== 'ObjectExpression') continue;
    const properties = [];
    for (const x of defs.properties) {
      const wrapper = x.type === 'Property' && !x.computed && ffiWrapper(x.value);
      if (wrapper) properties.push({ type: 'Property', kind: 'init', key: x.key, value: wrapper, computed: false, method: false, shorthand: false });
    }
    if (properties.length > 0) args.push({ type: 'ObjectExpression', properties });
  }
};

const isEmptyNode = x => x && (x.type === 'EmptyStatement' || (x.type === 'BlockStatement' && x.body.length === 0));
const getLastNode = body => {
  let offset = 1, node = body[body.length - offset];
  while (isEmptyNode(node)) node = body[body.length - ++offset];

  return node ?? { type: 'EmptyStatement' };
};

// -p prints what the last statement gives
export const printLast = program => {
  // skip statements the linker appends
  const last = getLastNode(program.body.filter(x => !x._linkerAppended));
  const lastIndex = program.body.indexOf(last);
  if (lastIndex !== -1 && last.type === 'ExpressionStatement') {
    program.body.splice(lastIndex, 1,
      {
        type: 'VariableDeclaration', kind: 'const',
        declarations: [ { type: 'VariableDeclarator', id: ident('#repl_result'), init: last.expression } ]
      },
      {
        type: 'ExpressionStatement',
        expression: { type: 'CallExpression', callee: ident('__Porffor_promise_runJobs'), arguments: [] }
      },
      {
        ...last,
        // the repl pipes output back to its terminal, so colors are always on
        expression: { type: 'CallExpression', callee: ident(Prefs.repl ? '__Porffor_print' : '__console_log'), arguments: [ ident('#repl_result'), ...(Prefs.repl ? [ { type: 'Literal', value: true } ] : []) ] }
      }
    );
  }
};

const added = (program, source, unit, keep = x => x) => {
  const body = keep(parse(source).body), name = { temporal: 'Temporal', intl: 'Intl' }[unit];
  // also a property of the global object when the program could ask it
  if (name && within(program, x => x.type === 'MemberExpression' && !x.computed && x.property.name === name || x.type === 'Literal' && x.value === name))
    body.push(...parse(`Object.defineProperty(globalThis, '${name}', { value: ${name}, writable: true, enumerable: false, configurable: true });`).body);
  if (program._units) for (const x of body) x._unit = unit;
  program.body = body.concat(program.body);
};

export default program => {
  if (program._usesTemporal) added(program, temporalSource, 'temporal');
  if (program._usesIntl) added(program, intlSource, 'intl', body => {
    if (program._usesIntl !== true) {
      const { services, hooks } = program._usesIntl;
      body = body.filter(x => x.expression?.callee?.name !== 'I$defineService' || services.has(x.expression.arguments[2].value));
      const object = body.find(x => x.expression?.left?.name === '$IntlHooks$').expression.right;
      object.properties = object.properties.filter(x => hooks.has(x.key.name));
    }
    for (const x of body) if (x.type === 'FunctionDeclaration' && x.id.name.includes('_prototype_')) x._builtinShadow = true;
    return body;
  });
  if (program._usesTemporal || program._usesIntl) added(program, tzSource, 'tz');
  if (sawUsing()) {
    program = desugarUsing(program);
    program.body = desugarTopLevelUsing(program.body);
  }
  specializeFunctionSources(program);
  specializeFfi(program);
  return program;
};
