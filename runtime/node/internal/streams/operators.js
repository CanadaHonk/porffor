import { AbortController } from '../event_target.js';
import { abortError, errMissingArgs, errOutOfRange } from '../errors.js';
import { validateAbortSignal, validateFunction, validateInteger, validateObject } from '../validators.js';

const kEmpty = Symbol('kEmpty');
const kEof = Symbol('kEof');

const validateOptions = options => {
  if (options != null) validateObject(options, 'options');
  validateAbortSignal(options?.signal, 'options.signal');
};

export function map(fn, options) {
  validateFunction(fn, 'fn');
  validateOptions(options);
  const concurrency = Math.floor(options?.concurrency ?? 1);
  let highWaterMark = Math.floor(options?.highWaterMark ?? concurrency - 1);
  validateInteger(concurrency, 'options.concurrency', 1);
  validateInteger(highWaterMark, 'options.highWaterMark', 0);
  highWaterMark += concurrency;

  return async function* () {
    const signal = options?.signal ?? new AbortController().signal;
    const stream = this, queue = [];
    let next, resume, done = false, count = 0;

    const maybeResume = () => {
      if (resume && !done && count < concurrency && queue.length < highWaterMark) {
        resume();
        resume = null;
      }
    };
    const afterItem = () => {
      count--;
      maybeResume();
    };
    const onCatch = () => {
      done = true;
      afterItem();
    };

    const pump = async () => {
      try {
        for await (let value of stream) {
          if (done) return;
          if (signal.aborted) throw abortError();
          try {
            value = fn(value, { signal });
            if (value === kEmpty) continue;
            value = Promise.resolve(value);
          } catch (err) {
            value = Promise.reject(err);
          }
          count++;
          value.then(afterItem, onCatch);
          queue.push(value);
          if (next) {
            next();
            next = null;
          }
          if (!done && (queue.length >= highWaterMark || count >= concurrency)) await new Promise(resolve => resume = resolve);
        }
        queue.push(kEof);
      } catch (err) {
        const value = Promise.reject(err);
        value.then(afterItem, onCatch);
        queue.push(value);
      } finally {
        done = true;
        if (next) {
          next();
          next = null;
        }
      }
    };
    pump();

    try {
      for (;;) {
        while (queue.length > 0) {
          const value = await queue[0];
          if (value === kEof) return;
          if (signal.aborted) throw abortError();
          if (value !== kEmpty) yield value;
          queue.shift();
          maybeResume();
        }
        await new Promise(resolve => next = resolve);
      }
    } finally {
      done = true;
      if (resume) {
        resume();
        resume = null;
      }
    }
  }.call(this);
}

export function filter(fn, options) {
  validateFunction(fn, 'fn');
  return map.call(this, async (value, opts) => await fn(value, opts) ? value : kEmpty, options);
}

export function flatMap(fn, options) {
  const values = map.call(this, fn, options);
  return async function* () {
    for await (const value of values) yield* value;
  }();
}

const toIntegerOrInfinity = number => {
  number = Number(number);
  if (Number.isNaN(number)) return 0;
  if (number < 0) throw errOutOfRange('number', '>= 0', number);
  return number;
};

export function drop(number, options) {
  validateOptions(options);
  number = toIntegerOrInfinity(number);
  return async function* () {
    if (options?.signal?.aborted) throw abortError();
    for await (const value of this) {
      if (options?.signal?.aborted) throw abortError();
      if (number-- <= 0) yield value;
    }
  }.call(this);
}

export function take(number, options) {
  validateOptions(options);
  number = toIntegerOrInfinity(number);
  return async function* () {
    if (options?.signal?.aborted) throw abortError();
    for await (const value of this) {
      if (options?.signal?.aborted) throw abortError();
      if (number-- > 0) yield value;
      // without reading another
      if (number <= 0) return;
    }
  }.call(this);
}

export async function forEach(fn, options) {
  validateFunction(fn, 'fn');
  for await (const _ of map.call(this, async (value, opts) => {
    await fn(value, opts);
    return kEmpty;
  }, options));
}

export async function some(fn, options) {
  for await (const _ of filter.call(this, fn, options)) return true;
  return false;
}

export async function every(fn, options) {
  validateFunction(fn, 'fn');
  return !await some.call(this, async (...args) => !await fn(...args), options);
}

export async function find(fn, options) {
  for await (const value of filter.call(this, fn, options)) return value;
  return undefined;
}

export async function reduce(reducer, ...args) {
  validateFunction(reducer, 'reducer');
  let [ accumulator, options ] = args, hasInitial = args.length > 0;
  validateOptions(options);
  if (options?.signal?.aborted) {
    const err = abortError(options.signal.reason);
    this.once('error', () => {});
    this.destroy(err);
    throw err;
  }
  const ac = new AbortController();
  options?.signal?.addEventListener('abort', () => ac.abort(), { once: true });
  let any = false;
  try {
    for await (const value of this) {
      any = true;
      if (options?.signal?.aborted) throw abortError();
      if (!hasInitial) {
        accumulator = value;
        hasInitial = true;
      } else {
        accumulator = await reducer(accumulator, value, { signal: ac.signal });
      }
    }
    if (!any && !hasInitial) {
      const err = errMissingArgs('reduce');
      err.message = 'Reduce of an empty stream requires an initial value';
      throw err;
    }
  } finally {
    ac.abort();
  }
  return accumulator;
}

export async function toArray(options) {
  validateOptions(options);
  const out = [];
  for await (const value of this) {
    if (options?.signal?.aborted) throw abortError(options.signal.reason);
    out.push(value);
  }
  return out;
}
