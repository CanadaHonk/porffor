import { codedError } from './internal/errors.js';

// async context: a Map of AsyncLocalStorage -> store, carried through promise jobs, timers, ticks and i/o
const getContext = () => __Porffor_promise_getContext();
const setContext = context => __Porffor_promise_setContext(context);

const withContext = (context, fn, thisArg, args) => {
  const outer = getContext();
  setContext(context);
  try {
    return fn.apply(thisArg, args);
  } finally {
    setContext(outer);
  }
};

// followed like a Map, see compiler/builtins/asynccontext.ts
export const AsyncLocalStorage = __Porffor_AsyncLocalStorage;
AsyncLocalStorage.snapshot = () => {
  const context = getContext();
  return (fn, ...args) => withContext(context, fn, undefined, args);
};
AsyncLocalStorage.bind = fn => {
  const context = getContext();
  return function (...args) {
    return withContext(context, fn, this, args);
  };
};

export const createHook = () => ({
  enable() {
    throw codedError(Error, 'ERR_METHOD_NOT_IMPLEMENTED', 'porffor: async_hooks.createHook() is not supported, async resources are not tracked (AsyncLocalStorage is supported)');
  },
  disable() {
    return this;
  }
});

// 1 is the top level, the others are AsyncResources
let nextAsyncId = 1;
let current = { id: 1, triggerId: 0, resource: {} };
// null in timers, jobs and i/o callbacks, whose ids are 0
Promise.resolve().then(() => {
  current = null;
});

export class AsyncResource {
  constructor(type, options = {}) {
    this._execution = {
      id: ++nextAsyncId,
      triggerId: typeof options === 'number' ? options : options.triggerAsyncId ?? current?.id ?? 0,
      resource: this
    };
    this._context = getContext();
  }

  runInAsyncScope(fn, thisArg, ...args) {
    const outer = current;
    current = this._execution;
    try {
      return withContext(this._context, fn, thisArg, args);
    } finally {
      current = outer;
    }
  }

  bind(fn, thisArg) {
    const resource = this;
    return function (...args) {
      return resource.runInAsyncScope(fn, thisArg === undefined ? this : thisArg, ...args);
    };
  }

  emitDestroy() {
    return this;
  }

  asyncId() {
    return this._execution.id;
  }

  triggerAsyncId() {
    return this._execution.triggerId;
  }

  static bind(fn, type, thisArg) {
    return new AsyncResource(type || fn.name || 'bound-anonymous-fn').bind(fn, thisArg);
  }
}

export const executionAsyncId = () => current?.id ?? 0;
export const triggerAsyncId = () => current?.triggerId ?? 0;
export const executionAsyncResource = () => current?.resource ?? {};

export default { AsyncLocalStorage, AsyncResource, createHook, executionAsyncId, executionAsyncResource, triggerAsyncId };
