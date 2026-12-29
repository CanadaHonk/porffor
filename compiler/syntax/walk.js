const KEYS = Object.assign(Object.create(null), Object.fromEntries(`Program body
ExpressionStatement expression
Literal
Identifier
PrivateIdentifier
VariableDeclaration declarations
VariableDeclarator id init
ObjectExpression properties
ArrayExpression elements
Property key value
SpreadElement argument
CallExpression callee arguments
NewExpression callee arguments
MemberExpression object property
ChainExpression expression
SequenceExpression expressions
AssignmentExpression left right
BinaryExpression left right
LogicalExpression left right
UnaryExpression argument
UpdateExpression argument
ConditionalExpression test consequent alternate
AwaitExpression argument
YieldExpression argument
ThisExpression
Super
MetaProperty meta property
TemplateLiteral quasis expressions
TemplateElement
TaggedTemplateExpression tag quasi
FunctionDeclaration id params body
FunctionExpression id params body
ArrowFunctionExpression params body
AssignmentPattern left right
ObjectPattern properties
ArrayPattern elements
RestElement argument
BlockStatement body
StaticBlock body
ReturnStatement argument
ThrowStatement argument
IfStatement test consequent alternate
ForStatement init test update body
ForOfStatement left right body
ForInStatement left right body
WhileStatement test body
DoWhileStatement body test
SwitchStatement discriminant cases
SwitchCase test consequent
BreakStatement
ContinueStatement
LabeledStatement body
EmptyStatement
TryStatement block handler finalizer
CatchClause param body
ClassBody body`.split('\n').map(x => { const [ type, ...keys ] = x.split(' '); return [ type, keys ]; })));

const SKIP = new Set([ 'type', 'start', 'end', 'loc', 'range', 'typeAnnotation', 'typeParameters', 'typeArguments', 'returnType', 'superTypeArguments', 'implements' ]);
export const keysOf = node => KEYS[node.type] ?? Object.keys(node).filter(k => k[0] !== '_' && !SKIP.has(k));
export const children = (node, fn) => {
  const keys = keysOf(node);
  for (let n = 0; n < keys.length; n++) {
    const v = node[keys[n]];
    if (v === null || typeof v !== 'object') continue;
    if (Array.isArray(v)) { for (const x of v) if (x !== null && typeof x === 'object' && x.type) fn(x); }
      else if (v.type) fn(v);
  }
};

export const ident = name => ({ type: 'Identifier', name });
export const literal = value => ({ type: 'Literal', value });
export const call = (name, args = []) => ({ type: 'CallExpression', callee: ident(name), arguments: args, optional: false });
export const exprStmt = expression => ({ type: 'ExpressionStatement', expression });

export const copyOf = x => {
  if (Array.isArray(x)) return x.map(copyOf);
  if (x === null || typeof x !== 'object' || Object.getPrototypeOf(x) !== Object.prototype) return x;
  const out = { ...x };
  for (const k in out) if (typeof out[k] === 'object') out[k] = copyOf(out[k]);
  return out;
};
