import { Timeout, Immediate, startTimer, cancelTimer, startImmediate, cancelImmediate } from '../internal/loop.js';
import { abortError } from '../internal/errors.js';

// settles from a timer or immediate, rejecting if the signal aborts first
const schedule = (start, cancel, make, { signal, ref = true } = {}) => {
  if (signal?.aborted) return Promise.reject(abortError(signal.reason));
  const { promise, resolve, reject } = Promise.withResolvers();
  const handle = make(resolve);
  if (!ref) handle.unref();
  start(handle);
  if (!signal) return promise;
  const abort = () => {
    cancel(handle);
    reject(abortError(signal.reason));
  };
  signal.addEventListener('abort', abort);
  return promise.finally(() => signal.removeEventListener('abort', abort));
};

export const setTimeout = (after, value, options) => schedule(startTimer, cancelTimer, resolve => new Timeout(resolve, after, [ value ], false), options);

export const setImmediate = (value, options) => schedule(startImmediate, cancelImmediate, resolve => new Immediate(resolve, [ value ]), options);

export async function* setInterval(after, value, { signal, ref = true } = {}) {
  if (signal?.aborted) throw abortError(signal.reason);
  let pending = 0, wake;
  const interval = new Timeout(() => {
    pending++;
    wake?.();
  }, after, [], true);
  if (!ref) interval.unref();
  startTimer(interval);
  const abort = () => {
    cancelTimer(interval);
    wake?.();
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    while (!signal?.aborted) {
      if (pending === 0) await new Promise(resolve => wake = resolve);
      wake = undefined;
      for (; pending > 0 && !signal?.aborted; pending--) yield value;
    }
    throw abortError(signal.reason);
  } finally {
    cancelTimer(interval);
    signal?.removeEventListener('abort', abort);
  }
}

export const scheduler = {
  yield: () => setImmediate(),
  wait: (delay, options) => setTimeout(delay, undefined, options)
};

export default { setTimeout, setImmediate, setInterval, scheduler };
