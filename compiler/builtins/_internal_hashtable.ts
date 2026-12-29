// shared ordered hash table core (Map/Set/WeakMap/WeakSet)
// container: { keys array @0, vals array or 0 @4, buckets @8, bucket capacity @12, tombstones @16, first live entry @20 }
// buckets: i32 slots, 0 = empty, -1 = deleted, else key index + 1. none up to 8 entries, those are gone through
// deleted dense entries: key type byte 0xff (value 0)
// the last entry of a replaced keys array is the new array, for live iterators

export const __Porffor_hashIdentity = (key: any): i32 => {
  let hash: i32 = Porffor.IR.ptr(key);
  hash = hash >>> 3;
  hash ^= hash >>> 16;
  hash *= 0x7feb352d;
  hash ^= hash >>> 15;
  return hash;
};

export const __Porffor_hashSvz = (key: any): i32 => {
  const t: i32 = Porffor.type(key);
  if (Porffor.fastOr(t == Porffor.TYPES.string, t == Porffor.TYPES.bytestring)) {
    return __Porffor_object_hash(key);
  }

  if (t == Porffor.TYPES.number) {
    if (key != key) return 0x7ff8;
    if (key == 0) return 0;

    // fold first: the identity path truncates f64 -> i32 saturating, sending every |key| >= 2^31 to one bucket
    const n: f64 = key;
    let hash: i32 = n;
    if (hash != n) hash = key % 2147483648;
    hash ^= hash >>> 16;
    hash *= 0x7feb352d;
    hash ^= hash >>> 15;
    return hash;
  }

  if (t == Porffor.TYPES.bigint) return __Porffor_hashSvz(__Porffor_bigint_toNumber(key));

  return __Porffor_hashIdentity(key);
};

export const __Porffor_hashtableFindSlot = (container: any, key: any, hash: i32): i32 => {
  const table: i32 = Porffor.IR.ptr(container);
  let found: i32 = -1;
  Porffor.c`${found} = porf_hash_find(${table}, ${key}, ${hash});`;
  return found;
};

export const __Porffor_hashtableScan = (container: any, key: any): i32 => {
  const table: i32 = Porffor.IR.ptr(container);
  let found: i32 = -1;
  Porffor.c`${found} = porf_hash_scan(${table}, ${key});`;
  return found;
};

export const __Porffor_hashtableInsert = (container: any, hash: i32, index: i32): void => {
  const buckets: i32 = Porffor.IR.loadI32(container, 8);
  const capacity: i32 = Porffor.IR.loadI32(container, 12);

  let slot: i32 = hash & (capacity - 1);
  while (true) {
    const entry: i32 = Porffor.IR.loadI32(buckets + slot * 4, 0);
    if (Porffor.fastOr(entry == 0, entry == -1)) {
      Porffor.IR.storeI32(buckets + slot * 4, 0, index + 1);
      return;
    }

    slot = (slot + 1) & (capacity - 1);
  }
};

export const __Porffor_hashtableRebuild = (container: any, capacity: i32): void => {
  const buckets: i32 = Porffor.malloc(capacity * 4);
  Porffor.IR.fill(buckets, 0, capacity * 4);
  Porffor.IR.storeI32(container, 8, buckets);
  Porffor.IR.storeI32(container, 12, capacity);
  Porffor.IR.gcBarrier(container, Porffor.type(container));

  const keys: any[] = Porffor.IR.loadI32(container, 0);
  const keysEntries: i32 = Porffor.IR.loadI32(keys, 4);
  const len: i32 = keys.length;
  for (let i: i32 = 0; i < len; i++) {
    const keyPtr: i32 = keysEntries + i * 8;
    if (Porffor.IR.loadU64(keyPtr, 0) == -1) continue;

    let key: any = Porffor.IR.loadJv(keyPtr, 0);

    __Porffor_hashtableInsert(container, __Porffor_hashSvz(key), i);
  }
};

// drops tombstones, callers rebuild the buckets
export const __Porffor_hashtableCompact = (container: any): void => {
  const keys: any[] = Porffor.IR.loadI32(container, 0);
  const keysEntries: i32 = Porffor.IR.loadI32(keys, 4);
  const len: i32 = keys.length;
  const outKeys: any[] = Porffor.array.new((len - Porffor.IR.loadI32(container, 16)) * 2);
  const outEntries: i32 = Porffor.IR.loadI32(outKeys, 4);
  const vals: i32 = Porffor.IR.loadI32(container, 4);
  let valsEntries: i32 = 0;
  if (vals != 0) valsEntries = Porffor.IR.loadI32(vals, 4);

  let out: i32 = 0;
  for (let i: i32 = 0; i < len; i++) {
    const keyPtr: i32 = keysEntries + i * 8;
    if (Porffor.IR.loadU64(keyPtr, 0) == -1) continue;

    Porffor.IR.copy(outEntries + out * 8, keyPtr, 8);
    if (vals != 0) Porffor.IR.copy(valsEntries + out * 8, valsEntries + i * 8, 8);
    out += 1;
  }

  outKeys.length = out;
  // no iterator is past the entry just added
  keys[len - 1] = outKeys;
  Porffor.IR.storeI32(container, 0, outKeys);
  Porffor.IR.gcBarrier(container, Porffor.type(container));
  if (vals != 0) {
    const valsArr: any[] = vals;
    valsArr.length = out;
    // moved entries can land on other cards
    Porffor.IR.gcBarrier(vals, Porffor.TYPES.array);
  }
  Porffor.IR.storeI32(container, 16, 0);
  Porffor.IR.storeI32(container, 20, 0);
};

export const __Porffor_hashtableClear = (container: any): void => {
  const keys: any[] = Porffor.IR.loadI32(container, 0);
  if (keys.length == 0) return;

  const outKeys: any[] = Porffor.array.new(4);
  keys[0] = outKeys;
  keys.length = 1;
  Porffor.IR.storeI32(container, 0, outKeys);

  const vals: i32 = Porffor.IR.loadI32(container, 4);
  if (vals != 0) {
    const valsArr: any[] = vals;
    valsArr.length = 0;
  }

  Porffor.IR.storeI32(container, 8, 0);
  Porffor.IR.storeI32(container, 12, 0);
  Porffor.IR.storeI32(container, 16, 0);
  Porffor.IR.storeI32(container, 20, 0);
  Porffor.IR.gcBarrier(container, Porffor.type(container));
};

// an index into replaced keys as one into the current ones
export const __Porffor_hashtableForward = (container: any, keys: any[], index: i32): i32 => {
  const current: i32 = Porffor.IR.loadI32(container, 0);
  while (Porffor.IR.ptr(keys) != current) {
    const entries: i32 = Porffor.IR.loadI32(keys, 4);
    const last: i32 = keys.length - 1;
    if (index > last) index = last;

    let live: i32 = 0;
    for (let i: i32 = 0; i < index; i++) {
      if (Porffor.IR.loadU64(entries + i * 8, 0) != -1) live++;
    }
    index = live;
    keys = keys[last];
  }
  return index;
};

export const __Porffor_hashtableLookup = (container: any, key: any): i32 => {
  const buckets: i32 = Porffor.IR.loadI32(container, 8);
  if (buckets == 0) return __Porffor_hashtableScan(container, key);

  const slot: i32 = __Porffor_hashtableFindSlot(container, key, __Porffor_hashSvz(key));
  if (slot == -1) return -1;
  return Porffor.IR.loadI32(buckets + slot * 4, 0) - 1;
};

export const __Porffor_hashtableAppend = (container: any, key: any, hash: i32): i32 => {
  const keys: any[] = Porffor.IR.loadI32(container, 0);
  const index: i32 = keys.length;
  Porffor.array.fastPush(keys, key);

  let buckets: i32 = Porffor.IR.loadI32(container, 8);
  if (buckets == 0) {
    // strings take longer to compare
    const type: i32 = Porffor.type(key);
    if (index < 4 || (index < 8 && type != Porffor.TYPES.string && type != Porffor.TYPES.bytestring)) return index;
    if (Porffor.IR.loadI32(container, 16) != 0) __Porffor_hashtableCompact(container);
    const live: i32 = (Porffor.IR.loadI32(container, 0) as any[]).length;
    if (live > 4) __Porffor_hashtableRebuild(container, 32);
    return live - 1;
  }

  const capacity: i32 = Porffor.IR.loadI32(container, 12);
  // grow at half load (tombstones occupy slots): probing goes one by one and compares strings
  if ((index + 1) * 2 > capacity) {
    if (Porffor.IR.loadI32(container, 16) != 0) __Porffor_hashtableCompact(container);
    const live: i32 = (Porffor.IR.loadI32(container, 0) as any[]).length;
    // else a table held near full compacts on every insert
    __Porffor_hashtableRebuild(container, live * 4 > capacity ? capacity * (capacity < 1024 ? 4 : 2) : capacity);
    return live - 1;
  }

  __Porffor_hashtableInsert(container, hash, index);
  return index;
};

// called directly by weakmaps so the gc never sees them as maps
export const __Porffor_hashtableSet = (container: any, key: any, value: any): void => {
  const vals: i32 = Porffor.IR.loadI32(container, 4);
  const valsArr: any[] = vals;
  // -0 is kept as 0
  if (Porffor.type(key) == Porffor.TYPES.number) if (key == 0) key = 0;

  let hash: i32 = 0;
  const buckets: i32 = Porffor.IR.loadI32(container, 8);
  if (buckets == 0) {
    const index: i32 = __Porffor_hashtableScan(container, key);
    if (index != -1) {
      if (vals != 0) valsArr[index] = value;
      return;
    }
  } else {
    hash = __Porffor_hashSvz(key);
    const slot: i32 = __Porffor_hashtableFindSlot(container, key, hash);
    if (slot != -1) {
      if (vals != 0) valsArr[Porffor.IR.loadI32(buckets + slot * 4, 0) - 1] = value;
      return;
    }
  }

  // push the value first so vals stays in sync if append compacts both arrays
  if (vals != 0) Porffor.array.fastPush(valsArr, value);
  __Porffor_hashtableAppend(container, key, hash);
};

export const __Porffor_hashtableTombstone = (container: any, key: any, index: any): void => {
  const keys: any[] = Porffor.IR.loadI32(container, 0);
  const keysEntries: i32 = Porffor.IR.loadI32(keys, 4);
  const buckets: i32 = Porffor.IR.loadI32(container, 8);

  if (buckets != 0) {
    const slot: i32 = __Porffor_hashtableFindSlot(container, key, __Porffor_hashSvz(key));
    Porffor.IR.storeI32(buckets + slot * 4, 0, -1);
  }

  const keyPtr: i32 = keysEntries + index * 8;
  Porffor.IR.storeU64(keyPtr, 0, -1);

  const vals: i32 = Porffor.IR.loadI32(container, 4);
  if (vals != 0) {
    const valPtr: i32 = Porffor.IR.loadI32(vals, 4) + index * 8;
    Porffor.IR.storeJv(valPtr, 0, undefined);
  }

  Porffor.IR.storeI32(container, 16, Porffor.IR.loadI32(container, 16) + 1);

  // else taking the oldest entry walks every one deleted before it
  let first: i32 = Porffor.IR.loadI32(container, 20);
  if (index == first) {
    const len: i32 = keys.length;
    while (first < len) {
      if (Porffor.IR.loadU64(keysEntries + first * 8, 0) != -1) break;
      first++;
    }
    Porffor.IR.storeI32(container, 20, first);
  }
};

export const __Porffor_hashtableNew = (withVals: boolean): any => {
  // container last: the gc does not trace it until the caller's barrier
  const keys: any[] = Porffor.array.new(4);
  let vals: any = 0;
  if (withVals) vals = Porffor.array.new(4);

  // 20 is the first entry that may be young in weakmaps
  const out: any = Porffor.malloc(24);
  Porffor.IR.storeI32(out, 0, keys);
  Porffor.IR.storeI32(out, 4, vals);
  Porffor.IR.storeI32(out, 8, 0);
  Porffor.IR.storeI32(out, 12, 0);
  Porffor.IR.storeI32(out, 16, 0);
  Porffor.IR.storeI32(out, 20, 0);

  return out;
};
