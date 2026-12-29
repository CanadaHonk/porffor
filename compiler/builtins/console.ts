let groupLevel: i32 = 0;
export const __Porffor_consoleIndent = (): void => {
  if (Porffor.comptime.flag`hasFunc.__console_group`) {
    for (let i: i32 = 0; i < groupLevel; i++) Porffor.printStatic('  ');
  }
};

export const __Porffor_printString = (arg: bytestring|string): void => {
  if (Porffor.comptime.flag`hasFunc.__console_group`) {
    // later lines are indented too
    if (groupLevel > 0) {
      const level: i32 = groupLevel;
      let start: i32 = 0;
      let end: i32 = arg.indexOf('\n');
      while (end != -1) {
        groupLevel = 0;
        __Porffor_printString(arg.slice(start, end + 1));
        groupLevel = level;
        __Porffor_consoleIndent();
        start = end + 1;
        end = arg.indexOf('\n', start);
      }
      groupLevel = 0;
      __Porffor_printString(arg.slice(start));
      groupLevel = level;
      return;
    }
  }

  const ptr: i32 = Porffor.IR.ptr(arg);
  const len: i32 = arg.length;
  if (Porffor.type(arg) == Porffor.TYPES.bytestring) { // latin-1 -> utf-8
    Porffor.c`
    const u8* s = MEM + ${ptr} + 4;
    i32 i = 0;
    while (i < ${len} && s[i] < 0x80) i++;
    fwrite(s, 1, i, stdout);
    for (; i < ${len}; i++) {
      if (s[i] < 0x80) putchar(s[i]);
        else { putchar(0xc0 | s[i] >> 6); putchar(0x80 | (s[i] & 0x3f)); }
    }
    `;
  } else { // utf-16 -> utf-8
    Porffor.c`
    const u16* s = (const u16*)(MEM + ${ptr} + 4);
    for (i32 i = 0; i < ${len}; i++) {
      u32 c = s[i];
      if (c >= 0xd800 && c < 0xdc00 && i + 1 < ${len} && s[i + 1] >= 0xdc00 && s[i + 1] < 0xe000) c = 0x10000 + ((c - 0xd800) << 10) + (s[++i] - 0xdc00);
        else if (c >= 0xd800 && c < 0xe000) c = 0xfffd;
      if (c < 0x80) putchar(c);
        else if (c < 0x800) { putchar(0xc0 | c >> 6); putchar(0x80 | (c & 0x3f)); }
        else if (c < 0x10000) { putchar(0xe0 | c >> 12); putchar(0x80 | (c >> 6 & 0x3f)); putchar(0x80 | (c & 0x3f)); }
        else { putchar(0xf0 | c >> 18); putchar(0x80 | (c >> 12 & 0x3f)); putchar(0x80 | (c >> 6 & 0x3f)); putchar(0x80 | (c & 0x3f)); }
    }
    `;
  }
};

export const __Porffor_printHexDigit = (arg: number): void => {
  switch (arg) {
    case 0xf: Porffor.printStatic('f'); return;
    case 0xe: Porffor.printStatic('e'); return;
    case 0xd: Porffor.printStatic('d'); return;
    case 0xc: Porffor.printStatic('c'); return;
    case 0xb: Porffor.printStatic('b'); return;
    case 0xa: Porffor.printStatic('a'); return;

    default: Porffor.c`printf("%.15g", ${arg});`;
  }
};

// colors only when the stream printed to is a terminal
let consoleColors: i32 = -1;
let consoleErrColors: i32 = -1;
let consoleErr: boolean = false;
export const __Porffor_consoleColors = (): boolean => {
  let tty: i32 = 0;
  if (consoleErr) {
    if (consoleErrColors == -1) {
      Porffor.c`${tty} = isatty(2);`;
      consoleErrColors = tty;
    }
    return consoleErrColors == 1;
  }

  if (consoleColors == -1) {
    Porffor.c`${tty} = isatty(1);`;
    consoleColors = tty;
  }
  return consoleColors == 1;
};

// what made an object, undefined for null prototypes
export const __Porffor_className = (arg: any): any => {
  let proto: any = __Porffor_object_getPrototype(arg);
  if (proto === null) return undefined;
  while (Porffor.type(proto) == Porffor.TYPES.object && proto !== null) {
    const slot: i32 = __Porffor_object_find(proto, 'constructor', __Porffor_object_hash('constructor'));
    if (slot != 0 && (__Porffor_object_slotFlags(proto, slot - 1) & 0b0001) == 0) {
      const constructor: any = __Porffor_object_slotValue(proto, slot - 1);
      if (Porffor.type(constructor) == Porffor.TYPES.function) {
        const name: any = __Porffor_funcLut_name(constructor);
        if (name != '') return name;
      }
    }
    proto = __Porffor_object_getPrototype(proto);
  }
  return 'Object';
};

// values being printed, for cycles
let printStack: any = 0;
let printDepth: number = 2;

export const __Porffor_printEnter = (arg: any): boolean => {
  if (printStack === 0) printStack = Porffor.array.new(4);
  const stack: any[] = printStack;
  const len: i32 = stack.length;
  for (let i: i32 = 0; i < len; i++) {
    if (stack[i] === arg) {
      Porffor.printStatic('[Circular]');
      return false;
    }
  }
  if (len > printDepth) {
    Porffor.printStatic('[');
    __Porffor_printString(Porffor.type(arg) == Porffor.TYPES.object ? (__Porffor_className(arg) ?? 'Object: null prototype') : Porffor.typeName(Porffor.type(arg)));
    Porffor.printStatic(']');
    return false;
  }
  Porffor.array.fastPush(stack, arg);
  return true;
};

export const __Porffor_printLeave = (): void => {
  const stack: any[] = printStack;
  stack.length = stack.length - 1;
};

export const __Porffor_printNewline = (depth: number): void => {
  Porffor.printStatic('\n');
  __Porffor_consoleIndent();
  for (let i: i32 = 0; i < depth; i++) Porffor.printStatic('  ');
};

export const __Porffor_printProperty = (obj: any, key: any, colors: boolean, depth: number): void => {
  const target: any = __Porffor_object_underlying(obj);
  const slot: i32 = __Porffor_object_find(target, key, __Porffor_object_hash(key)) - 1;
  const flags: i32 = __Porffor_object_slotFlags(target, slot);
  const hidden: boolean = (flags & 0b0100) == 0;

  if (hidden) Porffor.printStatic('[');
  if (Porffor.type(key) == Porffor.TYPES.symbol) __Porffor_printString(Porffor.callThis(__Symbol_prototype_toString, key));
    else __Porffor_printString(key);
  if (hidden) Porffor.printStatic(']');
  Porffor.printStatic(': ');

  if (flags & 0b0001) {
    const get: any = __Porffor_object_slotGetter(target, slot);
    const set: any = __Porffor_object_slotSetter(target, slot);
    if (get === undefined) Porffor.printStatic('[Setter]');
      else if (set === undefined) Porffor.printStatic('[Getter]');
      else Porffor.printStatic('[Getter/Setter]');
    return;
  }
  __Porffor_print(__Porffor_object_slotValue(target, slot), colors, depth);
};

export const __Porffor_printProperties = (obj: any, keys: any[], colors: boolean, depth: number): void => {
  const len: i32 = keys.length;
  Porffor.printStatic('{');
  for (let i: i32 = 0; i < len; i++) {
    if (i != 0) Porffor.printStatic(',');
    __Porffor_printNewline(depth + 1);
    __Porffor_printProperty(obj, keys[i], colors, depth + 1);
  }

  __Porffor_printNewline(depth);
  Porffor.printStatic('}');
};

export const __Porffor_printError = (error: any, colors: boolean, depth: number): void => {
  const target: any = __Porffor_object_underlying(error);
  const header: any = Porffor.callThis(__Error_prototype_toString, error);
  const keys: any[] = Porffor.array.new(4);
  for (const key of __Porffor_object_ownKeys(target, 0b111)) {
    // the header has these already
    if (key === 'name' || key === 'message' || key === 'stack') continue;
    Porffor.array.fastPush(keys, key);
  }
  for (const key of [ 'cause', 'errors' ]) {
    const slot: i32 = __Porffor_object_find(target, key, __Porffor_object_hash(key));
    if (slot != 0) if ((__Porffor_object_slotFlags(target, slot - 1) & 0b0100) == 0) Porffor.array.fastPush(keys, key);
  }

  if (keys.length == 0) {
    __Porffor_printString(header);
    return;
  }
  if (!__Porffor_printEnter(error)) return;
  __Porffor_printString(header);
  Porffor.printStatic(' ');
  __Porffor_printProperties(error, keys, colors, depth);
  __Porffor_printLeave();
};

export const __Porffor_print = (arg: any, colors: boolean = __Porffor_consoleColors(), depth: number = 0): void => {
  const __Porffor_printArray = (arg: any[]|Uint8Array|Int8Array|Uint8ClampedArray|Uint16Array|Int16Array|Uint32Array|Int32Array|BigUint64Array|BigInt64Array|Float16Array|Float32Array|Float64Array, colors: boolean, depth: number, length: boolean = false) => {
    const arrLen: i32 = arg.length;
    if (length) {
      Porffor.printStatic('(');
      Porffor.c`printf("%d", ${arrLen});`;
      Porffor.printStatic(') ');
    }

    // properties besides the elements, like a regexp match's
    let keys: any[] = Porffor.array.new(0);
    if (Porffor.type(arg) == Porffor.TYPES.array) if (Porffor.IR.loadI32(arg, 12) != 0) keys = __Porffor_object_ownKeys(__Porffor_object_underlying(arg), 0b111);
    const keysLen: i32 = keys.length;

    if (arrLen + keysLen == 0) {
      Porffor.printStatic('[]');
    } else if (__Porffor_printEnter(arg)) {
      Porffor.printStatic('[ ');
      for (let i: i32 = 0; i < arrLen; i++) {
        if (i != 0) Porffor.printStatic(', ');
        __Porffor_print(arg[i], colors, depth);
      }
      for (let i: i32 = 0; i < keysLen; i++) {
        if (i + arrLen != 0) Porffor.printStatic(', ');
        __Porffor_printProperty(arg, keys[i], colors, depth);
      }
      Porffor.printStatic(' ]');
      __Porffor_printLeave();
    }
  };

  // todo: Symbol.toStringTag could reduce duplication here
  switch (Porffor.type(arg)) {
    case Porffor.TYPES.number:
      if (colors) Porffor.printStatic('\x1b[33m'); // yellow
      Porffor.c`
      if (${arg}.val == 0 && signbit(${arg}.val)) fputs("-0", stdout);
        else {
          const jsval s = porf_num_to_str(${arg}.val);
          fwrite(MEM + (u32)s.val + 4, 1, *(u32*)(MEM + (u32)s.val), stdout);
        }
      `;
      if (colors) Porffor.printStatic('\x1b[0m');
      return;

    case Porffor.TYPES.bigint:
      if (colors) Porffor.printStatic('\x1b[33m'); // yellow
      __Porffor_printString(__Porffor_bigint_toString(arg, 10));
      Porffor.printStatic('n');
      if (colors) Porffor.printStatic('\x1b[0m');
      return;

    case Porffor.TYPES.boolean:
      if (colors) Porffor.printStatic('\x1b[33m'); // yellow
      if (Porffor.IR.ptr(arg) != 0) {
        Porffor.printStatic('true');
      } else {
        Porffor.printStatic('false');
      }
      if (colors) Porffor.printStatic('\x1b[0m');
      return;

    case Porffor.TYPES.bytestring:
    case Porffor.TYPES.string:
      if (colors) Porffor.printStatic('\x1b[32m'); // green
      Porffor.printStatic("'");

      __Porffor_printString(arg);

      Porffor.printStatic("'");
      if (colors) Porffor.printStatic('\x1b[0m');
      return;

    case Porffor.TYPES.undefined:
      if (colors) Porffor.printStatic('\x1b[2m'); // dim
      Porffor.printStatic('undefined');
      if (colors) Porffor.printStatic('\x1b[0m');
      return;

    case Porffor.TYPES.object:
      if (arg) {
        // enumerable strings and symbols
        const keys: any[] = __Porffor_object_ownKeys(arg, 0b111);
        if (keys.length != 0) if (!__Porffor_printEnter(arg)) return;

        const name: any = __Porffor_className(arg);
        if (name === undefined) Porffor.printStatic('[Object: null prototype] ');
          else if (name != 'Object') {
            __Porffor_printString(name);
            Porffor.printStatic(' ');
          }
        if (keys.length == 0) {
          Porffor.printStatic('{}');
          return;
        }

        __Porffor_printProperties(arg, keys, colors, depth);
        __Porffor_printLeave();
      } else {
        if (colors) Porffor.printStatic('\x1b[1m'); // bold
        Porffor.printStatic('null');
      }

      if (colors) Porffor.printStatic('\x1b[0m');
      return;

    case Porffor.TYPES.function:
      const fnKeys: any[] = __Porffor_object_ownKeys(arg, 0b111);
      if (fnKeys.length != 0) if (!__Porffor_printEnter(arg)) return;

      const fnName: bytestring = __Porffor_funcLut_name(arg);
      if (fnName == '') Porffor.printStatic('[Function (anonymous)]');
        else {
          Porffor.printStatic('[Function: ');
          __Porffor_printString(fnName);
          Porffor.printStatic(']');
        }

      if (fnKeys.length != 0) {
        Porffor.printStatic(' ');
        __Porffor_printProperties(arg, fnKeys, colors, depth);
        __Porffor_printLeave();
      }
      return;

    case Porffor.TYPES.regexp:
      if (colors) Porffor.printStatic('\x1b[31m'); // red
      __Porffor_printString(Porffor.callThis(__RegExp_prototype_toString, arg));
      if (colors) Porffor.printStatic('\x1b[0m');
      return;

    case Porffor.TYPES.promise: {
      const state: i32 = __Porffor_promise_state(arg);

      if (colors) Porffor.printStatic('\x1b[36m'); // cyan
      Porffor.printStatic('Promise');
      if (colors) Porffor.printStatic('\x1b[0m');
      Porffor.printStatic(' (state: ');

      if (colors) {
        if (state == 0) Porffor.printStatic('\x1b[93m'); // yellow
          else if (state == 1) Porffor.printStatic('\x1b[32m'); // green
          else Porffor.printStatic('\x1b[31m'); // red
      }
      if (state == 0) Porffor.printStatic('<pending>');
        else if (state == 1) Porffor.printStatic('<fulfilled>');
        else Porffor.printStatic('<rejected>');
      if (colors) Porffor.printStatic('\x1b[0m');

      Porffor.printStatic(', result: ');
      if (__Porffor_printEnter(arg)) {
        __Porffor_print(__Porffor_promise_result(arg), colors, depth + 1);
        __Porffor_printLeave();
      }
      Porffor.printStatic(')');
      return;
    }

    case Porffor.TYPES.date:
      if (colors) Porffor.printStatic('\x1b[35m'); // purple
      if (Number.isNaN(Porffor.callThis(__Date_prototype_getTime, arg))) Porffor.printStatic('Invalid Date');
        else __Porffor_printString(Porffor.callThis(__Date_prototype_toISOString, arg));
      if (colors) Porffor.printStatic('\x1b[0m');
      return;

    case Porffor.TYPES.symbol:
      if (colors) Porffor.printStatic('\x1b[32m'); // green
      __Porffor_printString(Porffor.callThis(__Symbol_prototype_toString, arg));
      if (colors) Porffor.printStatic('\x1b[0m');
      return;

    case Porffor.TYPES.array:
      __Porffor_printArray(arg, colors, depth);
      return;

    case Porffor.TYPES.uint8array:
    case Porffor.TYPES.int8array:
    case Porffor.TYPES.uint8clampedarray:
    case Porffor.TYPES.uint16array:
    case Porffor.TYPES.int16array:
    case Porffor.TYPES.uint32array:
    case Porffor.TYPES.int32array:
    case Porffor.TYPES.biguint64array:
    case Porffor.TYPES.bigint64array:
    case Porffor.TYPES.float16array:
    case Porffor.TYPES.float32array:
    case Porffor.TYPES.float64array:
      __Porffor_printString(Porffor.typeName(Porffor.type(arg)));
      __Porffor_printArray(arg, colors, depth, true);
      return;

    case Porffor.TYPES.sharedarraybuffer:
    case Porffor.TYPES.arraybuffer:
      if (Porffor.type(arg) == Porffor.TYPES.sharedarraybuffer) Porffor.printStatic('SharedArrayBuffer');
        else Porffor.printStatic('ArrayBuffer');
      Porffor.printStatic(' {');
      __Porffor_printNewline(depth + 1);

      if (colors) Porffor.printStatic('\x1b[34m'); // blue
      Porffor.printStatic('[Uint8Contents]');
      if (colors) Porffor.printStatic('\x1b[0m');
      Porffor.printStatic(': <');

      const bufferPtr: i32 = Porffor.IR.ptr(arg);
      const bufferLen: i32 = Porffor.IR.loadI32(bufferPtr, 0) - 1;
      for (let i: i32 = 0; i <= bufferLen; i++) {
        const ele: i32 = Porffor.IR.loadU8(bufferPtr + 8 + i, 0);
        __Porffor_printHexDigit((ele & 0xF0) / 16);
        __Porffor_printHexDigit(ele & 0xF);
        if (i != bufferLen) Porffor.printStatic(' ');
      }

      Porffor.printStatic('>,');
      __Porffor_printNewline(depth + 1);
      Porffor.printStatic('byteLength: ');
      if (colors) Porffor.printStatic('\x1b[33m'); // yellow
      const byteLength: number = arg.byteLength;
      Porffor.c`printf("%.15g", ${byteLength});`;
      if (colors) Porffor.printStatic('\x1b[0m');
      __Porffor_printNewline(depth);
      Porffor.printStatic('}');
      return;

    case Porffor.TYPES.dataview:
      Porffor.printStatic('DataView {');
      __Porffor_printNewline(depth + 1);
      Porffor.printStatic('byteLength: ');
      __Porffor_print(Porffor.callThis(__DataView_prototype_byteLength$get, arg), colors);
      Porffor.printStatic(',');
      __Porffor_printNewline(depth + 1);
      Porffor.printStatic('byteOffset: ');
      __Porffor_print(Porffor.callThis(__DataView_prototype_byteOffset$get, arg), colors);
      Porffor.printStatic(',');
      __Porffor_printNewline(depth + 1);
      Porffor.printStatic('buffer: ');
      __Porffor_print(Porffor.callThis(__DataView_prototype_buffer$get, arg), colors, depth + 1);
      __Porffor_printNewline(depth);
      Porffor.printStatic('}');
      return;

    case Porffor.TYPES.weakmap:
    case Porffor.TYPES.map:
    case Porffor.TYPES.weakset:
    case Porffor.TYPES.set:
      if (!__Porffor_printEnter(arg)) return;
      if (Porffor.fastOr(Porffor.type(arg) == Porffor.TYPES.weakmap, Porffor.type(arg) == Porffor.TYPES.weakset)) Porffor.printStatic('Weak');
      if (Porffor.fastOr(Porffor.type(arg) == Porffor.TYPES.map, Porffor.type(arg) == Porffor.TYPES.weakmap)) Porffor.printStatic('Map');
        else Porffor.printStatic('Set');
      Porffor.printStatic('(');

      const keys: any[] = Porffor.IR.loadI32(arg, 0);
      const keysEntries: i32 = Porffor.IR.loadI32(keys, 4);
      const vals: any[] = Porffor.IR.loadI32(arg, 4);
      const size: i32 = keys.length - Porffor.IR.loadI32(arg, 16);
      Porffor.c`printf("%d", ${size});`;
      Porffor.printStatic(') { ');

      let first: boolean = true;
      for (let i: i32 = 0; i < keys.length; i++) {
        if (Porffor.IR.loadU64(keysEntries + i * 8, 0) == -1) continue;
        if (!first) Porffor.printStatic(', ');
        first = false;

        __Porffor_print(keys[i], colors, depth);
        if (Porffor.fastOr(Porffor.type(arg) == Porffor.TYPES.map, Porffor.type(arg) == Porffor.TYPES.weakmap)) {
          Porffor.printStatic(' => ');
          __Porffor_print(vals[i], colors, depth);
        }
      }

      Porffor.printStatic(' }');
      __Porffor_printLeave();
      return;

    case Porffor.TYPES.weakref:
      Porffor.printStatic('WeakRef {}');
      return;

    case Porffor.TYPES.error:
    case Porffor.TYPES.aggregateerror:
    case Porffor.TYPES.typeerror:
    case Porffor.TYPES.referenceerror:
    case Porffor.TYPES.syntaxerror:
    case Porffor.TYPES.rangeerror:
    case Porffor.TYPES.evalerror:
    case Porffor.TYPES.urierror:
    case Porffor.TYPES.suppressederror:
      __Porffor_printError(arg, colors, depth);
      return;

    // new String(x) and proxies don't mark their types used
    default: {
      if (Porffor.comptime.flag`hasFunc.Proxy`) {
        if (Porffor.type(arg) == Porffor.TYPES.proxy) {
          Porffor.printStatic('Proxy(');
          __Porffor_print(__Porffor_proxy_target(arg), colors, depth);
          Porffor.printStatic(')');
          return;
        }
      }

      if (Porffor.fastOr(Porffor.type(arg) == Porffor.TYPES.stringobject, Porffor.type(arg) == Porffor.TYPES.numberobject, Porffor.type(arg) == Porffor.TYPES.booleanobject)) {
        let value: any;
        if (Porffor.type(arg) == Porffor.TYPES.stringobject) {
          Porffor.printStatic('[String: ');
          value = Porffor.callThis(__String_prototype_valueOf, arg);
        } else if (Porffor.type(arg) == Porffor.TYPES.numberobject) {
          Porffor.printStatic('[Number: ');
          value = Porffor.callThis(__Number_prototype_valueOf, arg);
        } else {
          Porffor.printStatic('[Boolean: ');
          value = Porffor.callThis(__Boolean_prototype_valueOf, arg);
        }
        __Porffor_print(value, colors);
        Porffor.printStatic(']');
        return;
      }

      const tag: any = arg[Symbol.toStringTag];
      if (Porffor.fastOr(Porffor.type(tag) == Porffor.TYPES.bytestring, Porffor.type(tag) == Porffor.TYPES.string)) {
        Porffor.printStatic('Object [');
        __Porffor_printString(tag);
        Porffor.printStatic('] {}');
      }
      return;
    }
  }
};

export const __console_clear = (): void => {
  if (!__Porffor_consoleColors()) return;
  Porffor.printStatic('\x1b[1;1H\x1b[J');
};

export const __Porffor_consolePrint = (arg: any): void => {
  if (Porffor.fastOr(Porffor.type(arg) == Porffor.TYPES.bytestring, Porffor.type(arg) == Porffor.TYPES.string)) {
    __Porffor_printString(arg);
    return;
  }
  __Porffor_print(arg);
};

// a leading string formats like node's util.format: %s %d %i %f %j %o %O %c %%
export const __Porffor_consolePrintArgs = (args: any[]): void => {
  // a throwing getter can leave values entered
  if (printStack !== 0) (printStack as any[]).length = 0;
  __Porffor_consoleIndent();
  const argLen: i32 = args.length;
  let i: i32 = 0;
  const first: any = args[0];
  if (Porffor.fastAnd(argLen > 1, Porffor.fastOr(Porffor.type(first) == Porffor.TYPES.bytestring, Porffor.type(first) == Porffor.TYPES.string))) {
    i = 1;
    const len: i32 = first.length;
    let last: i32 = 0;
    for (let j: i32 = 0; j < len - 1; j++) {
      if (first.charCodeAt(j) != 37) continue;
      const c: i32 = first.charCodeAt(j + 1);
      if (c == 37) {
        __Porffor_printString(first.slice(last, j + 1));
        last = j + 2;
        j++;
        continue;
      }
      if (i >= argLen) continue;
      if (Porffor.fastAnd(c != 115, c != 100, c != 105, c != 102, c != 106, c != 111, c != 79, c != 99)) continue;

      __Porffor_printString(first.slice(last, j));
      last = j + 2;
      j++;
      const arg: any = args[i++];
      if (c == 115) {
        if (Porffor.fastOr(Porffor.type(arg) == Porffor.TYPES.bytestring, Porffor.type(arg) == Porffor.TYPES.string)) __Porffor_printString(arg);
          else __Porffor_print(arg, false);
      } else if (Porffor.fastOr(c == 100, c == 105, c == 102)) {
        if (Porffor.type(arg) == Porffor.TYPES.bigint) __Porffor_print(arg, false);
          else if (Porffor.type(arg) == Porffor.TYPES.symbol) Porffor.printStatic('NaN');
          else if (c == 100) __Porffor_print(Number(arg), false);
          else if (c == 105) __Porffor_print(parseInt(arg), false);
          else __Porffor_print(parseFloat(arg), false);
      } else if (c == 106) {
        let json: any = '[Circular]';
        try {
          json = JSON.stringify(arg);
        } catch (e) {
          if (!(e instanceof TypeError) || e.message != 'Converting circular structure to JSON') throw e;
        }
        __Porffor_consolePrint(json);
      } else if (c != 99) {
        __Porffor_print(arg);
      }
    }
    __Porffor_printString(first.slice(last));
    if (i < argLen) Porffor.printStatic(' ');
  }

  for (; i < argLen; i++) {
    __Porffor_consolePrint(args[i]);
    if (i != argLen - 1) Porffor.printStatic(' ');
  }
  Porffor.printStatic('\n');
};

export const __console_group = (...args: any[]): void => {
  if (args.length > 0) __Porffor_consolePrintArgs(args);
  groupLevel++;
};

export const __console_groupCollapsed = (...args: any[]): void => __console_group(...args);

export const __console_groupEnd = (): void => {
  if (groupLevel > 0) groupLevel--;
};

export const __console_log = (...args: any[]): void => __Porffor_consolePrintArgs(args);
export const __console_debug = (...args: any[]): void => __Porffor_consolePrintArgs(args);
export const __console_info = (...args: any[]): void => __Porffor_consolePrintArgs(args);
export const __Porffor_consolePrintErr = (args: any[]): void => {
  // stdout is const on some libcs, so fd 1 points at stderr meanwhile
  let out: i32 = 0;
  Porffor.c`fflush(stdout); ${out} = dup(1); dup2(2, 1);`;
  consoleErr = true;
  try {
    __Porffor_consolePrintArgs(args);
  } finally {
    consoleErr = false;
    Porffor.c`fflush(stdout); dup2(${out}, 1); close(${out});`;
  }
};

export const __console_warn = (...args: any[]): void => __Porffor_consolePrintErr(args);
export const __console_error = (...args: any[]): void => __Porffor_consolePrintErr(args);

// no stack, only the message
export const __console_trace = (...args: any[]): void => {
  if (Porffor.fastOr(Porffor.type(args[0]) == Porffor.TYPES.bytestring, Porffor.type(args[0]) == Porffor.TYPES.string)) args[0] = 'Trace: ' + args[0];
    else args.unshift('Trace:');
  __Porffor_consolePrintErr(args);
};

export const __console_assert = (assertion: any, ...args: any[]): void => {
  if (assertion) return;
  if (Porffor.fastOr(Porffor.type(args[0]) == Porffor.TYPES.bytestring, Porffor.type(args[0]) == Porffor.TYPES.string)) args[0] = 'Assertion failed: ' + args[0];
    else args.unshift('Assertion failed');
  __Porffor_consolePrintErr(args);
};

export const __Porffor_dirObject = (obj: any, colors: boolean, showHidden: boolean): void => {
  if (Porffor.type(obj) != Porffor.TYPES.object || obj == null) {
    __Porffor_print(obj, colors);
    return;
  }

  const keys: any[] = showHidden ? __Object_getOwnPropertyNames(obj) : __Object_keys(obj);
  const keysLen: i32 = keys.length;
  if (keysLen == 0) {
    Porffor.printStatic('{}');
    return;
  }

  if (!__Porffor_printEnter(obj)) return;
  Porffor.printStatic('{ ');
  for (let i: i32 = 0; i < keysLen; i++) {
    const key: any = keys[i];
    // non-enumerable keys only show with showHidden, as [key]
    const hidden: boolean = showHidden && (__Porffor_object_slotFlags(obj, __Porffor_object_find(obj, key, __Porffor_object_hash(key)) - 1) & 0b0100) == 0;
    if (hidden) Porffor.printStatic('[');
    __Porffor_consolePrint(key);
    if (hidden) Porffor.printStatic(']');
    Porffor.printStatic(': ');

    __Porffor_dirObject(__Porffor_object_get(obj, key), colors, showHidden);

    if (i < keysLen - 1) Porffor.printStatic(', ');
  }

  Porffor.printStatic(' }');
  __Porffor_printLeave();
};

export const __console_dir = (obj: any, options: any): void => {
  let colors: boolean = __Porffor_consoleColors();
  let showHidden: boolean = false;

  if (options) {
    if (options.colors !== undefined) colors = options.colors;
    // depth: null recurses all the way, like node
    if (options.depth === null) printDepth = Infinity;
      else if (options.depth !== undefined) printDepth = options.depth;
    if (options.showHidden !== undefined) showHidden = options.showHidden;
  }

  __Porffor_consoleIndent();
  if (printStack !== 0) (printStack as any[]).length = 0;
  __Porffor_dirObject(obj, colors, showHidden);
  printDepth = 2;
  Porffor.printStatic('\n');
};

export const __console_dirxml = (obj: any): void => __console_dir(obj);

// one line, objects inside others are only named
export const __Porffor_tableCell = (value: any, nested: boolean): any => {
  if (Porffor.fastOr(Porffor.type(value) == Porffor.TYPES.bytestring, Porffor.type(value) == Porffor.TYPES.string)) return "'" + value + "'";
  if (Porffor.type(value) == Porffor.TYPES.bigint) return __Porffor_bigint_toString(value, 10) + 'n';
  if (Porffor.type(value) == Porffor.TYPES.symbol) return Porffor.callThis(__Symbol_prototype_toString, value);
  if (Porffor.type(value) == Porffor.TYPES.function) return '[Function: ' + (__Porffor_funcLut_name(value) || '(anonymous)') + ']';
  if (Porffor.type(value) == Porffor.TYPES.number) if (Object.is(value, -0)) return '-0';

  if (Porffor.type(value) == Porffor.TYPES.array) {
    const len: i32 = value.length;
    if (len == 0) return '[]';
    if (nested) return '[Array]';
    let out: any = '[ ';
    for (let i: i32 = 0; i < len && i < 3; i++) {
      if (i != 0) out += ', ';
      out += __Porffor_tableCell(value[i], true);
    }
    if (len > 3) out += ', ... ' + (len - 3) + (len == 4 ? ' more item' : ' more items');
    return out + ' ]';
  }

  if (Porffor.type(value) == Porffor.TYPES.object && value !== null) {
    const name: any = __Porffor_className(value) ?? 'Object: null prototype';
    const prefix: any = name == 'Object' ? '' : name + ' ';
    const keys: any[] = __Object_keys(value);
    if (keys.length == 0) return prefix + '{}';
    if (nested || keys.length > 2) return '[' + name + ']';
    let out: any = prefix + '{ ';
    for (let i: i32 = 0; i < keys.length; i++) {
      if (i != 0) out += ', ';
      out += keys[i] + ': ' + __Porffor_tableCell(value[keys[i]], true);
    }
    return out + ' }';
  }

  return ecma262.ToString(value);
};

export const __Porffor_printTable = (head: any[], columns: any[], rows: i32): void => {
  let top: any = '\u250c', middle: any = '\u251c', bottom: any = '\u2514';
  const widths: any[] = Porffor.array.new(head.length);
  for (let i: i32 = 0; i < head.length; i++) {
    const column: any[] = columns[i];
    let width: number = head[i].length;
    for (let j: i32 = 0; j < rows; j++) {
      const cell: any = column[j] ??= '';
      if (cell.length > width) width = cell.length;
    }
    widths.push(width);

    const line: any = '\u2500'.repeat(width + 2);
    const last: boolean = i == head.length - 1;
    top += line + (last ? '\u2510' : '\u252c');
    middle += line + (last ? '\u2524' : '\u253c');
    bottom += line + (last ? '\u2518' : '\u2534');
  }

  let out: any = top + '\n';
  for (let j: i32 = -1; j < rows; j++) {
    out += '\u2502';
    for (let i: i32 = 0; i < head.length; i++) {
      const column: any[] = columns[i];
      const cell: any = j == -1 ? head[i] : column[j];
      out += ' ' + cell + ' '.repeat(widths[i] - cell.length) + ' \u2502';
    }
    out += '\n';
    if (j == -1) out += middle + '\n';
  }
  __Porffor_consolePrintArgs([ out + bottom ]);
};

export const __console_table = (data: any, properties: any): void => {
  if (!Porffor.object.isObject(data)) {
    __Porffor_consolePrintArgs([ data ]);
    return;
  }

  // literals here would be shared between calls
  const index: any[] = Porffor.array.new(4);
  const values: any[] = Porffor.array.new(4);
  const head: any[] = Porffor.array.new(4);
  const columns: any[] = Porffor.array.new(4);
  columns.push(index);

  const map: boolean = Porffor.type(data) == Porffor.TYPES.map;
  if (map || Porffor.type(data) == Porffor.TYPES.set) {
    const names: any[] = Porffor.array.new(4);
    const keys: any[] = Porffor.IR.loadI32(data, 0);
    const keysEntries: i32 = Porffor.IR.loadI32(keys, 4);
    const vals: any[] = Porffor.IR.loadI32(data, 4);
    for (let i: i32 = 0; i < keys.length; i++) {
      // deleted
      if (Porffor.IR.loadU64(keysEntries + i * 8, 0) == -1) continue;
      index.push(ecma262.ToString(index.length));
      names.push(__Porffor_tableCell(keys[i], false));
      if (map) values.push(__Porffor_tableCell(vals[i], false));
    }

    head.push('(iteration index)');
    if (map) {
      head.push('Key');
      columns.push(names);
    }
    head.push('Values');
    columns.push(map ? values : names);
    __Porffor_printTable(head, columns, index.length);
    return;
  }

  head.push('(index)');
  let primitives: boolean = false;
  for (const row of __Object_keys(data)) {
    const item: any = data[row];
    const i: i32 = index.length;
    index.push(row);

    const primitive: boolean = !Porffor.object.isObject(item);
    if (primitive && properties === undefined) {
      primitives = true;
      values[i] = __Porffor_tableCell(item, false);
      continue;
    }

    for (const key of (properties ?? __Object_keys(item))) {
      let at: i32 = head.indexOf(key, 1);
      if (at == -1) {
        at = head.length;
        head.push(key);
        columns.push(Porffor.array.new(4));
      }
      const column: any[] = columns[at];
      column[i] = primitive || !__Object_hasOwn(item, key) ? '' : __Porffor_tableCell(item[key], false);
    }
  }
  if (primitives) {
    head.push('Values');
    columns.push(values);
  }
  __Porffor_printTable(head, columns, index.length);
};

const countMap = new Map();
export const __console_count = (label: any): void => {
  label = label === undefined ? 'default' : ecma262.ToString(label);
  const val = (countMap.get(label) ?? 0) + 1;
  countMap.set(label, val);

  __Porffor_consolePrintArgs([ label + ': ' + val ]);
};

export const __console_countReset = (label: any): void => {
  label = label === undefined ? 'default' : ecma262.ToString(label);
  if (!countMap.delete(label)) __Porffor_consolePrintErr([ "Warning: Count for '" + label + "' does not exist" ]);
};

const timeMap = new Map();
export const __console_time = (label: any): void => {
  label = label === undefined ? 'default' : ecma262.ToString(label);
  if (timeMap.has(label)) {
    __Porffor_consolePrintErr([ "Warning: Label '" + label + "' already exists for console.time()" ]);
    return;
  }

  timeMap.set(label, performance.now());
};

export const __Porffor_consoleTime = (method: bytestring, label: any, args: any[]): void => {
  const start: any = timeMap.get(label);
  if (start === undefined) {
    __Porffor_consolePrintErr([ "Warning: No such label '" + label + "' for console." + method + '()' ]);
    return;
  }

  // like node: 1.234ms, 1.234s, 1:02.345 (m:ss.mmm), 1:02:03 (h:mm:ss)
  const ms: number = performance.now() - start;
  let elapsed: any;
  if (ms < 1000) {
    elapsed = ecma262.ToString(Number(Porffor.callThis(__Number_prototype_toFixed, ms, 3))) + 'ms';
  } else if (ms < 60000) {
    elapsed = Porffor.callThis(__Number_prototype_toFixed, ms / 1000, 3) + 's';
  } else {
    const hours: number = Math.floor(ms / 3600000);
    const minutes: number = Math.floor(ms / 60000) % 60;
    let seconds: any = Porffor.callThis(__Number_prototype_toFixed, ms / 1000 % 60, hours > 0 ? 0 : 3);
    if (ms / 1000 % 60 < 10) seconds = '0' + seconds;
    if (hours > 0) elapsed = hours + (minutes < 10 ? ':0' : ':') + minutes + ':' + seconds + ' (h:mm:ss)';
      else elapsed = minutes + ':' + seconds + ' (m:ss.mmm)';
  }

  args.unshift(label + ': ' + elapsed);
  __Porffor_consolePrintArgs(args);
};

export const __console_timeLog = (label: any, ...args: any[]): void => {
  label = label === undefined ? 'default' : ecma262.ToString(label);
  __Porffor_consoleTime('timeLog', label, args);
};

export const __console_timeEnd = (label: any): void => {
  label = label === undefined ? 'default' : ecma262.ToString(label);
  __Porffor_consoleTime('timeEnd', label, Porffor.array.new(1));
  timeMap.delete(label);
};
