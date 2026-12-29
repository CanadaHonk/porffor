// BigInts from 2^51 up are that plus a pointer to: u32 sign, u32 limb count, u32 limbs (least significant first)
export default ({ TYPES }) => {
  const limbsOf = (name, value) => `const u32* ${name} = (u32*)(MEM + (u32)(${value} - 2251799813685248.0));`;
  const returnI64 = (negative, magnitude) => `if (${magnitude} < 1ull << 51) return porf_box(${negative} ? -(f64)${magnitude} : (f64)${magnitude}, ${TYPES.bigint});
return porf_box((f64)porf_bigint_alloc64(${negative}, ${magnitude}) + 2251799813685248.0, ${TYPES.bigint});`;
  // undefined when an operand or the result needs more than 63 bits
  const loadI64 = (to, from) => `i64 ${to};
if (${from} < 2251799813685248.0) ${to} = (i64)${from};
else {
  ${limbsOf('limbs', from)}
  if (limbs[1] > 2 || (limbs[1] == 2 && limbs[3] >> 31)) return porf_box(0, ${TYPES.undefined});
  ${to} = limbs[1] == 2 ? (i64)((u64)limbs[3] << 32 | limbs[2]) : (i64)limbs[2];
  if (limbs[0]) ${to} = -${to};
}`;
  const trim = name => `while (${name}[1] && ${name}[${name}[1] + 1] == 0) ${name}[1]--;`;
  const func = (name, params, gives, c) => `export const ${name} = (${params.map(([ p, t ]) => `${p}_: ${t}`).join(', ')}): ${gives} => {
  Porffor.c\`${params.map(([ p, t ]) => `const ${t === 'any' ? 'jsval' : t} ${p} = \${${p}_};\n`).join('')}${c}\`;
};
`;
  const limbs = (name, pointers, numbers, gives, c) => func(name, [ ...pointers.map(x => [ x + '_at', 'u32' ]), ...numbers.map(x => [ x, 'u32' ]) ], gives, `${pointers.map(x => `u32* ${x} = (u32*)(MEM + ${x}_at);\n`).join('')}${c}`);
  return [
    func('__Porffor_bigint_fromU64', [ [ 'x', 'i64' ] ], 'bigint', `const u64 magnitude = (u64)x;
${returnI64('0', 'magnitude')}`),
    func('__Porffor_bigint_fromS64', [ [ 'x', 'i64' ] ], 'bigint', `const int negative = x < 0;
const u64 magnitude = negative ? 0 - (u64)x : (u64)x;
${returnI64('negative', 'magnitude')}`),
    func('__Porffor_bigint_toI64', [ [ 'x', 'any' ] ], 'i64', `const f64 value = x.val;
if (value < 2251799813685248.0) return (i64)value;
${limbsOf('limbs', 'value')}
const u64 low = limbs[1] > 1 ? (u64)limbs[3] << 32 | limbs[2] : limbs[2];
return (i64)(limbs[0] ? 0 - low : low);`),
    // nearest double, ties to even
    func('__Porffor_bigint_toNumber', [ [ 'value', 'f64' ] ], 'f64', `if (value < 2251799813685248.0) return value;
${limbsOf('limbs', 'value')}
const u32 len = limbs[1];
const u32* top = limbs + 1 + len;
f64 number = (f64)*top;
if (len == 2) number = (f64)((u64)top[0] << 32 | top[-1]);
if (len > 2) {
  const u32 shift = porf_clz32(*top);
  u64 high = (u64)top[0] << 32 | top[-1];
  if (shift) high = high << shift | top[-2] >> (32 - shift);
  u32 rest = top[-2] << shift;
  for (u32 i = 2; !rest && i < len - 1; i++) rest = limbs[i];
  number = ldexp((f64)(high | (rest != 0)), (int)((len - 2) * 32 - shift));
}
return limbs[0] ? -number : number;`),
    func('__Porffor_bigint_arith64', [ [ 'op', 'i32' ], [ 'a', 'f64' ], [ 'b', 'f64' ] ], 'any', `${loadI64('x', 'a')}
${loadI64('y', 'b')}
i64 r = 0;
int fits = 1;
switch (op) {
  case 0: r = (i64)((u64)x + (u64)y); fits = ((x ^ r) & (y ^ r)) >= 0; break;
  case 1: r = (i64)((u64)x - (u64)y); fits = ((x ^ y) & (x ^ r)) >= 0; break;
  case 2: r = (i64)((u64)x * (u64)y); fits = fabs((f64)x * (f64)y) < 9e18; break;
  case 3: r = x / y; break;
  case 4: r = x % y; break;
  case 6: r = x & y; break;
  case 7: r = x | y; break;
  case 8: r = x ^ y; break;
  case 9: fits = y >= 0 && y < 63; if (fits) { r = (i64)((u64)x << y); fits = r >> y == x; } break;
  case 10: fits = y >= 0; r = x >> (y < 63 ? y : 63); break;
  default: fits = 0;
}
if (!fits) return porf_box(0, ${TYPES.undefined});
const int negative = r < 0;
const u64 magnitude = negative ? 0 - (u64)r : (u64)r;
${returnI64('negative', 'magnitude')}`),
    func('__Porffor_bigint_alloc', [ [ 'count', 'u32' ] ], 'u32', `const u32 ptr = porf_alloc(8 + count * 4, ${TYPES.bigint});
*(u32*)(MEM + ptr + 4) = count;
return ptr;`),
    func('__Porffor_bigint_pointer', [ [ 'value', 'f64' ] ], 'u32', `if (value >= 2251799813685248.0) return (u32)(value - 2251799813685248.0);
const u64 magnitude = (u64)fabs(value);
const u32 ptr = porf_bigint_alloc64(value < 0, magnitude);
if (magnitude == 0) *(u32*)(MEM + ptr + 4) = 0;
return ptr;`),
    func('__Porffor_bigint_fromPointer', [ [ 'ptr', 'u32' ], [ 'negative', 'i32' ] ], 'bigint', `u32* limbs = (u32*)(MEM + ptr);
const u32 len = limbs[1];
if (len == 0) return porf_box(0, ${TYPES.bigint});
if (len == 1 || (len == 2 && limbs[3] < 1u << 19)) {
  const f64 value = (len == 2 ? limbs[3] * 4294967296.0 : 0) + limbs[2];
  return porf_box(negative ? -value : value, ${TYPES.bigint});
}
limbs[0] = negative;
return porf_box((f64)ptr + 2251799813685248.0, ${TYPES.bigint});`),
    limbs('__Porffor_bigint_compareLimbs', [ 'a', 'b' ], [], 'i32', `if (a[1] != b[1]) return a[1] < b[1] ? -1 : 1;
for (u32 i = a[1] + 1; i > 1; i--) if (a[i] != b[i]) return a[i] < b[i] ? -1 : 1;
return 0;`),
    // a is the longer
    limbs('__Porffor_bigint_addLimbs', [ 'out', 'a', 'b' ], [], 'void', `const u32 an = a[1], bn = b[1];
u64 sum = 0;
for (u32 i = 2; i < an + 2; i++) {
  sum += (u64)a[i] + (i < bn + 2 ? b[i] : 0);
  out[i] = (u32)sum;
  sum >>= 32;
}
out[an + 2] = (u32)sum;
out[1] = an + (u32)sum;`),
    // a is the larger
    limbs('__Porffor_bigint_subLimbs', [ 'out', 'a', 'b' ], [], 'void', `const u32 an = a[1], bn = b[1];
i64 diff = 0;
for (u32 i = 2; i < an + 2; i++) {
  diff += (i64)a[i] - (i < bn + 2 ? b[i] : 0);
  out[i] = (u32)diff;
  diff >>= 32;
}
out[1] = an;
${trim('out')}`),
    limbs('__Porffor_bigint_mulLimbs', [ 'out', 'a', 'b' ], [], 'void', `const u32 an = a[1], bn = b[1];
memset(out + 2, 0, (size_t)(an + bn) * 4);
for (u32 i = 0; i < an; i++) {
  const u64 limb = a[i + 2];
  u32* row = out + 2 + i;
  u64 carry = 0;
  for (u32 j = 0; j < bn; j++) {
    carry += limb * b[j + 2] + row[j];
    row[j] = (u32)carry;
    carry >>= 32;
  }
  row[bn] = (u32)carry;
}
out[1] = an + bn;
${trim('out')}`),
    // x = x * by + add
    limbs('__Porffor_bigint_mulSmall', [ 'x' ], [ 'by', 'add' ], 'void', `u64 carry = add;
for (u32 i = 2; i < x[1] + 2; i++) {
  carry += (u64)x[i] * by;
  x[i] = (u32)carry;
  carry >>= 32;
}
if (carry) x[2 + x[1]++] = (u32)carry;`),
    // gives the remainder
    limbs('__Porffor_bigint_divSmall', [ 'out', 'a' ], [ 'by' ], 'u32', `u64 rest = 0;
for (u32 i = a[1] + 1; i > 1; i--) {
  rest = rest << 32 | a[i];
  out[i] = (u32)(rest / by);
  rest %= by;
}
out[1] = a[1];
${trim('out')}
return (u32)rest;`),
    // knuth's algorithm D for b of two limbs or more, rest has a limb more than a
    limbs('__Porffor_bigint_divLimbs', [ 'quotient', 'rest', 'scratch', 'a', 'b' ], [], 'void', `const u32 n = b[1], m = a[1] - n;
const u32 shift = porf_clz32(b[n + 1]);
u32* u = rest + 2;
u32* v = scratch + 2;
u32 carry = 0;
for (u32 i = 0; i < n; i++) {
  v[i] = b[i + 2] << shift | carry;
  carry = (u32)((u64)b[i + 2] << shift >> 32);
}
carry = 0;
for (u32 i = 0; i < m + n; i++) {
  u[i] = a[i + 2] << shift | carry;
  carry = (u32)((u64)a[i + 2] << shift >> 32);
}
u[m + n] = carry;

for (u32 j = m + 1; j-- > 0;) {
  const u64 top = (u64)u[j + n] << 32 | u[j + n - 1];
  u64 q = top / v[n - 1], r = top % v[n - 1];
  while (q >> 32 || q * v[n - 2] > (r << 32 | u[j + n - 2])) {
    q--;
    r += v[n - 1];
    if (r >> 32) break;
  }

  u64 product = 0;
  i64 diff = 0;
  for (u32 i = 0; i < n; i++) {
    product += q * v[i];
    diff += (i64)u[i + j] - (u32)product;
    u[i + j] = (u32)diff;
    product >>= 32;
    diff >>= 32;
  }
  diff += (i64)u[j + n] - (i64)product;
  u[j + n] = (u32)diff;

  if (diff < 0) {
    q--;
    u64 sum = 0;
    for (u32 i = 0; i < n; i++) {
      sum += (u64)u[i + j] + v[i];
      u[i + j] = (u32)sum;
      sum >>= 32;
    }
    u[j + n] += (u32)sum;
  }
  quotient[j + 2] = (u32)q;
}

for (u32 i = 0; i < n; i++) u[i] = (u32)(((u64)u[i + 1] << 32 | u[i]) >> shift);
quotient[1] = m + 1;
rest[1] = n;
${trim('quotient')}
${trim('rest')}`),
    limbs('__Porffor_bigint_shlLimbs', [ 'out', 'a' ], [ 'bits' ], 'void', `const u32 skip = bits >> 5, shift = bits & 31;
u32 carry = 0;
memset(out + 2, 0, (size_t)skip * 4);
for (u32 i = 2; i < a[1] + 2; i++) {
  out[i + skip] = a[i] << shift | carry;
  carry = (u32)((u64)a[i] << shift >> 32);
}
out[1] = a[1] + skip;
if (carry) out[2 + out[1]++] = carry;`),
    // gives whether any set bits were shifted out
    limbs('__Porffor_bigint_shrLimbs', [ 'out', 'a' ], [ 'bits' ], 'i32', `const u32 skip = bits >> 5, shift = bits & 31, len = a[1];
u32 lost = a[skip + 2] & ((1u << shift) - 1);
for (u32 i = 0; !lost && i < skip; i++) lost = a[i + 2];
for (u32 i = skip; i < len; i++) out[i - skip + 2] = (u32)(((u64)(i + 1 < len ? a[i + 3] : 0) << 32 | a[i + 2]) >> shift);
out[1] = len - skip;
${trim('out')}
return lost != 0;`),
    // two's complement op of a and b into len limbs
    limbs('__Porffor_bigint_bitLimbs', [ 'out', 'a', 'b' ], [ 'op', 'len', 'negative' ], 'void', `const u32 an = a[0] && a[1], bn = b[0] && b[1];
u32 ac = an, bc = bn, oc = negative;
for (u32 i = 0; i < len; i++) {
  u32 x = i < a[1] ? a[i + 2] : 0, y = i < b[1] ? b[i + 2] : 0;
  if (an) { x = ~x + ac; ac = ac && x == 0; }
  if (bn) { y = ~y + bc; bc = bc && y == 0; }
  u32 z = op == 6 ? x & y : op == 7 ? x | y : x ^ y;
  if (negative) { z = ~z + oc; oc = oc && z == 0; }
  out[i + 2] = z;
}
out[1] = len;
${trim('out')}`)
  ].join('\n');
};
