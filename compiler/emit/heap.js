// C for objects with layouts, in the same heap as everything else
// each starts with its class id, arrays are [class][length][capacity][elements], elements [kind][capacity][values]
import { TYPES } from '../types.js';
import { ELEMENTS, C_TYPES, MAX_LENGTH } from '../analyze/value.js';

const INT_TAG = 0xFFF9;
// a NaN no arithmetic makes
export const UNDEF_NUM = 0xFFFA000000000001n;
export const EL = { __proto__: null, b: 1, i32: 1, ref: 2, i64: 3, f64: 3, ti: 3, box: 4 };
export const ELS_TAG = 0x80000000;
export const INTS = 0x20000;
export const GAPS = 0x10000;

const tag = type => 0xFFF8000000000000n | BigInt(type) << 43n;
export const boxBits = (type, payload = 0) => tag(type) | BigInt(payload >>> 0);
export const hex = x => `0x${x.toString(16)}ull`;

const KEPT = { __proto__: null, uint8clampedarray: 'u8', uint8array: 'u8', int8array: 'int8_t', uint16array: 'u16', int16array: 'int16_t', uint32array: 'u32', int32array: 'i32', float32array: 'float', float64array: 'f64' };

export default ({ types, slots, roots, image, used }) => `
#define LIKELY(x) __builtin_expect(!!(x), 1)
${process.env.PORF_CHECK_NEVER ? `static __attribute__((noinline, noreturn)) void porf_never(const char* at, int line) { fflush(stdout); fprintf(stderr, "never: %s %d\\n", at, line); _Exit(99); }
#define __builtin_unreachable() porf_never(__func__, __LINE__)
` : ''}#ifdef __clang__
#pragma clang diagnostic ignored "-Wunused-value"
#pragma clang diagnostic ignored "-Wtautological-compare"
#pragma clang diagnostic ignored "-Wstatic-local-in-inline"
#endif
#define UNLIKELY(x) __builtin_expect(!!(x), 0)
#define NOINLINE __attribute__((noinline))
#define COLD __attribute__((noinline, cold))
#if defined(__SSE2__) && !defined(__TINYC__)
#include <emmintrin.h>
#endif

// a struct for each kind of slot, so C sees they never overlap
#define P(p, off) ((char*)MEM + (u32)(p) + (off))
#define M(T, p, off) (((struct T*)P(p, off))->v)
struct Hdr { u32 v; };
struct Len { u32 v; };
struct Cap { u32 v; };
struct Els { u32 v; };
struct Kind { u32 v; };
struct Env { u32 v; };
#ifdef __TINYC__
#define MAY_ALIAS
static inline int __builtin_mul_overflow(i64 a, i64 b, i64* r) { const double d = (double)a * (double)b; *r = (i64)((u64)a * (u64)b); return d > 9e18 || d < -9e18; }
#else
#define MAY_ALIAS __attribute__((may_alias))
#endif
struct MAY_ALIAS Raw { u32 v; };
struct MAY_ALIAS Raw8 { u64 v; };
${[ 'int', 'u32', 'i64', 'double', 'u64', 'jsval' ].map(x => `struct MAY_ALIAS Any_${x} { ${x} v; };`).join('\n')}
// views of different kinds can be of the same bytes
struct BufLen { i32 v; };
struct BufAt { u32 v; };
${Object.values(ELEMENTS).map(({ c }) => c).filter((c, i, l) => l.indexOf(c) === i).map(c => `struct MAY_ALIAS El_${c} { ${C_TYPES[c]} v; };`).join('\n')}
#define BUFLEN(o) M(BufLen, o, 0)
#define BUFELS(o) (M(BufAt, o, 4) + 4)
#define CID(o) M(Hdr, o, 0)
#define LEN(o) M(Len, o, 4)
#define CAP(o) M(Cap, o, 8)
#define ELS(a) M(Els, a, 12)
#define ELKIND(e) M(Kind, e, 0)
enum { EL4 = 1, ELREF = 2, EL8 = 3, ELBOX = 4 };
#define ELS_TAG ${ELS_TAG}u
#define INTS ${INTS}u // all are tagged integers
#define GAPS ${GAPS}u // undefined ones were never set. dropped once undefined is stored
#define ASKED 0x3FFC0000u // how often that was asked
#define UNDEF 1u

// numbers as they are, anything else a tagged payload (see porf_pack)
#define TYPED_B ${hex(tag(TYPES.__porffor_typed))}
#define NULL_B ${hex(tag(TYPES.object))}
#define BOOL_B ${hex(tag(TYPES.boolean))}
#define FUNC_B ${hex(tag(TYPES.function))}
#define PROXY_B ${hex(tag(TYPES.proxy))}
#define TDZ_B ${hex(tag(TYPES.__porffor_closureenv))}
#define EMPTY_B ${hex(tag(TYPES.bytestring))}
#define UNDEF_N ${hex(UNDEF_NUM)}
#define INT_B ${hex(BigInt(INT_TAG) << 48n)}
static inline __attribute__((always_inline)) u64 BD(double d) { u64 x; memcpy(&x, &d, 8); return x; }
static inline __attribute__((always_inline)) double DB(u64 x) { double d; memcpy(&d, &x, 8); return d; }
#define UNDEF_D DB(UNDEF_N)
static inline __attribute__((always_inline)) int ISTYPED(u64 x) { return (x >> 43) == (TYPED_B >> 43); }
static inline __attribute__((always_inline)) int ISSTR(u64 x) { return ((x >> 43) | 0x80) == (EMPTY_B >> 43); }
static inline __attribute__((always_inline)) int ISBOOL(u64 x) { return (x >> 43) == (BOOL_B >> 43); }
static inline __attribute__((always_inline)) int ISNUM(u64 x) { return x < JV_PATTERN || x == JV_ZERO_BITS; }
static inline __attribute__((always_inline)) int ISNIL(u64 x) { return x == JV_UNDEFINED_BITS || x == NULL_B; }
static inline __attribute__((always_inline)) int ISOBJECT(u64 x) { const u32 t = (u32)(x >> 43) & 0xFF; return x >= JV_PATTERN && t > ${TYPES.symbol} && x != NULL_B && (t | 0x80) != ${TYPES.bytestring}; }
static inline __attribute__((always_inline)) u64 BREF(u32 r) { return LIKELY(r > 1) ? TYPED_B | r : r ? JV_UNDEFINED_BITS : NULL_B; }
static inline __attribute__((always_inline)) u32 UREF(u64 x) { return x == JV_UNDEFINED_BITS ? UNDEF : (u32)x; }
#if defined(__x86_64__)
#define FREG "x"
#else
#define FREG "w"
#endif
// a branch, so the value does not wait for the comparison
#ifdef __TINYC__
static inline __attribute__((always_inline)) double CANON(double d) { return d != d ? DB(0x7FF8000000000000ull) : d; }
#else
static inline __attribute__((always_inline)) double CANON(double d) { if (UNLIKELY(d != d)) { d = NAN; __asm__("" : "+" FREG (d)); } return d; }
#endif
static inline __attribute__((always_inline)) u64 BDC(double d) { return BD(CANON(d)); }
static inline __attribute__((always_inline)) u64 BDU(double d) { return BD(d) == UNDEF_N ? JV_UNDEFINED_BITS : BDC(d); }
static inline __attribute__((always_inline)) double UD(u64 x) { return x == JV_ZERO_BITS ? 0.0 : DB(x); }
static inline __attribute__((always_inline)) u64 pk_obj(jsval v) { return JV_PATTERN | (u64)v.type << 43 | (u32)v.val; }
static inline __attribute__((always_inline)) jsval up_obj(u64 b) { return (jsval){ (f64)(u32)b, (b >> 43) & 0xFF }; }
static inline __attribute__((always_inline)) u64 pk_num(jsval v) { return v.val == v.val ? BD(v.val) : 0x7FF8000000000000ull; }
static inline __attribute__((always_inline)) jsval up_num(u64 b) { return porf_box_num(UD(b)); }
static COLD __attribute__((noreturn)) void throw_nil(u64 null, u32 a, u32 b, i32 type) { porf_throw_new(type, null ? a : b); __builtin_unreachable(); }
static inline __attribute__((always_inline)) int JISTYPED(jsval x) { return x.type == ${TYPES.__porffor_typed}; }
static inline __attribute__((always_inline)) int JISSTR(jsval x) { return (x.type | 0x80) == ${TYPES.bytestring}; }
static inline __attribute__((always_inline)) int JISBOOL(jsval x) { return x.type == ${TYPES.boolean}; }
static inline __attribute__((always_inline)) int JISNUM(jsval x) { return x.type == ${TYPES.number}; }
static inline __attribute__((always_inline)) int JISFUNC(jsval x) { return x.type == ${TYPES.function}; }
// false when no conversion to a primitive is needed, null can still be there
static inline __attribute__((always_inline)) int JMAYOBJECT(jsval x) { return x.type > ${TYPES.symbol} && (x.type | 0x80) != ${TYPES.bytestring}; }
static inline __attribute__((always_inline)) int JISNULL(jsval x) { return x.type == ${TYPES.object} && x.val == 0; }
static inline __attribute__((always_inline)) int JISNIL(jsval x) { return x.type == ${TYPES.undefined} || (x.type == ${TYPES.object} && x.val == 0); }
static inline __attribute__((always_inline)) int JISOBJECT(jsval x) { return x.type > ${TYPES.symbol} && (x.type | 0x80) != ${TYPES.bytestring} && !(x.type == ${TYPES.object} && x.val == 0); }
#define JSLEN(x) (*(u32*)(MEM + (u32)(x).val))
#define JUD(x) ((x).val)
// out of line, asked at very many places
#define Jbox_true(x) porf_truthy_call(x)
static inline __attribute__((always_inline)) double UDU(u64 x) { return x == JV_UNDEFINED_BITS ? UNDEF_D : UD(x); }

// integers that are sometimes undefined or another number
static inline __attribute__((always_inline)) u64 BI(int x) { return INT_B | (u32)x; }
static inline __attribute__((always_inline)) int ISI(u64 x) { return (u32)(x >> 32) == ${INT_TAG}u << 16; }
#ifdef __TINYC__
#define ISIM ISI
#else
// from memory, where C keeps a comparison with a 32 bit constant
static inline __attribute__((always_inline)) int ISIM(u64 x) { u32 h = x >> 32; __asm__("" : "+r"(h)); return h == ${INT_TAG}u << 16; }
#endif
static inline __attribute__((always_inline)) u64 BN(double d) { int i = d >= -2147483648.0 && d <= 2147483647.0 ? (int)d : 0; return (double)i == d && !(i == 0 && (BD(d) >> 63)) ? BI(i) : BDC(d); }
static inline __attribute__((always_inline)) u64 BNU(double d) { return BD(d) == UNDEF_N ? UNDEF_N : BN(d); }
static inline __attribute__((always_inline)) u64 BL(i64 x) { return LIKELY(x == (int)x) ? BI((int)x) : BD((double)x); }
static inline __attribute__((always_inline)) double TD(u64 x) { return ISI(x) ? (double)(int)x : DB(x); }
static inline __attribute__((always_inline)) i64 TL(u64 x) { return LIKELY(ISI(x)) ? (int)x : (i64)DB(x); }

// as the machine does for all but the largest
static inline __attribute__((always_inline)) int d2i(double x) {
#if defined(__SSE2__) && !defined(__TINYC__)
  i64 t = _mm_cvttsd_si64(_mm_set_sd(x));
  if (UNLIKELY(t == INT64_MIN)) return (int)porf_to_uint32_call(x);
  return (int)t;
#else
  if (LIKELY(x > -9e18 && x < 9e18)) return (int)(i64)x;
  return (int)porf_to_uint32_call(x);
#endif
}
// -1 when not one
static inline __attribute__((always_inline)) u32 d2at(double x) { const u32 t = porf_f64_to_u32(x); return (double)t == x ? t : 4294967295u; }
static inline __attribute__((always_inline)) i64 d2idx(double x) { i64 t = x >= 0 && x < 4294967295.0 ? (i64)x : -1; return (double)t == x ? t : -1; }
static inline i64 d2pos(double x) { return x != x ? 0 : x > -2e9 && x < 2e9 ? (i64)x : -1; }
static inline __attribute__((always_inline)) u32 clampi(double x, u32 n) { return x > 0 ? x < n ? (u32)x : n : 0; }

#if !PORF_GC_ENABLED
#define ALLOC(size) porf_alloc(size, ${TYPES.__porffor_typed})
#define WB(o, off, x) ((void)0)
#else
static NOINLINE u32 alloc_large(u32 size) { return porf_alloc_slow(size, ${TYPES.__porffor_typed}); }
static inline __attribute__((always_inline)) u32 ALLOC(u32 size) { return size > PORF_GC_MAX_SMALL ? alloc_large(size) : porf_alloc_window(porf_gc_cls_lut[(size + 7u) >> 3], ${TYPES.__porffor_typed}); }
// a new block's card would only rescan its old neighbours
#define WB(o, off, x) do { const u32 _o = (u32)(o); if (porf_gc_old_block(_o)) porf_gc_cards[(_o + (u32)(off)) >> 9] = 1; } while (0)
#endif

struct type { u32 slots; u64 refs, boxes; }; // of slots: from where in typed_slots, how many
static const struct type typed_types[${types.length}] = {${types.join(',')}};
static const u16 typed_slots[${slots.length}] = {${slots.join(',')}}; // word, high bit for values in one word, the next for two
static const u32 typed_roots[${roots.length}] = {${roots.join(',')}}; // low bits are for packed values and those in two words
// @file gc
#if PORF_GC_ENABLED
static inline __attribute__((always_inline)) void GC_BITS(u64 x) {
  if (ISTYPED(x)) porf_gc_mark_typed((u32)x); else if ((x & JV_PATTERN) == JV_PATTERN) porf_gc_mark_jsbits(x);
}
static void porf_gc_scan_typed(u32 p, u32 from, u32 to) {
  const u32 h = M(Raw, p, 0);
  if (h & ELS_TAG) {
    const u32 kind = h & 7, w = kind == ELREF ? 4 : 8;
    if (kind != ELREF && kind != ELBOX) return;
    u32 at = p + 8, end = p + 8 + LEN(p) * w;
    if (from > at) at += (from - at) / w * w;
    if (to < end) end = to;
    if (kind == ELREF) { for (; at < end; at += 4) { const u32 r = M(Raw, at, 0); porf_gc_mark_typed(r); } }
      else for (; at < end; at += 8) GC_BITS(M(Raw8, at, 0));
    return;
  }
  const struct type *t = &typed_types[h];
  if (t->slots) {
    for (u32 i = 0; i < t->boxes; i++) {
      const u16 s = typed_slots[t->refs + i];
      if (s & 0x8000) GC_BITS(M(Raw8, p, (s & 0x7FFF) * 4));
        else if (s & 0x4000) { const jsval v = *(jsval*)P(p, (s & 0x3FFF) * 4); porf_gc_mark_js(v.val, (i32)v.type); }
        else { const u32 r = M(Raw, p, s * 4); porf_gc_mark_typed(r); }
    }
    return;
  }
  for (u64 m = t->refs; m; m &= m - 1) { const u32 r = M(Raw, p, __builtin_ctzll(m) * 4); porf_gc_mark_typed(r); }
  for (u64 m = t->boxes; m; m &= m - 1) GC_BITS(M(Raw8, p, __builtin_ctzll(m) * 4));
}
static void porf_gc_mark_typed_roots(void) {
  for (u32 i = 1; i < ${roots.length}; i++) {
    const u32 at = ${image} + (typed_roots[i] & ~3u);
    if (typed_roots[i] & 1) porf_gc_mark_jsbits(M(Raw8, at, 0));
      else if (typed_roots[i] & 2) { const jsval v = *(jsval*)P(at, 0); porf_gc_mark_js(v.val, (i32)v.type); }
      else { const u32 r = M(Raw, at, 0); if (r > 1) porf_gc_mark_js((f64)r, ${TYPES.__porffor_typed}); }
  }
}
#endif
// @file lib

// [length][characters], one byte each when the tag says so
#define SLEN(s) (*(u32*)(MEM + (u32)(s)))
#define SCHARS(s) ((const u8*)MEM + (u32)(s) + 4)
static inline __attribute__((always_inline)) int SWIDE(u64 s) { return !(s >> 50 & 1); }
static inline __attribute__((always_inline)) u32 str_unit(u64 s, u32 i) { return SWIDE(s) ? ((const u16*)SCHARS(s))[i] : SCHARS(s)[i]; }
static NOINLINE u64 str_cat(u64 a, u64 b) { return pk_obj(porf_str_concat(up_obj(a), up_obj(b))); }
static u32 str_new(u32 n, int wide) { const u32 p = porf_alloc(4 + (wide ? n * 2 : n), 0); *(u32*)(MEM + p) = n; return p; }
#define STR_B(p, wide) (${hex(tag(TYPES.string))} | (u64)!(wide) << 50 | (p))
static NOINLINE u64 str_append(u64 a, u64 b) { return pk_obj(porf_str_append(up_obj(a), up_obj(b))); }
static inline __attribute__((always_inline)) u64 str_seal(u64 s) { if (ISSTR(s)) porf_str_seal_call((u32)s); return s; }
static inline __attribute__((always_inline)) int ISROPE(u64 x) { return (x >> 43) == (${hex(tag(TYPES.__porffor_rope))} >> 43); }
static NOINLINE u64 rope_add(u64 a, u64 b) { return porf_pack(porf_rope_add(porf_unpack(a), porf_unpack(b))); }
static inline __attribute__((always_inline)) int ISCOUNT(u64 x) { if (x == JV_ZERO_BITS) return 1; const double d = DB(x); return x < JV_PATTERN && d >= 0 && d < 1e9 && (double)(int)d == d; }
static u8 *put_text(u8 *out, u64 x, int wide) {
  if (!ISSTR(x)) {
    if (!wide) return porf_write_u32(out, (u32)UD(x));
    u8 digits[16];
    const u32 l = (u32)(porf_write_u32(digits, (u32)UD(x)) - digits);
    for (u32 k = 0; k < l; k++) ((u16*)out)[k] = digits[k];
    return out + l * 2;
  }
  const u32 l = SLEN(x);
  if (!wide) { porf_copy(out, SCHARS(x), l); return out + l; }
  if (SWIDE(x)) memcpy(out, SCHARS(x), l * 2); else for (u32 k = 0; k < l; k++) ((u16*)out)[k] = SCHARS(x)[k];
  return out + l * 2;
}
static u64 str_join(u32 n, u64 *parts) {
  u32 len = 0;
  int wide = 0;
  for (u32 i = 0; i < n; i++) {
    if (!ISSTR(parts[i])) {
      if (ISCOUNT(parts[i])) { len += porf_digits((u32)UD(parts[i])); continue; }
      parts[i] = porf_pack(porf_num_to_str(UD(parts[i])));
    }
    len += SLEN(parts[i]); wide |= SWIDE(parts[i]);
  }
  if (!len) return EMPTY_B;
  const u32 p = str_new(len, wide);
  u8 *out = MEM + p + 4;
  for (u32 i = 0; i < n; i++) out = put_text(out, parts[i], wide);
  return STR_B(p, wide);
}
// 0 when there are other elements than strings, small integers, null and undefined
static u64 arr_join(u32 a, u64 sep) {
  const u32 n = LEN(a);
  const u64 *x = (const u64*)P(ELS(a), 8);
  if (n == 1 && ISSTR(x[0])) return x[0];
  u64 len = n ? (u64)SLEN(sep) * (n - 1) : 0;
  int wide = SWIDE(sep);
  for (u32 i = 0; i < n; i++) {
    if (ISSTR(x[i])) { len += SLEN(x[i]); wide |= SWIDE(x[i]); }
      else if (ISCOUNT(x[i])) len += porf_digits((u32)UD(x[i]));
      else if (!ISNIL(x[i])) return 0;
  }
  if (len > 0x1FFFFFFF) return 0;
  if (!len) return EMPTY_B;
  const u32 p = str_new((u32)len, wide);
  u8 *out = MEM + p + 4;
  for (u32 i = 0; i < n; i++) {
    if (i && SLEN(sep)) out = put_text(out, sep, wide);
    if (!ISNIL(x[i])) out = put_text(out, x[i], wide);
  }
  return STR_B(p, wide);
}
static NOINLINE int str_eq_slow(u64 a, u64 b) {
  if (SWIDE(a) == SWIDE(b)) return !memcmp(SCHARS(a), SCHARS(b), SWIDE(a) ? SLEN(a) * 2 : SLEN(a));
  const u32 n = SLEN(a);
  for (u32 i = 0; i < n; i++) if (str_unit(a, i) != str_unit(b, i)) return 0;
  return 1;
}
static NOINLINE int str_is_wide(u64 s, u32 n, u64 text) {
  for (u32 i = 0; i < n; i++) if (str_unit(s, i) != (u8)(text >> i * 8)) return 0;
  return 1;
}
static inline __attribute__((always_inline)) int str_is(u64 s, u32 n, u64 text) {
  if (SLEN(s) != n) return 0;
  if (UNLIKELY(SWIDE(s))) return str_is_wide(s, n, text);
  if (n == 1) return SCHARS(s)[0] == (u8)text;
  u64 x;
  memcpy(&x, SCHARS(s), 8);
  return ((x ^ text) << (64 - n * 8)) == 0;
}
static inline __attribute__((always_inline)) int ISFUNC(u64 x) { return (x >> 43) == (FUNC_B >> 43); }
static inline __attribute__((always_inline)) int str_eq(u64 a, u64 b) { return a == b || (SLEN(a) == SLEN(b) && str_eq_slow(a, b)); }
static int str_cmp(u64 a, u64 b) { return porf_cmp(porf_unpack(a), porf_unpack(b)); }
static inline __attribute__((always_inline)) int str_code(u64 s, i64 i) { return LIKELY((u64)i < SLEN(s)) ? (int)str_unit(s, (u32)i) : -1; }
static u64 str_char(u32 c) {
  if (LIKELY(c < 256)) return STR_B(porf_char_str(c), 0);
  const u32 p = str_new(1, 1);
  *(u16*)(MEM + p + 4) = c;
  return STR_B(p, 1);
}
static u64 str_sub(u64 s, u32 from, u32 to) {
  if (from >= to) return EMPTY_B;
  if (from == 0 && to == SLEN(s)) return s;
  const u32 n = to - from;
  if (n == 1) return str_char(str_unit(s, from));
  const u32 p = str_new(n, SWIDE(s));
  if (SWIDE(s)) memcpy(MEM + p + 4, SCHARS(s) + from * 2, n * 2); else memcpy(MEM + p + 4, SCHARS(s) + from, n);
  return STR_B(p, SWIDE(s));
}
static u32 str_points(u64 s, u32 i) { return SWIDE(s) && i + 1 < SLEN(s) && (str_unit(s, i) & 0xFC00) == 0xD800 && (str_unit(s, i + 1) & 0xFC00) == 0xDC00 ? 2 : 1; }
static NOINLINE u64 str_point_at(u64 s, u32 i) { return str_sub(s, i, i + str_points(s, i)); }
static u64 str_at(u64 s, i64 i) { return (u64)i >= SLEN(s) ? JV_UNDEFINED_BITS : str_char(str_unit(s, i)); }
static u64 str_charAt(u64 s, i64 i) { return (u64)i >= SLEN(s) ? EMPTY_B : str_char(str_unit(s, i)); }
static inline __attribute__((always_inline)) u32 clampw(i64 x, u32 n) { return x > 0 ? x < n ? (u32)x : n : 0; }
static u64 str_substring_at(u64 s, i64 a, i64 b) {
  const u32 n = SLEN(s), x = clampw(a, n), y = clampw(b, n);
  return x < y ? str_sub(s, x, y) : str_sub(s, y, x);
}
static u64 str_slice_at(u64 s, i64 a, i64 b) {
  const i64 n = SLEN(s);
  return str_sub(s, clampw(a < 0 ? a + n : a, (u32)n), clampw(b < 0 ? b + n : b, (u32)n));
}
static u64 str_substring(u64 s, double a, double b) {
  const u32 n = SLEN(s), x = clampi(a, n), y = clampi(b, n);
  return x < y ? str_sub(s, x, y) : str_sub(s, y, x);
}
static u64 str_slice(u64 s, double a, double b) {
  const double n = SLEN(s);
  a = a != a ? 0 : trunc(a); b = b != b ? 0 : trunc(b);
  if (a < 0) a += n;
  if (b < 0) b += n;
  return str_sub(s, clampi(a, (u32)n), clampi(b, (u32)n));
}
static u64 str_substr(u64 s, double a, double l) {
  const double n = SLEN(s);
  a = a != a ? 0 : trunc(a); l = l != l ? 0 : trunc(l);
  if (a < 0) a = a + n < 0 ? 0 : a + n;
  return str_sub(s, clampi(a, (u32)n), clampi(a + (l > 0 ? l : 0), (u32)n));
}
static int str_index(u64 s, u64 t, u32 from) {
  const u32 n = SLEN(s), m = SLEN(t);
  if (m == 0) return from < n ? from : n;
  if (m > n) return -1;
  if (!SWIDE(s) && !SWIDE(t)) {
    const u8 *a = SCHARS(s), *b = SCHARS(t);
    for (u32 i = from; i <= n - m; i++) {
      const u8 *q = memchr(a + i, b[0], n - m + 1 - i);
      if (!q) return -1;
      i = q - a;
      if (!memcmp(q, b, m)) return i;
    }
    return -1;
  }
  for (u32 i = from; i <= n - m; i++) {
    u32 k = 0;
    while (k < m && str_unit(s, i + k) == str_unit(t, k)) k++;
    if (k == m) return i;
  }
  return -1;
}

static u64 num_str(double d) { return porf_pack(porf_num_to_str(d)); }
static NOINLINE u64 box_str_slow(u64 x) { return porf_pack(porf_to_str(porf_unpack(x))); }
static inline __attribute__((always_inline)) u64 box_str(u64 x) { return LIKELY(ISSTR(x)) ? x : box_str_slow(x); }
static int is_space(u32 c) { return (c >= 9 && c <= 13) || c == 32 || c == 160 || c == 0x1680 || (c >= 0x2000 && c <= 0x200a) || c == 0x2028 || c == 0x2029 || c == 0x202f || c == 0x205f || c == 0x3000 || c == 0xfeff; }
static double str_num(u64 s) {
  u32 a = 0, b = SLEN(s);
  while (a < b && is_space(str_unit(s, a))) a++;
  while (b > a && is_space(str_unit(s, b - 1))) b--;
  return a == b ? 0 : porf_str_to_num(porf_unpack(str_sub(s, a, b)), 1);
}
static NOINLINE double key_num(u64 x) { return ISNUM(x) ? UD(x) : ISSTR(x) ? str_num(x) : porf_to_num(porf_unpack(x)); }
static NOINLINE double box_num_slow(u64 x) {
  if (!ISSTR(x)) { const i32 t = porf_unpack(x).type; if (t == ${TYPES.bigint} || t == ${TYPES.symbol}) porf_throw_new(${TYPES.typeerror}, 0); }
  return key_num(x);
}
static inline __attribute__((always_inline)) double box_num(u64 x) { return LIKELY(ISNUM(x)) ? UD(x) : box_num_slow(x); }
static inline __attribute__((always_inline)) int box_true(u64 x) { return ISTYPED(x) || porf_truthy(porf_unpack(x)); }
static NOINLINE int box_seq_slow(u64 a, u64 b) { return porf_strict_eq(porf_unpack(a), porf_unpack(b)); }
static NOINLINE int jv_seq_slow(jsval a, jsval b) { return porf_strict_eq(a, b); }
static inline __attribute__((always_inline)) int jv_seq(jsval a, jsval b) { return a.type == b.type && (a.val == b.val || porf_jv_is_num(a)) ? a.val == b.val : jv_seq_slow(a, b); }
static inline __attribute__((always_inline)) int box_seq(u64 a, u64 b) { return a == b ? a != 0x7FF8000000000000ull : ISTYPED(a) ? 0 : box_seq_slow(a, b); }
static NOINLINE int box_eq(u64 a, u64 b) {
  if (ISTYPED(a) || ISTYPED(b)) return a == b;
  if (ISNIL(a) || ISNIL(b)) return ISNIL(a) && ISNIL(b);
  return ISSTR(a) && ISSTR(b) ? str_eq(a, b) : box_num(a) == box_num(b);
}
static NOINLINE int box_lt(u64 a, u64 b, int orequal) {
  if (ISSTR(a) && ISSTR(b)) { const int c = str_cmp(a, b); return orequal ? c <= 0 : c < 0; }
  const double x = box_num(a), y = box_num(b);
  return orequal ? x <= y : x < y;
}
// 0 for holes, past the end and what has to be taken apart
static inline __attribute__((always_inline)) u64 arr_stored(u32 a, u64 i) {
  if (i >= (u32)PORF_ARR_LEN(a) || i >= (u32)PORF_ARR_CAP(a)) return 0;
  const u64 b = *(const u64*)(MEM + PORF_ARR_ENT(a) + (i << 3));
  return (b & (JV_PATTERN | 1ull << 42)) == (JV_PATTERN | 1ull << 42) ? 0 : b;
}
${Object.keys(KEPT).some(x => used.has(TYPES[x])) ? `// one of a typed array, when it is there
#define ISBUFFER(b) (((b) >> 43) - ${hex(tag(TYPES.uint8clampedarray) >> 43n)} < ${TYPES.float64array - TYPES.uint8clampedarray + 1}u)
static inline __attribute__((always_inline)) int typed_elem(u64 b, u64 i, double* v) {
  const i32 n = *(const i32*)(MEM + (u32)b);
  if (n < 0 || i >= (u64)n) return 0;
  const u8* const d = MEM + *(const u32*)(MEM + (u32)b + 4) + 4;
  switch ((u32)(b >> 43) & 0xFF) {
${Object.keys(KEPT).filter(x => used.has(TYPES[x])).map(x => `    case ${TYPES[x]}: *v = ((const ${KEPT[x]}*)d)[i]; return 1;`).join('\n')}
  }
  return 0;
}
#define ISBUFFER_J(v) ((u32)(v).type - ${TYPES.uint8clampedarray}u < ${TYPES.float64array - TYPES.uint8clampedarray + 1}u)
static inline int typed_put(jsval o, u32 i, double v) {
  const u32 p = (u32)o.val;
  const i32 n = *(const i32*)(MEM + p);
  if (n < 0 || i >= (u32)n) return 0;
  u8* const d = MEM + *(const u32*)(MEM + p + 4) + 4;
  switch (o.type) {
${Object.keys(KEPT).filter(x => used.has(TYPES[x]) && x !== 'uint8clampedarray').map(x => `    case ${TYPES[x]}: ((${KEPT[x]}*)d)[i] = (${KEPT[x]})${/^f/.test(KEPT[x]) ? 'v' : 'd2i(v)'}; return 1;`).join('\n')}
  }
  return 0;
}` : `#define ISBUFFER(b) 0
#define typed_elem(b, i, v) 0
#define ISBUFFER_J(v) 0
#define typed_put(o, i, v) 0`}
static NOINLINE u64 arr_bits_slow(u32 a, u32 i) { return porf_pack(porf_arr_get(a, i)); }
static inline __attribute__((always_inline)) u64 arr_bits(u32 a, u32 i) { const u64 b = arr_stored(a, i); return LIKELY(b != 0) ? b : arr_bits_slow(a, i); }
static NOINLINE int iter_done(u64 r) { return box_true(arr_bits((u32)r, 2)); }
static NOINLINE u64 box_add_slow(u64 a, u64 b) { return porf_pack(porf_add(porf_unpack(a), porf_unpack(b))); }
static inline __attribute__((always_inline)) u64 box_add(u64 a, u64 b) { return LIKELY(ISNUM(a) && ISNUM(b)) ? BDC(UD(a) + UD(b)) : box_add_slow(a, b); }

static inline __attribute__((always_inline)) u32 els_make(u32 kind, u32 cap) {
  const u32 w = kind == EL4 || kind == ELREF ? 4 : 8;
  if (cap > 0x1FFFFFFFu) porf_throw_new(${TYPES.rangeerror}, 0);
  const u32 p = ALLOC((8 + cap * w + 7) & ~7u);
  M(Raw, p, 0) = ELS_TAG | kind; LEN(p) = cap;
  if (kind == ELREF) for (u32 i = 0; i < cap; i++) M(Raw, p, 8 + i * 4) = UNDEF;
    else if (kind == ELBOX) for (u32 i = 0; i < cap; i++) M(Raw8, p, 8 + i * 8) = JV_UNDEFINED_BITS;
    else if (kind == EL8) for (u32 i = 0; i < cap; i++) M(Raw8, p, 8 + i * 8) = UNDEF_N;
    else memset(P(p, 8), 0, (size_t)cap * 4);
  return p;
}
static u32 els_new(u32 kind, u32 cap) { return els_make(kind, cap); }
// size: more than four words when it has properties
static inline __attribute__((always_inline)) u32 arr_make(u32 cid, u32 size, u32 kind, u32 len, u32 cap) {
  const u32 e = els_make(kind, cap);
  if (kind == EL8 && !len) M(Raw, e, 0) |= INTS;
  const u32 a = ALLOC(size);
  CID(a) = cid; LEN(a) = len; CAP(a) = cap; ELS(a) = e;
  return a;
}
static u32 arr_new(u32 cid, u32 size, u32 kind, u32 len, u32 cap) { return arr_make(cid, size, kind, len, cap); }
// room for four needs no loop
${[ 'EL8', 'EL4', 'ELREF', 'ELBOX' ].map(k => `static u32 arr4_${k}(u32 cid, u32 size, u32 len) { return arr_make(cid, size, ${k}, len, 4); }`).join('\n')}
static NOINLINE void arr_grow(u32 a, u32 kind, i64 at) {
  if (UNLIKELY(at < 0 || at > ${MAX_LENGTH})) porf_throw_new(${TYPES.rangeerror}, 0);
  const u32 n = LEN(a), cap = CAP(a);
  if (at >= cap) {
    const u32 c = ((u32)at + 1 + ((u32)at >> 1) + (at < 32 ? 4 : 16) + 1) & ~1u, old = ELS(a), e = els_new(kind, c);
    M(Raw, e, 0) = M(Raw, old, 0) & ~ASKED;
    memcpy(P(e, 8), P(old, 8), (size_t)n * (kind == EL4 || kind == ELREF ? 4 : 8));
    CAP(a) = c;
    ELS(a) = e;
    WB(a, 12, e);
  }
  if (at != n) M(Raw, ELS(a), 0) = (M(Raw, ELS(a), 0) & ~INTS) | GAPS;
  LEN(a) = (u32)at + 1;
}
// arrays often get filled out of order, so it is worth looking again
static NOINLINE u32 arr_ints_slow(u32 e, u32 n) {
  const u32 h = M(Raw, e, 0);
  u32 k = ((h & ASKED) >> 18) + 1;
  if (k == 4096) k = 2049;
  M(Raw, e, 0) = (h & ~ASKED) | k << 18;
  if (k & (k - 1)) return 0;
  for (u32 i = 0; i < n; i++) if (!ISI(M(Raw8, e, 8 + i * 8))) return 0;
  M(Raw, e, 0) |= INTS;
  return n;
}
static inline __attribute__((always_inline)) u32 arr_ints(u32 e, u32 n) { return LIKELY(ELKIND(e) & INTS) ? n : arr_ints_slow(e, n); }
static void arr_clear(u32 a, u32 kind, u32 from, u32 to) {
  const u32 e = ELS(a);
  if (kind == ELREF) for (u32 i = from; i < to; i++) M(Raw, e, 8 + i * 4) = UNDEF;
    else if (kind == ELBOX) for (u32 i = from; i < to; i++) M(Raw8, e, 8 + i * 8) = JV_UNDEFINED_BITS;
    else if (kind == EL8) for (u32 i = from; i < to; i++) M(Raw8, e, 8 + i * 8) = UNDEF_N;
}
static void arr_setlen(u32 a, u32 kind, double d) {
  const u32 n = LEN(a), m = (u32)d;
  if ((double)m != d) porf_throw_new(${TYPES.rangeerror}, 0);
  if (m > n) { arr_grow(a, kind, m - 1); M(Raw, ELS(a), 0) = (M(Raw, ELS(a), 0) & ~INTS) | GAPS; return; }
  arr_clear(a, kind, m, n);
  LEN(a) = m;
}
static u32 arr_room(u32 cid, u32 size, u32 kind, i64 n) {
  if (UNLIKELY((u64)n > ${MAX_LENGTH})) porf_throw_new(${TYPES.rangeerror}, 0);
  const u32 a = arr_make(cid, size, kind, (u32)n, n ? ((u32)n + 1) & ~1u : 4);
  M(Raw, ELS(a), 0) |= GAPS;
  return a;
}
static NOINLINE u32 arr_sized(u32 cid, u32 size, u32 kind, double n) { return arr_room(cid, size, kind, n >= 0 && n < 4294967296.0 && n == (double)(i64)n ? (i64)n : -1); }
static u32 arr_slice(u32 a, u32 cid, u32 size, u32 kind, double from, double to) {
  const double n = LEN(a);
  from = from != from ? 0 : trunc(from); to = to != to ? 0 : trunc(to);
  if (from < 0) from = from + n < 0 ? 0 : from + n;
  if (to < 0) to += n;
  if (to > n) to = n;
  const u32 m = to > from ? (u32)(to - from) : 0, w = kind == EL4 || kind == ELREF ? 4 : 8;
  const u32 r = arr_new(cid, size, kind, m, m), e = ELS(r);
  memcpy(P(e, 8), P(ELS(a), 8 + (u32)from * w), (size_t)m * w);
  if (m) M(Raw, e, 0) = M(Raw, ELS(a), 0) & ~ASKED;
  return r;
}
static u64 str_replace1(u64 s, u64 from, u64 to) {
  const int at = str_index(s, from, 0);
  return at < 0 ? s : str_cat(str_cat(str_sub(s, 0, at), to), str_sub(s, at + SLEN(from), SLEN(s)));
}
static u32 str_split(u64 s, u64 sep, u32 cid, u32 size) {
  const u32 n = SLEN(s), m = SLEN(sep), a = arr_new(cid, size, ELBOX, 0, 8);
#define ADD(x) do { const u64 _x = (x); const u32 _k = LEN(a); arr_grow(a, ELBOX, _k); M(Raw8, ELS(a), 8 + _k * 8) = _x; WB(ELS(a), 8 + _k * 8, 0); } while (0)
  if (m == 0) { for (u32 i = 0; i < n; i++) ADD(str_char(str_unit(s, i))); return a; }
  for (u32 at = 0;;) {
    const int i = str_index(s, sep, at);
    if (i < 0) { ADD(str_sub(s, at, n)); return a; }
    ADD(str_sub(s, at, i));
    at = i + m;
  }
#undef ADD
}

static inline __attribute__((always_inline)) double js_max(double a, double b) { return a != a || b != b ? NAN : a > b || (a == b && !signbit(a)) ? a : b; }
static inline __attribute__((always_inline)) double js_min(double a, double b) { return a != a || b != b ? NAN : a < b || (a == b && signbit(a)) ? a : b; }
static inline __attribute__((always_inline)) double js_mod(double a, double b) { return porf_mod(a, b); }
static double js_pow(double x, double y) {
  if (y != y) return NAN;
  if (y == 0) return 1;
  if ((x == 1 || x == -1) && (y == INFINITY || y == -INFINITY)) return NAN;
  return pow(x, y);
}
static inline __attribute__((always_inline)) double js_sqrt(double x) {
#if defined(__SSE2__) && !defined(__TINYC__)
  return _mm_cvtsd_f64(_mm_sqrt_sd(_mm_setzero_pd(), _mm_set_sd(x)));
#else
  return sqrt(x);
#endif
}
#define ROUNDERS(N, T) \\
static inline __attribute__((always_inline)) T floor_##N(double x) { T t = (T)x; return t - ((double)t > x); } \\
static inline __attribute__((always_inline)) T ceil_##N(double x) { T t = (T)x; return t + ((double)t < x); } \\
static inline __attribute__((always_inline)) T trunc_##N(double x) { return (T)x; } \\
static inline __attribute__((always_inline)) T round_##N(double x) { return floor_##N(x + 0.5) - ((double)floor_##N(x + 0.5) - 0.5 > x); }
ROUNDERS(i32, int)
ROUNDERS(i64, i64)
#define BIG(x) (!(fabs(x) < 4503599627370496.0))
static inline __attribute__((always_inline)) double floor_f64(double x) { return BIG(x) ? x : copysign((double)floor_i64(x), x); }
static inline __attribute__((always_inline)) double ceil_f64(double x) { return BIG(x) ? x : copysign((double)ceil_i64(x), x); }
static inline __attribute__((always_inline)) double trunc_f64(double x) { return BIG(x) ? x : copysign((double)(i64)x, x); }
static inline __attribute__((always_inline)) double round_f64(double x) { return BIG(x) ? x : copysign((double)round_i64(x), x); }
`;
