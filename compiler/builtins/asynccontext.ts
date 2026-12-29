// a Map of storages to their stores, carried through jobs, timers and i/o
export const __Porffor_AsyncLocalStorage = function (options: any): object {
  if (!new.target) throw new TypeError("Class constructor AsyncLocalStorage cannot be invoked without 'new'");
  const out: object = {};
  if (new.target === __Porffor_AsyncLocalStorage) Porffor.object.setPrototype(out, __Porffor_AsyncLocalStorage_prototype);
    else __Porffor_object_setPrototypeFromConstructor(out, new.target);
  let defaultValue: any = undefined, name: any = '';
  if (options !== undefined) {
    defaultValue = options.defaultValue;
    if (options.name !== undefined) name = options.name;
  }
  out._defaultValue = defaultValue;
  out.name = `${name}`;
  return out;
};

export const __Porffor_AsyncLocalStorage_prototype_getStore = function (this: any): any {
  const context: any = __Porffor_promise_getContext();
  if (Porffor.type(context) == Porffor.TYPES.map) {
    const store: any = Porffor.callThis(__Map_prototype_get, context, this);
    if (store !== undefined) return store;
    if (Porffor.callThis(__Map_prototype_has, context, this)) return undefined;
  }
  return this._defaultValue;
};

export const __Porffor_AsyncLocalStorage_prototype_enterWith = function (this: any, store: any): void {
  const context: any = __Porffor_promise_getContext(), next: Map = new Map();
  if (Porffor.type(context) == Porffor.TYPES.map) for (const x of context) Porffor.callThis(__Map_prototype_set, next, x[0], x[1]);
  Porffor.callThis(__Map_prototype_set, next, this, store);
  __Porffor_promise_setContext(next);
};

export const __Porffor_AsyncLocalStorage_prototype_disable = function (this: any): void {
  Porffor.callThis(__Porffor_AsyncLocalStorage_prototype_enterWith, this, undefined);
};

export const __Porffor_AsyncLocalStorage_prototype_run = function (this: any, store: any, callback: any, ...args: any[]): any {
  const outer: any = __Porffor_promise_getContext();
  Porffor.callThis(__Porffor_AsyncLocalStorage_prototype_enterWith, this, store);
  try {
    return callback(...args);
  } finally {
    __Porffor_promise_setContext(outer);
  }
};

export const __Porffor_AsyncLocalStorage_prototype_exit = function (this: any, callback: any, ...args: any[]): any {
  const outer: any = __Porffor_promise_getContext();
  Porffor.callThis(__Porffor_AsyncLocalStorage_prototype_enterWith, this, undefined);
  try {
    return callback(...args);
  } finally {
    __Porffor_promise_setContext(outer);
  }
};
