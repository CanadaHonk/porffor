import { TextEncoder, TextDecoder } from '../encoding.js';
import { TransformStream } from './transformstream.js';

export class TextEncoderStream {
  #encoder = new TextEncoder();
  // a high surrogate split from its pair
  #pendingHigh = '';
  #pair = new TransformStream({
    transform: (chunk, controller) => {
      chunk = `${this.#pendingHigh}${chunk}`;
      const last = chunk.charCodeAt(chunk.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        this.#pendingHigh = chunk[chunk.length - 1];
        chunk = chunk.slice(0, -1);
      } else this.#pendingHigh = '';
      if (chunk !== '') controller.enqueue(this.#encoder.encode(chunk));
    },
    flush: controller => {
      if (this.#pendingHigh !== '') controller.enqueue(this.#encoder.encode(this.#pendingHigh));
    }
  });

  get encoding() {
    return this.#encoder.encoding;
  }

  get readable() {
    return this.#pair.readable;
  }

  get writable() {
    return this.#pair.writable;
  }
}

export class TextDecoderStream {
  #decoder;
  #pair;

  constructor(encoding = 'utf-8', options = {}) {
    this.#decoder = new TextDecoder(encoding, options);
    this.#pair = new TransformStream({
      transform: (chunk, controller) => {
        const text = this.#decoder.decode(chunk, { stream: true });
        if (text !== '') controller.enqueue(text);
      },
      flush: controller => {
        const text = this.#decoder.decode();
        if (text !== '') controller.enqueue(text);
        controller.terminate();
      }
    });
  }

  get encoding() {
    return this.#decoder.encoding;
  }

  get fatal() {
    return this.#decoder.fatal;
  }

  get ignoreBOM() {
    return this.#decoder.ignoreBOM;
  }

  get readable() {
    return this.#pair.readable;
  }

  get writable() {
    return this.#pair.writable;
  }
}
