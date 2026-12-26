export const WeakRef = function (target: any): WeakRef {
  if (!new.target) throw new TypeError("Constructor WeakRef requires 'new'");

  if (!Porffor.object.isObjectOrSymbol(target)) throw new TypeError('Target for WeakRef needs to be an object or symbol');

  // target (cleared by the gc), job it was last kept alive for
  const out: WeakRef = Porffor.malloc(16);
  Porffor.IR.storeJv(out, 0, target);
  Porffor.IR.storeI32(out, 8, 0);
  Porffor.c`porf_weak_keep((u32)${out}.val);`;

  return out;
};

export const __WeakRef_prototype_deref = function (this: WeakRef) {
  const ref: i32 = Porffor.IR.ptr(this);
  const target: any = Porffor.IR.loadJv(ref, 0);
  if (target !== undefined) Porffor.c`porf_weak_keep((u32)${ref});`;
  return target;
};

export const __WeakRef_prototype_toString = function (this: WeakRef) { return '[object WeakRef]'; };
export const __WeakRef_prototype_toLocaleString = function (this: WeakRef) { return Porffor.callThis(__WeakRef_prototype_toString, this); };

export const __Porffor_canBeHeldWeakly = (v: any): boolean => {
  if (Porffor.type(v) == Porffor.TYPES.symbol) return __Symbol_keyFor(v) === undefined;
  return Porffor.object.isObject(v);
};

// container: { cells array @0, first cell that may be young @4 }
// cells: [ cleanupCallback, (target, heldValue, unregisterToken)... ], the gc holds targets and tokens weakly
// collected targets become -1 bits
export const FinalizationRegistry = function (cleanupCallback: any): FinalizationRegistry {
  if (!new.target) throw new TypeError("Constructor FinalizationRegistry requires 'new'");
  if (Porffor.type(cleanupCallback) != Porffor.TYPES.function) throw new TypeError('FinalizationRegistry cleanup callback is not a function');

  const cells: any[] = Porffor.array.new(4);
  cells[0] = cleanupCallback;

  const out: FinalizationRegistry = Porffor.malloc(8);
  Porffor.IR.storeI32(out, 0, cells);
  Porffor.IR.storeI32(out, 4, 1);
  return out;
};

export const __FinalizationRegistry_prototype_register = function (this: any, target: any, heldValue: any, unregisterToken: any): void {
  if (Porffor.type(this) != Porffor.TYPES.finalizationregistry) throw new TypeError('this is not a FinalizationRegistry');
  if (!__Porffor_canBeHeldWeakly(target)) throw new TypeError('FinalizationRegistry target cannot be held weakly');
  if (target === heldValue) throw new TypeError('FinalizationRegistry target and held value cannot be the same');
  if (!__Porffor_canBeHeldWeakly(unregisterToken)) {
    if (unregisterToken !== undefined) throw new TypeError('FinalizationRegistry unregister token cannot be held weakly');
  }

  const cells: any[] = Porffor.IR.loadI32(this, 0);
  // the gc only sees whole cells
  __Porffor_array_ensure(cells, cells.length + 3);
  Porffor.array.fastPush(cells, target);
  Porffor.array.fastPush(cells, heldValue);
  Porffor.array.fastPush(cells, unregisterToken);
  Porffor.IR.gcBarrier(this, Porffor.TYPES.finalizationregistry);
};

export const __FinalizationRegistry_prototype_unregister = function (this: any, unregisterToken: any): boolean {
  if (Porffor.type(this) != Porffor.TYPES.finalizationregistry) throw new TypeError('this is not a FinalizationRegistry');
  if (!__Porffor_canBeHeldWeakly(unregisterToken)) throw new TypeError('FinalizationRegistry unregister token cannot be held weakly');

  const cells: any[] = Porffor.IR.loadI32(this, 0);
  const entries: i32 = Porffor.IR.loadI32(cells, 4);
  const len: i32 = cells.length;
  let first: i32 = 1;
  Porffor.c`
  const jsbits token = porf_arr_pack(${unregisterToken});
  while (${first} < ${len} && ((jsbits*)(MEM + (u32)${entries}))[${first} + 2] != token) ${first} += 3;`;
  if (first == len) return false;

  let kept: i32 = first;
  for (let i: i32 = first + 3; i < len; i += 3) {
    if (cells[i + 2] === unregisterToken) continue;
    Porffor.IR.copy(entries + kept * 8, entries + i * 8, 24);
    kept += 3;
  }

  __Porffor_finalization_truncate(this, kept, Math.min(first, Porffor.IR.loadI32(this, 4)));
  return true;
};

// cells before young did not move
export const __Porffor_finalization_truncate = (registry: any, len: i32, young: i32): void => {
  const cells: any[] = Porffor.IR.loadI32(registry, 0);
  cells.length = len;
  Porffor.IR.storeI32(registry, 4, young);
  Porffor.IR.gcBarrier(registry, Porffor.TYPES.finalizationregistry);
};

// callbacks and held values of collected targets
const finalizationJobs: any[] = [];
// (callback, held) from the event loop, which handles what it throws
let invokeCallback: any = undefined;
export const __Porffor_finalization_setInvoke = (invoke: any): void => {
  invokeCallback = invoke;
};

// runs callbacks for targets collected since the last job
export const __Porffor_finalization_run = (): boolean => {
  while (true) {
    let registry: i32 = 0;
    Porffor.c`${registry} = (i32)porf_finalization_take();`;
    if (registry == 0) break;

    const cells: any[] = Porffor.IR.loadI32(registry, 0);
    const entries: i32 = Porffor.IR.loadI32(cells, 4);
    let kept: i32 = 1;
    for (let i: i32 = 1; i < cells.length; i += 3) {
      if (Porffor.IR.loadU64(entries + i * 8, 0) == -1) {
        Porffor.array.fastPush(finalizationJobs, cells[0]);
        Porffor.array.fastPush(finalizationJobs, cells[i + 1]);
        continue;
      }
      if (i != kept) Porffor.IR.copy(entries + kept * 8, entries + i * 8, 24);
      kept += 3;
    }
    __Porffor_finalization_truncate(Porffor.as(registry, Porffor.TYPES.finalizationregistry), kept, 1);
  }

  if (finalizationJobs.length == 0) return false;
  for (let i: i32 = 0; i < finalizationJobs.length; i += 2) {
    const callback: any = finalizationJobs[i];
    const held: any = finalizationJobs[i + 1];
    if (invokeCallback === undefined) callback(held);
      else invokeCallback(callback, held);
  }
  finalizationJobs.length = 0;
  return true;
};
