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

const withEntry = (key, value) => {
  const next = new Map(getContext());
  next.set(key, value);
  return next;
};

export class AsyncLocalStorage {
  constructor({ defaultValue, name = '' } = {}) {
    this._defaultValue = defaultValue;
    this.name = `${name}`;
  }

  getStore() {
    const context = getContext();
    const store = context?.get(this);
    return store === undefined && !context?.has(this) ? this._defaultValue : store;
  }

  run(store, callback, ...args) {
    return withContext(withEntry(this, store), callback, undefined, args);
  }

  exit(callback, ...args) {
    return withContext(withEntry(this, undefined), callback, undefined, args);
  }

  enterWith(store) {
    setContext(withEntry(this, store));
  }

  static snapshot() {
    const context = getContext();
    return (fn, ...args) => withContext(context, fn, undefined, args);
  }

  static bind(fn) {
    const context = getContext();
    return function (...args) {
      return withContext(context, fn, this, args);
    };
  }
}

const unsupported = message => codedError(Error, 'ERR_METHOD_NOT_IMPLEMENTED', `porffor: ${message}`);

export const createHook = () => ({
  enable() {
    throw unsupported('async_hooks.createHook() is not supported, async resources are not tracked (AsyncLocalStorage is supported)');
  },
  disable() {
    return this;
  }
});

// 1 is the top level, the others are AsyncResources
let nextAsyncId = 1;
let current = { id: 1, triggerId: 0, resource: {} };
// null in timers, jobs and i/o callbacks, which have no ids
Promise.resolve().then(() => {
  current = null;
});

const currentExecution = () => {
  if (current === null) throw unsupported('async ids and resources are only known in the main script and in AsyncResource scopes');
  return current;
};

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

export const executionAsyncId = () => currentExecution().id;
export const triggerAsyncId = () => currentExecution().triggerId;
export const executionAsyncResource = () => currentExecution().resource;

export default { AsyncLocalStorage, AsyncResource, createHook, executionAsyncId, executionAsyncResource, triggerAsyncId };
