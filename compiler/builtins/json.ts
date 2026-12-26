export const __Porffor_json_hexDigit = (n: i32, upper: boolean): i32 => n < 10 ? n + 48 : n + (upper ? 55 : 87);

// output buffer: chars used, capacity, is utf-16, chars. writers return it as growing moves it
export const __Porffor_json_newBuffer = (used: i32, cap: i32, wide: i32): i32 => {
  const buffer: i32 = Porffor.malloc(12 + (cap << wide));
  Porffor.IR.storeI32(buffer, 0, used);
  Porffor.IR.storeI32(buffer, 4, cap);
  Porffor.IR.storeI32(buffer, 8, wide);
  return buffer;
};

export const __Porffor_json_reserve = (buffer: i32, chars: i32): i32 => {
  const used: i32 = Porffor.IR.loadI32(buffer, 0);
  if (used + chars <= Porffor.IR.loadI32(buffer, 4)) return buffer;

  const wide: i32 = Porffor.IR.loadI32(buffer, 8);
  const out: i32 = __Porffor_json_newBuffer(used, (used + chars) * 2, wide);
  Porffor.IR.copy(out + 12, buffer + 12, used << wide);
  return out;
};

export const __Porffor_json_widen = (buffer: i32): i32 => {
  const used: i32 = Porffor.IR.loadI32(buffer, 0);
  const out: i32 = __Porffor_json_newBuffer(used, Porffor.IR.loadI32(buffer, 4), 1);
  for (let i: i32 = 0; i < used; i++) Porffor.IR.storeU16(out + i * 2, 12, Porffor.IR.loadU8(buffer + i, 12));
  return out;
};

export const __Porffor_json_writeChar = (_buffer: i32, char: i32): i32 => {
  const buffer: i32 = __Porffor_json_reserve(_buffer, 1);
  const used: i32 = Porffor.IR.loadI32(buffer, 0);
  if (Porffor.IR.loadI32(buffer, 8)) Porffor.IR.storeU16(buffer + used * 2, 12, char);
    else Porffor.IR.storeU8(buffer + used, 12, char);
  Porffor.IR.storeI32(buffer, 0, used + 1);
  return buffer;
};

export const __Porffor_json_write = (_buffer: i32, str: any): i32 => {
  const len: i32 = str.length;
  let buffer: i32 = __Porffor_json_reserve(_buffer, len);
  if (Porffor.fastAnd(Porffor.type(str) == Porffor.TYPES.bytestring, Porffor.IR.loadI32(buffer, 8) == 0)) {
    const used: i32 = Porffor.IR.loadI32(buffer, 0);
    Porffor.IR.copy(buffer + used + 12, Porffor.IR.ptr(str) + 4, len);
    Porffor.IR.storeI32(buffer, 0, used + len);
    return buffer;
  }

  for (let i: i32 = 0; i < len; i++) {
    const c: i32 = str.charCodeAt(i);
    if (Porffor.fastAnd(c > 0xff, Porffor.IR.loadI32(buffer, 8) == 0)) buffer = __Porffor_json_widen(buffer);
    buffer = __Porffor_json_writeChar(buffer, c);
  }
  return buffer;
};

export const __Porffor_json_writeEscape = (_buffer: i32, char: i32): i32 => {
  let buffer: i32 = __Porffor_json_writeChar(_buffer, 92); // \
  if (Porffor.fastOr(char == 0x22, char == 0x5c)) return __Porffor_json_writeChar(buffer, char);
  if (char == 0x08) return __Porffor_json_writeChar(buffer, 98); // b
  if (char == 0x09) return __Porffor_json_writeChar(buffer, 116); // t
  if (char == 0x0a) return __Porffor_json_writeChar(buffer, 110); // n
  if (char == 0x0c) return __Porffor_json_writeChar(buffer, 102); // f
  if (char == 0x0d) return __Porffor_json_writeChar(buffer, 114); // r

  buffer = __Porffor_json_writeChar(buffer, 117); // u
  buffer = __Porffor_json_writeChar(buffer, __Porffor_json_hexDigit(char >> 12, false));
  buffer = __Porffor_json_writeChar(buffer, __Porffor_json_hexDigit((char >> 8) & 15, false));
  buffer = __Porffor_json_writeChar(buffer, __Porffor_json_hexDigit((char >> 4) & 15, false));
  return __Porffor_json_writeChar(buffer, __Porffor_json_hexDigit(char & 15, false));
};

export const __Porffor_json_isLoneSurrogate = (str: string, i: i32, c: i32): boolean => {
  if (Porffor.fastOr(c < 0xd800, c > 0xdfff)) return false;
  if (c <= 0xdbff) return i + 1 == str.length || (str.charCodeAt(i + 1) & 0xfc00) != 0xdc00;
  return i == 0 || (str.charCodeAt(i - 1) & 0xfc00) != 0xd800;
};

// 25.5.2.3 QuoteJSONString (value)
// https://tc39.es/ecma262/#sec-quotejsonstring
export const __Porffor_json_writeQuoted = (_buffer: i32, str: any): i32 => {
  const len: i32 = str.length;
  const ptr: i32 = Porffor.IR.ptr(str);
  const strWide: boolean = Porffor.type(str) == Porffor.TYPES.string;

  // room for the rest unescaped and the closing quote
  let buffer: i32 = __Porffor_json_reserve(_buffer, len + 2);
  let used: i32 = Porffor.IR.loadI32(buffer, 0);
  let wide: i32 = Porffor.IR.loadI32(buffer, 8);
  let i: i32 = 0;

  if (wide) Porffor.IR.storeU16(buffer + used * 2, 12, 34);
    else Porffor.IR.storeU8(buffer + used, 12, 34);
  used++;

  if (Porffor.fastAnd(!strWide, wide == 0)) {
    const dst: i32 = buffer + used;
    for (; i < len; i++) {
      const c: i32 = Porffor.IR.loadU8(ptr + i, 4);
      if (Porffor.fastOr(c < 0x20, c == 0x22, c == 0x5c)) break;
      Porffor.IR.storeU8(dst + i, 12, c);
    }
    used += i;
  }

  for (; i < len; i++) {
    let c: i32 = 0;
    if (strWide) c = Porffor.IR.loadU16(ptr + i * 2, 4);
      else c = Porffor.IR.loadU8(ptr + i, 4);

    if (Porffor.fastOr(c < 0x20, c == 0x22, c == 0x5c) || __Porffor_json_isLoneSurrogate(str, i, c)) {
      Porffor.IR.storeI32(buffer, 0, used);
      buffer = __Porffor_json_writeEscape(__Porffor_json_reserve(buffer, len - i + 6), c);
      used = Porffor.IR.loadI32(buffer, 0);
      continue;
    }

    if (Porffor.fastAnd(c > 0xff, wide == 0)) {
      Porffor.IR.storeI32(buffer, 0, used);
      buffer = __Porffor_json_widen(buffer);
      wide = 1;
    }

    if (wide) Porffor.IR.storeU16(buffer + used * 2, 12, c);
      else Porffor.IR.storeU8(buffer + used, 12, c);
    used++;
  }

  if (wide) Porffor.IR.storeU16(buffer + used * 2, 12, 34);
    else Porffor.IR.storeU8(buffer + used, 12, 34);
  Porffor.IR.storeI32(buffer, 0, used + 1);
  return buffer;
};

export const __Porffor_json_writeIndent = (_buffer: i32, depth: i32, space: any): i32 => {
  if (space === undefined) return _buffer;
  let buffer: i32 = __Porffor_json_writeChar(_buffer, 10); // \n
  for (let i: i32 = 0; i < depth; i++) buffer = __Porffor_json_write(buffer, space);
  return buffer;
};

// replace the trailing comma, if any, with a newline and close
export const __Porffor_json_writeClose = (_buffer: i32, start: i32, char: i32, depth: i32, space: any): i32 => {
  let buffer: i32 = _buffer;
  const used: i32 = Porffor.IR.loadI32(buffer, 0);
  if (used > start) {
    Porffor.IR.storeI32(buffer, 0, used - 1);
    buffer = __Porffor_json_writeIndent(buffer, depth, space);
  }
  return __Porffor_json_writeChar(buffer, char);
};

export const __Porffor_json_isPlain = (value: any): boolean => Porffor.fastOr(
  value === null,
  value === true,
  value === false,
  (Porffor.type(value) | 0b10000000) == Porffor.TYPES.bytestring,
  Porffor.type(value) == Porffor.TYPES.number
);

// steps 2-4 of 25.5.2.2 SerializeJSONProperty, undefined when there is nothing to write
// https://tc39.es/ecma262/#sec-serializejsonproperty
export const __Porffor_json_getValue = (holder: any, key: any, value: any, replacer: any): any => {
  if (Porffor.fastAnd(replacer === undefined, __Porffor_json_isPlain(value))) return value;

  if (Porffor.object.isObject(value) || Porffor.type(value) == Porffor.TYPES.bigint) {
    const toJSON: any = value.toJSON;
    if (Porffor.type(toJSON) == Porffor.TYPES.function) value = toJSON.call(value, ecma262.ToString(key));
  }
  if (replacer !== undefined) value = replacer.call(holder, ecma262.ToString(key), value);

  if (Porffor.type(value) == Porffor.TYPES.numberobject) return ecma262.ToNumber(value);
  if (Porffor.type(value) == Porffor.TYPES.stringobject) return ecma262.ToString(value);
  if (Porffor.type(value) == Porffor.TYPES.booleanobject) return Porffor.callThis(__Boolean_prototype_valueOf, value);

  if (Porffor.type(value) == Porffor.TYPES.bigint) throw new TypeError('Cannot serialize BigInts');
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(value) == Porffor.TYPES.proxy) if (__Porffor_proxy_isCallable(value)) return undefined;
  }
  if (__Porffor_json_isPlain(value) || Porffor.type(value) > Porffor.TYPES.function) return value;
  return undefined;
};

export const __Porffor_json_serializeProperty = (_buffer: i32, holder: any, key: any, value: any, replacer: any, keys: any, depth: i32, space: any, stack: any[]): i32 => {
  value = __Porffor_json_getValue(holder, key, value, replacer);
  if (value === undefined) return _buffer;

  let buffer: i32 = __Porffor_json_writeIndent(_buffer, depth, space);
  buffer = __Porffor_json_writeQuoted(buffer, key);
  buffer = __Porffor_json_writeChar(buffer, 58); // :
  if (space !== undefined) buffer = __Porffor_json_writeChar(buffer, 32); // space

  buffer = __Porffor_json_serialize(buffer, value, replacer, keys, depth, space, stack);
  return __Porffor_json_writeChar(buffer, 44); // ,
};

export const __Porffor_json_serialize = (_buffer: i32, value: any, replacer: any, keys: any, depth: i32, space: any, stack: any[]): i32 => {
  let buffer: i32 = _buffer;

  if ((Porffor.type(value) | 0b10000000) == Porffor.TYPES.bytestring) return __Porffor_json_writeQuoted(buffer, value);
  if (Porffor.type(value) == Porffor.TYPES.number) {
    if (!Number.isFinite(value)) return __Porffor_json_write(buffer, 'null');
    buffer = __Porffor_json_reserve(buffer, 25);
    if (Porffor.IR.loadI32(buffer, 8)) return __Porffor_json_write(buffer, Porffor.callThis(__Number_prototype_toString, value, 10));

    let used: i32 = Porffor.IR.loadI32(buffer, 0);
    Porffor.c`${used} += (i32)porf_num_write((char*)MEM + ${buffer} + 12 + ${used}, ${value}.val);`;
    Porffor.IR.storeI32(buffer, 0, used);
    return buffer;
  }
  if (value === null) return __Porffor_json_write(buffer, 'null');
  if (value === true) return __Porffor_json_write(buffer, 'true');
  if (value === false) return __Porffor_json_write(buffer, 'false');
  if (__JSON_isRawJSON(value)) return __Porffor_json_write(buffer, value.rawJSON);

  // ancestors are stack[0..depth), a cycle keeps recursing so checking at powers of two still finds it
  if ((depth & (depth - 1)) == 0) for (let i: i32 = 0; i < depth; i++) if (stack[i] === value) throw new TypeError('Converting circular structure to JSON');
  stack[depth] = value;

  if (__Array_isArray(value)) {
    buffer = __Porffor_json_writeChar(buffer, 91); // [
    const start: i32 = Porffor.IR.loadI32(buffer, 0);

    const len: number = __Porffor_array_lengthOf(value);
    for (let i: number = 0; i < len; i++) {
      const item: any = __Porffor_json_getValue(value, i, __Porffor_array_get(value, i), replacer);
      buffer = __Porffor_json_writeIndent(buffer, depth + 1, space);
      if (item === undefined) buffer = __Porffor_json_write(buffer, 'null');
        else buffer = __Porffor_json_serialize(buffer, item, replacer, keys, depth + 1, space, stack);
      buffer = __Porffor_json_writeChar(buffer, 44); // ,
    }

    return __Porffor_json_writeClose(buffer, start, 93, depth, space); // ]
  }

  buffer = __Porffor_json_writeChar(buffer, 123); // {
  const start: i32 = Porffor.IR.loadI32(buffer, 0);

  if (keys !== undefined) {
    for (const key of (keys as any[])) buffer = __Porffor_json_serializeProperty(buffer, value, key, value[key], replacer, keys, depth + 1, space, stack);
  } else {
    // own keys only, for..in also walks inherited ones
    const inherited: i32 = __Porffor_object_hasInheritedEnumerable(value);
    for (const key in value) {
      // skip symbol keys
      if (Porffor.type(key) == Porffor.TYPES.symbol) continue;
      if (inherited && !__Object_hasOwn(value, key)) continue;

      buffer = __Porffor_json_serializeProperty(buffer, value, key, value[key], replacer, keys, depth + 1, space, stack);
    }
  }

  return __Porffor_json_writeClose(buffer, start, 125, depth, space); // }
};

export const __JSON_rawJSON = (text: any): object => {
  const jsonString: any = ecma262.ToString(text);
  const len: i32 = jsonString.length;
  if (len == 0) throw new SyntaxError('Invalid raw JSON text');

  // no surrounding whitespace, objects or arrays
  const first: i32 = jsonString.charCodeAt(0);
  const last: i32 = jsonString.charCodeAt(len - 1);
  if (Porffor.fastOr(first == 9, first == 10, first == 13, first == 32, first == 91, first == 123,
    last == 9, last == 10, last == 13, last == 32)) throw new SyntaxError('Invalid raw JSON text');
  __JSON_parse(jsonString, undefined);

  const out: object = __Object_create(null);
  __Porffor_object_fastAdd(out, 'rawJSON', jsonString, 0b0100);

  // inextensible + [[IsRawJSON]]
  Porffor.IR.storeU8(out, 4, Porffor.IR.loadU8(out, 4) | 0b0101);
  return out;
};

export const __JSON_isRawJSON = (O: any): boolean => {
  if (Porffor.fastOr(Porffor.type(O) != Porffor.TYPES.object, O === null)) return false;
  return (Porffor.IR.loadU8(O, 4) & 0b0100) != 0;
};

// 25.5.2 JSON.stringify (value [, replacer [, space]])
// https://tc39.es/ecma262/#sec-json.stringify
export const __JSON_stringify = (value: any, replacer: any, space: any) => {
  let keys: any = undefined;
  if (Porffor.type(replacer) != Porffor.TYPES.function) {
    if (Array.isArray(replacer)) {
      keys = Porffor.array.new(0);
      const seen: object = {};
      const len: number = __Porffor_array_lengthOf(replacer);
      for (let i: number = 0; i < len; i++) {
        const x: any = __Porffor_array_get(replacer, i);
        let k: any = undefined;
        if (Porffor.fastOr((Porffor.type(x) | 0b10000000) == Porffor.TYPES.bytestring, Porffor.type(x) == Porffor.TYPES.number,
          Porffor.type(x) == Porffor.TYPES.stringobject, Porffor.type(x) == Porffor.TYPES.numberobject)) k = ecma262.ToString(x);
        if (k === undefined) continue;
        const hash: i32 = __Porffor_object_hash(k);
        if (__Porffor_object_find(seen, k, hash) != 0) continue;
        __Porffor_object_add(seen, k, hash, 0b1110);
        Porffor.array.fastPush(keys, k);
      }
    }
    replacer = undefined;
  }

  if (Porffor.type(space) == Porffor.TYPES.numberobject) space = ecma262.ToNumber(space);
    else if (Porffor.type(space) == Porffor.TYPES.stringobject) space = ecma262.ToString(space);

  if (Porffor.type(space) == Porffor.TYPES.number) space = Porffor.callThis(__ByteString_prototype_repeat, ' ', Math.max(Math.min(ecma262.ToIntegerOrInfinity(space), 10), 0));
    else if ((Porffor.type(space) | 0b10000000) == Porffor.TYPES.bytestring) space = space.slice(0, 10);
    else space = undefined;
  if (space !== undefined && space.length == 0) space = undefined;

  let holder: any = undefined;
  if (replacer !== undefined) {
    holder = {};
    holder[''] = value;
  }
  value = __Porffor_json_getValue(holder, '', value, replacer);
  if (value === undefined) return undefined;
  if (Porffor.type(value) == Porffor.TYPES.number) return Number.isFinite(value) ? Porffor.callThis(__Number_prototype_toString, value, 10) : 'null';

  let buffer: i32 = 0;
  if ((Porffor.type(value) | 0b10000000) == Porffor.TYPES.bytestring) buffer = __Porffor_json_writeQuoted(__Porffor_json_newBuffer(0, value.length + 2, 0), value);
    else buffer = __Porffor_json_serialize(__Porffor_json_newBuffer(0, 500, 0), value, replacer, keys, 0, space, Porffor.array.new(0));

  const len: i32 = Porffor.IR.loadI32(buffer, 0);
  const wide: i32 = Porffor.IR.loadI32(buffer, 8);
  let out: i32 = buffer;
  // a small result is copied out so the rest of the buffer can be collected
  if (len * 4 < Porffor.IR.loadI32(buffer, 4)) out = Porffor.malloc(6 + (len << wide));
  Porffor.IR.copy(out + 4, buffer + 12, len << wide);
  Porffor.IR.storeI32(out, 0, len);
  if (wide) return out as string;
  return out as bytestring;
};


export const __Porffor_json_skipWhitespace = (text: bytestring, pos: i32, len: i32): i32 => {
  while (pos < len) {
    const c: i32 = text.charCodeAt(pos);
    if (c > 32) break; // fast path

    if (c == 32 || c == 9 || c == 10 || c == 13) pos++;
      else break;
  }

  return pos;
};

export const __Porffor_json_skipDigits = (text: bytestring, pos: i32, len: i32): i32 => {
  while (pos < len) {
    const c: i32 = text.charCodeAt(pos);
    if (c < 48 || c > 57) break;
    pos++;
  }

  return pos;
};

// parse records for reviver source text: [ value, source or child records ]
export const __Porffor_json_parseRecord = (text: bytestring, posPtr: i32, len: i32): any[] => {
  const start: i32 = __Porffor_json_skipWhitespace(text, Porffor.IR.loadI32(posPtr, 0), len);
  Porffor.IR.storeI32(posPtr, 0, start);

  const rec: any[] = Porffor.array.new(2);
  rec.length = 2;
  rec[0] = __Porffor_json_parseValue(text, posPtr, len, rec);
  if (!Porffor.object.isObject(rec[0])) rec[1] = Porffor.callThis(__ByteString_prototype_slice, text, start, Porffor.IR.loadI32(posPtr, 0));
  return rec;
};

export const __Porffor_json_parseValue = (text: bytestring, posPtr: i32, len: i32, rec: any): any => {
  let pos: i32 = __Porffor_json_skipWhitespace(text, Porffor.IR.loadI32(posPtr, 0), len);
  if (pos >= len) throw new SyntaxError('Unexpected end of JSON input');

  const c: i32 = text.charCodeAt(pos);
  if (c == 110) { // 'n' - null
    if (pos + 4 <= len &&
        text.charCodeAt(pos + 1) == 117 && // 'u'
        text.charCodeAt(pos + 2) == 108 && // 'l'
        text.charCodeAt(pos + 3) == 108) { // 'l'
      pos += 4;
      Porffor.IR.storeI32(posPtr, 0, pos);
      return null;
    }
    throw new SyntaxError('Unexpected token');
  }

  if (c == 116) { // 't' - true
    if (pos + 4 <= len &&
        text.charCodeAt(pos + 1) == 114 && // 'r'
        text.charCodeAt(pos + 2) == 117 && // 'u'
        text.charCodeAt(pos + 3) == 101) { // 'e'
      pos += 4;
      Porffor.IR.storeI32(posPtr, 0, pos);
      return true;
    }
    throw new SyntaxError('Unexpected token');
  }

  if (c == 102) { // 'f' - false
    if (pos + 5 <= len &&
        text.charCodeAt(pos + 1) == 97 && // 'a'
        text.charCodeAt(pos + 2) == 108 && // 'l'
        text.charCodeAt(pos + 3) == 115 && // 's'
        text.charCodeAt(pos + 4) == 101) { // 'e'
      pos += 5;
      Porffor.IR.storeI32(posPtr, 0, pos);
      return false;
    }
    throw new SyntaxError('Unexpected token');
  }

  if (c == 34) { // '"' - string
    pos++;
    const start: i32 = pos;

    let strEnd: i32 = pos;
    let hasEscape: boolean = false;
    while (strEnd < len) {
      const ch: i32 = text.charCodeAt(strEnd);
      if (ch == 34) break;
      if (ch == 92) {
        hasEscape = true;
        strEnd++;
      }
      strEnd++;
    }
    if (strEnd >= len) throw new SyntaxError('Unterminated string');

    const out: bytestring = Porffor.malloc(6 + (strEnd - pos));
    Porffor.IR.storeI32(out, 0, 0);

    if (!hasEscape) {
      while (pos < strEnd) {
        const ch: i32 = text.charCodeAt(pos);
        if (ch >= 0x00 && ch <= 0x1f) throw new SyntaxError('Unescaped control character');
        Porffor.bytestring.appendChar(out, ch);
        pos++;
      }
      pos++;
      Porffor.IR.storeI32(posPtr, 0, pos);
      return out;
    }

    while (pos < len) {
      const ch: i32 = text.charCodeAt(pos);
      if (ch == 34) { // closing "
        pos++;
        Porffor.IR.storeI32(posPtr, 0, pos);
        return out;
      }
      if (ch == 92) { // backslash
        pos++;
        if (pos >= len) throw new SyntaxError('Unterminated string');

        const esc: i32 = text.charCodeAt(pos++);
        if (esc == 34) Porffor.bytestring.appendChar(out, 34); // \"
          else if (esc == 92) Porffor.bytestring.appendChar(out, 92); // \\
          else if (esc == 47) Porffor.bytestring.appendChar(out, 47); // \/
          else if (esc == 98) Porffor.bytestring.appendChar(out, 8); // \b
          else if (esc == 102) Porffor.bytestring.appendChar(out, 12); // \f
          else if (esc == 110) Porffor.bytestring.appendChar(out, 10); // \n
          else if (esc == 114) Porffor.bytestring.appendChar(out, 13); // \r
          else if (esc == 116) Porffor.bytestring.appendChar(out, 9); // \t
          else if (esc == 117) { // \u
            const unicode: i32 = __Porffor_json_hex4(text, pos, len);
            pos += 4;
            if (unicode > 0xff) return __Porffor_json_parseWideString(text, start, posPtr, len, strEnd);
            Porffor.bytestring.appendChar(out, unicode);
          } else throw new SyntaxError('Invalid escape sequence');
      } else {
        if (ch >= 0x00 && ch <= 0x1f) throw new SyntaxError('Unescaped control character');
        Porffor.bytestring.appendChar(out, ch);
        pos++;
      }
    }
    throw new SyntaxError('Unterminated string');
  }

  if (c == 91) { // '[' - array
    pos++;
    const arr: any[] = Porffor.array.new(4);
    if (rec !== undefined) rec[1] = Porffor.array.new(4);
    pos = __Porffor_json_skipWhitespace(text, pos, len);

    if (pos < len && text.charCodeAt(pos) == 93) { // empty array
      pos++;
      Porffor.IR.storeI32(posPtr, 0, pos);
      return arr;
    }

    while (true) {
      Porffor.IR.storeI32(posPtr, 0, pos);
      if (rec === undefined) {
        Porffor.array.fastPush(arr, __Porffor_json_parseValue(text, posPtr, len, undefined));
      } else {
        const child: any[] = __Porffor_json_parseRecord(text, posPtr, len);
        Porffor.array.fastPush(rec[1], child);
        Porffor.array.fastPush(arr, child[0]);
      }
      pos = __Porffor_json_skipWhitespace(text, Porffor.IR.loadI32(posPtr, 0), len);
      if (pos >= len) throw new SyntaxError('Unterminated array');

      const next: i32 = text.charCodeAt(pos);
      if (next == 93) { // ]
        pos++;
        Porffor.IR.storeI32(posPtr, 0, pos);
        break;
      }
      if (next == 44) { // ,
        pos++;
        continue;
      }
      throw new SyntaxError('Expected , or ]');
    }
    return arr;
  }

  if (c == 123) { // '{' - object
    pos++;
    const obj: any = {};
    if (rec !== undefined) rec[1] = __Object_create(null);
    pos = __Porffor_json_skipWhitespace(text, pos, len);

    if (pos < len && text.charCodeAt(pos) == 125) { // empty object
      pos++;
      Porffor.IR.storeI32(posPtr, 0, pos);
      return obj;
    }

    while (true) {
      pos = __Porffor_json_skipWhitespace(text, pos, len);
      if (pos >= len || text.charCodeAt(pos) != 34) throw new SyntaxError('Expected string key');

      Porffor.IR.storeI32(posPtr, 0, pos);
      const key: any = __Porffor_json_parseValue(text, posPtr, len, undefined);
      pos = __Porffor_json_skipWhitespace(text, Porffor.IR.loadI32(posPtr, 0), len);
      if (pos >= len || text.charCodeAt(pos) != 58) throw new SyntaxError('Expected :');
      pos++;

      Porffor.IR.storeI32(posPtr, 0, pos);
      if (rec === undefined) {
        __Porffor_object_define(obj, key, __Porffor_json_parseValue(text, posPtr, len, undefined), 0b1110);
      } else {
        const child: any[] = __Porffor_json_parseRecord(text, posPtr, len);
        __Porffor_object_define(rec[1], key, child, 0b1110);
        __Porffor_object_define(obj, key, child[0], 0b1110);
      }

      pos = __Porffor_json_skipWhitespace(text, Porffor.IR.loadI32(posPtr, 0), len);
      if (pos >= len) throw new SyntaxError('Unterminated object');

      const next: i32 = text.charCodeAt(pos);
      if (next == 125) { // }
        pos++;
        Porffor.IR.storeI32(posPtr, 0, pos);
        break;
      }
      if (next == 44) { // ,
        pos++;
        continue;
      }
      throw new SyntaxError('Expected , or }');
    }
    return obj;
  }

  // number
  if ((c >= 48 && c <= 57) || c == 45) { // 0-9 or -
    const start: i32 = pos;
    if (c == 45) pos++; // skip -

    // int part is 0 or starts with 1-9
    const intStart: i32 = pos;
    pos = __Porffor_json_skipDigits(text, pos, len);
    if (pos == intStart || (text.charCodeAt(intStart) == 48 && pos > intStart + 1)) throw new SyntaxError('Invalid number');

    if (pos < len && text.charCodeAt(pos) == 46) { // .
      const fracStart: i32 = ++pos;
      pos = __Porffor_json_skipDigits(text, pos, len);
      if (pos == fracStart) throw new SyntaxError('Invalid number');
    }

    if (pos < len && (text.charCodeAt(pos) | 32) == 101) { // e E
      pos++;
      if (pos < len && (text.charCodeAt(pos) == 43 || text.charCodeAt(pos) == 45)) pos++; // + -
      const expStart: i32 = pos;
      pos = __Porffor_json_skipDigits(text, pos, len);
      if (pos == expStart) throw new SyntaxError('Invalid number');
    }

    Porffor.IR.storeI32(posPtr, 0, pos);
    return ecma262.StringToNumber(Porffor.callThis(__ByteString_prototype_slice, text, start, pos));
  }

  throw new SyntaxError('Unexpected token');
};

export const __Porffor_json_internalize = (holder: any, name: any, reviver: any, rec: any): any => {
  const val: any = holder[name];
  const context: object = {};

  // records only describe values the reviver has not replaced
  let recs: any = undefined;
  if (rec != null) if (__Object_is(rec[0], val)) recs = rec[1];
  if (Porffor.object.isObject(val)) {
    const isArray: boolean = Array.isArray(val);
    const keys: any = isArray ? undefined : __Object_keys(val);
    const len: number = isArray ? __Porffor_array_lengthOf(val) : keys.length;
    for (let i: number = 0; i < len; i++) {
      const k: any = isArray ? ecma262.ToString(i) : keys[i];
      const v: any = __Porffor_json_internalize(val, k, reviver, recs === undefined ? undefined : recs[k]);
      if (v === undefined) __Reflect_deleteProperty(val, k);
        else __Reflect_defineProperty(val, k, { value: v, writable: true, enumerable: true, configurable: true });
    }
  } else if (recs !== undefined) __Porffor_object_fastAdd(context, 'source', recs, 0b1110);

  return reviver.call(holder, name, val, context);
};

// the 4 hex digits of a \u escape at pos
export const __Porffor_json_hex4 = (text: bytestring, pos: i32, len: i32): i32 => {
  if (pos + 4 >= len) throw new SyntaxError('Invalid unicode escape');
  let out: i32 = 0;
  for (let i: i32 = 0; i < 4; i++) {
    const hex: i32 = text.charCodeAt(pos + i);
    out <<= 4;
    if (hex >= 48 && hex <= 57) out |= hex - 48; // 0-9
      else if (hex >= 65 && hex <= 70) out |= hex - 55; // A-F
      else if (hex >= 97 && hex <= 102) out |= hex - 87; // a-f
      else throw new SyntaxError('Invalid unicode escape');
  }
  return out;
};

// strings with \u escapes past latin-1, from after the opening quote to the closing one at end
export const __Porffor_json_parseWideString = (text: bytestring, start: i32, posPtr: i32, len: i32, end: i32): string => {
  const out: string = Porffor.malloc(6 + (end - start) * 2);
  let n: i32 = 0, pos: i32 = start;
  while (pos < len) {
    let ch: i32 = text.charCodeAt(pos++);
    if (ch == 34) {
      out.length = n;
      Porffor.IR.storeI32(posPtr, 0, pos);
      return out;
    }
    if (ch < 0x20) throw new SyntaxError('Unescaped control character');
    if (ch == 92) {
      if (pos >= len) throw new SyntaxError('Unterminated string');
      const esc: i32 = text.charCodeAt(pos++);
      if (esc == 98) ch = 8;
        else if (esc == 102) ch = 12;
        else if (esc == 110) ch = 10;
        else if (esc == 114) ch = 13;
        else if (esc == 116) ch = 9;
        else if (esc == 117) {
          ch = __Porffor_json_hex4(text, pos, len);
          pos += 4;
        } else if (Porffor.fastOr(esc == 34, esc == 92, esc == 47)) ch = esc;
        else throw new SyntaxError('Invalid escape sequence');
    }
    Porffor.IR.storeU16((out as i32) + n * 2, 4, ch);
    n++;
  }
  throw new SyntaxError('Unterminated string');
};

// wide chars are only valid inside strings, so escaped they parse as a bytestring
export const __Porffor_json_escapeWide = (str: string): bytestring => {
  const len: i32 = str.length;
  let wide: i32 = 0;
  for (let i: i32 = 0; i < len; i++) if (str.charCodeAt(i) > 0xff) wide++;

  const out: bytestring = Porffor.malloc(6 + len + wide * 5);
  Porffor.IR.storeI32(out, 0, 0);
  let escaped: boolean = false;
  for (let i: i32 = 0; i < len; i++) {
    const c: i32 = str.charCodeAt(i);
    if (c > 0xff) {
      if (escaped) throw new SyntaxError('Invalid escape sequence');
      Porffor.bytestring.append2Char(out, 92, 117);
      Porffor.bytestring.append2Char(out, __Porffor_json_hexDigit(c >> 12, true), __Porffor_json_hexDigit((c >> 8) & 15, true));
      Porffor.bytestring.append2Char(out, __Porffor_json_hexDigit((c >> 4) & 15, true), __Porffor_json_hexDigit(c & 15, true));
    } else Porffor.bytestring.appendChar(out, c);
    escaped = c == 92 && !escaped;
  }
  return out;
};

export const __JSON_parse = (_: any, reviver: any) => {
  const raw: any = ecma262.ToString(_);
  const text: bytestring = Porffor.type(raw) == Porffor.TYPES.string ? __Porffor_json_escapeWide(raw) : raw;
  const posPtr: i32 = Porffor.malloc(4);
  Porffor.IR.storeI32(posPtr, 0, 0);

  const len: i32 = text.length;
  if (Porffor.comptime.flag`hasFunc.__Porffor_json_reviverUsed`) {
    if (Porffor.type(reviver) == Porffor.TYPES.function) {
      const rec: any = __Porffor_json_parseRecord(text, posPtr, len);
      if (__Porffor_json_skipWhitespace(text, Porffor.IR.loadI32(posPtr, 0), len) < len) throw new SyntaxError('Unexpected token after JSON');

      const root: object = {};
      __Porffor_object_fastAdd(root, '', rec[0], 0b1110);
      return __Porffor_json_internalize(root, '', reviver, rec);
    }
  }

  const value: any = __Porffor_json_parseValue(text, posPtr, len, undefined);
  if (__Porffor_json_skipWhitespace(text, Porffor.IR.loadI32(posPtr, 0), len) < len) throw new SyntaxError('Unexpected token after JSON');
  return value;
};

export const __Porffor_json_reviverUsed = (): void => {};
