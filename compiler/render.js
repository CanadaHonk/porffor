// a linked program to C, with the runtime below
import { TYPES, TYPE_NAMES, ITERATOR_TYPES, TYPED_ARRAY_TYPES } from './types.js';
import { C, REGISTERS, written } from './emit/c.js';

// ieee 754 binary64
const ieee754Buffer = new Float64Array(1);
const ieee754Cache = { __proto__: null };
const ieee754_binary64 = value => {
  if (value === 0) {
    if (1 / value === -Infinity) return [ 0, 0, 0, 0, 0, 0, 0, 128 ]; // -0
    return [ 0, 0, 0, 0, 0, 0, 0, 0 ]; // +0
  }

  if (ieee754Cache[value]) return ieee754Cache[value].slice();

  ieee754Buffer[0] = value;
  return ieee754Cache[value] = [...new Uint8Array(ieee754Buffer.buffer)];
};

// inlining these has little perf benefit and significantly increases binary size
const NEVER_INLINE = new Set([
  '__Porffor_object_get_icSlow', '__Porffor_object_get_icMiss', '__Porffor_object_set_icMiss', '__Porffor_object_get_withHash', '__Porffor_array_holeGet', '__Porffor_array_undefinedGet',
  '__Porffor_hashtableForward', '__ecma262_ToNumeric', '__RegExp_prototype_exec', '__Porffor_object_set_icRest'
]);

// hot property lookup helpers: inlined into the generic get/set paths
const ALWAYS_INLINE = new Set([
  '__Porffor_object_lookup', '__Porffor_object_lookupEntry', '__Porffor_object_hash', '__Porffor_object_hashAvalanche', '__Porffor_object_underlyingPtr',
  '__Porffor_object_find', '__Porffor_object_shapeFind', '__Porffor_object_shapeDescriptors', '__Porffor_object_valueAt', '__Porffor_object_typeAt',
  '__Porffor_object_slotFlags', '__Porffor_object_slotValue', '__Porffor_object_slotWrite', '__Porffor_object_slotRead', '__Porffor_object_entryIs', '__Porffor_strcmp', '__Porffor_object_getWith', '__Porffor_object_deleteWith',
  '__Porffor_json_serializeThen'
]);

// ryu power of 5 tables: 5^i scaled to 125 bits, and 2^(bits + 124) / 5^i rounded up
const RYU_SPLIT_N = 64, RYU_INV_N = 32;
const ryuRow = v => `{ ${v & 0xffffffffffffffffn}ull, ${v >> 64n}ull }`;
const ryuBits = v => v.toString(2).length;
const ryuSplit = Array.from({ length: RYU_SPLIT_N }, (_, i) => {
  const p = 5n ** BigInt(i), sh = ryuBits(p) - 125;
  return ryuRow(sh >= 0 ? p >> BigInt(sh) : p << BigInt(-sh));
}).join(', ');
const ryuInv = Array.from({ length: RYU_INV_N }, (_, i) => {
  const p = 5n ** BigInt(i);
  return ryuRow((1n << BigInt(ryuBits(p) - 1 + 125)) / p + 1n);
}).join(', ');

// split builds: about how much C goes in a file, and the biggest function copied into other files to inline
const SPLIT_BYTES = 128 * 1024;
// programs with this many functions compile while they render
export const STREAM_FUNCS = 2000;
const INLINE_BYTES = 2048;
const CALLS = [ 'porf_call_dynamic', 'porf_call_dynamic_arr', 'porf_invoke', 'porf_async_call_sync', 'porf_coro_start', 'porf_coro_dispatch', 'porf_coro_frame_bytes', 'porf_promise_settled', 'porf_thk_rel', 'porf_thk_ptr', 'porf_thk_count', 'porf_thk_slow',
  '__Porffor_coroutine_resume', '__Porffor_coroutine_value', '__Porffor_coroutine_raw', '__Porffor_coroutine_awaiting', '__Porffor_coroutine_setRaw', '__Porffor_coroutine_callee',
  ...Array.from({ length: REGISTERS + 1 }, (_, n) => [ `porf_call${n}`, `porf_call_nonfn${n}` ]).flat() ];
// matchers of regular expressions take four times as long to compile as other C
const MATCHER_BYTES = 48 * 1024;

const UNIT_HEAD = '#define PORF_SET_ONCE const\n#include "porf.h"\n';

const cleanIdentRe = /\W/;
// builtins the c runtime calls
const RUNTIME_BUILTINS = { toStr: '__ecma262_ToString', iterClose: '__Porffor_iterator_close', fatal: '__Porffor_fatal', compare: '__Porffor_compare', getIc: '__Porffor_object_get_ic' };
// each once, with how often
const runs = list => list.reduce((out, x) => { if (out.at(-1)?.[0] === x) out.at(-1)[1]++; else out.push([ x, 1 ]); return out; }, []);
const uniqueName = (name, used) => {
  if (cleanIdentRe.test(name)) name = name.replace(/\W/g, '_');
  let n = used[name];
  if (n === undefined) {
    used[name] = 1;
    return name;
  }
  let cur;
  do cur = name + '_' + ++n; while (used[cur] !== undefined);
  used[name] = n;
  used[cur] = 1;
  return cur;
};

// jsval encoding constants (must match runtime header below)
const JV_PATTERN = 0xFFF8000000000000n;
const jvConstBits = (typeId, payload) =>
  JV_PATTERN | (BigInt(typeId & 0xFF) << 43n) | BigInt(payload >>> 0);
const JV_ZERO_BITS = jvConstBits(TYPES.number, 0);

// lz4 block format, chained-hash lazy matching (~lz4hc ratio, ~25% smaller than greedy).
// used by --compress-data to shrink the static data image in the binary
const lz4Compress = src => {
  const n = src.length;
  const out = new Uint8Array(n + ((n / 255) | 0) + 16);
  const head = new Uint32Array(1 << 16);
  const prev = new Uint32Array(n);
  const read32 = i => src[i] | (src[i + 1] << 8) | (src[i + 2] << 16) | (src[i + 3] << 24);
  let op = 0, anchor = 0, i = 0, ins = 0, mLen = 0, mPos = 0;
  const mflimit = n - 12;

  const emitSeq = (litLen, offset, mlen) => {
    out[op++] = (Math.min(litLen, 15) << 4) | (offset === 0 ? 0 : Math.min(mlen - 4, 15));
    if (litLen >= 15) {
      let rest = litLen - 15;
      while (rest >= 255) { out[op++] = 255; rest -= 255; }
      out[op++] = rest;
    }
    for (let k = 0; k < litLen; k++) out[op++] = src[anchor + k];
    if (offset === 0) return;
    out[op++] = offset & 0xff;
    out[op++] = offset >> 8;
    if (mlen - 4 >= 15) {
      let rest = mlen - 4 - 15;
      while (rest >= 255) { out[op++] = 255; rest -= 255; }
      out[op++] = rest;
    }
  };

  const insertTo = limit => {
    while (ins < limit) {
      const h = (Math.imul(read32(ins), 2654435761) >>> 16) & 0xffff;
      prev[ins] = head[h];
      head[h] = ins + 1;
      ins++;
    }
  };

  const findMatch = at => {
    const maxLen = n - 5 - at;
    const minPos = at > 0xffff ? at - 0xffff : 0;
    let cand = head[(Math.imul(read32(at), 2654435761) >>> 16) & 0xffff] - 1;
    let depth = 64;
    mLen = 3;
    while (cand >= minPos && depth > 0) {
      depth--;
      if (src[cand + mLen] === src[at + mLen]) {
        let len = 0;
        while (len < maxLen && src[cand + len] === src[at + len]) len++;
        if (len > mLen) { mLen = len; mPos = cand; }
      }
      cand = prev[cand] - 1;
    }
  };

  while (i <= mflimit) {
    insertTo(i);
    findMatch(i);
    if (mLen < 4) { i++; continue; }
    let len = mLen, pos = mPos;
    while (i + 1 <= mflimit) { // lazy: prefer a longer match starting one byte later
      insertTo(i + 1);
      findMatch(i + 1);
      if (mLen > len) { i++; len = mLen; pos = mPos; }
        else break;
    }
    emitSeq(i - anchor, i - pos, len);
    i += len;
    anchor = i;
  }
  emitSeq(n - anchor, 0, 0);
  return { out, len: op };
};

// the executable's file, and where porf_data is in it, to map the image's pages from
const DATA_MAP = `#include <fcntl.h>
#if defined(__APPLE__) && !defined(__TINYC__)
#include <mach-o/ldsyms.h>
#endif
static int porf_data_file(off_t *off) {
#ifdef __TINYC__
  return -1;
#else
  if (sysconf(_SC_PAGESIZE) > 16384) return -1;
  char path[4096];
#ifdef __APPLE__
  uint32_t size = sizeof(path);
  if (_NSGetExecutablePath(path, &size) != 0) return -1;
  // __TEXT starts the file
  *off = (off_t)(porf_data - (const u8*)&_mh_execute_header);
#else
  // the mapping holding porf_data: its start, file offset and path
  FILE *maps = fopen("/proc/self/maps", "r");
  if (!maps) return -1;
  *off = -1;
  while (*off < 0 && fgets(path, sizeof(path), maps)) {
    unsigned long lo, hi, at;
    int name = 0;
    if (sscanf(path, "%lx-%lx %*s %lx %*s %*s %n", &lo, &hi, &at, &name) < 3 || name == 0 || (uintptr_t)porf_data < lo || (uintptr_t)porf_data >= hi) continue;
    memmove(path, path + name, strlen(path + name) + 1);
    path[strcspn(path, "\\n")] = 0;
    *off = (off_t)((uintptr_t)porf_data - lo + at);
  }
  fclose(maps);
  if (*off < 0) return -1;
#endif
  return open(path, O_RDONLY);
#endif
}

`;

const LZ4_DECODE = `static void porf_lz4_decode(const u8* src, u32 slen, u8* dst) {
  const u8* send = src + slen;
  while (src < send) {
    u32 token = *src++;
    u32 len = token >> 4;
    if (len == 15) { u32 b; do { b = *src++; len += b; } while (b == 255); }
    memcpy(dst, src, len); dst += len; src += len;
    if (src >= send) break;
    u32 off = src[0] | ((u32)src[1] << 8); src += 2;
    len = (token & 15) + 4;
    if (len == 19) { u32 b; do { b = *src++; len += b; } while (b == 255); }
    const u8* m = dst - off;
    while (len--) *dst++ = *m++;
  }
}

`;

const ASYNC = 1, GENERATOR = 2, ASYNC_GENERATOR = 4;

export default ({ funcs, data = [], dataUnits = [], variables = [], entry = null, prefs = {}, units = null, bigints = true, coroutines = false, typed, outside = [], onWrite = null, onFile = null }) => {
  // split: one C file per unit sharing a header, link-time constants as externs
  const split = !!prefs.split;
  const st = split ? '' : 'static ';

  const syms = [], symsUsed = Object.create(null);
  for (const g of variables) g.c = uniqueName('g_' + g.name, symsUsed);
  const variableNamed = name => variables.find(g => g.name === name).c;

  const funcByName = new Map();
  for (const f of funcs) funcByName.set(f.name, f);
  const proxyCall = funcByName.get('__Porffor_proxy_call');

  // contiguous function indices per unit in source order: fnbase_<unit> + local
  const unitOf = f => f.internal ? 'builtins' : f.unit ?? 'main';
  const funcsByUnit = new Map();
  for (const f of funcs) {
    if (!funcsByUnit.has(unitOf(f))) funcsByUnit.set(unitOf(f), []);
    funcsByUnit.get(unitOf(f)).push(f);
  }
  const unitOrder = [ 'builtins', ...(units ?? []).map(u => u.id) ];
  const ordered = new Set(unitOrder);
  ordered.add('main');
  for (const u of funcsByUnit.keys()) if (!ordered.has(u)) { ordered.add(u); unitOrder.push(u); }
  for (const u of dataUnits) if (!ordered.has(u)) { ordered.add(u); unitOrder.push(u); }
  unitOrder.push('main');

  const linkFuncs = [], fnBase = {}, linkIdx = [];
  for (const u of unitOrder) {
    fnBase[u] = linkFuncs.length;
    const unitFuncs = funcsByUnit.get(u) ?? [];
    unitFuncs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || a.index - b.index);
    for (const f of unitFuncs) {
      linkIdx[f.index] = linkFuncs.length;
      linkFuncs.push(f);
    }
  }

  const fnSym = f => syms[f.index] ??= uniqueName(`p_${unitOf(f)}_${f.name}`, symsUsed);
  // named in link order, suffixes of clashing names must not depend on render order
  for (const f of linkFuncs) fnSym(f);

  // flags are derived here (only consumer), no stored func.flags. coroFlags = FN_* kind, fnFlags byte:
  // bits 0-2 coroutine kind, 3 callable (has return type), 4 constructor, 5 generator init suspension, 6 sloppy ordinary function
  const FN_CORO_INIT = 1 << 5;
  const coroKind = f => f?.async && f?.generator ? ASYNC_GENERATOR : (f?.async ? ASYNC : 0) | (f?.generator ? GENERATOR : 0);
  const coroFlags = f => coroKind(f) | (f?.coroInit ? FN_CORO_INIT : 0);
  const isCoro = f => !!(f && (f.async || f.generator));
  const needsCoro = f => !!(f && (f.generator || (f.async && f.hasAwait)));
  const isSyncAsync = f => !!(f && f.async && !f.generator && !needsCoro(f));
  const fnFlags = f => f ? (coroFlags(f) | (f.returnType != null ? 1 << 3 : 0) | (f.constr ? 1 << 4 : 0) | (f.constr && !f.strict && !f.internal ? 1 << 6 : 0) | (f.onlyConstr ? 1 << 7 : 0)) : 0;
  // dynamic calls with few args pass them in registers to a per-func thunk, found through a table
  // callee, argument count and this fill the rest of the argument registers
  const DYN_REGS = REGISTERS;
  const hasParam = (f, name) => f.params.some(p => p.name === name);
  const dynRegThunk = f => f.indirect && coroKind(f) === 0 && !hasParam(f, '#rest') && !hasParam(f, '#allargs');
  const dynRegs = (n = DYN_REGS) => Array.from({ length: n }, (_, j) => `jsval a${j}`);
  const dynCallParams = n => [ 'jsval fn', 'jsval thisv', ...dynRegs(n) ].join(', ');
  const dynThunkParams = [ 'u64 ra', 'jsval thisv', ...dynRegs() ].join(', ');
  const dynHead = (rec, argc, thisv) => `(u64)(${rec}) | ((u64)(${argc}) << 32), ${thisv}`;
  const dynTableDecls = () => `#if PORF_THK_REL
extern const i32 porf_thk_rel[] __attribute__((visibility("hidden")));
#define porf_thk_of(idx) ((porf_thk_t)((const char*)porf_thk_rel + porf_thk_rel[idx]))
#else
extern const porf_thk_t porf_thk_ptr[];
#define porf_thk_of(idx) (porf_thk_ptr[idx])
#endif
extern const u32 porf_thk_count;
${Array.from({ length: DYN_REGS + 1 }, (_, n) => `${st}PORF_NOINLINE jsval porf_call_nonfn${n}(${dynCallParams(n)});\n`).join('')}`;
  const dynCallDefs = () => {
    let out = '';
    for (let n = 0; n <= DYN_REGS; n++) {
      const regs = Array.from({ length: DYN_REGS }, (_, j) => j < n ? `a${j}` : 'JV_UNDEFINED');
      out += `${split ? '' : 'static inline '}PORF_CC jsval porf_call${n}(${dynCallParams(n)}) {
  if (__builtin_expect(porf_jv_type(fn) != ${TYPES.function}, 0)) return porf_call_nonfn${n}(fn, thisv${regs.slice(0, n).map(x => ', ' + x).join('')});
  const u32 rec = (u32)fn.val;
  const u32 idx = *(u32*)(MEM + rec);
  if (__builtin_expect(idx >= porf_thk_count, 0)) porf_unreachable("bad function index");
  return porf_thk_of(idx)(${dynHead('rec', n, 'thisv')}, ${regs.join(', ')});
}
`;
    }
    return out;
  };

  let usesCoro = coroutines;
  let usesSyncAsync = false;
  const gcEnabled = prefs.gc !== false;
  for (const f of funcs) {
    if (needsCoro(f)) usesCoro = true;
    if (isSyncAsync(f)) usesSyncAsync = true;
  }
  const promiseResolveFunc = funcByName.get('__Porffor_promise_resolve');
  const settleAsyncResult = promiseResolveFunc
    ? (value, promise) => `(void)${fnSym(promiseResolveFunc)}(${value}, ${promise});`
    : () => 'porf_unreachable("async without promises");';
  // rejecting through the builtin tracks the promise for unhandled rejection reporting
  const promiseRejectFunc = funcByName.get('__ecma262_RejectPromise');
  const rejectAsyncResult = promiseRejectFunc
    ? (value, promise) => `(void)${fnSym(promiseRejectFunc)}(${promise}, ${value});`
    : () => 'porf_unreachable("async without promises");';

  // static layout: each unit's data and function records, then name strings, then all-zero segments (not stored)
  const align8 = x => (x + 7) & ~7;
  const dataOffsets = [], fnrecOff = [];
  const zeroed = new Uint8Array(data.length);
  const dataByUnit = Object.create(null);
  for (let i = 0; i < data.length; i++) {
    const seg = data[i];
    let z = 0;
    if (seg.zero) z = 1;
    else if (!seg.staticArray && !seg.relocs) {
      z = 1;
      for (let k = 0; k < seg.length; k++) if (seg[k] !== 0) { z = 0; break; }
    }
    zeroed[i] = z;
    const u = dataUnits[i];
    (dataByUnit[u] ??= []).push(i);
  }
  let off = 16; // 0 reserved (null), small pad
  // units packed, padding between them would grow the image
  const placeData = zero => {
    const zflag = zero ? 1 : 0;
    for (const u of unitOrder) {
      const idxs = dataByUnit[u];
      if (idxs) {
        for (let k = 0; k < idxs.length; k++) {
          const i = idxs[k];
          if (zeroed[i] !== zflag) continue;
          dataOffsets[i] = off;
          off += align8(data[i].length);
        }
      }
      if (!zero) for (let i = fnBase[u], n = funcsByUnit.get(u)?.length ?? 0; n > 0; i++, n--) {
        fnrecOff[i] = off;
        off += 8;
      }
    }
  };
  placeData(false);
  const builtinName = name => {
    const accessor = name.match(/\$([gs]et)$/)?.[1];
    if (accessor) name = name.slice(0, -4);
    const proto = name.indexOf('_prototype_');
    const owner = name.indexOf('_', 2);
    name = proto !== -1 ? name.slice(proto + 11) : owner !== -1 ? name.slice(owner + 1) : name.slice(2);
    if (name.startsWith('Symbol_')) name = `[Symbol.${name.slice(7)}]`;
    return accessor ? `${accessor} ${name}` : name;
  };

  // empty names reuse offset 0 (0-length bytestring in the null region)
  const fnNameSegs = [];
  const fnNameOff = [];
  const nameSeg = name => {
    const bytes = new Uint8Array(4 + name.length), at = off;
    bytes[0] = name.length & 0xff;
    bytes[1] = (name.length >>> 8) & 0xff;
    bytes[2] = (name.length >>> 16) & 0xff;
    bytes[3] = (name.length >>> 24) & 0xff;
    for (let k = 0; k < name.length; k++) bytes[4 + k] = name.charCodeAt(k) & 0xff;
    fnNameSegs.push({ off: at, bytes });
    off += align8(bytes.length);
    return at;
  };
  const stackText = nameSeg('Maximum call stack size exceeded');
  // funcs sharing a name share its string
  const fnNameAt = new Map();
  for (const f of linkFuncs) {
    const name = f.jsName ?? (f.name.startsWith('__') ? builtinName(f.name) : f.name.split('#')[0]);
    if (name.length === 0) { fnNameOff.push(0); continue; }
    if (fnNameAt.has(name)) { fnNameOff.push(fnNameAt.get(name)); continue; }
    fnNameAt.set(name, off);
    fnNameOff.push(nameSeg(name));
  }
  const imageEnd = off;
  // split: zero segments start on a megabyte so their offsets rarely move
  if (split) off = (off + 0xfffff) & ~0xfffff;
  placeData(true);
  const numStrs = off = align8(off);
  off += 1024 * 8;
  const charStrs = off;
  off += 256 * 8;
  const staticEnd = off;

  // per-unit output and what it references (externs and prototypes in split mode)
  const unitParts = Object.create(null);
  // refs: functions referenced in order, protos: the same by index
  const newParts = (fn = false) => ({ out: [], chunks: [], protos: fn ? null : [], refs: [], variables: Object.create(null), fnbases: Object.create(null) });
  const refer = (parts, f) => {
    if (parts.protos ? parts.protos[f.index] : parts.refs.includes(f)) return;
    if (parts.protos) parts.protos[f.index] = f;
    parts.refs.push(f);
  };
  const partsOf = u => unitParts[u] ??= newParts();
  let cur = partsOf('main'), streamEmit = null;
  let emitBuf = null;
  const emit = s => {
    if (emitBuf) { emitBuf.push(s); return; }
    if (streamEmit) { streamEmit(s); return; }
    cur.out.push(s);
    if (cur.out.length === 4096) {
      cur.chunks.push(cur.out.join(''));
      cur.out.length = 0;
    }
  };

  const fnIdxExpr = f => {
    if (!split) return `${linkIdx[f.index]}u`;
    const u = unitOf(f);
    cur.fnbases[u] = true;
    return `(porf_fnbase_${u} + ${linkIdx[f.index] - fnBase[u]}u)`;
  };

  const guarded = f => f.guard && !isCoro(f);
  const resolve = text => {
    let at = text.indexOf('\x01');
    if (at !== -1) {
      const out = [];
      let last = 0;
      for (; at !== -1; at = text.indexOf('\x01', last)) {
        const end = text.indexOf('\x01', at + 2);
        out.push(text.slice(last, at), resolved(text[at + 1], +text.slice(at + 2, end)));
        last = end + 1;
      }
      out.push(text.slice(last));
      text = out.join('');
    }
    // searched for which headers it needs
    if (split && prefs.rawHeadBlocks?.length > 1) (cur.raw ??= []).push(text);
    return text;
  };
  const resolved = (kind, n) => {
    switch (kind) {
      case 'F': {
        const f = funcs[n];
        refer(cur, f);
        return (guarded(f) ? 'guard_' : '') + fnSym(f);
      }
      case 'S': return needsCoro(funcs[n]) ? `porf_coro_start(${coroFlags(funcs[n])}u, ${fnIdxExpr(funcs[n])}, ` : `porf_async_call_sync(${fnIdxExpr(funcs[n])}, `;
      case 'I': return fnIdxExpr(funcs[n]);
      case 'R': return `${fnrecOff[linkIdx[n]]}u`;
      case 'D': return `${dataOffsets[n]}u`;
      case 'G':
        if (split) cur.variables[n] = true;
        return variables[n].c;
    }
  };
  const paramName = p => p.name[0] === '#' ? 't' + p.name.slice(1) : 'v_' + p.name;

  const invokeArgs = (f, v) => {
    const pre = [], args = [];
    let j = 0;
    for (const p of f.params) {
      if (p.name === '#env') { args.push(v.env); continue; }
      if (p.name === '#this') { args.push(v.thisv); continue; }
      if (p.name === '#newtarget') { args.push(v.newtv); continue; }
      if (p.name === '#callee') { args.push(v.callee); continue; }
      if (p.name === '#allargs') {
        pre.push(`u32 _aa = porf_arr_new(${v.argc}, ${v.argc} > 4 ? ${v.argc} : 4);`);
        pre.push(`for (i32 _k = 0; _k < ${v.argc}; _k++) porf_arr_set(_aa, (u32)_k, porf_unpack(${v.argv}[_k]));`);
        args.push(`porf_box((f64)_aa, ${TYPES.array})`);
        continue;
      }
      if (p.name === '#rest') {
        // pack remaining argv into an array
        pre.push(`u32 _rest = porf_arr_new(0, ${v.argc} > ${j} ? ${v.argc} - ${j} : 4);`);
        pre.push(`for (i32 _k = ${j}; _k < ${v.argc}; _k++) (void)porf_arr_push(_rest, porf_unpack(${v.argv}[_k]));`);
        args.push(`porf_box((f64)_rest, ${TYPES.array})`);
        continue;
      }
      const src = v.arg(j);
      if (p.type === C.f64) args.push(`(${src}).val`);
        else if (p.type === C.i64 || p.type === C.u64) args.push(`(i64)(${src}).val`);
        else if (p.type === C.i32 || p.type === C.u32 || p.type === C.ptr) args.push(`(i32)(${src}).val`);
        else args.push(src);
      j++;
    }
    return { pre, args };
  };

  const zeroOf = t => t === C.jsval ? ' = JV_UNDEFINED' : ' = 0';
  const renderCoroutine = f => {
    emit(`${written(f.retType)} ${fnSym(f)}(porf_coro_call* porf_fr) {\n`);
    for (const p of f.params) emit(`  ${written(p.type)} ${paramName(p)}${zeroOf(p.type)};\n`);
    const { pre, args } = invokeArgs(f, { env: 'porf_fr->env', thisv: 'porf_fr->thisv', newtv: 'porf_fr->newtv', callee: 'porf_fr->callee', argc: 'porf_fr->argc', argv: 'porf_coro_argv(porf_fr)',
      arg: j => `porf_unpack(porf_fr->argc > ${j} ? porf_coro_argv(porf_fr)[${j}] : JV_UNDEFINED_BITS)` });
    emit(`  if (porf_fr->resume == 0) {\n`);
    for (const x of pre) emit(`    ${x}\n`);
    f.params.forEach((p, i) => emit(`    ${paramName(p)} = ${args[i]};\n`));
    emit('  }\n');
    for (const x of f.body) emit(resolve(x.text) + '\n');
    emit('}\n\n');
  };

  // functions a cycle of direct calls comes back to
  const closing = new Set(), calling = new Set();
  {
    const callees = f => {
      const out = [];
      for (const { text } of f.body) {
        if (text.includes('porf_call')) calling.add(f.index);
        if (text.includes('\x01F')) for (const [ , n ] of text.matchAll(/\x01F(\d+)\x01/g)) out.push(+n);
      }
      if (out.length) calling.add(f.index);
      return out;
    };
    const state = [];
    for (const root of linkFuncs) {
      if (state[root.index]) continue;
      state[root.index] = 1;
      const work = [ [ root, callees(root), 0 ] ];
      while (work.length) {
        const top = work.at(-1), n = top[1][top[2]++];
        if (n === undefined) { state[top[0].index] = 2; work.pop(); continue; }
        if (state[n] === 1) closing.add(n);
        if (state[n]) continue;
        const f = funcs[n];
        state[n] = 1;
        work.push([ f, callees(f), 0 ]);
      }
    }
  }
  // split: output per function
  const fnParts = [];
  const renderFunc = f => {
    if (split) cur = fnParts[f.index] = newParts(true);
    if (needsCoro(f)) return renderCoroutine(f);
    const params = f.params.map(p => `${written(p.type)} ${paramName(p)}`).join(', ');
    emit(`${closing.has(f.index) ? 'PORF_ROUND ' : ''}${f.huge ? 'PORF_HUGE ' : f.once ? 'PORF_STARTUP ' : f.cold ? 'PORF_COLD ' : NEVER_INLINE.has(f.name) ? 'PORF_NOINLINE ' : ALWAYS_INLINE.has(f.name) ? '__attribute__((always_inline)) ' : ''}PORF_CC ${written(f.retType)} ${fnSym(f)}(${params || 'void'}) {\n`);
    if (closing.has(f.index)) emit('  PORF_STACK();\n');
    for (const x of f.body) emit(resolve(x.text) + '\n');
    emit(`}\n\n`);
  };

  // runtime prelude: porf.h + porf_runtime.c in split mode
  const runtimeRefs = promiseResolveFunc ? [ promiseResolveFunc ] : [];
  const runtimeSyms = {};
  for (const [ key, name ] of Object.entries(RUNTIME_BUILTINS)) {
    const f = funcByName.get(name);
    if (!f) continue;
    runtimeRefs.push(f);
    runtimeSyms[key] = fnSym(f);
  }
  const preludeOf = () => {
    const prelude = [ RUNTIME_HEAD(prefs, bigints, runtimeSyms) ];
    prelude.push('#include <math.h>\n');
    if (usesCoro) prelude.push(CORO_RUNTIME());
    return prelude;
  };

  const proto = f => `${closing.has(f.index) && !needsCoro(f) ? 'PORF_ROUND ' : ''}${needsCoro(f) ? '' : 'PORF_CC '}${written(f.retType)} ${fnSym(f)}(${needsCoro(f) ? 'porf_coro_call*' : f.params.map(p => written(p.type)).join(', ') || 'void'});\n`;
  const guard = f => {
    if (!guarded(f)) return '';
    const names = f.params.map(paramName);
    return `static inline __attribute__((always_inline)) PORF_CC ${written(f.retType)} guard_${fnSym(f)}(${f.params.map((p, i) => `${written(p.type)} ${names[i]}`).join(', ') || 'void'}) {\n${f.guard.body.map(x => resolve(x.text) + '\n').join('')}  ${f.retType === C.none ? '' : 'return '}${fnSym(f)}(${names.join(', ')});\n}\n`;
  };
  const linkProtosOf = () => {
    const linkProtos = [
      `${st}jsval porf_call_dynamic(jsval fn, jsval thisv, jsval newtv, i32 argc, jsbits* argv);\n`,
      `${st}jsval porf_call_dynamic_arr(jsval fn, jsval thisv, jsval newtv, jsval arr);\n`
    ];
    linkProtos.push(`typedef PORF_CC jsval (*porf_thk_t)(${dynThunkParams});\n`, dynTableDecls());
    for (let n = 0; n <= DYN_REGS; n++) linkProtos.push(`${split ? '' : 'static inline '}PORF_CC jsval porf_call${n}(${dynCallParams(n)});\n`);
    if (usesSyncAsync) linkProtos.push(`${st}jsval porf_async_call_sync(u32 idx, jsval callee, u32 env, jsval thisv, jsval newtv, i32 argc, jsbits* argv);\n`);
    if (usesCoro) {
      // coroutine entry points called from user code / builtins above their definitions
      linkProtos.push(`${st}jsval porf_coro_start(u8 flags, u32 idx, jsval callee, u32 env, jsval thisv, jsval newtv, i32 argc, jsbits* argv);\n`);
      linkProtos.push(`${st}i32 __Porffor_coroutine_resume(jsval gen, jsval value, i32 mode);\n`);
      linkProtos.push(`${st}jsval __Porffor_coroutine_value(jsval gen);\n`);
      linkProtos.push(`${st}i32 __Porffor_coroutine_raw(jsval gen);\n`);
      linkProtos.push(`${st}i32 __Porffor_coroutine_awaiting(jsval gen);\n`);
      linkProtos.push(`${st}void __Porffor_coroutine_setRaw(i32 raw);\n`);
      linkProtos.push(`${st}jsval __Porffor_coroutine_callee(jsval gen);\n`);
    }
    return linkProtos;
  };

  const returnBoxed = (f, call) =>
    f.retType === C.none ? `${call}; return JV_UNDEFINED;` :
    f.retType === C.f64 ? `return porf_box_num(${call});` :
    f.retType === C.jsval ? `return ${call};` :
    `return porf_box_num((f64)${call});`;

  // adapt a uniform dynamic-call ABI to f's signature
  const dynInvokeCall = (f, v, sym = fnSym(f)) => {
    const { pre, args } = invokeArgs(f, v);
    const ret = returnBoxed(f, `${sym}(${args.join(', ')})`);
    return pre.length ? `{ ${pre.join(' ')} ${ret} }` : ret;
  };

  // dynamic call thunks: slow path, trap, then one per function
  const regsVoid = dynRegs().map((_, j) => `(void)a${j};`).join(' ');
  const thunkBase = () => `${st}PORF_THK_ATTR PORF_CC jsval porf_thk_slow(${dynThunkParams}) {
  jsbits argv[${DYN_REGS}] = { ${dynRegs().map((_, j) => `porf_pack(a${j})`).join(', ')} };
  return porf_call_dynamic(porf_box((f64)(u32)ra, ${TYPES.function}), thisv, JV_UNDEFINED, (i32)(ra >> 32), argv);
}
${st}PORF_THK_ATTR PORF_CC jsval porf_thk_bad(${dynThunkParams}) {
  (void)ra; (void)thisv; ${regsVoid}
  porf_unreachable("uncompiled function");
  return JV_UNDEFINED;
}
`;
  const thunkName = (f, i) => dynRegThunk(f) ? `porf_thk_${i}` : f.indirect || needsCoro(f) || isSyncAsync(f) ? 'porf_thk_slow' : 'porf_thk_bad';
  const thunkText = (f, i) => `${st}PORF_THK_ATTR PORF_CC jsval porf_thk_${i}(${dynThunkParams}) { (void)ra; (void)thisv; ${regsVoid} ${calling.has(f.index) ? 'PORF_STACK(); ' : ''}${dynInvokeCall(f, {
    env: '(*(u32*)(MEM + (u32)ra + 4))',
    thisv: 'thisv',
    callee: `porf_box((f64)(u32)ra, ${TYPES.function})`,
    newtv: 'JV_UNDEFINED',
    arg: j => j < DYN_REGS ? `a${j}` : 'JV_UNDEFINED'
  })} }\n`;

  // raw c may call the link prototypes
  const typedHead = typed.text(dataOffsets, split);
  const rawHead = (prefs.rawHead ? prefs.rawHead + '\n' : '') + typedHead;
  const kindStructs = ids => ids.map(x => `struct G${x} { ${typed.kinds.get(x)} v; };\n`).join('');
  const typedParts = body => {
    const makers = new Set(), kinds = new Set();
    for (const [ x ] of body.matchAll(/\bnew\d+_\w*(?=\()/g)) if (typed.makers.has(x)) makers.add(x);
    const made = [ ...makers ].sort().map(x => typed.makers.get(x)).join('');
    for (const x of [ made, body ]) for (const [ , g ] of x.matchAll(/\bG(\d+)\b/g)) kinds.add(+g);
    return kindStructs([ ...kinds ].filter(x => typed.kinds.has(x)).sort((a, b) => a - b)) + made;
  };

  // split builds: raw c including big library headers gets its own header, only for units using it
  const LIBS = [
    [ /#\s*include\s*<openssl\//, /\b(?:EVP|SSL|BIO|X509|ERR|RAND|PEM|OSSL|OPENSSL|EC|BN|RSA|HMAC|CRYPTO|ASN1|DH|DSA|OBJ|PKCS\d*|ENGINE|TLS|DTLS)_|\bSSL\b|\bBIO\b|\bX509\b|\bEVP\b/ ],
    [ /#\s*include\s*<uv\.h>/, /\buv_|\bUV_/ ],
    [ /#\s*include\s*<(?:zlib\.h|brotli\/|zstd)/, /\bz_stream|\b(?:deflate|inflate|crc32|adler32)\w*\s*\(|\bZ_[A-Z]|\bBrotli|\bBROTLI_|\bZSTD_/ ],
    [ /#\s*include\s*<ada_c\.h>/, /\bada_/ ]
  ];
  let feats = null;
  if (split && prefs.rawHeadBlocks?.length > 1) {
    const all = prefs.rawHeadBlocks.map((b, i) => {
      const rt = splitRuntime(b + '\n');
      const lib = LIBS.find(([ inc ]) => inc.test(b));
      return { i, b, unit: prefs.rawHeadUnits?.[i] ?? null, ...rt, names: declaredNames(rt.header), heavy: !!lib, api: lib?.[1] ?? null, name: `porf_h${i}.h` };
    });
    let words = null, wordsOf = null;
    const refs = (text, f) => {
      if (wordsOf !== text) { wordsOf = text; words = new Set(text.match(/\w+/g)); }
      for (const n of f.names) if (words.has(n)) return true;
      return false;
    };
    // so do blocks using one of those
    for (let changed = true; changed;) {
      changed = false;
      for (const f of all) if (!f.heavy && all.some(d => d.heavy && d.i < f.i && refs(f.b, d))) { f.heavy = true; changed = true; }
    }
    if (all.some(f => f.heavy)) feats = all;
    if (feats) for (const f of feats) f.deps = f.heavy ? feats.filter(d => d.heavy && d.i < f.i && (refs(f.b, d) || (d.api && d.api.test(f.b)))) : [];
    if (feats) feats.uses = (text, u, f) => f.unit === u || refs(text, f) || (f.api && f.api.test(text));
  }
  const featIncludes = (text, u) => {
    if (!feats) return '';
    const need = new Set();
    const add = f => { if (need.has(f)) return; for (const d of f.deps) add(d); need.add(f); };
    for (const f of feats) if (f.heavy && feats.uses(text, u, f)) add(f);
    return feats.filter(f => need.has(f)).map(f => `#include "${f.name}"\n`).join('');
  };

  const unitText = (u, parts) => {
    const text = [ UNIT_HEAD ];
    // rendered first: their tests add to what the unit references
    const protos = [ ...parts.refs ].sort((a, b) => linkIdx[a.index] - linkIdx[b.index]);
    cur = parts;
    const tests = protos.map(guard);
    for (const x of Object.keys(parts.fnbases).sort()) text.push(`PORF_HIDDEN extern const u32 porf_fnbase_${x};\n`);
    for (const g of Object.keys(parts.variables).map(n => variables[n]).sort((a, b) => a.c < b.c ? -1 : 1)) text.push(`PORF_HIDDEN extern ${written(g.type)} ${g.c};\n`);
    for (const f of protos) text.push(parts.copies?.[f.index] ? 'inline ' + proto(f) : proto(f));
    for (const x of tests) text.push(x);
    text.push('\n');
    if (parts.link) text.push(link.join(''));
    const out = text.concat(parts.chunks, parts.out).join('');
    const at = out.indexOf('#include "porf.h"\n') + '#include "porf.h"\n'.length;
    return out.slice(0, at) + (feats ? featIncludes(parts.raw?.join('\n') ?? '', u) : '') + typedParts(out) + out.slice(at);
  };

  const fnSize = f => fnParts[f.index].chunks[0].length;
  const inlinable = f => fnParts[f.index] && !needsCoro(f) && !NEVER_INLINE.has(f.name) && !runtimeRefs.includes(f) &&
    (ALWAYS_INLINE.has(f.name) || fnSize(f) <= INLINE_BYTES);

  // split a unit into files of about maxBytes: cluster functions with their callees, smallest first,
  // then give each file c99 inline copies of small callees from other files
  const splitUnit = (u, maxBytes) => {
    const total = funcsByUnit.get(u).reduce((n, f) => n + fnSize(f), 0);
    const count = Math.max(1, Math.ceil(total / maxBytes));
    const homes = Array.from({ length: count }, () => ({ funcs: [], size: 0 }));
    if (count === 1) homes[0].funcs = funcsByUnit.get(u);
      else {
        const unitFuncs = [ ...funcsByUnit.get(u) ].sort((a, b) => String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : a.index - b.index);

        // union-find by function index
        const root = [], size = [];
        for (const f of unitFuncs) {
          root[f.index] = f.index;
          size[f.index] = fnSize(f);
        }
        const find = i => {
          while (root[i] !== i) i = root[i] = root[root[i]];
          return i;
        };

        const edges = [];
        for (const f of unitFuncs) {
          for (const g of fnParts[f.index].refs) {
            if (g !== f && unitOf(g) === u) edges.push([ f, g, inlinable(g) ? fnSize(g) : INLINE_BYTES + fnSize(g) ]);
          }
        }
        edges.sort((a, b) => a[2] - b[2]);
        for (const [ f, g ] of edges) {
          const a = find(f.index), b = find(g.index);
          if (a === b || size[a] + size[b] > maxBytes) continue;
          root[b] = a;
          size[a] += size[b];
        }

        const clusters = [], roots = [];
        for (const f of unitFuncs) {
          const r = find(f.index);
          if (!clusters[r]) {
            clusters[r] = [];
            roots.push(r);
          }
          clusters[r].push(f);
        }
        for (const r of roots.sort((a, b) => size[b] - size[a])) {
          const home = homes.reduce((min, x) => x.size < min.size ? x : min);
          home.funcs.push(...clusters[r]);
          home.size += size[r];
        }
      }

    return homes.filter(home => home.funcs.length > 0).map(home => {
      const parts = newParts();
      parts.copies = [];
      const own = [];
      for (const f of home.funcs) own[f.index] = true;
      const add = f => {
        const p = fnParts[f.index];
        if (!own[f.index]) parts.chunks.push('inline ');
        parts.chunks.push(p.chunks[0]);
        if (p.raw) (parts.raw ??= []).push(...p.raw);
        Object.assign(parts.variables, p.variables);
        Object.assign(parts.fnbases, p.fnbases);
        for (const g of p.refs) {
          refer(parts, g);
          if (count > 1 && !own[g.index] && !parts.copies[g.index] && unitOf(g) === u && inlinable(g)) {
            parts.copies[g.index] = true;
            add(g);
          }
        }
      };
      for (const f of home.funcs.sort((a, b) => linkIdx[a.index] - linkIdx[b.index])) add(f);
      return parts;
    });
  };

  // parts: left out when nothing gets to them
  const headFiles = (prelude, linkProtos, users = null, parts = []) => {
    const rt = splitRuntime(prelude.join('') + '\n// @file lib\n' + (feats ? feats.filter(f => !f.heavy).map(f => f.b + '\n').join('') + typedHead : rawHead));
    const heavy = feats?.filter(f => f.heavy) ?? [], matching = (typed.matchers ?? []).map(splitRuntime);
    if (users) parts = rt.keep([ ...outside, ...users.map(x => x.c), ...matching.map(x => x.header + x.impl), ...heavy.map(f => f.header + f.impl) ], parts);
    // hidden: addressed without going through the GOT
    const header = `#ifdef __clang__\n#pragma clang diagnostic ignored "-Wstatic-in-inline"\n#endif\n#ifdef __TINYC__\n#define PORF_HIDDEN\n#else\n#define PORF_HIDDEN __attribute__((visibility("hidden")))\n#endif\n` + rt.header +
      `PORF_HIDDEN extern const u8 porf_fnflags[];\n${usesSyncAsync ? 'PORF_HIDDEN extern const u8 porf_fnneeds_coro[];\n' : ''}PORF_HIDDEN extern const u16 porf_fnlen[];\nPORF_HIDDEN extern const u32 porf_fnname[];\n` +
      linkProtos.join('');
    // take long to compile, so they get files of their own
    const matchers = [];
    let matcherProtos = '';
    for (const r of matching) {
      matcherProtos += r.header;
      if (matchers.length && matchers.at(-1).length + r.impl.length < MATCHER_BYTES) matchers[matchers.length - 1] += r.impl; else matchers.push(r.impl);
    }
    const includes = list => list.map(f => `#include "${f.name}"\n`).join('');
    // headers first, a changed one makes later units stale
    return [
      { name: 'porf.h', c: `#ifndef PORF_H\n#define PORF_H\n${header}${matcherProtos}#endif\n` },
      ...heavy.map(f => ({ name: f.name, c: `#ifndef PORF_H${f.i}\n#define PORF_H${f.i}\n${includes(f.deps)}${f.header}\n#endif\n` })),
      ...rt.files().map(([ name, c ]) => ({ name: `porf_runtime${name && '_' + name}.c`, c: (name === 'gc' ? '#include "porf.h"\n' : UNIT_HEAD) + (name === 'lib' ? includes(heavy) : '') + runtimeRefs.map(proto).join('') + c + (name === 'lib' ? heavy.map(f => f.impl).join('') : '') })),
      ...parts,
      ...matchers.map((c, i) => ({ name: `porf_matchers.${i}.c`, c: UNIT_HEAD + c }))
    ];
  };
  const unitNames = new Map((units ?? []).map(x => [ x.id, x.name ]));
  const unitName = u => {
    const name = unitNames.get(u);
    // file names max out at 255 bytes, the id keeps it unique
    return name ? name.replace(/^[/]/, '').replace(/[^\w.-]/g, '_').slice(-200) + '.' + u + '.c' : `porf_${u}.c`;
  };
  const renderUnit = u => {
    const groups = funcsByUnit.has(u) ? splitUnit(u, SPLIT_BYTES) : [];
    // main's first file also has the link tables
    if (u === 'main') {
      const parts = groups[0] ??= newParts();
      const extra = unitParts.main ?? newParts();
      parts.link = true;
      parts.chunks.push(...extra.chunks, extra.out.join(''));
      if (extra.raw) (parts.raw ??= []).push(...extra.raw);
      for (const f of extra.refs) refer(parts, f);
      Object.assign(parts.variables, extra.variables);
      Object.assign(parts.fnbases, extra.fnbases);
    }
    groups.forEach((group, i) => addFile({ name: unitName(u).replace(/\.c$/, groups.length > 1 ? `.${i}.c` : '.c'), c: unitText(u, group) }));
    // nothing else reads this unit's text
    for (const f of funcsByUnit.get(u) ?? []) fnParts[f.index] = null;
  };

  // thunks get files, so main need not be waited for
  const streaming = split && linkFuncs.length >= STREAM_FUNCS, splitThunks = streaming;
  const files = [];
  const addFile = x => {
    files.push(x);
    onFile?.(x);
  };
  if (streaming) for (const x of headFiles(preludeOf(), linkProtosOf())) addFile(x);
  if (splitThunks) {
    let parts = null, count = 0;
    const flush = () => {
      addFile({ name: `porf_thunks.${count++}.c`, c: unitText('thunks', parts) });
      parts = null;
    };
    const add = (text, f) => {
      parts ??= Object.assign(newParts(), { size: 0 });
      parts.chunks.push(text);
      if (f) refer(parts, f);
      if ((parts.size += text.length) >= SPLIT_BYTES) flush();
    };
    add(thunkBase());
    for (let i = 0; i < linkFuncs.length; i++) if (dynRegThunk(linkFuncs[i])) add(thunkText(linkFuncs[i], i), linkFuncs[i]);
    if (parts) flush();
  }

  const renderFuncs = () => {
    for (let i = 0; i < linkFuncs.length; i++) {
      const f = linkFuncs[i];
      renderFunc(f);
      f.body = null;
      if (!split) continue;
      // one string per function, so its small pieces die young
      const p = fnParts[f.index];
      p.chunks = [ p.chunks.concat(p.out).join('') ];
      p.out = null;
      // last function of the unit
      const u = unitOf(f);
      if (u !== 'main' && (i + 1 === linkFuncs.length || unitOf(linkFuncs[i + 1]) !== u)) renderUnit(u);
    }
  };
  if (split) renderFuncs();

  const text = [];
  const write = onWrite ?? (s => text.push(s));
  if (!split) for (const x of preludeOf()) write(x);

  // link unit head: static data image, globals, gc roots, per-function tables
  const link = split ? [] : { push: write };
  if (data.length > 0 || fnNameSegs.length > 0) {
    // static data is constant bytes at fixed offsets: one contiguous image (holes stay
    // zero) init'd by a single memcpy, emitted as string literals (~1 char per ascii byte)
    const imageBase = 16;
    let image = new Uint8Array(imageEnd - imageBase);
    const writeBytes = (off, bytes) => {
      if (bytes instanceof Uint8Array) { image.set(bytes, off - imageBase); return; }
      off -= imageBase;
      for (let k = 0; k < bytes.length; k++) image[off + k] = bytes[k];
    };
    const writeU32 = (off, v) => writeBytes(off, [ v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff ]);
    const writeU64 = (off, bits) => {
      off -= imageBase;
      for (let k = 0; k < 8; k++) image[off + k] = Number((bits >> BigInt(k * 8)) & 0xFFn);
    };

    for (let i = 0; i < linkFuncs.length; i++) writeU32(fnrecOff[i], i);
    for (const { off, bytes } of fnNameSegs) writeBytes(off, bytes);
    fnNameSegs.length = 0;
    for (let i = 0; i < data.length; i++) {
      if (zeroed[i]) continue;
      const seg = data[i];
      const off = dataOffsets[i];
      if (seg.staticArray) {
        const items = seg.staticArray;
        writeU32(off, items.length);
        writeU32(off + 4, off + 16);
        writeU32(off + 8, items.length);
        for (let j = 0; j < items.length; j++) {
          const it = items[j];
          const dst = off + 16 + j * 8;
          if (it.num !== undefined) {
            if (it.num === 0 && 1 / it.num === Infinity) writeU64(dst, JV_ZERO_BITS);
              else writeBytes(dst, ieee754_binary64(it.num));
          } else if (it.str !== undefined) {
            writeU64(dst, jvConstBits(it.jvType ?? TYPES.bytestring, dataOffsets[it.str]));
          } else if (it.arr !== undefined) {
            writeU64(dst, jvConstBits(TYPES.array, dataOffsets[it.arr]));
          } else if (it.hole) {
            writeU64(dst, 0n);
          } else {
            writeU64(dst, jvConstBits(it.jvType, it.payload));
          }
        }
        continue;
      }
      writeBytes(off, seg);
      // [ at, type, segment, record?, plus ]: an address, or a value of a type with it
      for (const [ at, type, to, rec, plus = 0 ] of seg.relocs ?? []) {
        const p = (rec ? fnrecOff[linkIdx[to]] : dataOffsets[to]) + plus;
        if (type === 0) writeU32(off + at, p);
          else writeU64(off + at, jvConstBits(type, p));
      }
    }
    data.length = 0;

    // the arena starts zeroed: long zero runs (inline cache slots) are left out of the image
    const runs = [];
    for (let i = 0; i < image.length;) {
      while (i < image.length && image[i] === 0) i++;
      if (i === image.length) break;
      let end = i, zeros = 0;
      for (; end < image.length && zeros < 256; end++) zeros = image[end] === 0 ? zeros + 1 : 0;
      runs.push([ i, end - zeros ]);
      i = end;
    }
    let blobLen = runs.reduce((acc, [ start, end ]) => acc + end - start, 0);
    let blob = new Uint8Array(blobLen);
    for (let i = 0, at = 0; i < runs.length; i++) {
      blob.set(image.subarray(runs[i][0], runs[i][1]), at);
      at += runs[i][1] - runs[i][0];
    }
    const runsTable = `static const u32 porf_data_runs[] = { ${runs.map(([ start, end ]) => `${imageBase + start}u, ${end - start}u`).join(', ')} };\n`;
    const scatter = `  for (u32 i = 0; i < ${runs.length * 2}u; i += 2) {\n    memcpy(MEM + porf_data_runs[i], src, porf_data_runs[i + 1]);\n    src += porf_data_runs[i + 1];\n  }\n`;
    let init = runsTable + `static void porf_data_init(void) {\n  const u8* src = porf_data;\n${scatter}}\n\n`;
    // big images (embedded files) keep their non-zero 16KB pages, mapped from the binary so unwritten ones stay shared
    let align = '';
    const P = 16384, full = Math.floor(imageEnd / P), pageRuns = [];
    if (image.length >= 65536) {
      for (let pg = 1; pg < full; pg++) {
        if (image.subarray(pg * P - imageBase, (pg + 1) * P - imageBase).every(b => b === 0)) continue;
        if (pageRuns.length > 0 && pageRuns.at(-1)[0] + pageRuns.at(-1)[1] === pg) pageRuns.at(-1)[1]++;
          else pageRuns.push([ pg, 1 ]);
      }
    }
    const pages = pageRuns.reduce((acc, [ , n ]) => acc + n, 0);
    if (!prefs.compressData && pages > 0 && pages * P <= blobLen * 1.25) {
      const tail = imageEnd - full * P;
      blob = new Uint8Array((1 + pages) * P + tail);
      blob.set(image.subarray(0, P - imageBase), imageBase);
      let next = 1;
      for (const run of pageRuns) {
        blob.set(image.subarray(run[0] * P - imageBase, (run[0] + run[1]) * P - imageBase), next * P);
        run.push(next);
        next += run[1];
      }
      blob.set(image.subarray(full * P - imageBase), next * P);
      blobLen = blob.length;
      align = ' __attribute__((aligned(16384)))';
      init = DATA_MAP + `static const u32 porf_data_pages[] = { ${pageRuns.map(([ pg, n, b ]) => `${pg * P}u, ${b * P}u, ${n * P}u`).join(', ')} };\n` +
        `static void porf_data_init(void) {\n  memcpy(MEM + ${imageBase}, porf_data + ${imageBase}, ${P - imageBase}u);\n  memcpy(MEM + ${full * P}u, porf_data + ${next * P}u, ${tail}u);\n` +
        `  off_t off;\n  const int fd = porf_data_file(&off);\n  for (u32 i = 0; i < ${pageRuns.length * 3}u; i += 3) {\n` +
        `    const u32 mem = porf_data_pages[i], at = porf_data_pages[i + 1], len = porf_data_pages[i + 2];\n` +
        `    if (fd < 0 || mmap(MEM + mem, len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_FIXED, fd, off + at) == MAP_FAILED) memcpy(MEM + mem, porf_data + at, len);\n` +
        `  }\n  if (fd >= 0) close(fd);\n}\n\n`;
    } else if (prefs.compressData && blobLen > 0) {
      // the runs compress, then decode aside and spread out, never touching the zeros between them
      const compressed = lz4Compress(blob);
      if (compressed.len < blobLen) {
        init = LZ4_DECODE + runsTable + `static void porf_data_init(void) {\n  u8* const runs = mmap(NULL, ${blobLen}u, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);\n  porf_lz4_decode(porf_data, ${compressed.len}u, runs);\n  const u8* src = runs;\n${scatter}  munmap(runs, ${blobLen}u);\n}\n\n`;
        blob = compressed.out;
        blobLen = compressed.len;
      }
    }
    image = null;

    // printable ascii stays literal (except " \ ?, dodging trigraphs), the rest fixed-width
    // octal so a following digit can't extend the escape
    const esc = [];
    for (let b = 0; b < 256; b++) {
      esc.push(b >= 0x20 && b <= 0x7e && b !== 0x22 && b !== 0x3f && b !== 0x5c ?
        String.fromCharCode(b) : '\\' + b.toString(8).padStart(3, '0'));
    }

    link.push(`static const u8 porf_data[]${align} =\n`);
    let parts = [], len = 0, sep = '"';
    for (let i = 0; i < blobLen; i++) {
      const e = esc[blob[i]];
      parts.push(e);
      len += e.length;
      if (len >= 4000) {
        link.push(sep + parts.join('') + '"');
        sep = '\n"';
        parts = [];
        len = 0;
      }
    }
    if (parts.length > 0 || blobLen === 0) link.push(sep + parts.join('') + '"');
    blob = null;
    link.push(`;\n${init}`);
  } else {
    link.push('static void porf_data_init(void) {}\n\n');
  }

  const linkProtos = linkProtosOf();
  if (!split) {
    for (const f of linkFuncs) link.push(proto(f));
    for (const x of linkProtos) link.push(x);
  }

  // module globals (top-level JS bindings)
  for (const g of variables) link.push(`${st}${written(g.type)} ${g.c}${g.type === C.jsval ? ` = {0.0, ${TYPES.undefined}}` : ''};\n`);
  link.push('\n');
  let collected = null;
  if (gcEnabled) {
    const out = [];
    const markGlobalRootLines = [];
    // long runs of root visits are slow to compile, so loop over them in order
    const roots = [];
    const flushRoots = () => {
      if (roots.length >= 128) {
        markGlobalRootLines.push(`  {
    static const jsval* const porf_root_addrs[] = { &${roots.join(', &')} };
    for (u32 i = 0; i < ${roots.length}u; i++) porf_gc_mark_js(porf_root_addrs[i]->val, porf_root_addrs[i]->type);
  }`);
      } else {
        for (const name of roots) markGlobalRootLines.push(`  porf_gc_mark_js(${name}.val, ${name}.type);`);
      }
      roots.length = 0;
    };
    const markGlobalRawLines = [];
    const markUnderlyingLines = [], compactUnderlyingLines = [];
    for (const g of variables) {
      const name = g.c;
      if (g.type === C.jsval) roots.push(name);
      else if (g.type === C.ptr || (g.type === C.i32 && /(?:underlyingStore|underlyingBuckets|shapeTable|shapeHash|icMega|keyCache|__Porffor_json_buf|__Porffor_json_next|__Porffor_regex_cache)$/.test(g.name))) {
        if (g.name.endsWith('underlyingStore')) {
          const buckets = variableNamed(g.name.replace(/underlyingStore$/, 'underlyingBuckets'));
          const bucketsCap = variableNamed(g.name.replace(/underlyingStore$/, 'underlyingBucketsCap'));
          markUnderlyingLines.push(`  changed |= porf_gc_mark_underlying_store((i32)${name});`);
          compactUnderlyingLines.push(`  if (porf_gc_compact_underlying_store((i32)${name})) { ${buckets} = 0; ${bucketsCap} = 0; }`);
        }
        else if (g.name.endsWith('shapeTable')) markGlobalRawLines.push(`  porf_gc_mark_shapes((i32)${name}, (i32)${variableNamed(g.name.replace(/shapeTable$/, 'shapeCount'))}, &${variableNamed(g.name.replace(/shapeTable$/, 'shapeOld'))});`);
        else if (g.name.endsWith('keyCache')) markGlobalRawLines.push(`  if (${name} != 0) { porf_gc_mark_raw((i32)${name}); porf_gc_clean_key_cache((u32*)(MEM + (u32)${name})); }`);
        else if (g.name.endsWith('__Porffor_regex_cache')) markGlobalRawLines.push(`  porf_gc_mark_regex_cache((i32)${name});`);
        else if (g.name.startsWith('getptr_')) {
          flushRoots();
          markGlobalRootLines.push(`  if (${name} != 0) porf_gc_mark_js((f64)${name}, ${TYPES.object});`);
        }
        else markGlobalRawLines.push(`  porf_gc_mark_raw((i32)${name});`);
      }
    }
    flushRoots();
    out.push(`${st}void porf_gc_mark_global_roots(void) {\n${markGlobalRootLines.join('\n') || '  (void)0;'}\n}\n\n`);
    out.push(`${st}void porf_gc_mark_global_raw_roots(void) {\n${markGlobalRawLines.join('\n') || '  (void)0;'}\n}\n\n`);
    out.push(`${st}int porf_gc_mark_underlying_stores(void) {\n  int changed = 0;\n${markUnderlyingLines.join('\n')}\n  return changed;\n}\n\n`);
    out.push(`${st}void porf_gc_compact_underlying_stores(void) {\n${compactUnderlyingLines.join('\n') || '  (void)0;'}\n}\n\n`);
    out.push(usesCoro
      ? `${st}void porf_gc_mark_coro_roots(void) {\n  for (porf_coro_call* c = porf_coro_cur; c; c = c->parent) {\n    if (c->heap) porf_gc_mark_coro(c->heap);\n      else porf_coro_gc_scan(c);\n  }\n}\n\n${st}void porf_gc_mark_coro(u32 body) {\n  if (body != 0 && porf_gc_mark_body((i32)body)) porf_coro_gc_scan((porf_coro_call*)(MEM + body));\n}\n\n${st}void porf_gc_scan_coro(i32 body) {\n  porf_coro_gc_scan((porf_coro_call*)(MEM + body));\n}\n\n`
      : `${st}void porf_gc_mark_coro_roots(void) {}\n${st}void porf_gc_mark_coro(u32 body) { (void)body; }\n${st}void porf_gc_scan_coro(i32 body) { (void)body; }\n\n`);
    if (split) {
      collected = newParts();
      collected.chunks.push(out.join(''));
      for (const g of variables) if (out.some(x => x.includes(g.c))) collected.variables[variables.indexOf(g)] = true;
    } else link.push(out.join(''));
  }

  // per-function metadata tables, emitted before bodies so __Porffor_funcLut_* can read them.
  // porf_fnflags: bits 0-2 coroutine dispatch (masked off in porf_call_dynamic), bit 3 callable,
  // bit 4 constructor, funcLut.flags is flags >> 3: callable, constructor, sloppy (8) and class (16)
  link.push(`${st}const u8 porf_fnflags[] = { ${linkFuncs.map(fnFlags).join(', ') || '0'} };\n`);
  if (usesSyncAsync) link.push(`${st}const u8 porf_fnneeds_coro[] = { ${linkFuncs.map(f => needsCoro(f) ? 1 : 0).join(', ') || '0'} };\n`);
  link.push(`${st}const u16 porf_fnlen[] = { ${linkFuncs.map(f => f.jsLength ?? 0).join(', ') || '0'} };\n`);
  link.push(`${st}const u32 porf_fnname[] = { ${fnNameOff.join(', ') || '0'} };\n`);
  link.push(`const u32 porf_static_end = ${staticEnd}u;\n`);
  link.push(`const u32 porf_num_strs = ${numStrs}u;\nconst u32 porf_char_strs = ${charStrs}u;\nconst u32 porf_stack_text = ${stackText}u;\n`);
  if (split) {
    for (const u of unitOrder) link.push(`const u32 porf_fnbase_${u} = ${fnBase[u]}u;\n`);
  }
  link.push('\n');

  const calls = newParts();
  if (split) {
    cur = calls;
    for (const f of linkFuncs) refer(cur, f);
  } else {
    write(kindStructs([ ...typed.kinds.keys() ]));
    write(rawHead);
    write([ ...typed.makers.values() ].join(''));
    for (const f of linkFuncs) write(guard(f));
    streamEmit = write;
    renderFuncs();
  }

  {
    const thkOf = linkFuncs.map(thunkName);
    if (!splitThunks) emit(thunkBase() + linkFuncs.map((f, i) => dynRegThunk(f) ? thunkText(f, i) : '').join(''));
    // offsets from the table itself need no dynamic relocations in pie
    emit(`#if PORF_THK_REL
__asm__(".pushsection .rodata.porf_thk_rel,\\"a\\"\\n.p2align 2\\n.globl " PORF_ASYM(porf_thk_rel) "\\n.hidden " PORF_ASYM(porf_thk_rel) "\\n" PORF_ASYM(porf_thk_rel) ":\\n"
${runs(thkOf).map(([ x, n ]) => `  "${n > 1 ? `.rept ${n}\\n` : ''}.long " PORF_ASYM(${x}) " - " PORF_ASYM(porf_thk_rel) "\\n${n > 1 ? '.endr\\n' : ''}"`).join('\n')}
  ".popsection\\n");
#else
${splitThunks ? [ ...new Set(thkOf) ].map(x => `PORF_CC jsval ${x}(${dynThunkParams});\n`).join('') : ''}const porf_thk_t porf_thk_ptr[] = { ${thkOf.join(', ') || 'porf_thk_bad'} };
#endif
const u32 porf_thk_count = ${linkFuncs.length}u;
`);
    // proxies and throws
    for (let n = 0; n <= DYN_REGS; n++) emit(`${st}PORF_NOINLINE jsval porf_call_nonfn${n}(${dynCallParams(n)}) {
  ${proxyCall ? `if (porf_jv_type(fn) == ${TYPES.proxy}) {
    jsbits argv[${n || 1}] = { ${n ? dynRegs(n).map((_, j) => `porf_pack(a${j})`).join(', ') : '0'} };
    return porf_call_dynamic(fn, thisv, JV_UNDEFINED, ${n}, argv);
  }` : `(void)thisv;${dynRegs(n).map((_, j) => ` (void)a${j};`).join('')}`}
  porf_throw_new(${TYPES.typeerror}, 0);
  return JV_UNDEFINED;
}
`);
    emit(dynCallDefs());
  }

  // fn values are records [fnIdx u32][env u32], funcs a thunk fully serves fall through to it
  // one case per signature, each func is called through porf_invoke_fn, slot 0 has no case
  const invokeShapes = new Map(), invokeSlot = [], invokeFn = [ '0' ], invokeShape = [ 0 ];
  for (let i = 0; i < linkFuncs.length; i++) {
    const f = linkFuncs[i];
    invokeSlot.push(0);
    if (needsCoro(f) || (!f.indirect && !isSyncAsync(f))) continue;
    if (dynRegThunk(f) && !hasParam(f, '#newtarget') && f.params.filter(p => p.name[0] !== '#').length <= DYN_REGS) continue;
    const call = dynInvokeCall(f, {
      env: 'env', thisv: 'thisv', callee: 'callee', newtv: 'newtv', argc: 'argc', argv: 'argv',
      arg: j => `porf_unpack(argc > ${j} ? argv[${j}] : JV_UNDEFINED_BITS)`
    }, `((PORF_CC ${written(f.retType)} (*)(${f.params.map(p => written(p.type)).join(', ') || 'void'}))fn)`);
    if (!invokeShapes.has(call)) invokeShapes.set(call, invokeShapes.size + 1);
    invokeSlot[i] = invokeFn.length;
    invokeFn.push(`(void*)${fnSym(f)}`);
    invokeShape.push(invokeShapes.get(call));
  }
  emit(`${st}const ${invokeFn.length > 65535 ? 'u32' : 'u16'} porf_invoke_slot[] = { ${invokeSlot.join(', ') || '0'} };\n`);
  emit(`${st}void* const porf_invoke_fn[] = { ${invokeFn.join(', ')} };\n`);
  emit(`${st}const u16 porf_invoke_shape[] = { ${invokeShape.join(', ')} };\n`);
  emit(`${st}jsval porf_invoke(u32 idx, jsval callee, u32 env, jsval thisv, jsval newtv, i32 argc, jsbits* argv) {\n`);
    emit('  (void)callee; (void)env; (void)thisv; (void)newtv; (void)argc; (void)argv;\n  PORF_STACK();\n');
    emit('  const u32 slot = porf_invoke_slot[idx];\n');
    emit('  void* const fn = porf_invoke_fn[slot];\n');
    emit('  switch (porf_invoke_shape[slot]) {\n');
    for (const [ call, shape ] of invokeShapes) emit(`    case ${shape}: ${call}\n`);
    emit('  }\n');
    emit(`  return porf_thk_of(idx)(${dynHead('(u32)callee.val', '(u32)argc', 'thisv')}, ${dynRegs().map((_, j) => `argc > ${j} ? porf_unpack(argv[${j}]) : JV_UNDEFINED`).join(', ')});\n}\n`);

    if (usesCoro) {
      emit(`${st}jsval porf_coro_dispatch(porf_coro_call* call) {\n  switch (call->idx) {\n`);
      for (let i = 0; i < linkFuncs.length; i++) {
        const f = linkFuncs[i];
        if (needsCoro(f)) emit(`    case ${i}: ${returnBoxed(f, `${fnSym(f)}(call)`)}\n`);
      }
      emit('  }\n  porf_unreachable("uncompiled coroutine");\n  return JV_UNDEFINED;\n}\n');
      emit(`${st}u32 porf_coro_frame_bytes(u32 idx) {\n  switch (idx) {\n`);
      for (let i = 0; i < linkFuncs.length; i++) {
        const f = linkFuncs[i];
        if (needsCoro(f)) emit(`    case ${i}: return ${f.coroFrame}u;\n`);
      }
      emit('  }\n  return 0;\n}\n');
    }

    if (usesCoro || usesSyncAsync) {
      emit(`
${st}jsval porf_promise_settled(jsval value, i32 state) {
  const u32 p = porf_alloc(PORF_PROMISE_SIZE, ${TYPES.promise});
  *(jsbits*)(MEM + p + PORF_PROMISE_RESULT) = porf_pack(value);
  *(u32*)(MEM + p + PORF_PROMISE_FULFILL_HEAD) = 0;
  *(u32*)(MEM + p + PORF_PROMISE_FULFILL_TAIL) = 0;
  *(u32*)(MEM + p + PORF_PROMISE_REJECT_HEAD) = 0;
  *(u32*)(MEM + p + PORF_PROMISE_REJECT_TAIL) = 0;
  *(jsbits*)(MEM + p + PORF_PROMISE_PAYLOAD) = JV_UNDEFINED_BITS;
  *(u8*)(MEM + p + PORF_PROMISE_STATE) = (u8)state;
  *(u8*)(MEM + p + PORF_PROMISE_FLAGS) = 0;
  *(u8*)(MEM + p + PORF_PROMISE_HANDLED) = 0;
  return porf_box((f64)p, ${TYPES.promise});
}

`);
    }

    if (usesSyncAsync) {
      emit(`
${st}jsval porf_async_call_sync(u32 idx, jsval callee, u32 env, jsval thisv, jsval newtv, i32 argc, jsbits* argv) {
  const i32 try_idx = porf_try_depth++;
  if (_setjmp(porf_try_ensure()[try_idx]) == 0) {
    const jsval result = porf_invoke(idx, callee, env, thisv, newtv, argc, argv);
    porf_try_depth = try_idx;
    const jsval out_promise = porf_promise_settled(JV_UNDEFINED, 0);
    ${settleAsyncResult('result', 'out_promise')}
    return out_promise;
  }

  porf_try_depth = try_idx;
  const jsval out_promise = porf_promise_settled(JV_UNDEFINED, 0);
  ${rejectAsyncResult('porf_exception', 'out_promise')}
  return out_promise;
}
`);
    }

    if (usesCoro) {
      emit(`
static void porf_promise_run_coro_reaction_coro(u32 reaction) {
  porf_coro_call* call = (porf_coro_call*)(MEM + (u32)*(u64*)(MEM + reaction + PORF_REACTION_HANDLER));
  const jsval out_promise = porf_unpack(*(jsbits*)(MEM + reaction + PORF_REACTION_OUT_PROMISE));
  const jsval value = porf_unpack(*(jsbits*)(MEM + reaction + PORF_REACTION_VALUE));
  const i32 is_throw = (i32)*(u32*)(MEM + reaction + PORF_REACTION_PAYLOAD);

  const i32 try_idx = porf_try_depth++;
  if (_setjmp(porf_try_ensure()[try_idx]) == 0) {
    const i32 done = porf_coro_call_step(call, value, is_throw);
    porf_try_depth = try_idx;
    if (done) {
      const jsval result = call->result;
      ${settleAsyncResult('result', 'out_promise')}
      return;
    }

    porf_promise_attach_coro(call->channel, call, out_promise);
    return;
  }

  porf_try_depth = try_idx;
  porf_coro_abort(call);
  ${rejectAsyncResult('porf_exception', 'out_promise')}
}

static porf_coro_call* porf_coro_unbox(jsval gen) {
  const i32 type = porf_jv_type(gen);
  if (type != ${TYPES.__porffor_generator} && type != ${TYPES.__porffor_asyncgenerator}) {
    porf_throw_new(${TYPES.typeerror}, 0);
  }
  return (porf_coro_call*)(MEM + (u32)gen.val);
}

// TS-facing coroutine mechanism (generator.ts + for-of build the iterator protocol and
// the { value, done } result on top of these). mode: 0 = next, 1 = throw the value at the
// suspend point, 2 = return (force completion with the value). returns 1 once done.
${st}i32 __Porffor_coroutine_resume(jsval gen, jsval value, i32 mode) {
  porf_coro_call* call = porf_coro_unbox(gen);
  if (mode == 2 && call->state == 2) {
    call->result = value;
    porf_coro_touch(call);
    value = PORF_CORO_RETURN;
    mode = 1;
  }
  if (call->state == 1) porf_throw_new(${TYPES.typeerror}, 0);
  if (mode != 0 ? call->state != 2 : call->state == 3) {
    porf_coro_finish(call);
    call->result = mode == 2 ? value : JV_UNDEFINED;
    porf_coro_touch(call);
    if (mode == 1) porf_throw(value);
    return 1;
  }

  // an exception escaping the body finishes it, re-raise to the caller
  const i32 try_idx = porf_try_depth++;
  if (_setjmp(porf_try_ensure()[try_idx]) == 0) {
    const i32 done = porf_coro_call_step(call, value, mode == 1);
    porf_try_depth = try_idx;
    return done;
  }

  porf_try_depth = try_idx;
  porf_coro_abort(call);
  if (porf_jv_eq(porf_exception, PORF_CORO_RETURN)) return 1;
  porf_throw(porf_exception);
}

// the value the coroutine just produced: its final return value once done, otherwise the
// most recently yielded value
${st}jsval __Porffor_coroutine_value(jsval gen) {
  porf_coro_call* call = porf_coro_unbox(gen);
  return call->state == 3 ? call->result : call->channel;
}

${st}i32 __Porffor_coroutine_raw(jsval gen) {
  return porf_coro_unbox(gen)->raw;
}

${st}i32 __Porffor_coroutine_awaiting(jsval gen) {
  return porf_coro_unbox(gen)->awaiting;
}

${st}void __Porffor_coroutine_setRaw(i32 raw) {
  porf_coro_cur->raw = raw;
}

${st}jsval __Porffor_coroutine_callee(jsval gen) {
  return porf_coro_unbox(gen)->callee;
}

${st}jsval porf_coro_start(u8 flags, u32 idx, jsval callee, u32 env, jsval thisv, jsval newtv, i32 argc, jsbits* argv) {
  PORF_STACK();
  porf_promise_run_coro_reaction_impl = porf_promise_run_coro_reaction_coro;
  const u32 frame = porf_coro_frame_bytes(idx);
  const u8 kind = flags & 7u;

  if (kind == ${GENERATOR} || kind == ${ASYNC_GENERATOR}) {
    const u32 type = kind == ${GENERATOR} ? ${TYPES.__porffor_generator}u : ${TYPES.__porffor_asyncgenerator}u;
    porf_coro_call* call = porf_coro_alloc(type, frame, argc);
    porf_coro_init(call, call->heap, frame, idx, callee, env, thisv, newtv, argc, argv);
    if (flags & ${FN_CORO_INIT}u) {
      const i32 try_idx = porf_try_depth++;
      if (_setjmp(porf_try_ensure()[try_idx]) == 0) {
        (void)porf_coro_call_step(call, JV_UNDEFINED, 0);
        porf_try_depth = try_idx;
      } else {
        porf_try_depth = try_idx;
        porf_coro_abort(call);
        porf_throw(porf_exception);
      }
    }
    return porf_box((f64)call->heap, type);
  }

  // record on the C stack until it first suspends
  const u32 bytes = PORF_CORO_BYTES(frame, argc);
  porf_coro_call* call = bytes <= 1024u ? (porf_coro_call*)__builtin_alloca(bytes) : porf_coro_alloc(PORF_GC_KIND_CORO, frame, argc);
  porf_coro_init(call, bytes <= 1024u ? 0 : call->heap, frame, idx, callee, env, thisv, newtv, argc, argv);
  const jsval out_promise = porf_promise_settled(JV_UNDEFINED, 0);
  const i32 try_idx = porf_try_depth++;
  if (_setjmp(porf_try_ensure()[try_idx]) == 0) {
    const i32 done = porf_coro_call_step(call, JV_UNDEFINED, 0);
    porf_try_depth = try_idx;
    if (done) {
      jsval result = call->result;
      ${settleAsyncResult('result', 'out_promise')}
    } else {
      porf_coro_call* heap = porf_coro_promote(call);
      porf_promise_attach_coro(heap->channel, heap, out_promise);
    }
    return out_promise;
  }

  porf_try_depth = try_idx;
  porf_coro_abort(call);
  ${rejectAsyncResult('porf_exception', 'out_promise')}
  return out_promise;
}

`);
    }
    emit(`${st}jsval porf_call_dynamic(jsval fn, jsval thisv, jsval newtv, i32 argc, jsbits* argv) {
  if (porf_jv_type(fn) != ${TYPES.function}) {
    ${proxyCall ? `// __Porffor_proxy_call(proxy, this, newTarget, ...args)
    if (porf_jv_type(fn) == ${TYPES.proxy}) {
      jsbits nargv[argc + 3];
      nargv[0] = porf_pack(fn); nargv[1] = porf_pack(thisv); nargv[2] = porf_pack(newtv);
      if (argc > 0) memcpy(nargv + 3, argv, (size_t)argc * sizeof(jsbits));
      return porf_invoke(${linkIdx[proxyCall.index]}u, JV_UNDEFINED, 0, JV_UNDEFINED, JV_UNDEFINED, argc + 3, nargv);
    }` : ''}
    porf_throw_new(${TYPES.typeerror}, 0);
  }
  const u32 rec = (u32)fn.val;
  const u32 idx = *(u32*)(MEM + rec);
  const u32 env = *(u32*)(MEM + rec + 4);
  if (idx >= ${linkFuncs.length}u) porf_unreachable("bad function index");
  const u8 flags = porf_fnflags[idx] & (7u | ${FN_CORO_INIT}u);
  const u8 kind = flags & 7u;
  if (!porf_jv_eq(newtv, JV_UNDEFINED) && kind != 0) porf_throw_new(${TYPES.typeerror}, 0);
  ${usesCoro || usesSyncAsync ? `if (kind != 0) {
    ${usesSyncAsync ? `if (kind == ${ASYNC}u && !porf_fnneeds_coro[idx]) return porf_async_call_sync(idx, fn, env, thisv, newtv, argc, argv);` : ''}
    ${usesCoro ? 'return porf_coro_start(flags, idx, fn, env, thisv, newtv, argc, argv);' : 'porf_unreachable("bad coroutine dispatch");'}
  }` : ''}
  return porf_invoke(idx, fn, env, thisv, newtv, argc, argv);
}
// spread calls use array iteration semantics: holes become present undefined values.
${st}jsval porf_call_dynamic_arr(jsval fn, jsval thisv, jsval newtv, jsval arr) {
  const u32 a = (u32)arr.val;
  const i32 argc = PORF_ARR_LEN(a);
  jsbits* argv = (jsbits*)(MEM + PORF_ARR_ENT(a));
  for (i32 i = 0; i < argc; i++) if ((argv[i] & PORF_ROPE_BITS) == PORF_ROPE_BITS) (void)porf_arr_get(a, (u32)i);
  for (i32 i = 0; i < argc; i++) {
    if (argv[i] == 0) {
      jsbits* dense = argc > 0 ? (jsbits*)malloc((size_t)argc * sizeof(jsbits)) : NULL;
      for (i32 j = 0; j < argc; j++) dense[j] = argv[j] == 0 ? JV_UNDEFINED_BITS : argv[j];
      const jsval out = porf_call_dynamic(fn, thisv, newtv, argc, dense);
      free(dense);
      return out;
    }
  }
  return porf_call_dynamic(fn, thisv, newtv, argc, argv);
}\n`);

  if (split) cur = partsOf('main');
  if (entry) {
    // units read the arena base as a constant: nothing using it shares a function with its init
    refer(cur, entry);
    emit(`PORF_NOINLINE static void porf_start(void) {\n  porf_data_init();\n  ${fnSym(entry)}();\n}\n` +
      `int main(int argc, char** argv) {\n  porf_init(argc, argv);\n  ${gcEnabled ? 'volatile int porf_stack_anchor = 0;\n  porf_c_stack_top = (void*)&porf_stack_anchor;\n  ' : ''}porf_stack_find();\n  porf_start();\n  return 0;\n}\n`);
  }

  if (!split) return text.join('');
  renderUnit('main');
  const parts = [ { name: 'porf_calls.c', c: unitText('calls', calls), defines: CALLS } ];
  if (collected) parts.push({ name: 'porf_roots.c', c: unitText('roots', collected), defines: [ 'porf_gc_mark_global_roots' ] });
  if (!streaming) files.unshift(...headFiles(preludeOf(), linkProtosOf(), files, parts));
    else parts.forEach(addFile);
  return { files };
};

// names a header declares
const declaredNames = text => {
  const names = new Set();
  const add = n => { if (n && !/^(?:void|int|char|short|long|float|double|unsigned|signed|const|static|inline|extern|struct|union|enum|typedef|return|if|else|sizeof|u8|u16|u32|u64|i32|i64|f32|f64|jsval|jsbits|size_t)$/.test(n)) names.add(n); };
  for (const m of text.matchAll(/^\s*#\s*define\s+([A-Za-z_]\w*)/gm)) add(m[1]);
  for (const m of text.matchAll(/\b(?:struct|union|enum)\s+([A-Za-z_]\w*)/g)) add(m[1]);
  for (const m of text.matchAll(/\benum\s*\w*\s*\{([^}]*)\}/g)) for (const item of m[1].split(',')) add(item.trim().match(/^[A-Za-z_]\w*/)?.[0]);
  // top-level items, without preprocessor lines and comments
  const src = text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ').replace(/^\s*#[^\n]*(?:\\\n[^\n]*)*/gm, ' ');
  let depth = 0, start = 0;
  const items = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'") { for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++; continue; }
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') {
      depth--;
      // a function body ends an item, others run to their ;
      if (c === '}' && depth === 0) {
        const item = src.slice(start, i + 1), brace = item.indexOf('{');
        if (brace !== -1 && item.slice(0, brace).includes('(') && !item.slice(0, brace).includes('=')) { items.push(item); start = i + 1; }
      }
    } else if (c === ';' && depth === 0) { items.push(src.slice(start, i + 1)); start = i + 1; }
  }
  for (let it of items) {
    it = it.trim();
    if (!it) continue;
    if (it.startsWith('typedef')) {
      const fp = it.match(/\(\s*\*\s*([A-Za-z_]\w*)\s*\)/);
      if (fp) add(fp[1]);
      else add(it.replace(/\{[\s\S]*\}/, ' ').match(/([A-Za-z_]\w*)\s*(?:\[[^\]]*\])*\s*;\s*$/)?.[1]);
      continue;
    }
    const head = it.replace(/\{[\s\S]*$/, '').replace(/=[\s\S]*$/, '');
    const fp = head.match(/\(\s*\*\s*([A-Za-z_]\w*)\s*\)\s*\(/);
    if (fp) { add(fp[1]); continue; }
    const fn = head.match(/([A-Za-z_]\w*)\s*\(/);
    if (fn) { add(fn[1]); continue; }
    for (const part of head.replace(/;\s*$/, '').split(',')) add(part.match(/([A-Za-z_]\w*)\s*(?:\[[^\]]*\])*\s*$/)?.[1]);
  }
  return [ ...names ];
};

// into header and implementation, by the @file comments
const splitRuntime = text => {
  const items = [], own = new Set();
  const n = text.length;
  let i = 0, file = '';
  const push = (h, c, name = null) => items.push({ h, c, name, file });
  while (i < n) {
    while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n')) i++;
    if (i >= n) break;
    const start = i;

    if (text[i] === '#') {
      let end = text.indexOf('\n', i);
      if (end === -1) end = n;
      while (text[end - 1] === '\\') end = text.indexOf('\n', end + 1);
      const line = text.slice(start, end);
      push(line, line, /^#\s*define\s+(\w+)/.exec(line)?.[1]);
      i = end;
      continue;
    }
    if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i), at = /^\/\/ @file ?(\w*)$/.exec(text.slice(start, end));
      if (at) file = at[1];
        else push(text.slice(start, end), null);
      i = end;
      continue;
    }

    let depth = 0, braceAt = -1, eqAt = -1, parenAt = -1;
    for (; i < n; i++) {
      const c = text[i];
      if (c === '"' || c === "'") {
        for (i++; text[i] !== c; i++) if (text[i] === '\\') i++;
        continue;
      }
      if (c === '/' && text[i + 1] === '/') { i = text.indexOf('\n', i); continue; }
      if (c === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i) + 1; continue; }
      if (depth === 0 && c === '\n' && text[i + 1] === '#') break;
      if (depth === 0 && braceAt === -1) {
        if (c === '=' && eqAt === -1 && text[i + 1] !== '=') eqAt = i;
        if (c === '(' && eqAt === -1 && parenAt === -1) parenAt = i;
      }
      if (c === '{') { if (braceAt === -1) braceAt = i; depth++; }
      else if (c === '}') {
        depth--;
        // a type or initializer runs on to its `;`, a function body ends here
        if (depth === 0 && eqAt === -1 && !/^(?:(?:static|const)\s+)*(?:typedef|struct|union|enum)\b/.test(text.slice(start, braceAt))) { i++; break; }
      }
      else if (c === ';' && depth === 0) { i++; break; }
    }
    const chunk = text.slice(start, i);
    const spec = chunk.slice(0, Math.min(...[ parenAt, eqAt, braceAt, i ].filter(x => x !== -1)) - start);
    const isType = /^(?:typedef|struct|union|enum)\b/.test(chunk);
    const isFunc = !isType && parenAt !== -1 && braceAt !== -1 && eqAt === -1;
    const isProto = !isType && parenAt !== -1 && braceAt === -1 && eqAt === -1 && !/\(\*\w+\)/.test(chunk);
    const unstatic = str => str.replace(/\bstatic\s+/, '');

    const head = chunk.slice(0, braceAt === -1 ? chunk.length : braceAt - start).replace(/__attribute__\s*\(\((?:[^()]|\([^()]*\))*\)\)/g, '');
    // macros make up names
    const name = isType || /^(?:extern\b|[A-Z_0-9]+\()/.test(chunk) ? null : (isFunc || isProto ? /(\w+)\s*\(/.exec(head) : /(\w+)\s*(?:\[[^\]]*\]\s*)*$/.exec(chunk.slice(0, (eqAt === -1 ? i - 1 : eqAt) - start)))?.[1] ?? null;
    // const tables without a size stay per unit, sizeof needs their initializer
    if (isType || /^extern\b/.test(chunk) || (!isFunc && /^static\s+const\b/.test(chunk) && /\[\]\s*$/.test(chunk.slice(0, eqAt - start)))) push(chunk, null, name);
    else if (isFunc && /\b(?:always_inline|PORF_ALWAYS_INLINE)\b/.test(chunk.slice(0, braceAt - start))) { push('static ' + unstatic(chunk), null, name); own.add(name); }
    else if (isFunc && /\binline\b/.test(spec)) {
      // c99 inline: one shared copy instead of one per unit
      push(unstatic(chunk), 'extern ' + unstatic(chunk.slice(0, braceAt - start)).trim() + ';', name);
    } else if (isFunc) push(unstatic(chunk.slice(0, braceAt - start)).trim() + ';', unstatic(chunk), name);
    else if (isProto) push(unstatic(chunk), null, name);
    else push('PORF_HIDDEN extern ' + unstatic(eqAt === -1 ? chunk.slice(0, -1) : chunk.slice(0, eqAt - start)).trim() + ';', unstatic(chunk), name);
  }
  for (const x of items) if (own.has(x.name) && !/^(static |#)/.test(x.h)) x.h = 'static ' + x.h;
  const join = list => list.map(x => x.c).filter(x => x !== null).join('\n\n') + '\n';
  return {
    items,
    get header() { return items.map(x => x.h).join('\n') + '\n'; },
    get impl() { return join(items); },
    files() {
      const out = new Map();
      for (const x of items) { if (!out.has(x.file)) out.set(x.file, []); out.get(x.file).push(x); }
      return [ ...out ].map(([ name, list ]) => [ name, join(list) ]);
    },
    keep(texts, parts) {
      const named = new Map(), used = new Set(), work = [], needed = new Set();
      for (const x of parts) for (const name of x.defines) named.set(name, [ x ]);
      for (const x of items) if (x.name !== null) { if (!named.has(x.name)) named.set(x.name, []); named.get(x.name).push(x); }
      const read = text => { for (const [ w ] of text.matchAll(/[A-Za-z_]\w*/g)) if (named.has(w) && !used.has(w)) { used.add(w); work.push(w); } };
      for (const x of texts) read(x);
      const own = x => { for (const text of [ x.h, x.c ]) if (text !== null) read(text.replace(/\/\/[^\n]*/g, '')); };
      for (const x of items) if (x.name === null || /\bconstructor\b/.test(x.c)) own(x);
      while (work.length) {
        for (const x of named.get(work.pop())) if (!x.defines) own(x); else if (!needed.has(x)) { needed.add(x); read(x.c); }
      }
      const kept = items.filter(x => x.name === null || x.h[0] === '#' || used.has(x.name));
      items.length = 0;
      for (const x of kept) items.push(x);
      return parts.filter(x => needed.has(x));
    }
  };
};

const PORF_BUMP_ALLOC = () => {
  const st = 'static ';
  const sti = 'static inline ';
  return `// fixed-address reserve; commit-on-demand; NEVER moves. 32-bit offsets.
static u32 porf_heap_base = 0;
static u32 porf_heap_cur = 0;
static u32 porf_heap_committed = 0;

static void porf_commit(u32 end) {
  if (end <= porf_heap_committed) return;
  u32 want = (end + 4096u + (1u << 20)) & ~((1u << 20) - 1);
  if (end > PORF_HEAP_LIMIT || !PORF_CAN_DECOMMIT || mprotect(MEM, want, PROT_READ | PROT_WRITE) != 0) {
    fprintf(stderr, "porffor: out of memory (commit %u)\\n", want);
    exit(1);
  }
  // strings are scanned 16 bytes at a time
  porf_heap_committed = want - 4096u;
}

static __attribute__((noinline, minsize)) void porf_arena_init(void) {
  void* got = mmap(PORF_ARENA_HINT, PORF_ARENA_RESERVE, PORF_MMAP_RESERVE_PROT,
    MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (got == MAP_FAILED) {
    fprintf(stderr, "porffor: failed to reserve arena\\n");
    exit(1);
  }
  porf_mem = (u8*)got;
#ifdef MADV_NOHUGEPAGE
  // transparent huge pages would make every touched 4K of the arena (and the gc's tables) resident 2M
  (void)madvise(got, PORF_ARENA_RESERVE, MADV_NOHUGEPAGE);
#endif
  porf_heap_base = (porf_static_end + 4095u) & ~4095u;
  porf_heap_cur = porf_heap_base + 8;
  porf_heap_committed = PORF_CAN_DECOMMIT ? 0u : (u32)PORF_ARENA_RESERVE;
  porf_commit(porf_heap_base + 65536u);
}

${st}u32 porf_alloc_slow(u32 bytes);
${sti}u32 porf_alloc(u32 bytes, u32 typeId) {
  const u32 size = (bytes + 7u) & ~7u;
  const u32 p = porf_heap_cur;
  const u32 next = p + size;
  (void)typeId;
  if (next <= porf_heap_committed) {
    porf_heap_cur = next;
    return p;
  }
  return porf_alloc_slow(size);
}
${st}u32 porf_alloc_slow(u32 size) {
  porf_commit(porf_heap_cur + size);
  const u32 p = porf_heap_cur;
  porf_heap_cur = p + size;
  return p;
}

${st}void porf_gc_barrier_impl(u32 p, i32 type) { (void)p; (void)type; }
${sti}void porf_gc_barrier_slot(u32 owner, u32 block, u32 slot) { (void)owner; (void)block; (void)slot; }
${sti}void porf_gc_entries_moved(u32 from, u32 to) { (void)from; (void)to; }
${sti}void porf_gc_values_moved(u32 owner, u32 from) { (void)owner; (void)from; }
${sti}void porf_gc_free_large(u32 body) { (void)body; }
${sti}int porf_gc_type_can_reference(i32 type) { (void)type; return 0; }
${st}i64 porf_gc_idle_due(void) { return -1; }
${st}void porf_gc_usage(f64* used, f64* total) { *used = *total = porf_heap_cur - porf_heap_base; }
${st}void porf_gc_idle(void) {}
static inline u32 porf_gc_barrier_ptr_u32(u32 p) { return p; }
static inline u32 porf_gc_barrier_ptr_i32(i32 p) { return (u32)p; }
static inline u32 porf_gc_barrier_ptr_jsval(jsval v) { return (u32)v.val; }
#define porf_gc_barrier(p, type) porf_gc_barrier_impl(_Generic((p), jsval: porf_gc_barrier_ptr_jsval, i32: porf_gc_barrier_ptr_i32, default: porf_gc_barrier_ptr_u32)(p), (type))
#define porf_gc_card_inline(p) ((void)(p))
#define porf_gc_card_fast(p) ((void)(p))
${sti}u32 porf_gc_alloc_size(u32 p, u32 req) { (void)p; return req; }
static void* porf_c_stack_top = NULL;
${st}i32 porf_gc_native_root_add(f64 value, i32 type) { (void)value; (void)type; return -1; }
${st}void porf_gc_native_root_remove(i32 slot) { (void)slot; }
${st}void porf_weak_keep(u32 ref) { (void)ref; }
${st}void porf_weak_job_end(void) {}
${st}u32 porf_finalization_take(void) { return 0; }
${st}void porf_gc_collect(int minor) { (void)minor; }
// the record of the last finished for of over a set or map, for the next one
${st}u32 porf_iter_spare = 0;
// what is kept without being a root is as old as this
static u32 porf_gc_count = 0;

`;
};

const PORF_GC_ALLOC = () => {
  const st = 'static ';
  const sti = 'static inline ';

  // size is implicit from the page so objects need no headers
  const classes = [];
  for (let s = 16; s <= 256; s += 16) classes.push(s);
  for (let s = 288; s <= 512; s += 32) classes.push(s);
  for (let s = 576; s <= 1024; s += 64) classes.push(s);
  for (let s = 1152; s <= 2048; s += 128) classes.push(s);
  for (let s = 2304; s <= 4096; s += 256) classes.push(s);
  for (let s = 4608; s <= 8192; s += 512) classes.push(s);
  const lut = [];
  let ci = 0;
  for (let g = 0; g <= 1024; g++) {
    while (classes[ci] < g * 8) ci++;
    lut.push(ci);
  }
  // use multi-page chunks when they reduce tail waste
  const chunkPages = classes.map(c => {
    let best = 1, bw = (8192 - Math.floor(8192 / c) * c) / 8192;
    for (let n = 2; n <= 6; n++) {
      const waste = (n * 8192 - Math.floor(n * 8192 / c) * c) / (n * 8192);
      if (waste < bw - 0.005) { bw = waste; best = n; }
    }
    return best;
  });
  const wordMasks = [], wordMaskAt = [];
  for (let i = 0; i < classes.length; i++) {
    const stride = classes[i] / 16;
    wordMaskAt.push(wordMasks.length);
    if (stride > 64) continue;
    const words = chunkPages[i] * 8;
    for (let w = 0; w < words; w++) {
      let mask = 0n;
      const base = w * 64;
      for (let b = 0; b < 64; b++) if ((base + b) % stride === 0) mask |= 1n << BigInt(b);
      wordMasks.push(`0x${mask.toString(16)}ull`);
    }
  }

  return `static u32 porf_heap_base = 0;
static u32 porf_heap_top = 0;
static u64 porf_heap_committed = 0;

#define PORF_GC_SPAGE 8192u
#define PORF_GC_SPAGE_MASK 8191u
#define PORF_GC_SPAGE_SHIFT 13
#define PORF_GC_NPAGES (1u << 19)
#define PORF_GC_NCLASSES ${classes.length}
#define PORF_GC_MAX_SMALL 8192u
// from 1MB, doubles while collections come fast and halves once they slow (porf_gc_cycle)
static u32 porf_gc_nursery_bytes = 1048576u;

static const u16 porf_gc_cls_size[PORF_GC_NCLASSES] = { ${classes.join(', ')} };
static const u8 porf_gc_cls_pages[PORF_GC_NCLASSES] = { ${chunkPages.join(', ')} };
static const u16 porf_gc_cls_slots[PORF_GC_NCLASSES] = { ${classes.map((c, i) => Math.floor(chunkPages[i] * 8192 / c)).join(', ')} };
static const u16 porf_gc_cls_end_gran[PORF_GC_NCLASSES] = { ${classes.map((c, i) => Math.floor(chunkPages[i] * 8192 / c) * (c >> 4)).join(', ')} };
static const u8 porf_gc_cls_lut[1025] = { ${lut.join(',')} };
// slot start bits of each 64-granule word in a chunk, per class with stride <= 64
static const u64 porf_gc_word_masks[] = { ${wordMasks.join(', ')} };
static const u16 porf_gc_word_mask_at[PORF_GC_NCLASSES] = { ${wordMaskAt.join(', ')} };

// kind bytes: 0 conservative, 1..195 type IDs, 245+ internal
#define PORF_GC_KIND_WEAK 246u
#define PORF_GC_KIND_CORO 247u
#define PORF_GC_KIND_OBJECT_VALUES 245u
#define PORF_GC_KIND_OBJECT_ENTRIES 249u
#define PORF_GC_KIND_ARRAY_ENTRIES 250u
#define PORF_GC_KIND_FUNCTION 251u
#define PORF_GC_KIND_UNDERLYING_STORE 252u
#define PORF_GC_KIND_REGEX_CACHE 253u
#define PORF_GC_KIND_LEAF 254u

#define PORF_GC_PK_SMALL 1u
#define PORF_GC_PK_SPAN 2u
#define PORF_GC_PK_TAIL 3u

#define PORF_GC_PF_TOUCHED 1u
#define PORF_GC_PF_PARTIAL 4u
#define PORF_GC_PF_TAIL 8u

struct porf_gc_page {
  u16 cls;
  u8 flags;
  u8 cidx;
  u16 cursor;
  u16 pad;
  u32 aux; // span page count, tail head index or next partial chunk plus 1
};

static u8* porf_gc_kinds = NULL;
// interleave metadata planes so each granule shares a cache line
static u64* porf_gc_meta = NULL;
#define PORF_GC_B_ALLOC 0u
#define PORF_GC_B_MARK 1u
#define PORF_GC_B_YOUNG 2u
#define porf_gc_widx(g) ((((size_t)(g) >> 9) << 5) | ((size_t)(((g) >> 6) & 7u) << 2))
static u8* porf_gc_cards = NULL;
static u8* porf_gc_page_kind = NULL;
static struct porf_gc_page* porf_gc_pages = NULL;
static u64 porf_gc_free_pages[PORF_GC_NPAGES / 64];
static u32 porf_gc_free_page_cursor = 0;
static u32 porf_gc_free_page_count = 0;

#define porf_gc_gran(p) ((u32)(p) >> 4)
#define porf_gc_bit(plane, g) ((porf_gc_meta[porf_gc_widx(g) + (plane)] >> ((g) & 63u)) & 1ull)
#define porf_gc_bit_set(plane, g) (porf_gc_meta[porf_gc_widx(g) + (plane)] |= 1ull << ((g) & 63u))
#define porf_gc_bit_clear(plane, g) (porf_gc_meta[porf_gc_widx(g) + (plane)] &= ~(1ull << ((g) & 63u)))

struct porf_gc_window { u32 cur, end, lo; };
static struct porf_gc_window porf_gc_active[PORF_GC_NCLASSES];
static u32 porf_gc_partial[PORF_GC_NCLASSES];

static u64 porf_gc_last_live_bytes = 0;
static u64 porf_gc_live_bytes = 0;
static i64 porf_gc_window_bytes = 0;
static i64 porf_gc_span_bytes = 0;
static i64 porf_gc_promoted_since_full = 0;
static u64 porf_gc_young_survived = 0;
static int porf_gc_minor_mode = 0;
static int porf_gc_scan_young_seen = 0;

struct porf_gc_list {
  u32* items;
  i32 len, cap;
};
// dead registries can still have callbacks to run
static struct porf_gc_list porf_gc_touched = {0}, porf_gc_weakmaps = {0}, porf_gc_weakrefs = {0}, porf_gc_registries = {0}, porf_gc_dead_registries = {0};
static void porf_gc_push(struct porf_gc_list* list, u32 item) {
  if (list->len == list->cap) {
    list->cap = list->cap == 0 ? 64 : list->cap * 2;
    list->items = realloc(list->items, (size_t)list->cap * sizeof(u32));
    if (!list->items) abort();
  }
  list->items[list->len++] = item;
}

struct porf_gc_mark_item { u32 body; i32 type; };
static struct porf_gc_mark_item* porf_gc_mark_queue = NULL;
static i32 porf_gc_mark_queue_len = 0;
static i32 porf_gc_mark_queue_cap = 0;


static u64* porf_gc_static_marks = NULL;
static i32 porf_gc_static_marks_len = 0;
static i32 porf_gc_static_marks_cap = 0;

${st}void porf_gc_collect(int minor);
static void porf_gc_mark_js(f64 value, i32 type);
static void porf_gc_mark_js_now(f64 value, i32 type);
static void porf_gc_mark_raw(i32 body);
static int porf_gc_mark_underlying_store(i32 body);
static int porf_gc_compact_underlying_store(i32 body);
static u32 porf_gc_underlying_old = 0;
static int porf_gc_promote = 1;
static void porf_gc_mark_regex_cache(i32 cache);
static void porf_gc_mark_coro(u32 body);
static void porf_gc_scan_coro(i32 body);
static void porf_gc_cons_scan_range(const u64* lo, const u64* hi);
static void porf_gc_mark_global_roots(void);
static void porf_gc_mark_global_raw_roots(void);
static int porf_gc_mark_underlying_stores(void);
static void porf_gc_compact_underlying_stores(void);
static void porf_gc_mark_coro_roots(void);
static void porf_gc_scan_kind_block(i32 body);
static void porf_gc_mark_weak_array(i32 arr);
static void porf_gc_scan_registry(i32 body);
static void porf_gc_scan_body(i32 body, i32 type);
static void porf_gc_scan_object_entries_range(i32 entries, u32 from, u32 to);
static void porf_gc_scan_object_values_range(i32 values, u32 from, u32 to);
static u32 porf_gc_values_slots(u32 bytes);
static u32 porf_gc_span_alloc(u32 bytes, u32 typeId);

static inline u8 porf_gc_kind_for_type(u32 typeId) {
  if (typeId == 0u) return (u8)PORF_GC_KIND_LEAF;
  if (typeId <= 195u || typeId == PORF_GC_KIND_ARRAY_ENTRIES) return (u8)typeId;
  return 0u;
}

static void porf_commit(u64 end) {
  // strings are scanned 16 bytes at a time
  if (end + 4096u <= porf_heap_committed && end <= PORF_HEAP_LIMIT) return;
  u64 want = (end + 4096u + (1ull << 20)) & ~((1ull << 20) - 1ull);
  if (want > PORF_ARENA_RESERVE) want = PORF_ARENA_RESERVE;
  if (end > PORF_HEAP_LIMIT) {
    fprintf(stderr, "porffor: out of memory (commit %llu)\\n", (unsigned long long)want);
    exit(1);
  }
  if (want <= porf_heap_committed) return;
  if (PORF_CAN_DECOMMIT && mprotect(MEM + porf_heap_committed, (size_t)(want - porf_heap_committed), PROT_READ | PROT_WRITE) != 0) {
    fprintf(stderr, "porffor: out of memory (commit %llu)\\n", (unsigned long long)want);
    exit(1);
  }
  porf_heap_committed = want;
}

// the heap skips offsets that look like halves of addresses or doubles, false conservative roots
static u32 porf_gc_alias[4][2];
static u64 porf_gc_skipped = 0;
static __attribute__((minsize)) void porf_gc_alias_init(void) {
#if defined(__APPLE__) && !defined(__TINYC__)
  const struct mach_header_64* h = (const struct mach_header_64*)_dyld_get_image_header(0);
  const u64 slide = (u64)_dyld_get_image_vmaddr_slide(0);
  u64 lo = ~0ull, hi = 0;
  const struct load_command* lc = (const struct load_command*)(h + 1);
  for (u32 i = 0; i < h->ncmds; i++, lc = (const struct load_command*)((const u8*)lc + lc->cmdsize)) {
    if (lc->cmd != LC_SEGMENT_64) continue;
    const struct segment_command_64* seg = (const struct segment_command_64*)lc;
    if (seg->initprot == 0) continue;
    if (seg->vmaddr + slide < lo) lo = seg->vmaddr + slide;
    if (seg->vmaddr + slide + seg->vmsize > hi) hi = seg->vmaddr + slide + seg->vmsize;
  }
#elif defined(__linux__) && !defined(__TINYC__)
  extern char __executable_start[], _end[];
  const u64 lo = (u64)(uintptr_t)__executable_start, hi = (u64)(uintptr_t)_end;
#else
  const u64 lo = 0, hi = 0;
#endif
  // libraries are next to each other
  const u64 sp = (u64)(uintptr_t)__builtin_frame_address(0), lib = (u64)(uintptr_t)&mmap;
  const u64 at[4][2] = { { lo, hi }, { sp - 8388608u, sp + 65536u }, { lib - 4194304u, lib + 8388608u }, { 0x3FE00000u, 0x41F00000u } };
  for (u32 i = 0; i < 4u; i++) {
    if (at[i][1] <= at[i][0] || (at[i][0] >> 32) != ((at[i][1] - 1u) >> 32)) continue;
    porf_gc_alias[i][0] = (u32)at[i][0] & ~PORF_GC_SPAGE_MASK;
    porf_gc_alias[i][1] = ((u32)(at[i][1] - 1u) | PORF_GC_SPAGE_MASK) + 1u;
  }
}

static __attribute__((noinline, minsize)) void porf_arena_init(void) {
  void* got = mmap(PORF_ARENA_HINT, PORF_ARENA_RESERVE, PORF_MMAP_RESERVE_PROT,
    MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (got == MAP_FAILED) {
    fprintf(stderr, "porffor: failed to reserve arena\\n");
    exit(1);
  }
  porf_mem = (u8*)got;
#ifdef MADV_NOHUGEPAGE
  // transparent huge pages would make every touched 4K of the arena (and the gc's tables) resident 2M
  (void)madvise(got, PORF_ARENA_RESERVE, MADV_NOHUGEPAGE);
#endif
  porf_heap_base = (porf_static_end + PORF_GC_SPAGE_MASK) & ~PORF_GC_SPAGE_MASK;
  porf_heap_top = porf_heap_base;
  porf_gc_alias_init();
  porf_heap_committed = PORF_CAN_DECOMMIT ? 0ull : (u64)PORF_ARENA_RESERVE;
  porf_commit(porf_heap_base + 65536u);

  const size_t kinds_bytes = (size_t)(PORF_ARENA_RESERVE >> 4);
  const size_t bits_bytes = (size_t)(PORF_ARENA_RESERVE >> 4 >> 3);
  const size_t cards_bytes = (size_t)(PORF_ARENA_RESERVE >> 9);
  const size_t pk_bytes = (size_t)PORF_GC_NPAGES;
  const size_t pm_bytes = (size_t)PORF_GC_NPAGES * sizeof(struct porf_gc_page);
  const size_t side_bytes = kinds_bytes + bits_bytes * 4 + cards_bytes + pk_bytes + pm_bytes;
  // low half past any heap offset, see porf_gc_alias
  u8* side = (u8*)mmap((void*)0x580000000ull, side_bytes, PROT_READ | PROT_WRITE,
    MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
  if (side == MAP_FAILED) {
    fprintf(stderr, "porffor: failed to reserve gc metadata\\n");
    exit(1);
  }
#ifdef MADV_NOHUGEPAGE
  (void)madvise(side, side_bytes, MADV_NOHUGEPAGE);
#endif
  porf_gc_kinds = side; side += kinds_bytes;
  porf_gc_meta = (u64*)side; side += bits_bytes * 4;
  porf_gc_cards = side; side += cards_bytes;
  porf_gc_page_kind = side; side += pk_bytes;
  porf_gc_pages = (struct porf_gc_page*)side;
}

static inline int porf_gc_in_static(i32 body) {
  return body > 0 && (u32)body < porf_heap_base;
}
static inline int porf_gc_static_range(i32 ptr, u64 bytes) {
  return ptr > 0 && (u64)(u32)ptr + bytes <= (u64)porf_heap_base;
}

// allocation bits are only set on object bases
static inline int porf_gc_is_block_start(i32 body) {
  return body > 0 && porf_gc_bit(PORF_GC_B_ALLOC, porf_gc_gran(body)) != 0u;
}
static inline u32 porf_gc_block_size(i32 body) {
  const u32 pg = (u32)body >> PORF_GC_SPAGE_SHIFT;
  const u8 k = porf_gc_page_kind[pg];
  if (k == PORF_GC_PK_SMALL) return porf_gc_pages[pg].cls;
  if (k == PORF_GC_PK_SPAN) return porf_gc_pages[pg].aux << PORF_GC_SPAGE_SHIFT;
  return 0;
}
static inline u32 porf_gc_kind(i32 body) {
  if (!porf_gc_is_block_start(body)) return 0;
  return porf_gc_kinds[porf_gc_gran(body)];
}
// accept freshly bumped objects before allocation bits are published
static inline u32 porf_gc_chunk_start(u32 pg) {
  const u32 head = (porf_gc_pages[pg].flags & PORF_GC_PF_TAIL) != 0u ? porf_gc_pages[pg].aux : pg;
  return head << PORF_GC_SPAGE_SHIFT;
}

static inline void porf_gc_set_kind(i32 body, u32 kind) {
  if (porf_heap_base == 0 || body <= 0) return;
  const u32 pg = (u32)body >> PORF_GC_SPAGE_SHIFT;
  const u8 k = porf_gc_page_kind[pg];
  if (k == PORF_GC_PK_SMALL) {
    if (((u32)body - porf_gc_chunk_start(pg)) % porf_gc_pages[pg].cls != 0u) return;
  } else if (k == PORF_GC_PK_SPAN) {
    if (((u32)body & PORF_GC_SPAGE_MASK) != 0u) return;
  } else return;
  porf_gc_kinds[porf_gc_gran(body)] = (u8)kind;
}

static inline void porf_gc_set_marked_type(i32 body, i32 type) {
  porf_gc_bit_set(PORF_GC_B_MARK, porf_gc_gran(body));
  porf_gc_kinds[porf_gc_gran(body)] = (u8)type;
}
static inline int porf_gc_has_marked_type(i32 body, i32 type) {
  if (!porf_gc_is_block_start(body)) return 0;
  const u32 g = porf_gc_gran(body);
  return porf_gc_bit(PORF_GC_B_MARK, g) != 0u && porf_gc_kinds[g] == (u8)type;
}

static void porf_gc_touch_list(u32 pg) {
  if ((porf_gc_pages[pg].flags & PORF_GC_PF_TOUCHED) != 0u) return;
  porf_gc_pages[pg].flags |= PORF_GC_PF_TOUCHED;
  porf_gc_push(&porf_gc_touched, pg);
}

static inline void porf_gc_free_page_release(u32 pg) {
  porf_gc_page_kind[pg] = 0;
  porf_gc_free_pages[pg >> 6] |= 1ull << (pg & 63u);
  porf_gc_free_page_count++;
  if (pg < porf_gc_free_page_cursor) porf_gc_free_page_cursor = pg;
}

static u32 porf_gc_free_page_pop(void) {
  if (porf_gc_free_page_count == 0) return 0;
  u32 w = porf_gc_free_page_cursor >> 6;
  const u32 words = porf_heap_top >> PORF_GC_SPAGE_SHIFT >> 6;
  while (w <= words) {
    const u64 word = porf_gc_free_pages[w];
    if (word != 0) {
      const u32 pg = (w << 6) + (u32)__builtin_ctzll(word);
      porf_gc_free_pages[w] &= word - 1;
      porf_gc_free_page_count--;
      porf_gc_free_page_cursor = pg + 1;
      return pg;
    }
    w++;
  }
  porf_gc_free_page_count = 0;
  return 0;
}

static u64 porf_gc_settled_live(i64 slots);
// most bytes of pages in use per 125ms slot over the last 8 slots
static u64 porf_gc_used_history[8];
static i64 porf_gc_used_history_slot[8];
static i64 porf_gc_now_ms(void);
static u64 porf_gc_used_bytes(void) {
  return (u64)(porf_heap_top - porf_heap_base) - (u64)porf_gc_free_page_count * PORF_GC_SPAGE - porf_gc_skipped;
}
static void porf_gc_record_used(void) {
  const i64 slot = porf_gc_now_ms() / 125;
  const u64 used = porf_gc_used_bytes();
  if (slot != porf_gc_used_history_slot[slot & 7] || used > porf_gc_used_history[slot & 7]) porf_gc_used_history[slot & 7] = used;
  porf_gc_used_history_slot[slot & 7] = slot;
}
static u64 porf_gc_soon_used(void) {
  const i64 slot = porf_gc_now_ms() / 125;
  u64 most = 0;
  for (u32 i = 0; i < 8u; i++) if (slot - porf_gc_used_history_slot[i] < 8 && porf_gc_used_history[i] > most) most = porf_gc_used_history[i];
  const u64 used = porf_gc_used_bytes();
  return most > used ? most - used : 0ull;
}
static i64 porf_gc_survival;
// past 1GB a full gc is due once a quarter of the headroom is claimed
static inline i64 porf_gc_near_limit_claim(void) {
  const u64 headroom = PORF_HEAP_LIMIT > (u64)porf_heap_top ? PORF_HEAP_LIMIT - (u64)porf_heap_top : 0ull;
  return (headroom >> 2) > 67108864ull ? (i64)(headroom >> 2) : 67108864ll;
}
// the last full gc found most of what was promoted alive
static int porf_gc_growing = 0;
static u64 porf_gc_used_then = 0;
// the record of the last finished for of over a set or map, for the next one
${st}u32 porf_iter_spare = 0;
// what is kept without being a root is as old as this
static u32 porf_gc_count = 0;
// registers and stack from before the allocator ran, its own values look like roots
static u64 porf_gc_regs[20];
static const u64* porf_gc_stack_from = NULL;
static __attribute__((noinline)) void porf_gc_note(void) {
#if defined(__x86_64__) && !defined(__TINYC__)
  __asm__ volatile("movq %%rbx, 0(%0)\\n\\tmovq %%rbp, 8(%0)\\n\\tmovq %%r12, 16(%0)\\n\\tmovq %%r13, 24(%0)\\n\\tmovq %%r14, 32(%0)\\n\\tmovq %%r15, 40(%0)" : : "a"(porf_gc_regs) : "memory");
  porf_gc_stack_from = (const u64*)__builtin_frame_address(0);
#elif defined(__aarch64__) && !defined(__TINYC__)
  register u64* to __asm__("x9") = porf_gc_regs;
  __asm__ volatile("stp x19, x20, [%0]\\n\\tstp x21, x22, [%0, #16]\\n\\tstp x23, x24, [%0, #32]\\n\\tstp x25, x26, [%0, #48]\\n\\tstp x27, x28, [%0, #64]\\n\\tstr x29, [%0, #80]\\n\\t"
    "stp d8, d9, [%0, #96]\\n\\tstp d10, d11, [%0, #112]\\n\\tstp d12, d13, [%0, #128]\\n\\tstp d14, d15, [%0, #144]" : : "r"(to) : "memory");
  porf_gc_stack_from = (const u64*)__builtin_frame_address(0);
#endif
}
static __attribute__((noinline)) void porf_gc_enter(void (*run)(i64), i64 with) {
  const int noted = porf_gc_stack_from != NULL;
  if (!noted) porf_gc_note();
  run(with);
  if (!noted) porf_gc_stack_from = NULL;
}
static int porf_gc_full_due(i64 additional_claimed) {
  u64 live_limit = porf_gc_last_live_bytes > 134217728ull ? porf_gc_last_live_bytes : 134217728ull;
  if (live_limit > 268435456ull) live_limit = 268435456ull;
  // settled, so what a full gc keeps alive of in-flight work does not raise the limit for the next one
  // what little survives a nursery mostly dies soon after, so a full gc pays off sooner
  u64 promoted_limit = porf_gc_settled_live(8) * (porf_gc_survival > 25 ? 2u : 1u);
  // full gcs find little while a heap really grows
  if (porf_gc_growing && porf_gc_last_live_bytes > promoted_limit) promoted_limit = porf_gc_last_live_bytes;
  if (promoted_limit > 268435456ull) promoted_limit = 268435456ull;
  // not all that was claimed, minor gcs free most of it again
  const i64 grown = (i64)(porf_gc_used_bytes() - porf_gc_used_then) + additional_claimed;
  return grown > (i64)live_limit || porf_gc_promoted_since_full > (i64)promoted_limit ||
    (porf_heap_top > 1073741824u && grown > porf_gc_near_limit_claim());
}

static u32 porf_gc_run_cursor = 0;

// exact-size cache for common same-size churn
#define PORF_GC_RUN_CACHE_MAX 16u
static u32 porf_gc_run_cache[PORF_GC_RUN_CACHE_MAX + 1][8];
static u8 porf_gc_run_cache_len[PORF_GC_RUN_CACHE_MAX + 1];

static void porf_gc_release_run(u32 lo, u32 npg) {
  for (u32 k = 0; k < npg; k++) porf_gc_page_kind[lo + k] = 0;
  if (npg >= 2u && npg <= PORF_GC_RUN_CACHE_MAX && porf_gc_run_cache_len[npg] < 8u) {
    porf_gc_run_cache[npg][porf_gc_run_cache_len[npg]++] = lo;
    return;
  }
  for (u32 k = 0; k < npg; k++) porf_gc_free_page_release(lo + k);
}

static void porf_gc_run_cache_drain(void) {
  for (u32 n = 2; n <= PORF_GC_RUN_CACHE_MAX; n++) {
    while (porf_gc_run_cache_len[n] > 0) {
      const u32 lo = porf_gc_run_cache[n][--porf_gc_run_cache_len[n]];
      for (u32 k = 0; k < n; k++) porf_gc_free_page_release(lo + k);
    }
  }
}

static u32 porf_gc_pool_run(u32 npg) {
  if (npg == 1u) return porf_gc_free_page_pop();
  if (npg <= PORF_GC_RUN_CACHE_MAX && porf_gc_run_cache_len[npg] > 0)
    return porf_gc_run_cache[npg][--porf_gc_run_cache_len[npg]];
  if (porf_gc_free_page_count < npg) return 0;
  u32 lo = 0;
  const u32 base = porf_heap_base >> PORF_GC_SPAGE_SHIFT;
  const u32 top = porf_heap_top >> PORF_GC_SPAGE_SHIFT;
  u32 resume = porf_gc_run_cursor;
  if (resume < base || resume >= top) resume = base;
  for (int pass = 0; pass < 2 && lo == 0; pass++) {
    const u32 from = pass == 0 ? resume : base;
    const u32 until = pass == 0 ? top : resume;
    u32 run = 0, start = 0;
    for (u32 pg = from; pg < until; pg++) {
      if (run == 0 && (pg & 63u) == 0u && porf_gc_free_pages[pg >> 6] == 0ull) {
        pg += 63u;
        continue;
      }
      if ((porf_gc_free_pages[pg >> 6] & (1ull << (pg & 63u))) != 0u) {
        if (run == 0) start = pg;
        if (++run == npg) { lo = start; break; }
      } else run = 0;
    }
  }
  if (lo != 0) {
    for (u32 k = 0; k < npg; k++) {
      const u32 pg = lo + k;
      porf_gc_free_pages[pg >> 6] &= ~(1ull << (pg & 63u));
      porf_gc_free_page_count--;
    }
    porf_gc_run_cursor = lo + npg;
  }
  return lo;
}

static u32 porf_gc_claim_pages(u32 npg) {
  u32 lo = porf_gc_pool_run(npg);
  if (lo == 0 && npg > 1u) {
    porf_gc_run_cache_drain();
    lo = porf_gc_pool_run(npg);
  }
  if (lo == 0) {
    if (porf_gc_full_due((i64)npg * (i64)PORF_GC_SPAGE)) {
      porf_gc_collect(0);
      lo = porf_gc_pool_run(npg);
    }
    if (lo == 0) {
      if ((u64)porf_heap_top + (u64)npg * PORF_GC_SPAGE > PORF_HEAP_LIMIT) {
        porf_gc_collect(0);
        lo = porf_gc_pool_run(npg);
        if (lo == 0 && (u64)porf_heap_top + (u64)npg * PORF_GC_SPAGE > PORF_HEAP_LIMIT) return 0;
      }
      if (lo == 0) {
        for (u32 i = 0; i < 4u; i++) {
          if (porf_heap_top >= porf_gc_alias[i][1] || (u64)porf_heap_top + (u64)npg * PORF_GC_SPAGE <= porf_gc_alias[i][0]) continue;
          porf_gc_skipped += porf_gc_alias[i][1] - porf_heap_top;
          porf_heap_top = porf_gc_alias[i][1];
          i = (u32)-1; // it can be in another one now
        }
        if ((u64)porf_heap_top + (u64)npg * PORF_GC_SPAGE > PORF_HEAP_LIMIT) return 0;
        porf_commit((u64)porf_heap_top + (u64)npg * PORF_GC_SPAGE);
        lo = porf_heap_top >> PORF_GC_SPAGE_SHIFT;
        porf_heap_top += npg * PORF_GC_SPAGE;
      }
    }
  }
  return lo;
}

// first slot from granule offset rel whose alloc bit is want
static u32 porf_gc_find_gran(u32 base_addr, i32 ci, u32 rel, u32 end, u32 want) {
  const u32 stride = porf_gc_cls_size[ci] >> 4;
  const u32 g0 = porf_gc_gran(base_addr);
  if (stride > 64u) {
    while (rel < end && (u32)porf_gc_bit(PORF_GC_B_ALLOC, g0 + rel) != want) rel += stride;
    return rel;
  }
  const u64* const wmasks = porf_gc_word_masks + porf_gc_word_mask_at[ci];
  u32 word_rel = rel & ~63u;
  for (; rel < end; rel = (word_rel += 64u)) {
    const u64 alloc = porf_gc_meta[porf_gc_widx(g0 + word_rel) + PORF_GC_B_ALLOC];
    const u64 hits = (want ? alloc : ~alloc) & wmasks[word_rel >> 6] & (~0ull << (rel & 63u));
    if (hits != 0ull) {
      const u32 found = word_rel + (u32)__builtin_ctzll(hits);
      return found < end ? found : end;
    }
  }
  return end;
}

static int porf_gc_install_run(i32 ci, u32 pg) {
  struct porf_gc_window* w = &porf_gc_active[ci];
  struct porf_gc_page* m = &porf_gc_pages[pg];
  const u32 stride = porf_gc_cls_size[ci] >> 4;
  const u32 end = porf_gc_cls_end_gran[ci];
  const u32 base_addr = pg << PORF_GC_SPAGE_SHIFT;
  const u32 gi = porf_gc_find_gran(base_addr, ci, m->cursor, end, 0);
  if (gi >= end) { m->cursor = (u16)end; return 0; }
  const u32 gj = porf_gc_find_gran(base_addr, ci, gi + stride, end, 1);
  m->cursor = (u16)gj;
  w->lo = w->cur = base_addr + (gi << 4);
  w->end = base_addr + (gj << 4);
  porf_gc_touch_list(pg);
  return 1;
}

static void porf_gc_publish_window(i32 ci) {
  struct porf_gc_window* w = &porf_gc_active[ci];
  const u32 cls = porf_gc_cls_size[ci], stride = cls >> 4;
  if (stride > 64u) {
    for (u32 b = w->lo; b < w->cur; b += cls) {
      const u32 g = porf_gc_gran(b);
      porf_gc_bit_set(PORF_GC_B_ALLOC, g);
      porf_gc_bit_set(PORF_GC_B_YOUNG, g);
    }
  } else if (w->cur > w->lo) {
    // a 64 granule word of slot starts at a time
    const u64* const wmasks = porf_gc_word_masks + porf_gc_word_mask_at[ci];
    const u32 g0 = porf_gc_gran(porf_gc_chunk_start(w->lo >> PORF_GC_SPAGE_SHIFT));
    const u32 hi = porf_gc_gran(w->cur);
    for (u32 g = porf_gc_gran(w->lo); g < hi; g = (g & ~63u) + 64u) {
      const u32 base = g & ~63u;
      u64 bits = wmasks[(base - g0) >> 6] & (~0ull << (g & 63u));
      if (hi - base < 64u) bits &= (1ull << (hi - base)) - 1ull;
      u64* word = porf_gc_meta + porf_gc_widx(g);
      word[PORF_GC_B_ALLOC] |= bits;
      word[PORF_GC_B_YOUNG] |= bits;
    }
  }
  // the nursery counts what was handed out, not the runs installed for it
  porf_gc_window_bytes += (i64)(w->cur - w->lo);
  w->lo = w->cur;
}

static int porf_gc_refill_window(i32 ci) {
  struct porf_gc_window* w = &porf_gc_active[ci];
  if (w->end != 0) {
    const u32 pg = porf_gc_chunk_start((w->end - 1u) >> PORF_GC_SPAGE_SHIFT) >> PORF_GC_SPAGE_SHIFT;
    porf_gc_publish_window(ci);
    w->cur = w->end = w->lo = 0;
    if (porf_gc_install_run(ci, pg)) return 1;
  }
  while (porf_gc_partial[ci] != 0) {
    const u32 pg = porf_gc_partial[ci] - 1u;
    struct porf_gc_page* m = &porf_gc_pages[pg];
    porf_gc_partial[ci] = m->aux;
    m->aux = 0;
    if (porf_gc_page_kind[pg] != PORF_GC_PK_SMALL || m->cidx != (u8)ci ||
      (m->flags & PORF_GC_PF_PARTIAL) == 0u) continue;
    m->flags &= (u8)~PORF_GC_PF_PARTIAL;
    if (porf_gc_install_run(ci, pg)) return 1;
  }
  const u32 npg = porf_gc_cls_pages[ci];
  const u32 pg = porf_gc_claim_pages(npg);
  if (pg == 0) return 0;
  struct porf_gc_page* m = &porf_gc_pages[pg];
  m->cls = porf_gc_cls_size[ci];
  m->flags = 0;
  m->cidx = (u8)ci;
  m->cursor = porf_gc_cls_end_gran[ci];
  m->aux = 0;
  porf_gc_page_kind[pg] = PORF_GC_PK_SMALL;
  for (u32 k = 1; k < npg; k++) {
    struct porf_gc_page* tm = &porf_gc_pages[pg + k];
    tm->cls = porf_gc_cls_size[ci];
    tm->flags = PORF_GC_PF_TAIL;
    tm->cidx = (u8)ci;
    tm->cursor = 0;
    tm->aux = pg;
    porf_gc_page_kind[pg + k] = PORF_GC_PK_SMALL;
  }
  w->lo = w->cur = pg << PORF_GC_SPAGE_SHIFT;
  w->end = (pg << PORF_GC_SPAGE_SHIFT) + (u32)porf_gc_cls_slots[ci] * porf_gc_cls_size[ci];
  porf_gc_touch_list(pg);
  return 1;
}

${st}u32 porf_alloc_slow(u32 bytes, u32 typeId);
${sti}u32 porf_alloc_window(u32 ci, u32 typeId) {
  struct porf_gc_window* w = &porf_gc_active[ci];
  const u32 cur = w->cur;
  if (cur < w->end) {
    w->cur = cur + porf_gc_cls_size[ci];
    porf_gc_kinds[cur >> 4] = porf_gc_kind_for_type(typeId);
    if (typeId == 0u) porf_zero(MEM + cur, porf_gc_cls_size[ci]);
    return cur;
  }
  return porf_alloc_slow(porf_gc_cls_size[ci], typeId);
}
${st}PORF_NOINLINE u32 porf_alloc_cls(u32 ci, u32 typeId) { return porf_alloc_window(ci, typeId); }
${sti}u32 porf_alloc(u32 bytes, u32 typeId) {
  if (bytes > PORF_GC_MAX_SMALL) return porf_alloc_slow(bytes, typeId);
  const u32 ci = porf_gc_cls_lut[(bytes + 7u) >> 3];
  // a constant size calls its class's allocator instead of inlining it at every site
  return __builtin_constant_p(bytes) ? porf_alloc_cls(ci, typeId) : porf_alloc_window(ci, typeId);
}

static void porf_gc_cycle(i64 allocated);
static void porf_gc_collect_now(i64 minor);
static i64 porf_gc_budget(void);

static u32 porf_alloc_more(u32 bytes, u32 typeId);
${st}u32 porf_alloc_slow(u32 bytes, u32 typeId) {
  if (porf_heap_base == 0) porf_arena_init();
  porf_gc_note();
  const u32 body = porf_alloc_more(bytes, typeId);
  porf_gc_stack_from = NULL;
  return body;
}
static u32 porf_alloc_more(u32 bytes, u32 typeId) {
  const i64 allocated = porf_gc_window_bytes + porf_gc_span_bytes;
  if (allocated >= porf_gc_budget()) {
    porf_gc_span_bytes = 0;
    porf_gc_enter(porf_gc_cycle, allocated);
  }
  if (bytes > PORF_GC_MAX_SMALL) return porf_gc_span_alloc(bytes, typeId);
  const u32 ci = porf_gc_cls_lut[(bytes + 7u) >> 3];
  if (porf_gc_refill_window((i32)ci)) return porf_alloc(bytes, typeId);
  fprintf(stderr, "porffor: out of memory (gc heap limit; req=%u live=%lluMB heap_top=%u)\\n",
    bytes, (unsigned long long)(porf_gc_live_bytes / 1048576ull), porf_heap_top);
  abort();
}

static u32 porf_gc_span_alloc(u32 bytes, u32 typeId) {
  const u32 npg = (bytes + PORF_GC_SPAGE_MASK) >> PORF_GC_SPAGE_SHIFT;
  const u32 lo = porf_gc_claim_pages(npg);
  if (lo == 0) {
    fprintf(stderr, "porffor: out of memory (span %u pages; heap_top=%u)\\n", npg, porf_heap_top);
    abort();
  }
  porf_gc_span_bytes += (i64)npg * (i64)PORF_GC_SPAGE;
  porf_gc_page_kind[lo] = PORF_GC_PK_SPAN;
  porf_gc_pages[lo].cls = 0;
  porf_gc_pages[lo].flags = 0;
  porf_gc_pages[lo].cursor = 0;
  porf_gc_pages[lo].aux = npg;
  for (u32 k = 1; k < npg; k++) {
    porf_gc_page_kind[lo + k] = PORF_GC_PK_TAIL;
    porf_gc_pages[lo + k].aux = lo;
  }
  const u32 body = lo << PORF_GC_SPAGE_SHIFT;
  const u32 g = porf_gc_gran(body);
  porf_gc_bit_set(PORF_GC_B_ALLOC, g);
  porf_gc_bit_set(PORF_GC_B_YOUNG, g);
  porf_gc_bit_clear(PORF_GC_B_MARK, g);
  porf_gc_kinds[g] = porf_gc_kind_for_type(typeId);
  if (typeId == 0u) memset(MEM + body, 0, (size_t)npg * PORF_GC_SPAGE);
  porf_gc_touch_list(lo);
  return body;
}

${st}void porf_gc_free_large(u32 body) {
  if (body < porf_heap_base || (body & PORF_GC_SPAGE_MASK) != 0u) return;
  const u32 pg = body >> PORF_GC_SPAGE_SHIFT;
  if (porf_gc_page_kind[pg] != PORF_GC_PK_SPAN) return;
  struct porf_gc_page* m = &porf_gc_pages[pg];
  if ((m->flags & PORF_GC_PF_TOUCHED) != 0u) {
    // likely near its end
    i32 i = porf_gc_touched.len - 1;
    const i32 until = i > 512 ? i - 512 : 0;
    while (i >= until && porf_gc_touched.items[i] != pg) i--;
    if (i < until) return;
    porf_gc_touched.items[i] = porf_gc_touched.items[--porf_gc_touched.len];
  }
  const u32 g = porf_gc_gran(body), npg = m->aux;
  porf_gc_bit_clear(PORF_GC_B_ALLOC, g);
  porf_gc_bit_clear(PORF_GC_B_YOUNG, g);
  porf_gc_bit_clear(PORF_GC_B_MARK, g);
  m->flags = 0;
  const i64 counted = (i64)npg * (i64)PORF_GC_SPAGE;
  porf_gc_span_bytes -= counted < porf_gc_span_bytes ? counted : porf_gc_span_bytes;
  porf_gc_release_run(pg, npg);
}
${st}void porf_gc_barrier_reclassify(u32 p, i32 type) {
  const u32 pg = p >> PORF_GC_SPAGE_SHIFT;
  const u8 k = porf_gc_page_kind[pg];
  if (k == PORF_GC_PK_SMALL) {
    if ((p - porf_gc_chunk_start(pg)) % porf_gc_pages[pg].cls != 0u) return;
  } else if (k == PORF_GC_PK_SPAN) {
    if ((p & PORF_GC_SPAGE_MASK) != 0u) return;
  } else return;
  porf_gc_kinds[p >> 4] = (u8)type;
}
// only old blocks need cards, young ones (and window blocks, with no alloc bit) are traced in full
static inline int porf_gc_old_block(u32 p) {
  if (p < porf_heap_base) return 1;
  const u32 g = porf_gc_gran(p);
  const u64* w = porf_gc_meta + porf_gc_widx(g);
  return ((w[PORF_GC_B_ALLOC] & ~w[PORF_GC_B_YOUNG]) >> (g & 63u)) & 1ull;
}
${sti}void porf_gc_barrier_impl(u32 p, i32 type) {
  if (porf_heap_base == 0 || p == 0) return;
  if (porf_gc_old_block(p)) porf_gc_cards[p >> 9] = 1;
  if (type <= 0) return;
  if (type > 195 && type < 248) return;
  if (porf_gc_kinds[p >> 4] == (u8)type || porf_gc_kinds[p >> 4] == PORF_GC_KIND_WEAK) return;
  porf_gc_barrier_reclassify(p, type);
}
// entries that aren't their own heap block (static, views) are scanned through their owner
${sti}void porf_gc_barrier_slot(u32 owner, u32 block, u32 slot) {
  if (porf_heap_base == 0) return;
  if (block >= porf_heap_base && (block & 15u) == 0u) {
    const u32 g = block >> 4;
    const u64* w = porf_gc_meta + porf_gc_widx(g);
    const u64 bit = 1ull << (g & 63u);
    if (__builtin_expect((w[PORF_GC_B_ALLOC] & bit) != 0, 1)) {
      if ((w[PORF_GC_B_YOUNG] & bit) == 0) porf_gc_cards[slot >> 9] = 1;
      return;
    }
  }
  porf_gc_barrier_impl(owner, ${TYPES.array});
}
// a new entries block is scanned per card from the start, the old one is garbage that may point at freed blocks
${sti}void porf_gc_entries_moved(u32 from, u32 to) {
  if (porf_heap_base == 0) return;
  porf_gc_set_kind((i32)to, PORF_GC_KIND_ARRAY_ENTRIES);
  if (from >= porf_heap_base) porf_gc_set_kind((i32)from, PORF_GC_KIND_LEAF);
}
// its card is the object's, and the old block can go away first
${sti}void porf_gc_values_moved(u32 owner, u32 from) {
  if (porf_heap_base != 0 && from >= porf_heap_base && from != owner + 16u) porf_gc_barrier_reclassify(from, PORF_GC_KIND_LEAF);
}
static inline u32 porf_gc_barrier_ptr_u32(u32 p) { return p; }
static inline u32 porf_gc_barrier_ptr_i32(i32 p) { return (u32)p; }
static inline u32 porf_gc_barrier_ptr_jsval(jsval v) { return (u32)v.val; }
#define porf_gc_ptr(p) _Generic((p), jsval: porf_gc_barrier_ptr_jsval, i32: porf_gc_barrier_ptr_i32, default: porf_gc_barrier_ptr_u32)(p)
#define porf_gc_barrier(p, type) porf_gc_barrier_impl(porf_gc_ptr(p), (type))
static inline void porf_gc_card_inline(u32 p) { if (porf_gc_old_block(p)) porf_gc_cards[p >> 9] = 1; }
${sti}void porf_gc_card_fast(u32 p) { if (porf_heap_base != 0 && porf_gc_old_block(p)) porf_gc_cards[p >> 9] = 1; }
${sti}u32 porf_gc_alloc_size(u32 p, u32 req) {
  if (porf_heap_base == 0 || p < porf_heap_base) return req;
  const u32 bs = porf_gc_block_size((i32)p);
  return bs > req ? bs : req;
}

static void* porf_c_stack_top = NULL;

${sti}int porf_gc_type_can_reference(i32 type) {
  switch (type) {
    case ${TYPES.undefined}:
    case ${TYPES.number}:
    case ${TYPES.boolean}:
      return 0;
  }
  return 1;
}

static inline i32 porf_gc_value_body(f64 value, i32 type) {
  if (type == ${TYPES.bigint}) {
    if (value < 2251799813685248.0) return 0;
    value -= 2251799813685248.0;
  }
  return (i32)value;
}

static int porf_gc_dictionary_valid(i32 body) {
  const i32 entries = *(u32*)(MEM + body + 12);
  if (!porf_gc_is_block_start(entries)) return 0;
  const u32 block_size = porf_gc_block_size(entries);
  if (block_size < 80u) return 0;
  const u32 tag = *(u8*)(MEM + entries + 19);
  if ((tag & 0xe0u) != 0xa0u) return 0;
  const u64 capacity = 1ull << (tag & 31u);
  return *(u32*)(MEM + body) <= capacity && capacity * 20ull <= (u64)block_size;
}

// bytes from ptr to the end of its block or of static data, -1 if in neither
static inline i64 porf_gc_room(i32 ptr) {
  if (porf_gc_is_block_start(ptr)) return porf_gc_block_size(ptr);
  return porf_gc_in_static(ptr) ? (i64)porf_heap_base - ptr : -1;
}

static int porf_gc_object_shape_valid(i32 body) {
  const i64 room = porf_gc_room(body);
  if (room < 16) return 0;
  if (*(u16*)(MEM + body + 6) == 0) return porf_gc_dictionary_valid(body);
  const u32 size = *(u16*)(MEM + body);
  const u32 capacity = *(u16*)(MEM + body + 2);
  if (size > capacity) return 0;
  const i32 entries = *(u32*)(MEM + body + 12);
  if (entries == 0) return size == 0;
  // see __Porffor_object_valuesBytes
  const i64 bytes = capacity <= 8u ? 8 + (i64)capacity * 8 : (i64)capacity * 9;
  return entries == body + 16 ? 16 + bytes <= room : bytes <= porf_gc_room(entries);
}

static int porf_gc_array_like_shape_valid(i32 body) {
  const i64 room = porf_gc_room(body);
  if (room < 16) return 0;
  u32 len = *(u32*)(MEM + body);
  const i32 entries = *(u32*)(MEM + body + 4);
  const u32 capacity = *(u32*)(MEM + body + 8);
  if (len > capacity) len = capacity;
  const i64 bytes = (i64)len * 8;
  return entries == body + 16 ? 16 + bytes <= room : bytes <= porf_gc_room(entries);
}

static void porf_gc_enqueue_mark(i32 body, i32 type) {
  if (porf_gc_mark_queue_len == porf_gc_mark_queue_cap) {
    const i32 new_cap = porf_gc_mark_queue_cap == 0 ? 4096 : porf_gc_mark_queue_cap * 2;
    struct porf_gc_mark_item* grown = realloc(porf_gc_mark_queue, (size_t)new_cap * sizeof(*grown));
    if (!grown) abort();
    porf_gc_mark_queue = grown;
    porf_gc_mark_queue_cap = new_cap;
  }
  porf_gc_mark_queue[porf_gc_mark_queue_len++] = (struct porf_gc_mark_item){ (u32)body, type };
}

static int porf_gc_mark_body(i32 body) {
  if (body <= 0) return 0;
  const u32 g = porf_gc_gran(body);
  if (porf_gc_bit(PORF_GC_B_ALLOC, g) == 0u) return 0;
  if (porf_gc_minor_mode) {
    if (porf_gc_bit(PORF_GC_B_YOUNG, g) == 0u) return 0;
    porf_gc_scan_young_seen = 1;
  }
  if (porf_gc_bit(PORF_GC_B_MARK, g) != 0u) return 0;
  porf_gc_bit_set(PORF_GC_B_MARK, g);
  return 1;
}

// marks are close together and looked at right away
// everything static with a layout is a root
static inline __attribute__((always_inline)) void porf_gc_mark_typed(u32 body) {
  if (body < porf_heap_base) return;
  const u32 g = porf_gc_gran(body);
  u64* const mw = porf_gc_meta + porf_gc_widx(g);
  const u64 bit = 1ull << (g & 63u);
  if ((mw[PORF_GC_B_ALLOC] & bit) == 0ull) return;
  if (porf_gc_minor_mode) {
    if ((mw[PORF_GC_B_YOUNG] & bit) == 0ull) return;
    porf_gc_scan_young_seen = 1;
  }
  if ((mw[PORF_GC_B_MARK] & bit) != 0ull) return;
  mw[PORF_GC_B_MARK] |= bit;
  porf_gc_enqueue_mark((i32)body, ${TYPES.__porffor_typed});
}

static void porf_gc_mark_raw(i32 body) {
  if (body <= 0) return;
  const u32 g = porf_gc_gran(body);
  if (porf_gc_bit(PORF_GC_B_ALLOC, g) == 0u) return;
  if (porf_gc_minor_mode && porf_gc_bit(PORF_GC_B_YOUNG, g) == 0u) return;
  porf_gc_bit_set(PORF_GC_B_MARK, g);
}

static inline u64 porf_gc_static_mark_key(i32 body, i32 type) {
  return ((u64)(u32)body << 8) | (u64)(u32)(type & 0xff) | (1ull << 63);
}
static inline u64 porf_gc_static_mark_hash(u64 key) {
  key ^= key >> 33;
  key *= 0xff51afd7ed558ccdull;
  key ^= key >> 33;
  return key;
}
static int porf_gc_static_is_marked(i32 body, i32 type) {
  if (porf_gc_static_marks_cap == 0) return 0;
  const u64 key = porf_gc_static_mark_key(body, type);
  const u32 mask = (u32)porf_gc_static_marks_cap - 1u;
  u32 pos = (u32)porf_gc_static_mark_hash(key) & mask;
  while (porf_gc_static_marks[pos] != 0) {
    if (porf_gc_static_marks[pos] == key) return 1;
    pos = (pos + 1u) & mask;
  }
  return 0;
}
static void porf_gc_static_marks_grow(void) {
  const i32 old_cap = porf_gc_static_marks_cap;
  u64* old = porf_gc_static_marks;
  const i32 new_cap = old_cap == 0 ? 1024 : old_cap * 2;
  u64* grown = calloc((size_t)new_cap, sizeof(u64));
  if (!grown) abort();
  porf_gc_static_marks = grown;
  porf_gc_static_marks_cap = new_cap;
  if (old != NULL) {
    const u32 mask = (u32)new_cap - 1u;
    for (i32 i = 0; i < old_cap; i++) {
      const u64 key = old[i];
      if (key == 0) continue;
      u32 pos = (u32)porf_gc_static_mark_hash(key) & mask;
      while (porf_gc_static_marks[pos] != 0) pos = (pos + 1u) & mask;
      porf_gc_static_marks[pos] = key;
    }
    free(old);
  }
}
static int porf_gc_mark_static(i32 body, i32 type) {
  if (porf_gc_static_is_marked(body, type)) return 0;
  if (porf_gc_static_marks_len * 2 >= porf_gc_static_marks_cap) porf_gc_static_marks_grow();
  const u64 key = porf_gc_static_mark_key(body, type);
  const u32 mask = (u32)porf_gc_static_marks_cap - 1u;
  u32 pos = (u32)porf_gc_static_mark_hash(key) & mask;
  while (porf_gc_static_marks[pos] != 0) pos = (pos + 1u) & mask;
  porf_gc_static_marks[pos] = key;
  porf_gc_static_marks_len++;
  return 1;
}

static int porf_gc_is_marked_js(f64 value, i32 type) {
  switch (type) {
    case ${TYPES.undefined}:
    case ${TYPES.number}:
    case ${TYPES.boolean}:
      return 1;
  }
  const i32 body = porf_gc_value_body(value, type);
  if (body == 0) return 1;
  if (porf_gc_in_static(body)) return porf_gc_static_is_marked(body, type);
  const u32 g = porf_gc_gran(body);
  if (porf_gc_bit(PORF_GC_B_ALLOC, g) == 0u) return 0;
  if (porf_gc_minor_mode && porf_gc_bit(PORF_GC_B_YOUNG, g) == 0u) return 1;
  return porf_gc_bit(PORF_GC_B_MARK, g) != 0u;
}

struct porf_gc_native_root {
  f64 value;
  i32 type;
};
static struct porf_gc_native_root* porf_gc_native_roots = NULL;
static i32 porf_gc_native_roots_len = 0;
static i32 porf_gc_native_roots_cap = 0;
static i32* porf_gc_native_root_free_slots = NULL;
static i32 porf_gc_native_root_free_slots_len = 0;
static i32* porf_gc_native_root_active = NULL;
static i32* porf_gc_native_root_active_pos = NULL;
static i32 porf_gc_native_root_active_len = 0;
i32 porf_gc_native_root_add(f64 value, i32 type) {
  if (porf_gc_native_root_free_slots_len == 0 && porf_gc_native_roots_len == porf_gc_native_roots_cap) {
    i32 new_cap = porf_gc_native_roots_cap == 0 ? 64 : porf_gc_native_roots_cap * 2;
    struct porf_gc_native_root* grown = realloc(porf_gc_native_roots, (size_t)new_cap * sizeof(*grown));
    i32* grown_free_slots = realloc(porf_gc_native_root_free_slots, (size_t)new_cap * sizeof(*grown_free_slots));
    i32* grown_active = realloc(porf_gc_native_root_active, (size_t)new_cap * sizeof(*grown_active));
    i32* grown_active_pos = realloc(porf_gc_native_root_active_pos, (size_t)new_cap * sizeof(*grown_active_pos));
    if (!grown || !grown_free_slots || !grown_active || !grown_active_pos) abort();
    for (i32 i = porf_gc_native_roots_cap; i < new_cap; i++) {
      grown[i].type = ${TYPES.undefined};
      grown_active_pos[i] = -1;
    }
    porf_gc_native_roots = grown;
    porf_gc_native_root_free_slots = grown_free_slots;
    porf_gc_native_root_active = grown_active;
    porf_gc_native_root_active_pos = grown_active_pos;
    porf_gc_native_roots_cap = new_cap;
  }
  i32 slot;
  if (porf_gc_native_root_free_slots_len > 0) slot = porf_gc_native_root_free_slots[--porf_gc_native_root_free_slots_len];
    else slot = porf_gc_native_roots_len++;
  porf_gc_native_roots[slot].value = value;
  porf_gc_native_roots[slot].type = type;
  porf_gc_native_root_active_pos[slot] = porf_gc_native_root_active_len;
  porf_gc_native_root_active[porf_gc_native_root_active_len++] = slot;
  return slot;
}

void porf_gc_native_root_remove(i32 slot) {
  if (slot < 0 || slot >= porf_gc_native_roots_len) return;
  if (porf_gc_native_roots[slot].type == ${TYPES.undefined}) return;
  porf_gc_native_roots[slot].value = 0;
  porf_gc_native_roots[slot].type = ${TYPES.undefined};
  porf_gc_native_root_free_slots[porf_gc_native_root_free_slots_len++] = slot;
  const i32 pos = porf_gc_native_root_active_pos[slot];
  const i32 last_slot = porf_gc_native_root_active[--porf_gc_native_root_active_len];
  if (pos != porf_gc_native_root_active_len) {
    porf_gc_native_root_active[pos] = last_slot;
    porf_gc_native_root_active_pos[last_slot] = pos;
  }
  porf_gc_native_root_active_pos[slot] = -1;
}

static void porf_gc_mark_native_roots(void) {
  for (i32 i = 0; i < porf_gc_native_root_active_len; i++) {
    const i32 slot = porf_gc_native_root_active[i];
    porf_gc_mark_js(porf_gc_native_roots[slot].value, porf_gc_native_roots[slot].type);
  }
}

static void porf_gc_mark_array_entries(i32 entries, u32 len) {
  const jsbits* arr = (const jsbits*)(MEM + entries);
  const u32 heap_base = porf_heap_base;
  for (u32 i = 0; i < len; i++) {
    const jsbits b = arr[i];
    if ((b & JV_PATTERN) != JV_PATTERN) continue;
    const i32 t = (i32)((b >> 43) & 0xFFu);
    if (t <= ${TYPES.boolean}) continue;
    const u32 ptr = (u32)b;
    if (t == ${TYPES.bigint}) {
      if (b & (1ull << 42)) porf_gc_mark_js(2251799813685248.0 + (f64)ptr, t);
      continue;
    }
    if (ptr == 0u) continue;
    if (ptr < heap_base && (t == ${TYPES.bytestring} || t == ${TYPES.string})) continue;
    porf_gc_mark_js((f64)ptr, t);
  }
}

static void porf_gc_mark_array_like(i32 body) {
  u32 len = *(u32*)(MEM + body);
  i32 entries = *(u32*)(MEM + body + 4);
  const u32 capacity = *(u32*)(MEM + body + 8);
  // those of static arrays are in the store, see __Porffor_object_underlying
  const u32 own = *(u32*)(MEM + body + 12);
  if (own >= porf_heap_base && porf_gc_is_block_start((i32)own)) porf_gc_mark_js((f64)own, ${TYPES.object});
  if (len > capacity) len = capacity;
  if (entries == body + 16) {
    if (porf_gc_is_block_start(body)) {
      const u32 block_size = porf_gc_block_size(body);
      const u32 max_len = block_size >= 16u ? (block_size - 16u) / 8u : 0u;
      if (len > max_len) len = max_len;
    } else if (!porf_gc_static_range(body, 16ull + (u64)len * 8ull)) return;
    porf_gc_mark_array_entries(entries, len);
    return;
  }
  if (porf_gc_is_block_start(entries)) {
    const u32 max_len = porf_gc_block_size(entries) / 8u;
    if (len > max_len) len = max_len;
    porf_gc_mark_body(entries);
    porf_gc_set_kind(entries, PORF_GC_KIND_ARRAY_ENTRIES);
    porf_gc_mark_array_entries(entries, len);
    return;
  }
  if (porf_gc_in_static(entries)) {
    if (!porf_gc_static_range(entries, (u64)len * 8ull)) return;
    porf_gc_mark_array_entries(entries, len);
  }
}

static void porf_gc_mark_jsbits(jsbits bits) {
  const jsval v = porf_unpack(bits);
  if (porf_gc_type_can_reference(v.type)) porf_gc_mark_js(v.val, v.type);
}

static void porf_gc_mark_promise_reaction(u32 raw);

static void porf_gc_mark_promise_reaction_chain(u32 raw) {
  while (raw != 0) {
    const u32 next = *(u32*)(MEM + raw + PORF_REACTION_NEXT);
    porf_gc_mark_promise_reaction(raw);
    raw = next;
  }
}

static void porf_gc_scan_promise_reaction(u32 raw) {
  const u8 kind = *(u8*)(MEM + raw + PORF_REACTION_KIND);
  if (kind == 11) porf_gc_mark_coro((u32)*(u64*)(MEM + raw + PORF_REACTION_HANDLER));
    else porf_gc_mark_jsbits(*(jsbits*)(MEM + raw + PORF_REACTION_HANDLER));
  porf_gc_mark_jsbits(*(jsbits*)(MEM + raw + PORF_REACTION_OUT_PROMISE));
  porf_gc_mark_jsbits(*(jsbits*)(MEM + raw + PORF_REACTION_VALUE));
  porf_gc_mark_jsbits(*(jsbits*)(MEM + raw + PORF_REACTION_CONTEXT));
}

static void porf_gc_mark_promise_reaction(u32 raw) {
  if (raw == 0 || !porf_gc_is_block_start((i32)raw)) return;
  if (!porf_gc_mark_body((i32)raw) && porf_gc_kind((i32)raw) == PORF_GC_KIND_PROMISE_REACTION) return;
  porf_gc_set_kind((i32)raw, PORF_GC_KIND_PROMISE_REACTION);
  porf_gc_scan_promise_reaction(raw);
}

static void porf_gc_mark_promise_jobs(void) {
  porf_gc_mark_jsbits(porf_async_context);
  for (u32 i = 0; i < porf_promise_job_len; i++) {
    porf_gc_mark_promise_reaction(porf_promise_job_queue[(porf_promise_job_head + i) & (porf_promise_job_cap - 1u)]);
  }
}

static void porf_gc_mark_promise_body(i32 body) {
  porf_gc_mark_jsbits(*(jsbits*)(MEM + body + PORF_PROMISE_RESULT));
  porf_gc_mark_promise_reaction_chain(*(u32*)(MEM + body + PORF_PROMISE_FULFILL_HEAD));
  porf_gc_mark_promise_reaction_chain(*(u32*)(MEM + body + PORF_PROMISE_REJECT_HEAD));
  porf_gc_mark_jsbits(*(jsbits*)(MEM + body + PORF_PROMISE_PAYLOAD));
}

static int porf_gc_should_rescan_marked_body(i32 body, i32 type) {
  switch (type) {
    case ${TYPES.object}:
      return !porf_gc_has_marked_type(body, type) && porf_gc_object_shape_valid(body);
    case ${TYPES.array}:
      return !porf_gc_has_marked_type(body, type) && porf_gc_array_like_shape_valid(body);
    case ${TYPES.promise}:
      return !porf_gc_has_marked_type(body, type);
    case ${TYPES.__porffor_closureenv}:
    case ${TYPES.function}:
    case ${TYPES.map}:
    case ${TYPES.set}:
    case ${TYPES.weakmap}:
    case ${TYPES.weakset}:
    case ${TYPES.__porffor_generator}:
    case ${TYPES.__porffor_asyncgenerator}:
    case ${TYPES.symbol}:
    case ${TYPES.weakref}:
    case ${TYPES.error}:
    case ${TYPES.aggregateerror}:
    case ${TYPES.typeerror}:
    case ${TYPES.referenceerror}:
    case ${TYPES.syntaxerror}:
    case ${TYPES.rangeerror}:
    case ${TYPES.evalerror}:
    case ${TYPES.urierror}:
    case ${TYPES.suppressederror}:
    case ${TYPES.disposablestack}:
    case ${TYPES.asyncdisposablestack}:
    case ${TYPES.finalizationregistry}:
    case ${TYPES.regexp}:
    case ${TYPES.dataview}:
    case ${TYPES.uint8clampedarray}:
    case ${TYPES.uint8array}:
    case ${TYPES.int8array}:
    case ${TYPES.uint16array}:
    case ${TYPES.int16array}:
    case ${TYPES.uint32array}:
    case ${TYPES.int32array}:
    case ${TYPES.float16array}:
    case ${TYPES.float32array}:
    case ${TYPES.float64array}:
    case ${TYPES.bigint64array}:
    case ${TYPES.biguint64array}:
      return !porf_gc_has_marked_type(body, type);
  }
  return 0;
}

static void porf_gc_scan_typed(u32 body, u32 from, u32 to);
static void porf_gc_mark_typed_roots(void);
static void porf_gc_scan_body(i32 body, i32 type) {
  switch (type) {
    case ${TYPES.__porffor_typed}:
      porf_gc_scan_typed((u32)body, (u32)body, 0xFFFFFFFFu);
      break;
    case ${TYPES.__porffor_closureenv}: {
      const u32 parent = *(u32*)(MEM + body);
      if (parent != 0) porf_gc_mark_js((f64)parent, ${TYPES.__porffor_closureenv});
      const u32 count = *(u32*)(MEM + body + 4);
      for (u32 i = 0; i < count; i++) {
        const u32 slot = body + 8u + i * 16u;
        const u8 tag = *(u8*)(MEM + slot + 8);
        if (porf_gc_type_can_reference(tag)) porf_gc_mark_js(*(f64*)(MEM + slot), tag);
      }
      break;
    }
    case ${TYPES.object}: {
      const i32 proto = *(u32*)(MEM + body + 8);
      const i32 proto_type = *(u8*)(MEM + body + 5);
      if (proto != 0 || proto_type != ${TYPES.undefined}) porf_gc_mark_js((f64)proto, proto_type);
      const int shaped = *(u16*)(MEM + body + 6) != 0;
      u32 size = shaped ? *(u16*)(MEM + body) : *(u32*)(MEM + body);
      const i32 entries = *(u32*)(MEM + body + 12);
      if (entries != 0 && entries != body + 16) {
        porf_gc_mark_body(entries);
        porf_gc_set_kind(entries, shaped ? PORF_GC_KIND_OBJECT_VALUES : PORF_GC_KIND_OBJECT_ENTRIES);
        if (porf_gc_is_block_start(entries)) {
          const u32 max_size = shaped ? porf_gc_values_slots(porf_gc_block_size(entries)) : porf_gc_block_size(entries) / 20u;
          if (size > max_size) size = max_size;
        }
      }
      if (shaped) porf_gc_scan_object_values_range(entries, 0, size);
        else porf_gc_scan_object_entries_range(entries, 0, size);
      break;
    }
    case ${TYPES.array}:
      porf_gc_mark_array_like(body);
      break;
    case ${TYPES.__porffor_rope}: {
      const u32 buf = *(u32*)(MEM + body + 4), flat = *(u32*)(MEM + body + 8);
      porf_gc_mark_body(buf);
      if (flat != 0) porf_gc_mark_js((f64)flat, *(u32*)(MEM + buf + 8) ? ${TYPES.string} : ${TYPES.bytestring});
      break;
    }
    case ${TYPES.promise}:
      porf_gc_mark_promise_body(body);
      break;
    case ${TYPES.__porffor_generator}:
    case ${TYPES.__porffor_asyncgenerator}:
      porf_gc_scan_coro(body);
      break;
    case ${TYPES.function}: {
      const i32 env = *(u32*)(MEM + body + 4);
      if (env != 0) porf_gc_mark_js((f64)env, ${TYPES.__porffor_closureenv});
      break;
    }
    case ${TYPES.map}:
    case ${TYPES.set}: {
      const i32 keys = *(u32*)(MEM + body);
      const i32 vals = *(u32*)(MEM + body + 4);
      const i32 buckets = *(u32*)(MEM + body + 8);
      if (keys != 0) porf_gc_mark_js((f64)keys, ${TYPES.array});
      if (vals != 0) porf_gc_mark_js((f64)vals, ${TYPES.array});
      if (buckets != 0) porf_gc_mark_body(buckets);
      break;
    }
    case ${TYPES.weakmap}:
    case ${TYPES.weakset}: {
      const i32 keys = *(u32*)(MEM + body);
      const i32 vals = *(u32*)(MEM + body + 4);
      const i32 buckets = *(u32*)(MEM + body + 8);
      porf_gc_push(&porf_gc_weakmaps, (u32)body);
      porf_gc_mark_weak_array(keys);
      porf_gc_mark_weak_array(vals);
      if (buckets != 0) porf_gc_mark_body(buckets);
      break;
    }
    case ${TYPES.weakref}:
      porf_gc_push(&porf_gc_weakrefs, (u32)body);
      break;
    case ${TYPES.finalizationregistry}:
      porf_gc_scan_registry(body);
      break;
    case ${TYPES.symbol}: {
      const jsval v = porf_unpack(*(jsbits*)(MEM + body));
      porf_gc_mark_js(v.val, v.type);
      break;
    }
    case ${TYPES.error}:
    case ${TYPES.aggregateerror}:
    case ${TYPES.typeerror}:
    case ${TYPES.referenceerror}:
    case ${TYPES.syntaxerror}:
    case ${TYPES.rangeerror}:
    case ${TYPES.evalerror}:
    case ${TYPES.urierror}:
    case ${TYPES.suppressederror}:
    case ${TYPES.disposablestack}:
    case ${TYPES.asyncdisposablestack}: {
      const jsval v = porf_unpack(*(jsbits*)(MEM + body));
      porf_gc_mark_js(v.val, v.type);
      break;
    }
    case ${TYPES.regexp}: {
      porf_gc_mark_js((f64)(*(u32*)(MEM + body)), ${TYPES.bytestring});
      const i32 re_blob = *(u32*)(MEM + body + 12);
      if (re_blob != 0) porf_gc_mark_body(re_blob);
      const i32 re_names = *(u32*)(MEM + body + 16);
      if (re_names != 0) porf_gc_mark_js((f64)re_names, ${TYPES.array});
      break;
    }
    case ${TYPES.dataview}: {
      const i32 ptr = *(u32*)(MEM + body + 4);
      const i32 byte_offset = *(u32*)(MEM + body + 8);
      const i32 buffer = ptr - byte_offset - 4;
      if (ptr != 0) porf_gc_mark_body(buffer);
      break;
    }
    case ${TYPES.uint8clampedarray}:
    case ${TYPES.uint8array}:
    case ${TYPES.int8array}:
    case ${TYPES.uint16array}:
    case ${TYPES.int16array}:
    case ${TYPES.uint32array}:
    case ${TYPES.int32array}:
    case ${TYPES.float16array}:
    case ${TYPES.float32array}:
    case ${TYPES.float64array}:
    case ${TYPES.bigint64array}:
    case ${TYPES.biguint64array}: {
      const i32 ptr = *(u32*)(MEM + body + 4);
      if (ptr != 0) porf_gc_mark_body(ptr - *(u32*)(MEM + body + 8) - 4);
      break;
    }
  }
}

static void porf_gc_mark_js_now(f64 value, i32 type) {
  // proxies ([ target, handler ]) and builtin iterators are arrays
  if (type == ${TYPES.proxy}${ITERATOR_TYPES.map(x => ` || type == ${x}`).join('')}) type = ${TYPES.array};
  switch (type) {
    case ${TYPES.undefined}:
    case ${TYPES.number}:
    case ${TYPES.boolean}:
      return;
  }
  const i32 body = porf_gc_value_body(value, type);
  if (body == 0) return;
  // everything static with a layout is a root
  if (type == ${TYPES.__porffor_typed} || type == ${TYPES.__porffor_closureenv} && (u32)body >= porf_heap_base && porf_gc_kinds[porf_gc_gran(body)] == ${TYPES.__porffor_typed}) {
    if (porf_gc_mark_body(body)) porf_gc_enqueue_mark(body, ${TYPES.__porffor_typed});
    return;
  }
  // static strings hold no references and are never freed
  if ((u32)body < porf_heap_base && (type == ${TYPES.bytestring} || type == ${TYPES.string})) return;
  if (body > 0 && (u32)body >= porf_heap_base && (u32)body < porf_heap_top) {
    const u32 g = porf_gc_gran(body);
    u64* const mw = porf_gc_meta + porf_gc_widx(g);
    const u64 bit = 1ull << (g & 63u);
    if ((mw[PORF_GC_B_ALLOC] & bit) != 0ull) {
      if (porf_gc_minor_mode && (mw[PORF_GC_B_YOUNG] & bit) == 0ull) return;
      if ((mw[PORF_GC_B_MARK] & bit) != 0ull) {
        if (porf_gc_kinds[g] == (u8)type) {
          porf_gc_scan_young_seen |= porf_gc_minor_mode;
          return;
        }
        if (type == ${TYPES.object} && !porf_gc_object_shape_valid(body)) return;
        porf_gc_scan_young_seen |= porf_gc_minor_mode;
        if (porf_gc_should_rescan_marked_body(body, type)) {
          porf_gc_set_marked_type(body, type);
          porf_gc_enqueue_mark(body, type);
        }
        return;
      }
      if (type == ${TYPES.object} && !porf_gc_object_shape_valid(body)) return;
      porf_gc_scan_young_seen |= porf_gc_minor_mode;
      mw[PORF_GC_B_MARK] |= bit;
      porf_gc_set_marked_type(body, type);
      // leaf types hold no references to scan
      if (type == ${TYPES.bytestring} || type == ${TYPES.string} || type == ${TYPES.bigint} ||
          type == ${TYPES.date} || type == ${TYPES.arraybuffer} || type == ${TYPES.sharedarraybuffer} ||
          type == ${TYPES.numberobject} || type == ${TYPES.booleanobject}) return;
      porf_gc_enqueue_mark(body, type);
      return;
    }
  }
  if (!porf_gc_in_static(body)) return;
  switch (type) {
    case ${TYPES.object}:
      if (!porf_gc_object_shape_valid(body)) return;
      break;
    case ${TYPES.array}:
      if (!porf_gc_array_like_shape_valid(body)) return;
      break;
    case ${TYPES.promise}:
      return;
    case ${TYPES.__porffor_generator}:
    case ${TYPES.__porffor_asyncgenerator}:
      return;
    case ${TYPES.string}:
    case ${TYPES.bytestring}:
    case ${TYPES.function}:
    case ${TYPES.bigint}:
    case ${TYPES.symbol}:
    case ${TYPES.regexp}:
    case ${TYPES.date}:
    case ${TYPES.map}:
    case ${TYPES.set}:
    case ${TYPES.weakmap}:
    case ${TYPES.weakset}:
    case ${TYPES.weakref}:
    case ${TYPES.error}:
    case ${TYPES.aggregateerror}:
    case ${TYPES.typeerror}:
    case ${TYPES.referenceerror}:
    case ${TYPES.syntaxerror}:
    case ${TYPES.rangeerror}:
    case ${TYPES.evalerror}:
    case ${TYPES.urierror}:
    case ${TYPES.suppressederror}:
    case ${TYPES.disposablestack}:
    case ${TYPES.asyncdisposablestack}:
    case ${TYPES.finalizationregistry}:
      break;
    default:
      return;
  }
  if (!porf_gc_mark_static(body, type)) return;
  porf_gc_enqueue_mark(body, type);
}

// once the heap outgrows the caches, edges wait in a ring while their mark bits, kind and header are prefetched
#define PORF_GC_RING 16u
#ifdef __TINYC__
#define porf_gc_prefetch(p) ((void)(p))
#else
#define porf_gc_prefetch(p) __builtin_prefetch(p)
#endif
struct porf_gc_ring_item { f64 value; i32 type; };
static struct porf_gc_ring_item porf_gc_ring[PORF_GC_RING];
static u32 porf_gc_ring_head = 0, porf_gc_ring_len = 0;
static int porf_gc_prefetching = 0;
static void porf_gc_mark_js(f64 value, i32 type) {
  if (!porf_gc_prefetching) {
    porf_gc_mark_js_now(value, type);
    return;
  }
  const i32 body = (i32)value;
  if (body == 0 && type != ${TYPES.bigint}) return;
  if ((u32)body < porf_heap_base && (type == ${TYPES.bytestring} || type == ${TYPES.string})) return;
  if (body > 0 && (u32)body >= porf_heap_base && (u32)body < porf_heap_top) {
    const u32 g = porf_gc_gran(body);
    porf_gc_prefetch(porf_gc_meta + porf_gc_widx(g));
    porf_gc_prefetch(porf_gc_kinds + g);
    porf_gc_prefetch(MEM + body);
  }
  if (porf_gc_ring_len == PORF_GC_RING) {
    const struct porf_gc_ring_item item = porf_gc_ring[porf_gc_ring_head];
    porf_gc_ring[porf_gc_ring_head] = (struct porf_gc_ring_item){ value, type };
    porf_gc_ring_head = (porf_gc_ring_head + 1u) & (PORF_GC_RING - 1u);
    porf_gc_mark_js_now(item.value, item.type);
    return;
  }
  porf_gc_ring[(porf_gc_ring_head + porf_gc_ring_len++) & (PORF_GC_RING - 1u)] = (struct porf_gc_ring_item){ value, type };
}
// looked at a little after they leave the queue, fetched in between
#define PORF_GC_AHEAD 8u
static void porf_gc_drain_mark_queue(void) {
  u32 ahead[PORF_GC_AHEAD] = { 0 }, at = 0, waiting = 0;
  for (;;) {
    if (porf_gc_mark_queue_len > 0) {
      const struct porf_gc_mark_item item = porf_gc_mark_queue[--porf_gc_mark_queue_len];
      if (item.type != ${TYPES.__porffor_typed}) porf_gc_scan_body((i32)item.body, item.type);
      else if (!porf_gc_prefetching) porf_gc_scan_typed(item.body, item.body, 0xFFFFFFFFu);
      else {
        porf_gc_prefetch(MEM + item.body);
        const u32 body = ahead[at];
        ahead[at] = item.body;
        at = (at + 1u) & (PORF_GC_AHEAD - 1u);
        if (body != 0) porf_gc_scan_typed(body, body, 0xFFFFFFFFu); else waiting++;
      }
    } else if (waiting > 0) {
      const u32 body = ahead[at];
      ahead[at] = 0;
      at = (at + 1u) & (PORF_GC_AHEAD - 1u);
      if (body != 0) { waiting--; porf_gc_scan_typed(body, body, 0xFFFFFFFFu); }
    } else if (porf_gc_ring_len > 0) {
      const struct porf_gc_ring_item item = porf_gc_ring[porf_gc_ring_head];
      porf_gc_ring_head = (porf_gc_ring_head + 1u) & (PORF_GC_RING - 1u);
      porf_gc_ring_len--;
      porf_gc_mark_js_now(item.value, item.type);
    } else break;
  }
}

static void porf_gc_scan_object_entries_range(i32 entries, u32 from, u32 to) {
  for (u32 i = from; i < to; i++) {
    const i32 entry = entries + (i32)(i * 20u);
    const i32 key_type = *(u8*)(MEM + entry + 18);
    const u32 key = *(u32*)(MEM + entry + 4);
    if (key >= porf_heap_base && porf_gc_type_can_reference(key_type)) porf_gc_mark_js((f64)key, key_type);
    const u8 flags = *(u8*)(MEM + entry + 16);
    if ((flags & 1u) != 0u) {
      const u32 get = *(u32*)(MEM + entry + 8);
      const u32 set = *(u32*)(MEM + entry + 12);
      if (get != 0) porf_gc_mark_js((f64)get, ${TYPES.function});
      if (set != 0) porf_gc_mark_js((f64)set, ${TYPES.function});
    } else {
      const i32 value_type = *(u8*)(MEM + entry + 17);
      if (porf_gc_type_can_reference(value_type)) porf_gc_mark_js(porf_load_un_f64(MEM + entry + 8), value_type);
    }
  }
}

// slots of a values block: groups of 8 types then 8 values, a single partial group under 72 bytes
static u32 porf_gc_values_slots(u32 bytes) {
  if (bytes < 72u) return bytes < 8u ? 0u : (bytes - 8u) / 8u;
  return (bytes / 72u) * 8u;
}

static void porf_gc_scan_object_values_range(i32 values, u32 from, u32 to) {
  const u32 heap_base = porf_heap_base;
  for (u32 i = from; i < to; ) {
    const u32 g = i >> 3;
    const u32 g_end = (g + 1u) << 3;
    const u32 lim = to < g_end ? to : g_end;
    const u32 base = (u32)values + g * 72u;
    const u8* const types = MEM + base;
    const f64* const vals = (const f64*)(MEM + base + 8u);
    for (u32 r = i & 7u, rlim = lim - (g << 3); r < rlim; r++) {
      const u8 type = types[r];
      if (type <= ${TYPES.boolean}) continue;
      if (type == 255u) {
        const u8* const p = MEM + base + 8u + (r << 3);
        const u32 get = *(const u32*)p;
        const u32 set = *(const u32*)(p + 4);
        if (get != 0) porf_gc_mark_js((f64)get, ${TYPES.function});
        if (set != 0) porf_gc_mark_js((f64)set, ${TYPES.function});
      } else {
        const f64 v = vals[r];
        if ((type == ${TYPES.bytestring} || type == ${TYPES.string}) && (u32)v < heap_base) continue;
        porf_gc_mark_js(v, type);
      }
    }
    i = lim;
  }
}

static void porf_gc_scan_object_values(i32 values) {
  if (!porf_gc_is_block_start(values)) return;
  porf_gc_scan_object_values_range(values, 0, porf_gc_values_slots(porf_gc_block_size(values)));
}

// collected strings leave __Porffor_object_keyIndex and appendKnown, static ones stay
static void porf_gc_clean_key_cache(u32* cache) {
  for (u32 i = 0; i < 1024u * 4u; i += 4u) if (cache[i] >= porf_heap_base) cache[i] = 0;
  for (u32 i = 1024u * 4u; i < 1024u * 9u; i += 5u) if (cache[i] >= porf_heap_base) cache[i] = 0;
}

// shapes live forever, minor collections skip the first *old
static void porf_gc_mark_shapes(i32 table, i32 count, i32* old) {
  if (table == 0) return;
  porf_gc_mark_raw(table);
  i32 i = porf_gc_minor_mode && *old > 4 ? *old : 4;
  if (porf_gc_promote) *old = count;
  for (; i < count; i++) {
    const i32 node = table + i * 24;
    porf_gc_mark_raw(*(u32*)(MEM + node + 8));
    porf_gc_mark_raw(*(u32*)(MEM + node + 12));
    const u32 key = *(u32*)(MEM + node + 16);
    const u8 key_type = *(u8*)(MEM + node + 21);
    if (key >= porf_heap_base && porf_gc_type_can_reference(key_type)) porf_gc_mark_js((f64)key, key_type);
  }
}

static void porf_gc_scan_object_entries(i32 entries) {
  if (!porf_gc_is_block_start(entries)) return;
  const u32 bytes = porf_gc_block_size(entries);
  u32 count = bytes / 20u;
  // 16 to 32768 entries, their key index follows, 5 bytes each (see indexedCapacity)
  if (bytes >= 400u && bytes < 65536u * 20u) for (count = 16; count < 32768u && count * 50u <= bytes;) count *= 2u;
  porf_gc_scan_object_entries_range(entries, 0, count);
}

// minors skip the promoted prefix (entries are in creation order), returns whether anything new was marked
static int porf_gc_mark_underlying_store(i32 body) {
  if (!porf_gc_is_block_start(body)) return 0;
  porf_gc_mark_body(body);
  porf_gc_set_kind(body, PORF_GC_KIND_UNDERLYING_STORE);

  const u32 len = *(u32*)(MEM + body);
  u32 start = 0;
  if (porf_gc_minor_mode) {
    u32 p = porf_gc_underlying_old <= len ? porf_gc_underlying_old : 0u;
    while (p < len) {
      const i32 underlying = *(u32*)(MEM + body + 8 + (i32)(p * 16u) + 8);
      if (underlying <= 0 || porf_gc_bit(PORF_GC_B_YOUNG, porf_gc_gran(underlying)) != 0u) break;
      p++;
    }
    porf_gc_underlying_old = p;
    start = p;
  }
  int changed, any = 0;
  do {
    changed = 0;
    for (u32 i = start; i < len; i++) {
      const i32 base = body + 8 + (i32)(i * 16u);
      const jsval original = porf_unpack(*(jsbits*)(MEM + base));
      const i32 underlying = *(u32*)(MEM + base + 8);

      if (!porf_gc_in_static(porf_gc_value_body(original.val, original.type)) && !porf_gc_is_marked_js(original.val, original.type)) continue;
      if (underlying == 0) continue;

      const int marked_before = porf_gc_is_marked_js((f64)(u32)underlying, ${TYPES.object});
      porf_gc_mark_js_now((f64)(u32)underlying, ${TYPES.object});
      if (!marked_before && porf_gc_is_marked_js((f64)(u32)underlying, ${TYPES.object})) changed = 1;
    }

    if (changed) porf_gc_drain_mark_queue();
    any |= changed;
  } while (changed);
  return any;
}

// drops entries whose original died, returns whether any were removed
static int porf_gc_compact_underlying_store(i32 body) {
  if (!porf_gc_is_block_start(body)) return 1;
  const u32 len = *(u32*)(MEM + body);
  const u32 start = porf_gc_minor_mode ? porf_gc_underlying_old : 0u;
  u32 out = start;
  for (u32 i = start; i < len; i++) {
    const i32 base = body + 8 + (i32)(i * 16u);
    const jsval original = porf_unpack(*(jsbits*)(MEM + base));
    if (!porf_gc_in_static(porf_gc_value_body(original.val, original.type)) && !porf_gc_is_marked_js(original.val, original.type)) continue;

    if (out != i) {
      const i32 dst = body + 8 + (i32)(out * 16u);
      *(u64*)(MEM + dst) = *(u64*)(MEM + base);
      *(u32*)(MEM + dst + 8) = *(u32*)(MEM + base + 8);
      *(u32*)(MEM + dst + 12) = *(u32*)(MEM + base + 12);
    }

    out++;
  }

  *(u32*)(MEM + body) = out;
  // every survivor of a major collection is promoted by its sweep
  if (!porf_gc_minor_mode) porf_gc_underlying_old = out;
  return out != len;
}

static void porf_gc_scan_regex_cache(i32 cache) {
  while (cache != 0 && porf_gc_is_block_start(cache)) {
    porf_gc_mark_js((f64)(*(u32*)(MEM + cache + 4)), ${TYPES.bytestring});
    porf_gc_mark_js((f64)(*(u32*)(MEM + cache + 8)), ${TYPES.bytestring});
    const i32 cache_blob = *(u32*)(MEM + cache + 12);
    if (cache_blob != 0) porf_gc_mark_body(cache_blob);
    const i32 cache_names = *(u32*)(MEM + cache + 16);
    if (cache_names != 0) porf_gc_mark_js((f64)cache_names, ${TYPES.array});
    cache = *(u32*)(MEM + cache);
  }
}

static void porf_gc_mark_regex_cache(i32 cache) {
  for (i32 entry = cache; entry != 0 && porf_gc_is_block_start(entry); entry = *(u32*)(MEM + entry)) {
    porf_gc_mark_body(entry);
    porf_gc_set_kind(entry, PORF_GC_KIND_REGEX_CACHE);
  }
  // scanning walks the rest of the chain itself
  porf_gc_scan_regex_cache(cache);
}

static void porf_gc_scan_kind_block(i32 body) {
  if (!porf_gc_is_block_start(body)) return;
  const u32 kind = porf_gc_kind(body);
  switch (kind) {
    case PORF_GC_KIND_OBJECT_ENTRIES:
      porf_gc_scan_object_entries(body);
      break;
    case PORF_GC_KIND_OBJECT_VALUES:
      porf_gc_scan_object_values(body);
      break;
    case PORF_GC_KIND_ARRAY_ENTRIES:
      porf_gc_mark_array_entries(body, porf_gc_block_size(body) / 8u);
      break;
    case PORF_GC_KIND_FUNCTION: {
      const i32 env = *(u32*)(MEM + body + 4);
      if (env != 0) porf_gc_mark_js((f64)env, ${TYPES.__porffor_closureenv});
      break;
    }
    // weak, only porf_gc_mark_underlying_stores marks its entries: a stray reference must not keep every key alive
    case PORF_GC_KIND_UNDERLYING_STORE:
      break;
    case PORF_GC_KIND_REGEX_CACHE:
      porf_gc_scan_regex_cache(body);
      break;
    case PORF_GC_KIND_PROMISE_REACTION:
      porf_gc_scan_promise_reaction((u32)body);
      break;
    case PORF_GC_KIND_CORO:
      porf_gc_scan_coro(body);
      break;
    default:
      if (kind >= 1u && kind <= 195u) porf_gc_scan_body(body, (i32)kind);
      break;
  }
}

static u32 porf_gc_weakmap_hash(f64 key) {
  u32 hash = (u32)key;
  hash = hash >> 3;
  hash ^= hash >> 16;
  hash *= 0x7feb352d;
  hash ^= hash >> 15;
  return hash;
}

static void porf_gc_weakmap_insert_bucket(i32 buckets, u32 capacity, f64 key, u32 index) {
  if (buckets == 0 || capacity == 0) return;
  u32 slot = porf_gc_weakmap_hash(key) & (capacity - 1u);
  while (1) {
    const i32 bucket_ptr = buckets + (i32)(slot * 4u);
    if (*(u32*)(MEM + bucket_ptr) == 0u) {
      *(u32*)(MEM + bucket_ptr) = index + 1u;
      return;
    }
    slot = (slot + 1u) & (capacity - 1u);
  }
}

static i32 porf_gc_array_entries_shallow(i32 arr, u32* len_out) {
  if (arr == 0) { *len_out = 0; return 0; }
  u32 len = *(u32*)(MEM + arr);
  const i32 entries = *(u32*)(MEM + arr + 4);
  const u32 capacity = *(u32*)(MEM + arr + 8);
  if (len > capacity) len = capacity;
  if (entries != arr + 16) porf_gc_mark_body(entries);
  *len_out = len;
  return entries;
}

// a minor gc starts a weakmap at its first entry that may be young
static inline u32 porf_gc_weakmap_from(i32 body, u32 len) {
  const u32 from = porf_gc_minor_mode ? *(u32*)(MEM + body + 20) : 0u;
  return from < len ? from : len;
}

// only weakmaps and weaksets trace their arrays, card scans skip them
static void porf_gc_mark_weak_array(i32 arr) {
  if (arr == 0) return;
  porf_gc_mark_body(arr);
  porf_gc_set_kind(arr, PORF_GC_KIND_WEAK);
  const i32 entries = *(u32*)(MEM + arr + 4);
  if (entries != arr + 16) {
    // marked here so the card is kept while they are young
    porf_gc_mark_body(entries);
    porf_gc_set_kind(entries, PORF_GC_KIND_WEAK);
  }
}

// static objects and functions are never collected
static PORF_NOINLINE int porf_gc_weak_alive(jsval v) {
  return porf_gc_in_static(porf_gc_value_body(v.val, v.type)) || porf_gc_is_marked_js(v.val, v.type);
}

static int porf_gc_mark_weakmap_values_once(void) {
  int changed = 0;
  for (i32 w = 0; w < porf_gc_weakmaps.len; w++) {
    const i32 body = (i32)porf_gc_weakmaps.items[w];
    if (!porf_gc_is_block_start(body)) continue;
    const i32 keys = *(u32*)(MEM + body);
    const i32 vals = *(u32*)(MEM + body + 4);
    u32 keys_len = 0, vals_len = 0;
    const i32 keys_entries = porf_gc_array_entries_shallow(keys, &keys_len);
    const i32 vals_entries = porf_gc_array_entries_shallow(vals, &vals_len);
    const u32 len = keys_len < vals_len ? keys_len : vals_len;
    for (u32 i = porf_gc_weakmap_from(body, len); i < len; i++) {
      const jsbits key_bits = *(jsbits*)(MEM + keys_entries + ((u64)i << 3));
      if (key_bits == 0xffffffffffffffffull) continue;
      if (!porf_gc_weak_alive(porf_unpack(key_bits))) continue;
      const jsval val = porf_unpack(*(jsbits*)(MEM + vals_entries + ((u64)i << 3)));
      const int marked_before = porf_gc_is_marked_js(val.val, val.type);
      porf_gc_mark_js_now(val.val, val.type);
      if (!marked_before && porf_gc_is_marked_js(val.val, val.type)) changed = 1;
    }
  }
  return changed;
}

static int porf_gc_young_value(jsval v) {
  if (!porf_gc_type_can_reference(v.type)) return 0;
  const i32 body = porf_gc_value_body(v.val, v.type);
  return (u32)body >= porf_heap_base && porf_gc_is_block_start(body) && porf_gc_bit(PORF_GC_B_YOUNG, porf_gc_gran(body)) != 0u;
}
static void porf_gc_sweep_weakmaps(void) {
  for (i32 w = 0; w < porf_gc_weakmaps.len; w++) {
    const i32 body = (i32)porf_gc_weakmaps.items[w];
    if (!porf_gc_is_block_start(body)) continue;
    const i32 keys = *(u32*)(MEM + body);
    const i32 vals = *(u32*)(MEM + body + 4);
    const i32 buckets = *(u32*)(MEM + body + 8);
    const u32 capacity = *(u32*)(MEM + body + 12);
    u32 keys_len = 0, vals_len = 0;
    const i32 keys_entries = porf_gc_array_entries_shallow(keys, &keys_len);
    const i32 vals_entries = porf_gc_array_entries_shallow(vals, &vals_len);
    // weaksets have no values
    const u32 len = vals == 0 || keys_len < vals_len ? keys_len : vals_len;
    // a minor gc only tombstones dead young keys: keys never move, and lookups skip a bucket whose key is a tombstone
    const int rebuild = !porf_gc_minor_mode && buckets != 0 && capacity != 0;
    if (rebuild) memset(MEM + buckets, 0, (size_t)capacity * 4u);
    for (u32 i = porf_gc_weakmap_from(body, len); i < len; i++) {
      const i32 key_ptr = keys_entries + (i32)((u64)i << 3);
      const jsbits key_bits = *(jsbits*)(MEM + key_ptr);
      if (key_bits == 0xffffffffffffffffull) continue;
      const jsval key = porf_unpack(key_bits);
      if (porf_gc_weak_alive(key)) {
        if (rebuild) porf_gc_weakmap_insert_bucket(buckets, capacity, key.val, i);
        continue;
      }
      *(jsbits*)(MEM + key_ptr) = 0xffffffffffffffffull;
      if (vals != 0) *(jsbits*)(MEM + vals_entries + ((u64)i << 3)) = JV_UNDEFINED_BITS;
      *(u32*)(MEM + body + 16) += 1u;
    }
    // young keys and values are only seen through the weakmap, so the next minor gc revisits it from the first
    u32 first_young = len;
    if (porf_gc_minor_mode) for (u32 i = porf_gc_weakmap_from(body, len); i < len; i++) {
      const jsbits key_bits = *(jsbits*)(MEM + keys_entries + ((u64)i << 3));
      if (key_bits == 0xffffffffffffffffull) continue;
      if (porf_gc_young_value(porf_unpack(key_bits)) || (vals != 0 && porf_gc_young_value(porf_unpack(*(jsbits*)(MEM + vals_entries + ((u64)i << 3)))))) {
        first_young = i;
        porf_gc_cards[(u32)body >> 9] = 1;
        break;
      }
    }
    *(u32*)(MEM + body + 20) = first_young;
  }
}

// weakref targets used in the current job stay alive
static jsbits* porf_weak_kept = NULL;
static i32 porf_weak_kept_len = 0, porf_weak_kept_cap = 0;
static u32 porf_weak_job = 1;
${st}void porf_weak_keep(u32 ref) {
  if (*(u32*)(MEM + ref + 8) == porf_weak_job) return;
  *(u32*)(MEM + ref + 8) = porf_weak_job;
  if (porf_weak_kept_len == porf_weak_kept_cap) {
    porf_weak_kept_cap = porf_weak_kept_cap == 0 ? 64 : porf_weak_kept_cap * 2;
    porf_weak_kept = realloc(porf_weak_kept, (size_t)porf_weak_kept_cap * sizeof(jsbits));
    if (!porf_weak_kept) abort();
  }
  porf_weak_kept[porf_weak_kept_len++] = *(jsbits*)(MEM + ref);
}
${st}void porf_weak_job_end(void) {
  porf_weak_kept_len = 0;
  porf_weak_job++;
}
static void porf_gc_mark_weak_kept(void) {
  for (i32 i = 0; i < porf_weak_kept_len; i++) porf_gc_mark_jsbits(porf_weak_kept[i]);
}

// a weakref is never older than its target
static void porf_gc_clear_weakrefs(void) {
  for (i32 i = 0; i < porf_gc_weakrefs.len; i++) {
    jsbits* const target = (jsbits*)(MEM + porf_gc_weakrefs.items[i]);
    if (!porf_gc_weak_alive(porf_unpack(*target))) *target = JV_UNDEFINED_BITS;
  }
}

// minor gcs start at the first cell that may be young
static inline u32 porf_gc_registry_from(i32 body) {
  return porf_gc_minor_mode ? *(u32*)(MEM + body + 4) : 1u;
}
static void porf_gc_scan_registry(i32 body) {
  const i32 cells = *(u32*)(MEM + body);
  porf_gc_mark_weak_array(cells);
  u32 len = 0;
  const jsbits* const entries = (const jsbits*)(MEM + porf_gc_array_entries_shallow(cells, &len));
  porf_gc_mark_jsbits(entries[0]);
  for (u32 i = porf_gc_registry_from(body); i < len; i += 3u) porf_gc_mark_jsbits(entries[i + 1u]);
  porf_gc_push(&porf_gc_registries, (u32)body);
}
static void porf_gc_sweep_registries(void) {
  for (i32 r = 0; r < porf_gc_registries.len; r++) {
    const i32 body = (i32)porf_gc_registries.items[r];
    u32 len = 0;
    jsbits* const entries = (jsbits*)(MEM + porf_gc_array_entries_shallow(*(u32*)(MEM + body), &len));
    int dead = 0;
    for (u32 i = porf_gc_registry_from(body); i < len; i += 3u) {
      if (entries[i] == 0xffffffffffffffffull) continue;
      if (!porf_gc_weak_alive(porf_unpack(entries[i + 2u]))) entries[i + 2u] = JV_UNDEFINED_BITS;
      if (porf_gc_weak_alive(porf_unpack(entries[i]))) continue;
      entries[i] = 0xffffffffffffffffull;
      dead = 1;
    }
    if (dead) porf_gc_push(&porf_gc_dead_registries, (u32)body);
    // survivors stay young when nothing is promoted
    if (porf_gc_promote) *(u32*)(MEM + body + 4) = len;
  }
}
static void porf_gc_mark_dead_registries(void) {
  for (i32 i = 0; i < porf_gc_dead_registries.len; i++) porf_gc_mark_js((f64)porf_gc_dead_registries.items[i], ${TYPES.finalizationregistry});
}
// a registry with cells to clean up, 0 when there are none
${st}u32 porf_finalization_take(void) {
  return porf_gc_dead_registries.len == 0 ? 0u : porf_gc_dead_registries.items[--porf_gc_dead_registries.len];
}

// weakmap values and underlying objects can each make the other reachable
static void porf_gc_process_weakmaps(void) {
  while (porf_gc_mark_weakmap_values_once() | porf_gc_mark_underlying_stores()) porf_gc_drain_mark_queue();
  porf_gc_sweep_weakmaps();
  porf_gc_clear_weakrefs();
  porf_gc_sweep_registries();
  porf_gc_compact_underlying_stores();
}

static void porf_gc_cons_candidate(u32 c);
static void porf_gc_cons_f64(f64 d) {
  if (d > 0.0 && d < 4294967296.0) {
    const i64 iv = (i64)d;
    if ((f64)iv == d) porf_gc_cons_candidate((u32)(u64)iv);
  }
  // heap bigints hold 2^51 + ptr
  if (d >= 2251799813685248.0 && d < 2251804108652544.0) porf_gc_cons_candidate((u32)(d - 2251799813685248.0));
}
static void porf_gc_cons_mark_block(i32 body) {
  if (!porf_gc_mark_body(body)) return;
  const u32 kind = porf_gc_kinds[porf_gc_gran(body)];
  if (kind != 0u) { porf_gc_scan_kind_block(body); return; }
  if (porf_gc_object_shape_valid(body)) { porf_gc_enqueue_mark(body, ${TYPES.object}); return; }
  if (porf_gc_array_like_shape_valid(body)) { porf_gc_enqueue_mark(body, ${TYPES.array}); return; }
  const u32 size = porf_gc_block_size(body);
  for (u32 off = 0; off + 4u <= size; off += 4u) porf_gc_cons_candidate(*(u32*)(MEM + body + off));
  for (u32 off = 0; off + 8u <= size; off += 8u) porf_gc_cons_f64(*(f64*)(MEM + body + off));
}
static void porf_gc_cons_candidate(u32 c) {
  if (c < porf_heap_base || c >= porf_heap_top) return;
  const u32 pg = c >> PORF_GC_SPAGE_SHIFT;
  const u8 k = porf_gc_page_kind[pg];
  u32 base;
  if (k == PORF_GC_PK_SMALL) {
    const u32 cls = porf_gc_pages[pg].cls;
    const u32 sa = porf_gc_chunk_start(pg);
    base = sa + ((c - sa) / cls) * cls;
  } else if (k == PORF_GC_PK_SPAN) {
    base = pg << PORF_GC_SPAGE_SHIFT;
  } else if (k == PORF_GC_PK_TAIL) {
    base = porf_gc_pages[pg].aux << PORF_GC_SPAGE_SHIFT;
  } else return;
  porf_gc_cons_mark_block((i32)base);
}
static void porf_gc_cons_scan_range(const u64* lo, const u64* hi) {
  for (const u64* w = lo; w < hi; w++) {
    const u64 v = *w;
    if (v == 0) continue;
    porf_gc_cons_candidate((u32)v);
    porf_gc_cons_candidate((u32)(v >> 32));
    // absolute pointers, for MEM off a 4GB boundary
    const u64 rel = v - (u64)(uintptr_t)MEM;
    if (rel < (1ull << 32)) porf_gc_cons_candidate((u32)rel);
    f64 d;
    memcpy(&d, w, 8);
    porf_gc_cons_f64(d);
  }
}

static void porf_gc_mark_cons_roots(void) {
  const u64* const hi = (const u64*)porf_c_stack_top;
  const u64* lo = porf_gc_stack_from;
  if (lo != NULL) porf_gc_cons_scan_range(porf_gc_regs, porf_gc_regs + 20);
  else {
    jmp_buf all;
    memset(&all, 0, sizeof(all)); // not all of it is written
    if (_setjmp(all) == 0) porf_gc_cons_scan_range((const u64*)&all, (const u64*)((const char*)&all + sizeof(all)));
    volatile u64 anchor = 0;
    lo = (const u64*)(((uintptr_t)&anchor + 7) & ~(uintptr_t)7);
  }
  if ((uintptr_t)lo < porf_gc_stack_lo) porf_gc_stack_lo = (uintptr_t)lo;
  if (lo < hi) porf_gc_cons_scan_range(lo, hi);
  if (porf_try_depth > 0) {
#if defined(__x86_64__) && defined(__GLIBC__)
    // all but the scrambled ones
    for (i32 i = 0; i < porf_try_depth; i++) {
      const u64* const saved = (const u64*)(porf_try_data + i);
      porf_gc_cons_scan_range(saved, saved + 1);
      porf_gc_cons_scan_range(saved + 2, saved + 6);
    }
#else
    porf_gc_cons_scan_range((const u64*)porf_try_data, (const u64*)(porf_try_data + porf_try_depth));
#endif
  }
  porf_gc_mark_promise_jobs();
  porf_gc_mark_coro_roots();
  porf_gc_drain_mark_queue();
}

// array entries take per-slot cards (porf_arr_set), object entries their owner's
static void porf_gc_scan_card_object(u32 base, u32 from, u32 to) {
  const u8 kind = porf_gc_kinds[porf_gc_gran(base)];
  if (kind == PORF_GC_KIND_ARRAY_ENTRIES) {
    const u32 bs = porf_gc_block_size((i32)base);
    u32 lo = from > base ? from : base;
    const u32 hi = base + bs < to ? base + bs : to;
    lo = base + (((lo - base) >> 3) << 3);
    if (hi > lo) porf_gc_mark_array_entries((i32)lo, (hi - lo) / 8u);
    return;
  }
  if (kind == PORF_GC_KIND_OBJECT_ENTRIES || kind == PORF_GC_KIND_OBJECT_VALUES || kind == PORF_GC_KIND_WEAK) return;
  if (kind == ${TYPES.__porffor_typed}) { porf_gc_scan_typed(base, from, to); return; }
  porf_gc_scan_kind_block((i32)base);
}

static void porf_gc_scan_card(u32 card) {
  const u32 from = card << 9;
  const u32 to = from + 512u;
  const u32 pg = from >> PORF_GC_SPAGE_SHIFT;
  const u8 k = porf_gc_page_kind[pg];
  if (k == PORF_GC_PK_SMALL) {
    const u32 cls = porf_gc_pages[pg].cls;
    const u32 sa = porf_gc_chunk_start(pg);
    const u32 base = sa + ((from - sa) / cls) * cls;
    const u32 g0 = porf_gc_gran(base), g1 = g0 + ((to - base + 15u) >> 4);
    for (u32 g = g0; g < g1; g = (g | 63u) + 1u) {
      const u64* const w = porf_gc_meta + porf_gc_widx(g);
      u64 bits = w[PORF_GC_B_ALLOC] & ~w[PORF_GC_B_YOUNG] & (~0ull << (g & 63u));
      if ((g | 63u) >= g1) bits &= (1ull << (g1 & 63u)) - 1ull;
      for (; bits != 0ull; bits &= bits - 1ull) porf_gc_scan_card_object(base + (((g & ~63u) + (u32)__builtin_ctzll(bits) - g0) << 4), from, to);
    }
    return;
  }
  u32 head;
  if (k == PORF_GC_PK_SPAN) head = pg;
  else if (k == PORF_GC_PK_TAIL) head = porf_gc_pages[pg].aux;
  else return;
  const u32 base = head << PORF_GC_SPAGE_SHIFT;
  if (porf_gc_old_block(base)) porf_gc_scan_card_object(base, from, to);
}

static void porf_gc_scan_cards(void) {
  const u32 c_lo = porf_heap_base >> 9;
  const u32 c_hi = porf_heap_top >> 9;
  for (u32 cw = c_lo & ~7u; cw < c_hi; cw += 8u) {
    u64 w8;
    memcpy(&w8, porf_gc_cards + cw, 8);
    if (w8 == 0) continue;
    for (u32 j = 0; j < 8u; j++) {
      const u32 c = cw + j;
      if (c < c_lo || c >= c_hi || porf_gc_cards[c] == 0) continue;
      porf_gc_scan_young_seen = 0;
      porf_gc_scan_card(c);
      porf_gc_drain_mark_queue();
      porf_gc_cards[c] = porf_gc_scan_young_seen;
    }
  }
}

static void porf_gc_partial_push(u32 pg) {
  struct porf_gc_page* m = &porf_gc_pages[pg];
  if ((m->flags & PORF_GC_PF_PARTIAL) != 0u) return;
  m->flags |= PORF_GC_PF_PARTIAL;
  m->aux = porf_gc_partial[m->cidx];
  porf_gc_partial[m->cidx] = pg + 1u;
}

static void porf_gc_partial_remove(u32 pg) {
  struct porf_gc_page* m = &porf_gc_pages[pg];
  u32* link = &porf_gc_partial[m->cidx];
  while (*link != 0) {
    const u32 cur = *link - 1u;
    if (cur == pg) {
      *link = porf_gc_pages[cur].aux;
      m->aux = 0;
      m->flags &= (u8)~PORF_GC_PF_PARTIAL;
      return;
    }
    link = &porf_gc_pages[cur].aux;
  }
}

// a minor gc promotes all survivors or none, so promoted blocks need no card
// gives whether the page has young blocks left
static int porf_gc_sweep_page_small(u32 pg, int minor, u64* young_bytes, u64* live_bytes) {
  struct porf_gc_page* m = &porf_gc_pages[pg];
  const u32 cls = m->cls;
  const u32 npg = porf_gc_cls_pages[m->cidx];
  u64* blk = porf_gc_meta + ((size_t)pg << 5);
  const u64 keep = porf_gc_promote ? 0ull : ~0ull;
  u32 live = 0;
  u64 left = 0;
  for (u32 w = 0; w < npg * 8u; w++) {
    u64* grp = blk + ((size_t)w << 2);
    const u64 mk = grp[1], y = grp[2];
    const u64 a = grp[0] & ~(minor ? y & ~mk : ~mk);
    *young_bytes += (u64)__builtin_popcountll(y & mk) * cls;
    grp[0] = a;
    grp[1] = 0;
    left |= grp[2] = y & mk & keep;
    live += (u32)__builtin_popcountll(a);
  }
  if (live == 0) {
    if ((m->flags & PORF_GC_PF_PARTIAL) != 0u) porf_gc_partial_remove(pg);
    m->flags = 0;
    m->cursor = 0;
    porf_gc_release_run(pg, npg);
    return 0;
  }
  *live_bytes += (u64)live * cls;
  m->cursor = 0;
  if (live < (u32)porf_gc_cls_slots[m->cidx]) porf_gc_partial_push(pg);
  return left != 0;
}

static int porf_gc_sweep_span(u32 pg, int minor, u64* young_bytes, u64* live_bytes) {
  struct porf_gc_page* m = &porf_gc_pages[pg];
  const u32 npg = m->aux;
  const u32 body = pg << PORF_GC_SPAGE_SHIFT;
  const u32 g = porf_gc_gran(body);
  const int young = porf_gc_bit(PORF_GC_B_YOUNG, g) != 0u;
  const int marked = porf_gc_bit(PORF_GC_B_MARK, g) != 0u;
  if (minor && !young) { *live_bytes += (u64)npg * PORF_GC_SPAGE; return 0; }
  if (porf_gc_promote || !marked) porf_gc_bit_clear(PORF_GC_B_YOUNG, g);
  if (!marked) {
    porf_gc_bit_clear(PORF_GC_B_ALLOC, g);
    m->flags = 0;
    porf_gc_release_run(pg, npg);
    return 0;
  }
  porf_gc_bit_clear(PORF_GC_B_MARK, g);
  *live_bytes += (u64)npg * PORF_GC_SPAGE;
  if (young) *young_bytes += (u64)npg * PORF_GC_SPAGE;
  return !porf_gc_promote;
}

// os pages can be larger than gc pages (16KB on arm64 macos), never touch a partial one
static uintptr_t porf_os_page = 0;
static void porf_gc_madv_dontneed(u8* lo, u8* hi) {
  if (porf_os_page == 0) porf_os_page = sysconf(_SC_PAGESIZE) > 0 ? (uintptr_t)sysconf(_SC_PAGESIZE) : 16384u;
  lo = (u8*)(((uintptr_t)lo + porf_os_page - 1u) & ~(porf_os_page - 1u));
  hi = (u8*)((uintptr_t)hi & ~(porf_os_page - 1u));
  if (hi <= lo) return;
#if PORF_CAN_DECOMMIT && defined(__APPLE__)
  // macos keeps madvised pages resident until memory pressure, a fresh mapping drops them now
  (void)mmap(lo, (size_t)(hi - lo), PROT_READ | PROT_WRITE, MAP_FIXED | MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
#elif PORF_CAN_DECOMMIT && defined(MADV_DONTNEED)
  (void)madvise(lo, (size_t)(hi - lo), MADV_DONTNEED);
#elif PORF_CAN_DECOMMIT && defined(MADV_FREE)
  (void)madvise(lo, (size_t)(hi - lo), MADV_FREE);
#endif
}

static void porf_gc_discard_range(u32 start, u32 end) {
  porf_gc_madv_dontneed(MEM + start, MEM + end);
  // free pages' kinds go unread and their bits are already clear
  porf_gc_madv_dontneed(porf_gc_kinds + (start >> 4), porf_gc_kinds + (end >> 4));
  porf_gc_madv_dontneed((u8*)(porf_gc_meta + ((size_t)(start >> PORF_GC_SPAGE_SHIFT) << 5)), (u8*)(porf_gc_meta + ((size_t)(end >> PORF_GC_SPAGE_SHIFT) << 5)));
}

static void porf_gc_retreat_heap_top(void) {
  while (porf_heap_top > porf_heap_base) {
    const u32 pg = (porf_heap_top >> PORF_GC_SPAGE_SHIFT) - 1u;
    if ((porf_gc_free_pages[pg >> 6] & (1ull << (pg & 63u))) == 0u) break;
    porf_gc_free_pages[pg >> 6] &= ~(1ull << (pg & 63u));
    if (porf_gc_free_page_count > 0) porf_gc_free_page_count--;
    porf_heap_top -= PORF_GC_SPAGE;
  }
}

static void porf_gc_discard_free_runs(u32 min_run) {
  const u32 top = porf_heap_top >> PORF_GC_SPAGE_SHIFT;
  u32 run_start = 0, run_len = 0;
  for (u32 pg = porf_heap_base >> PORF_GC_SPAGE_SHIFT; pg < top; pg++) {
    if ((porf_gc_free_pages[pg >> 6] & (1ull << (pg & 63u))) != 0u) {
      if (run_len == 0) run_start = pg;
      run_len++;
    } else {
      if (run_len >= min_run) porf_gc_discard_range(run_start << PORF_GC_SPAGE_SHIFT, (run_start + run_len) << PORF_GC_SPAGE_SHIFT);
      run_len = 0;
    }
  }
  if (run_len >= min_run) porf_gc_discard_range(run_start << PORF_GC_SPAGE_SHIFT, (run_start + run_len) << PORF_GC_SPAGE_SHIFT);
}

static void porf_gc_maybe_trim_memory(void) {
  const u32 trim_granule = 1u << 20;
  const u64 keep_slack = 16u * 1024u * 1024u + porf_gc_soon_used();

  u64 wanted64 = ((u64)porf_heap_top + keep_slack + trim_granule - 1ull) & ~((u64)trim_granule - 1ull);
  const u64 min_committed = ((u64)porf_heap_base + 65536ull + trim_granule - 1ull) & ~((u64)trim_granule - 1ull);
  if (wanted64 < min_committed) wanted64 = min_committed;
  if (wanted64 >= porf_heap_committed) return;

  const u32 wanted = (u32)wanted64;
  const u64 trim_bytes64 = porf_heap_committed - wanted64;
  if (trim_bytes64 > SIZE_MAX) return;
  const size_t trim_bytes = (size_t)trim_bytes64;
  if (trim_bytes < trim_granule) return;

  if (!PORF_CAN_DECOMMIT) return;
  // replacing the tail drops its pages but keeps the reservation
  if (mmap(MEM + wanted, trim_bytes, PROT_NONE, MAP_FIXED | MAP_PRIVATE | MAP_ANONYMOUS, -1, 0) == MAP_FAILED) return;
#ifdef MADV_NOHUGEPAGE
  (void)madvise(MEM + wanted, trim_bytes, MADV_NOHUGEPAGE);
#endif
  porf_heap_committed = wanted;
}

// a collection since the last idle one, and when the latest ran
static int porf_gc_busy = 0;
static i64 porf_gc_last_cycle_ms = 0;
static i64 porf_gc_now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (i64)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

// percent that survived, the least of the last two: only a program building something up has it again
static i64 porf_gc_survival = 0, porf_gc_survived_last = 0;
// least live bytes after a full gc per 125ms slot over the last 8 slots: what stays, not in-flight work
static u64 porf_gc_live_history[8];
static i64 porf_gc_live_history_slot[8];
static i64 porf_gc_live_slot = 0;
static void porf_gc_record_live(u64 live) {
  const i64 slot = porf_gc_now_ms() / 125;
  if (slot != porf_gc_live_history_slot[slot & 7] || live < porf_gc_live_history[slot & 7]) porf_gc_live_history[slot & 7] = live;
  porf_gc_live_history_slot[slot & 7] = slot;
  porf_gc_live_slot = slot;
}
// slots: how far to look back
static u64 porf_gc_settled_live(i64 slots) {
  u64 least = porf_gc_last_live_bytes;
  for (u32 i = 0; i < 8u; i++) if (porf_gc_live_slot - porf_gc_live_history_slot[i] < slots && porf_gc_live_history[i] < least) least = porf_gc_live_history[i];
  return least;
}

// while most allocations survive the budget is twice live, within the heap headroom
static i64 porf_gc_budget(void) {
  i64 budget = (i64)porf_gc_nursery_bytes;
  // a sixth of a large heap, minor gcs cost about the same however little is new
  if (budget == 33554432ll && porf_gc_last_live_bytes / 6u > 33554432u) budget = porf_gc_last_live_bytes > 805306368u ? 134217728ll : (i64)(porf_gc_last_live_bytes / 6u);
  if (porf_gc_survival > 50) {
    i64 grown = (i64)porf_gc_last_live_bytes * 2;
    if (grown > 134217728ll) grown = 134217728ll;
    if (grown > budget) budget = grown;
  }
  const u64 headroom = PORF_HEAP_LIMIT > (u64)porf_heap_top ? PORF_HEAP_LIMIT - (u64)porf_heap_top : 0ull;
  const i64 max_budget = (i64)(headroom >> 2);
  if (max_budget < budget) budget = max_budget > 1048576ll ? max_budget : 1048576ll;
  return budget;
}

// time collections took lately, of 1000
static i64 porf_gc_share = 0, porf_gc_last_end_ns = 0;
static i64 porf_gc_now_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (i64)ts.tv_sec * 1000000000ll + ts.tv_nsec;
}
static void porf_gc_cycle(i64 allocated) {
  const i64 start = porf_gc_now_ns();
  const i64 now = porf_gc_now_ms(), ms = now - porf_gc_last_cycle_ms;
  porf_gc_last_cycle_ms = now;
  porf_gc_busy = 1;
  // a small heap's nursery stays near eight times what is live: fewer gcs past that only cost memory
  const u64 near_live = porf_gc_last_live_bytes * 8u < 1048576ull ? 1048576ull : porf_gc_last_live_bytes * 8u;
  // from 8 MB up to 32 MB it only grows by what stays live, work in flight passes that now and then
  const u64 settled = porf_gc_settled_live(2), past = settled > 8388608ull ? (settled - 8388608ull) * 8u : 0u;
  u32 cap = near_live < 8388608ull ? (u32)near_live : past < 25165824ull ? 8388608u + (u32)past : 33554432u;
  // up to 16 MB while collecting takes over a sixth of the time, kept until a fortieth
  // undone when a step did not make it a quarter less
  static i64 share_before = 0;
  static u32 trying = 0, wait = 0;
  if (wait != 0) wait = porf_gc_share * 2 > share_before * 3 ? 0 : wait - 1;
  if (trying != 0 && --trying == 0 && porf_gc_share * 4 > share_before * 3 && porf_gc_nursery_bytes > 1048576u) {
    porf_gc_nursery_bytes >>= 1;
    wait = 1024;
  }
  if (porf_gc_share > 25 && cap < porf_gc_nursery_bytes) cap = porf_gc_nursery_bytes < 16777216u ? porf_gc_nursery_bytes : cap < 16777216u ? 16777216u : cap;
  if (ms < 50 && porf_gc_share > 180 && trying == 0 && wait == 0 && cap < porf_gc_nursery_bytes * 2u && porf_gc_nursery_bytes < 16777216u) {
    cap = porf_gc_nursery_bytes * 2u;
    share_before = porf_gc_share;
    trying = 48;
  }
  // large heaps have fewer but slower minor gcs
  const int often = ms < 50 || (porf_gc_share > 50 && porf_gc_last_live_bytes > 67108864ull);
  if (often && porf_gc_nursery_bytes * 2u <= cap) porf_gc_nursery_bytes <<= 1;
    else if ((ms > 1000 || porf_gc_nursery_bytes > cap) && porf_gc_nursery_bytes > 1048576u) porf_gc_nursery_bytes >>= 1;
  // only full gcs while most allocations survive
  int full = porf_gc_survival > 50;
  // small heaps promote nothing in minor ones, what is in flight dies soon and would leave holes
  static u32 since_full = 0;
  if (porf_gc_last_live_bytes < 8388608ull) {
    full |= porf_gc_young_survived > porf_gc_last_live_bytes / 2u || ++since_full > 16u;
    porf_gc_promote = full;
  } else full |= ++since_full > 64u; // what is live may have been a passing peak
  if (full) since_full = 0;
  porf_gc_collect_now(!full);
  porf_gc_promote = 1;
  const i64 survived = (i64)porf_gc_young_survived * 100 / (allocated > 0 ? allocated : 1);
  porf_gc_survival = survived < porf_gc_survived_last ? survived : porf_gc_survived_last;
  porf_gc_survived_last = survived;
  if (!full && porf_gc_full_due(0)) porf_gc_collect_now(0);
  const i64 end = porf_gc_now_ns(), whole = end - porf_gc_last_end_ns;
  porf_gc_share += ((whole > 0 ? (end - start) * 1000 / whole : 0) - porf_gc_share) / 16;
  porf_gc_last_end_ns = end;
}

// bytes in blocks (dead ones too) and in the pages holding them
${st}void porf_gc_usage(f64* used, f64* total) {
  for (i32 ci = 0; ci < PORF_GC_NCLASSES; ci++) porf_gc_publish_window(ci);
  *used = *total = 0;
  const u32 top = porf_heap_top >> PORF_GC_SPAGE_SHIFT;
  for (u32 pg = porf_heap_base >> PORF_GC_SPAGE_SHIFT; pg < top; pg++) {
    if (porf_gc_page_kind[pg] == 0) continue;
    *total += PORF_GC_SPAGE;
    if (porf_gc_page_kind[pg] != PORF_GC_PK_SMALL) {
      *used += PORF_GC_SPAGE;
      continue;
    }
    const u64* blk = porf_gc_meta + ((size_t)pg << 5);
    for (u32 w = 0; w < 8u; w++) *used += (f64)__builtin_popcountll(blk[(w << 2) + PORF_GC_B_ALLOC]) * porf_gc_pages[pg].cls;
  }
}

// ms until a second without collections makes an idle one due, -1 when there is nothing to collect
static i64 porf_gc_quiet_from = 0;
#ifdef __GLIBC__
extern int malloc_trim(size_t);
#endif
${st}i64 porf_gc_idle_due(void) {
  const i64 now = porf_gc_now_ms();
  if (!porf_gc_busy) {
    // a large heap may take many requests to its next collection
    if (porf_heap_base == 0 || porf_gc_window_bytes + porf_gc_span_bytes < 1048576) return -1;
    porf_gc_busy = 1;
    porf_gc_quiet_from = now;
  }
  const i64 left = 1000 - (now - (porf_gc_last_cycle_ms > porf_gc_quiet_from ? porf_gc_last_cycle_ms : porf_gc_quiet_from));
  return left > 0 ? left : 0;
}
// the loop found nothing to do for a while after allocating: collect everything and give the free pages back
${st}void porf_gc_idle(void) {
  if (!porf_gc_busy) return;
  porf_gc_busy = 0;
  porf_gc_nursery_bytes = 1048576u;
  porf_gc_span_bytes = 0;
  porf_gc_collect(0);
  porf_gc_discard_free_runs(1u);
#ifdef __GLIBC__
  malloc_trim(0);
#endif
  if ((u64)porf_heap_top < porf_heap_committed) porf_gc_discard_range(porf_heap_top, (u32)(porf_heap_committed > 0xFFFFFFFFull ? 0xFFFFE000ull : porf_heap_committed));
}

static void porf_gc_clear_marks(u32 lo, u32 hi) {
  for (size_t w = (size_t)(lo >> 4 >> 6); w < (size_t)(((hi >> 4) + 63u) >> 6); w++)
    porf_gc_meta[(((w >> 3) << 5) | ((w & 7u) << 2)) + PORF_GC_B_MARK] = 0;
}

static void porf_gc_collect_now(i64 minor);
${st}void porf_gc_collect(int minor) { porf_gc_enter(porf_gc_collect_now, minor); }
static void porf_gc_collect_now(i64 minor) {
  if (porf_heap_base == 0) return;
  porf_iter_spare = 0;
  porf_gc_count++;
  memset(porf_str_builder_caps, 0, sizeof(porf_str_builder_caps));
  memset(porf_str_builder_pins, 0, sizeof(porf_str_builder_pins));
  for (i32 ci = 0; ci < PORF_GC_NCLASSES; ci++) porf_gc_publish_window(ci);
  porf_gc_minor_mode = minor;
  porf_gc_record_used();
  // edges that wait are too late for porf_gc_scan_young_seen, which only matters when young ones stay young
  porf_gc_prefetching = porf_gc_promote && porf_heap_top - porf_heap_base - porf_gc_skipped > 33554432u;
  const i64 before = (i64)porf_gc_last_live_bytes, gained = porf_gc_promoted_since_full;
  if (!minor) {
    porf_gc_promoted_since_full = 0;
    porf_gc_clear_marks(porf_heap_base, porf_heap_top);
  }
  porf_gc_static_marks_len = 0;
  if (porf_gc_static_marks != NULL) memset(porf_gc_static_marks, 0, (size_t)porf_gc_static_marks_cap * sizeof(*porf_gc_static_marks));
  porf_gc_mark_queue_len = 0;
  porf_gc_weakmaps.len = 0;
  porf_gc_weakrefs.len = 0;
  porf_gc_registries.len = 0;
  porf_gc_mark_native_roots();
  porf_gc_mark_weak_kept();
  porf_gc_mark_dead_registries();
  porf_gc_mark_cons_roots();
  porf_gc_mark_js(porf_exception.val, porf_exception.type);
  porf_gc_mark_js(porf_iter_open.val, porf_iter_open.type);
  porf_gc_mark_global_roots();
  porf_gc_mark_typed_roots();
  porf_gc_drain_mark_queue();
  if (minor) porf_gc_scan_cards();
  porf_gc_mark_global_raw_roots();
  porf_gc_drain_mark_queue();
  porf_gc_process_weakmaps();
  porf_gc_drain_mark_queue();

  u64 promoted = 0, live_bytes = 0;
  if (minor) {
    i32 left = 0;
    for (i32 i = 0; i < porf_gc_touched.len; i++) {
      const u32 pg = porf_gc_touched.items[i];
      const u8 k = porf_gc_page_kind[pg];
      int young = 0;
      if (k == PORF_GC_PK_SMALL) young = porf_gc_sweep_page_small(pg, 1, &promoted, &live_bytes);
      else if (k == PORF_GC_PK_SPAN) young = porf_gc_sweep_span(pg, 1, &promoted, &live_bytes);
      if (young) porf_gc_touched.items[left++] = pg;
        else porf_gc_pages[pg].flags &= (u8)~PORF_GC_PF_TOUCHED;
    }
    porf_gc_touched.len = left;
    if (porf_gc_promote) porf_gc_promoted_since_full += (i64)promoted;
    porf_gc_retreat_heap_top();
    porf_gc_maybe_trim_memory();
  } else {
    for (i32 i = 0; i < porf_gc_touched.len; i++)
      porf_gc_pages[porf_gc_touched.items[i]].flags &= (u8)~PORF_GC_PF_TOUCHED;
    porf_gc_touched.len = 0;
    for (i32 ci = 0; ci < PORF_GC_NCLASSES; ci++) {
      u32 pg1 = porf_gc_partial[ci];
      while (pg1 != 0) {
        const u32 next = porf_gc_pages[pg1 - 1u].aux;
        porf_gc_pages[pg1 - 1u].flags &= (u8)~PORF_GC_PF_PARTIAL;
        pg1 = next;
      }
      porf_gc_partial[ci] = 0;
    }
    const u32 top = porf_heap_top >> PORF_GC_SPAGE_SHIFT;
    for (u32 pg = porf_heap_base >> PORF_GC_SPAGE_SHIFT; pg < top; pg++) {
      const u8 k = porf_gc_page_kind[pg];
      if (k == PORF_GC_PK_SMALL) {
        if ((porf_gc_pages[pg].flags & PORF_GC_PF_TAIL) != 0u) continue;
        porf_gc_sweep_page_small(pg, 0, &promoted, &live_bytes);
      } else if (k == PORF_GC_PK_SPAN) porf_gc_sweep_span(pg, 0, &promoted, &live_bytes);
    }
    porf_gc_growing = (i64)live_bytes > before + gained - gained / 4;
    porf_gc_last_live_bytes = live_bytes;
    porf_gc_record_live(live_bytes);
    porf_gc_live_bytes = live_bytes;
    memset(porf_gc_cards + (porf_heap_base >> 9), 0, (size_t)((porf_heap_top - porf_heap_base) >> 9) + 1);
    porf_gc_run_cache_drain();
    porf_gc_retreat_heap_top();
    porf_gc_used_then = porf_gc_used_bytes();
    // free pages a busy program will reuse soon stay, more than that go back
    if ((u64)porf_gc_free_page_count * PORF_GC_SPAGE > porf_gc_last_live_bytes + 2ull * porf_gc_nursery_bytes + 16777216ull + porf_gc_soon_used()) porf_gc_discard_free_runs(32u);
    porf_gc_maybe_trim_memory();
  }
  porf_gc_young_survived = promoted;
  memset(porf_gc_active, 0, sizeof(porf_gc_active));
  porf_gc_window_bytes = 0;
  porf_gc_minor_mode = 0;
}
`;
};

// jsval encoding: f64 numbers are themselves, else 0xFFF8 (sign + quiet-NaN) << 48 |
// type:8 << 43 | payload:32
const RUNTIME_HEAD = (prefs, bigints, { toStr, iterClose, fatal, compare, getIc }) => {
  const st = 'static ';
  const sti = 'static inline ';
  return `// generated by porffor ${globalThis.version}
#include <stdint.h>
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <setjmp.h>
#include <math.h>

#include <signal.h>
#include <unistd.h>
#include <sys/random.h>
#include <dirent.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#ifndef __wasi__
#include <sys/wait.h>
#endif
#include <time.h>
#if defined(__APPLE__) && !defined(__TINYC__)
#include <mach-o/dyld.h>
#include <mach-o/loader.h>
#endif

${prefs.repl ? `static int porf_repl_output_enabled = 1;
#define printf(...) (porf_repl_output_enabled ? fprintf(stdout, __VA_ARGS__) : 0)
` : ''}

typedef uint8_t u8;
typedef uint16_t u16;
typedef int32_t i32;
typedef uint32_t u32;
typedef int64_t i64;
typedef uint64_t u64;
typedef float f32;
typedef double f64;
// a full word of type: gcc handles a padded i32 half with partial register moves and merges
typedef struct jsval { f64 val; u64 type; } jsval;
typedef u64 jsbits;


// arena base: reserved once at init, NEVER moves. a fixed constant VA is
// not reliably free on macOS (per-process dyld/malloc randomization), and
// x86-64 has no [imm64+reg] addressing so a constant folds to a register
// materialization anyway - a once-set global compiles to the same code.
// 0x400000000 is used as a hint for deterministic debugging when free.
// const in other units, so its load survives stores and calls
#ifndef PORF_SET_ONCE
#define PORF_SET_ONCE
#endif
// @file gc
${st}u8* PORF_SET_ONCE porf_mem;
// @file
#define MEM porf_mem
#define PORF_NOINLINE __attribute__((noinline))
#define PORF_STR2_(x) #x
#define PORF_STR_(x) PORF_STR2_(x)
#define PORF_ASYM(x) PORF_STR_(__USER_LABEL_PREFIX__) #x
#ifndef PORF_THK_REL
// gcc lto can split the table's asm from the thunks
#if defined(__clang__) && defined(__ELF__) && (defined(__x86_64__) || defined(__aarch64__))
#define PORF_THK_REL 1
#else
#define PORF_THK_REL 0
#endif
#endif
// only asm references them, otherwise unused ones can be stripped
#if PORF_THK_REL
#define PORF_THK_ATTR __attribute__((noinline, used))
#else
#define PORF_THK_ATTR PORF_NOINLINE
#endif
// js functions take and return a jsval's number in a float register and its type in a general one
#if defined(__clang__) && defined(__aarch64__)
#define PORF_CC __attribute__((swiftcall))
#else
#define PORF_CC
#endif
#if defined(__clang__)
// runs once, optimizing takes longer than it could save
#define PORF_STARTUP __attribute__((noinline, minsize))
#define PORF_HUGE __attribute__((noinline, optnone))
#define PORF_COLD __attribute__((noinline, cold, minsize))
#elif defined(__GNUC__)
#define PORF_STARTUP __attribute__((noinline, optimize("Os")))
#define PORF_HUGE __attribute__((noinline, optimize("O1")))
#define PORF_COLD __attribute__((noinline, cold))
#else
#define PORF_STARTUP
#define PORF_HUGE
#define PORF_COLD
#endif
#define PORF_NORETURN __attribute__((cold, noinline, noreturn))
#if defined(__x86_64__) && !defined(__SSE4_1__) && !defined(__cplusplus)
// baseline x86-64 rounds by calling libm
static inline f64 porf_trunc(f64 d) { return fabs(d) < 4503599627370496.0 ? copysign((f64)(i64)d, d) : d; }
static inline f64 porf_floor(f64 d) {
  if (!(fabs(d) < 4503599627370496.0)) return d;
  const f64 t = (f64)(i64)d;
  return copysign(t > d ? t - 1.0 : t, d);
}
static inline f64 porf_ceil(f64 d) {
  if (!(fabs(d) < 4503599627370496.0)) return d;
  const f64 t = (f64)(i64)d;
  return copysign(t < d ? t + 1.0 : t, d);
}
#define trunc porf_trunc
#define floor porf_floor
#define ceil porf_ceil
#endif
// most are short, calls to memcpy and memset take longer
static inline void porf_copy(u8* to, const u8* from, size_t n) {
  if (n > 32) { memcpy(to, from, n); return; }
  if (n >= 16) {
    u64 a[2], b[2];
    memcpy(a, from, 16); memcpy(b, from + n - 16, 16);
    memcpy(to, a, 16); memcpy(to + n - 16, b, 16);
  } else if (n >= 8) {
    u64 a, b;
    memcpy(&a, from, 8); memcpy(&b, from + n - 8, 8);
    memcpy(to, &a, 8); memcpy(to + n - 8, &b, 8);
  } else if (n >= 4) {
    u32 a, b;
    memcpy(&a, from, 4); memcpy(&b, from + n - 4, 4);
    memcpy(to, &a, 4); memcpy(to + n - 4, &b, 4);
  } else if (n != 0) {
    const u8 a = from[0], b = from[n >> 1], c = from[n - 1];
    to[0] = a; to[n >> 1] = b; to[n - 1] = c;
  }
}
// n is a multiple of 8
static inline void porf_zero(u8* to, size_t n) {
  if (n > 64) { memset(to, 0, n); return; }
  if (n >= 16) {
    memset(to, 0, 16); memset(to + n - 16, 0, 16);
    if (n > 32) { memset(to + 16, 0, 16); memset(to + n - 32, 0, 16); }
  } else if (n != 0) memset(to, 0, 8);
}
#ifdef __TINYC__
#define PORF_ALWAYS_INLINE
#else
#define PORF_ALWAYS_INLINE __attribute__((always_inline))
#endif
#ifndef MAP_NORESERVE
#define MAP_NORESERVE 0
#endif
#ifdef __wasi__
// wasi's malloc-backed mmap ignores fixed hints and cannot change protections
// or decommit, so use a small, fully committed arena
#define PORF_ARENA_HINT NULL
#define PORF_ARENA_RESERVE (1ull << 26)
#define PORF_MMAP_RESERVE_PROT (PROT_READ | PROT_WRITE)
#define PORF_CAN_DECOMMIT 0
#else
#define PORF_ARENA_HINT ((void*)0x400000000ull)
#define PORF_ARENA_RESERVE (1ull << 32)
#define PORF_MMAP_RESERVE_PROT PROT_NONE
#define PORF_CAN_DECOMMIT 1
#endif
// builtins hold heap offsets in i32s
#define PORF_HEAP_LIMIT (PORF_ARENA_RESERVE < (1ull << 31) ? PORF_ARENA_RESERVE : (1ull << 31))
extern const u32 porf_static_end;
extern const u32 porf_num_strs, porf_char_strs;
static inline u32 porf_char_str(u32 c) {
  const u32 s = porf_char_strs + c * 8u;
  *(u64*)(MEM + s) = 1u | (u64)c << 32;
  return s;
}
extern const u32 porf_stack_text;
#define PORF_GC_ENABLED ${prefs.gc === false ? 0 : 1}

#define JV_PATTERN 0xFFF8000000000000ull
#define JV_UNDEFINED_BITS (JV_PATTERN | ((u64)${TYPES.undefined} << 43))
#define JV_UNDEFINED ((jsval){0.0, ${TYPES.undefined}})
#define JV_ZERO_BITS (JV_PATTERN | ((u64)${TYPES.number} << 43))

#define PORF_PROMISE_RESULT 0
#define PORF_PROMISE_FULFILL_HEAD 8
#define PORF_PROMISE_FULFILL_TAIL 12
#define PORF_PROMISE_REJECT_HEAD 16
#define PORF_PROMISE_REJECT_TAIL 20
#define PORF_PROMISE_PAYLOAD 24
#define PORF_PROMISE_STATE 32
#define PORF_PROMISE_FLAGS 33
#define PORF_PROMISE_HANDLED 34
#define PORF_PROMISE_SIZE 40

#define PORF_REACTION_HANDLER 0
#define PORF_REACTION_OUT_PROMISE 8
#define PORF_REACTION_VALUE 16
#define PORF_REACTION_NEXT 24
#define PORF_REACTION_PAYLOAD 28
#define PORF_REACTION_KIND 32
#define PORF_REACTION_FLAGS 33
#define PORF_REACTION_CONTEXT 40
#define PORF_REACTION_SIZE 48

#define PORF_GC_KIND_PROMISE_REACTION 248u

static inline f64 porf_bits_to_f64(u64 b) { f64 d; memcpy(&d, &b, 8); return d; }
static inline u64 porf_f64_to_bits(f64 d) { u64 b; memcpy(&b, &d, 8); return b; }
static inline f64 porf_bits_to_f32(u32 b) { f32 f; memcpy(&f, &b, 4); return (f64)f; }
static inline u32 porf_f32_to_bits(f64 d) { f32 f = (f32)d; u32 b; memcpy(&b, &f, 4); return b; }

static inline int porf_jv_is_num(jsval v) { return v.type == ${TYPES.number}; }
static inline i32 porf_jv_type(jsval v) { return v.type; }
static inline f64 porf_jv_val(jsval v) { return v.val; }
static inline u32 porf_jv_ptr(jsval v) { return (u32)v.val; }
static inline jsval porf_box_num(f64 d) { return (jsval){d, ${TYPES.number}}; }
static inline jsval porf_box(f64 payload, i32 type) {
  return type == ${TYPES.number} ? porf_box_num(payload) : (jsval){payload, type};
}
// called from many places but hardly ever run, callers keep their registers
#if defined(__clang__) && defined(__has_attribute) && (defined(__x86_64__) || defined(__aarch64__)) && !defined(__TINYC__)
#if __has_attribute(preserve_all)
#define PORF_RARE __attribute__((preserve_all, noinline, cold))
// and that call nothing themselves
#define PORF_LEAF __attribute__((preserve_all, noinline))
#endif
#endif
#ifndef PORF_RARE
#define PORF_RARE PORF_NOINLINE
#define PORF_LEAF PORF_NOINLINE
#endif
static PORF_RARE jsbits porf_pack_bigint(f64 d);
static inline PORF_ALWAYS_INLINE jsbits porf_pack(jsval v) {
  if (v.type == ${TYPES.number}) {
    const jsbits b = porf_f64_to_bits(v.val);
    // negative quiet NaNs collide with the boxed encoding: canonicalize
    return (b & JV_PATTERN) == JV_PATTERN ? 0x7FF8000000000000ull : b;
  }
  if (__builtin_expect(v.type == ${TYPES.bigint}, 0)) return porf_pack_bigint(v.val);
  return JV_PATTERN | ((u64)(v.type & 0xFF) << 43) | (u64)(u32)v.val;
}
${sti}jsbits porf_arr_pack(jsval v) {
  const jsbits b = porf_pack(v);
  return b == 0 ? JV_ZERO_BITS : b;
}
${st}PORF_RARE jsval porf_unpack_bigint(jsbits b) {
  if (((b >> 43) & 0xFF) == ${TYPES.__porffor_rope}) return (jsval){(f64)(u32)b, ${TYPES.__porffor_rope}};
  return (jsval){(f64)(u32)b + 2251799813685248.0, ${TYPES.bigint}};
}
// inline bigints out of line
static inline PORF_ALWAYS_INLINE jsval porf_as(jsval v, i32 type) { v.type = type; return v; }
static inline PORF_ALWAYS_INLINE jsval porf_unpack(jsbits b) {
  if ((b & JV_PATTERN) != JV_PATTERN) return porf_box_num(porf_bits_to_f64(b));
  if (b & (1ull << 42)) return porf_unpack_bigint(b);
  return (jsval){(f64)(u32)b, (i32)((b >> 43) & 0xFF)};
}

static u32* porf_promise_job_queue = NULL;
// async context (AsyncLocalStorage) a promise job runs with, captured when its reaction is made
static jsbits porf_async_context = JV_UNDEFINED_BITS;
// bloom filter of key hashes some accessor property was defined for
static u32 porf_accessor_keys[64];
// types with values that have an object for properties
static u8 porf_own_props[256];
// by address, most are asked in vain
static u8 porf_underlying_seen[8192];
static inline i32 porf_underlying_maybe(jsval v) {
  const u32 p = (u32)v.val;
  return v.type == ${TYPES.function} || porf_underlying_seen[(p >> 4 ^ p >> 17) & 8191u];
}
// -1 when that takes looking at its buffer
static inline i32 porf_typed_bytes(jsval v) {
  static const u8 size[] = { ${TYPED_ARRAY_TYPES.map(t => /8/.test(TYPE_NAMES[t]) ? 1 : /16/.test(TYPE_NAMES[t]) ? 2 : /32/.test(TYPE_NAMES[t]) ? 4 : 8).join(', ')} };
  const u32 t = (u32)v.type - ${TYPED_ARRAY_TYPES[0]}u, p = (u32)v.val;
  if (t >= ${TYPED_ARRAY_TYPES.length}u) return -1;
  const i32 n = *(i32*)(MEM + p);
  if (n < 0 || *(i32*)(MEM + *(u32*)(MEM + p + 4) - *(u32*)(MEM + p + 8) - 4) < 0) return -1;
  return n * size[t];
}
static u32 porf_species[256][4];
static u32 porf_instances[64][4];
// see __Porffor_object_merge: state 1 seen, 2 not possible, 3 known
typedef struct { u16 from, source, to; u8 size, state; u32 epoch; u8 at[52]; } porf_merge;
static porf_merge porf_merges[128];
// [prototype, epoch + 1] with nothing enumerable up the chain
static u32 porf_unlisted[16][2];
// until then holes skip prototype lookups
static u8 porf_index_keys;
static u32 porf_promise_job_head = 0;
static u32 porf_promise_job_len = 0;
static u32 porf_promise_job_cap = 0;

static void (*porf_promise_run_coro_reaction_impl)(u32) = NULL;

static void porf_promise_enqueue_job(u32 reaction) {
  if (reaction == 0) return;
  if (porf_promise_job_len == porf_promise_job_cap) {
    const u32 old_cap = porf_promise_job_cap;
    const u32 new_cap = old_cap == 0 ? 64u : old_cap * 2u;
    u32* next = (u32*)malloc((size_t)new_cap * sizeof(u32));
    if (!next) abort();
    for (u32 i = 0; i < porf_promise_job_len; i++) {
      next[i] = porf_promise_job_queue[(porf_promise_job_head + i) & (old_cap - 1u)];
    }
    free(porf_promise_job_queue);
    porf_promise_job_queue = next;
    porf_promise_job_cap = new_cap;
    porf_promise_job_head = 0;
  }
  porf_promise_job_queue[(porf_promise_job_head + porf_promise_job_len) & (porf_promise_job_cap - 1u)] = reaction;
  porf_promise_job_len++;
}

static u32 porf_promise_dequeue_job(void) {
  if (porf_promise_job_len == 0) return 0;
  const u32 reaction = porf_promise_job_queue[porf_promise_job_head];
  porf_promise_job_head = (porf_promise_job_head + 1u) & (porf_promise_job_cap - 1u);
  porf_promise_job_len--;
  if (porf_promise_job_len == 0) porf_promise_job_head = 0;
  return reaction;
}

static void porf_promise_run_coro_reaction(u32 reaction) {
  if (!porf_promise_run_coro_reaction_impl) abort();
  porf_promise_run_coro_reaction_impl(reaction);
}


static inline i32 porf_jv_eq(jsval a, jsval b) {
  if (a.type != b.type) return 0;
  if (a.type == ${TYPES.number}) return a.val == b.val;
  return (u32)a.val == (u32)b.val;
}

static inline i32 porf_truthy_of(jsval v) {
  if (v.type == ${TYPES.number}) return v.val == v.val && v.val != 0.0;
  if (v.type == ${TYPES.string} || v.type == ${TYPES.bytestring}) return *(u32*)(MEM + (u32)v.val) != 0u;
  if (v.type == ${TYPES.bigint}) return v.val != 0.0;
  return (u32)v.val != 0u;
}
${st}PORF_LEAF i32 porf_truthy_call(jsval v) { return porf_truthy_of(v); }
// numbers, booleans and undefined inline
static inline i32 porf_truthy(jsval v) {
  if ((u64)v.type - ${TYPES.number}u <= ${TYPES.boolean - TYPES.number}u) return v.val == v.val && v.val != 0.0;
  if (v.type == ${TYPES.undefined}) return 0;
  return porf_truthy_call(v);
}

// new on an explicit return: an object stands, else the instance
${st}PORF_CC jsval porf_ctor_ret(jsval ret, jsval thisv) {
  const i32 t = ret.type;
  return t > ${TYPES.symbol} && ((u32)ret.val != 0 || t != ${TYPES.object}) && t != ${TYPES.string} && t != ${TYPES.bytestring} ? ret : thisv;
}

static inline i32 porf_nullish(jsval v) {
  return v.type == ${TYPES.undefined} || (v.type == ${TYPES.object} && (u32)v.val == 0u);
}

// saturating f64 -> int (JS semantics handled above; this is trunc_sat)
${st}PORF_NOINLINE i32 porf_sat_i32_call(f64 d) {
  if (d != d) return 0;
  return d < 0.0 ? -2147483648 : 2147483647;
}
${st}PORF_NOINLINE u32 porf_sat_u32_call(f64 d) {
  return d == d && d > 0.0 ? 4294967295u : 0;
}
// NaN and saturating ends out of line
static inline i32 porf_sat_i32(f64 d) {
  if (d > -2147483649.0 && d < 2147483648.0) return (i32)d;
  return porf_sat_i32_call(d);
}
static inline u32 porf_sat_u32(f64 d) {
  if (d > -1.0 && d < 4294967296.0) return (u32)d;
  return porf_sat_u32_call(d);
}
// arm64 saturates so in one instruction, what the compiler can range stays in c to fold
#if defined(__aarch64__) && !defined(__TINYC__)
#define PORF_FOLDS(d) __builtin_constant_p((d) >= -2147483648.0 && (d) <= 4294967295.0)
static inline i32 porf_f64_to_i32(f64 d) {
  if (PORF_FOLDS(d)) return porf_sat_i32(d);
  i32 r;
  __asm__("fcvtzs %w0, %d1" : "=r"(r) : "w"(d));
  return r;
}
static inline u32 porf_f64_to_u32(f64 d) {
  if (PORF_FOLDS(d)) return porf_sat_u32(d);
  u32 r;
  __asm__("fcvtzu %w0, %d1" : "=r"(r) : "w"(d));
  return r;
}
#else
#define porf_f64_to_i32 porf_sat_i32
#define porf_f64_to_u32 porf_sat_u32
#endif
// js %: positive int32 operands take the integer remainder, the rest (and -0) fmod
static inline f64 porf_mod(f64 a, f64 b) {
  if (a > 0.0 && a <= 2147483647.0 && b >= 1.0 && b <= 2147483647.0) {
    const i32 ia = (i32)a, ib = (i32)b;
    if ((f64)ia == a && (f64)ib == b) return (f64)(ia % ib);
  }
  return fmod(a, b);
}

// exact for powers of two, the sign is of what is divided
static inline f64 porf_mod_two(f64 a, f64 b, f64 inverse) {
  const f64 q = a * inverse;
  if (!(q > -9e18 && q < 9e18)) return fmod(a, b);
  return copysign(a - (f64)(i64)q * b, a);
}

// ToUint32: in i64 range the cast truncates and wraps exactly
${st}PORF_NOINLINE u32 porf_to_uint32_call(f64 d) {
  if (d != d || d == INFINITY || d == -INFINITY) return 0;
  const f64 w = fmod(d, 4294967296.0);
  return (u32)(i64)(w < 0.0 ? w + 4294967296.0 : w);
}
static inline u32 porf_to_uint32(f64 d) {
  if (d > -9223372036854775808.0 && d < 9223372036854775808.0) return (u32)(i64)d;
  return porf_to_uint32_call(d);
}

static inline i32 porf_clz32(u32 x) { return x ? __builtin_clz(x) : 32; }
// NaN if either is, -0 is below 0
static inline f64 porf_min(f64 a, f64 b) { return a < b ? a : b < a ? b : a == b ? (signbit(a) ? a : b) : a + b; }
static inline f64 porf_max(f64 a, f64 b) { return a > b ? a : b > a ? b : a == b ? (signbit(a) ? b : a) : a + b; }
#ifdef __TINYC__
static inline u16 __builtin_bswap16(u16 x) { return (u16)(x << 8 | x >> 8); }
static inline u32 __builtin_bswap32(u32 x) { return (u32)__builtin_bswap16((u16)x) << 16 | __builtin_bswap16((u16)(x >> 16)); }
static inline u64 __builtin_bswap64(u64 x) { return (u64)__builtin_bswap32((u32)x) << 32 | __builtin_bswap32((u32)(x >> 32)); }
#endif
static inline u16 porf_view_u16(u32 at, i32 le) { u16 x; memcpy(&x, MEM + at + 4u, 2); return le ? x : __builtin_bswap16(x); }
static inline u32 porf_view_u32(u32 at, i32 le) { u32 x; memcpy(&x, MEM + at + 4u, 4); return le ? x : __builtin_bswap32(x); }
static inline u64 porf_view_u64(u32 at, i32 le) { u64 x; memcpy(&x, MEM + at + 4u, 8); return le ? x : __builtin_bswap64(x); }
static inline f64 porf_view_getUint8(u32 at, i32 le) { (void)le; return MEM[at + 4u]; }
static inline f64 porf_view_getInt8(u32 at, i32 le) { (void)le; return (int8_t)MEM[at + 4u]; }
static inline f64 porf_view_getUint16(u32 at, i32 le) { return porf_view_u16(at, le); }
static inline f64 porf_view_getInt16(u32 at, i32 le) { return (int16_t)porf_view_u16(at, le); }
static inline f64 porf_view_getUint32(u32 at, i32 le) { return porf_view_u32(at, le); }
static inline f64 porf_view_getInt32(u32 at, i32 le) { return (i32)porf_view_u32(at, le); }
static inline f64 porf_view_getFloat32(u32 at, i32 le) { const u32 x = porf_view_u32(at, le); f32 f; memcpy(&f, &x, 4); return f; }
static inline f64 porf_view_getFloat64(u32 at, i32 le) { const u64 x = porf_view_u64(at, le); f64 f; memcpy(&f, &x, 8); return f; }
static inline void porf_view_put16(u32 at, u16 x, i32 le) { if (!le) x = __builtin_bswap16(x); memcpy(MEM + at + 4u, &x, 2); }
static inline void porf_view_put32(u32 at, u32 x, i32 le) { if (!le) x = __builtin_bswap32(x); memcpy(MEM + at + 4u, &x, 4); }
static inline void porf_view_setUint8(u32 at, f64 v, i32 le) { (void)le; MEM[at + 4u] = (u8)porf_to_uint32(v); }
static inline void porf_view_setInt8(u32 at, f64 v, i32 le) { porf_view_setUint8(at, v, le); }
static inline void porf_view_setUint16(u32 at, f64 v, i32 le) { porf_view_put16(at, (u16)porf_to_uint32(v), le); }
static inline void porf_view_setInt16(u32 at, f64 v, i32 le) { porf_view_setUint16(at, v, le); }
static inline void porf_view_setUint32(u32 at, f64 v, i32 le) { porf_view_put32(at, porf_to_uint32(v), le); }
static inline void porf_view_setInt32(u32 at, f64 v, i32 le) { porf_view_setUint32(at, v, le); }
static inline void porf_view_setFloat32(u32 at, f64 v, i32 le) { const f32 f = (f32)v; u32 x; memcpy(&x, &f, 4); porf_view_put32(at, x, le); }
static inline void porf_view_setFloat64(u32 at, f64 v, i32 le) { u64 x; memcpy(&x, &v, 8); if (!le) x = __builtin_bswap64(x); memcpy(MEM + at + 4u, &x, 8); }
static inline f64 porf_round(f64 d) { f64 r = floor(d); if (d - r >= 0.5) r += 1.0; return copysign(r, d); }

static struct timespec porf_performance_start;
static f64 porf_performance_time_origin_value = 0.0;
static int porf_performance_started = 0;

static inline void porf_performance_init(void) {
  if (!porf_performance_started) {
    struct timespec real;
    clock_gettime(CLOCK_REALTIME, &real);
    clock_gettime(CLOCK_MONOTONIC, &porf_performance_start);
    porf_performance_time_origin_value = (f64)real.tv_sec * 1000.0 + (f64)real.tv_nsec / 1.0e6;
    porf_performance_started = 1;
  }
}

${sti}f64 porf_performance_now(void) {
  porf_performance_init();

  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);

  i64 sec = (i64)now.tv_sec - (i64)porf_performance_start.tv_sec;
  i64 nsec = (i64)now.tv_nsec - (i64)porf_performance_start.tv_nsec;
  if (nsec < 0) {
    sec--;
    nsec += 1000000000ll;
  }
  return (f64)sec * 1000.0 + (f64)nsec / 1.0e6;
}

${sti}f64 porf_performance_time_origin(void) {
  porf_performance_init();
  return porf_performance_time_origin_value;
}

// like node, TZ rules and missing zone files are utc
static int porf_tz_ok = -1;
static int porf_tz_known(void) {
  if (porf_tz_ok < 0) {
    const char* tz = getenv("TZ");
    porf_tz_ok = 1;
    if (tz && tz[0]) {
      if (tz[0] == ':') tz++;
      const char* dir = getenv("TZDIR");
      char path[1024], magic[4] = { 0 };
      snprintf(path, sizeof(path), tz[0] == '/' ? "%.0s%s" : "%s/%s", dir && dir[0] ? dir : "/usr/share/zoneinfo", tz);
      FILE* f = fopen(path, "rb");
      porf_tz_ok = (f != NULL && fread(magic, 1, 4, f) == 4 && memcmp(magic, "TZif", 4) == 0) || (!strchr(tz, ',') && !strchr(tz, '/'));
      if (f) fclose(f);
    }
  }
  return porf_tz_ok;
}

// local offset in ms at utc t, and its abbreviation
static f64 porf_tz_offset_at(f64 t, char* name) {
  const time_t s = (time_t)floor(t / 1000.0);
  struct tm tm;
  if (!porf_tz_known() || localtime_r(&s, &tm) == NULL) {
    if (name) strcpy(name, "UTC");
    return 0.0;
  }
  if (name) {
    const char* z = tm.tm_zone ? tm.tm_zone : "";
    size_t n = strlen(z);
    if (n > 31) n = 31;
    memcpy(name, z, n);
    name[n] = 0;
  }
  return (f64)tm.tm_gmtoff * 1000.0;
}

// offsets change at most once an hour
static f64 porf_tz_utc_lo = 1.0, porf_tz_utc_hi = 0.0, porf_tz_utc_off = 0.0;
static char porf_tz_utc_name[32];
static f64 porf_tz_loc_lo = 1.0, porf_tz_loc_hi = 0.0, porf_tz_loc_off = 0.0;
${st}void porf_tz_changed(void) {
  tzset();
  porf_tz_ok = -1;
  porf_tz_utc_lo = porf_tz_loc_lo = 1.0;
  porf_tz_utc_hi = porf_tz_loc_hi = 0.0;
}
static f64 porf_tz_utc_offset(f64 t, char* name) {
  if (t >= porf_tz_utc_lo && t < porf_tz_utc_hi) {
    if (name) memcpy(name, porf_tz_utc_name, 32);
    return porf_tz_utc_off;
  }
  const f64 lo = floor(t / 3600000.0) * 3600000.0;
  char n[32];
  const f64 off = porf_tz_offset_at(lo, n);
  if (porf_tz_offset_at(lo + 3599000.0, NULL) == off) {
    porf_tz_utc_lo = lo;
    porf_tz_utc_hi = lo + 3600000.0;
    porf_tz_utc_off = off;
    memcpy(porf_tz_utc_name, n, 32);
    if (name) memcpy(name, n, 32);
    return off;
  }
  return porf_tz_offset_at(t, name);
}

// LocalTZA, 16h probes either side cover any offset (max 15:56)
${st}f64 porf_local_offset(f64 t, i32 utc) {
  if (t != t || t == INFINITY || t == -INFINITY) return 0.0;
  if (utc) return porf_tz_utc_offset(t, NULL);
  if (t >= porf_tz_loc_lo && t < porf_tz_loc_hi) return porf_tz_loc_off;
  const f64 lo = floor(t / 3600000.0) * 3600000.0;
  const f64 wideBefore = porf_tz_offset_at(lo - 57600000.0, NULL);
  if (wideBefore == porf_tz_offset_at(lo + 3600000.0 + 57600000.0, NULL)) {
    porf_tz_loc_lo = lo;
    porf_tz_loc_hi = lo + 3600000.0;
    porf_tz_loc_off = wideBefore;
    return wideBefore;
  }
  const f64 before = porf_tz_offset_at(t - 57600000.0, NULL), after = porf_tz_offset_at(t + 57600000.0, NULL);
  if (before == after) return before;
  const int okBefore = porf_tz_offset_at(t - before, NULL) == before, okAfter = porf_tz_offset_at(t - after, NULL) == after;
  // repeated: the earlier instant, skipped: the offset before
  return okBefore && okAfter ? (before > after ? before : after) : okAfter && !okBefore ? after : before;
}

// +0100 (CET)
${st}i32 porf_local_tz_string(f64 t, char* out) {
  char name[32];
  const i32 mins = (i32)(porf_tz_utc_offset(t, name) / 60000.0);
  const i32 a = mins < 0 ? -mins : mins, hh = a / 60 % 100, mm = a % 60;
  out[0] = mins < 0 ? '-' : '+';
  out[1] = (char)('0' + hh / 10); out[2] = (char)('0' + hh % 10);
  out[3] = (char)('0' + mm / 10); out[4] = (char)('0' + mm % 10);
  out[5] = ' '; out[6] = '(';
  const char* z = name[0] ? name : "UTC";
  i32 n = 7;
  while (*z && n < 46) out[n++] = *z++;
  out[n++] = ')';
  return n;
}

// Europe/Stockholm from TZ or /etc/localtime, empty when unknown
${st}i32 porf_local_zone_id(char* out, i32 cap) {
  out[0] = 0;
  if (!porf_tz_known()) return 0;
  const char* tz = getenv("TZ");
  char buf[512];
  if (tz && tz[0]) {
    if (tz[0] == ':') tz++;
  } else {
    const ssize_t n = readlink("/etc/localtime", buf, sizeof(buf) - 1);
    if (n <= 0) return 0;
    buf[n] = 0;
    tz = buf;
  }
  const char* z = strstr(tz, "zoneinfo/");
  if (z) tz = z + 9;
  if (tz[0] == '/' || tz[0] == '.') return 0;
  const i32 n = (i32)strlen(tz);
  if (n == 0 || n >= cap) return 0;
  memcpy(out, tz, (size_t)n + 1);
  return n;
}

// unaligned access (DataView, object entry values): memcpy folds to plain loads on x86/arm
// tcc: plain derefs instead - it emits real memcpy calls, and it never optimizes on alignment UB
#ifdef __TINYC__
#define porf_load_un_u16(p) (*(const u16*)(p))
#define porf_load_un_u32(p) (*(const u32*)(p))
#define porf_load_un_u64(p) (*(const u64*)(p))
#define porf_load_un_f32(p) (*(const f32*)(p))
#define porf_load_un_f64(p) (*(const f64*)(p))
#define porf_store_un_u16(p, v) (*(u16*)(p) = (v))
#define porf_store_un_u32(p, v) (*(u32*)(p) = (v))
#define porf_store_un_u64(p, v) (*(u64*)(p) = (v))
#define porf_store_un_f32(p, v) (*(f32*)(p) = (v))
#define porf_store_un_f64(p, v) (*(f64*)(p) = (v))
#else
#define PORF_UN(ctype) \\
  static inline ctype porf_load_un_##ctype(const u8* p) { ctype v; memcpy(&v, p, sizeof v); return v; } \\
  static inline void porf_store_un_##ctype(u8* p, ctype v) { memcpy(p, &v, sizeof v); }
PORF_UN(u16) PORF_UN(u32) PORF_UN(u64) PORF_UN(f32) PORF_UN(f64)
#endif

// exceptions: setjmp-based, exception is a jsval
${st}jmp_buf* porf_try_data;
// what is left below is for throwing
${st}uintptr_t porf_stack_low = 0;
#if defined(__x86_64__) && (defined(__GNUC__) || defined(__clang__))
#define PORF_SP(x) uintptr_t x; __asm__("movq %%rsp, %0" : "=r"(x))
#elif defined(__aarch64__) && (defined(__GNUC__) || defined(__clang__))
#define PORF_SP(x) uintptr_t x; __asm__("mov %0, sp" : "=r"(x))
#else
#define PORF_SP(x) const uintptr_t x = (uintptr_t)__builtin_frame_address(0)
#endif
PORF_NORETURN ${st}void porf_stack_overflow(void);
// a call that goes round forever has to end there, not become a loop
#if defined(__clang__)
#define PORF_ROUND __attribute__((disable_tail_calls))
#elif defined(__GNUC__) && !defined(__TINYC__)
#define PORF_ROUND __attribute__((optimize("no-optimize-sibling-calls")))
#else
#define PORF_ROUND
#endif
#define PORF_STACK() do { PORF_SP(_sp); if (__builtin_expect(_sp < porf_stack_low, 0)) porf_stack_overflow(); } while (0)
${st}i32 porf_try_cap = 0;
${st}i32 porf_try_depth = 0;
${st}jsval porf_exception = {0.0, ${TYPES.undefined}};

${st}void porf_try_grow(void) {
  const i32 was = porf_try_cap;
  while (porf_try_depth > porf_try_cap) porf_try_cap = porf_try_cap ? porf_try_cap << 1 : 8;
  porf_try_data = (jmp_buf*)realloc(porf_try_data, (size_t)porf_try_cap * sizeof(jmp_buf));
  if (!porf_try_data) abort();
  memset(porf_try_data + was, 0, (size_t)(porf_try_cap - was) * sizeof(jmp_buf)); // a gc looks through them
}
${sti}jmp_buf* porf_try_ensure(void) {
  if (porf_try_depth > porf_try_cap) porf_try_grow();
  return porf_try_data;
}

// innermost open iterator record of the running coroutine
${st}jsval porf_iter_open = {0.0, ${TYPES.undefined}};
${st}i32 porf_iter_base = 0;
${iterClose ? `static void porf_iter_unwind(void);
` : ''}\
${toStr ? `PORF_CC jsval ${toStr}(jsval);
` : ''}\
${st}u64 (PORF_CC *porf_typed_text)(u64) = NULL;
${fatal ? `PORF_CC jsval ${fatal}(jsval);
` : ''}\
// an array in itself is empty there
typedef struct { u32 of; i32 depth; } porf_joining;
static porf_joining* porf_joins = NULL;
static u32 porf_join_count = 0, porf_join_cap = 0;
${st}i32 porf_join_enter(u32 of) {
  for (u32 i = porf_join_count; i > 0; i--) if (porf_joins[i - 1].of == of) return 0;
  if (porf_join_count == porf_join_cap) {
    porf_join_cap = porf_join_cap ? porf_join_cap * 2 : 16;
    porf_joins = realloc(porf_joins, porf_join_cap * sizeof(*porf_joins));
    if (!porf_joins) abort();
  }
  porf_joins[porf_join_count].of = of;
  porf_joins[porf_join_count++].depth = porf_try_depth;
  return 1;
}
${st}void porf_join_leave(void) { porf_join_count--; }
PORF_NORETURN ${st}void porf_throw(jsval v) {
  while (porf_join_count > 0 && porf_joins[porf_join_count - 1].depth >= porf_try_depth) porf_join_count--;
  porf_exception = v;
${iterClose ? `  porf_iter_unwind();
` : ''}\
  if (porf_try_depth > 0) _longjmp(porf_try_data[porf_try_depth - 1], 1);
${fatal ? `  ${fatal}(v);
` : ''}\
${toStr ? `
  static i32 _uncaught_busy = 0;
  if (!_uncaught_busy) {
    _uncaught_busy = 1;
    const jsval _s = porf_typed_text && v.type == ${TYPES.__porffor_typed} ? porf_unpack(porf_typed_text(porf_pack(v))) : ${toStr}(v);
    const i32 _st = porf_jv_type(_s);
    const u32 _sp = (u32)_s.val;
    if (_st == ${TYPES.bytestring} && _sp) { fprintf(stderr, "Uncaught %.*s\\n", (int)*(u32*)(MEM + _sp), (const char*)(MEM + _sp + 4)); exit(1); }
    if (_st == ${TYPES.string} && _sp) {
      const u32 _sl = *(u32*)(MEM + _sp);
      fprintf(stderr, "Uncaught ");
      for (u32 _i = 0; _i < _sl; _i++) { const u16 _c = porf_load_un_u16(MEM + _sp + 4 + _i * 2); fputc(_c < 128 ? (int)_c : '?', stderr); }
      fputc('\\n', stderr);
      exit(1);
    }
  }
` : ''}\
  fprintf(stderr, "Uncaught exception\\n");
  exit(1);
}

// internal throws construct a standard error (message jsval at +0, like the error
// builtins) so a caught internal error behaves identically to a \`new X(msg)\` one
${sti}u32 porf_alloc(u32 bytes, u32 typeId);
PORF_NORETURN ${st}void porf_throw_new(i32 errType, u32 msgId) {
  const u32 p = porf_alloc(8, (u32)errType);
  *(jsbits*)(MEM + p) = JV_PATTERN | ((u64)${TYPES.bytestring} << 43) | msgId;
  porf_throw(porf_box((f64)p, errType));
}

${st}void porf_stack_find(void) {
  struct rlimit lim;
  if (getrlimit(RLIMIT_STACK, &lim) != 0) return;
  const uintptr_t size = lim.rlim_cur == RLIM_INFINITY || lim.rlim_cur > (1u << 28) ? 1u << 28 : (uintptr_t)lim.rlim_cur;
  const uintptr_t here = (uintptr_t)__builtin_frame_address(0), keep = size / 8 < 262144 ? size / 8 : 262144;
  porf_stack_low = here - size + keep + 65536; // arguments and the environment are on it as well
}
PORF_NORETURN ${st}void porf_stack_overflow(void) {
  const uintptr_t low = porf_stack_low;
  porf_stack_low = 0;
  const u32 p = porf_alloc(8, ${TYPES.rangeerror});
  *(jsbits*)(MEM + p) = JV_PATTERN | ((u64)${TYPES.bytestring} << 43) | porf_stack_text;
  porf_stack_low = low;
  porf_throw(porf_box((f64)p, ${TYPES.rangeerror}));
}

PORF_NORETURN ${st}void porf_unreachable(const char* msg) {
  fprintf(stderr, "porffor: unreachable%s%s\\n", msg ? ": " : "", msg ? msg : "");
  abort();
}

// strings porf_str_append may extend in place until a read seals them, cap 0 is a free slot, every gc clears them
#define PORF_STR_BUILDERS 8
static u32 porf_str_builders[PORF_STR_BUILDERS];
static u32 porf_str_builder_caps[PORF_STR_BUILDERS];
static u32 porf_str_builder_pins[PORF_STR_BUILDERS];
static u32 porf_str_builder_last = 0;

// deepest stack a collection has scanned
static uintptr_t porf_gc_stack_lo = UINTPTR_MAX;

// @file gc
${prefs.gc === false ? PORF_BUMP_ALLOC() : PORF_GC_ALLOC()}
// @file

// zero the stack below before blocking, as deep as a gc has scanned, so stale words don't become false roots
${st}__attribute__((noinline)) void porf_scrub_stack(void) {
  const uintptr_t here = (uintptr_t)__builtin_frame_address(0);
  size_t depth = here > porf_gc_stack_lo ? here - porf_gc_stack_lo + 1024 : 0;
  if (depth < 16384) depth = 16384;
  if (depth > 262144) depth = 262144;
  u8* pad = __builtin_alloca(depth);
  memset(pad, 0, depth);
  __asm__ volatile("" : : "r"(pad) : "memory");
}

// event loop waits: an idle collection that comes due meanwhile runs then
${st}void porf_idle_sleep(f64 ms) {
  const i64 idle_in = porf_gc_idle_due();
  const f64 now = idle_in >= 0 && (f64)idle_in < ms ? (f64)idle_in : ms;
  struct timespec ts = { (time_t)(now / 1000), (long)((now - (f64)((i64)now / 1000) * 1000) * 1e6) };
  nanosleep(&ts, NULL);
  if (now == ms) return;
  porf_gc_idle();
  porf_idle_sleep(ms - now);
}

// array:      [len i32 @0][ent u32 @4][cap i32 @8]; entries = jsval[cap]
// object:     [count i32 @0][bcap i32 @4][ent u32 @8][buckets u32 @12]
//             entries = {key jsval, val jsval}[count] in insertion order
//             buckets = i32[bcap] entry indices, -1 empty (ordered hashmap)
// bytestring: [len u32 @0][bytes @4]
// function:   [fnIdx u32 @0][env u32 @4]; env = jsval slots
// array header padded to 16 so inline entries stay 8-aligned
#define PORF_ARR_LEN(a) (*(i32*)(MEM + (a)))
#define PORF_ARR_ENT(a) (*(u32*)(MEM + (a) + 4))
#define PORF_ARR_CAP(a) (*(i32*)(MEM + (a) + 8))
// cached underlying object (props beyond the elements), see __Porffor_object_underlyingPtr
#define PORF_ARR_UNDERLYING(a) (*(u32*)(MEM + (a) + 12))

PORF_NORETURN ${st}void porf_arr_oom(u64 slots) {
  fprintf(stderr, "porffor: out of memory (array of %llu elements)\\n", (unsigned long long)slots);
  abort();
}

${st}u32 porf_arr_new(i32 len, i32 cap) {
  if (cap < len) cap = len;
  if (cap < 4) cap = 4;
  if ((u64)cap > (PORF_HEAP_LIMIT >> 3)) porf_arr_oom((u64)cap);
  const u32 a = porf_alloc(16 + ((u32)cap << 3), ${TYPES.array});
  PORF_ARR_LEN(a) = len; PORF_ARR_ENT(a) = a + 16; PORF_ARR_CAP(a) = cap; PORF_ARR_UNDERLYING(a) = 0;
  porf_zero(MEM + a + 16, (size_t)cap << 3);
  return a;
}



// length can exceed capacity (a.length = n doesn't grow): slots past cap are holes
${sti}int porf_arr_has_own(u32 a, u32 i) {
  if (i >= (u32)PORF_ARR_LEN(a) || i >= (u32)PORF_ARR_CAP(a)) return 0;
  return *(jsbits*)(MEM + PORF_ARR_ENT(a) + ((u64)i << 3)) != 0;
}

// packed with the bit of heap BigInts so other reads don't look for it
#define PORF_ROPE_BITS (JV_PATTERN | (${TYPES.__porffor_rope}ull << 43) | (1ull << 42))
${st}PORF_NOINLINE jsval porf_arr_get_boxed(u32 a, u32 i, jsbits b);
${sti}jsval porf_arr_get(u32 a, u32 i) {
  if (i >= (u32)PORF_ARR_LEN(a) || i >= (u32)PORF_ARR_CAP(a)) return JV_UNDEFINED;
  const jsbits b = *(jsbits*)(MEM + PORF_ARR_ENT(a) + ((u64)i << 3));
  if (b == 0) return JV_UNDEFINED;
  if ((b & JV_PATTERN) != JV_PATTERN) return porf_box_num(porf_bits_to_f64(b));
  if (b & (1ull << 42)) return porf_arr_get_boxed(a, i, b);
  return (jsval){(f64)(u32)b, (i32)((b >> 43) & 0xFF)};
}
${sti}jsval porf_arr_get_raw(u32 a, u32 i) {
  const jsbits b = i < (u32)PORF_ARR_LEN(a) && i < (u32)PORF_ARR_CAP(a) ? *(jsbits*)(MEM + PORF_ARR_ENT(a) + ((u64)i << 3)) : 0;
  return b == 0 ? JV_UNDEFINED : porf_unpack(b);
}

${st}PORF_NOINLINE u32 porf_arr_grow(u32 a, u32 need) {
  u64 cap = (u32)PORF_ARR_CAP(a);
  if (need <= cap) return PORF_ARR_ENT(a);
  const u32 copy = (u32)PORF_ARR_LEN(a) < cap ? (u32)PORF_ARR_LEN(a) : (u32)cap;
  while (cap < need) cap += cap >> 1 > 4 ? cap >> 1 : 4;
  if (cap > (PORF_HEAP_LIMIT >> 3)) {
    if ((u64)need > (PORF_HEAP_LIMIT >> 3)) porf_arr_oom(need);
    cap = need;
  }
  const u32 req = (u32)cap << 3;
  const u32 ent = porf_alloc(req, 250u);
  const u32 old = PORF_ARR_ENT(a);
  memcpy(MEM + ent, MEM + old, (size_t)copy << 3);
  const u32 zend = porf_gc_alloc_size(ent, req);
  if (zend > (copy << 3)) memset(MEM + ent + ((u64)copy << 3), 0, (size_t)zend - ((size_t)copy << 3));
  if (zend > req && (zend >> 3) <= (PORF_HEAP_LIMIT >> 3)) cap = zend >> 3;
  porf_gc_entries_moved(old != a + 16u ? old : 0u, ent);
  PORF_ARR_ENT(a) = ent; PORF_ARR_CAP(a) = (i32)cap;
  porf_gc_card_fast(a);
  return ent;
}

// frozen, sealed, not extensible, or with setters or read-only elements
${sti}i32 porf_arr_fixed(u32 a) { const u32 u = PORF_ARR_UNDERLYING(a); return __builtin_expect(u != 0, 0) && (MEM[u + 4] & 4) != 0; }
${sti}void porf_arr_set(u32 a, u32 i, jsval v) {
  const i32 len = PORF_ARR_LEN(a);
  if (__builtin_expect(i >= (u32)PORF_ARR_CAP(a), 0)) porf_arr_grow(a, i + 1u);
  if (i >= (u32)len) PORF_ARR_LEN(a) = (i32)i + 1;
  const u32 ent = PORF_ARR_ENT(a);
  *(jsbits*)(MEM + ent + ((u64)i << 3)) = porf_arr_pack(v);
  // separate entries take the slot's card, the header's would rescan every element
  if (porf_gc_type_can_reference(v.type)) {
    if (ent != a + 16u) porf_gc_barrier_slot(a, ent, ent + (i << 3));
      else porf_gc_card_fast(a);
  }
}

// a function value: [fnIdx u32][env u32]
${st}PORF_NOINLINE u32 porf_fn_new(u32 idx, u32 env) {
  const u32 rec = porf_alloc(8, ${TYPES.function});
  *(u32*)(MEM + rec) = idx;
  *(u32*)(MEM + rec + 4) = env;
  return rec;
}


// copy of a static array template, nested ones too
${st}u32 porf_arr_clone_static(u32 src) {
  const i32 len = PORF_ARR_LEN(src);
  const u32 a = porf_arr_new(len, len);
  memcpy(MEM + PORF_ARR_ENT(a), MEM + src + 16, (size_t)len << 3);
  for (i32 i = 0; i < len; i++) {
    const jsbits b = *(jsbits*)(MEM + src + 16 + ((u64)i << 3));
    if ((b & (JV_PATTERN | (0xFFull << 43))) == (JV_PATTERN | ((u64)${TYPES.array} << 43))) porf_arr_set(a, (u32)i, porf_box(porf_arr_clone_static((u32)b), ${TYPES.array}));
  }
  return a;
}
${iterClose ? `
${st}void porf_iter_link(jsval rec) {
  porf_arr_set((u32)rec.val, 4, porf_iter_open);
  porf_arr_set((u32)rec.val, 5, porf_box_num((f64)(porf_try_depth - porf_iter_base)));
  porf_iter_open = rec;
}

${st}void porf_iter_unlink(void) {
  porf_iter_open = porf_arr_get((u32)porf_iter_open.val, 4);
}

// nothing has the record any more
${st}void porf_iter_done(u32 rec) {
  porf_iter_unlink();
  if (PORF_ARR_LEN(rec) != 8) return;
  const jsbits* r = (const jsbits*)(MEM + PORF_ARR_ENT(rec));
  const i32 of = porf_unpack(r[0]).type;
  if ((of == ${TYPES.set} || of == ${TYPES.map}) && porf_unpack(r[3]).val == 0.0) porf_iter_spare = rec;
}

PORF_CC jsval ${iterClose}(jsval);

// close the records a throw leaves, dropping errors from closing unless it is a generator return
static void porf_iter_unwind(void) {
  jsval exception = porf_exception;
  while (porf_jv_type(porf_iter_open) != ${TYPES.undefined} &&
         porf_iter_base + (i32)porf_arr_get((u32)porf_iter_open.val, 5).val >= porf_try_depth) {
    const jsval rec = porf_iter_open;
    porf_iter_open = porf_arr_get((u32)rec.val, 4);
    const i32 depth = porf_try_depth++;
    if (_setjmp(porf_try_ensure()[depth]) == 0) ${iterClose}(rec);
      else if (porf_jv_eq(exception, porf_box(0.0, ${TYPES.__porffor_generator}))) exception = porf_exception;
    porf_try_depth = depth;
  }
  porf_exception = exception;
}
` : ''}
${st}void porf_arr_delete(u32 a, u32 i) {
  if (i >= (u32)PORF_ARR_LEN(a) || i >= (u32)PORF_ARR_CAP(a)) return;
  *(jsbits*)(MEM + PORF_ARR_ENT(a) + ((u64)i << 3)) = 0;
}

${st}void porf_arr_set_len(u32 a, u32 new_len) {
  const u32 old_len = (u32)PORF_ARR_LEN(a);
  if (new_len < old_len) {
    const u32 cap = (u32)PORF_ARR_CAP(a);
    const u32 clear = old_len < cap ? old_len : cap;
    if (new_len < clear) memset(MEM + PORF_ARR_ENT(a) + ((u64)new_len << 3), 0, ((size_t)clear - new_len) << 3);
  }
  PORF_ARR_LEN(a) = (i32)new_len;
}

${st}jsval porf_arr_push(u32 a, jsval v) {
  const i32 len = PORF_ARR_LEN(a);
  const u32 ent = (u32)len < (u32)PORF_ARR_CAP(a) ? PORF_ARR_ENT(a) : porf_arr_grow(a, len + 1);
  *(jsbits*)(MEM + ent + ((u64)len << 3)) = porf_arr_pack(v);
  PORF_ARR_LEN(a) = len + 1;
  if (porf_gc_type_can_reference(v.type)) {
    if (ent != a + 16u) porf_gc_barrier_slot(a, ent, ent + ((u32)len << 3));
      else porf_gc_card_fast(a);
  }
  return porf_box_num((f64)(len + 1));
}

${st}jsval porf_rope_flat(jsval r);
${st}PORF_NOINLINE jsval porf_arr_get_boxed(u32 a, u32 i, jsbits b) {
  if ((b & PORF_ROPE_BITS) != PORF_ROPE_BITS) return porf_unpack_bigint(b);
  volatile u32 keep_a = a;
  const jsval v = porf_rope_flat(porf_unpack(b));
  const u32 ent = PORF_ARR_ENT(keep_a);
  *(jsbits*)(MEM + ent + ((u64)i << 3)) = porf_arr_pack(v);
  if (ent != keep_a + 16u) porf_gc_barrier_slot(keep_a, ent, ent + (i << 3));
    else porf_gc_barrier(keep_a, ${TYPES.array});
  return v;
}
${st}void porf_arr_set_append(u32 a, u32 i, jsval v) {
  porf_arr_set(a, i, v);
  if (v.type == ${TYPES.__porffor_rope}) *(jsbits*)(MEM + PORF_ARR_ENT(a) + ((u64)i << 3)) = PORF_ROPE_BITS | (u32)v.val;
}

${st}u32 porf_arr_of(u32 n, const jsval* v) {
  const u32 cap = n < 4 ? 4 : n, a = porf_alloc(16 + (cap << 3), ${TYPES.array});
  PORF_ARR_LEN(a) = (i32)n; PORF_ARR_ENT(a) = a + 16; PORF_ARR_CAP(a) = (i32)cap; PORF_ARR_UNDERLYING(a) = 0;
  jsbits* ent = (jsbits*)(MEM + a + 16);
  if (n < 4) memset(ent, 0, 32);
  for (u32 i = 0; i < n; i++) ent[i] = porf_arr_pack(v[i]);
  return a;
}
${sti}i32 porf_strict_eq(jsval a, jsval b);
${st}i32 porf_strict_eq_call(jsval a, jsval b);
${st}PORF_NOINLINE i32 porf_str_eq(jsval a, jsval b);
// -1 when it is not there, see _internal_hashtable.ts
// strings, BigInts, -0 and NaNs can be equal with other bits
static inline int porf_hash_deep(jsval key) { return (key.type | 128) == ${TYPES.bytestring} || key.type == ${TYPES.bigint} || (porf_jv_is_num(key) && !(key.val != 0.0)); }
${st}i32 porf_hash_scan(u32 table, jsval key) {
  const u32 arr = *(u32*)(MEM + table), n = (u32)PORF_ARR_LEN(arr);
  const jsbits* keys = (const jsbits*)(MEM + PORF_ARR_ENT(arr));
  const jsbits bits = porf_arr_pack(key);
  for (u32 i = 0; i < n; i++) if (keys[i] == bits) return (i32)i;
  if ((key.type | 128) == ${TYPES.bytestring}) {
    const u32 len = *(u32*)(MEM + (u32)key.val);
    for (u32 i = 0; i < n; i++) {
      const jsval x = porf_unpack(keys[i]);
      if (keys[i] != ~0ull && (x.type | 128) == ${TYPES.bytestring} && *(u32*)(MEM + (u32)x.val) == len && porf_strict_eq(x, key)) return (i32)i;
    }
  } else if (porf_hash_deep(key)) for (u32 i = 0; i < n; i++) {
    if (keys[i] == ~0ull) continue;
    const jsval x = porf_unpack(keys[i]);
    if (porf_strict_eq(x, key) || (x.val != x.val && key.val != key.val)) return (i32)i;
  }
  return -1;
}
${st}i32 porf_hash_find(u32 table, jsval key, u32 hash) {
  const jsbits* keys = (const jsbits*)(MEM + PORF_ARR_ENT(*(u32*)(MEM + table)));
  const i32* buckets = (const i32*)(MEM + *(u32*)(MEM + table + 8));
  const u32 mask = *(u32*)(MEM + table + 12) - 1u;
  const int deep = porf_hash_deep(key);
  const jsbits bits = porf_arr_pack(key);
  for (u32 slot = hash & mask;; slot = (slot + 1) & mask) {
    const i32 entry = buckets[slot];
    if (entry == 0) return -1;
    if (entry == -1) continue;
    const jsbits at = keys[entry - 1];
    if (at == bits) return (i32)slot;
    if (deep && at != ~0ull) {
      const jsval x = porf_unpack(at);
      if (porf_strict_eq(x, key) || (x.val != x.val && key.val != key.val)) return (i32)slot;
    }
  }
}
// 0 at the end and for everything else, see __Porffor_iterator_step
${st}int porf_table_step(u32 rec, jsbits* out) {
  jsbits* r = (jsbits*)(MEM + PORF_ARR_ENT(rec));
  if (porf_unpack(r[2]).val != 0.0) return 0;
  const f64 through = porf_unpack(r[3]).val;
  if (through == 4.0) {
    rec = (u32)porf_unpack(r[0]).val;
    if (PORF_ARR_LEN(rec) < 8) return 0;
    r = (jsbits*)(MEM + PORF_ARR_ENT(rec));
  } else if (through != 0.0 || PORF_ARR_LEN(rec) < 8) return 0;
  const jsval of = porf_unpack(r[0]);
  if (of.type != ${TYPES.set} && of.type != ${TYPES.map}) return 0;
  const i32 kind = (i32)porf_unpack(r[6]).val;
  const u32 table = (u32)of.val, keys = *(u32*)(MEM + table);
  if ((u32)porf_unpack(r[7]).val != keys) return 0;
  const jsbits* list = (const jsbits*)(MEM + PORF_ARR_ENT(keys));
  const u32 n = (u32)PORF_ARR_LEN(keys);
  u32 i = (u32)porf_unpack(r[1]).val;
  while (i < n && list[i] == ~0ull) i++;
  if (i >= n) return 0;
  r[1] = porf_pack(porf_box_num((f64)(i + 1)));
  const jsbits key = list[i], value = of.type == ${TYPES.set} ? key : ((const jsbits*)(MEM + PORF_ARR_ENT(*(u32*)(MEM + table + 4))))[i];
  if (kind == 1 || of.type == ${TYPES.set} && kind != 3) { *out = key; return 1; }
  if (kind == 2) { *out = value; return 1; }
  const jsval both[2] = { porf_unpack(key), porf_unpack(value) };
  *out = porf_pack(porf_box(porf_arr_of(2, both), ${TYPES.array}));
  return 1;
}
// patterns a finite automaton can do: no lookaround, backreferences or counted groups
// next holds the row to go to per char and for the end
#define PORF_DFA_ROW 257u
#define PORF_DFA_ROWS 64u
#define PORF_DFA_ITEMS 24u
typedef struct {
  u32 bc, count;
  int anchored, word, line;
  u16* next;
  u32 size[PORF_DFA_ROWS], items[PORF_DFA_ROWS][PORF_DFA_ITEMS];
  u8 before[PORF_DFA_ROWS];
} porf_dfa;
// in blobs' byte 40: how often one was tried, or 255 for the ones without
static porf_dfa* porf_dfas[240];
static u32 porf_dfa_count = 0;
static inline int porf_dfa_is_word(u32 c) { return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || c == 95 || (c >= 97 && c <= 122); }
// 1 start of the input, 2 word, 4 line terminator
static u32 porf_dfa_state(porf_dfa* d, const u32* items, u32 n, u8 before) {
  for (u32 i = 0; i < d->count; i++) if (d->size[i] == n && d->before[i] == before && memcmp(d->items[i], items, n * 4) == 0) return i;
  if (d->count == PORF_DFA_ROWS) return ~0u;
  const u32 i = d->count;
  if ((i & 3u) == 0) {
    u16* const to = (u16*)realloc(d->next, (i + 4) * PORF_DFA_ROW * 2);
    if (!to) return ~0u;
    d->next = to;
  }
  memset(d->next + i * PORF_DFA_ROW, 0xff, PORF_DFA_ROW * 2);
  d->size[i] = n;
  d->before[i] = before;
  memcpy(d->items[i], items, n * 4);
  d->count = i + 1;
  return i;
}
// 0xfffe: matched, 0xfffd: never will, 0xfffc: not for an automaton, 0xfffb: starts over, else a row
PORF_NOINLINE static u32 porf_dfa_step(porf_dfa* d, u32 row, u32 c) {
  const u32 from = row / PORF_DFA_ROW;
  const u8* const bc = MEM + d->bc;
  const u8 before = d->before[from];
  u32 stack[PORF_DFA_ITEMS * 8], seen[PORF_DFA_ITEMS * 8], out[PORF_DFA_ITEMS + 1], top = 0, saw = 0, n = 0;
  #define PORF_DFA_BAIL() { d->next[row + c] = 0xfffc; return 0xfffc; }
  #define PORF_DFA_ADD(item) { const u32 _x = (item); u32 _i = 0; while (_i < saw && seen[_i] != _x) _i++; if (_i == saw) { if (saw == PORF_DFA_ITEMS * 8) PORF_DFA_BAIL(); seen[saw++] = _x; stack[top++] = _x; } }
  #define PORF_DFA_EAT(item) { const u32 _x = (item); u32 _i = 0; while (_i < n && out[_i] < _x) _i++; if (_i == n || out[_i] != _x) { if (n == PORF_DFA_ITEMS) PORF_DFA_BAIL(); memmove(out + _i + 1, out + _i, (n - _i) * 4); out[_i] = _x; n++; } }
  #define PORF_DFA_U16(at) ((u32)bc[at] | (u32)bc[(at) + 1] << 8)
  #define PORF_DFA_U32(at) (PORF_DFA_U16(at) | PORF_DFA_U16((at) + 2) << 16)
  #define PORF_DFA_BIT(at) (c < 256 && (bc[(at) + (c >> 3)] >> (c & 7) & 1))
  for (u32 i = 0; i < d->size[from]; i++) PORF_DFA_ADD(d->items[from][i]);
  while (top != 0) {
    const u32 item = stack[--top], pc = item >> 8, k = item & 255u;
    if (pc >= 1u << 23) PORF_DFA_BAIL();
    switch (bc[pc]) {
      case 0x00: d->next[row + c] = 0xfffe; return 0xfffe;
      case 0x01: if (c == bc[pc + 1]) PORF_DFA_EAT((pc + 2) << 8); break;
      case 0x02: if (c < 256 && c == PORF_DFA_U16(pc + 1)) PORF_DFA_EAT((pc + 3) << 8); break;
      case 0x03: if (c < 256 && (c == PORF_DFA_U16(pc + 1) || c == PORF_DFA_U16(pc + 3))) PORF_DFA_EAT((pc + 5) << 8); break;
      case 0x04: if (PORF_DFA_BIT(pc + 1)) PORF_DFA_EAT((pc + 33) << 8); break;
      case 0x05: if (PORF_DFA_BIT(pc + 3)) PORF_DFA_EAT((pc + 35 + PORF_DFA_U16(pc + 1) * 8) << 8); break;
      case 0x06: if (c < 256) PORF_DFA_EAT((pc + 1) << 8); break;
      case 0x07: case 0x08: case 0x09: case 0x0a: case 0x20: {
        const u8 op = bc[pc];
        const u32 min = PORF_DFA_U16(pc + 2), max = PORF_DFA_U16(pc + 4);
        if (bc[pc + 1] != 0 || min > 255 || (max != 0xffff && max > 255)) PORF_DFA_BAIL();
        u32 after = pc + 6;
        int ok = c < 256;
        if (op == 0x07) { ok = c < 256 && c == PORF_DFA_U16(pc + 6); after += 2; }
          else if (op == 0x08) { ok = PORF_DFA_BIT(pc + 6); after += 32; }
          else if (op == 0x09) { ok = PORF_DFA_BIT(pc + 8); after += 34 + PORF_DFA_U16(pc + 6) * 8; }
          else if (op == 0x20) { ok = c < 256 && c != PORF_DFA_U16(pc + 6); after += 2; }
        if (k >= min) PORF_DFA_ADD(after << 8);
        if (ok && (max == 0xffff || k < max)) PORF_DFA_EAT(pc << 8 | (max == 0xffff && k >= min ? k : k + 1));
        break;
      }
      case 0x0b: PORF_DFA_ADD(PORF_DFA_U32(pc + 1) << 8); PORF_DFA_ADD(PORF_DFA_U32(pc + 5) << 8); break;
      case 0x0c: PORF_DFA_ADD(PORF_DFA_U32(pc + 1) << 8); break;
      case 0x0d: PORF_DFA_ADD(PORF_DFA_U32(pc + 3) << 8); PORF_DFA_ADD(PORF_DFA_U32(pc + 7) << 8); break;
      case 0x0e: PORF_DFA_ADD(PORF_DFA_U32(pc + 3) << 8); break;
      case 0x1f: PORF_DFA_ADD((pc + 7) << 8); PORF_DFA_ADD(PORF_DFA_U32(pc + 3) << 8); break;
      case 0x12: PORF_DFA_ADD((pc + 4) << 8); break;
      case 0x13: PORF_DFA_ADD((pc + 5) << 8); break;
      case 0x16: if (before == 1) PORF_DFA_ADD((pc + 1) << 8); break;
      case 0x17: if (c == 256) PORF_DFA_ADD((pc + 1) << 8); break;
      case 0x18: case 0x19: case 0x24: case 0x25: {
        if (!d->word) { d->word = 1; return 0xfffb; }
        const int edge = (before == 2) != (c < 256 && porf_dfa_is_word(c));
        if (edge == !(bc[pc] & 1)) PORF_DFA_ADD((pc + 1) << 8);
        break;
      }
      case 0x22: if (!d->line) { d->line = 1; return 0xfffb; } if (before == 1 || before == 4) PORF_DFA_ADD((pc + 1) << 8); break;
      case 0x23: if (c == 256 || c == 10 || c == 13) PORF_DFA_ADD((pc + 1) << 8); break;
      case 0x1c: break;
      case 0x28: {
        const u32 cases = PORF_DFA_U16(pc + 1);
        for (u32 i = 0; i < cases; i++) if (bc[pc + 3 + i * 5] == c) { PORF_DFA_EAT(PORF_DFA_U32(pc + 4 + i * 5) << 8); break; }
        break;
      }
      case 0x29: if (c == bc[pc + 2 + k]) PORF_DFA_EAT(k + 1 == bc[pc + 1] ? (pc + 2 + bc[pc + 1]) << 8 : item + 1); break;
      default: PORF_DFA_BAIL();
    }
  }
  if (c == 256) return d->next[row + c] = 0xfffd;
  // the rest of the input is another chance
  if (!d->anchored) PORF_DFA_EAT(0);
  if (n == 0) return d->next[row + c] = 0xfffd;
  const u32 to = porf_dfa_state(d, out, n, d->word && porf_dfa_is_word(c) ? 2 : d->line && (c == 10 || c == 13) ? 4 : 0);
  if (to == ~0u) PORF_DFA_BAIL();
  return d->next[row + c] = (u16)(to * PORF_DFA_ROW);
}
// 1 or 0, -1 when there is no telling
${st}i32 porf_regex_has(u32 blob, u32 input, i32 anchored) {
  u8* const tried = MEM + blob + 40;
  if (*tried == 255) return -1;
  if (*tried < 3) { *tried += 1; return -1; }
  if (*tried < 15) {
    if (porf_dfa_count == 240) { *tried = 255; return -1; }
    porf_dfa* const d = (porf_dfa*)calloc(1, sizeof(porf_dfa));
    if (!d) return -1;
    d->bc = blob + 44;
    d->anchored = anchored;
    const u32 start = 0;
    if (porf_dfa_state(d, &start, 1, 1) != 0) { free(d); return -1; }
    *tried = (u8)(15 + porf_dfa_count);
    porf_dfas[porf_dfa_count++] = d;
  }
  porf_dfa* const d = porf_dfas[*tried - 15];
  const u8* const s = MEM + input + 4;
  const u32 n = *(const u32*)(MEM + input);
  u32 row = 0, i = 0;
  const u16* next = d->next;
  for (; i <= n; i++) {
    // most chars change nothing, four can be looked up at once
    for (const u16* at = next + row; i + 4 <= n && at[s[i]] == row && at[s[i + 1]] == row && at[s[i + 2]] == row && at[s[i + 3]] == row;) i += 4;
    const u32 c = i == n ? 256u : s[i];
    u32 to = next[row + c];
    if (to >= 0xfffb) {
      if (to == 0xffff) { to = porf_dfa_step(d, row, c); next = d->next; }
      if (to == 0xfffe) return 1;
      if (to == 0xfffb) {
        const u32 start = 0;
        d->count = 0;
        (void)porf_dfa_state(d, &start, 1, 1);
        next = d->next;
        row = 0;
        i = ~0u;
        continue;
      }
      if (to == 0xfffd) return 0;
      if (to == 0xfffc) { free(d->next); free(d); porf_dfas[*tried - 15] = NULL; *tried = 255; return -1; }
    }
    row = to;
  }
  return 0;
}
// keys of a shape as JSON. state 1 seen, 2 not possible, 3 there
typedef struct { u16 shape; u8 state; u8* text; u16 ends[65]; } porf_json_keys;
static porf_json_keys porf_json_shapes[64];
${st}const porf_json_keys* porf_json_keys_of(u32 shape, u32 desc, u32 n) {
  porf_json_keys* const e = &porf_json_shapes[shape & 63u];
  if (e->shape != shape) { e->shape = (u16)shape; e->state = 1; return NULL; }
  if (e->state == 3) return e;
  if (e->state == 2) return NULL;
  e->state = 2;
  if (n > 64) return NULL;
  u32 total = 0;
  for (u32 i = 0; i < n; i++) {
    const u8* const d = MEM + desc + i * 12u;
    if (d[9] != ${TYPES.bytestring}) return NULL;
    const u8* const k = MEM + *(const u32*)(d + 4);
    const u32 len = *(const u32*)k;
    if (len > 8192) return NULL;
    for (u32 j = 0; j < len; j++) if (k[4 + j] < 32 || k[4 + j] == 34 || k[4 + j] == 92) return NULL;
    total += len + 3u;
    if (total > 16384) return NULL;
    e->ends[i + 1] = (u16)total;
  }
  // copied in pieces of 16
  u8* p = (u8*)realloc(e->text, total + 16u);
  if (!p) return NULL;
  e->text = p;
  for (u32 i = 0; i < n; i++) {
    const u32 k = *(const u32*)(MEM + desc + i * 12u + 4), len = *(const u32*)(MEM + k);
    *p++ = 34;
    memcpy(p, MEM + k + 4, len);
    p += len;
    *p++ = 34; *p++ = 58;
  }
  memset(p, 0, 16);
  e->state = 3;
  return e;
}
${sti}i32 porf_arr_plain(u32 a) { return PORF_ARR_UNDERLYING(a) == 0 && !porf_index_keys && PORF_ARR_LEN(a) >= 0 && PORF_ARR_LEN(a) < 2147483392; }
// whether all elements are where porf_arr_find looks, unless there are holes
${sti}i32 porf_arr_listed(u32 a) { return PORF_ARR_LEN(a) >= 0 && (PORF_ARR_LEN(a) <= PORF_ARR_CAP(a) || porf_arr_plain(a)); }
// -1 when absent, -3 at holes that can have a value. === or SameValueZero
${st}i32 porf_arr_find(u32 a, u32 from, jsval key, i32 same) {
  const u32 cap = (u32)PORF_ARR_CAP(a), len = (u32)PORF_ARR_LEN(a), n = len < cap ? len : cap;
  const jsbits* ent = (const jsbits*)(MEM + PORF_ARR_ENT(a));
  const i32 plain = porf_arr_plain(a);
  if ((key.type | 128) == ${TYPES.bytestring}) {
    const u32 size = *(const u32*)(MEM + (u32)key.val);
    // of short ones all chars are looked at once
    const u32 mask = size >= 4 ? ~0u : (1u << (size * 8)) - 1u, head = *(const u32*)(MEM + (u32)key.val + 4) & mask;
    const int same_kind = key.type == ${TYPES.bytestring};
    for (u32 i = from; i < n; i++) {
      if ((ent[i] & PORF_ROPE_BITS) == PORF_ROPE_BITS) (void)porf_arr_get(a, i);
      const jsbits b = ent[i];
      if ((b & (JV_PATTERN | (127ull << 43))) != (JV_PATTERN | (${TYPES.string}ull << 43))) {
        if (b == 0 && !plain) return -3;
        continue;
      }
      const u32 p = (u32)b;
      if (p == (u32)key.val) return (i32)i;
      if (*(const u32*)(MEM + p) != size) continue;
      if (same_kind && (b >> 43 & 128)) {
        if ((*(const u32*)(MEM + p + 4) & mask) != head) continue;
        if (size <= 4) return (i32)i;
      }
      if (porf_str_eq(porf_unpack(b), key)) return (i32)i;
    }
    return -1;
  }
  if (key.type == ${TYPES.undefined} && same) {
    for (u32 i = from; i < n; i++) if (ent[i] == 0 || porf_unpack(ent[i]).type == ${TYPES.undefined}) return ent[i] == 0 && !plain ? -3 : (i32)i;
    return len > cap && len > from ? (i32)(from > cap ? from : cap) : -1;
  }
  // BigInts, -0 and NaNs can be equal with other bits
  if (key.type != ${TYPES.bigint} && !(porf_jv_is_num(key) && !(key.val != 0.0 && key.val == key.val))) {
    const jsbits bits = porf_arr_pack(key);
    for (u32 i = from; i < n; i++) {
      if (ent[i] == bits) return (i32)i;
      if (ent[i] == 0 && !plain) return -3;
    }
    return -1;
  }
  for (u32 i = from; i < n; i++) if (ent[i] != 0) {
    const jsval x = porf_unpack(ent[i]);
    if (porf_strict_eq_call(x, key) || (same && porf_jv_is_num(x) && porf_jv_is_num(key) && x.val != x.val && key.val != key.val)) return (i32)i;
  } else if (!plain) return -3;
  return -1;
}
// for arrays without own properties, while no index can be inherited
${st}jsval porf_arr_push_all(u32 a, u32 n, const jsval* v) {
  const u32 len = (u32)PORF_ARR_LEN(a), ent = porf_arr_grow(a, len + n);
  jsbits* to = (jsbits*)(MEM + ent) + len;
  i32 refs = 0;
  for (u32 i = 0; i < n; i++) {
    to[i] = porf_arr_pack(v[i]);
    if (porf_gc_type_can_reference(v[i].type)) {
      if (ent != a + 16u) porf_gc_barrier_slot(a, ent, ent + ((len + i) << 3));
        else refs = 1;
    }
  }
  if (refs) porf_gc_barrier(a, ${TYPES.array});
  PORF_ARR_LEN(a) = (i32)(len + n);
  return porf_box_num((f64)(len + n));
}

${st}u32 porf_bstr_new(u32 len) {
  const u32 s = porf_alloc(4 + len, ${TYPES.bytestring});
  *(u32*)(MEM + s) = len;
  return s;
}

${st}jsval porf_str_append(jsval a, jsval b) {
  volatile u32 keep_a = (u32)a.val, keep_b = (u32)b.val;
  const u32 pa = keep_a, pb = keep_b;
  const u32 la = *(u32*)(MEM + pa), lb = *(u32*)(MEM + pb);
  if (lb == 0) return a;
  const u32 wide = a.type == ${TYPES.string} || b.type == ${TYPES.string};
  u32 slot = 0, free = PORF_STR_BUILDERS;
  for (; slot < PORF_STR_BUILDERS; slot++) {
    if (porf_str_builder_caps[slot] == 0) { if (free == PORF_STR_BUILDERS) free = slot; }
      else if (porf_str_builders[slot] == pa) break;
  }
  if (slot != PORF_STR_BUILDERS && porf_str_builder_pins[slot] != 0) slot = PORF_STR_BUILDERS;

  u32 s = pa;
  if (slot == PORF_STR_BUILDERS || la + lb > porf_str_builder_caps[slot] || (wide && a.type == ${TYPES.bytestring})) {
    const u32 cap = (la + lb) * 2 + 16;
    s = porf_alloc(4 + (cap << wide), wide ? ${TYPES.string} : ${TYPES.bytestring});
    if (wide && a.type == ${TYPES.bytestring}) {
      u16* out = (u16*)(MEM + s + 4);
      for (u32 i = 0; i < la; i++) out[i] = MEM[pa + 4 + i];
    } else {
      memcpy(MEM + s + 4, MEM + pa + 4, (size_t)la << wide);
    }
    // only this variable had the old one, reads would have sealed it
    if (slot != PORF_STR_BUILDERS) porf_gc_free_large(pa);
    // full: evict the newest builder, nested ones are short lived
    if (slot == PORF_STR_BUILDERS) slot = porf_str_builder_last = free == PORF_STR_BUILDERS ? porf_str_builder_last : free;
    porf_str_builders[slot] = s;
    porf_str_builder_caps[slot] = cap;
    porf_str_builder_pins[slot] = 0;
  }

  if (!wide) {
    porf_copy(MEM + s + 4 + la, MEM + pb + 4, lb);
  } else if (b.type == ${TYPES.string}) {
    memcpy(MEM + s + 4 + la * 2, MEM + pb + 4, (size_t)lb * 2);
  } else {
    u16* out = (u16*)(MEM + s + 4) + la;
    for (u32 i = 0; i < lb; i++) out[i] = MEM[pb + 4 + i];
  }
  *(u32*)(MEM + s) = la + lb;
  return porf_box((f64)s, wide ? ${TYPES.string} : ${TYPES.bytestring});
}

${st}PORF_NOINLINE i32 porf_str_pin(jsval v) {
  if ((v.type | 128) != ${TYPES.bytestring}) return 0;
  for (u32 i = 0; i < PORF_STR_BUILDERS; i++) if (porf_str_builder_caps[i] != 0 && porf_str_builders[i] == (u32)v.val) {
    porf_str_builder_pins[i]++;
    return (i32)i + 1;
  }
  return 0;
}
${st}PORF_NOINLINE void porf_str_unpin(jsval v, i32 pin) {
  if (pin != 0 && porf_str_builders[pin - 1] == (u32)v.val && porf_str_builder_pins[pin - 1] != 0) porf_str_builder_pins[pin - 1]--;
}
${st}PORF_NOINLINE void porf_str_seal_call(u32 p) {
  for (u32 i = 0; i < PORF_STR_BUILDERS; i++) if (porf_str_builders[i] == p) porf_str_builder_caps[i] = 0;
}

${sti}jsval porf_str_seal(jsval v) {
  if (v.type == ${TYPES.string} || v.type == ${TYPES.bytestring}) porf_str_seal_call((u32)v.val);
  return v;
}

${sti}__attribute__((always_inline)) jsval porf_str_concat(jsval a, jsval b) {
  volatile u32 keep_a = (u32)a.val, keep_b = (u32)b.val;
  const u32 pa = keep_a, pb = keep_b;
  const u32 la = *(u32*)(MEM + pa), lb = *(u32*)(MEM + pb);
  // builtins count on the result being wide when one side is
  if (la == 0 && (a.type == ${TYPES.bytestring} || b.type == ${TYPES.string})) return porf_str_seal(b);
  if (lb == 0 && (b.type == ${TYPES.bytestring} || a.type == ${TYPES.string})) return porf_str_seal(a);
  if (a.type == ${TYPES.bytestring} && b.type == ${TYPES.bytestring}) {
    const u32 s = porf_alloc(4 + la + lb, ${TYPES.bytestring});
    *(u32*)(MEM + s) = la + lb;
    porf_copy(MEM + s + 4, MEM + pa + 4, la);
    porf_copy(MEM + s + 4 + la, MEM + pb + 4, lb);
    return porf_box((f64)s, ${TYPES.bytestring});
  }

  const u32 s = porf_alloc(4 + (la + lb) * 2, ${TYPES.string});
  *(u32*)(MEM + s) = la + lb;
  u16* out = (u16*)(MEM + s + 4);
  if (a.type == ${TYPES.bytestring}) {
    for (u32 i = 0; i < la; i++) out[i] = MEM[pa + 4 + i];
  } else {
    memcpy(out, MEM + pa + 4, (size_t)la * 2);
  }
  out += la;
  if (b.type == ${TYPES.bytestring}) {
    for (u32 i = 0; i < lb; i++) out[i] = MEM[pb + 4 + i];
  } else {
    memcpy(out, MEM + pb + 4, (size_t)lb * 2);
  }
  return porf_box((f64)s, ${TYPES.string});
}

// rope:   [len u32 @0][buf u32 @4][flat u32 @8], the first len chars of buf, flat once made
// buffer: [used u32 @0][cap u32 @4][wide u32 @8][chars @12], the newest view appends in place
${st}u32 porf_rope_buffer(u32 cap, u32 wide) {
  const u32 buf = porf_alloc(12 + (cap << wide), 0);
  *(u32*)(MEM + buf + 4) = cap;
  *(u32*)(MEM + buf + 8) = wide;
  return buf;
}

${st}jsval porf_rope_new(u32 len, u32 buf) {
  volatile u32 keep_buf = buf;
  const u32 r = porf_alloc(12, ${TYPES.__porffor_rope});
  *(u32*)(MEM + r) = len;
  *(u32*)(MEM + r + 4) = keep_buf;
  *(u32*)(MEM + r + 8) = 0;
  return porf_box((f64)r, ${TYPES.__porffor_rope});
}

${sti}void porf_rope_copy(u32 buf, const u8* from, u32 n, u32 from_wide) {
  const u32 used = *(u32*)(MEM + buf), wide = *(u32*)(MEM + buf + 8);
  if (wide == from_wide) {
    porf_copy(MEM + buf + 12 + (used << wide), from, (size_t)n << wide);
  } else {
    u16* out = (u16*)(MEM + buf + 12) + used;
    for (u32 i = 0; i < n; i++) out[i] = from[i];
  }
  *(u32*)(MEM + buf) = used + n;
}

${st}jsval porf_rope_append(jsval r, jsval s) {
  volatile u32 keep_r = (u32)r.val, keep_s = (u32)s.val;
  const u32 pr = keep_r, ps = keep_s;
  const u32 len = *(u32*)(MEM + pr), ls = *(u32*)(MEM + ps), wide = s.type == ${TYPES.string};
  if (ls == 0) return r;
  u32 buf = *(u32*)(MEM + pr + 4);
  const u32 buf_wide = *(u32*)(MEM + buf + 8);
  if (len != *(u32*)(MEM + buf) || len + ls > *(u32*)(MEM + buf + 4) || wide > buf_wide) {
    const u32 grown = porf_rope_buffer((len + ls) * 2, wide | buf_wide);
    porf_rope_copy(grown, MEM + buf + 12, len, buf_wide);
    buf = grown;
  }
  volatile u32 keep_buf = buf;
  porf_rope_copy(buf, MEM + ps + 4, ls, wide);
  return porf_rope_new(len + ls, keep_buf);
}

// a + b of strings for x[k] += b: long results become ropes
${st}jsval porf_rope_add(jsval a, jsval b) {
  volatile u32 keep_a = (u32)a.val, keep_b = (u32)b.val;
  if (a.type != ${TYPES.__porffor_rope}) {
    if (*(u32*)(MEM + keep_a) + *(u32*)(MEM + keep_b) < 1024) return porf_str_concat(a, b);
    a = porf_rope_append(porf_rope_new(0, porf_rope_buffer(0, 0)), a);
  }
  return porf_rope_append(a, b);
}

${st}jsval porf_rope_flat(jsval r) {
  volatile u32 keep_r = (u32)r.val;
  const u32 pr = keep_r, wide = *(u32*)(MEM + *(u32*)(MEM + pr + 4) + 8);
  if (*(u32*)(MEM + pr + 8) == 0) {
    const u32 len = *(u32*)(MEM + pr);
    const u32 flat = porf_alloc(4 + (len << wide), wide ? ${TYPES.string} : ${TYPES.bytestring});
    *(u32*)(MEM + flat) = len;
    memcpy(MEM + flat + 4, MEM + *(u32*)(MEM + pr + 4) + 12, (size_t)len << wide);
    *(u32*)(MEM + pr + 8) = flat;
    porf_gc_barrier(pr, ${TYPES.__porffor_rope});
  }
  return porf_box((f64)*(u32*)(MEM + pr + 8), wide ? ${TYPES.string} : ${TYPES.bytestring});
}

// a bytestring against a string of the same length
${st}PORF_NOINLINE i32 porf_str_eq_mixed(u32 pa, u32 pb, u32 la) {
  for (u32 i = 0; i < la; i++) if ((u16)MEM[pa + 4 + i] != *(u16*)(MEM + pb + 4 + i * 2)) return 0;
  return 1;
}

// v === a bytestring literal of length n
${st}PORF_NOINLINE i32 porf_str_is_call(jsval v, u32 lit, u32 n) {
  if ((v.type | 128) != ${TYPES.bytestring}) return 0;
  const u32 p = (u32)v.val;
  if (p == lit) return 1;
  if (*(u32*)(MEM + p) != n) return 0;
  if (v.type != ${TYPES.bytestring}) return porf_str_eq_mixed(lit, p, n);
  const u8* x = MEM + p + 4;
  const u8* y = MEM + lit + 4;
  // short: first and last word, overlapping
  if (n >= 8 && n <= 16) {
    u64 x0, y0, x1, y1;
    memcpy(&x0, x, 8); memcpy(&y0, y, 8); memcpy(&x1, x + n - 8, 8); memcpy(&y1, y + n - 8, 8);
    return x0 == y0 && x1 == y1;
  }
  if (n >= 4 && n < 8) {
    u32 x0, y0, x1, y1;
    memcpy(&x0, x, 4); memcpy(&y0, y, 4); memcpy(&x1, x + n - 4, 4); memcpy(&y1, y + n - 4, 4);
    return x0 == y0 && x1 == y1;
  }
  for (u32 i = 0; i < n; i++) if (x[i] != y[i]) return 0;
  return 1;
}
static inline PORF_ALWAYS_INLINE i32 porf_str_is(jsval v, u32 lit, u32 n) {
  return (v.type | 128) == ${TYPES.bytestring} && *(u32*)(MEM + (u32)v.val) == n && porf_str_is_call(v, lit, n);
}

${st}PORF_NOINLINE i32 porf_str_eq(jsval a, jsval b) {
  const u32 pa = (u32)a.val, pb = (u32)b.val;
  if (pa == pb) return 1;
  const u32 la = *(u32*)(MEM + pa);
  if (la != *(u32*)(MEM + pb)) return 0;
  const i32 ta = porf_jv_type(a), tb = porf_jv_type(b);
  if (ta == tb) {
    const u8* x = MEM + pa + 4;
    const u8* y = MEM + pb + 4;
    const size_t n = (size_t)la * (ta == ${TYPES.string} ? 2 : 1);
    // short ones (most keys): first and last word, overlapping
    if (n >= 8 && n <= 16) {
      u64 x0, y0, x1, y1;
      memcpy(&x0, x, 8); memcpy(&y0, y, 8); memcpy(&x1, x + n - 8, 8); memcpy(&y1, y + n - 8, 8);
      return x0 == y0 && x1 == y1;
    }
    if (n >= 4 && n < 8) {
      u32 x0, y0, x1, y1;
      memcpy(&x0, x, 4); memcpy(&y0, y, 4); memcpy(&x1, x + n - 4, 4); memcpy(&y1, y + n - 4, 4);
      return x0 == y0 && x1 == y1;
    }
    if (n <= 3) {
      if (n == 0) return 1;
      if (x[0] != y[0]) return 0;
      if (n == 1) return 1;
      if (x[1] != y[1]) return 0;
      return n == 2 || x[2] == y[2];
    }
    return memcmp(x, y, n) == 0;
  }
  return ta == ${TYPES.bytestring} ? porf_str_eq_mixed(pa, pb, la) : porf_str_eq_mixed(pb, pa, la);
}

${st}jsval porf_bstr_of(const char* buf, u32 len) {
  const u32 s = porf_bstr_new(len);
  porf_copy(MEM + s + 4, (const u8*)buf, len);
  return porf_box((f64)s, ${TYPES.bytestring});
}

// would rounding x * 10^k to an integer hit an exact tie
static int porf_num_tie(f64 x, i32 k) {
  x = fabs(x);
  if (k >= 0) {
    const f64 t = ldexp(x, k + 1);
    return t == trunc(t) && fmod(t, 2.0) == 1.0;
  }
  if (k < -22) return 0;
  f64 m = 1;
  for (i32 i = 0; i < -k; i++) m *= 10;
  return fmod(x, m) == m / 2;
}

static int porf_digits_inc(char* s, i32 n) {
  for (i32 i = n - 1; i >= 0; i--) {
    if (s[i] == '.') continue;
    if (s[i] != '9') {
      s[i]++;
      return 0;
    }
    s[i] = '0';
  }
  return 1;
}

// C rounds exact ties to even, JS away from zero
static i32 porf_num_digits(f64 x, i32 prec, char* digits) {
  char buf[128];
  snprintf(buf, sizeof buf, "%.*e", prec - 1, x);
  i32 e = atoi(strchr(buf, 'e') + 1);
  const int tie = porf_num_tie(x, prec - 1 - e);
  if (tie) snprintf(buf, sizeof buf, "%.*e", prec, x);
  digits[0] = buf[0];
  memcpy(digits + 1, buf + 2, (size_t)(prec - 1));
  if (tie && porf_digits_inc(digits, prec)) {
    digits[0] = '1';
    e++;
  }
  return e;
}

// ryu (Adams 2018), its tables only cover 1e-45 to 1e47
#ifdef __SIZEOF_INT128__
static const u64 porf_ryu_pow5[${RYU_SPLIT_N}][2] = { ${ryuSplit} };
static const u64 porf_ryu_pow5inv[${RYU_INV_N}][2] = { ${ryuInv} };
static inline u32 porf_ryu_pow5bits(i32 e) { return (u32)(((e * 1217359) >> 19) + 1); }
static inline u32 porf_ryu_pow5factor(u64 v) { u32 n = 0; while (v % 5 == 0) { v /= 5; n++; } return n; }
static inline u64 porf_ryu_mulshift(u64 m, const u64* mul, i32 j) {
  const unsigned __int128 b0 = (unsigned __int128)m * mul[0], b2 = (unsigned __int128)m * mul[1];
  return (u64)(((b0 >> 64) + b2) >> (j - 64));
}
static i32 porf_ryu(f64 x, u64* out, i32* exp10) {
  u64 bits;
  memcpy(&bits, &x, 8);
  const u64 ieeeM = bits & ((1ull << 52) - 1);
  const u32 ieeeE = (u32)(bits >> 52) & 0x7ffu;
  if (ieeeE == 0 || ieeeE == 0x7ffu) return 0;
  const i32 e2 = (i32)ieeeE - 1023 - 52 - 2;
  const u64 m2 = (1ull << 52) | ieeeM;
  const int acceptBounds = (m2 & 1) == 0;
  const u64 mv = 4 * m2;
  const u32 mmShift = ieeeM != 0 || ieeeE <= 1;
  u64 vr, vp, vm;
  i32 e10;
  int vmTrailingZeros = 0, vrTrailingZeros = 0;
  if (e2 >= 0) {
    const u32 q = (u32)((e2 * 78913) >> 18) - (e2 > 3);
    if (q >= ${RYU_INV_N}u) return 0;
    e10 = (i32)q;
    const i32 k = 125 + (i32)porf_ryu_pow5bits((i32)q) - 1;
    const i32 i = -e2 + (i32)q + k;
    vr = porf_ryu_mulshift(4 * m2, porf_ryu_pow5inv[q], i);
    vp = porf_ryu_mulshift(4 * m2 + 2, porf_ryu_pow5inv[q], i);
    vm = porf_ryu_mulshift(4 * m2 - 1 - mmShift, porf_ryu_pow5inv[q], i);
    if (q <= 21) {
      if (mv % 5 == 0) vrTrailingZeros = porf_ryu_pow5factor(mv) >= q;
        else if (acceptBounds) vmTrailingZeros = porf_ryu_pow5factor(mv - 1 - mmShift) >= q;
        else vp -= porf_ryu_pow5factor(mv + 2) >= q;
    }
  } else {
    const u32 q = (u32)((-e2 * 732923) >> 20) - (-e2 > 1);
    e10 = (i32)q + e2;
    const i32 i = -e2 - (i32)q;
    if (i >= ${RYU_SPLIT_N}) return 0;
    const i32 k = (i32)porf_ryu_pow5bits(i) - 125;
    const i32 j = (i32)q - k;
    vr = porf_ryu_mulshift(4 * m2, porf_ryu_pow5[i], j);
    vp = porf_ryu_mulshift(4 * m2 + 2, porf_ryu_pow5[i], j);
    vm = porf_ryu_mulshift(4 * m2 - 1 - mmShift, porf_ryu_pow5[i], j);
    if (q <= 1) {
      vrTrailingZeros = 1;
      if (acceptBounds) vmTrailingZeros = mmShift == 1;
        else --vp;
    } else if (q < 63) vrTrailingZeros = (mv & ((1ull << q) - 1)) == 0;
  }
  i32 removed = 0;
  u32 lastRemoved = 0;
  u64 output;
  if (vmTrailingZeros || vrTrailingZeros) {
    for (;;) {
      const u64 vpDiv10 = vp / 10, vmDiv10 = vm / 10;
      if (vpDiv10 <= vmDiv10) break;
      const u32 vmMod10 = (u32)(vm - 10 * vmDiv10);
      const u64 vrDiv10 = vr / 10;
      const u32 vrMod10 = (u32)(vr - 10 * vrDiv10);
      vmTrailingZeros &= vmMod10 == 0;
      vrTrailingZeros &= lastRemoved == 0;
      lastRemoved = vrMod10;
      vr = vrDiv10; vp = vpDiv10; vm = vmDiv10;
      removed++;
    }
    if (vmTrailingZeros) {
      for (;;) {
        const u64 vmDiv10 = vm / 10;
        const u32 vmMod10 = (u32)(vm - 10 * vmDiv10);
        if (vmMod10 != 0) break;
        const u64 vpDiv10 = vp / 10, vrDiv10 = vr / 10;
        const u32 vrMod10 = (u32)(vr - 10 * vrDiv10);
        vrTrailingZeros &= lastRemoved == 0;
        lastRemoved = vrMod10;
        vr = vrDiv10; vp = vpDiv10; vm = vmDiv10;
        removed++;
      }
    }
    // exactly ...50..0: round to even
    if (vrTrailingZeros && lastRemoved == 5 && vr % 2 == 0) lastRemoved = 4;
    output = vr + ((vr == vm && (!acceptBounds || !vmTrailingZeros)) || lastRemoved >= 5);
  } else {
    int roundUp = 0;
    const u64 vpDiv100 = vp / 100, vmDiv100 = vm / 100;
    if (vpDiv100 > vmDiv100) {
      const u64 vrDiv100 = vr / 100;
      roundUp = vr - 100 * vrDiv100 >= 50;
      vr = vrDiv100; vp = vpDiv100; vm = vmDiv100;
      removed += 2;
    }
    for (;;) {
      const u64 vpDiv10 = vp / 10, vmDiv10 = vm / 10;
      if (vpDiv10 <= vmDiv10) break;
      const u64 vrDiv10 = vr / 10;
      roundUp = vr - 10 * vrDiv10 >= 5;
      vr = vrDiv10; vp = vpDiv10; vm = vmDiv10;
      removed++;
    }
    output = vr + (vr == vm || roundUp);
  }
  *out = output;
  *exp10 = e10 + removed;
  return 1;
}
#endif

static i32 porf_num_shortest(f64 x, char* digits, i32* e) {
#ifdef __SIZEOF_INT128__
  u64 out;
  i32 exp10;
  if (porf_ryu(x, &out, &exp10)) {
    char tmp[24];
    i32 n = 0;
    do tmp[n++] = (char)('0' + out % 10u); while (out /= 10u);
    for (i32 i = 0; i < n; i++) digits[i] = tmp[n - 1 - i];
    *e = exp10 + n - 1;
    while (n > 1 && digits[n - 1] == '0') n--;
    return n;
  }
#endif
  char buf[32];
  i32 prec = isnormal(x) ? 15 : 1;
  for (; prec < 17; prec++) {
    snprintf(buf, sizeof buf, "%.*e", prec - 1, x);
    const f64 back = strtod(buf, NULL);
    if (back == x) break;
    // the neighbour toward x may read back as x
    u64 m = (u64)(buf[0] - '0');
    for (i32 i = 2; i <= prec; i++) m = m * 10u + (u64)(buf[i] - '0');
    m = back < x ? m + 1u : m - 1u;
    char num[24], alt[32];
    if (snprintf(num, sizeof num, "%llu", (unsigned long long)m) == prec) {
      snprintf(alt, sizeof alt, "%c%s%s%s", num[0], prec > 1 ? "." : "", num + 1, strchr(buf, 'e'));
      if (strtod(alt, NULL) == x) { memcpy(buf, alt, sizeof buf); break; }
    }
  }
  if (prec == 17) snprintf(buf, sizeof buf, "%.16e", x);
  *e = atoi(strchr(buf, 'e') + 1);
  digits[0] = buf[0];
  memcpy(digits + 1, buf + 2, (size_t)(prec - 1));
  while (prec > 1 && digits[prec - 1] == '0') prec--;
  return prec;
}

static char* porf_num_write_exp(char* p, const char* digits, i32 k, i32 e) {
  *p++ = digits[0];
  if (k > 1) {
    *p++ = '.';
    memcpy(p, digits + 1, (size_t)(k - 1));
    p += k - 1;
  }
  return p + sprintf(p, "e%+d", e);
}

#define PORF_TWO_DIGITS "${Array.from({ length: 100 }, (_, i) => String(i).padStart(2, '0')).join('')}"
static inline u32 porf_digits(u32 v) {
  return v < 10u ? 1 : v < 100u ? 2 : v < 1000u ? 3 : v < 10000u ? 4 : v < 100000u ? 5 : v < 1000000u ? 6 : v < 10000000u ? 7 : v < 100000000u ? 8 : v < 1000000000u ? 9 : 10;
}
static inline u8* porf_write_u32(u8* p, u32 v) {
  u8* const end = p + porf_digits(v);
  u8* q = end;
  while (v >= 100u) {
    const u32 rest = v / 100u;
    memcpy(q -= 2, &PORF_TWO_DIGITS[(v - rest * 100u) * 2u], 2);
    v = rest;
  }
  if (v >= 10u) memcpy(p, &PORF_TWO_DIGITS[v * 2u], 2);
    else *p = (u8)('0' + v);
  return end;
}
// a finite number in at most 25 chars
${st}u32 porf_num_write(char* buf, f64 d) {
  char* p = buf;
  if (d < 0) {
    *p++ = '-';
    d = -d;
  }

  if (d == trunc(d) && d < 9007199254740992.0) {
    char tmp[16];
    i32 n = 0;
    u64 v = (u64)d;
    do tmp[n++] = (char)('0' + v % 10u); while (v /= 10u);
    while (n) *p++ = tmp[--n];
    return (u32)(p - buf);
  }

  char digits[17];
  i32 e;
  const i32 k = porf_num_shortest(d, digits, &e), n = e + 1;
  if (k <= n && n <= 21) {
    memcpy(p, digits, (size_t)k);
    memset(p + k, '0', (size_t)(n - k));
    p += n;
  } else if (0 < n && n <= 21) {
    memcpy(p, digits, (size_t)n);
    p += n;
    *p++ = '.';
    memcpy(p, digits + n, (size_t)(k - n));
    p += k - n;
  } else if (-6 < n && n <= 0) {
    *p++ = '0';
    *p++ = '.';
    memset(p, '0', (size_t)-n);
    p += -n;
    memcpy(p, digits, (size_t)k);
    p += k;
  } else p = porf_num_write_exp(p, digits, k, n - 1);
  return (u32)(p - buf);
}

${st}jsval porf_num_to_str(f64 d) {
  if (d > -1e9 && d < 1e9 && (f64)(i32)d == d) {
    u8 small[12];
    const i32 v = (i32)d;
    if ((u32)v < 1024u) {
      // up to 4 digits after the length
      const u32 s = porf_num_strs + (u32)v * 8u;
      if (*(u32*)(MEM + s) == 0) {
        porf_write_u32(MEM + s + 4, (u32)v);
        *(u32*)(MEM + s) = porf_digits((u32)v);
      }
      return porf_box((f64)s, ${TYPES.bytestring});
    }
    small[0] = '-';
    return porf_bstr_of((const char*)small, (u32)(porf_write_u32(small + (v < 0), v < 0 ? (u32)-v : (u32)v) - small));
  }
  if (d != d) return porf_bstr_of("NaN", 3);
  if (d == INFINITY) return porf_bstr_of("Infinity", 8);
  if (d == -INFINITY) return porf_bstr_of("-Infinity", 9);

  char buf[32];
  return porf_bstr_of(buf, porf_num_write(buf, d));
}

${st}jsval porf_num_to_fixed(f64 d, i32 f) {
  if (!(fabs(d) < 1e21)) return porf_num_to_str(d);
  if (d == 0) d = 0;
  char buf[128];
  if (!porf_num_tie(d, f)) return porf_bstr_of(buf, (u32)snprintf(buf, sizeof buf, "%.*f", f, d));

  i32 n = snprintf(buf, sizeof buf, "%.*f", f + 1, d) - (f == 0 ? 2 : 1);
  const i32 start = d < 0;
  if (porf_digits_inc(buf + start, n - start)) {
    memmove(buf + start + 1, buf + start, (size_t)(n - start));
    buf[start] = '1';
    n++;
  }
  return porf_bstr_of(buf, (u32)n);
}

// f < 0: as many digits as needed
${st}jsval porf_num_to_exponential(f64 d, i32 f) {
  if (!isfinite(d)) return porf_num_to_str(d);
  char buf[128], digits[101];
  char* p = buf;
  if (d < 0) {
    *p++ = '-';
    d = -d;
  }

  i32 k, e = 0;
  if (d == 0) {
    k = f < 0 ? 1 : f + 1;
    memset(digits, '0', (size_t)k);
  } else if (f < 0) k = porf_num_shortest(d, digits, &e);
    else e = porf_num_digits(d, k = f + 1, digits);
  p = porf_num_write_exp(p, digits, k, e);
  return porf_bstr_of(buf, (u32)(p - buf));
}

${st}jsval porf_num_to_precision(f64 d, i32 prec) {
  if (!isfinite(d)) return porf_num_to_str(d);
  char buf[128], digits[100];
  char* p = buf;
  if (d < 0) {
    *p++ = '-';
    d = -d;
  }

  i32 e = 0;
  if (d == 0) memset(digits, '0', (size_t)prec);
    else e = porf_num_digits(d, prec, digits);
  if (e < -6 || e >= prec) p = porf_num_write_exp(p, digits, prec, e);
  else if (e >= 0) {
    memcpy(p, digits, (size_t)(e + 1));
    p += e + 1;
    if (e + 1 < prec) {
      *p++ = '.';
      memcpy(p, digits + e + 1, (size_t)(prec - e - 1));
      p += prec - e - 1;
    }
  } else {
    *p++ = '0';
    *p++ = '.';
    memset(p, '0', (size_t)(-e - 1));
    p += -e - 1;
    memcpy(p, digits, (size_t)prec);
    p += prec;
  }
  return porf_bstr_of(buf, (u32)(p - buf));
}

${st}jsval porf_num_to_radix(f64 d, i32 radix) {
  if (radix == 10 || !isfinite(d)) return porf_num_to_str(d);
  static const char chars[] = "0123456789abcdefghijklmnopqrstuvwxyz";
  char buf[2200];
  i32 lo = 1100, hi = 1100;
  const int negative = d < 0;
  if (negative) d = -d;

  f64 integer = floor(d), fraction = d - integer;
  f64 delta = fmax(0.5 * (nextafter(d, INFINITY) - d), nextafter(0.0, 1.0));
  if (fraction >= delta) {
    buf[hi++] = '.';
    do {
      fraction *= radix;
      delta *= radix;
      const i32 digit = (i32)fraction;
      buf[hi++] = chars[digit];
      fraction -= digit;
      if ((fraction > 0.5 || (fraction == 0.5 && (digit & 1))) && fraction + delta > 1) {
        while (1) {
          if (--hi == 1100) {
            integer += 1;
            break;
          }
          const char c = buf[hi];
          const i32 v = c > '9' ? c - 'a' + 10 : c - '0';
          if (v + 1 < radix) {
            buf[hi++] = chars[v + 1];
            break;
          }
        }
        break;
      }
    } while (fraction >= delta);
  }

  while (integer / radix >= 9007199254740992.0) {
    integer /= radix;
    buf[--lo] = '0';
  }
  do {
    const f64 r = fmod(integer, radix);
    buf[--lo] = chars[(i32)r];
    integer = (integer - r) / radix;
  } while (integer > 0);

  if (negative) buf[--lo] = '-';
  return porf_bstr_of(buf + lo, (u32)(hi - lo));
}

// non-ascii as 0x7f so strtod stops there
static char* porf_str_cstr(jsval s, char* small, u32 cap) {
  const u32 p = (u32)s.val, len = *(u32*)(MEM + p);
  char* buf = len < cap ? small : (char*)malloc(len + 1);
  for (u32 i = 0; i < len; i++) {
    const u32 c = s.type == ${TYPES.string} ? ((u16*)(MEM + p + 4))[i] : MEM[p + 4 + i];
    buf[i] = c < 0x80 ? (char)c : 0x7f;
  }
  buf[len] = 0;
  return buf;
}

static f64 porf_digits_radix(const char* q, i32 radix, const char** end) {
  f64 n = 0;
  for (;; q++) {
    const i32 v = *q >= '0' && *q <= '9' ? *q - '0' : (*q | 32) >= 'a' && (*q | 32) <= 'z' ? (*q | 32) - 'a' + 10 : 36;
    if (v >= radix) break;
    n = n * radix + v;
  }
  *end = q;
  return n;
}

${st}f64 porf_str_to_num(jsval s, i32 strict) {
  char small[256];
  char* buf = porf_str_cstr(s, small, sizeof small);
  const char* q = buf + (buf[0] == '+' || buf[0] == '-');
  const char* end = q;
  f64 n = NAN;

  // strtod also takes hex floats, inf and nan
  if (q[0] == '0' && ((q[1] | 32) == 'x' || (q[1] | 32) == 'o' || (q[1] | 32) == 'b')) {
    const i32 radix = (q[1] | 32) == 'x' ? 16 : (q[1] | 32) == 'o' ? 8 : 2;
    if (strict) {
      if (q == buf && q[2]) n = porf_digits_radix(q + 2, radix, &end);
    } else {
      n = buf[0] == '-' ? -0.0 : 0;
      end = q + 1;
    }
  } else if ((q[0] | 32) == 'i' || (q[0] | 32) == 'n') {
    if (strncmp(q, "Infinity", 8) == 0) {
      n = buf[0] == '-' ? -INFINITY : INFINITY;
      end = q + 8;
    }
  } else n = strtod(buf, (char**)&end);

  // the string may hold nul, only its real end counts
  if (end <= q || (strict && end != buf + *(u32*)(MEM + (u32)s.val))) n = NAN;
  if (buf != small) free(buf);
  return n;
}

static int porf_is_space(u32 c) {
  return (c >= 9 && c <= 13) || c == 32 || c == 0xa0 || (c >= 0x1680 && (c == 0x1680 || (c >= 0x2000 && c <= 0x200a) || c == 0x2028 || c == 0x2029 || c == 0x202f || c == 0x205f || c == 0x3000 || c == 0xfeff));
}
${st}f64 porf_parse_int(jsval s, i32 radix) {
  char small[256];
  char* buf = porf_str_cstr(s, small, sizeof small);
  const u32 len = *(u32*)(MEM + (u32)s.val);
  u32 from = 0;
  while (from < len && porf_is_space(s.type == ${TYPES.string} ? ((u16*)(MEM + (u32)s.val + 4))[from] : MEM[(u32)s.val + 4 + from])) from++;
  const char sign = buf[from];
  char* q = buf + from + (sign == '+' || sign == '-');
  f64 n = NAN;
  if (radix == 0 || radix == 16) {
    if (q[0] == '0' && (q[1] | 32) == 'x') {
      q += 2;
      radix = 16;
    }
  }
  if (radix == 0) radix = 10;

  if (radix >= 2 && radix <= 36) {
    const char* end;
    n = porf_digits_radix(q, radix, &end);
    if (end == q) n = NAN;
    else if (radix == 10) {
      const char c = *end;
      *(char*)end = 0;
      n = strtod(q, NULL);
      *(char*)end = c;
    }
    if (sign == '-') n = -n;
  }
  if (buf != small) free(buf);
  return n;
}

// ToString for + and template literals
${st}jsval porf_to_str(jsval v);
${sti}jsval porf_str_concat(jsval a, jsval b);
${st}jsval porf_to_str(jsval v) {
  if (porf_jv_is_num(v)) return porf_num_to_str(v.val);
  const i32 t = v.type;
  if (t == ${TYPES.bytestring} || t == ${TYPES.string}) return v;
  if (t == ${TYPES.array}) {
    // join(',')
    const u32 a = (u32)v.val;
    const i32 n = PORF_ARR_LEN(a);
    jsval acc = porf_box((f64)porf_bstr_new(0), ${TYPES.bytestring});
    for (i32 i = 0; i < n; i++) {
      if (i) {
        const u32 c = porf_bstr_new(1); MEM[c + 4] = 44;
        acc = porf_str_concat(acc, porf_box((f64)c, ${TYPES.bytestring}));
      }
      const jsval e = porf_arr_get(a, (u32)i);
      const i32 et = porf_jv_type(e);
      if (et != ${TYPES.undefined} && !(et == ${TYPES.object} && (u32)e.val == 0))
        acc = porf_str_concat(acc, porf_to_str(e));
    }
    return acc;
  }
  const char* lit =
    t == ${TYPES.undefined} ? "undefined" :
    t == ${TYPES.boolean} ? ((u32)v.val ? "true" : "false") :
    t == ${TYPES.object} && (u32)v.val == 0 ? "null" :
    t == ${TYPES.function} ? "function" : "[object Object]";
  const u32 len = (u32)strlen(lit);
  const u32 s = porf_bstr_new(len);
  memcpy(MEM + s + 4, lit, len);
  return porf_box((f64)s, ${TYPES.bytestring});
}

// template literals: primitives become strings, then one allocation for the whole result
${st}jsval porf_str_join(i32 n, jsval* parts) {
  u32 len = 0;
  int wide = 0;
  const u8 ints = ${TYPES.undefined};
  for (i32 i = 0; i < n; i++) {
    if (parts[i].type != ${TYPES.bytestring} && parts[i].type != ${TYPES.string}) {
      const f64 d = parts[i].val;
      if (porf_jv_is_num(parts[i]) && d >= 0 && d < 1e9 && (f64)(i32)d == d) {
        const u32 v = (u32)d;
        len += porf_digits(v);
        parts[i].type = ints;
        continue;
      }
      parts[i] = porf_to_str(parts[i]);
    }
    len += *(u32*)(MEM + (u32)parts[i].val);
    wide |= parts[i].type == ${TYPES.string};
  }
  if (!wide) {
    const u32 s = porf_bstr_new(len);
    u8* out = MEM + s + 4;
    for (i32 i = 0; i < n; i++) {
      if (parts[i].type == ints) { out = porf_write_u32(out, (u32)parts[i].val); continue; }
      const u32 p = (u32)parts[i].val, l = *(u32*)(MEM + p);
      porf_copy(out, MEM + p + 4, l);
      out += l;
    }
    return porf_box((f64)s, ${TYPES.bytestring});
  }
  for (i32 i = 0; i < n; i++) if (parts[i].type == ints) parts[i] = porf_num_to_str(parts[i].val);
  const u32 s = porf_alloc(4 + len * 2, ${TYPES.string});
  *(u32*)(MEM + s) = len;
  u16* out = (u16*)(MEM + s + 4);
  for (i32 i = 0; i < n; i++) {
    const u32 p = (u32)parts[i].val, l = *(u32*)(MEM + p);
    if (parts[i].type == ${TYPES.bytestring}) for (u32 k = 0; k < l; k++) out[k] = MEM[p + 4 + k];
      else memcpy(out, MEM + p + 4, (size_t)l * 2);
    out += l;
  }
  return porf_box((f64)s, ${TYPES.string});
}

// undefined when elements are not bytestrings, small integers or nullish
${st}jsval porf_arr_join(u32 a, jsval sep) {
  volatile u32 keep_a = a, keep_sep = (u32)sep.val;
  const u32 len = (u32)PORF_ARR_LEN(a), sep_len = *(u32*)(MEM + keep_sep);
  if (len > (u32)PORF_ARR_CAP(a)) return JV_UNDEFINED;
  u64 total = (u64)sep_len * (len - 1u);
  for (u32 i = 0; i < len; i++) {
    const jsval v = porf_arr_get(a, i);
    if (v.type == ${TYPES.bytestring}) total += *(u32*)(MEM + (u32)v.val);
      else if (porf_jv_is_num(v) && v.val >= 0 && v.val < 1e9 && (f64)(i32)v.val == v.val) total += porf_digits((u32)v.val);
      else if (!(v.type == ${TYPES.undefined} || (v.type == ${TYPES.object} && (u32)v.val == 0))) return JV_UNDEFINED;
  }
  if (total > 536870911u) return JV_UNDEFINED;
  const u32 s = porf_bstr_new((u32)total);
  u8* out = MEM + s + 4;
  for (u32 i = 0; i < len; i++) {
    if (i && sep_len) { porf_copy(out, MEM + keep_sep + 4, sep_len); out += sep_len; }
    const jsval v = porf_arr_get(keep_a, i);
    if (v.type == ${TYPES.bytestring}) {
      const u32 p = (u32)v.val, n = *(u32*)(MEM + p);
      porf_copy(out, MEM + p + 4, n);
      out += n;
    } else if (porf_jv_is_num(v)) out = porf_write_u32(out, (u32)v.val);
  }
  return porf_box((f64)s, ${TYPES.bytestring});
}

// basic ToNumber (string parsing arrives with builtins port)
${sti}f64 porf_to_num(jsval v) {
  if (porf_jv_is_num(v)) return v.val;
  const i32 t = v.type;
  if (t == ${TYPES.boolean}) return (f64)(u32)v.val;
  if (t == ${TYPES.object} && (u32)v.val == 0) return 0.0; // null
  return porf_bits_to_f64(0x7FF8000000000000ull); // NaN
}

static inline int porf_bigint_is_heap(jsval v) {
  return v.type == ${TYPES.bigint} && v.val >= 2251799813685248.0;
}

static inline u32 porf_bigint_ptr(jsval v) {
  return (u32)(v.val - 2251799813685248.0);
}

static inline int porf_bigint_is_negative(jsval v) {
  return porf_bigint_is_heap(v) ? *(u32*)(MEM + porf_bigint_ptr(v)) != 0 : v.val < 0;
}

static i32 porf_bigint_cmp_abs(jsval a, jsval b) {
  const int ah = porf_bigint_is_heap(a), bh = porf_bigint_is_heap(b);
  if (!ah && !bh) {
    const f64 av = a.val < 0 ? -a.val : a.val;
    const f64 bv = b.val < 0 ? -b.val : b.val;
    return av < bv ? -1 : av > bv ? 1 : 0;
  }
  if (ah != bh) {
    // heap vs inline: heap bigints can hold small values too (see porf_pack)
    const u32* limbs = (u32*)(MEM + porf_bigint_ptr(ah ? a : b));
    i32 c = 1;
    if (limbs[1] <= 2) {
      const u64 hv = limbs[1] == 2 ? (u64)limbs[3] << 32 | limbs[2] : limbs[2];
      const f64 iv = ah ? b.val : a.val;
      const u64 im = (u64)(iv < 0 ? -iv : iv);
      c = hv < im ? -1 : hv > im ? 1 : 0;
    }
    return ah ? c : -c;
  }

  const u32* al = (u32*)(MEM + porf_bigint_ptr(a));
  const u32* bl = (u32*)(MEM + porf_bigint_ptr(b));
  if (al[1] != bl[1]) return al[1] < bl[1] ? -1 : 1;
  for (u32 i = al[1] + 1; i > 1; i--) if (al[i] != bl[i]) return al[i] < bl[i] ? -1 : 1;
  return 0;
}

${st}u32 porf_bigint_alloc64(int negative, u64 magnitude) {
  const u32 ptr = porf_alloc(16, ${TYPES.bigint});
  u32* limbs = (u32*)(MEM + ptr);
  limbs[0] = negative;
  limbs[1] = magnitude >> 32 ? 2 : 1;
  limbs[2] = (u32)magnitude;
  limbs[3] = (u32)(magnitude >> 32);
  return ptr;
}

// bigints not fitting the 32-bit payload are packed as a heap pointer, flagged by bit 42
static PORF_RARE jsbits porf_pack_bigint(f64 d) {
  if (d >= 0.0 && d < 4294967296.0) return JV_PATTERN | ((u64)${TYPES.bigint} << 43) | (u64)(u32)d;
  const u32 ptr = d >= 2251799813685248.0 && d < 2251804108652544.0 ? (u32)(d - 2251799813685248.0) : porf_bigint_alloc64(d < 0, (u64)fabs(d));
  return JV_PATTERN | ((u64)${TYPES.bigint} << 43) | (1ull << 42) | (u64)ptr;
}

static PORF_NOINLINE i32 porf_bigint_cmp(jsval a, jsval b) {
  const int an = porf_bigint_is_negative(a), bn = porf_bigint_is_negative(b);
  if (an != bn) return an ? -1 : 1;
  const i32 c = porf_bigint_cmp_abs(a, b);
  return an ? -c : c;
}

${sti}int porf_is_strlike(jsval v) {
  if (porf_jv_is_num(v)) return 0;
  const i32 t = v.type;
  return t == ${TYPES.bytestring} || t == ${TYPES.string} ||
    t == ${TYPES.object} && (u32)v.val != 0 || t == ${TYPES.array} || t == ${TYPES.function};
}

// JS + : string-ish on either side concats; else numeric coercion
${sti}jsval porf_add(jsval a, jsval b) {
  if (porf_jv_is_num(a) && porf_jv_is_num(b))
    return porf_box_num(a.val + b.val);
  if (a.type == ${TYPES.symbol} || b.type == ${TYPES.symbol}) porf_throw_new(${TYPES.typeerror}, 0u);
  if (porf_is_strlike(a) || porf_is_strlike(b)) {
    jsval sa = porf_to_str(a);
    volatile u32 keep_sa = porf_gc_type_can_reference(sa.type) ? (u32)sa.val : 0u;
    jsval sb = porf_to_str(b);
    (void)keep_sa;
    return porf_str_concat(sa, sb);
  }
  if (a.type == ${TYPES.bigint} || b.type == ${TYPES.bigint}) porf_throw_new(${TYPES.typeerror}, 0u);
  return porf_box_num(porf_to_num(a) + porf_to_num(b));
}

// JS abstract relational comparison: -1/0/1, 2 = unordered (NaN involved).
// 3 = takes __Porffor_compare
static inline int porf_cmp_numish(jsval v) {
  const i32 t = porf_jv_type(v);
  return t == ${TYPES.number} || t == ${TYPES.boolean} || t == ${TYPES.undefined} || (t == ${TYPES.object} && (u32)v.val == 0);
}

${st}PORF_NOINLINE i32 porf_cmp_call(jsval a, jsval b) {
  const i32 ta = porf_jv_type(a), tb = porf_jv_type(b);
${bigints ? `  if (ta == ${TYPES.bigint} && tb == ${TYPES.bigint}) return porf_bigint_cmp(a, b);
` : ''}  if ((ta == ${TYPES.bytestring} || ta == ${TYPES.string}) && (tb == ${TYPES.bytestring} || tb == ${TYPES.string})) {
    const u32 pa = (u32)a.val, pb = (u32)b.val;
    const u32 la = *(u32*)(MEM + pa), lb = *(u32*)(MEM + pb);
    const u32 n = la < lb ? la : lb;
    if (ta == ${TYPES.bytestring} && tb == ${TYPES.bytestring}) {
      const u8 ca = n ? MEM[pa + 4] : 0, cb = n ? MEM[pb + 4] : 0;
      if (ca != cb) return ca < cb ? -1 : 1;
      const int c = n > 1 ? memcmp(MEM + pa + 4, MEM + pb + 4, n) : 0;
      if (c != 0) return c < 0 ? -1 : 1;
    } else {
      for (u32 i = 0; i < n; i++) {
        const u32 ca = ta == ${TYPES.string} ? (u32)MEM[pa + 4 + i * 2] | (u32)MEM[pa + 5 + i * 2] << 8 : MEM[pa + 4 + i];
        const u32 cb = tb == ${TYPES.string} ? (u32)MEM[pb + 4 + i * 2] | (u32)MEM[pb + 5 + i * 2] << 8 : MEM[pb + 4 + i];
        if (ca != cb) return ca < cb ? -1 : 1;
      }
    }
    return la == lb ? 0 : la < lb ? -1 : 1;
  }
  if (!porf_cmp_numish(a) || !porf_cmp_numish(b)) return 3;
  const f64 x = porf_to_num(a), y = porf_to_num(b);
  if (x != x || y != y) return 2;
  return x < y ? -1 : x > y ? 1 : 0;
}
${sti}PORF_ALWAYS_INLINE i32 porf_cmp(jsval a, jsval b) {
  if (__builtin_expect(porf_jv_is_num(a) & porf_jv_is_num(b), 1)) return a.val < b.val ? -1 : a.val > b.val ? 1 : a.val == b.val ? 0 : 2;
  return porf_cmp_call(a, b);
}

${compare ? `PORF_CC i32 ${compare}(jsval, jsval);
${st}PORF_NOINLINE i32 porf_cmp_js_slow(jsval a, jsval b) {
  const i32 c = porf_cmp(a, b);
  return c == 3 ? ${compare}(a, b) : c;
}
// relational ops: numbers inline, the rest out of line
${sti}i32 porf_lt_js(jsval a, jsval b) { return porf_jv_is_num(a) && porf_jv_is_num(b) ? a.val < b.val : porf_cmp_js_slow(a, b) == -1; }
${sti}i32 porf_gt_js(jsval a, jsval b) { return porf_jv_is_num(a) && porf_jv_is_num(b) ? a.val > b.val : porf_cmp_js_slow(a, b) == 1; }
${sti}i32 porf_le_js(jsval a, jsval b) { return porf_jv_is_num(a) && porf_jv_is_num(b) ? a.val <= b.val : porf_cmp_js_slow(a, b) <= 0; }
${sti}i32 porf_ge_js(jsval a, jsval b) { return porf_jv_is_num(a) && porf_jv_is_num(b) ? a.val >= b.val : (u32)porf_cmp_js_slow(a, b) <= 1u; }
` : ''}
// 0/1, or 2 when it takes __Porffor_looseEq
static inline int porf_is_prim_type(i32 t) {
  return t == ${TYPES.undefined} || t == ${TYPES.number} || t == ${TYPES.boolean} || t == ${TYPES.string} ||
    t == ${TYPES.bytestring} || t == ${TYPES.bigint} || t == ${TYPES.symbol};
}

${sti}i32 porf_loose_eq(jsval a, jsval b) {
  const i32 ta = porf_jv_type(a), tb = porf_jv_type(b);
  if (ta == ${TYPES.number} && tb == ${TYPES.number}) return a.val == b.val;
  const int an = ta == ${TYPES.undefined} || (ta == ${TYPES.object} && (u32)a.val == 0);
  const int bn = tb == ${TYPES.undefined} || (tb == ${TYPES.object} && (u32)b.val == 0);
  if (an || bn) return an && bn;
  const int sa = ta == ${TYPES.bytestring} || ta == ${TYPES.string}, sb = tb == ${TYPES.bytestring} || tb == ${TYPES.string};
  if (sa && sb) return porf_str_eq(a, b);
  if (ta == ${TYPES.boolean}) return porf_loose_eq(porf_box_num((f64)(u32)a.val), b);
  if (tb == ${TYPES.boolean}) return porf_loose_eq(a, porf_box_num((f64)(u32)b.val));
${bigints ? `  if (ta == ${TYPES.bigint} && tb == ${TYPES.bigint}) return porf_bigint_cmp(a, b) == 0;
` : ''}  const int pa = porf_is_prim_type(ta), pb = porf_is_prim_type(tb);
  if (!pa && !pb) return porf_jv_eq(a, b);
  if (pa && pb) {
    // string/number and BigInt/string|number coerce, symbols only equal themselves
    if (ta == ${TYPES.symbol} || tb == ${TYPES.symbol}) return porf_jv_eq(a, b);
    if (ta == tb) return porf_jv_eq(a, b);
  }
  return 2;
}

// == inside builtins: pointer/zero checks (x == 0) must not coerce, strings only equal 0 when empty
${sti}i32 porf_loose_eq_raw(jsval a, jsval b) {
  const i32 r = porf_loose_eq(a, b);
  if (r != 2) return r;
  if (porf_jv_type(a) == ${TYPES.boolean}) a = porf_box_num((f64)(u32)a.val);
  if (porf_jv_type(b) == ${TYPES.boolean}) b = porf_box_num((f64)(u32)b.val);
  const i32 ta = porf_jv_type(a), tb = porf_jv_type(b);
  if ((ta == ${TYPES.bytestring} || ta == ${TYPES.string}) && tb == ${TYPES.number})
    return b.val == 0.0 && ((u32)a.val == 0u || *(u32*)(MEM + (u32)a.val) == 0u);
  if (ta == ${TYPES.number} && (tb == ${TYPES.bytestring} || tb == ${TYPES.string}))
    return a.val == 0.0 && ((u32)b.val == 0u || *(u32*)(MEM + (u32)b.val) == 0u);
  return 0;
}

// number entries of an array, for qsort
${sti}int porf_num_cmp(const void* a, const void* b) {
  const f64 x = porf_unpack(*(const jsbits*)a).val, y = porf_unpack(*(const jsbits*)b).val;
  return (x > y) - (x < y);
}

${sti}i32 porf_is_const(jsval a, i32 type, u32 val) { return porf_jv_type(a) == type && (type == ${TYPES.undefined} || (u32)a.val == val); }
${st}PORF_NOINLINE i32 porf_strict_eq_call(jsval a, jsval b) {
  if (porf_jv_is_num(a)) return porf_jv_is_num(b) && a.val == b.val;
  const i32 ta = porf_jv_type(a), tb = porf_jv_type(b);
  if ((ta | 128) == ${TYPES.bytestring} && (tb | 128) == ${TYPES.bytestring}) return porf_str_eq(a, b);
  if (ta != tb) return 0;
${bigints ? `  if (ta == ${TYPES.bigint}) return porf_bigint_cmp(a, b) == 0;
` : ''}  return (u32)a.val == (u32)b.val;
}
${sti}PORF_ALWAYS_INLINE i32 porf_strict_eq(jsval a, jsval b) {
  return a.type == b.type && (a.val == b.val || porf_jv_is_num(a)) ? a.val == b.val : porf_strict_eq_call(a, b);
}

// own data hit: words direct mapped by shape & 7, each (shape << 16) | slot index
typedef jsval (PORF_CC *porf_ic_get_fn)(jsval, i32, i32);
${sti}jsval porf_ic_get_inline(jsval o, i32 key, i32 slot, porf_ic_get_fn miss) {
  const u32 ptr = o.type == ${TYPES.object} ? (u32)o.val : 0u;
  const u32 shape = ptr != 0u ? *(u16*)(MEM + ptr + 6u) : 0u;
  const u32 own = *(u32*)(MEM + (u32)slot + (shape & 7u) * 4u);
  const u32 i = own & 65535u;
  return shape != 0u && own >> 16u == shape ? porf_box(*(f64*)(MEM + *(u32*)(MEM + ptr + 12u) + (i * 8u + (i >> 3u) * 8u) + 8u), *(u8*)(MEM + *(u32*)(MEM + ptr + 12u) + (i + (i >> 3u) * 64u))) : miss(o, key, slot);
}
${getIc ? `PORF_CC jsval ${getIc}(jsval, i32, i32);
${st}PORF_NOINLINE PORF_CC jsval porf_ic_get(jsval o, i32 key, i32 slot) { return porf_ic_get_inline(o, key, slot, ${getIc}); }
` : ''}

static char** porf_argv;
static void porf_init(int argc, char** argv) {
  (void)argc;
  porf_argv = argv;
  porf_arena_init();
}

`;
};

const CORO_RUNTIME = () => `static jsval porf_promise_settled(jsval, i32);
// record: header, frame, args. a generator is its record
typedef struct porf_coro_call {
  jsval callee;
  jsval thisv;
  jsval newtv;
  jsval result;
  jsval channel;          // value (or thrown exception) crossing the boundary
  jsval iter_open;        // porf_iter_open inside it
  jsval caller_iter_open;
  struct porf_coro_call* parent;
  u32 heap;               // block offset in the GC heap, 0 while on the C stack
  u32 idx;
  u32 env;
  u32 frame_size;
  i32 argc;
  i32 state;              // 0 idle, 1 running, 2 suspended, 3 done
  i32 resume;             // suspend point to re-enter at, 0 = start
  i32 throw_pending;      // resume delivers channel as a throw at the suspend point
  i32 raw;                // channel is an iterator result to pass through as-is
  i32 awaiting;           // suspended at an await (channel is its promise), not a yield
  i32 caller_iter_base;
  u32 requests;           // async generators: 0 idle, 1 running, or an array of requests to run next
} porf_coro_call;
#define PORF_CORO_HDR ((u32)((sizeof(porf_coro_call) + 7u) & ~7u))
#define PORF_CORO_BYTES(frame, argc) (PORF_CORO_HDR + (frame) + (u32)(argc) * 8u)

static porf_coro_call* porf_coro_cur = 0;
#define PORF_CORO_RETURN porf_box(0.0, ${TYPES.__porffor_generator})
static i32 porf_coro_mode = 0;
static jsval porf_coro_dispatch(porf_coro_call* call);
static u32 porf_coro_frame_bytes(u32 idx);
#ifndef PORF_GC_KIND_CORO
#define PORF_GC_KIND_CORO 247u
#endif

static inline void* porf_coro_frame(porf_coro_call* c) { return (u8*)c + PORF_CORO_HDR; }
static inline jsbits* porf_coro_argv(porf_coro_call* c) { return (jsbits*)((u8*)c + PORF_CORO_HDR + c->frame_size); }
static inline void porf_coro_touch(porf_coro_call* c) { if (c->heap) porf_gc_barrier(c->heap, 0); }

static u32 porf_promise_new_coro_reaction(porf_coro_call* call, jsval out_promise, i32 is_throw) {
  const u32 reaction = porf_alloc(PORF_REACTION_SIZE, 0);
  *(u64*)(MEM + reaction + PORF_REACTION_HANDLER) = (u64)call->heap;
  *(jsbits*)(MEM + reaction + PORF_REACTION_OUT_PROMISE) = porf_pack(out_promise);
  *(jsbits*)(MEM + reaction + PORF_REACTION_VALUE) = JV_UNDEFINED_BITS;
  *(u32*)(MEM + reaction + PORF_REACTION_NEXT) = 0;
  *(u32*)(MEM + reaction + PORF_REACTION_PAYLOAD) = (u32)is_throw;
  *(u8*)(MEM + reaction + PORF_REACTION_KIND) = 11;
  *(u8*)(MEM + reaction + PORF_REACTION_FLAGS) = 0;
  *(jsbits*)(MEM + reaction + PORF_REACTION_CONTEXT) = porf_async_context;
  porf_gc_barrier(reaction, PORF_GC_KIND_PROMISE_REACTION);
  return reaction;
}

static void porf_promise_append_raw_reaction(u32 promise, u32 reaction, i32 reject) {
  const u32 head_off = reject ? PORF_PROMISE_REJECT_HEAD : PORF_PROMISE_FULFILL_HEAD;
  const u32 tail_off = reject ? PORF_PROMISE_REJECT_TAIL : PORF_PROMISE_FULFILL_TAIL;
  const u32 tail = *(u32*)(MEM + promise + tail_off);
  if (tail == 0) {
    *(u32*)(MEM + promise + head_off) = reaction;
  } else {
    *(u32*)(MEM + tail + PORF_REACTION_NEXT) = reaction;
    porf_gc_barrier(tail, PORF_GC_KIND_PROMISE_REACTION);
  }
  *(u32*)(MEM + promise + tail_off) = reaction;
  porf_gc_barrier(promise, ${TYPES.promise});
}

static void porf_promise_attach_coro(jsval awaited, porf_coro_call* call, jsval out_promise) {
  if (awaited.type != ${TYPES.promise}) porf_unreachable("coroutine awaited non-promise");
  const u32 p = (u32)awaited.val;
  *(u8*)(MEM + p + PORF_PROMISE_HANDLED) = 1;
  const u8 state = *(u8*)(MEM + p + PORF_PROMISE_STATE);
  if (state != 0) {
    // already settled: resume in a job, like then on a settled promise
    const u32 reaction = porf_promise_new_coro_reaction(call, out_promise, state == 2);
    *(jsbits*)(MEM + reaction + PORF_REACTION_VALUE) = *(jsbits*)(MEM + p + PORF_PROMISE_RESULT);
    porf_gc_barrier(reaction, PORF_GC_KIND_PROMISE_REACTION);
    porf_promise_enqueue_job(reaction);
    return;
  }
  porf_promise_append_raw_reaction(p, porf_promise_new_coro_reaction(call, out_promise, 0), 0);
  porf_promise_append_raw_reaction(p, porf_promise_new_coro_reaction(call, out_promise, 1), 1);
}

static void porf_coro_init(porf_coro_call* c, u32 heap, u32 frame, u32 idx, jsval callee, u32 env, jsval thisv, jsval newtv, i32 argc, jsbits* argv) {
  c->callee = callee;
  c->thisv = thisv;
  c->newtv = newtv;
  c->result = JV_UNDEFINED;
  c->channel = JV_UNDEFINED;
  c->parent = 0;
  c->heap = heap;
  c->idx = idx;
  c->env = env;
  c->frame_size = frame;
  c->argc = argc;
  c->state = 0;
  c->resume = 0;
  c->throw_pending = 0;
  c->raw = 0;
  c->awaiting = 0;
  c->requests = 0;
  c->iter_open = JV_UNDEFINED;
  c->caller_iter_open = JV_UNDEFINED;
  jsbits* a = porf_coro_argv(c);
  for (i32 i = 0; i < argc; i++) a[i] = argv[i];
}

static porf_coro_call* porf_coro_alloc(u32 kind, u32 frame, i32 argc) {
  const u32 p = porf_alloc(PORF_CORO_BYTES(frame, argc), kind);
#if PORF_GC_ENABLED
  porf_gc_set_kind((i32)p, kind);
#endif
  porf_coro_call* c = (porf_coro_call*)(MEM + p);
  c->heap = p;
  return c;
}

static void porf_coro_finish(porf_coro_call* c) {
  c->state = 3;
  c->resume = 0;
}

// yield* gets throw/return as values, porf_yield_mode says which
static inline jsval porf_coro_received(porf_coro_call* c, i32 delegate) {
  c->resume = 0;
  if (c->throw_pending) {
    c->throw_pending = 0;
    if (!delegate) porf_throw(c->channel);
    porf_coro_mode = porf_jv_eq(c->channel, PORF_CORO_RETURN) ? 2 : 1;
    return porf_coro_mode == 2 ? c->result : c->channel;
  }
  porf_coro_mode = 0;
  return c->channel;
}

// @file gc
#if PORF_GC_ENABLED
static void porf_coro_gc_scan(porf_coro_call* call) {
  porf_gc_mark_js(call->callee.val, call->callee.type);
  porf_gc_mark_js(call->thisv.val, call->thisv.type);
  porf_gc_mark_js(call->newtv.val, call->newtv.type);
  porf_gc_mark_js(call->result.val, call->result.type);
  porf_gc_mark_js(call->channel.val, call->channel.type);
  porf_gc_mark_js(call->iter_open.val, call->iter_open.type);
  if (call->state == 1) porf_gc_mark_js(call->caller_iter_open.val, call->caller_iter_open.type);
  if (call->requests > 1) porf_gc_mark_js((f64)call->requests, ${TYPES.array});
  const jsbits* argv = porf_coro_argv(call);
  for (i32 i = 0; i < call->argc; i++) porf_gc_mark_jsbits(argv[i]);
  if (call->state == 2) {
    const u8* frame = (const u8*)porf_coro_frame(call);
    porf_gc_cons_scan_range((const u64*)frame, (const u64*)(frame + call->frame_size));
  }
}
#endif
// @file

static void porf_coro_restore_caller(porf_coro_call* c) {
  porf_coro_cur = c->parent;
  c->iter_open = porf_iter_open;
  porf_iter_open = c->caller_iter_open;
  porf_iter_base = c->caller_iter_base;
  porf_coro_touch(c);
}

static i32 porf_coro_run(porf_coro_call* c) {
  c->state = 1;
  c->parent = porf_coro_cur;
  porf_coro_cur = c;
  c->caller_iter_open = porf_iter_open;
  c->caller_iter_base = porf_iter_base;
  porf_coro_touch(c);
  porf_iter_open = c->iter_open;
  porf_iter_base = porf_try_depth;
  const jsval r = porf_coro_dispatch(c);
  if (c->resume == 0) c->result = r;
  porf_coro_restore_caller(c);
  c->state = c->resume != 0 ? 2 : 3;
  return c->state == 3;
}

static i32 porf_coro_call_step(porf_coro_call* call, jsval value, i32 is_throw) {
  if (call->state == 0) return porf_coro_run(call);
  if (call->state != 2) porf_unreachable("resume of non-suspended coroutine");
  call->channel = value;
  call->raw = 0;
  call->awaiting = 0;
  call->throw_pending = is_throw;
  porf_coro_touch(call);
  return porf_coro_run(call);
}

static void porf_coro_abort(porf_coro_call* call) {
  porf_coro_restore_caller(call);
  porf_coro_finish(call);
}

static porf_coro_call* porf_coro_promote(porf_coro_call* c) {
  if (c->heap) return c;
  porf_coro_call* h = porf_coro_alloc(PORF_GC_KIND_CORO, c->frame_size, 0);
  const u32 heap = h->heap;
  memcpy(h, c, PORF_CORO_HDR + c->frame_size);
  h->heap = heap;
  h->argc = 0;
  h->parent = 0;
  return h;
}

static i32 porf_yield_mode(void) {
  return porf_coro_mode;
}

`;
