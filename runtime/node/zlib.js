import './c-helpers.js';
import { Buffer } from './buffer.js';
import { Transform, finished } from './stream.js';
import { nextTick } from './internal/loop.js';
import { queueWork } from './internal/uv.js';
import { errBufferTooLarge, errInvalidArgType, errOutOfRange, errTrailingJunkAfterStreamEnd, errZlibInitializationFailed } from './internal/errors.js';
import { validateBoolean, validateFunction, validateNumber } from './internal/validators.js';

Porffor.link`zlib`;
Porffor.link`static libbrotlienc`;
Porffor.link`static libbrotlidec`;
Porffor.link`static libzstd`;

Porffor.c`
#include <zlib.h>
#include <brotli/encode.h>
#include <brotli/decode.h>
#include <zstd.h>
#include <zstd_errors.h>

enum { PORF_Z_DEFLATE = 1, PORF_Z_INFLATE, PORF_Z_GZIP, PORF_Z_GUNZIP, PORF_Z_DEFLATERAW, PORF_Z_INFLATERAW, PORF_Z_UNZIP };

typedef struct porf_z porf_z;
// a library's one direction, only linked by programs using its class
typedef struct {
  void (*start)(porf_z*);
  void (*reset)(porf_z*);
  void (*run)(porf_z*);
  // the last run's errno with msg and code set, 0 without an error
  i32 (*error)(porf_z*);
  i32 (*param)(porf_z*, f64 key, f64 value);
  void (*end)(porf_z*);
} porf_z_engine;

struct porf_z {
  const porf_z_engine *engine;
  i32 mode, flush, err;
  // one: anything after the first gzip member or zstd frame is garbage
  i32 one, ended;
  i32 level, bits, mem_level, strategy;
  f64 pledged;
  const u8 *in;
  u8 *out;
  size_t in_len, out_len;
  u8 *dict;
  size_t dict_len;
  z_stream z;
  void *state;
  BrotliEncoderPreparedDictionary *bdict;
  size_t result;
  const char *msg, *code;
};

static i32 porf_z_fail(porf_z *s, const char *msg, const char *code, i32 err) {
  s->msg = msg;
  s->code = code;
  return err;
}

static i32 porf_z_eof(porf_z *s) {
  return porf_z_fail(s, "unexpected end of file", "Z_BUF_ERROR", Z_BUF_ERROR);
}

static i32 porf_z_deflating(porf_z *s) {
  return s->mode == PORF_Z_DEFLATE || s->mode == PORF_Z_GZIP || s->mode == PORF_Z_DEFLATERAW;
}

// deflate and raw inflate take the dictionary up front, zlib inflate once it asks
static i32 porf_z_dict(porf_z *s) {
  if (!s->dict_len) return Z_OK;
  if (s->mode == PORF_Z_DEFLATE || s->mode == PORF_Z_DEFLATERAW) return deflateSetDictionary(&s->z, s->dict, (uInt)s->dict_len);
  if (s->mode == PORF_Z_INFLATERAW) return inflateSetDictionary(&s->z, s->dict, (uInt)s->dict_len);
  return Z_OK;
}

static void porf_z_zlib_start(porf_z *s) {
  s->err = porf_z_deflating(s) ? deflateInit2(&s->z, s->level, Z_DEFLATED, s->bits, s->mem_level, s->strategy) : inflateInit2(&s->z, s->bits);
  if (s->err == Z_OK) s->err = porf_z_dict(s);
}

static void porf_z_zlib_reset(porf_z *s) {
  if (porf_z_deflating(s)) deflateReset(&s->z);
    else inflateReset(&s->z);
  porf_z_dict(s);
}

static void porf_z_zlib_run(porf_z *s) {
  z_stream *z = &s->z;
  z->next_in = (Bytef*)s->in;
  z->avail_in = (uInt)s->in_len;
  z->next_out = s->out;
  z->avail_out = (uInt)s->out_len;
  if (porf_z_deflating(s)) {
    s->err = deflate(z, s->flush);
  } else {
    if (s->mode == PORF_Z_UNZIP && s->in_len) s->mode = s->in[0] == 0x1f ? PORF_Z_GUNZIP : PORF_Z_INFLATE;
    s->err = inflate(z, s->flush);
    if (s->err == Z_NEED_DICT && s->dict_len && s->mode != PORF_Z_INFLATERAW) {
      s->err = inflateSetDictionary(z, s->dict, (uInt)s->dict_len);
      if (s->err == Z_OK) s->err = inflate(z, s->flush);
        else if (s->err == Z_DATA_ERROR) s->err = Z_NEED_DICT;
    }
    // more gzip members, unless what follows is zero padding
    while (!s->one && s->err == Z_STREAM_END && z->avail_in > 0 && s->mode == PORF_Z_GUNZIP && z->next_in[0] != 0x00) {
      inflateReset(z);
      s->err = inflate(z, s->flush);
    }
  }
  s->in_len = z->avail_in;
  s->out_len = z->avail_out;
}

static const char *porf_z_code(i32 err) {
  switch (err) {
    case Z_ERRNO: return "Z_ERRNO";
    case Z_STREAM_ERROR: return "Z_STREAM_ERROR";
    case Z_DATA_ERROR: return "Z_DATA_ERROR";
    case Z_MEM_ERROR: return "Z_MEM_ERROR";
    case Z_BUF_ERROR: return "Z_BUF_ERROR";
    case Z_VERSION_ERROR: return "Z_VERSION_ERROR";
  }
  return "Z_UNKNOWN_ERROR";
}

static i32 porf_z_zlib_error(porf_z *s) {
  switch (s->err) {
    case Z_OK: case Z_BUF_ERROR:
      return s->out_len != 0 && s->flush == Z_FINISH ? porf_z_eof(s) : 0;
    case Z_STREAM_END:
      return 0;
    case Z_NEED_DICT:
      return porf_z_fail(s, s->dict_len ? "Bad dictionary" : "Missing dictionary", "Z_NEED_DICT", Z_NEED_DICT);
  }
  return porf_z_fail(s, s->z.msg ? s->z.msg : "Zlib error", porf_z_code(s->err), s->err);
}

// ignored
static i32 porf_z_zlib_param(porf_z *s, f64 key, f64 value) {
  return 1;
}

static void porf_z_zlib_end(porf_z *s) {
  if (porf_z_deflating(s)) deflateEnd(&s->z);
    else inflateEnd(&s->z);
}

static const porf_z_engine porf_z_zlib = { porf_z_zlib_start, porf_z_zlib_reset, porf_z_zlib_run, porf_z_zlib_error, porf_z_zlib_param, porf_z_zlib_end };

static void porf_z_brotli_enc_start(porf_z *s) {
  if (s->state) BrotliEncoderDestroyInstance(s->state);
  s->state = BrotliEncoderCreateInstance(NULL, NULL, NULL);
  if (s->dict_len && !s->bdict) s->bdict = BrotliEncoderPrepareDictionary(BROTLI_SHARED_DICTIONARY_RAW, s->dict_len, s->dict, BROTLI_MAX_QUALITY, NULL, NULL, NULL);
  if (s->bdict) BrotliEncoderAttachPreparedDictionary(s->state, s->bdict);
}

static void porf_z_brotli_enc_run(porf_z *s) {
  const u8 *in = s->in;
  u8 *out = s->out;
  s->result = BrotliEncoderCompressStream(s->state, (BrotliEncoderOperation)s->flush, &s->in_len, &in, &s->out_len, &out, NULL);
}

static i32 porf_z_brotli_enc_error(porf_z *s) {
  return s->result ? 0 : porf_z_fail(s, "Compression failed", "ERR_BROTLI_COMPRESSION_FAILED", -1);
}

static i32 porf_z_brotli_enc_param(porf_z *s, f64 key, f64 value) {
  return BrotliEncoderSetParameter(s->state, (BrotliEncoderParameter)key, (u32)value);
}

static void porf_z_brotli_enc_end(porf_z *s) {
  BrotliEncoderDestroyInstance(s->state);
  if (s->bdict) BrotliEncoderDestroyPreparedDictionary(s->bdict);
}

static const porf_z_engine porf_z_brotli_enc = { porf_z_brotli_enc_start, porf_z_brotli_enc_start, porf_z_brotli_enc_run, porf_z_brotli_enc_error, porf_z_brotli_enc_param, porf_z_brotli_enc_end };

static void porf_z_brotli_dec_start(porf_z *s) {
  if (s->state) BrotliDecoderDestroyInstance(s->state);
  s->state = BrotliDecoderCreateInstance(NULL, NULL, NULL);
  if (s->dict_len) BrotliDecoderAttachDictionary(s->state, BROTLI_SHARED_DICTIONARY_RAW, s->dict_len, s->dict);
}

static void porf_z_brotli_dec_run(porf_z *s) {
  const u8 *in = s->in;
  u8 *out = s->out;
  s->result = BrotliDecoderDecompressStream(s->state, &s->in_len, &in, &s->out_len, &out, NULL);
}

static i32 porf_z_brotli_dec_error(porf_z *s) {
  if (s->result == BROTLI_DECODER_RESULT_ERROR) return porf_z_fail(s, "Decompression failed", "ERR_BROTLI_DECOMPRESSION_FAILED", BrotliDecoderGetErrorCode(s->state));
  return s->flush == BROTLI_OPERATION_FINISH && s->result == BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT ? porf_z_eof(s) : 0;
}

static i32 porf_z_brotli_dec_param(porf_z *s, f64 key, f64 value) {
  return BrotliDecoderSetParameter(s->state, (BrotliDecoderParameter)key, (u32)value);
}

static void porf_z_brotli_dec_end(porf_z *s) {
  BrotliDecoderDestroyInstance(s->state);
}

static const porf_z_engine porf_z_brotli_dec = { porf_z_brotli_dec_start, porf_z_brotli_dec_start, porf_z_brotli_dec_run, porf_z_brotli_dec_error, porf_z_brotli_dec_param, porf_z_brotli_dec_end };

static void porf_z_zstd_enc_start(porf_z *s) {
  s->state = ZSTD_createCCtx();
  ZSTD_CCtx_loadDictionary(s->state, s->dict, s->dict_len);
  if (s->pledged >= 0) ZSTD_CCtx_setPledgedSrcSize(s->state, (unsigned long long)s->pledged);
}

static void porf_z_zstd_enc_reset(porf_z *s) {
  ZSTD_CCtx_reset(s->state, ZSTD_reset_session_only);
}

static void porf_z_zstd_enc_run(porf_z *s) {
  ZSTD_inBuffer in = { s->in, s->in_len, 0 };
  ZSTD_outBuffer out = { s->out, s->out_len, 0 };
  s->result = ZSTD_compressStream2(s->state, &out, &in, (ZSTD_EndDirective)s->flush);
  s->in_len = in.size - in.pos;
  s->out_len = out.size - out.pos;
}

static i32 porf_z_zstd_enc_error(porf_z *s) {
  return ZSTD_isError(s->result) ? porf_z_fail(s, ZSTD_getErrorName(s->result), "ERR_ZSTD_COMPRESSION_FAILED", ZSTD_getErrorCode(s->result)) : 0;
}

static i32 porf_z_zstd_enc_param(porf_z *s, f64 key, f64 value) {
  return !ZSTD_isError(ZSTD_CCtx_setParameter(s->state, (ZSTD_cParameter)key, (i32)value));
}

static void porf_z_zstd_enc_end(porf_z *s) {
  ZSTD_freeCCtx(s->state);
}

static const porf_z_engine porf_z_zstd_enc = { porf_z_zstd_enc_start, porf_z_zstd_enc_reset, porf_z_zstd_enc_run, porf_z_zstd_enc_error, porf_z_zstd_enc_param, porf_z_zstd_enc_end };

static void porf_z_zstd_dec_start(porf_z *s) {
  s->state = ZSTD_createDCtx();
  ZSTD_DCtx_loadDictionary(s->state, s->dict, s->dict_len);
  // no input isn't a finished frame
  s->result = 1;
}

static void porf_z_zstd_dec_reset(porf_z *s) {
  ZSTD_DCtx_reset(s->state, ZSTD_reset_session_only);
  s->ended = 0;
  s->result = 1;
}

static void porf_z_zstd_dec_run(porf_z *s) {
  // between frames with no input left
  if ((s->result == 0 && s->in_len == 0) || (s->one && s->ended)) return;
  ZSTD_inBuffer in = { s->in, s->in_len, 0 };
  ZSTD_outBuffer out = { s->out, s->out_len, 0 };
  // a finished frame stops decoding, carry on into the next
  do s->result = ZSTD_decompressStream(s->state, &out, &in);
  while (!s->one && s->result == 0 && in.pos < in.size && out.pos < out.size);
  s->ended = s->result == 0;
  s->in_len = in.size - in.pos;
  s->out_len = out.size - out.pos;
}

static i32 porf_z_zstd_dec_error(porf_z *s) {
  if (ZSTD_isError(s->result)) return porf_z_fail(s, ZSTD_getErrorName(s->result), "ERR_ZSTD_DECOMPRESSION_FAILED", ZSTD_getErrorCode(s->result));
  return s->flush == ZSTD_e_end && s->result != 0 && s->in_len == 0 && s->out_len != 0 ? porf_z_eof(s) : 0;
}

static i32 porf_z_zstd_dec_param(porf_z *s, f64 key, f64 value) {
  return !ZSTD_isError(ZSTD_DCtx_setParameter(s->state, (ZSTD_dParameter)key, (i32)value));
}

static void porf_z_zstd_dec_end(porf_z *s) {
  ZSTD_freeDCtx(s->state);
}

static const porf_z_engine porf_z_zstd_dec = { porf_z_zstd_dec_start, porf_z_zstd_dec_reset, porf_z_zstd_dec_run, porf_z_zstd_dec_error, porf_z_zstd_dec_param, porf_z_zstd_dec_end };

static void porf_z_run(void *arg) {
  porf_z *s = arg;
  s->engine->run(s);
}

static void porf_z_close(porf_z *s) {
  s->engine->end(s);
  free(s->dict);
  free(s);
}
`;

export const constants = {
  Z_NO_FLUSH: 0, Z_PARTIAL_FLUSH: 1, Z_SYNC_FLUSH: 2, Z_FULL_FLUSH: 3, Z_FINISH: 4, Z_BLOCK: 5,
  Z_OK: 0, Z_STREAM_END: 1, Z_NEED_DICT: 2, Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3, Z_MEM_ERROR: -4, Z_BUF_ERROR: -5, Z_VERSION_ERROR: -6,
  Z_NO_COMPRESSION: 0, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1,
  Z_FILTERED: 1, Z_HUFFMAN_ONLY: 2, Z_RLE: 3, Z_FIXED: 4, Z_DEFAULT_STRATEGY: 0,
  DEFLATE: 1, INFLATE: 2, GZIP: 3, GUNZIP: 4, DEFLATERAW: 5, INFLATERAW: 6, UNZIP: 7, BROTLI_DECODE: 8, BROTLI_ENCODE: 9, ZSTD_COMPRESS: 10, ZSTD_DECOMPRESS: 11,
  Z_MIN_WINDOWBITS: 8, Z_MAX_WINDOWBITS: 15, Z_DEFAULT_WINDOWBITS: 15, Z_MIN_CHUNK: 64, Z_MAX_CHUNK: Infinity, Z_DEFAULT_CHUNK: 16384,
  Z_MIN_MEMLEVEL: 1, Z_MAX_MEMLEVEL: 9, Z_DEFAULT_MEMLEVEL: 8, Z_MIN_LEVEL: -1, Z_MAX_LEVEL: 9, Z_DEFAULT_LEVEL: -1,
  BROTLI_OPERATION_PROCESS: 0, BROTLI_OPERATION_FLUSH: 1, BROTLI_OPERATION_FINISH: 2, BROTLI_OPERATION_EMIT_METADATA: 3,
  BROTLI_PARAM_MODE: 0, BROTLI_MODE_GENERIC: 0, BROTLI_MODE_TEXT: 1, BROTLI_MODE_FONT: 2, BROTLI_DEFAULT_MODE: 0,
  BROTLI_PARAM_QUALITY: 1, BROTLI_MIN_QUALITY: 0, BROTLI_MAX_QUALITY: 11, BROTLI_DEFAULT_QUALITY: 11,
  BROTLI_PARAM_LGWIN: 2, BROTLI_MIN_WINDOW_BITS: 10, BROTLI_MAX_WINDOW_BITS: 24, BROTLI_DEFAULT_WINDOW: 22, BROTLI_PARAM_SIZE_HINT: 5,
  ZSTD_e_continue: 0, ZSTD_e_flush: 1, ZSTD_e_end: 2, ZSTD_fast: 1, ZSTD_dfast: 2, ZSTD_greedy: 3, ZSTD_lazy: 4, ZSTD_lazy2: 5, ZSTD_btlazy2: 6,
  ZSTD_btopt: 7, ZSTD_btultra: 8, ZSTD_btultra2: 9, ZSTD_c_compressionLevel: 100, ZSTD_c_windowLog: 101, ZSTD_c_hashLog: 102, ZSTD_c_chainLog: 103,
  ZSTD_c_searchLog: 104, ZSTD_c_minMatch: 105, ZSTD_c_targetLength: 106, ZSTD_c_strategy: 107, ZSTD_c_enableLongDistanceMatching: 160, ZSTD_c_ldmHashLog: 161,
  ZSTD_c_ldmMinMatch: 162, ZSTD_c_ldmBucketSizeLog: 163, ZSTD_c_ldmHashRateLog: 164, ZSTD_c_contentSizeFlag: 200, ZSTD_c_checksumFlag: 201,
  ZSTD_c_dictIDFlag: 202, ZSTD_c_nbWorkers: 400, ZSTD_c_jobSize: 401, ZSTD_c_overlapLog: 402, ZSTD_d_windowLogMax: 100, ZSTD_CLEVEL_DEFAULT: 3
};
Object.freeze(constants);

const {
  Z_FINISH, Z_FULL_FLUSH, DEFLATE, INFLATE, GZIP, GUNZIP, DEFLATERAW, INFLATERAW, UNZIP, BROTLI_DECODE, BROTLI_ENCODE, ZSTD_COMPRESS, ZSTD_DECOMPRESS
} = constants;

// strings, views and array buffers as a Buffer
const toBuffer = data => typeof data === 'string' ? Buffer.from(data) : ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data);

const setParam = (ctx, key, value) => {
  let ok = 0;
  Porffor.c`{
  porf_z *s = (porf_z*)(u64)porf_jv_val(${ctx});
  ${ok} = s->engine->param(s, porf_jv_val(${key}), porf_jv_val(${value}));
}`;
  return ok === 1;
};

// brotli and zstd parameters by numeric key
const applyParams = (ctx, params) => {
  for (const key of Object.keys(params)) {
    if (!setParam(ctx, +key, +params[key])) throw errZlibInitializationFailed();
  }
};

// NaN is no value too
const numberOption = (opts, name, min, max, fallback) => {
  const value = opts?.[name];
  if (value === undefined || Number.isNaN(value)) return fallback;
  validateNumber(value, `options.${name}`);
  if (!Number.isFinite(value)) throw errOutOfRange(`options.${name}`, 'a finite number', value);
  if (value < min || value > max) throw errOutOfRange(`options.${name}`, max === undefined ? `>= ${min}` : `>= ${min} and <= ${max}`, value);
  return value;
};

const newContext = (engine, mode, opts) => {
  const zlibOpts = mode <= UNZIP ? opts : undefined;
  // 0 takes the header's
  let windowBits = !opts?.windowBits && (mode === INFLATE || mode === GUNZIP || mode === UNZIP) ? 0 : numberOption(zlibOpts, 'windowBits', mode === GZIP ? 9 : 8, 15, 15);
  // zlib rejects 8 for raw deflate
  if (mode === DEFLATERAW && windowBits === 8) windowBits = 9;
  if (mode === GZIP || mode === GUNZIP) windowBits += 16;
  if (mode === UNZIP) windowBits += 32;
  if (mode === DEFLATERAW || mode === INFLATERAW) windowBits = -windowBits;
  const level = numberOption(zlibOpts, 'level', -1, 9, -1), memLevel = numberOption(zlibOpts, 'memLevel', 1, 9, 8), strategy = numberOption(zlibOpts, 'strategy', 0, 4, 0);
  const source = opts?.dictionary ?? Buffer.alloc(0);
  if (!ArrayBuffer.isView(source) && !(source instanceof ArrayBuffer)) throw errInvalidArgType('options.dictionary', [ 'Buffer', 'TypedArray', 'DataView', 'ArrayBuffer' ], source);
  const dictionary = toBuffer(source), length = dictionary.byteLength;
  // -1 for unknown
  const pledgedSrcSize = opts?.pledgedSrcSize ?? -1, one = opts?.rejectGarbageAfterEnd ? 1 : 0;
  let ctx = 0;
  Porffor.c`{
  porf_z *s = calloc(1, sizeof(porf_z));
  s->engine = (const porf_z_engine*)(u64)porf_jv_val(${engine});
  s->mode = (i32)porf_jv_val(${mode});
  s->one = porf_jv_val(${one}) != 0;
  s->level = (i32)porf_jv_val(${level});
  s->bits = (i32)porf_jv_val(${windowBits});
  s->mem_level = (i32)porf_jv_val(${memLevel});
  s->strategy = (i32)porf_jv_val(${strategy});
  s->pledged = porf_jv_val(${pledgedSrcSize});
  s->dict_len = (size_t)porf_jv_val(${length});
  s->dict = malloc(s->dict_len + 1);
  memcpy(s->dict, porf_node_u8(${dictionary}), s->dict_len);
  s->engine->start(s);
  if (s->err != Z_OK) {
    porf_z_close(s);
    s = NULL;
  }
  ${ctx} = (f64)(u64)s;
}`;
  if (!ctx) throw errZlibInitializationFailed();
  applyParams(ctx, opts?.params ?? {});
  return ctx;
};

const setBuffers = (ctx, flush, input, inOff, inLen, output, outOff, outLen) => {
  Porffor.c`{
  porf_z *s = (porf_z*)(u64)porf_jv_val(${ctx});
  s->flush = (i32)porf_jv_val(${flush});
  s->in = (const u8*)porf_node_u8(${input}) + (size_t)porf_jv_val(${inOff});
  s->in_len = (size_t)porf_jv_val(${inLen});
  s->out = (u8*)porf_node_u8(${output}) + (size_t)porf_jv_val(${outOff});
  s->out_len = (size_t)porf_jv_val(${outLen});
}`;
};

const runContext = ctx => {
  Porffor.c`porf_z_run((porf_z*)(u64)porf_jv_val(${ctx}));`;
};

const resetContext = ctx => {
  Porffor.c`{
  porf_z *s = (porf_z*)(u64)porf_jv_val(${ctx});
  s->engine->reset(s);
}`;
};

const closeContext = ctx => {
  Porffor.c`porf_z_close((porf_z*)(u64)porf_jv_val(${ctx}));`;
};

const getRunPointer = () => {
  let p = 0;
  Porffor.c`${p} = (f64)(u64)&porf_z_run;`;
  return p;
};
const runPointer = getRunPointer();

// the run's error, else null with the input and output space left stored
const readResult = self => {
  const ctx = self._handle.ctx;
  let errnum = 0, message, code, availIn = 0, availOut = 0;
  Porffor.c`{
  porf_z *s = (porf_z*)(u64)porf_jv_val(${ctx});
  ${errnum} = s->engine->error(s);
  if (${errnum}) {
    ${message} = porf_bstr_of(s->msg, strlen(s->msg));
    ${code} = porf_bstr_of(s->code, strlen(s->code));
  }
  ${availIn} = (f64)s->in_len;
  ${availOut} = (f64)s->out_len;
}`;
  self._availIn = availIn;
  self._availOut = availOut;
  if (!errnum) return null;
  const err = new Error(message);
  err.errno = errnum;
  err.code = code;
  return err;
};

const kFlushFlag = Symbol('kFlushFlag');

// empty buffers tagged with a flush kind, written to flush
const flushBuffers = [];
for (let flag = 0; flag <= 5; flag++) {
  flushBuffers[flag] = Buffer.alloc(0);
  flushBuffers[flag][kFlushFlag] = flag;
}

// rank of each flush flag, from no flush up to finish
const flushiness = [ 0, 2, 3, 4, 5, 1 ];

function ZlibBase(engine, mode, opts) {
  if (opts?.maxOutputLength !== undefined) validateNumber(opts.maxOutputLength, 'options.maxOutputLength', 1);
  if (opts?.rejectGarbageAfterEnd !== undefined) validateBoolean(opts.rejectGarbageAfterEnd, 'options.rejectGarbageAfterEnd');
  const zlib = mode <= UNZIP, lastFlush = zlib ? 5 : mode === BROTLI_ENCODE || mode === BROTLI_DECODE ? 3 : 2;
  const chunkSize = numberOption(opts, 'chunkSize', 64, undefined, 16384);
  const flush = numberOption(opts, 'flush', 0, lastFlush, 0), finishFlush = numberOption(opts, 'finishFlush', 0, lastFlush, zlib ? Z_FINISH : 2);
  const ctx = newContext(engine, mode, opts);
  Transform.call(this, { autoDestroy: true, ...opts, encoding: null, objectMode: false, writableObjectMode: false, decodeStrings: true });
  this.bytesWritten = 0;
  // like node's native handle: minizlib swaps its close out around sync writes
  this._handle = {
    ctx,
    close() {
      if (this.ctx) closeContext(this.ctx);
      this.ctx = 0;
    }
  };
  this._params = opts?.params ?? {};
  this._chunkSize = chunkSize;
  this._outBuffer = Buffer.allocUnsafe(this._chunkSize);
  this._outOffset = 0;
  this._defaultFlushFlag = flush;
  this._finishFlushFlag = finishFlush;
  this._defaultFullFlushFlag = zlib ? Z_FULL_FLUSH : 1;
  this._info = opts?.info;
  this._maxOutputLength = opts?.maxOutputLength ?? Infinity;
  this._rejectGarbageAfterEnd = opts?.rejectGarbageAfterEnd === true;
  this._writing = false;
  this._pendingClose = false;
}
Object.setPrototypeOf(ZlibBase.prototype, Transform.prototype);
Object.setPrototypeOf(ZlibBase, Transform);

const Z = ZlibBase.prototype;

Z.reset = function () {
  resetContext(this._handle.ctx);
  applyParams(this._handle.ctx, this._params);
};

Z.flush = function (kind, callback) {
  if (typeof kind === 'function') {
    callback = kind;
    kind = undefined;
  }
  kind ??= this._defaultFullFlushFlag;
  if (this.writableFinished) {
    if (callback) nextTick(callback);
  } else if (this.writableEnded) {
    if (callback) this.once('end', callback);
  } else {
    this.write(flushBuffers[kind], '', callback);
  }
};

Z.close = function (callback) {
  if (callback) finished(this, callback);
  this.destroy();
};

Z._destroy = function (err, callback) {
  closeEngine(this);
  callback(err);
};

Z._final = function (callback) {
  callback();
};

Z._flush = function (callback) {
  this._transform(Buffer.alloc(0), '', callback);
};

Z._transform = function (chunk, encoding, callback) {
  let flushFlag = chunk[kFlushFlag] ?? this._defaultFlushFlag;
  // the last chunk of an ended stream gets at least the finish flush
  if (this.writableEnded && this.writableLength === chunk.byteLength && flushiness[this._finishFlushFlag] > flushiness[flushFlag]) flushFlag = this._finishFlushFlag;
  processChunk(this, chunk, flushFlag, callback);
};

Z._processChunk = function (chunk, flushFlag, callback) {
  if (typeof callback === 'function') processChunk(this, chunk, flushFlag, callback);
    else return processChunkSync(this, chunk, flushFlag);
};

const closeEngine = self => {
  if (self._writing) {
    self._pendingClose = true;
    return;
  }
  self._handle?.close();
  self._handle = null;
};

const processChunk = (self, chunk, flushFlag, callback) => {
  if (!self._handle) return nextTick(callback);
  self._chunk = chunk;
  self._callback = callback;
  self._flushFlag = flushFlag;
  self._inOff = 0;
  write(self, chunk.byteLength);
};

// runs the context on the thread pool over the rest of the chunk
const write = (self, availIn) => {
  const ctx = self._handle.ctx;
  self._availInBefore = availIn;
  self._availOutBefore = self._chunkSize - self._outOffset;
  setBuffers(ctx, self._flushFlag, self._chunk, self._inOff, availIn, self._outBuffer, self._outOffset, self._availOutBefore);
  self._writing = true;
  queueWork(runPointer, ctx, () => afterWrite(self));
};

const afterWrite = self => {
  self._writing = false;
  const err = readResult(self);
  if (err) self.destroy(err);
    else processResult(self);
  if (self._pendingClose) closeEngine(self);
};

const processResult = self => {
  const callback = self._callback;
  if (self.destroyed) {
    self._chunk = null;
    return callback();
  }

  const inDelta = self._availInBefore - self._availIn;
  self.bytesWritten += inDelta;
  const have = self._availOutBefore - self._availOut;
  let full = false;
  if (have > 0) {
    full = !self.push(self._outBuffer.slice(self._outOffset, self._outOffset + have));
    self._outOffset += have;
  }
  if (self.destroyed) return callback();

  if (self._availOut === 0 || self._outOffset >= self._chunkSize) {
    self._outOffset = 0;
    self._outBuffer = Buffer.allocUnsafe(self._chunkSize);
  }

  if (self._availOut === 0) {
    // more output to come: write again now, or once the readable side wants more
    self._inOff += inDelta;
    if (!full) {
      write(self, self._availIn);
    } else {
      const read = self._read;
      self._read = n => {
        self._read = read;
        write(self, self._availIn);
        self._read(n);
      };
    }
    return;
  }

  // input left over after the end of the stream
  if (self._availIn > 0) {
    if (self._rejectGarbageAfterEnd) {
      const err = errTrailingJunkAfterStreamEnd();
      self.destroy(err);
      return callback(err);
    }
    self.push(null);
  }
  self._chunk = null;
  callback();
};

const processChunkSync = (self, chunk, flushFlag) => {
  const ctx = self._handle.ctx, chunkSize = self._chunkSize, buffers = [];
  let length = 0;
  let buffer = self._outBuffer, offset = self._outOffset, inOff = 0, availIn = chunk.byteLength;
  for (;;) {
    const availOutBefore = chunkSize - offset;
    setBuffers(ctx, flushFlag, chunk, inOff, availIn, buffer, offset, availOutBefore);
    runContext(ctx);
    const err = readResult(self);
    if (err) {
      closeEngine(self);
      throw err;
    }

    const have = availOutBefore - self._availOut;
    if (have > 0) {
      buffers.push(buffer.slice(offset, offset + have));
      offset += have;
      length += have;
      if (length > self._maxOutputLength) {
        closeEngine(self);
        throw errBufferTooLarge(self._maxOutputLength);
      }
    }
    inOff += availIn - self._availIn;
    availIn = self._availIn;
    if (self._availOut !== 0) break;
    buffer = Buffer.allocUnsafe(chunkSize);
    offset = 0;
  }
  self.bytesWritten = inOff;
  closeEngine(self);
  if (availIn > 0 && self._rejectGarbageAfterEnd) throw errTrailingJunkAfterStreamEnd();
  return buffers.length === 1 ? buffers[0] : Buffer.concat(buffers);
};

const zlibEngine = () => {
  let p = 0;
  Porffor.c`${p} = (f64)(u64)&porf_z_zlib;`;
  return p;
};
const brotliEncoder = () => {
  let p = 0;
  Porffor.c`${p} = (f64)(u64)&porf_z_brotli_enc;`;
  return p;
};
const brotliDecoder = () => {
  let p = 0;
  Porffor.c`${p} = (f64)(u64)&porf_z_brotli_dec;`;
  return p;
};
const zstdEncoder = () => {
  let p = 0;
  Porffor.c`${p} = (f64)(u64)&porf_z_zstd_enc;`;
  return p;
};
const zstdDecoder = () => {
  let p = 0;
  Porffor.c`${p} = (f64)(u64)&porf_z_zstd_dec;`;
  return p;
};

// like node, only the zstd ones need new
export function Deflate(opts) {
  if (!(this instanceof Deflate)) return new Deflate(opts);
  ZlibBase.call(this, zlibEngine(), DEFLATE, opts);
}
Object.setPrototypeOf(Deflate.prototype, ZlibBase.prototype);
Object.setPrototypeOf(Deflate, ZlibBase);

export function Inflate(opts) {
  if (!(this instanceof Inflate)) return new Inflate(opts);
  ZlibBase.call(this, zlibEngine(), INFLATE, opts);
}
Object.setPrototypeOf(Inflate.prototype, ZlibBase.prototype);
Object.setPrototypeOf(Inflate, ZlibBase);

export function Gzip(opts) {
  if (!(this instanceof Gzip)) return new Gzip(opts);
  ZlibBase.call(this, zlibEngine(), GZIP, opts);
}
Object.setPrototypeOf(Gzip.prototype, ZlibBase.prototype);
Object.setPrototypeOf(Gzip, ZlibBase);

export function Gunzip(opts) {
  if (!(this instanceof Gunzip)) return new Gunzip(opts);
  ZlibBase.call(this, zlibEngine(), GUNZIP, opts);
}
Object.setPrototypeOf(Gunzip.prototype, ZlibBase.prototype);
Object.setPrototypeOf(Gunzip, ZlibBase);

export function DeflateRaw(opts) {
  if (!(this instanceof DeflateRaw)) return new DeflateRaw(opts);
  ZlibBase.call(this, zlibEngine(), DEFLATERAW, opts);
}
Object.setPrototypeOf(DeflateRaw.prototype, ZlibBase.prototype);
Object.setPrototypeOf(DeflateRaw, ZlibBase);

export function InflateRaw(opts) {
  if (!(this instanceof InflateRaw)) return new InflateRaw(opts);
  ZlibBase.call(this, zlibEngine(), INFLATERAW, opts);
}
Object.setPrototypeOf(InflateRaw.prototype, ZlibBase.prototype);
Object.setPrototypeOf(InflateRaw, ZlibBase);

export function Unzip(opts) {
  if (!(this instanceof Unzip)) return new Unzip(opts);
  ZlibBase.call(this, zlibEngine(), UNZIP, opts);
}
Object.setPrototypeOf(Unzip.prototype, ZlibBase.prototype);
Object.setPrototypeOf(Unzip, ZlibBase);

export function BrotliCompress(opts) {
  if (!(this instanceof BrotliCompress)) return new BrotliCompress(opts);
  ZlibBase.call(this, brotliEncoder(), BROTLI_ENCODE, opts);
}
Object.setPrototypeOf(BrotliCompress.prototype, ZlibBase.prototype);
Object.setPrototypeOf(BrotliCompress, ZlibBase);

export function BrotliDecompress(opts) {
  if (!(this instanceof BrotliDecompress)) return new BrotliDecompress(opts);
  ZlibBase.call(this, brotliDecoder(), BROTLI_DECODE, opts);
}
Object.setPrototypeOf(BrotliDecompress.prototype, ZlibBase.prototype);
Object.setPrototypeOf(BrotliDecompress, ZlibBase);

export class ZstdCompress extends ZlibBase {
  constructor(opts) {
    super(zstdEncoder(), ZSTD_COMPRESS, opts);
  }
}

export class ZstdDecompress extends ZlibBase {
  constructor(opts) {
    super(zstdDecoder(), ZSTD_DECOMPRESS, opts);
  }
}

const zlibAsync = (ctor, buffer, opts, callback) => {
  if (typeof opts === 'function') {
    callback = opts;
    opts = {};
  }
  validateFunction(callback, 'callback');
  const engine = new ctor(opts), buffers = [];
  let length = 0;
  engine.on('data', chunk => {
    buffers.push(chunk);
    length += chunk.length;
    if (length > engine._maxOutputLength) engine.destroy(errBufferTooLarge(engine._maxOutputLength));
  });
  engine.on('error', callback);
  engine.on('end', () => {
    engine.close();
    const buffer = Buffer.concat(buffers);
    callback(null, engine._info ? { buffer, engine } : buffer);
  });
  engine.end(toBuffer(buffer));
};

const zlibSync = (ctor, buffer, opts) => {
  const engine = new ctor(opts), out = processChunkSync(engine, toBuffer(buffer), engine._finishFlushFlag);
  return engine._info ? { buffer: out, engine } : out;
};

export const crc32 = (data, value = 0) => {
  const bytes = toBuffer(data), length = bytes.byteLength;
  let out = 0;
  Porffor.c`${out} = (f64)crc32((uLong)porf_jv_val(${value}), (const Bytef*)porf_node_u8(${bytes}), (uInt)porf_jv_val(${length}));`;
  return out;
};

export const deflate = (buffer, opts, callback) => zlibAsync(Deflate, buffer, opts, callback);
export const inflate = (buffer, opts, callback) => zlibAsync(Inflate, buffer, opts, callback);
export const deflateRaw = (buffer, opts, callback) => zlibAsync(DeflateRaw, buffer, opts, callback);
export const inflateRaw = (buffer, opts, callback) => zlibAsync(InflateRaw, buffer, opts, callback);
export const gzip = (buffer, opts, callback) => zlibAsync(Gzip, buffer, opts, callback);
export const gunzip = (buffer, opts, callback) => zlibAsync(Gunzip, buffer, opts, callback);
export const unzip = (buffer, opts, callback) => zlibAsync(Unzip, buffer, opts, callback);
export const brotliCompress = (buffer, opts, callback) => zlibAsync(BrotliCompress, buffer, opts, callback);
export const brotliDecompress = (buffer, opts, callback) => zlibAsync(BrotliDecompress, buffer, opts, callback);
export const zstdCompress = (buffer, opts, callback) => zlibAsync(ZstdCompress, buffer, opts, callback);
export const zstdDecompress = (buffer, opts, callback) => zlibAsync(ZstdDecompress, buffer, opts, callback);
export const deflateSync = (buffer, opts) => zlibSync(Deflate, buffer, opts);
export const inflateSync = (buffer, opts) => zlibSync(Inflate, buffer, opts);
export const deflateRawSync = (buffer, opts) => zlibSync(DeflateRaw, buffer, opts);
export const inflateRawSync = (buffer, opts) => zlibSync(InflateRaw, buffer, opts);
export const gzipSync = (buffer, opts) => zlibSync(Gzip, buffer, opts);
export const gunzipSync = (buffer, opts) => zlibSync(Gunzip, buffer, opts);
export const unzipSync = (buffer, opts) => zlibSync(Unzip, buffer, opts);
export const brotliCompressSync = (buffer, opts) => zlibSync(BrotliCompress, buffer, opts);
export const brotliDecompressSync = (buffer, opts) => zlibSync(BrotliDecompress, buffer, opts);
export const zstdCompressSync = (buffer, opts) => zlibSync(ZstdCompress, buffer, opts);
export const zstdDecompressSync = (buffer, opts) => zlibSync(ZstdDecompress, buffer, opts);

export const createDeflate = options => new Deflate(options);
export const createInflate = options => new Inflate(options);
export const createDeflateRaw = options => new DeflateRaw(options);
export const createInflateRaw = options => new InflateRaw(options);
export const createGzip = options => new Gzip(options);
export const createGunzip = options => new Gunzip(options);
export const createUnzip = options => new Unzip(options);
export const createBrotliCompress = options => new BrotliCompress(options);
export const createBrotliDecompress = options => new BrotliDecompress(options);
export const createZstdCompress = options => new ZstdCompress(options);
export const createZstdDecompress = options => new ZstdDecompress(options);

const zlib = {
  constants, crc32, Deflate, Inflate, Gzip, Gunzip, DeflateRaw, InflateRaw, Unzip, BrotliCompress, BrotliDecompress, ZstdCompress, ZstdDecompress,
  deflate, inflate, deflateRaw, inflateRaw, gzip, gunzip, unzip, brotliCompress, brotliDecompress, zstdCompress, zstdDecompress,
  deflateSync, inflateSync, deflateRawSync, inflateRawSync, gzipSync, gunzipSync, unzipSync, brotliCompressSync, brotliDecompressSync, zstdCompressSync,
  zstdDecompressSync, createDeflate, createInflate, createDeflateRaw, createInflateRaw, createGzip, createGunzip, createUnzip, createBrotliCompress,
  createBrotliDecompress, createZstdCompress, createZstdDecompress
};
for (const key of Object.keys(constants)) {
  if (key.startsWith('Z_')) Object.defineProperty(zlib, key, { value: constants[key] });
}

export default zlib;
