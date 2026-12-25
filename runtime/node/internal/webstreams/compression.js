import { createBrotliCompress, createBrotliDecompress, createDeflate, createDeflateRaw, createGunzip, createGzip, createInflate, createInflateRaw } from '../../zlib.js';
import { errInvalidArgValue } from '../errors.js';
import { newReadableStreamFromStreamReadable } from './adapters.js';
import { WritableStream } from './writablestream.js';

const compressors = { __proto__: null, deflate: createDeflate, 'deflate-raw': createDeflateRaw, gzip: createGzip, brotli: createBrotliCompress };
const decompressors = { __proto__: null, deflate: createInflate, 'deflate-raw': createInflateRaw, gzip: createGunzip, brotli: createBrotliDecompress };

class ZlibStream {
  #readable;
  #writable;

  constructor(zlib) {
    this.#readable = newReadableStreamFromStreamReadable(zlib);
    this.#writable = new WritableStream({
      start(controller) {
        zlib.on('error', e => controller.error(e));
      },
      write(chunk) {
        return new Promise((resolve, reject) => zlib.write(chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : chunk, e => e ? reject(e) : resolve()));
      },
      close() {
        return new Promise((resolve, reject) => zlib.end(e => e ? reject(e) : resolve()));
      },
      abort(reason) {
        zlib.destroy(reason);
      }
    });
  }

  get readable() {
    return this.#readable;
  }

  get writable() {
    return this.#writable;
  }
}

export class CompressionStream extends ZlibStream {
  constructor(format) {
    if (!compressors[format]) throw errInvalidArgValue('format', format);
    super(compressors[format]());
  }
}

export class DecompressionStream extends ZlibStream {
  constructor(format) {
    if (!decompressors[format]) throw errInvalidArgValue('format', format);
    super(decompressors[format]({ rejectGarbageAfterEnd: true }));
  }
}
