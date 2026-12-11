import { codedError } from '../errors.js';
import { validateObject } from '../validators.js';

const highWaterMarkOf = init => {
  validateObject(init, 'init');
  if (init.highWaterMark === undefined) throw codedError(TypeError, 'ERR_MISSING_OPTION', 'init.highWaterMark is required');
  return +init.highWaterMark;
};

const countSize = () => 1;
const byteLengthSize = chunk => chunk.byteLength;

export class CountQueuingStrategy {
  #highWaterMark;

  constructor(init) {
    this.#highWaterMark = highWaterMarkOf(init);
  }

  get highWaterMark() {
    return this.#highWaterMark;
  }

  get size() {
    return countSize;
  }

  get [Symbol.toStringTag]() {
    return 'CountQueuingStrategy';
  }
}

export class ByteLengthQueuingStrategy {
  #highWaterMark;

  constructor(init) {
    this.#highWaterMark = highWaterMarkOf(init);
  }

  get highWaterMark() {
    return this.#highWaterMark;
  }

  get size() {
    return byteLengthSize;
  }

  get [Symbol.toStringTag]() {
    return 'ByteLengthQueuingStrategy';
  }
}
