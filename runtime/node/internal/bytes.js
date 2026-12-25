import '../c-helpers.js';

Porffor.c`#include <poll.h>`;

const copyFree = (view, p, n) => {
  Porffor.c`memcpy(porf_node_u8(${view}), (char*)(u64)porf_jv_val(${p}), (size_t)porf_jv_val(${n})); free((void*)(u64)porf_jv_val(${p}));`;
};

// malloc'd bytes (from c) -> new Uint8Array, freeing them
export const adoptBytes = (p, n) => {
  const out = new Uint8Array(n);
  copyFree(out, p, n);
  return out;
};

// malloc'd utf-8 (from c) -> js string, freeing it
export const adoptString = (p, n) => {
  let out;
  Porffor.c`${out} = porf_node_str((char*)(u64)porf_jv_val(${p}), (size_t)porf_jv_val(${n})); free((void*)(u64)porf_jv_val(${p}));`;
  return out;
};

export const encodeUtf8 = s => {
  let n = 0;
  Porffor.c`${n} = porf_node_utf8_len(${s});`;
  const out = new Uint8Array(n);
  Porffor.c`porf_node_utf8_into(${s}, (u8*)porf_node_u8(${out}), (size_t)${n}, NULL);`;
  return out;
};

// whole characters that fit, returns the bytes written
export const writeUtf8 = (view, s, at, length) => {
  let n = 0;
  Porffor.c`${n} = porf_node_utf8_into(${s}, (u8*)porf_node_u8(${view}) + (size_t)porf_jv_val(${at}), (size_t)porf_jv_val(${length}), NULL);`;
  return n;
};

export const concatBytes = chunks => {
  let length = 0;
  for (const chunk of chunks) length += chunk.byteLength;
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
};

export const encodeLatin1 = s => {
  let p = 0, n = 0;
  Porffor.c`{
  size_t len;
  ${p} = (f64)(u64)porf_node_latin1(${s}, &len);
  ${n} = len;
}`;
  return adoptBytes(p, n);
};

export const encodeUtf16le = s => {
  const out = new Uint8Array(s.length * 2);
  Porffor.c`{
  const u32 ptr = porf_jv_ptr(${s}), n = *(u32*)(MEM + ptr);
  const u8 *b = (const u8*)(MEM + ptr + 4);
  u16 *units = (u16*)porf_node_u8(${out});
  if (porf_jv_type(${s}) == PORF_NODE_BYTESTRING) for (u32 i = 0; i < n; i++) units[i] = b[i];
    else memcpy(units, b, (size_t)n * 2);
}`;
  return out;
};

export const base64ByteLength = s => {
  let chars = s.length;
  if (s.charCodeAt(chars - 1) === 0x3D) chars--;
  if (chars > 1 && s.charCodeAt(chars - 1) === 0x3D) chars--;
  return (chars * 3) >>> 2;
};

// lenient like node: either alphabet, junk skipped, stops at =
export const decodeBase64 = s => {
  const out = new Uint8Array(base64ByteLength(s));
  let n = 0;
  Porffor.c`{
  // each character's value + 1
  static const u8 values[256] = {
    ['+'] = 63, ['-'] = 63, ['/'] = 64, ['_'] = 64,
    ['0'] = 53, 54, 55, 56, 57, 58, 59, 60, 61, 62,
    ['A'] = 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
    ['a'] = 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52
  };
  const u32 ptr = porf_jv_ptr(${s}), len = *(u32*)(MEM + ptr);
  const u8 *b = (const u8*)(MEM + ptr + 4);
  const u16 *w = porf_jv_type(${s}) == PORF_NODE_BYTESTRING ? NULL : (const u16*)b;
  u8 *start = (u8*)porf_node_u8(${out}), *p = start;
  u32 bits = 0, count = 0;
  for (u32 i = 0; i < len; i++) {
    const u8 c = w ? (u8)w[i] : b[i];
    if (c == '=') break;
    if (values[c] == 0) continue;
    bits = bits << 6 | (values[c] - 1);
    if (++count == 4) {
      *p++ = bits >> 16;
      *p++ = bits >> 8;
      *p++ = bits;
      count = 0;
    }
  }
  if (count == 2) *p++ = bits >> 4;
  if (count == 3) {
    *p++ = bits >> 10;
    *p++ = bits >> 2;
  }
  ${n} = p - start;
}`;
  return n === out.length ? out : out.slice(0, n);
};

export const utf8Length = s => {
  let n = 0;
  Porffor.c`${n} = porf_node_utf8_len(${s});`;
  return n;
};

export const decodeUtf8 = (view, start, end) => {
  let out;
  Porffor.c`${out} = porf_node_str(porf_node_u8(${view}) + (size_t)porf_jv_val(${start}), (size_t)(porf_jv_val(${end}) - porf_jv_val(${start})));`;
  return out;
};

// the utf-16 length utf-8 bytes decode to
export const utf8DecodedLength = (view, start, end) => {
  let out = 0;
  Porffor.c`{
  const u8 *s = (const u8*)porf_node_u8(${view}) + (size_t)porf_jv_val(${start});
  const size_t n = (size_t)(porf_jv_val(${end}) - porf_jv_val(${start}));
  f64 units = 0;
  for (size_t i = 0; i < n;) units += porf_node_utf8_next(s, n, &i) > 0xffff ? 2 : 1;
  ${out} = units;
}`;
  return out;
};

export const decodeLatin1 = (view, start, end) => {
  let out;
  Porffor.c`${out} = porf_bstr_of(porf_node_u8(${view}) + (size_t)porf_jv_val(${start}), (u32)(porf_jv_val(${end}) - porf_jv_val(${start})));`;
  return out;
};

export const decodeAscii = (view, start, end) => {
  let out;
  Porffor.c`{
  const size_t n = (size_t)(porf_jv_val(${end}) - porf_jv_val(${start}));
  char *tmp = malloc(n + 1);
  const char *src = porf_node_u8(${view}) + (size_t)porf_jv_val(${start});
  for (size_t i = 0; i < n; i++) tmp[i] = src[i] & 0x7f;
  ${out} = porf_bstr_of(tmp, (u32)n);
  free(tmp);
}`;
  return out;
};

export const decodeUtf16le = (view, start, end) => {
  let out;
  Porffor.c`${out} = porf_node_utf16le(porf_node_u8(${view}) + (size_t)porf_jv_val(${start}), (size_t)(porf_jv_val(${end}) - porf_jv_val(${start})));`;
  return out;
};

// node's normalizeEncoding: undefined when unknown
export const normalizeEncoding = enc => {
  if (enc == null || enc === 'utf8' || enc === 'utf-8') return 'utf8';
  if (typeof enc !== 'string') return;
  switch (enc.toLowerCase()) {
    case 'utf8': case 'utf-8': case '': return 'utf8';
    case 'ucs2': case 'ucs-2': case 'utf16le': case 'utf-16le': return 'utf16le';
    case 'latin1': case 'binary': return 'latin1';
    case 'base64': return 'base64';
    case 'base64url': return 'base64url';
    case 'hex': return 'hex';
    case 'ascii': return 'ascii';
  }
};

export const isUtf8Bytes = (view, length) => {
  let out = 1;
  Porffor.c`{
  const u8 *s = (const u8*)porf_node_u8(${view});
  const size_t n = (size_t)porf_jv_val(${length});
  for (size_t i = 0; i < n;) {
    const u8 b = s[i];
    if (b < 0x80) {
      i++;
      continue;
    }
    if (porf_node_utf8_next(s, n, &i) == 0xfffd && !(i >= 3 && s[i - 3] == 0xef && s[i - 2] == 0xbf && s[i - 1] == 0xbd)) {
      ${out} = 0;
      break;
    }
  }
}`;
  return out === 1;
};

const writeNative = (fd, data, bytes, len) => {
  let err = 0;
  Porffor.c`{
  size_t n = (size_t)porf_jv_val(${len});
  char *s = porf_jv_val(${bytes}) ? NULL : porf_node_bytes(${data}, &n);
  const char *p = s ? s : porf_node_u8(${data});
  const i32 f = (i32)porf_jv_val(${fd});
  // buffered console output goes first
  if (f == 1) fflush(stdout);
    else if (f == 2) fflush(stderr);
  for (size_t off = 0; off < n;) {
    const ssize_t w = write(f, p + off, n - off);
    if (w >= 0) off += w;
    else if (errno == EAGAIN) poll(&(struct pollfd){ f, POLLOUT, 0 }, 1, -1);
    else if (errno != EINTR) {
      ${err} = errno;
      break;
    }
  }
  free(s);
}`;
  return err;
};

// write a string (as utf-8) or byte view to an fd, returning errno
export const writeFd = (fd, data) => typeof data === 'string'
  ? writeNative(fd, data, 0, 0)
  : writeNative(fd, data instanceof Uint8Array ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength), 1, data.byteLength);

// errno -> libuv's [ name, message ]
export const errnoName = err => {
  let code, message;
  Porffor.c`${code} = porf_node_cstr(porf_node_errinfo((i32)porf_jv_val(${err}))->name); ${message} = porf_node_cstr(porf_node_errinfo((i32)porf_jv_val(${err}))->message);`;
  return [ code, message ];
};

export const errnoCount = () => {
  let out = 0;
  Porffor.c`${out} = sizeof(porf_node_errors) / sizeof(porf_node_errors[0]);`;
  return out;
};

// [ name, errno ] of the ith known error
export const errnoAt = i => {
  let name, value = 0;
  Porffor.c`${name} = porf_node_cstr(porf_node_errors[(i32)porf_jv_val(${i})].name);
${value} = porf_node_errors[(i32)porf_jv_val(${i})].err;`;
  return [ name, value ];
};

// errno -> node-style system error
export const errnoError = (err, syscall, path, dest) => {
  const [ code, message ] = errnoName(err);
  const e = new Error(`${code}: ${message}, ${syscall}${path === undefined ? '' : ` '${path}'`}${dest === undefined ? '' : ` -> '${dest}'`}`);
  e.errno = -err;
  e.code = code;
  e.syscall = syscall;
  if (path !== undefined) e.path = path;
  if (dest !== undefined) e.dest = dest;
  return e;
};

export const writeError = errno => {
  const err = errnoError(errno, 'write');
  err.message = `write ${err.code}`;
  return err;
};

export const signalNames = [
  'SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGKILL', 'SIGUSR1', 'SIGSEGV', 'SIGUSR2', 'SIGPIPE', 'SIGALRM', 'SIGTERM',
  'SIGCHLD', 'SIGCONT', 'SIGSTOP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU', 'SIGURG', 'SIGXCPU', 'SIGXFSZ', 'SIGVTALRM', 'SIGPROF', 'SIGWINCH', 'SIGIO', 'SIGSYS'
];

export const signalNumber = name => {
  const i = signalNames.indexOf(name);
  if (i === -1) return -1;
  let out = 0;
  Porffor.c`${out} = porf_node_signals[(i32)porf_jv_val(${i})];`;
  return out;
};

export const signalName = number => signalNames.find(name => signalNumber(name) === number) ?? null;

// a nul-terminated char* array of strings, for exec
export const cStrings = strings => {
  let arr = 0, i = 0, s;
  const count = strings.length;
  Porffor.c`${arr} = (f64)(u64)calloc((size_t)porf_jv_val(${count}) + 1, sizeof(char*));`;
  for (; i < count; i++) {
    s = String(strings[i]);
    Porffor.c`((char**)(u64)${arr})[(i32)${i}] = porf_node_bytes(${s}, NULL);`;
  }
  return arr;
};

export const freeStrings = arr => {
  Porffor.c`{
  char **a = (char**)(u64)porf_jv_val(${arr});
  for (char **x = a; *x; x++) free(*x);
  free(a);
}`;
};

export const repeatBytes = (view, start, end, pattern, patternLength) => {
  Porffor.c`{
  char *p = porf_node_u8(${view}) + (size_t)porf_jv_val(${start});
  const size_t length = (size_t)(porf_jv_val(${end}) - porf_jv_val(${start})), first = (size_t)porf_jv_val(${patternLength});
  memmove(p, porf_node_u8(${pattern}), first < length ? first : length);
  for (size_t filled = first; filled < length; filled *= 2) memcpy(p + filled, p, filled < length - filled ? filled : length - filled);
}`;
};

export const swapBytes = (view, length, size) => {
  Porffor.c`{
  char *p = porf_node_u8(${view}), *end = p + (size_t)porf_jv_val(${length});
  const i32 size = (i32)porf_jv_val(${size});
  for (; p < end; p += size) {
    for (i32 i = 0, k = size - 1; i < k; i++, k--) {
      const char byte = p[i];
      p[i] = p[k];
      p[k] = byte;
    }
  }
}`;
};

// 1 to 6 byte integers
export const readIntAt = (view, at, size, little, signed) => {
  let out = 0;
  Porffor.c`{
  const u8 *p = (const u8*)porf_node_u8(${view}) + (size_t)porf_jv_val(${at});
  const i32 size = (i32)porf_jv_val(${size}), unused = 64 - size * 8;
  u64 n = 0;
  if (porf_jv_val(${little}) != 0) for (i32 i = size - 1; i >= 0; i--) n = n << 8 | p[i];
    else for (i32 i = 0; i < size; i++) n = n << 8 | p[i];
  ${out} = porf_jv_val(${signed}) != 0 ? (f64)((i64)(n << unused) >> unused) : (f64)n;
}`;
  return out;
};

export const writeIntAt = (view, value, at, size, little) => {
  Porffor.c`{
  u8 *p = (u8*)porf_node_u8(${view}) + (size_t)porf_jv_val(${at});
  const i32 size = (i32)porf_jv_val(${size});
  const f64 value = porf_jv_val(${value});
  i64 n = value == value ? (i64)value : 0;
  if (porf_jv_val(${little}) != 0) for (i32 i = 0; i < size; i++, n >>= 8) p[i] = (u8)n;
    else for (i32 i = size - 1; i >= 0; i--, n >>= 8) p[i] = (u8)n;
}`;
};

// 4 or 8 byte floats, hosts are little endian
export const readFloatAt = (view, at, size, little) => {
  let out = 0;
  Porffor.c`{
  const char *p = porf_node_u8(${view}) + (size_t)porf_jv_val(${at});
  const i32 size = (i32)porf_jv_val(${size}), little = porf_jv_val(${little}) != 0;
  union { float narrow; f64 wide; char bytes[8]; } value;
  for (i32 i = 0; i < size; i++) value.bytes[i] = p[little ? i : size - 1 - i];
  ${out} = size == 4 ? value.narrow : value.wide;
}`;
  return out;
};

export const writeFloatAt = (view, value, at, size, little) => {
  Porffor.c`{
  char *p = porf_node_u8(${view}) + (size_t)porf_jv_val(${at});
  const i32 size = (i32)porf_jv_val(${size}), little = porf_jv_val(${little}) != 0;
  union { float narrow; f64 wide; char bytes[8]; } value;
  if (size == 4) value.narrow = (float)porf_jv_val(${value});
    else value.wide = porf_jv_val(${value});
  for (i32 i = 0; i < size; i++) p[little ? i : size - 1 - i] = value.bytes[i];
}`;
};

// memcmp of n bytes at each offset
export const compareAt = (a, aStart, b, bStart, n) => {
  let out = 0;
  Porffor.c`${out} = memcmp(porf_node_u8(${a}) + (size_t)porf_jv_val(${aStart}), porf_node_u8(${b}) + (size_t)porf_jv_val(${bStart}), (size_t)porf_jv_val(${n}));`;
  return out;
};

// first match of needle in haystack from start, walking back when not forward, -1 for none
export const findBytes = (haystack, length, needle, needleLength, start, forward, step) => {
  let at = -1;
  Porffor.c`{
  const u8 *h = (const u8*)porf_node_u8(${haystack}), *n = (const u8*)porf_node_u8(${needle});
  const i64 len = (i64)porf_jv_val(${length}), nlen = (i64)porf_jv_val(${needleLength}), st = (i64)porf_jv_val(${step});
  i64 i = (i64)porf_jv_val(${start});
  if (porf_jv_val(${forward}) != 0) {
    for (i += i % st; i <= len - nlen; i += st) if (h[i] == n[0] && memcmp(h + i, n, (size_t)nlen) == 0) { ${at} = (f64)i; break; }
  } else {
    if (i > len - nlen) i = len - nlen;
    for (; i >= 0; i--) if (h[i] == n[0] && i % st == 0 && memcmp(h + i, n, (size_t)nlen) == 0) { ${at} = (f64)i; break; }
  }
}`;
  return at;
};
