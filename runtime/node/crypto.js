// node:crypto on openssl's EVP api
import './c-helpers.js';
import { Buffer } from './buffer.js';
import { Transform } from './stream.js';
import { DOMException } from './internal/domexception.js';
import { codedError, errInvalidArgType, errInvalidArgValue, errOutOfRange } from './internal/errors.js';
import { validateString, validateFunction, validateObject, validateInteger, validateInt32, validateUint32, validateOneOf } from './internal/validators.js';
import { queueWork } from './internal/uv.js';
import { nextTick } from './internal/loop.js';
import { adoptBytes } from './internal/bytes.js';

Porffor.link`static libcrypto`;

Porffor.c`
#include <ctype.h>
#include <openssl/evp.h>
#include <openssl/err.h>
#include <openssl/rand.h>
#include <openssl/core_names.h>
#include <openssl/param_build.h>
#include <openssl/encoder.h>
#include <openssl/decoder.h>
#include <openssl/pem.h>
#include <openssl/x509v3.h>
#include <openssl/ec.h>
#include <openssl/kdf.h>
#include <openssl/bn.h>

static inline u32 porf_crypto_len(jsval v) {
  return *(u32*)(MEM + porf_jv_ptr(v));
}

// a Uint8Array's bytes for openssl, which wants a pointer even for none
static inline const unsigned char *porf_crypto_in(jsval v) {
  static const unsigned char empty[1];
  return porf_jv_type(v) != 0 && porf_crypto_len(v) > 0 ? (const unsigned char*)porf_node_u8(v) : empty;
}

// legacy names and aliases (RSA-SHA256, sha256WithRSAEncryption) resolve through the old tables first
static inline EVP_MD *porf_crypto_md(jsval name) {
  char *s = porf_node_bytes(name, NULL);
  const EVP_MD *legacy = EVP_get_digestbyname(s);
  ERR_set_mark();
  EVP_MD *md = EVP_MD_fetch(NULL, legacy ? EVP_MD_get0_name(legacy) : s, NULL);
  ERR_pop_to_mark();
  free(s);
  return md;
}

static inline char *porf_crypto_bio_take(BIO *b, size_t *len) {
  char *data;
  *len = BIO_get_mem_data(b, &data);
  char *out = memcpy(malloc(*len ? *len : 1), data, *len);
  BIO_free(b);
  return out;
}

// key material: der, pkcs8 when private and spki when public
static inline EVP_PKEY *porf_crypto_key(jsval der, i32 priv) {
  const unsigned char *p = (const unsigned char*)porf_node_u8(der);
  return priv ? d2i_AutoPrivateKey(NULL, &p, porf_crypto_len(der)) : d2i_PUBKEY(NULL, &p, porf_crypto_len(der));
}

static inline char *porf_crypto_key_der(EVP_PKEY *k, i32 priv, size_t *len) {
  // ec private keys carry their public point, as node's do
  if (priv && EVP_PKEY_is_a(k, "EC")) EVP_PKEY_set_int_param(k, OSSL_PKEY_PARAM_EC_INCLUDE_PUBLIC, 1);
  BIO *b = BIO_new(BIO_s_mem());
  if ((priv ? i2d_PKCS8PrivateKey_bio(b, k, NULL, NULL, 0, NULL, NULL) : i2d_PUBKEY_bio(b, k)) <= 0) {
    BIO_free(b);
    return NULL;
  }
  return porf_crypto_bio_take(b, len);
}

// a key from built params as der, null when invalid
static inline char *porf_crypto_fromdata(const char *type, i32 priv, OSSL_PARAM_BLD *bld, size_t *len) {
  OSSL_PARAM *params = OSSL_PARAM_BLD_to_param(bld);
  EVP_PKEY_CTX *c = EVP_PKEY_CTX_new_from_name(NULL, type, NULL);
  EVP_PKEY *k = NULL;
  char *out = NULL;
  if (EVP_PKEY_fromdata_init(c) > 0 && EVP_PKEY_fromdata(c, &k, priv ? EVP_PKEY_KEYPAIR : EVP_PKEY_PUBLIC_KEY, params) > 0) {
    EVP_PKEY_CTX *check = EVP_PKEY_CTX_new_from_pkey(NULL, k, NULL);
    if ((priv ? EVP_PKEY_pairwise_check(check) : EVP_PKEY_public_check(check)) > 0) out = porf_crypto_key_der(k, priv, len);
    EVP_PKEY_CTX_free(check);
  }
  ERR_clear_error();
  EVP_PKEY_free(k);
  EVP_PKEY_CTX_free(c);
  OSSL_PARAM_free(params);
  OSSL_PARAM_BLD_free(bld);
  return out;
}

static inline i32 porf_crypto_passphrase_cb(char *buf, i32 size, i32 rwflag, void *u) {
  *(i32*)u = 1;
  return -1;
}

static inline void porf_crypto_md_each(const EVP_MD *m, const char *from, const char *to, void *arg) {
  const EVP_MD *legacy = from ? EVP_get_digestbyname(from) : NULL;
  ERR_set_mark();
  EVP_MD *md = legacy ? EVP_MD_fetch(NULL, EVP_MD_get0_name(legacy), NULL) : NULL;
  ERR_pop_to_mark();
  if (md) BIO_printf(arg, "%s\n", from);
  EVP_MD_free(md);
}

static inline void porf_crypto_cipher_each(const EVP_CIPHER *c, const char *from, const char *to, void *arg) {
  const EVP_CIPHER *legacy = from ? EVP_get_cipherbyname(from) : NULL;
  ERR_set_mark();
  EVP_CIPHER *cipher = legacy ? EVP_CIPHER_fetch(NULL, EVP_CIPHER_get0_name(legacy), NULL) : NULL;
  ERR_pop_to_mark();
  if (cipher) BIO_printf(arg, "%s\n", from);
  EVP_CIPHER_free(cipher);
}
// only native data crosses the threadpool boundary
typedef struct {
  EVP_KDF_CTX *kdf;
  EVP_PKEY_CTX *keygen;
  EVP_MD_CTX *hash;
  EVP_MAC_CTX *mac;
  EVP_CIPHER_CTX *cipher;
  i32 tag;
  BIGNUM *candidate, *add, *rem;
  i32 bits, safe;
  EVP_PKEY *key;
  EVP_MD *md;
  i32 hashed, padding, has_salt, salt;
  unsigned char *sig, *copy;
  const unsigned char *in;
  size_t sig_len, in_len;
  // a check's answer, -1 when it failed
  i32 result;
  void *data;
  size_t len;
  unsigned long error;
} porf_crypto_job;

// threadpool jobs copy their input, js may reuse its buffer
static void porf_crypto_input(porf_crypto_job *j, jsval data, i32 copy) {
  j->in = porf_crypto_in(data);
  j->in_len = porf_crypto_len(data);
  if (copy) j->in = j->copy = memcpy(malloc(j->in_len + 1), j->in, j->in_len);
}

static inline OSSL_PARAM porf_crypto_octets(const char *name, jsval value) {
  return OSSL_PARAM_construct_octet_string(name, (void*)porf_crypto_in(value), porf_crypto_len(value));
}

static porf_crypto_job *porf_crypto_kdf(const char *name, OSSL_PARAM *params, size_t len) {
  EVP_KDF *kdf = EVP_KDF_fetch(NULL, name, NULL);
  EVP_KDF_CTX *ctx = EVP_KDF_CTX_new(kdf);
  EVP_KDF_free(kdf);
  if (!ctx || EVP_KDF_CTX_set_params(ctx, params) <= 0) {
    EVP_KDF_CTX_free(ctx);
    ERR_clear_error();
    return NULL;
  }
  porf_crypto_job *j = calloc(1, sizeof(*j));
  j->kdf = ctx;
  j->len = len;
  return j;
}

static void porf_crypto_sign(porf_crypto_job *j) {
  EVP_MD_CTX *mc = NULL;
  EVP_PKEY_CTX *c;
  i32 ok;
  if (j->hashed) {
    c = EVP_PKEY_CTX_new_from_pkey(NULL, j->key, NULL);
    ok = (j->sig ? EVP_PKEY_verify_init(c) : EVP_PKEY_sign_init(c)) > 0 && EVP_PKEY_CTX_set_signature_md(c, j->md) > 0;
  } else {
    const char *md = j->md ? EVP_MD_get0_name(j->md) : NULL;
    mc = EVP_MD_CTX_new();
    ok = (j->sig ? EVP_DigestVerifyInit_ex(mc, &c, md, NULL, NULL, j->key, NULL) : EVP_DigestSignInit_ex(mc, &c, md, NULL, NULL, j->key, NULL)) > 0;
  }
  if (ok && (!j->padding || EVP_PKEY_CTX_set_rsa_padding(c, j->padding) > 0) && (!j->has_salt || EVP_PKEY_CTX_set_rsa_pss_saltlen(c, j->salt) > 0)) {
    if (j->sig) {
      j->result = (mc ? EVP_DigestVerify(mc, j->sig, j->sig_len, j->in, j->in_len) : EVP_PKEY_verify(c, j->sig, j->sig_len, j->in, j->in_len)) == 1;
      ERR_clear_error();
    } else {
      j->len = EVP_PKEY_get_size(j->key);
      j->data = malloc(j->len);
      if ((mc ? EVP_DigestSign(mc, j->data, &j->len, j->in, j->in_len) : EVP_PKEY_sign(c, j->data, &j->len, j->in, j->in_len)) <= 0) {
        free(j->data);
        j->data = NULL;
      }
    }
  }
  if (mc) EVP_MD_CTX_free(mc);
    else EVP_PKEY_CTX_free(c);
}

// aes-gcm with the tag appended to the ciphertext
static void porf_crypto_gcm(porf_crypto_job *j) {
  const i32 enc = EVP_CIPHER_CTX_is_encrypting(j->cipher);
  unsigned char *out = malloc(j->in_len + j->tag + 1);
  int n = 0, fin = 0;
  if (EVP_CipherUpdate(j->cipher, out, &n, j->in, (int)j->in_len) && EVP_CipherFinal_ex(j->cipher, out + n, &fin)
    && (!enc || EVP_CIPHER_CTX_ctrl(j->cipher, EVP_CTRL_GCM_GET_TAG, j->tag, out + n + fin))) {
    j->data = out;
    j->len = n + fin + (enc ? j->tag : 0);
  } else free(out);
}

static void porf_crypto_run(void *arg) {
  porf_crypto_job *j = arg;
  ERR_clear_error();
  if (j->keygen) {
    EVP_PKEY *k = NULL;
    if (EVP_PKEY_generate(j->keygen, &k) > 0) j->data = porf_crypto_key_der(k, 1, &j->len);
    EVP_PKEY_free(k);
  } else if (j->key) {
    porf_crypto_sign(j);
  } else if (j->hash) {
    unsigned int len;
    j->data = malloc(EVP_MAX_MD_SIZE);
    EVP_DigestUpdate(j->hash, j->in, j->in_len);
    EVP_DigestFinal_ex(j->hash, j->data, &len);
    j->len = len;
  } else if (j->mac) {
    j->data = malloc(EVP_MAX_MD_SIZE);
    EVP_MAC_update(j->mac, j->in, j->in_len);
    EVP_MAC_final(j->mac, j->data, &j->len, EVP_MAX_MD_SIZE);
  } else if (j->cipher) {
    porf_crypto_gcm(j);
  } else if (j->candidate || j->bits) {
    BN_CTX *c = BN_CTX_new();
    if (j->candidate) j->result = BN_check_prime(j->candidate, c, NULL);
    else {
      BIGNUM *prime = BN_new();
      if (BN_generate_prime_ex2(prime, j->bits, j->safe, j->add, j->rem, NULL, c)) {
        j->len = BN_num_bytes(prime);
        j->data = malloc(j->len);
        BN_bn2bin(prime, j->data);
      }
      BN_free(prime);
    }
    BN_CTX_free(c);
  } else {
    j->data = malloc(j->len ? j->len : 1);
    if (j->len && (j->kdf ? EVP_KDF_derive(j->kdf, j->data, j->len, NULL) : RAND_bytes_ex(NULL, j->data, j->len, 0)) <= 0) {
      free(j->data);
      j->data = NULL;
    }
  }
  j->error = ERR_get_error();
  ERR_clear_error();
}
`;

// the first error on openssl's queue with node's code, else a plain one; empties the queue
const osslError = (message, code = 0) => {
  let reason, lib = '';
  Porffor.c`{
  const unsigned long e = porf_jv_val(${code}) ? (unsigned long)porf_jv_val(${code}) : ERR_get_error();
  if (e) {
    char buf[256];
    ERR_error_string_n(e, buf, sizeof(buf));
    ${message} = porf_bstr_of(buf, strlen(buf));
    const char *r = ERR_reason_error_string(e);
    if (r) ${reason} = porf_bstr_of(r, strlen(r));
    const char *l = "";
    switch (ERR_GET_LIB(e)) {
      case ERR_LIB_BN: l = "BN_"; break;
      case ERR_LIB_RSA: l = "RSA_"; break;
      case ERR_LIB_EVP: l = "EVP_"; break;
      case ERR_LIB_PEM: l = "PEM_"; break;
      case ERR_LIB_X509: l = "X509_"; break;
      case ERR_LIB_ASN1: l = "ASN1_"; break;
      case ERR_LIB_EC: l = "EC_"; break;
    }
    ${lib} = porf_bstr_of(l, strlen(l));
  }
  ERR_clear_error();
}`;
  const err = new Error(message);
  if (reason !== undefined) err.code = `ERR_OSSL_${lib}${reason.toUpperCase().replaceAll(' ', '_')}`;
  return err;
};

const isBufferSource = x => ArrayBuffer.isView(x) || x instanceof ArrayBuffer;

// any buffer source as a Uint8Array over the same memory
const viewOf = x => x instanceof Uint8Array ? x : ArrayBuffer.isView(x) ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength) : new Uint8Array(x);

const bytesOf = (value, name, encoding) => {
  if (typeof value === 'string') return Buffer.from(value, encoding);
  if (!isBufferSource(value)) throw errInvalidArgType(name, [ 'string', 'ArrayBuffer', 'Buffer', 'TypedArray', 'DataView' ], value);
  return viewOf(value);
};

const encode = (buf, encoding) => encoding && encoding !== 'buffer' ? buf.toString(encoding) : buf;

// malloc'd bytes from c -> Buffer, null for a null pointer
const take = (p, n) => p ? Object.setPrototypeOf(adoptBytes(p, n), Buffer.prototype) : null;

const toArrayBuffer = buf => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

const finishJob = (job, convert) => {
  let p = 0, n = 0, error = 0, result = -1;
  Porffor.c`{
  porf_crypto_job *j = (porf_crypto_job*)(u64)porf_jv_val(${job});
  ${p} = (f64)(u64)j->data;
  ${n} = j->len;
  ${error} = j->error;
  if (j->candidate || j->sig) ${result} = j->result;
  EVP_KDF_CTX_free(j->kdf);
  EVP_PKEY_CTX_free(j->keygen);
  EVP_MD_CTX_free(j->hash);
  EVP_MAC_CTX_free(j->mac);
  EVP_CIPHER_CTX_free(j->cipher);
  BN_free(j->candidate);
  BN_free(j->add);
  BN_free(j->rem);
  EVP_PKEY_free(j->key);
  EVP_MD_free(j->md);
  free(j->sig);
  free(j->copy);
  free(j);
}`;
  if (result !== -1 && !error) return result === 1;
  if (!p) throw osslError('Crypto job failed', error);
  const out = take(p, n);
  return convert === undefined ? out : convert(out);
};

const executeJob = job => {
  Porffor.c`porf_crypto_run((void*)(u64)porf_jv_val(${job}));`;
};

// only callback entry points reference the threadpool
const runJob = (job, callback, queue, convert) => {
  if (callback === undefined) {
    executeJob(job);
    return finishJob(job, convert);
  }

  let run = 0;
  Porffor.c`${run} = (f64)(u64)&porf_crypto_run;`;
  queue(run, job, () => {
    let value;
    try {
      value = finishJob(job, convert);
    } catch (err) {
      return callback(err);
    }
    callback(null, value);
  });
};

// stream state is only made on first stream use, as most hashes are only updated and digested
const lazyTransform = () => {
  class LazyTransform {
    constructor(options) {
      this._options = options;
    }
  }
  Object.setPrototypeOf(LazyTransform.prototype, Transform.prototype);
  for (const name of [ '_readableState', '_writableState' ]) {
    Object.defineProperty(LazyTransform.prototype, name, {
      get() {
        Transform.call(this, this._options);
        this._writableState.decodeStrings = false;
        return this[name];
      },
      set(value) {
        Object.defineProperty(this, name, { value, enumerable: true, configurable: true, writable: true });
      },
      configurable: true
    });
  }
  return LazyTransform;
};
const LazyTransform = /*@__PURE__*/ lazyTransform();

const tagged = (C, tag) => {
  Object.defineProperty(C.prototype, Symbol.toStringTag, { value: tag, configurable: true });
  return C;
};

// a digest context, 0 for an unknown digest
const hashNew = name => {
  let ctx = 0;
  Porffor.c`{
  EVP_MD *md = porf_crypto_md(${name});
  if (md) {
    EVP_MD_CTX *c = EVP_MD_CTX_new();
    if (EVP_DigestInit_ex2(c, md, NULL)) ${ctx} = (f64)(u64)c;
      else EVP_MD_CTX_free(c);
    EVP_MD_free(md);
  }
}`;
  return ctx;
};

const hashUpdate = (ctx, data) => {
  Porffor.c`EVP_DigestUpdate((EVP_MD_CTX*)(u64)porf_jv_val(${ctx}), porf_crypto_in(${data}), porf_crypto_len(${data}));`;
};

const hashCopy = ctx => {
  let out = 0;
  // EVP_MD_CTX_dup needs openssl 3.1
  Porffor.c`{
  EVP_MD_CTX *copy = EVP_MD_CTX_new();
  if (!EVP_MD_CTX_copy_ex(copy, (EVP_MD_CTX*)(u64)porf_jv_val(${ctx}))) { EVP_MD_CTX_free(copy); copy = NULL; }
  ${out} = (f64)(u64)copy;
}`;
  return out;
};

// frees the context; xof length defaults to node's pre-openssl 3.4 sizes
const hashFinal = (ctx, length) => {
  let p = 0, n = 0;
  Porffor.c`{
  EVP_MD_CTX *c = (EVP_MD_CTX*)(u64)porf_jv_val(${ctx});
  const EVP_MD *md = EVP_MD_CTX_get0_md(c);
  const i32 xof = (EVP_MD_get_flags(md) & EVP_MD_FLAG_XOF) != 0;
  unsigned int len = !xof ? EVP_MD_get_size(md) : porf_jv_type(${length}) != 0 ? (u32)porf_jv_val(${length}) : EVP_MD_is_a(md, "SHAKE-128") ? 16 : 32;
  unsigned char *out = malloc(len + 1);
  if (xof) EVP_DigestFinalXOF(c, out, len);
    else EVP_DigestFinal_ex(c, out, &len);
  ${p} = (f64)(u64)out;
  ${n} = len;
  EVP_MD_CTX_free(c);
}`;
  return take(p, n);
};

const errFinalized = () => codedError(Error, 'ERR_CRYPTO_HASH_FINALIZED', 'Digest already called');
const errInvalidDigest = name => codedError(TypeError, 'ERR_CRYPTO_INVALID_DIGEST', `Invalid digest: ${name}`);
const errNotInitialised = () => codedError(Error, 'ERR_CRYPTO_INVALID_STATE', 'Not initialised');
const errUpdate = () => codedError(Error, 'ERR_CRYPTO_HASH_UPDATE_FAILED', 'Hash update failed');

export class Hash extends LazyTransform {
  #ctx;
  #length;
  #result = null;
  #finalized = false;

  constructor(algorithm, options, copyOf) {
    super(options);
    if (!copyOf) validateString(algorithm, 'algorithm');
    this.#ctx = copyOf ? hashCopy(copyOf.#ctx) : hashNew(algorithm);
    if (!this.#ctx) throw osslError('Digest method not supported');
    this.#length = options?.outputLength;
  }

  // frees the context: nothing may use it after
  #digest() {
    this.#finalized = true;
    return this.#result ??= hashFinal(this.#ctx, this.#length);
  }

  copy(options) {
    if (this.#finalized) throw errFinalized();
    return new Hash(undefined, options, this);
  }

  update(data, encoding) {
    if (this.#finalized) throw errFinalized();
    hashUpdate(this.#ctx, bytesOf(data, 'data', encoding));
    return this;
  }

  digest(encoding) {
    if (this.#finalized) throw errFinalized();
    return encode(this.#digest(), encoding);
  }

  _transform(chunk, encoding, callback) {
    if (this.#finalized) return callback(errUpdate());
    hashUpdate(this.#ctx, bytesOf(chunk, 'data', encoding));
    callback();
  }

  _flush(callback) {
    this.push(this.#digest());
    callback();
  }
}

export const createHash = (algorithm, options) => new Hash(algorithm, options);

export const hash = (algorithm, data, options = 'hex') => {
  validateString(algorithm, 'algorithm');
  const { outputEncoding = 'hex', outputLength } = typeof options === 'string' ? { outputEncoding: options } : options;
  const ctx = hashNew(algorithm);
  if (!ctx) throw osslError('Digest method not supported');
  hashUpdate(ctx, bytesOf(data, 'data'));
  return encode(hashFinal(ctx, outputLength), outputEncoding);
};

const macNew = (name, key) => {
  let ctx = 0;
  Porffor.c`{
  EVP_MD *md = porf_crypto_md(${name});
  if (md) {
    EVP_MAC *mac = EVP_MAC_fetch(NULL, "HMAC", NULL);
    EVP_MAC_CTX *c = EVP_MAC_CTX_new(mac);
    OSSL_PARAM params[] = { OSSL_PARAM_construct_utf8_string(OSSL_MAC_PARAM_DIGEST, (char*)EVP_MD_get0_name(md), 0), OSSL_PARAM_construct_end() };
    if (EVP_MAC_init(c, porf_crypto_in(${key}), porf_crypto_len(${key}), params)) ${ctx} = (f64)(u64)c;
      else EVP_MAC_CTX_free(c);
    EVP_MAC_free(mac);
    EVP_MD_free(md);
  }
}`;
  return ctx;
};

const macUpdate = (ctx, data) => {
  Porffor.c`EVP_MAC_update((EVP_MAC_CTX*)(u64)porf_jv_val(${ctx}), porf_crypto_in(${data}), porf_crypto_len(${data}));`;
};

// frees the context
const macFinal = ctx => {
  let p = 0, n = 0;
  Porffor.c`{
  EVP_MAC_CTX *c = (EVP_MAC_CTX*)(u64)porf_jv_val(${ctx});
  size_t len = 0, size = EVP_MAC_CTX_get_mac_size(c);
  unsigned char *out = malloc(size + 1);
  EVP_MAC_final(c, out, &len, size);
  ${p} = (f64)(u64)out;
  ${n} = len;
  EVP_MAC_CTX_free(c);
}`;
  return take(p, n);
};

export class Hmac extends LazyTransform {
  #ctx;

  constructor(algorithm, key, options) {
    super(options);
    validateString(algorithm, 'hmac');
    this.#ctx = macNew(algorithm, secretBytes(key, options?.encoding));
    if (!this.#ctx) throw errInvalidDigest(algorithm);
  }

  // a finished mac (also by its stream flushing) digests to nothing
  #digest() {
    const ctx = this.#ctx;
    this.#ctx = 0;
    return ctx ? macFinal(ctx) : Buffer.alloc(0);
  }

  update(data, encoding) {
    if (!this.#ctx) throw errFinalized();
    macUpdate(this.#ctx, bytesOf(data, 'data', encoding));
    return this;
  }

  digest(encoding) {
    return encode(this.#digest(), encoding);
  }

  _transform(chunk, encoding, callback) {
    if (!this.#ctx) return callback(errUpdate());
    macUpdate(this.#ctx, bytesOf(chunk, 'data', encoding));
    callback();
  }

  _flush(callback) {
    this.push(this.#digest());
    callback();
  }
}

export const createHmac = (algorithm, key, options) => new Hmac(algorithm, key, options);

// 0 digests, 1 ciphers, 2 curves: sorted without case-insensitive duplicates
const nativeNames = kind => {
  let list;
  Porffor.c`{
  BIO *b = BIO_new(BIO_s_mem());
  if (porf_jv_val(${kind}) == 0) EVP_MD_do_all_sorted(porf_crypto_md_each, b);
    else if (porf_jv_val(${kind}) == 1) EVP_CIPHER_do_all_sorted(porf_crypto_cipher_each, b);
    else {
      const size_t n = EC_get_builtin_curves(NULL, 0);
      EC_builtin_curve *curves = malloc(n * sizeof(EC_builtin_curve));
      EC_get_builtin_curves(curves, n);
      for (size_t i = 0; i < n; i++) BIO_printf(b, "%s\n", OBJ_nid2sn(curves[i].nid));
      free(curves);
    }
  size_t len;
  char *s = porf_crypto_bio_take(b, &len);
  ${list} = porf_bstr_of(s, len);
  free(s);
}`;
  const names = new Map();
  for (const name of list.split('\n').slice(0, -1)) names.set(name.toLowerCase(), kind === 1 ? name.toLowerCase() : name);
  return [ ...names.values() ].sort();
};

export const getHashes = () => nativeNames(0);

export const getFips = () => 0;
export const getCiphers = () => nativeNames(1);
export const getCurves = () => nativeNames(2);

const cipherModes = { 0: 'stream', 1: 'ecb', 2: 'cbc', 3: 'cfb', 4: 'ofb', 5: 'ctr', 6: 'gcm', 7: 'ccm', 65537: 'xts', 65538: 'wrap', 65539: 'ocb' };

export const getCipherInfo = (nameOrNid, options) => {
  if (typeof nameOrNid !== 'string') validateInt32(nameOrNid, 'nameOrNid');
  if (options !== undefined) validateObject(options, 'options');
  const keyLength = options?.keyLength ?? -1, ivLength = options?.ivLength ?? -1;
  if (keyLength !== -1) validateInt32(keyLength, 'options.keyLength', 0);
  if (ivLength !== -1) validateInt32(ivLength, 'options.ivLength', 0);
  const byName = typeof nameOrNid === 'string' ? 1 : 0;
  let name, nid = 0, modeId = 0, keyLen = 0, ivLen = 0, blockSize = 0, ok = 0;
  Porffor.c`{
  char *s = porf_jv_val(${byName}) ? porf_node_bytes(${nameOrNid}, NULL) : NULL;
  const EVP_CIPHER *cipher = s ? EVP_get_cipherbyname(s) : EVP_get_cipherbynid((i32)porf_jv_val(${nameOrNid}));
  free(s);
  if (cipher) {
    const i32 kl = (i32)porf_jv_val(${keyLength}), il = (i32)porf_jv_val(${ivLength});
    ${modeId} = EVP_CIPHER_get_mode(cipher);
    ${keyLen} = EVP_CIPHER_get_key_length(cipher);
    ${ivLen} = EVP_CIPHER_get_iv_length(cipher);
    ${ok} = 1;
    if (kl >= 0 || il >= 0) {
      // ccm ivs are 7 to 13 bytes
      EVP_CIPHER_CTX *c = EVP_CIPHER_CTX_new();
      ${ok} = EVP_CipherInit_ex(c, cipher, NULL, NULL, NULL, 1) > 0;
      if (${ok} && kl >= 0) ${ok} = EVP_CIPHER_CTX_set_key_length(c, kl) > 0;
      if (${ok} && il >= 0) {
        if (${modeId} == EVP_CIPH_CCM_MODE) ${ok} = il >= 7 && il <= 13;
          else if (${modeId} == EVP_CIPH_GCM_MODE || ${modeId} == EVP_CIPH_OCB_MODE) ${ok} = EVP_CIPHER_CTX_ctrl(c, EVP_CTRL_AEAD_SET_IVLEN, il, NULL) > 0;
          else ${ok} = il == ${ivLen};
      }
      if (kl >= 0) ${keyLen} = kl;
      if (il >= 0) ${ivLen} = il;
      EVP_CIPHER_CTX_free(c);
      ERR_clear_error();
    }
    const char *sn = OBJ_nid2sn(EVP_CIPHER_get_nid(cipher));
    ${name} = porf_bstr_of(sn, strlen(sn));
    ${nid} = EVP_CIPHER_get_nid(cipher);
    ${blockSize} = EVP_CIPHER_get_block_size(cipher);
  }
}`;
  if (ok === 0) return undefined;
  const mode = cipherModes[modeId];
  return { __proto__: null, mode, name: name.toLowerCase(), nid, keyLength: keyLen, blockSize: mode === 'stream' ? undefined : blockSize, ivLength: ivLen === 0 ? undefined : ivLen };
};

const fillRandom = view => {
  Porffor.c`if (RAND_bytes_ex(NULL, (unsigned char*)porf_crypto_in(${view}), porf_crypto_len(${view}), 0) <= 0) abort();`;
  return view;
};

const randomView = (buf, offset = 0, size) => {
  if (!isBufferSource(buf)) throw errInvalidArgType('buf', [ 'ArrayBuffer', 'ArrayBufferView' ], buf);
  const bytes = viewOf(buf), element = buf.BYTES_PER_ELEMENT ?? 1;
  validateUint32(offset, 'offset');
  const start = offset * element, end = size === undefined ? bytes.length : start + size * element;
  if (start > bytes.length) throw errOutOfRange('offset', `>= 0 && <= ${bytes.length}`, start);
  if (end > bytes.length) throw errOutOfRange('size + offset', `<= ${bytes.length}`, end);
  return bytes.subarray(start, end);
};

export const randomFillSync = (buf, offset = 0, size) => {
  fillRandom(randomView(buf, offset, size));
  return buf;
};

export const randomFill = (buf, offset, size, callback) => {
  if (typeof offset === 'function') {
    callback = offset;
    offset = 0;
  } else if (typeof size === 'function') {
    callback = size;
    size = undefined;
  }
  validateFunction(callback, 'callback');
  const view = randomView(buf, offset, size);
  randomBytes(view.length, (err, bytes) => {
    if (err) return callback(err);
    view.set(bytes);
    callback(null, buf);
  });
};

const randomBytesSync = size => {
  validateUint32(size, 'size');
  return fillRandom(Buffer.alloc(size));
};

export const randomBytes = (size, callback) => {
  if (callback === undefined) return randomBytesSync(size);
  validateUint32(size, 'size');
  validateFunction(callback, 'callback');
  let job = 0;
  Porffor.c`{
  porf_crypto_job *j = calloc(1, sizeof(*j));
  j->len = (size_t)porf_jv_val(${size});
  ${job} = (f64)(u64)j;
}`;
  runJob(job, callback, queueWork);
};

const RAND_MAX = 0xffffffffffff;

export const randomInt = (min, max, callback) => {
  if (max === undefined || typeof max === 'function') {
    callback = max;
    max = min;
    min = 0;
  }
  if (callback !== undefined) validateFunction(callback, 'callback');
  if (!Number.isSafeInteger(min)) throw errInvalidArgType('min', 'a safe integer', min);
  if (!Number.isSafeInteger(max)) throw errInvalidArgType('max', 'a safe integer', max);
  if (max <= min) throw errOutOfRange('max', `greater than the value of "min" (${min})`, max);
  const range = max - min;
  if (range > RAND_MAX) throw errOutOfRange('max - min', `<= ${RAND_MAX}`, range);
  // rejection sampling keeps every value equally likely
  const limit = RAND_MAX - RAND_MAX % range, b = Buffer.alloc(6);
  let x;
  do x = fillRandom(b).readUIntBE(0, 6);
  while (x >= limit);
  if (callback === undefined) return min + x % range;
  nextTick(callback, undefined, min + x % range);
};

const formatUUID = b => {
  let out = '';
  for (let i = 0; i < 16; i++) out += (i === 4 || i === 6 || i === 8 || i === 10 ? '-' : '') + (b[i] < 16 ? '0' : '') + b[i].toString(16);
  return out;
};

export const randomUUID = () => {
  const b = fillRandom(new Uint8Array(16));
  b[6] = b[6] & 0x0f | 0x40;
  b[8] = b[8] & 0x3f | 0x80;
  return formatUUID(b);
};

// unix ms in the first 6 bytes
export const randomUUIDv7 = options => {
  if (options !== undefined) validateObject(options, 'options');
  const b = fillRandom(new Uint8Array(16));
  const now = Date.now();
  for (let i = 0; i < 6; i++) b[i] = Math.floor(now / 2 ** (40 - i * 8)) & 0xff;
  b[6] = b[6] & 0x0f | 0x70;
  b[8] = b[8] & 0x3f | 0x80;
  return formatUUID(b);
};

export const getRandomValues = array => {
  if (!ArrayBuffer.isView(array) || array instanceof DataView || array instanceof Float32Array || array instanceof Float64Array) {
    throw new DOMException('The data argument must be an integer-type TypedArray', 'TypeMismatchError');
  }
  if (array.byteLength > 65536) throw new DOMException('The requested length exceeds 65,536 bytes', 'QuotaExceededError');
  fillRandom(viewOf(array));
  return array;
};

export const timingSafeEqual = (buf1, buf2) => {
  if (!isBufferSource(buf1)) throw errInvalidArgType('buf1', [ 'ArrayBuffer', 'Buffer', 'TypedArray', 'DataView' ], buf1);
  if (!isBufferSource(buf2)) throw errInvalidArgType('buf2', [ 'ArrayBuffer', 'Buffer', 'TypedArray', 'DataView' ], buf2);
  if (buf1.byteLength !== buf2.byteLength) throw codedError(RangeError, 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH', 'Input buffers must have the same byte length');
  const a = viewOf(buf1), b = viewOf(buf2);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
};

const derivePbkdf2 = (password, salt, iterations, keylen, digest, callback, queue) => {
  password = bytesOf(password, 'password');
  salt = bytesOf(salt, 'salt');
  validateInt32(iterations, 'iterations', 1);
  validateInt32(keylen, 'keylen', 0);
  validateString(digest, 'digest');
  let job = 0;
  Porffor.c`{
  EVP_MD *md = porf_crypto_md(${digest});
  if (md) {
    u32 iter = (u32)porf_jv_val(${iterations});
    OSSL_PARAM params[] = {
      OSSL_PARAM_construct_utf8_string(OSSL_KDF_PARAM_DIGEST, (char*)EVP_MD_get0_name(md), 0),
      porf_crypto_octets(OSSL_KDF_PARAM_PASSWORD, ${password}),
      porf_crypto_octets(OSSL_KDF_PARAM_SALT, ${salt}),
      OSSL_PARAM_construct_uint32(OSSL_KDF_PARAM_ITER, &iter),
      OSSL_PARAM_construct_end()
    };
    ${job} = (f64)(u64)porf_crypto_kdf("PBKDF2", params, (size_t)porf_jv_val(${keylen}));
    EVP_MD_free(md);
  }
}`;
  if (!job) throw errInvalidDigest(digest);
  return runJob(job, callback, queue);
};

export const pbkdf2Sync = (password, salt, iterations, keylen, digest) => derivePbkdf2(password, salt, iterations, keylen, digest);

export const pbkdf2 = (password, salt, iterations, keylen, digest, callback) => {
  validateFunction(callback, 'callback');
  derivePbkdf2(password, salt, iterations, keylen, digest, callback, queueWork);
};

const deriveHkdf = (digest, ikm, salt, info, keylen, callback, queue) => {
  validateString(digest, 'digest');
  ikm = keyObjects.has(ikm) ? secretBytes(ikm) : bytesOf(ikm, 'ikm');
  salt = bytesOf(salt, 'salt');
  info = bytesOf(info, 'info');
  validateInteger(keylen, 'length', 0);
  if (info.byteLength > 1024) throw errOutOfRange('info', 'must not contain more than 1024 bytes', info.byteLength);
  let job = 0;
  Porffor.c`{
  EVP_MD *md = porf_crypto_md(${digest});
  if (md) {
    OSSL_PARAM params[] = {
      OSSL_PARAM_construct_utf8_string(OSSL_KDF_PARAM_DIGEST, (char*)EVP_MD_get0_name(md), 0),
      porf_crypto_octets(OSSL_KDF_PARAM_KEY, ${ikm}),
      porf_crypto_octets(OSSL_KDF_PARAM_SALT, ${salt}),
      porf_crypto_octets(OSSL_KDF_PARAM_INFO, ${info}),
      OSSL_PARAM_construct_end()
    };
    ${job} = porf_jv_val(${keylen}) > 255 * EVP_MD_get_size(md) ? -1 : (f64)(u64)porf_crypto_kdf("HKDF", params, (size_t)porf_jv_val(${keylen}));
    EVP_MD_free(md);
  }
}`;
  if (!job) throw errInvalidDigest(digest);
  if (job === -1) throw codedError(RangeError, 'ERR_CRYPTO_INVALID_KEYLEN', 'Invalid key length');
  return runJob(job, callback, queue, out => out.buffer);
};

export const hkdfSync = (digest, ikm, salt, info, keylen) => deriveHkdf(digest, ikm, salt, info, keylen);

export const hkdf = (digest, ikm, salt, info, keylen, callback) => {
  validateFunction(callback, 'callback');
  deriveHkdf(digest, ikm, salt, info, keylen, callback, queueWork);
};

const scryptParam = (options, name, alias, fallback) => {
  if (options?.[name] !== undefined && options[alias] !== undefined) throw codedError(TypeError, 'ERR_INCOMPATIBLE_OPTION_PAIR', `Option "${name}" cannot be used in combination with option "${alias}"`);
  const value = options?.[name] ?? options?.[alias] ?? fallback;
  validateUint32(value, name);
  return value;
};

const deriveScrypt = (password, salt, keylen, options, callback, queue) => {
  password = bytesOf(password, 'password');
  salt = bytesOf(salt, 'salt');
  validateInt32(keylen, 'keylen', 0);
  const cost = scryptParam(options, 'N', 'cost', 16384), blockSize = scryptParam(options, 'r', 'blockSize', 8);
  const parallelization = scryptParam(options, 'p', 'parallelization', 1);
  const maxmem = options?.maxmem ?? 32 << 20;
  validateInteger(maxmem, 'maxmem', 0);
  let job = 0, reason = '';
  Porffor.c`{
  u64 n = (u64)porf_jv_val(${cost}), mem = (u64)porf_jv_val(${maxmem});
  u32 r = (u32)porf_jv_val(${blockSize}), p = (u32)porf_jv_val(${parallelization});
  if (!mem) mem = 32 << 20;
  if (EVP_PBE_scrypt(NULL, 0, NULL, 0, n, r, p, mem, NULL, 0) == 1) {
    OSSL_PARAM params[] = {
      porf_crypto_octets(OSSL_KDF_PARAM_PASSWORD, ${password}),
      porf_crypto_octets(OSSL_KDF_PARAM_SALT, ${salt}),
      OSSL_PARAM_construct_uint64(OSSL_KDF_PARAM_SCRYPT_N, &n),
      OSSL_PARAM_construct_uint32(OSSL_KDF_PARAM_SCRYPT_R, &r),
      OSSL_PARAM_construct_uint32(OSSL_KDF_PARAM_SCRYPT_P, &p),
      OSSL_PARAM_construct_uint64(OSSL_KDF_PARAM_SCRYPT_MAXMEM, &mem),
      OSSL_PARAM_construct_end()
    };
    ${job} = (f64)(u64)porf_crypto_kdf("SCRYPT", params, (size_t)porf_jv_val(${keylen}));
  } else {
    const unsigned long e = ERR_get_error();
    if (e) {
      char buf[256];
      ERR_error_string_n(e, buf, sizeof(buf));
      ${reason} = porf_bstr_of(buf, strlen(buf));
    }
    ERR_clear_error();
  }
}`;
  if (!job) throw codedError(RangeError, 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS', `Invalid scrypt params${reason ? `: ${reason}` : ''}`);
  return runJob(job, callback, queue);
};

export const scryptSync = (password, salt, keylen, options) => deriveScrypt(password, salt, keylen, options);

export const scrypt = (password, salt, keylen, options, callback) => {
  if (typeof options === 'function') {
    callback = options;
    options = undefined;
  }
  validateFunction(callback, 'callback');
  deriveScrypt(password, salt, keylen, options, callback, queueWork);
};

// big-endian bytes
const bigBytes = (value, name) => {
  if (typeof value !== 'bigint') {
    if (!isBufferSource(value)) throw errInvalidArgType(name, [ 'bigint', 'ArrayBuffer', 'TypedArray', 'Buffer', 'DataView' ], value);
    return viewOf(value);
  }
  if (value < 0n) throw errOutOfRange(name, '>= 0', value);
  const hex = value.toString(16);
  return Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex');
};

const testPrime = (candidate, options, callback, queue) => {
  candidate = bigBytes(candidate, 'candidate');
  if (options !== undefined) validateObject(options, 'options');
  let job = 0;
  Porffor.c`{
  porf_crypto_job *j = calloc(1, sizeof(*j));
  j->result = -1;
  j->candidate = BN_bin2bn(porf_crypto_in(${candidate}), (i32)porf_crypto_len(${candidate}), NULL);
  ${job} = (f64)(u64)j;
}`;
  return runJob(job, callback, queue);
};

export const checkPrimeSync = (candidate, options) => testPrime(candidate, options);

export const checkPrime = (candidate, options, callback) => {
  if (typeof options === 'function') {
    callback = options;
    options = undefined;
  }
  validateFunction(callback, 'callback');
  testPrime(candidate, options, (err, prime) => callback(err ?? undefined, prime), queueWork);
};

const makePrime = (size, options = {}, callback, queue) => {
  validateInt32(size, 'size', 1);
  validateObject(options, 'options');
  const { safe = false, bigint = false } = options;
  if (typeof safe !== 'boolean') throw errInvalidArgType('options.safe', 'boolean', safe);
  if (typeof bigint !== 'boolean') throw errInvalidArgType('options.bigint', 'boolean', bigint);
  const add = options.add === undefined ? undefined : bigBytes(options.add, 'options.add'), rem = options.rem === undefined ? undefined : bigBytes(options.rem, 'options.rem');
  let job = 0;
  Porffor.c`{
  BIGNUM *a = porf_jv_type(${add}) == 0 ? NULL : BN_bin2bn(porf_crypto_in(${add}), (i32)porf_crypto_len(${add}), NULL);
  BIGNUM *r = porf_jv_type(${rem}) == 0 ? NULL : BN_bin2bn(porf_crypto_in(${rem}), (i32)porf_crypto_len(${rem}), NULL);
  const i32 bits = (i32)porf_jv_val(${size});
  if (a && BN_num_bits(a) > bits) ${job} = -1;
    else if (a && r && BN_cmp(a, r) != 1) ${job} = -2;
    else {
      porf_crypto_job *j = calloc(1, sizeof(*j));
      j->bits = bits;
      j->safe = porf_jv_val(${safe}) != 0;
      j->add = a;
      j->rem = r;
      ${job} = (f64)(u64)j;
    }
  if (${job} < 0) {
    BN_free(a);
    BN_free(r);
  }
}`;
  if (job === -1) throw codedError(RangeError, 'ERR_OUT_OF_RANGE', 'invalid options.add');
  if (job === -2) throw codedError(RangeError, 'ERR_OUT_OF_RANGE', 'invalid options.rem');
  return runJob(job, callback, queue, prime => bigint ? BigInt('0x' + prime.toString('hex')) : prime.buffer);
};

export const generatePrimeSync = (size, options = {}) => makePrime(size, options);

export const generatePrime = (size, options, callback) => {
  if (typeof options === 'function') {
    callback = options;
    options = undefined;
  }
  validateFunction(callback, 'callback');
  makePrime(size, options, (err, prime) => callback(err ?? undefined, prime), queueWork);
};

// [ der, private ] of a pem/der key or pem certificate, 0 when invalid, -1 when it needs a passphrase
const nativeDecode = (data, priv, passphrase) => {
  let status = 0, p = 0, n = 0;
  Porffor.c`{
  EVP_PKEY *k = NULL;
  i32 needed = 0;
  for (i32 attempt = 0; attempt < (porf_jv_val(${priv}) ? 1 : 2) && !k && !needed; attempt++) {
    const unsigned char *in = porf_crypto_in(${data});
    size_t len = porf_crypto_len(${data});
    OSSL_DECODER_CTX *d = OSSL_DECODER_CTX_new_for_pkey(&k, NULL, NULL, NULL, attempt == 0 ? EVP_PKEY_KEYPAIR : EVP_PKEY_PUBLIC_KEY, NULL, NULL);
    if (porf_jv_type(${passphrase}) != 0) OSSL_DECODER_CTX_set_passphrase(d, porf_crypto_in(${passphrase}), porf_crypto_len(${passphrase}));
      else OSSL_DECODER_CTX_set_pem_password_cb(d, porf_crypto_passphrase_cb, &needed);
    if (OSSL_DECODER_from_data(d, &in, &len) && k) ${status} = attempt == 0 ? 1 : 2;
    OSSL_DECODER_CTX_free(d);
  }
  if (!k && !needed && !porf_jv_val(${priv})) {
    BIO *b = BIO_new_mem_buf(porf_crypto_in(${data}), (i32)porf_crypto_len(${data}));
    X509 *cert = PEM_read_bio_X509(b, NULL, NULL, NULL);
    BIO_free(b);
    if (cert) {
      k = X509_get_pubkey(cert);
      ${status} = 2;
      X509_free(cert);
    }
  }
  if (k) {
    size_t len = 0;
    ${p} = (f64)(u64)porf_crypto_key_der(k, ${status} == 1, &len);
    ${n} = len;
    EVP_PKEY_free(k);
    ERR_clear_error();
  } else if (needed) ${status} = -1;
}`;
  return status > 0 ? [ take(p, n), status === 1 ] : status;
};

const knownCipher = name => {
  let known = 0;
  Porffor.c`{
  char *c = porf_node_bytes(${name}, NULL);
  ${known} = EVP_get_cipherbyname(c) != NULL;
  free(c);
}`;
  return known === 1;
};

const nativeEncode = (der, priv, pem, structure, cipher, passphrase) => {
  let p = 0, n = 0;
  Porffor.c`{
  EVP_PKEY *k = porf_crypto_key(${der}, (i32)porf_jv_val(${priv}));
  char *st = porf_node_bytes(${structure}, NULL), *c = porf_jv_type(${cipher}) == 0 ? NULL : porf_node_bytes(${cipher}, NULL);
  OSSL_ENCODER_CTX *e = OSSL_ENCODER_CTX_new_for_pkey(k, porf_jv_val(${priv}) ? EVP_PKEY_KEYPAIR : EVP_PKEY_PUBLIC_KEY, porf_jv_val(${pem}) ? "PEM" : "DER", st, NULL);
  if (c) {
    OSSL_ENCODER_CTX_set_cipher(e, c, NULL);
    OSSL_ENCODER_CTX_set_passphrase(e, porf_crypto_in(${passphrase}), porf_crypto_len(${passphrase}));
  }
  unsigned char *data = NULL;
  size_t len = 0;
  if (OSSL_ENCODER_CTX_get_num_encoders(e) > 0 && OSSL_ENCODER_to_data(e, &data, &len)) {
    ${p} = (f64)(u64)memcpy(malloc(len), data, len);
    ${n} = len;
  }
  OPENSSL_free(data);
  OSSL_ENCODER_CTX_free(e);
  EVP_PKEY_free(k);
  free(st);
  free(c);
}`;
  return take(p, n);
};

const nativePublicDer = der => {
  let p = 0, n = 0;
  Porffor.c`{
  EVP_PKEY *k = porf_crypto_key(${der}, 1);
  size_t len = 0;
  ${p} = (f64)(u64)porf_crypto_key_der(k, 0, &len);
  ${n} = len;
  EVP_PKEY_free(k);
}`;
  return take(p, n);
};

const nativeKeyInfo = (der, priv) => {
  let type, bits = 0, curve;
  Porffor.c`{
  EVP_PKEY *k = porf_crypto_key(${der}, (i32)porf_jv_val(${priv}));
  const char *t = EVP_PKEY_get0_type_name(k);
  ${type} = porf_bstr_of(t, strlen(t));
  ${bits} = EVP_PKEY_get_bits(k);
  char group[80];
  if (EVP_PKEY_get_utf8_string_param(k, OSSL_PKEY_PARAM_GROUP_NAME, group, sizeof(group), NULL)) ${curve} = porf_bstr_of(group, strlen(group));
  ERR_clear_error();
  EVP_PKEY_free(k);
}`;
  return { type: type.toLowerCase(), bits, curve };
};

const kBn = 0, kOctets = 1, kRawPublic = 2, kRawPrivate = 3;

// a bignum (padded to pad bytes) or octet string param, or the raw public/private key; null when missing
const keyBytes = (handle, kind, param = '', pad = 0) => {
  let p = 0, n = 0;
  const der = handle.data, priv = handle.type === 'private' ? 1 : 0;
  Porffor.c`{
  EVP_PKEY *k = porf_crypto_key(${der}, (i32)porf_jv_val(${priv}));
  char *name = porf_node_bytes(${param}, NULL);
  const i32 w = (i32)porf_jv_val(${kind});
  BIGNUM *bn = NULL;
  size_t len = 0;
  unsigned char *out = NULL;
  if (w == 0 && EVP_PKEY_get_bn_param(k, name, &bn)) {
    len = porf_jv_val(${pad}) > 0 ? (size_t)porf_jv_val(${pad}) : (size_t)BN_num_bytes(bn);
    out = malloc(len + 1);
    BN_bn2binpad(bn, out, (i32)len);
  } else if (w == 1 ? EVP_PKEY_get_octet_string_param(k, name, NULL, 0, &len) : w == 2 ? EVP_PKEY_get_raw_public_key(k, NULL, &len) : w == 3 && EVP_PKEY_get_raw_private_key(k, NULL, &len)) {
    out = malloc(len + 1);
    if (w == 1) EVP_PKEY_get_octet_string_param(k, name, out, len, &len);
      else if (w == 2) EVP_PKEY_get_raw_public_key(k, out, &len);
      else EVP_PKEY_get_raw_private_key(k, out, &len);
  }
  ${p} = (f64)(u64)out;
  ${n} = len;
  BN_free(bn);
  ERR_clear_error();
  EVP_PKEY_free(k);
  free(name);
}`;
  return take(p, n);
};

// an rsa key from its jwk components, private when d is given; der, null when invalid
const rsaKey = (n, e, d, p, q, dp, dq, qi) => {
  let out = 0, length = 0;
  Porffor.c`{
  const char *names[] = { "n", "e", "d", "rsa-factor1", "rsa-factor2", "rsa-exponent1", "rsa-exponent2", "rsa-coefficient1" };
  const jsval values[] = { ${n}, ${e}, ${d}, ${p}, ${q}, ${dp}, ${dq}, ${qi} };
  OSSL_PARAM_BLD *bld = OSSL_PARAM_BLD_new();
  BIGNUM *bns[8] = { 0 };
  for (i32 i = 0; i < 8; i++) if (porf_jv_type(values[i]) != 0) {
    bns[i] = BN_bin2bn(porf_crypto_in(values[i]), (i32)porf_crypto_len(values[i]), NULL);
    OSSL_PARAM_BLD_push_BN(bld, names[i], bns[i]);
  }
  size_t len = 0;
  ${out} = (f64)(u64)porf_crypto_fromdata("RSA", porf_jv_type(${d}) != 0, bld, &len);
  ${length} = len;
  for (i32 i = 0; i < 8; i++) BN_free(bns[i]);
}`;
  return take(out, length);
};

// an ec key from its uncompressed point, private when the scalar is given
const ecKey = (curve, point, scalar) => {
  let out = 0, length = 0;
  Porffor.c`{
  OSSL_PARAM_BLD *bld = OSSL_PARAM_BLD_new();
  char *group = porf_node_bytes(${curve}, NULL);
  BIGNUM *priv = porf_jv_type(${scalar}) != 0 ? BN_bin2bn(porf_crypto_in(${scalar}), (i32)porf_crypto_len(${scalar}), NULL) : NULL;
  OSSL_PARAM_BLD_push_utf8_string(bld, OSSL_PKEY_PARAM_GROUP_NAME, group, 0);
  OSSL_PARAM_BLD_push_octet_string(bld, OSSL_PKEY_PARAM_PUB_KEY, porf_crypto_in(${point}), porf_crypto_len(${point}));
  if (priv) OSSL_PARAM_BLD_push_BN(bld, OSSL_PKEY_PARAM_PRIV_KEY, priv);
  size_t len = 0;
  ${out} = (f64)(u64)porf_crypto_fromdata("EC", priv != NULL, bld, &len);
  ${length} = len;
  BN_free(priv);
  free(group);
}`;
  return take(out, length);
};

// an ed25519/x25519 (or 448) key from its raw bytes
const rawKey = (type, data, priv) => {
  let p = 0, n = 0;
  Porffor.c`{
  char *t = porf_node_bytes(${type}, NULL);
  EVP_PKEY *k = porf_jv_val(${priv}) ? EVP_PKEY_new_raw_private_key_ex(NULL, t, NULL, porf_crypto_in(${data}), porf_crypto_len(${data}))
    : EVP_PKEY_new_raw_public_key_ex(NULL, t, NULL, porf_crypto_in(${data}), porf_crypto_len(${data}));
  size_t len = 0;
  ${p} = (f64)(u64)(k ? porf_crypto_key_der(k, (i32)porf_jv_val(${priv}), &len) : NULL);
  ${n} = len;
  ERR_clear_error();
  EVP_PKEY_free(k);
  free(t);
}`;
  return take(p, n);
};

const keyInfo = handle => handle.info ??= nativeKeyInfo(handle.data, handle.type === 'private' ? 1 : 0);

const structures = { spki: 'SubjectPublicKeyInfo', pkcs8: 'PrivateKeyInfo', pkcs1: 'type-specific', sec1: 'type-specific' };

// a key object's handle: its type and data, the secret bytes or der of an asymmetric key
const keyObjects = new WeakMap();

export const KeyObject = /*@__PURE__*/ tagged(class KeyObject {
  constructor(type, handle) {
    if (type !== 'secret' && type !== 'public' && type !== 'private') throw errInvalidArgValue('type', type);
    throw errInvalidArgType('handle', 'object', handle);
  }

  get type() {
    return keyObjects.get(this).type;
  }

  get symmetricKeySize() {
    const handle = keyObjects.get(this);
    return handle.type === 'secret' ? handle.data.byteLength : undefined;
  }

  get asymmetricKeyType() {
    const handle = keyObjects.get(this);
    return handle.type === 'secret' ? undefined : keyInfo(handle).type;
  }

  get asymmetricKeyDetails() {
    const handle = keyObjects.get(this);
    if (handle.type === 'secret') return undefined;
    const { type, bits, curve } = keyInfo(handle);
    if (type === 'rsa' || type === 'rsa-pss') return { modulusLength: bits, publicExponent: BigInt(`0x${keyBytes(handle, kBn, 'e').toString('hex')}`) };
    if (type === 'ec') return { namedCurve: curve };
    return {};
  }

  equals(otherKeyObject) {
    const a = keyObjects.get(this), b = keyObjects.get(otherKeyObject);
    if (!b) throw errInvalidArgType('otherKeyObject', 'KeyObject', otherKeyObject);
    return a.type === b.type && Buffer.compare(a.data, b.data) === 0;
  }

  export(options) {
    const handle = keyObjects.get(this);
    if (options?.format === 'jwk') return exportJwk(handle);
    if (handle.type === 'secret') return Buffer.from(handle.data);
    validateObject(options, 'options');
    const { format, type, cipher, passphrase } = options;
    if (format !== 'pem' && format !== 'der') throw errInvalidArgValue('options.format', format);
    if (!(handle.type === 'public' ? [ 'spki', 'pkcs1' ] : [ 'pkcs8', 'pkcs1', 'sec1' ]).includes(type)) throw errInvalidArgValue('options.type', type);
    if (cipher != null && passphrase == null) throw errInvalidArgValue('options.passphrase', passphrase);
    if (cipher != null && !knownCipher(cipher)) throw codedError(Error, 'ERR_CRYPTO_UNKNOWN_CIPHER', 'Unknown cipher');
    const structure = cipher != null && type === 'pkcs8' ? 'EncryptedPrivateKeyInfo' : structures[type];
    const out = nativeEncode(handle.data, handle.type === 'private' ? 1 : 0, format === 'pem' ? 1 : 0, structure, cipher ?? undefined,
      passphrase === undefined ? undefined : bytesOf(passphrase, 'options.passphrase'));
    if (!out) throw osslError(`Failed to encode ${handle.type} key`);
    return format === 'pem' ? out.toString() : out;
  }
}, 'KeyObject');

const keyObject = (type, data) => {
  const out = Object.create(KeyObject.prototype);
  keyObjects.set(out, { type, data });
  return out;
};

const jwkCurves = { prime256v1: 'P-256', secp384r1: 'P-384', secp521r1: 'P-521', secp256k1: 'secp256k1' };
const okpCurves = { ed25519: 'Ed25519', ed448: 'Ed448', x25519: 'X25519', x448: 'X448' };
const b64u = buf => buf.toString('base64url');

const exportJwk = handle => {
  if (handle.type === 'secret') return { kty: 'oct', k: Buffer.from(handle.data).toString('base64url') };
  const { type, bits, curve } = keyInfo(handle), priv = handle.type === 'private';
  if (type === 'rsa') {
    const out = { kty: 'RSA', n: b64u(keyBytes(handle, kBn, 'n')), e: b64u(keyBytes(handle, kBn, 'e')) };
    if (priv) {
      out.d = b64u(keyBytes(handle, kBn, 'd'));
      out.p = b64u(keyBytes(handle, kBn, 'rsa-factor1'));
      out.q = b64u(keyBytes(handle, kBn, 'rsa-factor2'));
      out.dp = b64u(keyBytes(handle, kBn, 'rsa-exponent1'));
      out.dq = b64u(keyBytes(handle, kBn, 'rsa-exponent2'));
      out.qi = b64u(keyBytes(handle, kBn, 'rsa-coefficient1'));
    }
    return out;
  }
  if (type === 'ec') {
    if (!jwkCurves[curve]) throw codedError(Error, 'ERR_CRYPTO_JWK_UNSUPPORTED_CURVE', `Unsupported JWK EC curve: ${curve}.`);
    const size = (bits + 7) >> 3;
    const out = { kty: 'EC', x: b64u(keyBytes(handle, kBn, 'qx', size)), y: b64u(keyBytes(handle, kBn, 'qy', size)), crv: jwkCurves[curve] };
    if (priv) out.d = b64u(keyBytes(handle, kBn, 'priv', size));
    return out;
  }
  if (okpCurves[type]) {
    const out = { kty: 'OKP', crv: okpCurves[type], x: b64u(keyBytes(handle, kRawPublic)) };
    if (priv) out.d = b64u(keyBytes(handle, kRawPrivate));
    return out;
  }
  throw codedError(Error, 'ERR_CRYPTO_JWK_UNSUPPORTED_KEY_TYPE', 'Unsupported JWK Key Type.');
};

// a jwk coordinate is an integer: any big-endian length that fits the field
const coordinate = (b64, size) => {
  const bytes = Buffer.from(b64, 'base64url'), out = Buffer.alloc(size);
  let start = 0;
  while (start < bytes.length && bytes[start] === 0) start++;
  if (bytes.length - start > size) return null;
  out.set(bytes.subarray(start), size - (bytes.length - start));
  return out;
};

const importJwk = jwk => {
  const fromB64u = s => typeof s === 'string' ? Buffer.from(s, 'base64url') : undefined;
  const priv = jwk.d !== undefined;
  let der;
  if (jwk.kty === 'RSA') {
    der = rsaKey(fromB64u(jwk.n), fromB64u(jwk.e), ...(priv ? [ jwk.d, jwk.p, jwk.q, jwk.dp, jwk.dq, jwk.qi ].map(fromB64u) : []));
  } else if (jwk.kty === 'EC') {
    const curve = Object.keys(jwkCurves).find(x => jwkCurves[x] === jwk.crv);
    if (!curve) throw codedError(TypeError, 'ERR_CRYPTO_INVALID_CURVE', 'Invalid EC curve name');
    const size = { 'P-256': 32, 'P-384': 48, 'P-521': 66, secp256k1: 32 }[jwk.crv];
    const x = coordinate(jwk.x, size), y = coordinate(jwk.y, size);
    if (x && y) der = ecKey(curve, Buffer.concat([ Buffer.from([ 4 ]), x, y ]), fromB64u(jwk.d));
  } else if (jwk.kty === 'OKP') {
    const type = Object.keys(okpCurves).find(x => okpCurves[x] === jwk.crv);
    if (type) der = rawKey(type.toUpperCase(), fromB64u(priv ? jwk.d : jwk.x), priv ? 1 : 0);
  } else throw codedError(TypeError, 'ERR_CRYPTO_INVALID_JWK', 'Invalid JWK format');
  if (!der) throw codedError(TypeError, 'ERR_CRYPTO_INVALID_JWK', `Invalid JWK ${jwk.kty} key`);
  return { type: priv ? 'private' : 'public', data: der };
};

// the handle of a key argument: a KeyObject, pem or der data, or { key, format, passphrase, encoding }
const keyHandle = (key, priv) => {
  if (keyObjects.has(key)) return keyObjects.get(key);
  if (key !== null && typeof key === 'object' && !isBufferSource(key)) {
    if (keyObjects.has(key.key)) return keyObjects.get(key.key);
    if (key.format === 'jwk') {
      validateObject(key.key, 'key.key');
      return importJwk(key.key);
    }
    return decodeKey(bytesOf(key.key, 'key.key', key.encoding), priv, key.passphrase);
  }
  return decodeKey(bytesOf(key, 'key'), priv);
};

const decodeKey = (data, priv, passphrase) => {
  const result = nativeDecode(data, priv ? 1 : 0, passphrase === undefined ? undefined : bytesOf(passphrase, 'passphrase'));
  if (result === -1) throw codedError(TypeError, 'ERR_MISSING_PASSPHRASE', 'Passphrase required for encrypted key');
  if (!result) throw osslError(priv ? 'Failed to read private key' : 'Failed to read asymmetric key');
  return { type: result[1] ? 'private' : 'public', data: result[0] };
};

const privateHandle = key => {
  const handle = keyHandle(key, true);
  if (handle.type !== 'private') throw codedError(TypeError, 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', `Invalid key object type ${handle.type}, expected private.`);
  return handle;
};

// private keys hold their public one
const publicHandle = key => {
  const handle = keyHandle(key, false);
  if (handle.type === 'secret') throw codedError(TypeError, 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', 'Invalid key object type secret, expected private or public.');
  return handle;
};

// secret key bytes from a KeyObject or buffer source
const secretBytes = (key, encoding) => {
  const handle = keyObjects.get(key);
  if (!handle) return bytesOf(key, 'key', encoding);
  if (handle.type !== 'secret') throw codedError(TypeError, 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', `Invalid key object type ${handle.type}, expected secret.`);
  return handle.data;
};

export const createSecretKey = (key, encoding) => keyObject('secret', Buffer.from(bytesOf(key, 'key', encoding)));

export const createPublicKey = key => {
  const handle = publicHandle(key);
  return keyObject('public', handle.type === 'public' ? handle.data : nativePublicDer(handle.data));
};

export const createPrivateKey = key => keyObject('private', privateHandle(key).data);

const nativeKeygen = (type, bits, exponent, curve) => {
  let job = 0;
  Porffor.c`{
  char *t = porf_node_bytes(${type}, NULL), *group = porf_jv_type(${curve}) == 0 ? NULL : porf_node_bytes(${curve}, NULL);
  size_t size = (size_t)porf_jv_val(${bits});
  u64 e = (u64)porf_jv_val(${exponent});
  OSSL_PARAM params[4];
  i32 i = 0;
  if (strcmp(t, "RSA") == 0) {
    params[i++] = OSSL_PARAM_construct_size_t(OSSL_PKEY_PARAM_RSA_BITS, &size);
    params[i++] = OSSL_PARAM_construct_uint64(OSSL_PKEY_PARAM_RSA_E, &e);
  }
  if (group) params[i++] = OSSL_PARAM_construct_utf8_string(OSSL_PKEY_PARAM_GROUP_NAME, group, 0);
  params[i] = OSSL_PARAM_construct_end();
  ERR_clear_error();
  EVP_PKEY_CTX *c = EVP_PKEY_CTX_new_from_name(NULL, t, NULL);
  EC_GROUP *ec = group ? EC_GROUP_new_from_params(params, NULL, NULL) : NULL;
  if ((!group || ec) && c && EVP_PKEY_keygen_init(c) > 0 && EVP_PKEY_CTX_set_params(c, params) > 0) {
    porf_crypto_job *j = calloc(1, sizeof(*j));
    j->keygen = c;
    ${job} = (f64)(u64)j;
  } else {
    EVP_PKEY_CTX_free(c);
    if (group) ERR_clear_error();
  }
  EC_GROUP_free(ec);
  free(t);
  free(group);
}`;
  return job;
};

const makeKeyPair = (type, options = {}, callback, queue) => {
  validateString(type, 'type');
  validateObject(options, 'options');
  const { publicKeyEncoding, privateKeyEncoding } = options;
  let job;
  if (type === 'rsa') {
    validateUint32(options.modulusLength, 'options.modulusLength');
    job = nativeKeygen('RSA', options.modulusLength, options.publicExponent ?? 0x10001);
  } else if (type === 'ec') {
    validateString(options.namedCurve, 'options.namedCurve');
    job = nativeKeygen('EC', 0, 0, options.namedCurve);
    if (!job) throw codedError(TypeError, 'ERR_CRYPTO_INVALID_CURVE', 'Invalid EC curve name');
  } else if (okpCurves[type]) job = nativeKeygen(type.toUpperCase(), 0, 0);
    else throw errInvalidArgValue('type', type, 'must be a supported key type');
  if (!job) {
    const err = osslError('Key generation job failed');
    if (callback === undefined) throw err;
    return nextTick(callback, err);
  }
  return runJob(job, callback, queue, der => {
    const publicKey = keyObject('public', nativePublicDer(der)), privateKey = keyObject('private', der);
    return {
      publicKey: publicKeyEncoding ? publicKey.export(publicKeyEncoding) : publicKey,
      privateKey: privateKeyEncoding ? privateKey.export(privateKeyEncoding) : privateKey
    };
  });
};

export const generateKeyPairSync = (type, options = {}) => makeKeyPair(type, options);

export const generateKeyPair = (type, options, callback) => {
  if (typeof options === 'function') {
    callback = options;
    options = undefined;
  }
  validateFunction(callback, 'callback');
  makeKeyPair(type, options, (err, keys) => {
    if (err) return callback(err);
    callback(null, keys.publicKey, keys.privateKey);
  }, queueWork);
};
const customArgs = Symbol.for('nodejs.util.promisify.customArgs');
Object.defineProperty(generateKeyPair, customArgs, { value: [ 'publicKey', 'privateKey' ] });

const keySize = (type, options) => {
  validateString(type, 'type');
  validateObject(options, 'options');
  const { length } = options;
  if (type === 'hmac') validateInteger(length, 'options.length', 8, 2 ** 31 - 1);
    else if (type === 'aes') validateOneOf(length, 'options.length', [ 128, 192, 256 ]);
    else throw errInvalidArgValue('type', type, 'must be a supported key type');
  return Math.floor(length / 8);
};

export const generateKeySync = (type, options) => keyObject('secret', randomBytes(keySize(type, options)));

export const generateKey = (type, options, callback) => {
  validateFunction(callback, 'callback');
  randomBytes(keySize(type, options), (err, bytes) => {
    if (err) return callback(err);
    callback(null, keyObject('secret', bytes));
  });
};

// the last keys used stay parsed
const parsedKeys = new Array(16).fill(null);
let nextParsed = 0;

const parsedKey = handle => {
  if (handle.parsed) return handle.parsed;
  const der = handle.data, priv = handle.type === 'private' ? 1 : 0, oldest = parsedKeys[nextParsed];
  if (oldest) {
    const old = oldest.parsed;
    Porffor.c`EVP_PKEY_free((EVP_PKEY*)(u64)porf_jv_val(${old}));`;
    oldest.parsed = 0;
  }
  parsedKeys[nextParsed] = handle;
  nextParsed = (nextParsed + 1) % parsedKeys.length;
  let key = 0;
  Porffor.c`${key} = (f64)(u64)porf_crypto_key(${der}, (i32)porf_jv_val(${priv}));`;
  return handle.parsed = key;
};

// signs, or verifies when given a signature
const signJob = (handle, digest, hashed, data, signature, options, callback, queue, convert) => {
  const key = parsedKey(handle), copy = callback === undefined ? 0 : 1, [ padding, saltLength ] = signOptions(options);
  let job = 0;
  Porffor.c`{
  EVP_MD *md = porf_jv_type(${digest}) == 0 ? NULL : porf_crypto_md(${digest});
  if (md || porf_jv_type(${digest}) == 0) {
    porf_crypto_job *j = calloc(1, sizeof(*j));
    j->key = (EVP_PKEY*)(u64)porf_jv_val(${key});
    EVP_PKEY_up_ref(j->key);
    j->md = md;
    j->hashed = porf_jv_val(${hashed}) != 0;
    j->padding = porf_jv_type(${padding}) == 0 ? 0 : (i32)porf_jv_val(${padding});
    j->has_salt = porf_jv_type(${saltLength}) != 0;
    if (j->has_salt) j->salt = (i32)porf_jv_val(${saltLength});
    porf_crypto_input(j, ${data}, (i32)porf_jv_val(${copy}));
    if (porf_jv_type(${signature}) != 0) {
      j->result = -1;
      j->sig_len = porf_crypto_len(${signature});
      j->sig = memcpy(malloc(j->sig_len + 1), porf_crypto_in(${signature}), j->sig_len);
    }
    ${job} = (f64)(u64)j;
  }
}`;
  if (!job) throw errInvalidDigest(digest);
  return runJob(job, callback, queue, convert);
};

// der (ec)dsa signature <-> r || s of size bytes each, null when malformed
const convertP1363 = (sig, size, toP1363) => {
  let p = 0, n = 0;
  Porffor.c`{
  const unsigned char *in = porf_crypto_in(${sig});
  const i32 w = (i32)porf_jv_val(${size});
  if (porf_jv_val(${toP1363})) {
    ECDSA_SIG *s = d2i_ECDSA_SIG(NULL, &in, porf_crypto_len(${sig}));
    if (s) {
      unsigned char *out = malloc(w * 2);
      BN_bn2binpad(ECDSA_SIG_get0_r(s), out, w);
      BN_bn2binpad(ECDSA_SIG_get0_s(s), out + w, w);
      ${p} = (f64)(u64)out;
      ${n} = w * 2;
      ECDSA_SIG_free(s);
    }
  } else if (porf_crypto_len(${sig}) == (u32)w * 2) {
    ECDSA_SIG *s = ECDSA_SIG_new();
    ECDSA_SIG_set0(s, BN_bin2bn(in, w, NULL), BN_bin2bn(in + w, w, NULL));
    unsigned char *der = NULL;
    const i32 len = i2d_ECDSA_SIG(s, &der);
    ${p} = (f64)(u64)memcpy(malloc(len), der, len);
    ${n} = len;
    OPENSSL_free(der);
    ECDSA_SIG_free(s);
  }
}`;
  return take(p, n);
};

// ieee-p1363 signatures are only for ec keys, as r and s padded to the curve's size
const p1363Size = (handle, options) => options?.dsaEncoding === 'ieee-p1363' && keyInfo(handle).type === 'ec' ? (keyInfo(handle).bits + 7) >> 3 : 0;

const signOptions = options => {
  if (options === null || typeof options !== 'object' || isBufferSource(options) || keyObjects.has(options)) return [];
  const { padding, saltLength } = options;
  // pss signing salts as much as fits by default
  return [ padding, saltLength ?? (padding === 6 ? -2 : undefined) ];
};

const signData = (algorithm, hashed, data, key, callback, queue) => {
  if (algorithm != null) validateString(algorithm, 'algorithm');
  data = bytesOf(data, 'data');
  const handle = privateHandle(key), size = p1363Size(handle, key);
  return signJob(handle, algorithm ?? undefined, hashed, data, undefined, key, callback, queue, size ? out => convertP1363(out, size, 1) : undefined);
};

export const sign = (algorithm, data, key, callback) => {
  if (callback === undefined) return signData(algorithm, 0, data, key);
  validateFunction(callback, 'callback');
  signData(algorithm, 0, data, key, callback, queueWork);
};

const verifyData = (algorithm, hashed, data, key, signature, callback, queue) => {
  if (algorithm != null) validateString(algorithm, 'algorithm');
  data = bytesOf(data, 'data');
  signature = bytesOf(signature, 'signature');
  const handle = publicHandle(key), size = p1363Size(handle, key);
  if (size) {
    signature = convertP1363(signature, size, 0);
    if (!signature) return callback === undefined ? false : nextTick(callback, null, false);
  }
  return signJob(handle, algorithm ?? undefined, hashed, data, signature, key, callback, queue);
};

export const verify = (algorithm, data, key, signature, callback) => {
  if (callback === undefined) return verifyData(algorithm, 0, data, key, signature);
  validateFunction(callback, 'callback');
  verifyData(algorithm, 0, data, key, signature, callback, queueWork);
};

export class Sign {
  #algorithm;
  #ctx;

  constructor(algorithm) {
    validateString(algorithm, 'algorithm');
    this.#algorithm = algorithm;
    this.#ctx = hashNew(algorithm);
    if (!this.#ctx) throw errInvalidDigest(algorithm);
  }

  // signing or verifying finishes the context
  #digest() {
    const ctx = this.#ctx;
    if (!ctx) throw errNotInitialised();
    this.#ctx = 0;
    return hashFinal(ctx);
  }

  update(data, encoding) {
    if (!this.#ctx) throw errNotInitialised();
    hashUpdate(this.#ctx, bytesOf(data, 'data', encoding));
    return this;
  }

  sign(privateKey, encoding) {
    return encode(signData(this.#algorithm, 1, this.#digest(), privateKey), encoding);
  }

  verify(key, signature, encoding) {
    return verifyData(this.#algorithm, 1, this.#digest(), key, bytesOf(signature, 'signature', encoding));
  }
}

export class Verify extends Sign {}

export const createSign = algorithm => new Sign(algorithm);
export const createVerify = algorithm => new Verify(algorithm);

// der of a pem or der certificate, null when invalid
const x509Parse = data => {
  let p = 0, n = 0;
  Porffor.c`{
  BIO *b = BIO_new_mem_buf(porf_crypto_in(${data}), (i32)porf_crypto_len(${data}));
  X509 *cert = PEM_read_bio_X509(b, NULL, NULL, NULL);
  BIO_free(b);
  if (!cert) {
    const unsigned char *in = porf_crypto_in(${data});
    cert = d2i_X509(NULL, &in, porf_crypto_len(${data}));
  }
  if (cert) {
    unsigned char *der = NULL;
    const i32 len = i2d_X509(cert, &der);
    ${p} = (f64)(u64)memcpy(malloc(len), der, len);
    ${n} = len;
    OPENSSL_free(der);
    X509_free(cert);
  }
}`;
  return take(p, n);
};

// 0 subject, 1 issuer, 2 subjectAltName, 3/4 validFrom/To, 5-7 sha1/256/512 fingerprints, 8 serialNumber, 9 pem, 10 public key der, 11/12 iso validFrom/To
const x509Field = (der, which) => {
  let out, p = 0, n = 0;
  Porffor.c`{
  const unsigned char *in = porf_crypto_in(${der});
  X509 *cert = d2i_X509(NULL, &in, porf_crypto_len(${der}));
  const i32 w = (i32)porf_jv_val(${which});
  BIO *b = BIO_new(BIO_s_mem());
  i32 has = 1;
  if (w <= 1) {
    X509_NAME_print_ex(b, w == 0 ? X509_get_subject_name(cert) : X509_get_issuer_name(cert), 0,
      ASN1_STRFLGS_ESC_2253 | ASN1_STRFLGS_ESC_CTRL | ASN1_STRFLGS_UTF8_CONVERT | XN_FLAG_SEP_MULTILINE | XN_FLAG_FN_SN);
  } else if (w == 2) {
    const i32 index = X509_get_ext_by_NID(cert, NID_subject_alt_name, -1);
    if (index < 0 || !X509V3_EXT_print(b, X509_get_ext(cert, index), 0, 0)) has = 0;
  } else if (w <= 4) ASN1_TIME_print(b, w == 3 ? X509_get0_notBefore(cert) : X509_get0_notAfter(cert));
  else if (w <= 7) {
    unsigned char md[EVP_MAX_MD_SIZE];
    unsigned int len = 0;
    X509_digest(cert, w == 5 ? EVP_sha1() : w == 6 ? EVP_sha256() : EVP_sha512(), md, &len);
    for (unsigned int i = 0; i < len; i++) BIO_printf(b, i + 1 < len ? "%02X:" : "%02X", md[i]);
  } else if (w == 8) {
    BIGNUM *bn = ASN1_INTEGER_to_BN(X509_get0_serialNumber(cert), NULL);
    char *s = BN_bn2hex(bn);
    BIO_puts(b, s);
    OPENSSL_free(s);
    BN_free(bn);
  } else if (w == 9) PEM_write_bio_X509(b, cert);
  else if (w >= 11) {
    struct tm tm;
    ASN1_TIME_to_tm(w == 11 ? X509_get0_notBefore(cert) : X509_get0_notAfter(cert), &tm);
    BIO_printf(b, "%04d-%02d-%02dT%02d:%02d:%02dZ", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec);
  } else {
    size_t len = 0;
    ${p} = (f64)(u64)porf_crypto_key_der(X509_get0_pubkey(cert), 0, &len);
    ${n} = len;
  }
  size_t len;
  char *s = porf_crypto_bio_take(b, &len);
  if (has) ${out} = porf_node_str(s, len);
  free(s);
  X509_free(cert);
  ERR_clear_error();
}`;
  return which === 10 ? take(p, n) : out;
};

// 0 ca, 1 checkHost, 2 checkEmail, 3 checkIP, 4 issued by other, 5 private key matches, 6 signed by key
const x509Check = (der, which, value, other, otherPriv) => {
  let result = 0, matched;
  Porffor.c`{
  const unsigned char *in = porf_crypto_in(${der});
  X509 *cert = d2i_X509(NULL, &in, porf_crypto_len(${der}));
  const i32 w = (i32)porf_jv_val(${which});
  if (w == 0) ${result} = X509_check_ca(cert) == 1;
  else if (w <= 3) {
    char *v = porf_node_bytes(${value}, NULL), *peer = NULL;
    ${result} = (w == 1 ? X509_check_host(cert, v, strlen(v), 0, &peer) : w == 2 ? X509_check_email(cert, v, strlen(v), 0) : X509_check_ip_asc(cert, v, 0)) == 1;
    if (peer) ${matched} = porf_bstr_of(peer, strlen(peer));
    OPENSSL_free(peer);
    free(v);
  } else if (w == 4) {
    const unsigned char *o = porf_crypto_in(${other});
    X509 *issuer = d2i_X509(NULL, &o, porf_crypto_len(${other}));
    ${result} = X509_check_issued(issuer, cert) == X509_V_OK;
    X509_free(issuer);
  } else {
    EVP_PKEY *k = porf_crypto_key(${other}, (i32)porf_jv_val(${otherPriv}));
    ${result} = w == 5 ? X509_check_private_key(cert, k) == 1 : X509_verify(cert, k) > 0;
    EVP_PKEY_free(k);
  }
  X509_free(cert);
  ERR_clear_error();
}`;
  return which === 1 ? matched : result === 1;
};

export class X509Certificate {
  #der;

  constructor(buffer) {
    this.#der = x509Parse(bytesOf(buffer, 'buffer'));
    if (!this.#der) throw osslError('Failed to parse certificate');
  }

  get subject() { return x509Field(this.#der, 0); }
  get issuer() { return x509Field(this.#der, 1); }
  get subjectAltName() { return x509Field(this.#der, 2); }
  get validFrom() { return x509Field(this.#der, 3); }
  get validTo() { return x509Field(this.#der, 4); }
  get validFromDate() { return new Date(x509Field(this.#der, 11)); }
  get validToDate() { return new Date(x509Field(this.#der, 12)); }
  get fingerprint() { return x509Field(this.#der, 5); }
  get fingerprint256() { return x509Field(this.#der, 6); }
  get fingerprint512() { return x509Field(this.#der, 7); }
  get serialNumber() { return x509Field(this.#der, 8); }
  get raw() { return Buffer.from(this.#der); }
  get publicKey() { return keyObject('public', x509Field(this.#der, 10)); }
  get ca() { return x509Check(this.#der, 0); }

  toString() { return x509Field(this.#der, 9); }
  toJSON() { return this.toString(); }

  checkHost(name) { return x509Check(this.#der, 1, name); }
  checkEmail(email) { return x509Check(this.#der, 2, email) ? email : undefined; }
  checkIP(ip) { return x509Check(this.#der, 3, ip) ? ip : undefined; }
  checkIssued(otherCert) { return x509Check(this.#der, 4, undefined, otherCert.#der); }
  checkPrivateKey(privateKey) { return x509Check(this.#der, 5, undefined, keyObjects.get(privateKey).data, 1); }
  verify(publicKey) { return x509Check(this.#der, 6, undefined, keyObjects.get(publicKey).data, 0); }
}

// web crypto: what jwt libraries use, digests and signatures

const canonical = (name, names) => {
  const out = names.find(x => x.toUpperCase() === `${name}`.toUpperCase());
  if (!out) throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
  return out;
};

const hashNames = [ 'SHA-1', 'SHA-256', 'SHA-384', 'SHA-512' ];
const nodeHash = name => canonical(name?.name ?? name, hashNames).replace('-', '').toLowerCase();

const normalize = algorithm => {
  if (typeof algorithm === 'string') algorithm = { name: algorithm };
  const out = { ...algorithm, name: canonical(algorithm.name, [ 'ECDSA', 'RSASSA-PKCS1-v1_5', 'RSA-PSS', 'HMAC', 'Ed25519', 'AES-GCM', 'PBKDF2', 'HKDF' ]) };
  if (out.hash !== undefined) out.hash = { name: canonical(out.hash.name ?? out.hash, hashNames) };
  return out;
};

const curves = { 'P-256': 'prime256v1', 'P-384': 'secp384r1', 'P-521': 'secp521r1' };

// a crypto key's key object, algorithm, usages and extractability
const cryptoKeys = new WeakMap();

export const CryptoKey = /*@__PURE__*/ tagged(class CryptoKey {
  constructor() {
    throw new TypeError('Illegal constructor');
  }

  get type() { return cryptoKeys.get(this).key.type; }
  get extractable() { return cryptoKeys.get(this).extractable; }
  get algorithm() { return cryptoKeys.get(this).algorithm; }
  get usages() { return cryptoKeys.get(this).exposedUsages; }
}, 'CryptoKey');

const usageOrder = [ 'encrypt', 'decrypt', 'sign', 'verify', 'deriveKey', 'deriveBits', 'wrapKey', 'unwrapKey' ];

const cryptoKey = (key, algorithm, usages, extractable) => {
  const out = Object.create(CryptoKey.prototype);
  usages = usageOrder.filter(x => usages.includes(x));
  cryptoKeys.set(out, { key, algorithm, usages, exposedUsages: [ ...usages ], extractable });
  return out;
};

const keyPair = (keys, algorithm, extractable, usages) => ({
  publicKey: cryptoKey(keys.publicKey, algorithm, usages.filter(x => x === 'verify'), true),
  privateKey: cryptoKey(keys.privateKey, algorithm, usages.filter(x => x === 'sign'), extractable)
});

// an rsa key's web crypto algorithm
const rsaAlgorithm = (name, key, hash) => {
  const { modulusLength, publicExponent } = key.asymmetricKeyDetails, e = publicExponent.toString(16);
  return { name, modulusLength, publicExponent: new Uint8Array(Buffer.from(e.length % 2 ? '0' + e : e, 'hex')), hash };
};

const promised = start => new Promise((resolve, reject) => start((err, value) => err ? reject(err) : resolve(value)));

const digestJob = (ctx, mac, data) => {
  let job = 0;
  Porffor.c`{
  porf_crypto_job *j = calloc(1, sizeof(*j));
  if (porf_jv_val(${mac})) j->mac = (EVP_MAC_CTX*)(u64)porf_jv_val(${ctx});
    else j->hash = (EVP_MD_CTX*)(u64)porf_jv_val(${ctx});
  porf_crypto_input(j, ${data}, 1);
  ${job} = (f64)(u64)j;
}`;
  return job;
};
const runDigest = (ctx, mac, data) => {
  const job = digestJob(ctx, mac, data);
  return promised(callback => runJob(job, callback, queueWork));
};

const signVerify = async (algorithm, key, data, signature) => {
  const normalized = normalize(algorithm), { name, saltLength } = normalized, op = signature === undefined ? 'sign' : 'verify';
  const slot = cryptoKeys.get(key), keyObject = slot.key;
  if (!slot.usages.includes(op)) throw new DOMException(`Unable to use this key to ${op}`, 'InvalidAccessError');
  if (name !== slot.algorithm.name) throw new DOMException('Key algorithm mismatch', 'InvalidAccessError');
  data = viewOf(data);
  if (name === 'HMAC') {
    const expected = signature && Buffer.from(signature);
    const mac = await runDigest(macNew(nodeHash(slot.algorithm.hash), secretBytes(keyObject)), 1, data);
    return op === 'sign' ? mac.buffer : expected.byteLength === mac.length && timingSafeEqual(expected, mac);
  }
  const digest = name === 'ECDSA' ? nodeHash(normalized.hash) : name === 'Ed25519' ? null : nodeHash(slot.algorithm.hash);
  const options = { key: keyObject, dsaEncoding: 'ieee-p1363', padding: name === 'RSA-PSS' ? 6 : name === 'RSASSA-PKCS1-v1_5' ? 1 : undefined, saltLength };
  if (op === 'sign') return (await promised(callback => sign(digest, data, options, callback))).buffer;
  try {
    return await promised(callback => verify(digest, data, options, signature, callback));
  } catch {
    return false;
  }
};

// 0 for impossible parameters
const gcmJob = (secret, iv, data, aad, tag, decrypt) => {
  let job = 0;
  Porffor.c`{
  const u32 klen = porf_crypto_len(${secret}), size = porf_crypto_len(${data}), tag = (u32)porf_jv_val(${tag}), dec = porf_jv_val(${decrypt}) != 0;
  EVP_CIPHER *cipher = EVP_CIPHER_fetch(NULL, klen == 16 ? "AES-128-GCM" : klen == 24 ? "AES-192-GCM" : "AES-256-GCM", NULL);
  EVP_CIPHER_CTX *c = EVP_CIPHER_CTX_new();
  int n;
  if ((!dec || size >= tag)
    && EVP_CipherInit_ex2(c, cipher, NULL, NULL, !dec, NULL)
    && EVP_CIPHER_CTX_ctrl(c, EVP_CTRL_GCM_SET_IVLEN, porf_crypto_len(${iv}), NULL)
    && EVP_CipherInit_ex2(c, NULL, porf_crypto_in(${secret}), porf_crypto_in(${iv}), !dec, NULL)
    && (porf_jv_type(${aad}) == 0 || EVP_CipherUpdate(c, NULL, &n, porf_crypto_in(${aad}), porf_crypto_len(${aad})))
    && (!dec || EVP_CIPHER_CTX_ctrl(c, EVP_CTRL_GCM_SET_TAG, tag, (void*)(porf_crypto_in(${data}) + size - tag)))) {
    porf_crypto_job *j = calloc(1, sizeof(*j));
    j->cipher = c;
    j->tag = tag;
    porf_crypto_input(j, ${data}, 1);
    if (dec) j->in_len -= tag;
    ${job} = (f64)(u64)j;
  } else EVP_CIPHER_CTX_free(c);
  ERR_clear_error();
  EVP_CIPHER_free(cipher);
}`;
  return job;
};

const encryptDecrypt = async (algorithm, key, data, op) => {
  const { name, iv, additionalData, tagLength = 128 } = normalize(algorithm);
  const slot = cryptoKeys.get(key);
  if (!slot.usages.includes(op)) throw new DOMException(`Unable to use this key to ${op}`, 'InvalidAccessError');
  if (name !== slot.algorithm.name) throw new DOMException('Key algorithm mismatch', 'InvalidAccessError');
  data = viewOf(data);
  const job = gcmJob(secretBytes(slot.key), viewOf(iv), data, additionalData && viewOf(additionalData), tagLength >> 3, op === 'decrypt' ? 1 : 0);
  try {
    if (job) return (await promised(callback => runJob(job, callback, queueWork))).buffer;
  } catch {}
  throw new DOMException('The operation failed for an operation-specific reason', 'OperationError');
};

const deriveBits = async (algorithm, baseKey, length, op) => {
  const { name, hash, salt, info, iterations } = normalize(algorithm);
  const slot = cryptoKeys.get(baseKey);
  if (!slot.usages.includes(op)) throw new DOMException(`baseKey does not have ${op} usage`, 'InvalidAccessError');
  if (name !== slot.algorithm.name) throw new DOMException('Key algorithm mismatch', 'InvalidAccessError');
  if (length == null) throw new DOMException('length cannot be null', 'OperationError');
  if (length % 8 !== 0) throw new DOMException('length must be a multiple of 8', 'OperationError');
  const key = secretBytes(slot.key);
  if (name === 'HKDF') return promised(callback => hkdf(nodeHash(hash), key, viewOf(salt), viewOf(info), length >> 3, callback));
  if (iterations === 0) throw new DOMException('iterations cannot be zero', 'OperationError');
  return (await promised(callback => pbkdf2(key, viewOf(salt), iterations, length >> 3, nodeHash(hash), callback))).buffer;
};

const generatePair = (type, options) => promised(callback => makeKeyPair(type, options, callback, queueWork));

const importAsymmetric = (format, keyData, name, namedCurve) => {
  if (format === 'jwk') return keyData.d === undefined ? createPublicKey({ key: keyData, format }) : createPrivateKey({ key: keyData, format });
  const bytes = Buffer.from(viewOf(keyData));
  if (format === 'spki') return createPublicKey({ key: bytes, format: 'der' });
  if (format === 'pkcs8') return createPrivateKey({ key: bytes, format: 'der' });
  if (format !== 'raw' || name.startsWith('RSA')) throw new DOMException(`Unable to import ${name} key with format ${format}`, 'NotSupportedError');
  const der = name === 'ECDSA' ? ecKey(curves[namedCurve], bytes) : rawKey('ED25519', bytes, 0);
  if (!der) throw new DOMException('Invalid keyData', 'DataError');
  return keyObject('public', der);
};

const jwkAlg = algorithm => {
  const bits = algorithm.hash?.name.slice(4);
  return { HMAC: `HS${bits}`, 'RSASSA-PKCS1-v1_5': `RS${bits}`, 'RSA-PSS': `PS${bits}`, Ed25519: 'Ed25519', 'AES-GCM': `A${algorithm.length}GCM` }[algorithm.name];
};

export const subtle = {
  async digest(algorithm, data) {
    return (await runDigest(hashNew(nodeHash(algorithm)), 0, viewOf(data))).buffer;
  },

  async generateKey(algorithm, extractable, usages) {
    algorithm = normalize(algorithm);
    const { name, hash } = algorithm;
    if (name === 'HMAC') {
      const length = algorithm.length ?? (hash.name === 'SHA-384' || hash.name === 'SHA-512' ? 1024 : 512);
      return cryptoKey(await promised(callback => generateKey('hmac', { length }, callback)), { name, length, hash }, usages, extractable);
    }
    if (name === 'AES-GCM') return cryptoKey(await promised(callback => generateKey('aes', { length: algorithm.length }, callback)), { name, length: algorithm.length }, usages, extractable);
    if (name === 'ECDSA') return keyPair(await generatePair('ec', { namedCurve: curves[algorithm.namedCurve] }), { name, namedCurve: algorithm.namedCurve }, extractable, usages);
    if (name === 'Ed25519') return keyPair(await generatePair('ed25519'), { name }, extractable, usages);
    const keys = await generatePair('rsa', { modulusLength: algorithm.modulusLength, publicExponent: algorithm.publicExponent.reduce((n, b) => n * 256 + b, 0) });
    return keyPair(keys, rsaAlgorithm(name, keys.publicKey, hash), extractable, usages);
  },

  async importKey(format, keyData, algorithm, extractable, usages) {
    const { name, hash, namedCurve } = normalize(algorithm);
    if (name === 'HMAC') {
      if (format !== 'raw' && format !== 'jwk') throw new DOMException(`Unable to import HMAC key with format ${format}`, 'NotSupportedError');
      const key = format === 'jwk' ? createSecretKey(keyData.k, 'base64url') : createSecretKey(viewOf(keyData));
      return cryptoKey(key, { name, length: key.symmetricKeySize * 8, hash }, usages, extractable);
    }
    if (name === 'PBKDF2' || name === 'HKDF') {
      if (format !== 'raw') throw new DOMException(`Unable to import ${name} using ${format} format`, 'NotSupportedError');
      if (extractable) throw new DOMException(`${name} keys are not extractable`, 'SyntaxError');
      if (usages.some(x => x !== 'deriveKey' && x !== 'deriveBits')) throw new DOMException(`Unsupported key usage for a ${name} key`, 'SyntaxError');
      return cryptoKey(createSecretKey(viewOf(keyData)), { name }, usages, false);
    }
    if (name === 'AES-GCM') {
      if (format !== 'raw' && format !== 'jwk') throw new DOMException(`Unable to import AES-GCM key with format ${format}`, 'NotSupportedError');
      const key = format === 'jwk' ? createSecretKey(keyData.k, 'base64url') : createSecretKey(viewOf(keyData));
      if (key.symmetricKeySize !== 16 && key.symmetricKeySize !== 24 && key.symmetricKeySize !== 32) throw new DOMException('Invalid key length', 'DataError');
      return cryptoKey(key, { name, length: key.symmetricKeySize * 8 }, usages, extractable);
    }
    let key;
    try {
      key = importAsymmetric(format, keyData, name, namedCurve);
    } catch (err) {
      throw err instanceof DOMException ? err : new DOMException(err.message, 'DataError');
    }
    const keyAlgorithm = name === 'ECDSA' ? { name, namedCurve } : name === 'Ed25519' ? { name } : rsaAlgorithm(name, key, hash);
    return cryptoKey(key, keyAlgorithm, usages.filter(x => x === (key.type === 'public' ? 'verify' : 'sign')), extractable);
  },

  async exportKey(format, key) {
    const { key: keyObject, algorithm, usages, extractable } = cryptoKeys.get(key);
    if (algorithm.name === 'PBKDF2' || algorithm.name === 'HKDF') throw new DOMException(`${algorithm.name} key export is not supported`, 'NotSupportedError');
    if (!extractable) throw new DOMException('key is not extractable', 'InvalidAccessError');
    if (format === 'jwk') {
      const out = { ...keyObject.export({ format: 'jwk' }), key_ops: [ ...usages ], ext: extractable };
      if (jwkAlg(algorithm)) out.alg = jwkAlg(algorithm);
      return out;
    }
    if (format === 'raw' && keyObject.type === 'secret') return toArrayBuffer(keyObject.export());
    if (format === 'raw' && keyObject.type === 'public') return toArrayBuffer(algorithm.name === 'ECDSA' ? keyBytes(keyObjects.get(keyObject), kOctets, 'pub') : keyBytes(keyObjects.get(keyObject), kRawPublic));
    if (format === 'spki' || format === 'pkcs8') return toArrayBuffer(keyObject.export({ format: 'der', type: format }));
    throw new DOMException(`Unable to export ${algorithm.name} key with format ${format}`, 'NotSupportedError');
  },

  async encrypt(algorithm, key, data) {
    return encryptDecrypt(algorithm, key, data, 'encrypt');
  },

  async decrypt(algorithm, key, data) {
    return encryptDecrypt(algorithm, key, data, 'decrypt');
  },

  async sign(algorithm, key, data) {
    return signVerify(algorithm, key, data);
  },

  async verify(algorithm, key, signature, data) {
    return signVerify(algorithm, key, data, viewOf(signature));
  },

  async deriveBits(algorithm, baseKey, length) {
    return deriveBits(algorithm, baseKey, length, 'deriveBits');
  },

  // hmac keys default to the hash's block size
  async deriveKey(algorithm, baseKey, derivedKeyAlgorithm, extractable, usages) {
    const derived = normalize(derivedKeyAlgorithm);
    const length = derived.length ?? (derived.name === 'HMAC' ? (derived.hash.name === 'SHA-384' || derived.hash.name === 'SHA-512' ? 1024 : 512) : undefined);
    return subtle.importKey('raw', await deriveBits(algorithm, baseKey, length, 'deriveKey'), derivedKeyAlgorithm, extractable, usages);
  }
};

export const webcrypto = { subtle, getRandomValues, randomUUID };

const opensslVersion = () => {
  let version = 0;
  Porffor.c`${version} = (f64)OPENSSL_VERSION_NUMBER;`;
  return version;
};

const defaultCipherList = 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA';

export const constants = {
  OPENSSL_VERSION_NUMBER: /*@__PURE__*/ opensslVersion(),
  SSL_OP_ALL: 2147485776, SSL_OP_CIPHER_SERVER_PREFERENCE: 4194304, SSL_OP_LEGACY_SERVER_CONNECT: 4, SSL_OP_NO_COMPRESSION: 131072,
  SSL_OP_NO_RENEGOTIATION: 1073741824, SSL_OP_NO_SSLv2: 0, SSL_OP_NO_SSLv3: 33554432, SSL_OP_NO_TICKET: 16384,
  SSL_OP_NO_TLSv1: 67108864, SSL_OP_NO_TLSv1_1: 268435456, SSL_OP_NO_TLSv1_2: 134217728, SSL_OP_NO_TLSv1_3: 536870912,
  RSA_PKCS1_PADDING: 1, RSA_NO_PADDING: 3, RSA_PKCS1_OAEP_PADDING: 4, RSA_PKCS1_PSS_PADDING: 6,
  RSA_PSS_SALTLEN_DIGEST: -1, RSA_PSS_SALTLEN_MAX_SIGN: -2, RSA_PSS_SALTLEN_AUTO: -2,
  TLS1_VERSION: 769, TLS1_1_VERSION: 770, TLS1_2_VERSION: 771, TLS1_3_VERSION: 772,
  POINT_CONVERSION_COMPRESSED: 2, POINT_CONVERSION_UNCOMPRESSED: 4, POINT_CONVERSION_HYBRID: 6,
  defaultCoreCipherList: defaultCipherList, defaultCipherList
};

export default {
  Hash, Hmac, KeyObject, Sign, Verify, X509Certificate, checkPrime, checkPrimeSync, constants, createHash, createHmac, createPrivateKey, createPublicKey,
  createSecretKey, createSign, createVerify, generateKey, generateKeySync, generateKeyPair, generateKeyPairSync, generatePrime, generatePrimeSync,
  getCipherInfo, getCiphers, getCurves, getFips, getHashes, getRandomValues, hash, hkdf, hkdfSync, pbkdf2, pbkdf2Sync, pseudoRandomBytes: randomBytes,
  randomBytes, randomFill, randomFillSync, randomInt, randomUUID, randomUUIDv7, scrypt, scryptSync, sign, subtle, timingSafeEqual, verify, webcrypto
};
