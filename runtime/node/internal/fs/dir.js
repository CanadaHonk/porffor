import { join } from '../../path.js';
import { nextTick } from '../loop.js';
import { errDirClosed, errDirConcurrentOperation, errInvalidThis } from '../errors.js';
import { validateFunction, validateInteger } from '../validators.js';
import * as binding from './binding.js';
import { Dirent, constants, getOptions, promise, runAsync, runSync, settleCallback } from './utils.js';

const { S_IFMT } = constants;

// a stat for entries of unknown type
export const direntSteps = function* (path, [ names, types ]) {
  const out = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const type = types[i] || (yield cb => binding.lstat(join(`${path}`, `${name}`), undefined, cb)).mode & S_IFMT;
    out.push(new Dirent(name, type, path));
  }
  return out;
};

// reads a batch of entries at a time
export class Dir {
  #handle;
  #path;
  #encoding;
  #bufferSize;
  #entries = [];
  #index = 0;
  #closed = false;
  // calls made during a read
  #waiting = null;

  constructor(handle, path, encoding, bufferSize) {
    this.#handle = handle;
    this.#path = path;
    this.#encoding = encoding;
    this.#bufferSize = bufferSize;
  }

  get path() {
    if (!(#path in this)) throw errInvalidThis('Dir');
    return this.#path;
  }

  #next() {
    return this.#index < this.#entries.length ? this.#entries[this.#index++] : null;
  }

  *#steps() {
    return yield* direntSteps(this.#path, yield cb => binding.dirRead(this.#handle, this.#bufferSize, this.#encoding, cb));
  }

  #fill(entries) {
    this.#entries = entries;
    this.#index = 0;
    return this.#next();
  }

  #resume() {
    const waiting = this.#waiting;
    this.#waiting = null;
    for (const call of waiting) call();
  }

  #checkIdle() {
    if (this.#closed) throw errDirClosed();
    if (this.#waiting !== null) throw errDirConcurrentOperation();
  }

  read(cb) {
    if (cb === undefined) return promise(cb => this.read(cb));
    validateFunction(cb, 'cb');
    if (this.#waiting !== null) {
      this.#waiting.push(() => this.read(cb));
      return;
    }
    if (this.#closed) return nextTick(cb, errDirClosed());
    const entry = this.#next();
    if (entry !== null) return nextTick(cb, null, entry);

    this.#waiting = [];
    settleCallback(runAsync(this.#steps()), (err, entries) => {
      const entry = err ? null : this.#fill(entries);
      this.#resume();
      if (err) cb(err);
        else cb(null, entry);
    });
  }

  readSync() {
    this.#checkIdle();
    return this.#next() ?? this.#fill(runSync(this.#steps()));
  }

  close(cb) {
    if (cb === undefined) return promise(cb => this.close(cb));
    validateFunction(cb, 'cb');
    if (this.#waiting !== null) {
      this.#waiting.push(() => this.close(cb));
      return;
    }
    if (this.#closed) return nextTick(cb, errDirClosed());
    this.#closed = true;
    binding.dirClose(this.#handle, cb);
  }

  closeSync() {
    this.#checkIdle();
    this.#closed = true;
    binding.dirClose(this.#handle);
  }

  async *entries() {
    try {
      let entry;
      while ((entry = await this.read()) !== null) yield entry;
    } finally {
      await this.close();
    }
  }

  [Symbol.dispose]() {
    if (!this.#closed) this.closeSync();
  }

  async [Symbol.asyncDispose]() {
    if (!this.#closed) await this.close();
  }
}
Dir.prototype[Symbol.asyncIterator] = Dir.prototype.entries;

export const dirOptions = options => {
  options = getOptions(options);
  const { encoding, bufferSize = 32 } = options;
  validateInteger(bufferSize, 'options.bufferSize', 1, 2 ** 32 - 1);
  return [ encoding, bufferSize ];
};
