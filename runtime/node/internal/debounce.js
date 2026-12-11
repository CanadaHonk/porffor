import { setTimeout, clearTimeout } from '../timers.js';
import { addAbortListener } from '../events.js';
import { abortError, errThrottled } from './errors.js';
import { markPromiseAsHandled } from '../util.js';
import { validateAbortSignal, validateBoolean, validateFunction, validateInteger, validateObject, validateOneOf } from './validators.js';

const TIMEOUT_MAX = 2 ** 31 - 1;

const method = value => ({ value, writable: true, enumerable: true, configurable: true });

export const debounce = (fn, wait, options = {}) => {
  validateFunction(fn, 'fn');
  validateInteger(wait, 'wait', 0, TIMEOUT_MAX);
  validateObject(options, 'options');
  const { leading = false, rejectOnCancel = false, signal } = options;
  validateBoolean(leading, 'options.leading');
  validateBoolean(rejectOnCancel, 'options.rejectOnCancel');
  validateAbortSignal(signal, 'options.signal');
  if (signal?.aborted) throw abortError(signal.reason);

  let args, aborted, pending = [], refed = true, timeout;

  const rejectPending = err => {
    const calls = pending;
    pending = [];
    for (const call of calls) call.reject(err);
  };

  const cancelWith = err => {
    if (timeout === undefined) return;
    clearTimeout(timeout);
    timeout = args = undefined;
    rejectPending(err);
  };

  const abort = () => {
    aborted ??= abortError(signal.reason);
    cancelWith(aborted);
  };

  const invoke = (callArgs, calls) => {
    if (signal?.aborted) {
      abort();
      for (const call of calls) call.reject(aborted);
      return;
    }
    let result;
    try {
      result = fn.apply(debounced, callArgs);
    } catch (err) {
      for (const call of calls) call.reject(err);
      return;
    }
    for (const call of calls) call.resolve(result);
  };

  const invokePending = () => {
    const callArgs = args, calls = pending;
    args = undefined;
    pending = [];
    if (calls.length !== 0) invoke(callArgs, calls);
  };

  function debounced(...callArgs) {
    if (signal?.aborted) abort();
    if (aborted !== undefined) return Promise.reject(aborted);

    const now = leading && timeout === undefined;
    if (timeout !== undefined) {
      if (pending.length !== 0) {
        markPromiseAsHandled(pending[pending.length - 1].promise);
        if (rejectOnCancel) rejectPending(abortError(undefined, 'The debounced call was superseded'));
      }
      timeout.refresh();
    } else {
      timeout = setTimeout(() => {
        timeout = undefined;
        invokePending();
      }, wait);
      if (!refed) timeout.unref();
    }

    const call = Promise.withResolvers();
    if (now) {
      invoke(callArgs, [ call ]);
    } else {
      pending.push(call);
      args = callArgs;
    }
    return call.promise;
  }

  Object.defineProperties(debounced, {
    cancel: method(reason => cancelWith(abortError(reason))),
    flush: method(() => {
      if (pending.length === 0) return;
      clearTimeout(timeout);
      timeout = undefined;
      invokePending();
    }),
    ref: method(() => {
      refed = true;
      timeout?.ref();
      return debounced;
    }),
    unref: method(() => {
      refed = false;
      timeout?.unref();
      return debounced;
    }),
    pending: { get: () => pending.length === 0 ? null : pending[pending.length - 1].promise },
    pendingCount: { get: () => pending.length },
    length: { value: fn.length, configurable: true },
    name: { value: fn.name, configurable: true }
  });

  if (signal !== undefined) addAbortListener(signal, abort);
  return debounced;
};

export const throttle = (fn, limit, interval, options = {}) => {
  validateFunction(fn, 'fn');
  validateInteger(limit, 'limit', 1);
  validateInteger(interval, 'interval', 0, TIMEOUT_MAX);
  validateObject(options, 'options');
  const { concurrency = Infinity, maxPending = Infinity, overflow = 'queue', signal, strict = false } = options;
  if (concurrency !== Infinity) validateInteger(concurrency, 'options.concurrency', 1);
  if (maxPending !== Infinity) validateInteger(maxPending, 'options.maxPending', 0);
  validateOneOf(overflow, 'options.overflow', [ 'queue', 'drop' ]);
  validateAbortSignal(signal, 'options.signal');
  validateBoolean(strict, 'options.strict');
  if (signal?.aborted) throw abortError(signal.reason);

  // strict: starts within the interval, else a fixed window count
  let aborted, active = 0, pending = [], refed = true, starts = [], timeout, windowCount = 0, windowStart;

  const resetLimiter = () => {
    starts = [];
    windowCount = 0;
    windowStart = undefined;
  };

  const cancelWith = err => {
    clearTimeout(timeout);
    timeout = undefined;
    resetLimiter();
    const calls = pending;
    pending = [];
    for (const call of calls) call.reject(err);
  };

  const abort = () => {
    aborted ??= abortError(signal.reason);
    cancelWith(aborted);
  };

  const hasCapacity = now => {
    if (strict) {
      while (starts.length > 0 && now - starts[0] >= interval) starts.shift();
      return starts.length < limit;
    }
    if (windowStart === undefined || now - windowStart >= interval) {
      windowCount = 0;
      windowStart = now;
    }
    return windowCount < limit;
  };

  const reserve = now => {
    if (strict) starts.push(now);
      else windowCount++;
  };

  const invoke = call => {
    active++;
    let result;
    try {
      result = Promise.resolve(fn.apply(throttled, call.args));
    } catch (err) {
      result = Promise.reject(err);
    }
    call.resolve(result);
    const settled = () => {
      active--;
      drain();
    };
    result.then(settled, settled);
  };

  const schedule = () => {
    if (timeout !== undefined || pending.length === 0 || active >= concurrency) return;
    const now = performance.now();
    if (hasCapacity(now)) return drain();
    timeout = setTimeout(() => {
      timeout = undefined;
      drain();
    }, (strict ? starts[0] : windowStart) + interval - now);
    if (!refed) timeout.unref();
  };

  const drain = () => {
    if (signal?.aborted) return abort();
    while (pending.length !== 0 && active < concurrency) {
      const now = performance.now();
      if (!hasCapacity(now)) break;
      reserve(now);
      invoke(pending.shift());
    }
    schedule();
  };

  function throttled(...args) {
    if (signal?.aborted) abort();
    if (aborted !== undefined) return Promise.reject(aborted);

    const now = performance.now();
    const canInvoke = pending.length === 0 && active < concurrency && hasCapacity(now);
    if (!canInvoke && (overflow === 'drop' || pending.length >= maxPending)) {
      const dropped = Promise.reject(errThrottled());
      markPromiseAsHandled(dropped);
      return dropped;
    }

    const call = Promise.withResolvers();
    call.args = args;
    if (canInvoke) {
      reserve(now);
      invoke(call);
    } else {
      pending.push(call);
      schedule();
    }
    return call.promise;
  }

  Object.defineProperties(throttled, {
    cancel: method(reason => cancelWith(abortError(reason))),
    hasImmediateCapacity: method(() => {
      if (signal?.aborted || pending.length !== 0 || active >= concurrency) return false;
      const now = performance.now();
      if (strict) return starts.filter(start => now - start < interval).length < limit;
      return windowStart === undefined || now - windowStart >= interval || windowCount < limit;
    }),
    ref: method(() => {
      refed = true;
      timeout?.ref();
      return throttled;
    }),
    unref: method(() => {
      refed = false;
      timeout?.unref();
      return throttled;
    }),
    pending: { get: () => pending.length === 0 ? null : pending[pending.length - 1].promise },
    pendingCount: { get: () => pending.length },
    activeCount: { get: () => active },
    length: { value: fn.length, configurable: true },
    name: { value: fn.name, configurable: true }
  });

  if (signal !== undefined) addAbortListener(signal, abort);
  return throttled;
};
