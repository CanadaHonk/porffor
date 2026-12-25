import { createBrotliCompress, createBrotliDecompress, createDeflate, createDeflateRaw, createGunzip, createGzip, createInflate, createInflateRaw } from '../../zlib.js';
import { errInvalidArgValue } from '../errors.js';
import { TransformStream } from './transformstream.js';

const compressors = { __proto__: null, deflate: createDeflate, 'deflate-raw': createDeflateRaw, gzip: createGzip, brotli: createBrotliCompress };
const decompressors = { __proto__: null, deflate: createInflate, 'deflate-raw': createInflateRaw, gzip: createGunzip, brotli: createBrotliDecompress };

class ZlibStream {
  #pair;

  constructor(zlib) {
    this.#pair = new TransformStream({
      start(controller) {
        zlib.on('data', chunk => controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
        zlib.on('error', e => controller.error(e));
      },
      transform(chunk) {
        return new Promise((resolve, reject) => zlib.write(ArrayBuffer.isView(chunk) ? chunk : new Uint8Array(chunk), e => e ? reject(e) : resolve()));
      },
      flush() {
        return new Promise((resolve, reject) => zlib.once('error', reject).once('end', resolve).end());
      },
      cancel(reason) {
        zlib.destroy(reason);
      }
    });
  }

  get readable() {
    return this.#pair.readable;
  }

  get writable() {
    return this.#pair.writable;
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
