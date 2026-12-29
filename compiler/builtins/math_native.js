export default () => {
  const number = (name, c, params = [ 'x' ]) => `export const __Math_${name} = (${params.map(p => `${p}: any`).join(', ')}): number => {
${params.map(p => `  let ${p}_: f64 = __ecma262_ToNumber(${p});`).join('\n')}
  let out: f64 = 0;
  Porffor.c\`${c.replaceAll('OUT', '${out}').replace(/\b[A-Z]\b/g, x => `\${${x.toLowerCase()}_}`)}\`;
  return out;
};
`;
  return [
    ...[ 'exp', 'log2', 'log', 'log10', 'expm1', 'log1p', 'sqrt', 'cbrt', 'sin', 'cos', 'tan', 'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh', 'asin', 'acos', 'atan', 'floor', 'ceil', 'trunc' ].map(x => number(x, `OUT = ${x}(X);`)),
    number('abs', 'OUT = fabs(X);'),
    number('round', 'OUT = porf_round(X);'),
    number('atan2', 'OUT = atan2(Y, X);', [ 'y', 'x' ]),
    // C gives 1 where the language has NaN
    number('pow', 'OUT = Y != Y || (X == 1.0 || X == -1.0) && isinf(Y) ? NAN : pow(X, Y);', [ 'x', 'y' ]),
    number('sign', 'OUT = X != X || X == 0.0 ? X : copysign(1.0, X);'),
    number('clz32', 'OUT = (f64)porf_clz32(porf_to_uint32(X));'),
    number('fround', 'OUT = (f64)(f32)X;'),
    // ties to even
    number('f16round', `const f64 a = fabs(X);
if (a != a || a == 0.0 || a == INFINITY) OUT = X;
else if (a >= 65520.0) OUT = copysign(INFINITY, X);
else {
  int e;
  frexp(a, &e);
  if (e < -13) e = -13;
  const f64 ulp = ldexp(1.0, e - 11);
  OUT = copysign(nearbyint(a / ulp) * ulp, X);
}`),
    number('imul', 'OUT = (f64)(i32)(porf_to_uint32(X) * porf_to_uint32(Y));', [ 'x', 'y' ])
  ].join('') + `
let randomA: u64 = 0;
let randomB: u64 = 0;
// xoroshiro128+, seeded by the system on first use
export const __Porffor_prng = (): u64 => {
  let a: u64 = randomA;
  let b: u64 = randomB;
  let out: u64 = 0;
  Porffor.c\`if ((\${a} | \${b}) == 0) { if (getentropy(&\${a}, 8) || getentropy(&\${b}, 8)) abort(); \${b} |= 1; }
\${out} = \${a} + \${b};
\${b} ^= \${a};
\${a} = (\${a} << 24 | \${a} >> 40) ^ \${b} ^ \${b} << 16;
\${b} = \${b} << 37 | \${b} >> 27;\`;
  randomA = a;
  randomB = b;
  return out;
};
export const __Math_random = (): number => {
  const bits: u64 = __Porffor_prng();
  let out: f64 = 0;
  Porffor.c\`\${out} = (f64)(\${bits} >> 11) * 0x1p-53;\`;
  return out;
};
`;
};
