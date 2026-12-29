// 2^30 bits like node, plus a limb for a carry
export const __Porffor_bigint_new = (count: number): number => {
  if (count > 0x2000001) throw new RangeError('Maximum BigInt size exceeded');
  return __Porffor_bigint_alloc(count);
};

export const __Porffor_bigint_fromNumber = (n: number): bigint => {
  if (!Number.isInteger(n)) throw new RangeError('Cannot use non-integer as BigInt');
  if (n == 0) return 0 as bigint; // not -0
  if (Math.abs(n) < 0x8000000000000) return n as bigint;

  let shift: number = 0;
  while (Math.abs(n) >= 0x20000000000000) {
    n /= 2;
    shift++;
  }

  const high: number = Math.trunc(n / 0x100000000);
  const low: number = n - high * 0x100000000;
  return __Porffor_bigint_arith(0, __Porffor_bigint_arith(9, high, shift + 32), __Porffor_bigint_arith(9, low, shift));
};

export const __Porffor_bigint_fromString = (n: string|bytestring): bigint => {
  const len: i32 = n.length;

  let negative: boolean = false;
  let offset: i32 = 0;
  if (n[0] == '-') {
    negative = true;
    offset = 1;
  } else if (n[0] == '+') {
    offset = 1;
  }

  let radix: number = 10;
  let digitBits: number = 3.33;
  if (len - offset >= 2 && n[offset] == '0') {
    const prefix: i32 = n.charCodeAt(offset + 1) | 0x20;
    if (prefix == 120) { // x
      radix = 16;
      digitBits = 4;
      offset += 2;
    } else if (prefix == 111) { // o
      radix = 8;
      digitBits = 3;
      offset += 2;
    } else if (prefix == 98) { // b
      radix = 2;
      digitBits = 1;
      offset += 2;
    }
  }
  if (Porffor.fastAnd(offset > 0, offset == len)) throw new SyntaxError('Invalid character in BigInt string');

  // 12 digits always fit inline
  const inline: boolean = len - offset <= 12;
  let ptr: number = 0;
  if (!inline) {
    ptr = __Porffor_bigint_new(Math.ceil((len - offset) * digitBits / 32) + 1);
    Porffor.IR.storeI32(ptr, 4, 0);
  }

  let acc: number = 0;
  let scale: number = 1;
  while (offset < len) {
    const char: i32 = n.charCodeAt(offset++);
    let digit: i32 = char - 48;
    if (digit > 9) {
      digit = (char | 0x20) - 87;
      if (digit < 10) digit = -1; // @ or `
    }
    if (Porffor.fastOr(digit < 0, digit >= radix)) throw new SyntaxError('Invalid character in BigInt string');

    acc = acc * radix + digit;
    scale *= radix;
    if (!inline && scale * radix > 0xffffffff) {
      __Porffor_bigint_mulSmall(ptr, scale, acc);
      acc = 0;
      scale = 1;
    }
  }

  if (inline) {
    if (negative) acc = -acc;
    return acc as bigint;
  }

  __Porffor_bigint_mulSmall(ptr, scale, acc);
  return __Porffor_bigint_fromPointer(ptr, negative);
};

export const __Porffor_bigint_toString = (x: f64, radix: any): string|bytestring => {
  if (Math.abs(x) < 0x8000000000000) return Porffor.callThis(__Number_prototype_toString, x, radix);

  let r: number = 10;
  if (radix !== undefined) {
    r = Math.trunc(ecma262.ToNumber(radix));
    if (!(r >= 2 && r <= 36)) throw new RangeError('toString() radix argument must be between 2 and 36');
  }

  // a limb's worth of digits at a time
  let chunk: i32 = 1;
  let scale: number = r;
  while (scale * r <= 0xffffffff) {
    scale *= r;
    chunk++;
  }

  let from: number = __Porffor_bigint_pointer(x);
  const len: i32 = Porffor.IR.loadI32(from, 4);
  const rest: number = __Porffor_bigint_new(len);

  // digits are written from the end
  const size: i32 = (Math.floor(len * 32 / 26) + 1) * chunk + 1;
  const digits: i32 = Porffor.malloc(size);
  let start: i32 = size;
  while (true) {
    let part: number = __Porffor_bigint_divSmall(rest, from, scale);
    from = rest;
    const last: boolean = Porffor.IR.loadI32(rest, 4) == 0;
    for (let i: i32 = 0; i < chunk; i++) {
      if (last && part == 0) break;
      const next: number = Math.floor(part / r);
      const digit: i32 = part - next * r;
      start--;
      Porffor.IR.storeU8(digits + start, 0, digit < 10 ? digit + 48 : digit + 87);
      part = next;
    }
    if (last) break;
  }
  if (__Porffor_bigint_isNegative(x)) {
    start--;
    Porffor.IR.storeU8(digits + start, 0, 45); // -
  }

  const out: bytestring = Porffor.malloc(size - start + 4);
  out.length = size - start;
  Porffor.IR.copy(Porffor.IR.ptr(out) + 4, digits + start, size - start);
  return out;
};

// 7.1.14 StringToBigInt (str)
export const __Porffor_bigint_fromStringOrUndefined = (str: string|bytestring): any => {
  try {
    return __ecma262_ToBigInt(str);
  } catch {
    return undefined;
  }
};

// 7.1.13 ToBigInt (argument)
// https://tc39.es/ecma262/#sec-tobigint
export const __ecma262_ToBigInt = (argument: any): bigint => {
  // BigInt: already primitive, ToPrimitive would return it unchanged
  if (Porffor.type(argument) == Porffor.TYPES.bigint) return argument;

  // 1. Let prim be ? ToPrimitive(argument, number).
  let prim: any = ecma262.ToPrimitive.Number(argument);

  // 2. Return the value that prim corresponds to in Table 12.
  // Table 12: BigInt Conversions
  // Argument Type 	Result
  // BigInt 	Return prim.
  if (Porffor.type(prim) == Porffor.TYPES.bigint) return prim;

  // String
  //     1. Let n be StringToBigInt(prim).
  //     2. If n is undefined, throw a SyntaxError exception.
  //     3. Return n.
  if ((Porffor.type(prim) | 0b10000000) == Porffor.TYPES.bytestring) {
    const text: any = prim.trim();
    // folded literals allow signed radix; StringToBigInt does not
    if ((text[0] == '-' || text[0] == '+') && text.length >= 3 && text[1] == '0') {
      const prefix: i32 = text.charCodeAt(2) | 0x20;
      if (prefix == 120 || prefix == 111 || prefix == 98)
        throw new SyntaxError('Invalid character in BigInt string');
    }

    return __Porffor_bigint_fromString(text);
  }

  // Boolean 	Return 1n if prim is true and 0n if prim is false.
  if (Porffor.type(prim) == Porffor.TYPES.boolean) return prim ? 1n : 0n;

  // Number 	Throw a TypeError exception.
  // Symbol 	Throw a TypeError exception.
  // Undefined 	Throw a TypeError exception.
  // Null 	Throw a TypeError exception.
  throw new TypeError('Cannot convert to BigInt');
};

// 21.2.1.1 BigInt (value)
// https://tc39.es/ecma262/#sec-bigint-constructor-number-value
export const BigInt = (value: any): bigint => {
  // 1. If NewTarget is not undefined, throw a TypeError exception.
  // 2. Let prim be ? ToPrimitive(value, number).
  const prim: any = ecma262.ToPrimitive.Number(value);

  // 3. If prim is a Number, return ? NumberToBigInt(prim).
  if (Porffor.type(prim) == Porffor.TYPES.number) return __Porffor_bigint_fromNumber(prim);

  // 4. Otherwise, return ? ToBigInt(prim).
  return __ecma262_ToBigInt(prim);
};

// low bits of x in two's complement
export const __Porffor_bigint_truncate = (bits: number, x: f64, signed: boolean): bigint => {
  // already in range
  if (bits > Porffor.IR.loadI32(__Porffor_bigint_pointer(x), 4) * 32 && (signed || !__Porffor_bigint_isNegative(x))) return x as bigint;

  const range: f64 = __Porffor_bigint_shift(1, bits);
  const out: f64 = __Porffor_bigint_arith(6, x, __Porffor_bigint_arith(1, range, 1));
  if (signed) {
    const top: f64 = __Porffor_bigint_arith(10, out, bits - 1);
    if (top != 0) return __Porffor_bigint_arith(1, out, range);
  }
  return out as bigint;
};

export const __BigInt_asIntN = (bits: any, bigint: any): bigint => {
  bits = ecma262.ToIndex(bits);
  bigint = __ecma262_ToBigInt(bigint);
  if (bits == 0) return 0n;
  if (bits == 64) return __Porffor_bigint_fromS64(__Porffor_bigint_toI64(bigint));
  return __Porffor_bigint_truncate(bits, bigint, true);
};

export const __BigInt_asUintN = (bits: any, bigint: any): bigint => {
  bits = ecma262.ToIndex(bits);
  bigint = __ecma262_ToBigInt(bigint);
  if (bits == 0) return 0n;
  if (bits == 64) return __Porffor_bigint_fromU64(__Porffor_bigint_toI64(bigint));
  return __Porffor_bigint_truncate(bits, bigint, false);
};

export const __BigInt_prototype_toString = function (this: any, radix: any): bytestring {
  if (Porffor.type(this) != Porffor.TYPES.bigint) throw new TypeError("BigInt.prototype.toString expects 'this' to be a BigInt");
  return __Porffor_bigint_toString(this, radix);
};

export const __BigInt_prototype_toLocaleString = function (this: any): bytestring {
  if (Porffor.type(this) != Porffor.TYPES.bigint) throw new TypeError("BigInt.prototype.toLocaleString expects 'this' to be a BigInt");
  return __Porffor_bigint_toString(this, 10);
};

export const __BigInt_prototype_valueOf = function (this: any): bigint {
  if (Porffor.type(this) != Porffor.TYPES.bigint) throw new TypeError("BigInt.prototype.valueOf expects 'this' to be a BigInt");
  return this;
};

export const __Porffor_bigint_isNegative = (x: f64): boolean => {
  if (Math.abs(x) < 0x8000000000000) return x < 0;
  return Porffor.IR.loadI32(__Porffor_bigint_pointer(x), 0) != 0;
};

export const __Porffor_bigint_pow = (base: f64, y: f64): bigint => {
  let e: number = __Porffor_bigint_toNumber(y);
  if (e < 0) throw new RangeError('Exponent must be positive');
  if (e == 0 || base == 1) return 1 as bigint;
  if (base == 0) return 0 as bigint;
  if (base == -1) return (Porffor.IR.loadU32(__Porffor_bigint_pointer(y), 8) % 2 == 0 ? 1 : -1) as bigint;
  if (e >= 0x40000000) throw new RangeError('Maximum BigInt size exceeded');
  if (base == 2) return __Porffor_bigint_arith(9, 1, e);

  let result: f64 = 1;
  while (true) {
    if (e % 2 == 1) result = __Porffor_bigint_arith(2, result, base);
    e = Math.floor(e / 2);
    if (e == 0) return result as bigint;
    base = __Porffor_bigint_arith(2, base, base);
  }
};

export const __Porffor_bigint_shift = (x: f64, n: number): bigint => {
  if (x == 0) return 0 as bigint;

  const negative: boolean = __Porffor_bigint_isNegative(x);
  const ptr: number = __Porffor_bigint_pointer(x);
  const len: number = Porffor.IR.loadI32(ptr, 4);
  if (n >= 0) {
    if (n >= 0x40000000) throw new RangeError('Maximum BigInt size exceeded');
    const out: number = __Porffor_bigint_new(len + Math.floor(n / 32) + 1);
    __Porffor_bigint_shlLimbs(out, ptr, n);
    return __Porffor_bigint_fromPointer(out, negative);
  }

  n = -n;
  if (n >= len * 32) return (negative ? -1 : 0) as bigint;
  const out: number = __Porffor_bigint_new(len - Math.floor(n / 32) + 1);
  const inexact: number = __Porffor_bigint_shrLimbs(out, ptr, n);
  // rounds down
  if (negative && inexact != 0) __Porffor_bigint_mulSmall(out, 1, 1);
  return __Porffor_bigint_fromPointer(out, negative);
};

export const __Porffor_bigint_divide = (x: f64, y: f64, remainder: boolean): bigint => {
  const a: number = __Porffor_bigint_pointer(x);
  const b: number = __Porffor_bigint_pointer(y);
  if (__Porffor_bigint_compareLimbs(a, b) < 0) return (remainder ? x : 0) as bigint;

  // truncates, the remainder takes the dividend's sign
  const negative: boolean = __Porffor_bigint_isNegative(x);
  const quotientNegative: boolean = negative != __Porffor_bigint_isNegative(y);
  const an: number = Porffor.IR.loadI32(a, 4);
  const bn: number = Porffor.IR.loadI32(b, 4);
  const quotient: number = __Porffor_bigint_new(an - bn + 1);
  if (bn == 1) {
    const rest: number = __Porffor_bigint_divSmall(quotient, a, Porffor.IR.loadU32(b, 8));
    if (remainder) return (negative ? -rest : rest) as bigint;
    return __Porffor_bigint_fromPointer(quotient, quotientNegative);
  }

  const rest: number = __Porffor_bigint_new(an + 1);
  __Porffor_bigint_divLimbs(quotient, rest, __Porffor_bigint_new(bn), a, b);
  if (remainder) return __Porffor_bigint_fromPointer(rest, negative);
  return __Porffor_bigint_fromPointer(quotient, quotientNegative);
};

// op: 0 + 1 - 2 * 3 / 4 % 5 ** 6 & 7 | 8 ^ 9 << 10 >> 11 >>>
export const __Porffor_bigint_arith = (op: i32, x: f64, y: f64): bigint => {
  if (y == 0 && (op == 3 || op == 4)) throw new RangeError('Division by zero');
  const small: any = __Porffor_bigint_arith64(op, x, y);
  if (Porffor.type(small) != Porffor.TYPES.undefined) return small;

  if (op == 3 || op == 4) return __Porffor_bigint_divide(x, y, op == 4);
  if (op == 5) return __Porffor_bigint_pow(x, y);
  if (op == 9) return __Porffor_bigint_shift(x, __Porffor_bigint_toNumber(y));
  if (op == 10) return __Porffor_bigint_shift(x, -__Porffor_bigint_toNumber(y));
  if (op == 11) throw new TypeError('BigInts have no unsigned right shift, use >> instead');

  let a: number = __Porffor_bigint_pointer(x);
  let b: number = __Porffor_bigint_pointer(y);
  let negative: boolean = __Porffor_bigint_isNegative(x);
  let bNegative: boolean = __Porffor_bigint_isNegative(y);
  if (op == 2) {
    const out: number = __Porffor_bigint_new(Porffor.IR.loadI32(a, 4) + Porffor.IR.loadI32(b, 4));
    __Porffor_bigint_mulLimbs(out, a, b);
    return __Porffor_bigint_fromPointer(out, negative != bNegative);
  }

  // the larger first
  if (op == 1) bNegative = !bNegative;
  if (__Porffor_bigint_compareLimbs(a, b) < 0) {
    const swap: number = a;
    a = b;
    b = swap;
    const swapNegative: boolean = negative;
    negative = bNegative;
    bNegative = swapNegative;
  }

  const len: number = Porffor.IR.loadI32(a, 4) + 1;
  const out: number = __Porffor_bigint_new(len);
  if (op < 2) {
    if (negative == bNegative) __Porffor_bigint_addLimbs(out, a, b);
      else __Porffor_bigint_subLimbs(out, a, b);
    return __Porffor_bigint_fromPointer(out, negative);
  }

  if (op == 6) negative = negative && bNegative;
    else if (op == 7) negative = negative || bNegative;
    else negative = negative != bNegative;
  __Porffor_bigint_bitLimbs(out, a, b, op, len, negative);
  return __Porffor_bigint_fromPointer(out, negative);
};

export const __Porffor_bigint_binop = (op: i32, a: any, b: any): any => {
  if (op == 0) {
    a = ecma262.ToPrimitive.Number(a);
    b = ecma262.ToPrimitive.Number(b);
    if (Porffor.fastOr((Porffor.type(a) | 0b10000000) == Porffor.TYPES.bytestring, (Porffor.type(b) | 0b10000000) == Porffor.TYPES.bytestring)) {
      const sa: any = ecma262.ToString(a);
      const sb: any = ecma262.ToString(b);
      return sa + sb;
    }
  }
  if (Porffor.type(a) != Porffor.TYPES.bigint) a = ecma262.ToNumeric(a);
  if (Porffor.type(b) != Porffor.TYPES.bigint) b = ecma262.ToNumeric(b);
  if (Porffor.fastOr(Porffor.type(a) != Porffor.TYPES.bigint, Porffor.type(b) != Porffor.TYPES.bigint))
    throw new TypeError('Cannot mix BigInts and non-BigInts in numeric expressions');
  return __Porffor_bigint_arith(op, a, b);
};
