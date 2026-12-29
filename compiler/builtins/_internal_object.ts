// __memory layout__
// per object (16):
//  size (u16, 2) and capacity (u16, 2), or for dictionaries size (u32, 4)
//  root flags (u8, 1):
//   inextensible - 0b0001
//   raw JSON - 0b0100
//   key index - 0b1000
//   on a cached prototype chain - 0b10000
//   key index stale - 0b100000
//   made an object as its prototype - 0b1000000
//   has deleted entries - 0b10000000
//  prototype type (u8, 1)
//  shape (u16, 2): id of the keys (0 = none: a dictionary of entries)
//  prototype (u32, 4)
//  values pointer (u32, 4): see __Porffor_object_valuesBytes, or for dictionaries the entries
// dictionaries have entries of 20:
//  key - hash (u32, 4)
//  key - value (u32, 4)
//  value (f64, 8) or accessor pair (u32, 4 each)
//  flags (u8, 1):
//   accessor - 0b0001
//   configurable - 0b0010
//   enumerable - 0b0100
//   writable - 0b1000
//   private - 0b10000, also on deleted entries (null symbols)
//  value - type (u8, 1)
//  key - type (u8, 1)
//  padding (u8, 1): 0xa0 | log2 of the capacity in the first entry
// 20-byte stride means the value payload is only 8-aligned every other entry: it needs unaligned loads/stores
// objects with a capacity of 16+ (a power of 2) keep a key index after their entries:
//  capacity * 2 slots of entry index + 1 (0 empty), open addressed by key hash, u16 or u32 past 32768
//  packed in the first 16 of every 20 bytes so the gc, which scans whole entries blocks, reads zero flags/types

// hash key for hashmap
export const __Porffor_object_hashMix = (hash: i32, word: i32): i32 => {
  hash += word * 3266489917;
  hash = (hash << 17) | (hash >>> 15);
  return hash * 668265263;
};

export const __Porffor_object_hashAvalanche = (hash: i32): i32 => {
  hash = (hash ^ (hash >>> 15)) * 2246822519;
  hash = (hash ^ (hash >>> 13)) * 3266489917;
  return hash ^ (hash >>> 16);
};

export const __Porffor_object_hash = (key: any): i32 => {
  if (Porffor.comptime.flag`hasType.symbol`) {
    if (Porffor.type(key) == Porffor.TYPES.symbol) {
      // symbols are equal by pointer
      let id: i32 = Porffor.IR.ptr(key);
      id = id >>> 3;
      id ^= id >>> 16;
      id *= 0x7feb352d;
      return id ^ (id >>> 15);
    }
  }

  // bytestring or string, xxh32-based hash
  let p: i32 = Porffor.IR.ptr(key);
  const len: i32 = Porffor.IR.loadI32(key, 0);
  let hash: i32 = 374761393;

  if (Porffor.type(key) == Porffor.TYPES.string) {
    const stringEnd: i32 = p + len * 2;
    let word: i32 = 0;
    let shift: i32 = 0;

    while (p < stringEnd) {
      const chr: i32 = Porffor.IR.loadU16(p, 4);
      p += 2;

      word |= (chr & 0xFF) << shift;
      shift += 8;
      if (shift == 32) {
        hash = __Porffor_object_hashMix(hash, word);
        word = 0;
        shift = 0;
      }

      const high: i32 = chr >> 8;
      if (high != 0) {
        word |= high << shift;
        shift += 8;
        if (shift == 32) {
          hash = __Porffor_object_hashMix(hash, word);
          word = 0;
          shift = 0;
        }
      }
    }

    if (shift != 0) hash = __Porffor_object_hashMix(hash, word);
    return __Porffor_object_hashAvalanche(hash);
  }

  const end: i32 = p + len;
  while (p + 4 <= end) {
    hash = __Porffor_object_hashMix(hash, Porffor.IR.loadI32(p, 4));
    p += 4;
  }

  if (p != end) {
    const mask: i32 = (1 << ((end - p) * 8)) - 1;
    hash = __Porffor_object_hashMix(hash, Porffor.IR.loadI32(p, 4) & mask);
  }

  return __Porffor_object_hashAvalanche(hash);
};

export const __Porffor_object_writeKey = (ptr: i32, key: any, hash: i32): void => {
  Porffor.IR.storeI32(ptr, 0, hash);

  Porffor.IR.storeI32(ptr, 4, key);
  Porffor.IR.storeU8(ptr, 18, Porffor.type(key));
};

export const __Porffor_object_size = (obj: any): i32 => {
  if (Porffor.IR.loadU16(obj, 6) == 0) return Porffor.IR.loadI32(obj, 0);
  return Porffor.IR.loadU16(obj, 0);
};

// shifts only use the low 5 bits
export const __Porffor_object_entriesCapacity = (entries: i32): i32 => 1 << Porffor.IR.loadU8(entries, 19);

export const __Porffor_object_new = (capacity: i32 = 4): object => {
  if (capacity > 8) capacity = ((capacity + 7) >> 3) << 3;
  const obj: object = Porffor.malloc(16 + __Porffor_object_valuesBytes(capacity));
  Porffor.IR.storeU16(obj, 0, 0);
  Porffor.IR.storeU16(obj, 2, capacity);
  Porffor.IR.storeU8(obj, 4, 0);
  Porffor.IR.storeU16(obj, 6, 1);
  Porffor.IR.storeU8(obj, 5, 0);
  Porffor.IR.storeI32(obj, 8, 0);
  Porffor.IR.storeI32(obj, 12, Porffor.IR.ptr(obj) + 16);
  return obj;
};

export const __Porffor_object_entriesPtr = (obj: any): i32 => {
  return Porffor.IR.loadI32(obj, 12);
};

export const __Porffor_object_valuesMoved = (obj: any, from: i32): void => {
  const owner: i32 = Porffor.IR.ptr(obj);
  Porffor.c`porf_gc_values_moved((u32)${owner}, (u32)${from});`;
};

export const __Porffor_object_ensureCapacity = (obj: any, needed: i32): i32 => {
  const entriesPtr: i32 = Porffor.IR.loadI32(obj, 12);
  if (Porffor.IR.loadU16(obj, 6) != 0) {
    let capacity: i32 = Porffor.IR.loadU16(obj, 2);
    if (needed <= capacity) return entriesPtr;

    if (capacity == 0) capacity = 1;
    while (capacity < needed) capacity *= 2;
    // copied slot by slot so slots past the size stay zero for the gc's whole-block scans
    if (capacity > 8) capacity = ((capacity + 7) >> 3) << 3;
    __Porffor_object_outgrown(Porffor.IR.loadU16(obj, 6), capacity);
    const values: i32 = Porffor.malloc(__Porffor_object_valuesBytes(capacity));
    const count: i32 = Porffor.IR.loadU16(obj, 0);
    for (let i: i32 = 0; i < count; i++) {
      Porffor.IR.storeF64(__Porffor_object_valueAt(values, i), 0, Porffor.IR.loadF64(__Porffor_object_valueAt(entriesPtr, i), 0));
      Porffor.IR.storeU8(__Porffor_object_typeAt(values, i), 0, Porffor.IR.loadU8(__Porffor_object_typeAt(entriesPtr, i), 0));
    }
    Porffor.IR.storeU16(obj, 2, capacity);
    Porffor.IR.storeI32(obj, 12, values);
    Porffor.IR.gcBarrier(obj, Porffor.TYPES.object);
    __Porffor_object_valuesMoved(obj, entriesPtr);
    return values;
  }

  let capacity: i32 = __Porffor_object_entriesCapacity(entriesPtr);
  if (needed <= capacity) return entriesPtr;

  if (Porffor.IR.loadU8(obj, 4) & 0b10000000) {
    __Porffor_object_compactEntries(obj);
    if (Porffor.IR.loadI32(obj, 0) * 4 <= capacity * 3) return entriesPtr;
  }
  capacity *= 2;

  const newEntriesPtr: i32 = Porffor.malloc(capacity * 20 + __Porffor_object_indexBytes(capacity));
  Porffor.IR.copy(newEntriesPtr, entriesPtr, Porffor.IR.loadI32(obj, 0) * 20);
  Porffor.IR.storeU8(newEntriesPtr, 19, Porffor.IR.loadU8(entriesPtr, 19) + 1);
  Porffor.IR.storeI32(obj, 12, newEntriesPtr);
  if (capacity >= 16) {
    Porffor.IR.storeU8(obj, 4, Porffor.IR.loadU8(obj, 4) | 0b1000);
    __Porffor_object_rebuildIndex(obj);
  }
  Porffor.IR.gcBarrier(obj, Porffor.TYPES.object);
  __Porffor_object_valuesMoved(obj, entriesPtr);
  return newEntriesPtr;
};

// moves entries over deleted ones
export const __Porffor_object_compactEntries = (obj: any): void => {
  const entriesPtr: i32 = Porffor.IR.loadI32(obj, 12);
  const size: i32 = Porffor.IR.loadI32(obj, 0);
  const padding: i32 = Porffor.IR.loadU8(entriesPtr, 19);
  let live: i32 = 0;
  for (let i: i32 = 0; i < size; i++) {
    const entryPtr: i32 = entriesPtr + i * 20;
    if (__Porffor_object_entryDeleted(entryPtr)) continue;
    if (live != i) Porffor.IR.copy(entriesPtr + live * 20, entryPtr, 20);
    live++;
  }

  // slots past the size stay zero for the gc's whole-block scans
  Porffor.IR.fill(entriesPtr + live * 20, 0, (size - live) * 20);
  Porffor.IR.storeU8(entriesPtr, 19, padding);
  Porffor.IR.storeI32(obj, 0, live);
  const flags: i32 = Porffor.IR.loadU8(obj, 4) & 0b01111111;
  Porffor.IR.storeU8(obj, 4, flags & 0b1000 ? flags | 0b100000 : flags);
};

export const __Porffor_object_entryDeleted = (entryPtr: i32): boolean => Porffor.fastAnd(Porffor.IR.loadI32(entryPtr, 4) == 0, Porffor.IR.loadU8(entryPtr, 18) == Porffor.TYPES.symbol);

// Object.prototype or Array.prototype (flag 0b0010) may have index keys
export const __Porffor_object_indexKeysUsed = (): i32 => {
  let used: i32 = 0;
  Porffor.c`${used} = porf_index_keys;`;
  return used;
};

// shaped objects keep only values, their shape's descriptors hold the keys
// shape node (24):
//  key hash (i32, 4), parent (u16, 2), key count (u16, 2), descriptors (u32, 4), key index (u32, 4, 0 until built),
//  key (u32, 4), flags (u8, 1), key type (u8, 1), kind (u8, 1), for roots: room objects outgrew (u8, 1)
// kind: 1 index keys, 2 flags other than plain, 4 own prototype
// roots: 1 empty, 2 object prototypes (keyed by the prototype ptr), 3 other prototypes
// descriptors (shared down a chain, children append): used (u32, 4), capacity (u32, 4), then per key (12):
//  hash (i32, 4), key (u32, 4), flags (u8, 1), key type (u8, 1)
let shapeTable: i32 = 0;
let shapeCount: i32 = 0;
// minor collections skip the first of them, see porf_gc_mark_shapes
let shapeOld: i32 = 0;
// number of roots given to prototypes without a constructor
let plainProtoRoots: i32 = 0;
let shapeCap: i32 = 0;

// transitions in an open addressed table of child ids (u16), keyed by (parent, key hash, flags)
let shapeHash: i32 = 0;
let shapeHashCap: i32 = 0;

export const __Porffor_object_shapeHashSlot = (shape: i32, hash: i32, flags: i32): i32 => {
  return __Porffor_object_hashAvalanche(hash ^ (shape << 16) ^ (flags << 8)) & (shapeHashCap - 1);
};

// at: a site's cache, the last prototype and its root shape
export const __Porffor_object_newFrom = (proto: any, capacity: i32, at: i32): object => {
  if (Porffor.type(proto) == Porffor.TYPES.object) if (Porffor.fastAnd(Porffor.IR.ptr(proto) != 0, Porffor.IR.loadI32(at, 0) == Porffor.IR.ptr(proto))) {
    const shape: i32 = Porffor.IR.loadI32(at, 4);
    const room: i32 = Porffor.IR.loadU8(shapeTable + shape * 24, 23);
    const obj: object = __Porffor_object_new(room > capacity ? room : capacity);
    Porffor.IR.storeU16(obj, 6, shape);
    Porffor.IR.storeI32(obj, 8, proto);
    Porffor.IR.storeU8(obj, 5, Porffor.TYPES.object);
    return obj;
  }

  const obj: object = __Porffor_object_new(capacity);
  __Porffor_object_setPrototype(obj, proto);
  if (Porffor.type(proto) == Porffor.TYPES.object) if (Porffor.IR.loadU16(obj, 6) > 3) {
    Porffor.IR.storeI32(at, 0, Porffor.IR.ptr(proto));
    Porffor.IR.storeI32(at, 4, Porffor.IR.loadU16(obj, 6));
  }
  return obj;
};

// objects like this one get that room from the start
export const __Porffor_object_outgrown = (shape: i32, capacity: i32): void => {
  if (capacity > 8) return;
  while (shape > 3) {
    const node: i32 = shapeTable + shape * 24;
    const parent: i32 = Porffor.IR.loadU16(node, 4);
    if (Porffor.fastOr(parent == 2, parent == 3)) {
      if (Porffor.IR.loadU8(node, 23) < capacity) Porffor.IR.storeU8(node, 23, capacity);
      return;
    }
    shape = parent;
  }
};

export const __Porffor_object_shapeDescriptors = (shape: i32): i32 => Porffor.IR.loadI32(shapeTable + shape * 24, 8);

export const __Porffor_object_shapeKey = (shape: i32): i32 => Porffor.IR.loadI32(shapeTable + shape * 24, 16);

export const __Porffor_object_shapeKind = (shape: i32): i32 => Porffor.IR.loadU8(shapeTable + shape * 24, 22);

// child of shape adding key with flags (the prototype for roots 2 and 3), 0 when out of shapes, symbols by pointer
export const __Porffor_object_shapeTransition = (shape: i32, key: any, hash: i32, flags: i32): i32 => {
  let id: i32 = hash;
  if (Porffor.type(key) == Porffor.TYPES.symbol) id = Porffor.IR.ptr(key);
  if (shapeTable == 0) {
    shapeCap = 1024;
    shapeCount = 4;
    shapeTable = Porffor.malloc(shapeCap * 24);
    shapeHashCap = 4096;
    shapeHash = Porffor.malloc(shapeHashCap * 2);
  }

  let slot: i32 = __Porffor_object_shapeHashSlot(shape, id, flags);
  while (true) {
    const child: i32 = Porffor.IR.loadU16(shapeHash + slot * 2, 0);
    if (child == 0) break;
    const node: i32 = shapeTable + child * 24;
    if (Porffor.fastAnd(Porffor.IR.loadU16(node, 4) == shape, Porffor.IR.loadI32(node, 0) == id, Porffor.IR.loadU8(node, 20) == flags)) {
      if (Porffor.fastOr(shape == 2, shape == 3, Porffor.IR.loadI32(node, 16) == Porffor.IR.ptr(key))) return child;
      const keyType: i32 = Porffor.IR.loadU8(node, 21);
      if (Porffor.fastAnd(Porffor.type(key) != Porffor.TYPES.symbol, keyType != Porffor.TYPES.symbol)) if (Porffor.strcmp(key, Porffor.as(Porffor.IR.loadI32(node, 16), keyType))) return child;
    }
    slot = (slot + 1) & (shapeHashCap - 1);
  }

  if (shapeCount >= 65535) return 0;
  // a key whose hash the shape already has makes a dictionary, shapes can't tell them apart
  if (Porffor.fastAnd(shape != 2, shape != 3)) if (__Porffor_object_shapeFind(shape, hash) != 0) return 0;
  // capped so Object.create(obj) can't exhaust shapes
  if (shape == 2) if (Porffor.IR.ptr(key) != 0) if (__Porffor_object_find(key, 'constructor', __Porffor_object_hash('constructor')) == 0) {
    const protoFlags: i32 = Porffor.IR.loadU8(key, 4);
    if (Porffor.fastAnd(plainProtoRoots >= 512, (protoFlags & 0b1000000) == 0)) {
      Porffor.IR.storeU8(key, 4, protoFlags | 0b1000000);
      return 0;
    }
    if (plainProtoRoots >= 2048) return 0;
    plainProtoRoots++;
  }
  if (shapeCount >= shapeCap) {
    const newTable: i32 = Porffor.malloc(shapeCap * 48);
    Porffor.IR.copy(newTable, shapeTable, shapeCap * 24);
    shapeTable = newTable;
    shapeCap *= 2;
  }

  const parent: i32 = shapeTable + shape * 24;
  const child: i32 = shapeCount++;
  const node: i32 = shapeTable + child * 24;
  Porffor.IR.storeI32(node, 0, id);
  Porffor.IR.storeU16(node, 4, shape);
  Porffor.IR.storeU8(node, 20, flags);
  Porffor.IR.storeU16(shapeHash + slot * 2, 0, child);

  if (Porffor.fastAnd(shape != 2, shape != 3)) {
    const count: i32 = Porffor.IR.loadU16(parent, 6);
    Porffor.IR.storeI32(node, 16, Porffor.IR.ptr(key));
    Porffor.IR.storeU8(node, 21, Porffor.type(key));
    Porffor.IR.storeU16(node, 6, count + 1);
    let kind: i32 = Porffor.IR.loadU8(parent, 22);
    if (__Porffor_array_propertyKeyIndex(key) != -1) kind |= 1;
    if (flags != 0b1110) kind |= 2;
    Porffor.IR.storeU8(node, 22, kind);

    // append to the parent's descriptors while they end at it, else copy its prefix
    let desc: i32 = Porffor.IR.loadI32(parent, 8);
    if (Porffor.fastOr(desc == 0, Porffor.IR.loadI32(desc, 0) != count, Porffor.IR.loadI32(desc, 4) == count)) {
      let cap: i32 = count * 2;
      if (cap < 4) cap = 4;
      const newDesc: i32 = Porffor.malloc(8 + cap * 12);
      if (count > 0) Porffor.IR.copy(newDesc + 8, desc + 8, count * 12);
      Porffor.IR.storeI32(newDesc, 4, cap);
      desc = newDesc;
    }

    const d: i32 = desc + 8 + count * 12;
    Porffor.IR.storeI32(d, 0, hash);
    Porffor.IR.storeI32(d, 4, Porffor.IR.ptr(key));
    Porffor.IR.storeU8(d, 8, flags);
    Porffor.IR.storeU8(d, 9, Porffor.type(key));
    Porffor.IR.storeI32(desc, 0, count + 1);
    Porffor.IR.storeI32(node, 8, desc);
    // allocating the descriptors can collect
    if (child < shapeOld) shapeOld = child;
  } else Porffor.IR.storeU8(node, 22, 4);


  // keep under half full: rehash every shape but the roots
  if (shapeCount * 2 > shapeHashCap) {
    shapeHashCap *= 2;
    shapeHash = Porffor.malloc(shapeHashCap * 2);
    for (let i: i32 = 4; i < shapeCount; i++) {
      const base: i32 = shapeTable + i * 24;
      let s2: i32 = __Porffor_object_shapeHashSlot(Porffor.IR.loadU16(base, 4), Porffor.IR.loadI32(base, 0), Porffor.IR.loadU8(base, 20));
      while (Porffor.IR.loadU16(shapeHash + s2 * 2, 0) != 0) s2 = (s2 + 1) & (shapeHashCap - 1);
      Porffor.IR.storeU16(shapeHash + s2 * 2, 0, i);
    }
  }
  return child;
};

// index + 1 of hash in a shape's keys, 0 if absent, 12+ keys via a lazily built index
export const __Porffor_object_shapeFind = (shape: i32, hash: i32): i32 => {
  // no keys, and no table before the first transition
  if (shape == 1) return 0;
  const node: i32 = shapeTable + shape * 24;
  const count: i32 = Porffor.IR.loadU16(node, 6);
  if (count >= 12) return __Porffor_object_shapeFindIndexed(node, count, hash);
  const desc: i32 = Porffor.IR.loadI32(node, 8) + 8;
  for (let i: i32 = 0; i < count; i++) {
    if (Porffor.IR.loadI32(desc + i * 12, 0) == hash) return i + 1;
  }
  return 0;
};

export const __Porffor_object_shapeFindIndexed = (node: i32, count: i32, hash: i32): i32 => {
  const desc: i32 = Porffor.IR.loadI32(node, 8);
  let index: i32 = Porffor.IR.loadI32(node, 12);
  let mask: i32 = 32;
  while (mask < count * 2) mask *= 2;
  mask -= 1;
  if (index == 0) {
    index = Porffor.malloc((mask + 1) * 2);
    const id: i32 = (node - shapeTable) / 24;
    if (id < shapeOld) shapeOld = id;
    for (let i: i32 = 0; i < count; i++) {
      let s: i32 = Porffor.IR.loadI32(desc + 8 + i * 12, 0) & mask;
      while (Porffor.IR.loadU16(index + s * 2, 0) != 0) s = (s + 1) & mask;
      Porffor.IR.storeU16(index + s * 2, 0, i + 1);
    }
    Porffor.IR.storeI32(node, 12, index);
  }

  let s: i32 = hash & mask;
  while (true) {
    const i: i32 = Porffor.IR.loadU16(index + s * 2, 0);
    if (i == 0) return 0;
    if (Porffor.IR.loadI32(desc + 8 + (i - 1) * 12, 0) == hash) return i;
    s = (s + 1) & mask;
  }
};

// values: groups of 8 slots, 8 types (u8) then 8 values (f64), up to 8 slots as one partial group
export const __Porffor_object_valuesBytes = (capacity: i32): i32 => {
  if (capacity <= 8) return 8 + capacity * 8;
  return capacity * 9;
};

export const __Porffor_object_valueAt = (values: i32, i: i32): i32 => values + 8 + i * 8 + ((i >> 3) << 3);
export const __Porffor_object_typeAt = (values: i32, i: i32): i32 => values + i + ((i >> 3) << 6);

// accessor slots hold their getter and setter (u32 each) as their value, with this type
export const __Porffor_object_accessorType = (): i32 => 255;

// to 20 byte entries (shape 0), for anything shapes do not describe
export const __Porffor_object_dictionary = (obj: any): void => {
  const shape: i32 = Porffor.IR.loadU16(obj, 6);
  if (shape == 0) return;
  __Porffor_object_icInvalidate(obj);

  const size: i32 = Porffor.IR.loadU16(obj, 0);
  const desc: i32 = __Porffor_object_shapeDescriptors(shape);
  const entries: i32 = __Porffor_object_valuesToEntries(obj);
  for (let i: i32 = 0; i < size; i++) {
    const entryPtr: i32 = entries + i * 20;
    const d: i32 = desc + 8 + i * 12;
    Porffor.IR.storeI32(entryPtr, 0, Porffor.IR.loadI32(d, 0));
    Porffor.IR.storeI32(entryPtr, 4, Porffor.IR.loadI32(d, 4));
    Porffor.IR.storeU8(entryPtr, 16, Porffor.IR.loadU8(d, 8));
    Porffor.IR.storeU8(entryPtr, 18, Porffor.IR.loadU8(d, 9));
  }
  Porffor.IR.gcBarrier(obj, Porffor.TYPES.object);
};

// shaped values to entries without keys or flags, which the caller writes before its gc barrier
export const __Porffor_object_valuesToEntries = (obj: any): i32 => {
  const size: i32 = Porffor.IR.loadU16(obj, 0);
  const values: i32 = Porffor.IR.loadI32(obj, 12);
  let logCapacity: i32 = 2;
  while ((1 << logCapacity) < size) logCapacity++;
  const capacity: i32 = 1 << logCapacity;

  const entries: i32 = Porffor.malloc(capacity * 20 + __Porffor_object_indexBytes(capacity));
  Porffor.IR.storeU8(entries, 19, 0xa0 | logCapacity);
  for (let i: i32 = 0; i < size; i++) {
    const entryPtr: i32 = entries + i * 20;
    Porffor.IR.storeUnF64(entryPtr, 8, Porffor.IR.loadF64(__Porffor_object_valueAt(values, i), 0));
    Porffor.IR.storeU8(entryPtr, 17, Porffor.IR.loadU8(__Porffor_object_typeAt(values, i), 0));
  }

  Porffor.IR.storeI32(obj, 0, size);
  Porffor.IR.storeI32(obj, 12, entries);
  Porffor.IR.storeU16(obj, 6, 0);
  if (capacity >= 16) Porffor.IR.storeU8(obj, 4, Porffor.IR.loadU8(obj, 4) | 0b101000);
  __Porffor_object_valuesMoved(obj, values);
  return entries;
};

// slot index + 1 of a key in either layout, 0 if absent
export const __Porffor_object_find = (obj: any, key: any, hash: i32): i32 => {
  if (Porffor.IR.ptr(obj) == 0) return 0;
  const shape: i32 = Porffor.IR.loadU16(obj, 6);
  if (shape == 0) {
    const entryPtr: i32 = __Porffor_object_lookupEntry(obj, key, hash);
    if (entryPtr == 0) return 0;
    return (entryPtr - Porffor.IR.loadI32(obj, 12)) / 20 + 1;
  }

  if (Porffor.comptime.flag`hasType.symbol`) {
    if (Porffor.type(key) == Porffor.TYPES.symbol) {
      const i: i32 = __Porffor_object_shapeFind(shape, hash);
      if (i != 0) if (Porffor.IR.loadI32(__Porffor_object_shapeDescriptors(shape) + 8 + (i - 1) * 12, 4) != Porffor.IR.ptr(key)) return 0;
      return i;
    }
  }
  // shapes find keys by hash, which another key can share (no shape holds both)
  const i: i32 = __Porffor_object_shapeFind(shape, hash);
  if (i != 0) {
    const d: i32 = __Porffor_object_shapeDescriptors(shape) + 8 + (i - 1) * 12;
    if (Porffor.IR.loadI32(d, 4) != Porffor.IR.ptr(key)) {
      if (Porffor.IR.loadU8(d, 9) == Porffor.TYPES.symbol) return 0;
      if (!Porffor.strcmp(key, Porffor.as(Porffor.IR.loadI32(d, 4), Porffor.IR.loadU8(d, 9)))) return 0;
    }
  }
  return i;
};

export const __Porffor_object_slotFlags = (obj: any, i: i32): i32 => {
  const shape: i32 = Porffor.IR.loadU16(obj, 6);
  if (shape == 0) return Porffor.IR.loadU8(Porffor.IR.loadI32(obj, 12) + i * 20, 16);
  return Porffor.IR.loadU8(__Porffor_object_shapeDescriptors(shape) + 8 + i * 12, 8);
};

export const __Porffor_object_slotHash = (obj: any, i: i32): i32 => {
  const shape: i32 = Porffor.IR.loadU16(obj, 6);
  if (shape == 0) return Porffor.IR.loadI32(Porffor.IR.loadI32(obj, 12) + i * 20, 0);
  return Porffor.IR.loadI32(__Porffor_object_shapeDescriptors(shape) + 8 + i * 12, 0);
};

export const __Porffor_object_slotKey = (obj: any, i: i32): any => {
  const shape: i32 = Porffor.IR.loadU16(obj, 6);
  if (shape == 0) {
    const entryPtr: i32 = Porffor.IR.loadI32(obj, 12) + i * 20;
    return Porffor.as(Porffor.IR.loadI32(entryPtr, 4), Porffor.IR.loadU8(entryPtr, 18));
  }
  const d: i32 = __Porffor_object_shapeDescriptors(shape) + 8 + i * 12;
  return Porffor.as(Porffor.IR.loadI32(d, 4), Porffor.IR.loadU8(d, 9));
};

// address of a slot's value (or accessor pair), its type at +9 for entries
export const __Porffor_object_slotPtr = (obj: any, i: i32): i32 => {
  if (Porffor.IR.loadU16(obj, 6) == 0) return Porffor.IR.loadI32(obj, 12) + i * 20 + 8;
  return __Porffor_object_valueAt(Porffor.IR.loadI32(obj, 12), i);
};

export const __Porffor_object_slotValue = (obj: any, i: i32): any => {
  if (Porffor.IR.loadU16(obj, 6) == 0) return __Porffor_object_readValue(Porffor.IR.loadI32(obj, 12) + i * 20);
  const values: i32 = Porffor.IR.loadI32(obj, 12);
  return Porffor.as(Porffor.IR.loadF64(__Porffor_object_valueAt(values, i), 0), Porffor.IR.loadU8(__Porffor_object_typeAt(values, i), 0));
};


export const __Porffor_rope_flat = (value: any): any => {
  if (Porffor.type(value) != Porffor.TYPES.__porffor_rope) return value;
  let out: any = value;
  Porffor.c`${out} = porf_rope_flat(${value});`;
  return out;
};

// string a + b, may extend a in place: strseal before it escapes
export const __Porffor_strappend = (a: any, b: any): any => {
  let out: any = a;
  Porffor.c`${out} = porf_str_append(${a}, ${b});`;
  return out;
};

export const __Porffor_strseal = (a: any): any => {
  Porffor.c`porf_str_seal(${a});`;
  return a;
};

// obj[key] += b: strings may become or extend ropes, which only own data properties keep
export const __Porffor_rope_add = (a: any, b: any): any => {
  if ((Porffor.type(b) | 0b10000000) == Porffor.TYPES.bytestring) {
    let out: any = a;
    Porffor.c`${out} = porf_rope_add(${a}, ${b});`;
    return out;
  }
  return __Porffor_add(__Porffor_rope_flat(a), b);
};

// a dictionary's rope as stored, shaped objects never hold one so they take the inline cache
export const __Porffor_object_getAppend = (obj: any, key: any, hash: i32, ic: i32): any => {
  if (Porffor.fastAnd(Porffor.type(obj) == Porffor.TYPES.object, Porffor.IR.ptr(obj) != 0) && Porffor.IR.loadU16(obj, 6) == 0) {
    const slot: i32 = __Porffor_object_find(obj, key, hash);
    const entryPtr: i32 = Porffor.IR.loadI32(obj, 12) + (slot - 1) * 20;
    if (slot != 0 && (Porffor.IR.loadU8(entryPtr, 16) & 0b0001) == 0) return Porffor.as(Porffor.IR.loadUnF64(entryPtr, 8), Porffor.IR.loadU8(entryPtr, 17));
  }
  if (ic != 0) return __Porffor_object_get_ic(obj, Porffor.IR.ptr(key), ic);
  return __Porffor_object_get_withHash(obj, key, hash);
};

export const __Porffor_object_setAppend = (obj: any, key: any, hash: i32, value: any, strict: i32): any => {
  if (Porffor.fastAnd(Porffor.type(obj) == Porffor.TYPES.object, Porffor.IR.ptr(obj) != 0)) {
    const slot: i32 = __Porffor_object_find(obj, key, hash);
    if (Porffor.fastAnd(slot != 0, (__Porffor_object_slotFlags(obj, slot - 1) & 0b1001) == 0b1000)) {
      // only dictionaries hold ropes, so shaped reads and inline caches never check
      __Porffor_object_dictionary(obj);
      __Porffor_object_slotWrite(obj, slot - 1, value);
      return value;
    }
  }
  value = __Porffor_rope_flat(value);
  if (strict) return __Porffor_object_setStrict_withHash(obj, key, value, hash);
  return __Porffor_object_set_withHash(obj, key, value, hash);
};

export const __Porffor_object_slotWrite = (obj: any, i: i32, value: any): void => {
  if (Porffor.IR.loadU16(obj, 6) == 0) {
    const entryPtr: i32 = Porffor.IR.loadI32(obj, 12) + i * 20;
    Porffor.IR.storeUnF64(entryPtr, 8, value);
    Porffor.IR.storeU8(entryPtr, 17, Porffor.type(value));
  } else {
    const values: i32 = Porffor.IR.loadI32(obj, 12);
    Porffor.IR.storeF64(__Porffor_object_valueAt(values, i), 0, value);
    Porffor.IR.storeU8(__Porffor_object_typeAt(values, i), 0, Porffor.type(value));
  }
  Porffor.IR.gcBarrierValue(obj, Porffor.TYPES.object, value);
};

export const __Porffor_object_slotGetter = (obj: any, i: i32): Function|undefined => {
  const out: Function = Porffor.IR.loadI32(__Porffor_object_slotPtr(obj, i), 0);
  if (Porffor.IR.ptr(out) == 0) return undefined;
  return out;
};

export const __Porffor_object_slotSetter = (obj: any, i: i32): Function|undefined => {
  const out: Function = Porffor.IR.loadI32(__Porffor_object_slotPtr(obj, i), 4);
  if (Porffor.IR.ptr(out) == 0) return undefined;
  return out;
};

export const __Porffor_object_slotRead = (obj: any, i: i32, receiver: any): any => {
  if (__Porffor_object_slotFlags(obj, i) & 0b0001) {
    const get: Function = __Porffor_object_slotGetter(obj, i);
    if (Porffor.IR.ptr(get) == 0) return undefined;
    return Porffor.callThis(get, receiver);
  }
  return __Porffor_object_slotValue(obj, i);
};

// bumped when a cached prototype changes
let icEpoch: i32 = 0;

// 1024 of [key address, length, shape, found], cleared by collections
// then 1024 of [key address, length, shape, shape with the key added, epoch]
let keyCache: i32 = 0;
let keyCacheHit: i32 = 0;
let keyCacheAbsent: boolean = false;
// index + 1 with flags << 16, 0 when absent, -1 for dictionaries and other keys
export const __Porffor_object_keyIndex = (obj: any, key: any): i32 => {
  const shape: i32 = Porffor.IR.loadU16(obj, 6);
  if (shape == 0) return -1;
  const ptr: i32 = Porffor.IR.ptr(key);
  let len: i32 = -1;
  if (Porffor.type(key) == Porffor.TYPES.bytestring) len = Porffor.IR.loadI32(ptr, 0);
    else if (Porffor.type(key) != Porffor.TYPES.symbol) return -1;
  if (keyCache == 0) {
    keyCache = Porffor.malloc(1024 * 40);
    Porffor.IR.fill(keyCache, 0, 1024 * 40);
  }

  const p: i32 = keyCache + (((ptr >>> 3) ^ (ptr >>> 12) ^ (shape * 37)) & 1023) * 16;
  if (Porffor.fastAnd(Porffor.IR.loadI32(p, 0) == ptr, Porffor.IR.loadI32(p, 4) == len, Porffor.IR.loadI32(p, 8) == shape)) {
    keyCacheHit = 1;
    const known: i32 = Porffor.IR.loadI32(p, 12);
    if (known >= 0) {
      keyCacheAbsent = false;
      return known;
    }
    keyCacheAbsent = known == (icEpoch | 0x80000000);
    return 0;
  }
  keyCacheHit = 0;

  let found: i32 = __Porffor_object_find(obj, key, __Porffor_object_hash(key));
  if (found != 0) found |= __Porffor_object_slotFlags(obj, found - 1) << 16;
  Porffor.IR.storeI32(p, 0, ptr);
  Porffor.IR.storeI32(p, 4, len);
  Porffor.IR.storeI32(p, 8, shape);
  Porffor.IR.storeI32(p, 12, found);
  return found;
};

export const __Porffor_object_knownEntry = (obj: any, key: any): i32 => {
  if (Porffor.fastOr(Porffor.IR.loadU16(obj, 6) != 0, keyCache == 0, Porffor.type(key) != Porffor.TYPES.bytestring)) return 0;
  const ptr: i32 = Porffor.IR.ptr(key);
  const i: i32 = Porffor.IR.loadI32(keyCache + 36864 + (((ptr >>> 3) ^ (ptr >>> 13) ^ (Porffor.IR.ptr(obj) >>> 4)) & 1023) * 4, 0);
  if (i >= Porffor.IR.loadI32(obj, 0)) return 0;
  const entryPtr: i32 = Porffor.IR.loadI32(obj, 12) + i * 20;
  return Porffor.fastAnd(Porffor.IR.loadI32(entryPtr, 4) == ptr, Porffor.IR.loadU8(entryPtr, 18) == Porffor.TYPES.bytestring) ? entryPtr : 0;
};
export const __Porffor_object_learnEntry = (obj: any, key: any, i: i32): void => {
  if (Porffor.fastOr(keyCache == 0, Porffor.type(key) != Porffor.TYPES.bytestring)) return;
  const ptr: i32 = Porffor.IR.ptr(key);
  Porffor.IR.storeI32(keyCache + 36864 + (((ptr >>> 3) ^ (ptr >>> 13) ^ (Porffor.IR.ptr(obj) >>> 4)) & 1023) * 4, 0, i);
};

export const __Porffor_object_keySeen = (): boolean => keyCacheHit == 1;

export const __Porffor_object_knownAbsent = (obj: any): boolean => {
  const proto: i32 = Porffor.IR.loadI32(obj, 8);
  if (keyCacheHit == 0) return false;
  return Porffor.fastAnd(keyCacheAbsent, Porffor.fastOr(proto == 0, (Porffor.IR.loadU8(proto, 4) & 0b10000) != 0));
};

export const __Porffor_object_learnAbsent = (obj: any, key: any): void => {
  const shape: i32 = Porffor.IR.loadU16(obj, 6);
  if (Porffor.fastOr(shape == 0, keyCache == 0)) return;
  const ptr: i32 = Porffor.IR.ptr(key);
  const p: i32 = keyCache + (((ptr >>> 3) ^ (ptr >>> 12) ^ (shape * 37)) & 1023) * 16;
  if (Porffor.fastOr(Porffor.IR.loadI32(p, 0) != ptr, Porffor.IR.loadI32(p, 8) != shape, Porffor.IR.loadI32(p, 12) > 0)) return;
  if (__Porffor_object_icFlagChain(obj)) Porffor.IR.storeI32(p, 12, icEpoch | 0x80000000);
};

export const __Porffor_object_appendKnown = (obj: any, key: any, value: any): boolean => {
  const shape: i32 = Porffor.IR.loadU16(obj, 6);
  const ptr: i32 = Porffor.IR.ptr(key);
  const p: i32 = keyCache + 16384 + (((ptr >>> 3) ^ (ptr >>> 12) ^ (shape * 37)) & 1023) * 20;
  if (Porffor.fastOr(Porffor.IR.loadI32(p, 0) != ptr, Porffor.IR.loadI32(p, 8) != shape, Porffor.IR.loadI32(p, 16) != icEpoch, Porffor.IR.loadU8(obj, 4) != 0)) return false;
  if (Porffor.type(key) != Porffor.TYPES.bytestring) return false;
  if (Porffor.IR.loadI32(p, 4) != Porffor.IR.loadI32(ptr, 0)) return false;
  const proto: i32 = Porffor.IR.loadI32(obj, 8);
  if (proto != 0) if ((Porffor.IR.loadU8(proto, 4) & 0b10000) == 0) return false;

  // before what follows can collect
  const next: i32 = Porffor.IR.loadI32(p, 12);
  const size: i32 = Porffor.IR.loadU16(obj, 0);
  const values: i32 = __Porffor_object_ensureCapacity(obj, size + 1);
  Porffor.IR.storeF64(__Porffor_object_valueAt(values, size), 0, value);
  Porffor.IR.storeU8(__Porffor_object_typeAt(values, size), 0, Porffor.type(value));
  Porffor.IR.storeU16(obj, 0, size + 1);
  Porffor.IR.storeU16(obj, 6, next);
  Porffor.IR.gcBarrierValue(obj, Porffor.TYPES.object, value);
  return true;
};
export const __Porffor_object_appendLearn = (obj: any, key: any, hash: i32, shape: i32, size: i32): void => {
  if (Porffor.type(key) != Porffor.TYPES.bytestring) return;
  const next: i32 = Porffor.IR.loadU16(obj, 6);
  if (Porffor.fastOr(next == 0, Porffor.IR.loadU16(obj, 0) != size + 1)) return;
  if (__Porffor_object_find(obj, key, hash) != size + 1) return;
  if ((__Porffor_object_slotFlags(obj, size) & 0b1111) != 0b1110) return;
  if (!__Porffor_object_icFlagLacking(obj, key, hash)) return;

  const ptr: i32 = Porffor.IR.ptr(key);
  const p: i32 = keyCache + 16384 + (((ptr >>> 3) ^ (ptr >>> 12) ^ (shape * 37)) & 1023) * 20;
  Porffor.IR.storeI32(p, 0, ptr);
  Porffor.IR.storeI32(p, 4, Porffor.IR.loadI32(ptr, 0));
  Porffor.IR.storeI32(p, 8, shape);
  Porffor.IR.storeI32(p, 12, next);
  Porffor.IR.storeI32(p, 16, icEpoch);
};

// program names are few, they can't make too many shapes
let namedKey: boolean = false;
// adds an absent key with flags, returns its index (the caller writes the value or accessor pair)
export const __Porffor_object_add = (obj: any, key: any, hash: i32, flags: i32): i32 => {
  __Porffor_object_icInvalidate(obj);
  if (Porffor.IR.loadU8(obj, 4) & 0b0010) {
    const keyType: i32 = Porffor.type(key);
    if (Porffor.fastOr(keyType == Porffor.TYPES.string, keyType == Porffor.TYPES.bytestring)) {
      const keyPtr: i32 = Porffor.IR.ptr(key);
      if (Porffor.IR.loadI32(keyPtr, 0) > 0) {
        let c: i32 = Porffor.IR.loadU8(keyPtr, 4);
        if (keyType == Porffor.TYPES.string) c = Porffor.IR.loadU16(keyPtr, 4);
        if (Porffor.fastAnd(c >= 48, c <= 57)) Porffor.c`porf_index_keys = 1;`;
      }
    }
  }

  const size: i32 = __Porffor_object_size(obj);
  const shape: i32 = Porffor.IR.loadU16(obj, 6);
  if (shape != 0) {
    // large classes stay shaped, other big objects become dictionaries
    let limit: i32 = 64;
    if (Porffor.fastOr(namedKey, flags == 0b1010)) limit = 2048;
    namedKey = false;
    let next: i32 = 0;
    if (size < limit) next = __Porffor_object_shapeTransition(shape, key, hash, flags);
    if (next != 0) {
      const values: i32 = __Porffor_object_ensureCapacity(obj, size + 1);
      Porffor.IR.storeU8(__Porffor_object_typeAt(values, size), 0, 0);
      Porffor.IR.storeU16(obj, 0, size + 1);
      Porffor.IR.storeU16(obj, 6, next);
      return size;
    }
    __Porffor_object_dictionary(obj);
  }

  const entriesPtr: i32 = __Porffor_object_ensureCapacity(obj, size + 1);
  // may have compacted
  const i: i32 = Porffor.IR.loadI32(obj, 0);
  const entryPtr: i32 = entriesPtr + i * 20;
  Porffor.IR.storeI32(obj, 0, i + 1);
  __Porffor_object_writeKey(entryPtr, key, hash);
  Porffor.IR.storeU8(entryPtr, 16, flags);
  Porffor.IR.storeU8(entryPtr, 17, 0);
  __Porffor_object_indexAppend(obj, i, hash);
  Porffor.IR.gcBarrierValue(obj, Porffor.TYPES.object, key);
  return i;
};

// other flags for one key (at) or all but private ones, false when no shape has them
export const __Porffor_object_reshape = (obj: any, at: i32, or: i32, and: i32): boolean => {
  const old: i32 = Porffor.IR.loadU16(obj, 6);
  let shape: i32 = 1;
  if (Porffor.IR.loadU8(obj, 5) != Porffor.TYPES.undefined) {
    const proto: any = Porffor.as(Porffor.IR.loadI32(obj, 8), Porffor.IR.loadU8(obj, 5));
    shape = __Porffor_object_shapeTransition(Porffor.type(proto) == Porffor.TYPES.object ? 2 : 3, proto, Porffor.IR.ptr(proto), 0);
  }
  const size: i32 = Porffor.IR.loadU16(obj, 0);
  const desc: i32 = __Porffor_object_shapeDescriptors(old);
  for (let i: i32 = 0; i < size; i++) {
    if (shape == 0) return false;
    const d: i32 = desc + 8 + i * 12;
    let flags: i32 = Porffor.IR.loadU8(d, 8);
    if (at == -1) {
      if ((flags & 0b10000) == 0) flags = (flags | or) & and;
    } else if (i == at) flags = or;
    shape = __Porffor_object_shapeTransition(shape, Porffor.as(Porffor.IR.loadI32(d, 4), Porffor.IR.loadU8(d, 9)), Porffor.IR.loadI32(d, 0), flags);
  }
  if (shape == 0) return false;
  __Porffor_object_icInvalidate(obj);
  Porffor.IR.storeU16(obj, 6, shape);
  return true;
};

export const __Porffor_object_setSlotFlags = (obj: any, i: i32, flags: i32): void => {
  if (Porffor.IR.loadU16(obj, 6) != 0) {
    if (__Porffor_object_slotFlags(obj, i) == flags) return;
    if (__Porffor_object_reshape(obj, i, flags, 0)) return;
    __Porffor_object_dictionary(obj);
  }
  __Porffor_object_icInvalidate(obj);
  Porffor.IR.storeU8(Porffor.IR.loadI32(obj, 12) + i * 20, 16, flags);
};

// object literal sites: values were stored directly, the shape of their keys is cached per site
export const __Porffor_object_literalShape = (obj: any, slot: i32, keys: any[]): void => {
  let shape: i32 = 1;
  for (let i: i32 = 0; i < keys.length; i++) {
    const key: any = keys[i];
    shape = __Porffor_object_shapeTransition(shape, key, __Porffor_object_hash(key), 0b1110);
    if (shape == 0) break;
  }

  if (shape != 0) {
    Porffor.IR.storeI32(slot, 0, shape);
    Porffor.IR.storeU16(obj, 6, shape);
    return;
  }

  // out of shapes: entries from the stored values
  const size: i32 = Porffor.IR.loadU16(obj, 0);
  const entries: i32 = __Porffor_object_valuesToEntries(obj);
  for (let i: i32 = 0; i < size; i++) {
    const entryPtr: i32 = entries + i * 20;
    const key: any = keys[i];
    __Porffor_object_writeKey(entryPtr, key, __Porffor_object_hash(key));
    Porffor.IR.storeU8(entryPtr, 16, 0b1110);
  }
  Porffor.IR.gcBarrier(obj, Porffor.TYPES.object);
};

// bumped by key, accessor or prototype changes to objects flagged as on a cached chain

export const __Porffor_object_icEpoch = (): i32 => icEpoch;

export const __Porffor_object_icInvalidate = (obj: any): void => {
  if (Porffor.IR.loadU8(obj, 4) & 0b10000) icEpoch += 1;
};

export const __Porffor_object_icFlagProto = (obj: any): void => {
  const flags: i32 = Porffor.IR.loadU8(obj, 4);
  if ((flags & 0b10000) == 0) {
    Porffor.IR.storeU8(obj, 4, flags | 0b10000);
    icEpoch += 1;
  }
};

// flags every prototype of a plain object, false if the chain has anything but objects
export const __Porffor_object_icFlagChain = (obj: any): boolean => {
  const protoType: i32 = Porffor.IR.loadU8(obj, 5);
  if (Porffor.fastAnd(protoType != Porffor.TYPES.object, protoType != Porffor.TYPES.undefined)) return false;
  let proto: any = protoType == Porffor.TYPES.undefined ? __Object_prototype : Porffor.as(Porffor.IR.loadI32(obj, 8), Porffor.TYPES.object);
  let last: any = proto;
  while (true) {
    if (Porffor.fastOr(Porffor.type(proto) != Porffor.TYPES.object, Porffor.IR.ptr(proto) == 0)) return Porffor.IR.ptr(proto) == 0;
    __Porffor_object_icFlagProto(proto);
    proto = __Porffor_object_getPrototype(proto);
    if (Porffor.type(proto) == Porffor.TYPES.undefined) proto = __Object_prototype;
    if (Porffor.IR.ptr(proto) == Porffor.IR.ptr(last)) return true;
    last = proto;
  }
};

export const __Porffor_object_indexBytes = (capacity: i32): i32 => {
  if (capacity < 16) return 0;
  return capacity > 32768 ? capacity * 10 : capacity * 5;
};

export const __Porffor_object_indexGet = (index: i32, capacity: i32, n: i32): i32 => {
  if (capacity > 32768) return Porffor.IR.loadI32(index + (n >> 2) * 20 + (n & 3) * 4, 0);
  return Porffor.IR.loadU16(index + (n >> 3) * 20 + (n & 7) * 2, 0);
};

export const __Porffor_object_indexInsert = (index: i32, capacity: i32, hash: i32, i: i32): void => {
  const mask: i32 = capacity * 2 - 1;
  let slot: i32 = hash & mask;
  while (__Porffor_object_indexGet(index, capacity, slot) != 0) slot = (slot + 1) & mask;
  if (capacity > 32768) Porffor.IR.storeI32(index + (slot >> 2) * 20 + (slot & 3) * 4, 0, i + 1);
    else Porffor.IR.storeU16(index + (slot >> 3) * 20 + (slot & 7) * 2, 0, i + 1);
};

export const __Porffor_object_icFlagLacking = (obj: any, key: any, hash: i32): boolean => {
  if (!__Porffor_object_icFlagChain(obj)) return false;
  if (!__Porffor_object_mayHaveSetter(hash)) return true;
  let proto: any = Porffor.IR.loadU8(obj, 5) == Porffor.TYPES.undefined ? __Object_prototype : Porffor.as(Porffor.IR.loadI32(obj, 8), Porffor.TYPES.object);
  let last: any = proto;
  while (true) {
    if (Porffor.IR.ptr(proto) == 0) return true;
    const at: i32 = __Porffor_object_find(proto, key, hash);
    if (at != 0) return (__Porffor_object_slotFlags(proto, at - 1) & 0b1001) == 0b1000;
    proto = __Porffor_object_getPrototype(proto);
    if (Porffor.type(proto) == Porffor.TYPES.undefined) proto = __Object_prototype;
    if (Porffor.IR.ptr(proto) == Porffor.IR.ptr(last)) return true;
    last = proto;
  }
};


export const __Porffor_object_rebuildIndex = (obj: any): void => {
  const size: i32 = Porffor.IR.loadI32(obj, 0);
  const entriesPtr: i32 = Porffor.IR.loadI32(obj, 12);
  const capacity: i32 = __Porffor_object_entriesCapacity(entriesPtr);
  const index: i32 = entriesPtr + capacity * 20;
  Porffor.IR.fill(index, 0, __Porffor_object_indexBytes(capacity));
  for (let i: i32 = 0; i < size; i++) __Porffor_object_indexInsert(index, capacity, Porffor.IR.loadI32(entriesPtr + i * 20, 0), i);
  Porffor.IR.storeU8(obj, 4, Porffor.IR.loadU8(obj, 4) & 0b11011111);
};

// entry i was just added: index it if the index is current
export const __Porffor_object_indexAppend = (obj: any, i: i32, hash: i32): void => {
  if ((Porffor.IR.loadU8(obj, 4) & 0b101000) != 0b1000) return;
  const entriesPtr: i32 = Porffor.IR.loadI32(obj, 12);
  const capacity: i32 = __Porffor_object_entriesCapacity(entriesPtr);
  __Porffor_object_indexInsert(entriesPtr + capacity * 20, capacity, hash, i);
};

// internal adds (builtin objects, string index props) of an absent key and its value
export const __Porffor_object_fastAdd = (obj: any, key: any, value: any, flags: i32): void => {
  const i: i32 = __Porffor_object_add(obj, key, __Porffor_object_hash(key), flags);
  __Porffor_object_slotWrite(obj, i, value);
};

export const __Porffor_object_readValue = (entryPtr: i32): any => {
  const value: any = Porffor.as(Porffor.IR.loadUnF64(entryPtr, 8), Porffor.IR.loadU8(entryPtr, 17));
  if (Porffor.comptime.flag`hasFunc.__Porffor_rope_add`) {
    if (Porffor.type(value) == Porffor.TYPES.__porffor_rope) return __Porffor_rope_flat(value);
  }
  return value;
};

// store underlying (real) objects for hidden types
let underlyingStore: i32 = 0;
let underlyingBuckets: i32 = 0;
let underlyingBucketsCap: i32 = 0;

export const __Porffor_underlyingInsertEntry = (base: i32, index: i32): void => {
  let hash: i32 = Porffor.IR.ptr(Porffor.IR.loadJv(base, 0));
  hash ^= hash >>> 16;
  hash *= 0x7feb352d;
  hash ^= hash >>> 15;
  hash ^= Porffor.IR.loadU8(base, 12);

  let slot: i32 = hash & (underlyingBucketsCap - 1);
  while (true) {
    if (Porffor.IR.loadI32(underlyingBuckets + slot * 4, 0) == 0) {
      Porffor.IR.storeI32(underlyingBuckets + slot * 4, 0, index + 1);
      return;
    }

    slot = (slot + 1) & (underlyingBucketsCap - 1);
  }
};

export const __Porffor_underlyingRebuild = (): void => {
  let len: i32 = Porffor.IR.loadI32(underlyingStore, 0);
  // room to double before inserts rebuild again
  let cap: i32 = 16;
  while (cap * 3 < (len + 1) * 8) cap *= 2;

  underlyingBuckets = Porffor.malloc(cap * 4);
  Porffor.IR.fill(underlyingBuckets, 0, cap * 4);
  underlyingBucketsCap = cap;

  len = Porffor.IR.loadI32(underlyingStore, 0);

  Porffor.c`memset(porf_underlying_seen, 0, sizeof(porf_underlying_seen));`;
  for (let i: i32 = 0; i < len; i++) {
    const base: i32 = underlyingStore + 8 + i * 16;
    __Porffor_underlyingInsertEntry(base, i);
    const type: i32 = Porffor.IR.loadU8(base, 12);
    const ptr: i32 = Porffor.IR.ptr(Porffor.IR.loadJv(base, 0));
    Porffor.c`if (${type} != 6) porf_underlying_seen[((u32)${ptr} >> 4 ^ (u32)${ptr} >> 17) & 8191u] = 1;`;
  }
};

export const __Porffor_object_underlyingPtr = (_obj: any): i32 => {
  const objType: i32 = Porffor.type(_obj);
  // arrays cache their underlying object in header slot 12
  if (objType == Porffor.TYPES.array) return Porffor.IR.loadI32(_obj, 12);
  if (underlyingStore == 0) return 0;
  if (Porffor.type(_obj) != Porffor.TYPES.function) {
    let seen: i32 = 0;
    const ptr: i32 = Porffor.IR.ptr(_obj);
    Porffor.c`${seen} = porf_underlying_seen[((u32)${ptr} >> 4 ^ (u32)${ptr} >> 17) & 8191u];`;
    if (seen == 0) return 0;
  }
  if (Porffor.IR.loadI32(underlyingStore, 0) == 0) return 0;
  if (underlyingBuckets == 0) __Porffor_underlyingRebuild();

  let lookupHash: i32 = Porffor.IR.ptr(_obj);
  lookupHash ^= lookupHash >>> 16;
  lookupHash *= 0x7feb352d;
  lookupHash ^= lookupHash >>> 15;
  lookupHash ^= objType;

  let slot: i32 = lookupHash & (underlyingBucketsCap - 1);
  while (true) {
    const entry: i32 = Porffor.IR.loadI32(underlyingBuckets + slot * 4, 0);
    if (entry == 0) return 0;

    const base: i32 = underlyingStore + 8 + (entry - 1) * 16;
    if (Porffor.fastAnd(
      Porffor.IR.ptr(Porffor.IR.loadJv(base, 0)) == Porffor.IR.ptr(_obj),
      Porffor.IR.loadU8(base, 12) == objType
    ))
      return Porffor.IR.loadI32(base, 8);

    slot = (slot + 1) & (underlyingBucketsCap - 1);
  }
};

// these types materialize own props into their underlying object, reads of other types need not create one
export const __Porffor_object_underlyingToRead = (_obj: any, t: i32): any => {
  if (Porffor.fastOr(
    t == Porffor.TYPES.function, t == Porffor.TYPES.regexp,
    Porffor.fastAnd(t >= Porffor.TYPES.error, t <= Porffor.TYPES.suppressederror),
    t == Porffor.TYPES.__porffor_generator, t == Porffor.TYPES.__porffor_asyncgenerator
  )) return __Porffor_object_underlying(_obj);
  return __Porffor_object_underlyingIfAny(_obj);
};

export const __Porffor_object_underlyingIfAny = (_obj: any): any => {
  const objType: i32 = Porffor.type(_obj);
  if (objType == Porffor.TYPES.object) return _obj;
  if (objType <= 0x05) return null;

  const ptr: i32 = __Porffor_object_underlyingPtr(_obj);
  if (ptr == 0) return null;
  return ptr as object;
};

export const __Porffor_object_isStringType = (t: i32): boolean => Porffor.fastOr(t == Porffor.TYPES.string, t == Porffor.TYPES.bytestring, t == Porffor.TYPES.stringobject);

// a string's own chars and length, undefined for other keys
export const __Porffor_string_ownGet = (str: any, key: any): any => {
  const len: i32 = Porffor.IR.loadI32(str, 0);
  const index: i32 = __Porffor_array_propertyKeyIndex(key);
  if (index != -1) {
    if (index >= len) return undefined;
    if (Porffor.type(str) == Porffor.TYPES.bytestring) return (str as bytestring)[index];
    return (str as string)[index];
  }
  if (__Porffor_array_isLengthKey(key)) return len;
  return undefined;
};

export const __Porffor_object_hasUnderlying = (_obj: any): i32 => {
  if (!Porffor.object.maybeUnderlying(_obj)) return 0;
  return __Porffor_object_underlyingPtr(_obj);
};

export const __Porffor_object_coroutinePrototype = (gen: any, underlying: object): void => {
  const callee: any = Porffor.coroutine.callee(gen);
  if (Porffor.type(callee) != Porffor.TYPES.function) return;

  const proto: any = callee.prototype;
  if (Porffor.object.isObject(proto)) Porffor.object.setPrototype(underlying, proto);
};

// regexp lastIndex lives in the header (i32 at 8) until an underlying object holds it as a real prop (header byte 20 set)
export const __Porffor_object_regexLiKey = (_obj: any, key: any): boolean => {
  if (Porffor.IR.loadU8(_obj, 20) != 0) return false;
  if ((Porffor.type(key) | 0b10000000) != Porffor.TYPES.bytestring) return false;
  return Porffor.strcmp(key, 'lastIndex');
};

export const __Porffor_object_regexLiStore = (_obj: any, value: any): boolean => {
  if (Porffor.type(value) != Porffor.TYPES.number) return false;
  const n: number = value;
  if (n != Math.trunc(n)) return false;
  if (Porffor.fastOr(n > 2147483647, n < -2147483648)) return false;
  if (n == 0) if (1 / n < 0) return false;
  const v: i32 = n;
  Porffor.IR.storeI32(_obj, 8, v);
  return true;
};

// bound functions have no prototype property
let underlyingBound: i32 = 0;
export const __Porffor_object_underlyingOfBound = (bound: any): any => {
  underlyingBound = 1;
  const out: any = __Porffor_object_underlying(bound);
  underlyingBound = 0;
  return out;
};

let arrayRoot: i32 = 0;
export const __Porffor_object_underlyingOfArray = (arr: any): any => {
  const underlying: object = __Porffor_object_new(4);
  const len: i32 = Porffor.IR.loadI32(arr, 0);
  if (arrayRoot != 0) {
    const values: i32 = Porffor.IR.loadI32(underlying, 12);
    const value: any = len;
    Porffor.IR.storeF64(__Porffor_object_valueAt(values, 0), 0, value);
    Porffor.IR.storeU8(__Porffor_object_typeAt(values, 0), 0, Porffor.TYPES.number);
    Porffor.IR.storeU16(underlying, 0, 1);
    Porffor.IR.storeU16(underlying, 6, arrayRoot);
  } else {
    __Porffor_object_fastAdd(underlying, 'length', len, 0b1000);
    arrayRoot = Porffor.IR.loadU16(underlying, 6);
  }
  Porffor.IR.storeI32(arr, 12, Porffor.IR.ptr(underlying));
  Porffor.IR.gcBarrier(arr, Porffor.TYPES.array);
  const type: i32 = Porffor.TYPES.array;
  Porffor.c`porf_own_props[${type}] = 1;`;
  return underlying;
};

export const __Porffor_object_underlying = (_obj: any): any => {
  const objType: i32 = Porffor.type(_obj);
  if (objType == Porffor.TYPES.object) return _obj;

  if (objType > 0x05) {
    if (objType == Porffor.TYPES.array) {
      const cached: i32 = Porffor.IR.loadI32(_obj, 12);
      if (cached != 0) return cached as object;

      // the collector reaches these through their array, only static ones need the store
      const arrPtr: i32 = Porffor.IR.ptr(_obj);
      let onHeap: i32 = 0;
      Porffor.c`${onHeap} = porf_heap_base != 0 && (u32)${arrPtr} >= porf_heap_base;`;
      if (onHeap != 0) return __Porffor_object_underlyingOfArray(_obj);
    }

    if (underlyingStore == 0) {
      underlyingStore = Porffor.malloc();
      Porffor.IR.storeI32(underlyingStore, 0, 0);
      Porffor.IR.storeI32(underlyingStore, 4, 1023);
    }

    let underlyingLength: i32 = Porffor.IR.loadI32(underlyingStore, 0);
    if (Porffor.fastAnd(underlyingBuckets == 0, underlyingLength > 0)) __Porffor_underlyingRebuild();

    if (underlyingBuckets != 0) {
      let lookupHash: i32 = Porffor.IR.ptr(_obj);
      lookupHash ^= lookupHash >>> 16;
      lookupHash *= 0x7feb352d;
      lookupHash ^= lookupHash >>> 15;
      lookupHash ^= objType;

      let slot: i32 = lookupHash & (underlyingBucketsCap - 1);
      while (true) {
        const entry: i32 = Porffor.IR.loadI32(underlyingBuckets + slot * 4, 0);
        if (entry == 0) break;

        const base: i32 = underlyingStore + 8 + (entry - 1) * 16;
        if (Porffor.fastAnd(
          Porffor.IR.ptr(Porffor.IR.loadJv(base, 0)) == Porffor.IR.ptr(_obj),
          Porffor.IR.loadU8(base, 12) == objType
        ))
          return Porffor.IR.loadI32(base, 8) as object;

        slot = (slot + 1) & (underlyingBucketsCap - 1);
      }
    }

    const objPtr: i32 = Porffor.IR.ptr(_obj);
    Porffor.c`porf_own_props[${objType}] = 1; if (${objType} != 6) porf_underlying_seen[((u32)${objPtr} >> 4 ^ (u32)${objPtr} >> 17) & 8191u] = 1;`;
    // grow the weak store before allocating the underlying object: this malloc
    // could otherwise collect the not-yet-registered object
    const capacity: i32 = Porffor.IR.loadI32(underlyingStore, 4);
    if (underlyingLength >= capacity) {
      const newCapacity: i32 = capacity * 2;
      const newStore: i32 = Porffor.malloc(8 + newCapacity * 16);

      underlyingLength = Porffor.IR.loadI32(underlyingStore, 0);
      const copyBytes: i32 = 8 + underlyingLength * 16;
      for (let i: i32 = 0; i < copyBytes; i += 4) {
        Porffor.IR.storeI32(newStore + i, 0, Porffor.IR.loadI32(underlyingStore + i, 0));
      }

      // a stale conservative root to the old store must not mark its dead keys
      Porffor.IR.storeI32(underlyingStore, 0, 0);
      underlyingStore = newStore;
      Porffor.IR.storeI32(underlyingStore, 4, newCapacity);
    }

    let obj: any = _obj;

    const underlying: object = __Porffor_object_new(4);

    // publish before initialization can allocate, so the GC's underlying-store scanner sees both
    underlyingLength = Porffor.IR.loadI32(underlyingStore, 0);
    Porffor.IR.storeI32(underlyingStore, 0, underlyingLength + 1);
    const base: i32 = underlyingStore + 8 + underlyingLength * 16;
    Porffor.IR.storeJv(base, 0, _obj);
    Porffor.IR.storeI32(base, 8, underlying);
    Porffor.IR.storeU8(base, 12, objType);

    if (objType == Porffor.TYPES.function) {
      __Porffor_object_fastAdd(underlying, 'length', __Porffor_funcLut_length(obj), 0b0010);
      __Porffor_object_fastAdd(underlying, 'name', __Porffor_funcLut_name(obj), 0b0010);

      if (underlyingBound != 0) underlyingBound = 0;
        else if (ecma262.IsConstructor(_obj)) { // constructor
        const proto: object = __Porffor_object_new(1);
        __Porffor_object_fastAdd(underlying, 'prototype', proto, (__Porffor_funcLut_flags(_obj) & 0b10000) != 0 ? 0 : 0b1000);
        __Porffor_object_fastAdd(proto, 'constructor', _obj, 0b1010);
      } else {
        if (Porffor.comptime.flag`hasType.__porffor_generator`) {
          if (__Porffor_funcLut_coroKind(_obj) == 2) {
            Porffor.object.setPrototype(underlying, __Porffor_GeneratorFunction_prototype);
            const proto: object = __Porffor_object_new(0);
            Porffor.object.setPrototype(proto, __Porffor_Generator_prototype);
            __Porffor_object_fastAdd(underlying, 'prototype', proto, 0b1000);
          }
        }
        if (Porffor.comptime.flag`hasType.__porffor_asyncgenerator`) {
          if (__Porffor_funcLut_coroKind(_obj) == 4) {
            Porffor.object.setPrototype(underlying, __Porffor_AsyncGeneratorFunction_prototype);
            const proto: object = __Porffor_object_new(0);
            Porffor.object.setPrototype(proto, __Porffor_AsyncGenerator_prototype);
            __Porffor_object_fastAdd(underlying, 'prototype', proto, 0b1000);
          }
        }
      }
    }

    if (Porffor.fastAnd(objType >= Porffor.TYPES.error, objType <= Porffor.TYPES.suppressederror)) {
      // the message slot is the own message property, if any
      const message: any = Porffor.IR.loadJv(obj, 0);
      if (message !== undefined) __Porffor_object_fastAdd(underlying, 'message', message, 0b1010);
    }

    if (Porffor.comptime.flag`hasType.__porffor_generator`) {
      if (objType == Porffor.TYPES.__porffor_generator) __Porffor_object_coroutinePrototype(obj, underlying);
    }
    if (Porffor.comptime.flag`hasType.__porffor_asyncgenerator`) {
      if (objType == Porffor.TYPES.__porffor_asyncgenerator) __Porffor_object_coroutinePrototype(obj, underlying);
    }

    if (objType == Porffor.TYPES.regexp) {
      __Porffor_object_fastAdd(underlying, 'lastIndex', Porffor.IR.loadI32(obj, 8), 0b1000);
      Porffor.IR.storeU8(obj, 20, 1);
    }

    if (objType == Porffor.TYPES.array) {
      // index props are not materialized (the live array is the source of truth), only expando props and length live here
      const len: i32 = Porffor.IR.loadI32(obj, 0);
      __Porffor_object_fastAdd(underlying, 'length', len, 0b1000);
    }

    if (__Porffor_object_isStringType(objType)) {
      const len: i32 = Porffor.IR.loadI32(obj, 0);
      __Porffor_object_fastAdd(underlying, 'length', len, 0b0000);
      if (objType != Porffor.TYPES.stringobject) Porffor.IR.storeU8(underlying, 4, Porffor.IR.loadU8(underlying, 4) | 0b0001);
    }

    if (objType == Porffor.TYPES.array) Porffor.IR.storeI32(obj, 12, Porffor.IR.ptr(underlying));
    if (Porffor.fastOr(underlyingBuckets == 0, (underlyingLength + 2) * 4 > underlyingBucketsCap * 3)) {
      __Porffor_underlyingRebuild();
    } else {
      __Porffor_underlyingInsertEntry(base, underlyingLength);
    }

    return underlying;
  }

  return _obj;
};

export const __Porffor_object_isObject = (arg: any): boolean => {
  const t: i32 = Porffor.type(arg);
  return Porffor.fastAnd(
    arg !== null,
    t > 0x05,
    t != Porffor.TYPES.string,
    t != Porffor.TYPES.bytestring
  );
};

// GetValue of an unresolvable reference
export const __Porffor_global_get = (key: any, hash: i32): any => {
  const entryPtr: i32 = __Porffor_object_lookup(globalThis, key, hash);
  if (Porffor.fastAnd(entryPtr != 0, (Porffor.IR.loadU16(entryPtr, 16) & 0b0001) == 0)) return __Porffor_object_readValue(entryPtr);

  if (!(key in globalThis)) throw new ReferenceError(key + ' is not defined');
  return globalThis[key];
};

export const __Porffor_object_isObjectOrNull = (arg: any): boolean => {
  const t: i32 = Porffor.type(arg);
  return Porffor.fastAnd(
    t > 0x05,
    t != Porffor.TYPES.string,
    t != Porffor.TYPES.bytestring
  );
};

export const __Porffor_object_isObjectOrSymbol = (arg: any): boolean => {
  const t: i32 = Porffor.type(arg);
  return Porffor.fastAnd(
    arg !== null,
    t > 0x04,
    t != Porffor.TYPES.string,
    t != Porffor.TYPES.bytestring
  );
};


export const __Porffor_object_preventExtensions = (obj: any): void => {
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(obj) == Porffor.TYPES.proxy) {
      if (!__Porffor_proxy_preventExtensions(obj)) throw new TypeError('Proxy preventExtensions trap returned false');
      return;
    }
  }
  let mark: i32 = 0b0001;
  if (Porffor.type(obj) == Porffor.TYPES.array) mark = 0b0101;
  if (Porffor.type(obj) != Porffor.TYPES.object) {
    obj = __Porffor_object_underlying(obj);
    if (Porffor.type(obj) != Porffor.TYPES.object) return;
  }

  Porffor.IR.storeU8(obj, 4, Porffor.IR.loadU8(obj, 4) | mark);
};

export const __Porffor_object_setPrimitiveStrict = (obj: any, key: any, value: any): any => {
  if (obj == null) throw new TypeError('Cannot set property of null');
  if (!__Porffor_object_setWithReceiver(__Porffor_object_getPrototypeWithHidden(obj, Porffor.type(obj)), key, value, obj)) throw new TypeError('Cannot create property on a primitive');
  return value;
};

export const __Porffor_object_isInextensible = (obj: any): boolean => {
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(obj) == Porffor.TYPES.proxy) return !__Porffor_proxy_isExtensible(obj);
  }
  if (Porffor.type(obj) != Porffor.TYPES.object) {
    obj = __Porffor_object_underlying(obj);
    if (Porffor.type(obj) != Porffor.TYPES.object) return false;
  }

  return (Porffor.IR.loadU8(obj, 4) & 0b0001) != 0;
};

// assignments to objects inheriting from a string look for its chars as properties
export const __Porffor_string_toPrototype = (str: string): void => {
  const len: i32 = str.length;
  const props: any = __Porffor_object_underlying(str);
  if (Porffor.fastOr(len == 0, __Porffor_object_find(props, '0', __Porffor_object_hash('0')) != 0)) return;
  for (let i: i32 = 0; i < len; i++) __Porffor_object_fastAdd(props, Porffor.callThis(__Number_prototype_toString, i), str[i], 0b0100);
  __Porffor_object_markAllSetKeys(props);
};

export const __Porffor_object_setPrototype = (obj: any, proto: any): void => {
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(obj) == Porffor.TYPES.proxy) {
      if (!__Porffor_proxy_setPrototypeOf(obj, proto)) throw new TypeError('Proxy setPrototypeOf trap returned false');
      return;
    }
  }
  if (Porffor.type(obj) != Porffor.TYPES.object) {
    obj = __Porffor_object_underlying(obj);
    if (Porffor.type(obj) != Porffor.TYPES.object) return;
  }

  if (__Porffor_object_isObjectOrNull(proto)) {
    // a custom prototype for Array.prototype may have index props
    if (Porffor.IR.loadU8(obj, 4) & 0b0010) {
      if (Porffor.fastAnd(Porffor.IR.ptr(obj) != Porffor.IR.ptr(__Object_prototype), Porffor.IR.ptr(proto) != Porffor.IR.ptr(__Object_prototype))) Porffor.c`porf_index_keys = 1;`;
    }
    if (Porffor.type(proto) == Porffor.TYPES.stringobject) __Porffor_string_toPrototype(proto);
    __Porffor_object_icInvalidate(obj);
    const old: i32 = Porffor.IR.loadU16(obj, 6);
    if (old != 0) {
      // the same keys from the new prototype's root
      let shape: i32 = __Porffor_object_shapeTransition(Porffor.type(proto) == Porffor.TYPES.object ? 2 : 3, proto, Porffor.IR.ptr(proto), 0);
      const size: i32 = Porffor.IR.loadU16(obj, 0);
      const desc: i32 = __Porffor_object_shapeDescriptors(old);
      for (let i: i32 = 0; i < size; i++) {
        if (shape == 0) break;
        const d: i32 = desc + 8 + i * 12;
        shape = __Porffor_object_shapeTransition(shape, Porffor.as(Porffor.IR.loadI32(d, 4), Porffor.IR.loadU8(d, 9)), Porffor.IR.loadI32(d, 0), Porffor.IR.loadU8(d, 8));
      }
      if (shape == 0) __Porffor_object_dictionary(obj);
        else Porffor.IR.storeU16(obj, 6, shape);
    }
    Porffor.IR.storeI32(obj, 8, proto);
    Porffor.IR.storeU8(obj, 5, Porffor.type(proto));
    Porffor.IR.gcBarrierValue(obj, Porffor.TYPES.object, proto);
  }
};

// GetPrototypeFromConstructor
export const __Porffor_object_setPrototypeFromConstructor = (obj: any, newTarget: any): void => {
  const proto: any = newTarget.prototype;
  if (Porffor.object.isObject(proto)) __Porffor_object_setPrototype(obj, proto);
};

export const __Porffor_object_getPrototype = (obj: any): any => {
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(obj) == Porffor.TYPES.proxy) return __Porffor_proxy_getPrototypeOf(obj);
  }
  if (Porffor.type(obj) != Porffor.TYPES.object) {
    obj = __Porffor_object_underlyingToRead(obj, Porffor.type(obj));
    if (Porffor.IR.ptr(obj) == 0) return undefined;
  }

  return Porffor.as(Porffor.IR.loadI32(obj, 8), Porffor.IR.loadU8(obj, 5));
};

// porf_instances: [epoch + 1, shape, the function's own prototype, slot]
export const __Porffor_object_instanceProto = (constr: any): i32 => {
  const obj: i32 = __Porffor_object_underlyingPtr(constr);
  if (obj == 0) return 0;
  const epoch: i32 = icEpoch + 1;
  let proto: i32 = 0;
  Porffor.c`{
    const u8* const m = MEM + (u32)${obj};
    const u32 shape = *(const u16*)(m + 6);
    const u32* const e = porf_instances[(shape ^ *(const u32*)(m + 8) >> 3) & 63u];
    if (e[0] == (u32)${epoch} && e[1] == ((u32)m[5] << 16 | shape) && e[2] == *(const u32*)(m + 8)) {
      const u32 i = e[3], g = i & ~7u;
      const u8* const v = MEM + *(const u32*)(m + 12);
      if (v[i + g * 8ull] == 7) ${proto} = (i32)(u32)*(const f64*)(v + 8 + g + i * 8ull);
    }
  }`;
  return proto;
};

export const __Porffor_object_givePrototype = (fn: any, proto: any, readOnly: boolean): void => {
  const obj: any = __Porffor_object_underlying(fn);
  const i: i32 = __Porffor_object_find(obj, 'prototype', __Porffor_object_hash('prototype')) - 1;
  __Porffor_object_slotWrite(obj, i, proto);
  if (readOnly) __Porffor_object_setSlotFlags(obj, i, 0);
};

export const __Porffor_object_instanceProtoLearn = (constr: any): void => {
  const obj: any = __Porffor_object_underlying(constr);
  const shape: i32 = Porffor.IR.loadU16(obj, 6);
  if (shape == 0) return;
  const at: i32 = __Porffor_object_find(obj, 'prototype', __Porffor_object_hash('prototype'));
  if (at == 0) return;
  if ((__Porffor_object_slotFlags(obj, at - 1) & 0b0001) != 0) return;

  if (Porffor.comptime.flag`hasFunc.__Porffor_object_hasInstanceUsed`) {
    const key: any = Symbol.hasInstance;
    const hash: i32 = __Porffor_object_hash(key);
    let holder: any = obj;
    let owner: any = constr;
    while (__Porffor_object_find(holder, key, hash) == 0) {
      const proto: any = __Porffor_object_getPrototypeWithHidden(owner, Porffor.type(owner));
      if (Porffor.fastOr(!Porffor.object.isObject(proto), Porffor.type(proto) == Porffor.TYPES.proxy, Porffor.IR.ptr(proto) == Porffor.IR.ptr(owner))) return;
      owner = proto;
      holder = __Porffor_object_underlying(proto);
      if (Porffor.type(holder) != Porffor.TYPES.object) return;
      __Porffor_object_icFlagProto(holder);
    }
    if (owner !== __Function_prototype) return;
  }

  const epoch: i32 = icEpoch + 1;
  const ptr: i32 = Porffor.IR.ptr(obj);
  Porffor.c`{
    const u8* const m = MEM + (u32)${ptr};
    const u32 own = *(const u32*)(m + 8);
    u32* const e = porf_instances[(${shape} ^ own >> 3) & 63u];
    e[0] = (u32)${epoch}; e[1] = (u32)m[5] << 16 | (u32)${shape}; e[2] = own; e[3] = (u32)${at} - 1;
  }`;
};

// porf_species: [epoch + 1, where the prototype's constructor is, the constructor]
// the epoch misses plain writes to constructor, so that is still read
export const __Porffor_object_speciesKnown = (t: i32): boolean => {
  const epoch: i32 = icEpoch + 1;
  let known: i32 = 0;
  Porffor.c`{
    const u32* const e = porf_species[${t}];
    ${known} = e[0] == (u32)${epoch} && *(const f64*)(MEM + e[1]) == (f64)e[3] && MEM[e[2]] == 6;
  }`;
  return known != 0;
};

export const __Porffor_object_speciesLearn = (t: i32, C: any, getter: any): void => {
  const species: any = Symbol.species;
  const statics: any = __Porffor_object_underlying(C);
  const at: i32 = __Porffor_object_find(statics, species, __Porffor_object_hash(species));
  if (at == 0) return;
  if ((__Porffor_object_slotFlags(statics, at - 1) & 0b0001) == 0) return;
  if (Porffor.IR.ptr(__Porffor_object_slotGetter(statics, at - 1)) != Porffor.IR.ptr(getter)) return;

  __Porffor_object_icFlagProto(statics);
  __Porffor_object_speciesStore(t, C);
};

export const __Porffor_object_speciesStore = (t: i32, C: any): void => {
  const proto: any = __Porffor_object_underlying(__Porffor_object_getHiddenPrototype(t));
  const slot: i32 = __Porffor_object_find(proto, 'constructor', __Porffor_object_hash('constructor'));
  if (Porffor.fastOr(slot == 0, Porffor.IR.loadU16(proto, 6) == 0)) return;
  if ((__Porffor_object_slotFlags(proto, slot - 1) & 0b0001) != 0) return;

  __Porffor_object_icFlagProto(proto);
  const values: i32 = Porffor.IR.loadI32(proto, 12);
  const valueAt: i32 = __Porffor_object_valueAt(values, slot - 1);
  const typeAt: i32 = __Porffor_object_typeAt(values, slot - 1);
  const epoch: i32 = icEpoch + 1;
  const ptr: i32 = Porffor.IR.ptr(C);
  Porffor.c`{
    u32* const e = porf_species[${t}];
    e[0] = (u32)${epoch}; e[1] = (u32)${valueAt}; e[2] = (u32)${typeAt}; e[3] = (u32)${ptr};
  }`;
};

export const __Porffor_object_getPrototypeWithHidden = (obj: any, trueType: i32): any => {
  const objectProto: any = __Porffor_object_getPrototype(obj);
  if (Porffor.type(objectProto) != Porffor.TYPES.undefined) return objectProto;

  return __Porffor_object_getHiddenPrototype(trueType);
};


export const __Porffor_object_overrideAllFlags = (obj: any, overrideOr: i32, overrideAnd: i32): void => {
  if (Porffor.type(obj) != Porffor.TYPES.object) {
    obj = __Porffor_object_underlying(obj);
    if (Porffor.type(obj) != Porffor.TYPES.object) return;
  }

  if (Porffor.IR.loadU16(obj, 6) != 0) if (__Porffor_object_reshape(obj, -1, overrideOr, overrideAnd)) return;
  __Porffor_object_dictionary(obj);
  __Porffor_object_icInvalidate(obj);
  let ptr: i32 = __Porffor_object_entriesPtr(obj);
  const size: i32 = Porffor.IR.loadI32(obj, 0);
  const endPtr: i32 = ptr + size * 20;

  for (; ptr < endPtr; ptr += 20) {
    let flags: i32 = Porffor.IR.loadU8(ptr, 16);
    if ((flags & 0b10000) == 0) flags = (flags | overrideOr) & overrideAnd;
    Porffor.IR.storeU8(ptr, 16, flags);
  }
};

export const __Porffor_object_checkAllFlags = (obj: any, dataAnd: i32, accessorAnd: i32, dataExpected: i32, accessorExpected: i32): boolean => {
  if (Porffor.type(obj) != Porffor.TYPES.object) {
    obj = __Porffor_object_underlying(obj);
    if (Porffor.type(obj) != Porffor.TYPES.object) return false;
  }

  const size: i32 = __Porffor_object_size(obj);
  for (let i: i32 = 0; i < size; i++) {
    const flags: i32 = __Porffor_object_slotFlags(obj, i);
    if (flags & 0b10000) {
    } else if (flags & 0b0001) {
      // accessor
      if ((flags & accessorAnd) != accessorExpected) return false;
    } else {
      // data
      if ((flags & dataAnd) != dataExpected) return false;
    }

  }

  return true;
};

// keys that can intercept or block assignments up a prototype chain: accessors and non-writable data
export const __Porffor_object_markSetKey = (hash: i32): void => {
  Porffor.c`porf_accessor_keys[((u32)${hash} >> 5) & 63] |= 1u << ((u32)${hash} & 31);`;
};

export const __Porffor_object_markAllSetKeys = (obj: any): void => {
  if (Porffor.type(obj) != Porffor.TYPES.object) obj = __Porffor_object_underlying(obj);
  if (Porffor.type(obj) != Porffor.TYPES.object) return;
  const size: i32 = __Porffor_object_size(obj);
  for (let i: i32 = 0; i < size; i++) __Porffor_object_markSetKey(__Porffor_object_slotHash(obj, i));
};

export const __Porffor_object_slotWriteAccessor = (obj: any, i: i32, get: i32, set: i32): void => {
  __Porffor_object_icInvalidate(obj);
  const ptr: i32 = __Porffor_object_slotPtr(obj, i);
  Porffor.IR.storeI32(ptr, 0, get);
  Porffor.IR.storeI32(ptr, 4, set);
  if (Porffor.IR.loadU16(obj, 6) != 0) Porffor.IR.storeU8(__Porffor_object_typeAt(Porffor.IR.loadI32(obj, 12), i), 0, __Porffor_object_accessorType());
  __Porffor_object_markSetKey(__Porffor_object_slotHash(obj, i));
};

// a setter, read-only prop or proxy up a prototype chain is only possible for marked keys
export const __Porffor_object_mayHaveSetter = (hash: i32): boolean => {
  if (Porffor.comptime.flag`hasFunc.Proxy`) return true;
  let bit: i32 = 0;
  Porffor.c`${bit} = (porf_accessor_keys[((u32)${hash} >> 5) & 63] >> ((u32)${hash} & 31)) & 1;`;
  return bit != 0;
};

// the entry of a key, converting obj to a dictionary
export const __Porffor_object_lookup = (obj: any, target: any, targetHash: i32): i32 => {
  if (Porffor.IR.ptr(obj) == 0) return 0;
  __Porffor_object_dictionary(obj);
  return __Porffor_object_lookupEntry(obj, target, targetHash);
};

export const __Porffor_object_lookupEntry = (obj: any, target: any, targetHash: i32): i32 => {
  let ptr: i32 = __Porffor_object_entriesPtr(obj);
  const endPtr: i32 = ptr + Porffor.IR.loadI32(obj, 0) * 20;

  if (Porffor.comptime.flag`hasType.symbol`) {
    if (Porffor.type(target) == Porffor.TYPES.symbol) {
      // symbols are equal by pointer
      const targetPtr: i32 = Porffor.IR.ptr(target);
      for (; ptr < endPtr; ptr += 20) {
        if (Porffor.fastAnd(Porffor.IR.loadI32(ptr, 4) == targetPtr, Porffor.IR.loadU8(ptr, 18) == Porffor.TYPES.symbol)) return ptr;
      }

      return 0;
    }
  }

  if (Porffor.IR.loadU8(obj, 4) & 0b1000) {
    if (Porffor.IR.loadU8(obj, 4) & 0b100000) __Porffor_object_rebuildIndex(obj);
    const capacity: i32 = __Porffor_object_entriesCapacity(ptr);
    const index: i32 = ptr + capacity * 20;
    const mask: i32 = capacity * 2 - 1;
    let slot: i32 = targetHash & mask;
    while (true) {
      const i: i32 = __Porffor_object_indexGet(index, capacity, slot);
      if (i == 0) return 0;
      const entryPtr: i32 = ptr + (i - 1) * 20;
      if (Porffor.IR.loadI32(entryPtr, 0) == targetHash) if (__Porffor_object_entryIs(entryPtr, target)) return entryPtr;
      slot = (slot + 1) & mask;
    }
  }

  for (; ptr < endPtr; ptr += 20) {
    if (Porffor.IR.loadI32(ptr, 0) == targetHash) if (__Porffor_object_entryIs(ptr, target)) return ptr;
  }

  return 0;
};

// another key can share the hash
export const __Porffor_object_entryIs = (entryPtr: i32, target: any): boolean => {
  if (Porffor.IR.loadI32(entryPtr, 4) == Porffor.IR.ptr(target)) return true;
  return Porffor.strcmp(target, Porffor.as(Porffor.IR.loadI32(entryPtr, 4), Porffor.IR.loadU8(entryPtr, 18)));
};

export const __Porffor_array_propertyKeyIndex = (key: any): i32 => {
  const keyType: i32 = Porffor.type(key);
  if (Porffor.fastAnd(keyType != Porffor.TYPES.string, keyType != Porffor.TYPES.bytestring)) return -1;

  const len: i32 = key.length;
  if (len == 0) return -1;

  let digit: i32 = key.charCodeAt(0) - 48;
  if (Porffor.fastOr(digit < 0, digit > 9)) return -1;
  if (Porffor.fastAnd(len > 1, digit == 0)) return -1;

  let out: i32 = digit;
  for (let i: i32 = 1; i < len; i++) {
    digit = key.charCodeAt(i) - 48;
    if (Porffor.fastOr(digit < 0, digit > 9)) return -1;
    if (Porffor.fastOr(out > 214748364, Porffor.fastAnd(out == 214748364, digit > 6))) return -1;

    out = out * 10 + digit;
  }

  return out;
};

export const __Porffor_array_isLengthKey = (key: any): boolean => {
  if (Porffor.type(key) != Porffor.TYPES.bytestring) return false;
  if (Porffor.IR.loadI32(key, 0) != 6) return false;
  return Porffor.strcmp(key, 'length');
};

// own is null or holds _obj's properties. dynamic: 1 can be __proto__, 2 known not own
export const __Porffor_object_getWith = (_obj: any, own: any, key: any, hash: i32, dynamic: i32): any => {
  const trueType: i32 = Porffor.type(_obj);
  let obj: any = own;
  let slot: i32 = 0;
  if (dynamic != 2) if (Porffor.type(obj) == Porffor.TYPES.object) if (Porffor.IR.ptr(obj) != 0) slot = __Porffor_object_find(obj, key, hash);
  if (slot == 0) {
    // check prototype chain
    if (trueType == Porffor.TYPES.object) {
      obj = __Porffor_object_getPrototype(obj);
      // if undefined, prototype is object.prototype
      if (Porffor.type(obj) == Porffor.TYPES.undefined) obj = __Object_prototype;
    } else if (obj == null) obj = __Porffor_object_getHiddenPrototype(trueType);
      else obj = __Porffor_object_getPrototypeWithHidden(obj, trueType);

    if (dynamic) {
      if (obj == null) return undefined;
      // todo/opt: put this behind comptime flag if only __proto__ is used
      if (hash == 212292208) if (Porffor.strcmp(key, '__proto__')) return obj;
    }

    if (Porffor.comptime.flag`hasFunc.Proxy`) {
      if (Porffor.type(obj) == Porffor.TYPES.proxy) return __Porffor_proxy_get(obj, key, _obj);
    }
    let proto: any = obj;
    while (true) {
      if (Porffor.type(obj) != Porffor.TYPES.object) {
        // array prototypes: own dense elements and length are not in the underlying object
        if (Porffor.type(obj) == Porffor.TYPES.array) {
          const index: i32 = __Porffor_array_propertyKeyIndex(key);
          if (index != -1) {
            if (__Porffor_array_has(obj as any[], index)) return (obj as any[])[index];
          } else if (__Porffor_array_isLengthKey(key)) return __Porffor_array_lengthOf(obj);
        }
        if (Porffor.type(obj) == Porffor.TYPES.stringobject) {
          const own: any = __Porffor_string_ownGet(obj, key);
          if (own !== undefined) return own;
        }
        obj = __Porffor_object_underlying(obj);
      }
      if (obj == null) break;
      if ((slot = __Porffor_object_find(obj, key, hash)) != 0) break;

      // inline get prototype
      obj = __Porffor_object_getPrototype(obj);
      if (Porffor.type(obj) == Porffor.TYPES.undefined) {
        obj = __Porffor_object_getHiddenPrototype(Porffor.type(proto));
        if (Porffor.IR.ptr(obj) == Porffor.IR.ptr(proto)) obj = __Object_prototype;
      }
      if (Porffor.comptime.flag`hasFunc.Proxy`) {
        if (Porffor.type(obj) == Porffor.TYPES.proxy) return __Porffor_proxy_get(obj, key, _obj);
      }
      if (Porffor.IR.ptr(obj) == Porffor.IR.ptr(proto)) break;
      proto = obj;
    }

    if (slot == 0) {
      if (dynamic == 2) __Porffor_object_learnAbsent(_obj, key);
      return undefined;
    }
  }

  return __Porffor_object_slotRead(obj, slot - 1, _obj);
};

export const __Porffor_object_get = (_obj: any, key: any): any => {
  const trueType: i32 = Porffor.type(_obj);
  let obj: any = _obj;
  let seen: boolean = false;
  if (trueType == Porffor.TYPES.object) if (Porffor.IR.ptr(obj) != 0) {
    const entryPtr: i32 = __Porffor_object_knownEntry(obj, key);
    if (entryPtr != 0) if ((Porffor.IR.loadU8(entryPtr, 16) & 0b0001) == 0) return __Porffor_object_readValue(entryPtr);
    const at: i32 = __Porffor_object_keyIndex(obj, key);
    if (at > 0) {
      const i: i32 = (at & 0xffff) - 1;
      if ((at & 0x10000) != 0) return __Porffor_object_slotRead(obj, i, _obj);
      const values: i32 = Porffor.IR.loadI32(obj, 12);
      return Porffor.as(Porffor.IR.loadF64(__Porffor_object_valueAt(values, i), 0), Porffor.IR.loadU8(__Porffor_object_typeAt(values, i), 0));
    }
    if (at == 0) {
      if (__Porffor_object_knownAbsent(obj)) return undefined;
      seen = true;
    }
  }
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (trueType == Porffor.TYPES.proxy) return __Porffor_proxy_get(_obj, ecma262.ToPropertyKey(key), _obj);
  }
  if (trueType == Porffor.TYPES.regexp) if (__Porffor_object_regexLiKey(_obj, key)) return Porffor.IR.loadI32(_obj, 8);
  if (trueType == Porffor.TYPES.object) {
    if (Porffor.IR.ptr(obj) == 0) throw new TypeError('Cannot get property of null');
  } else {
    if (trueType == Porffor.TYPES.undefined) throw new TypeError('Cannot get property of null');
    if (Porffor.fastAnd(Porffor.type(key) == Porffor.TYPES.number, trueType >= Porffor.TYPES.uint8clampedarray, trueType <= Porffor.TYPES.float64array)) return __Porffor_typedArray_getIndex(_obj, key);
    obj = (trueType | 0b10000000) == Porffor.TYPES.bytestring ? null : __Porffor_object_underlyingToRead(obj, trueType);
  }

  key = ecma262.ToPropertyKey(key);

  // integer-indexed exotic objects never look numeric keys up on the prototype chain
  if (Porffor.fastAnd(trueType >= Porffor.TYPES.uint8clampedarray, trueType <= Porffor.TYPES.float64array)) {
    const n: any = __Porffor_typedArray_numericKey(key);
    if (Porffor.type(n) == Porffor.TYPES.number) return __Porffor_typedArray_validIndex(_obj, n) ? _obj[n] : undefined;
  }
  if (trueType == Porffor.TYPES.array) {
    const index: i32 = __Porffor_array_propertyKeyIndex(key);
    if (index != -1) {
      if (__Porffor_array_has(_obj as any[], index)) return (_obj as any[])[index];
    } else if (__Porffor_array_isLengthKey(key)) return __Porffor_array_lengthOf(_obj);
  }
  if (__Porffor_object_isStringType(trueType)) {
    const own: any = __Porffor_string_ownGet(_obj, key);
    if (own !== undefined) return own;
  }

  const hash: i32 = __Porffor_object_hash(key);
  if (trueType == Porffor.TYPES.object) if (Porffor.IR.loadU16(obj, 6) == 0) {
    const entryPtr: i32 = __Porffor_object_lookupEntry(obj, key, hash);
    if (entryPtr == 0) seen = true;
      else if ((Porffor.IR.loadU8(entryPtr, 16) & 0b0001) == 0) {
        __Porffor_object_learnEntry(obj, key, (entryPtr - Porffor.IR.loadI32(obj, 12)) / 20);
        return __Porffor_object_readValue(entryPtr);
      }
  }
  return __Porffor_object_getWith(_obj, obj, key, hash, seen ? 2 : 1);
};

// [[Get]] with a receiver
export const __Porffor_object_getWithReceiver = (obj: any, key: any, receiver: any): any => {
  key = ecma262.ToPropertyKey(key);
  const hash: i32 = __Porffor_object_hash(key);
  let proto: any = obj;
  while (proto != null) {
    if (Porffor.comptime.flag`hasFunc.Proxy`) {
      if (Porffor.type(proto) == Porffor.TYPES.proxy) return __Porffor_proxy_get(proto, key, receiver);
    }

    const holder: any = __Porffor_object_underlying(proto);
    const slot: i32 = __Porffor_object_find(holder, key, hash);
    if (slot != 0) {
      if ((__Porffor_object_slotFlags(holder, slot - 1) & 0b0001) == 0) break;

      const get: Function = __Porffor_object_slotGetter(holder, slot - 1);
      if (Porffor.IR.ptr(get) == 0) return undefined;
      return Porffor.callThis(get, receiver);
    }

    const next: any = __Porffor_object_getPrototypeWithHidden(proto, Porffor.type(proto));
    if (Porffor.IR.ptr(next) == Porffor.IR.ptr(proto)) break;
    proto = next;
  }

  return obj[key];
};

// per-site get caches, 16 words, empty words 0 (dictionaries never cache):
//  0-7: own data hits, direct mapped by shape & 7, each (shape << 16) | slot index
//  8-11, 12-15: prototype hits [receiver shape, holder (0: absent), (holder shape << 16) | holder slot index, epoch]
//   holder shape only for data slots of shaped holders, epoch -1 for the receiver's own prototype, else icEpoch
// past them: the key's hash, then where a dictionary had the key
// icMega: shared misses, the same 4 words (epoch -2: own, -3: own data) then the key pointer
let icMega: i32 = 0;

export const __Porffor_object_icMegaAt = (shape: i32, key: i32): i32 => {
  let at: i32 = 0;
  Porffor.c`${at} = (i32)((((u32)${key} >> 2) * 0x9e3779b1u ^ (u32)${shape} * 0x85ebca6bu) >> 20);`;
  return icMega + at * 20;
};

// a cached read's slot index + 1 in its holder (p + 4, else obj for own), -1 when absent, 0 when stale
export const __Porffor_object_icEntry = (obj: i32, p: i32, hash: i32): i32 => {
  const holder: i32 = Porffor.IR.loadI32(p, 4);
  const i: i32 = Porffor.IR.loadI32(p, 8) & 0xffff;
  const epoch: i32 = Porffor.IR.loadI32(p, 12);
  const proto: i32 = Porffor.IR.loadI32(obj, 8);
  if (epoch < 0) {
    let owner: i32 = holder;
    if (epoch == -2) owner = obj;
      // 0: Object.prototype, fixed by the shape
      else if (Porffor.fastAnd(holder != proto, proto != 0)) return 0;
    if (i >= __Porffor_object_size(owner)) return 0;
    if (__Porffor_object_slotHash(Porffor.as(owner, Porffor.TYPES.object), i) != hash) return 0;
    return i + 1;
  }

  if (epoch != icEpoch) return 0;
  // the shape fixes the prototype, which stays flagged unless its memory was reused (0: Object.prototype)
  if (Porffor.fastAnd(proto != 0, (Porffor.IR.loadU8(proto, 4) & 0b10000) == 0)) return 0;
  if (holder == 0) return -1;
  return i + 1;
};

// absent keys of strings and numbers, a bit for each type in word 18
export const __Porffor_object_icTypeBit = (t: i32): i32 => t == Porffor.TYPES.number ? 1 : 2;
export const __Porffor_object_icAbsentType = (slot: i32, t: i32): void => {
  if (Porffor.fastAnd(t != Porffor.TYPES.number, t != Porffor.TYPES.bytestring)) return;
  const absent: i32 = Porffor.IR.loadI32(slot, 72);
  Porffor.IR.storeI32(slot, 72, ((absent >> 2) == icEpoch ? absent : icEpoch << 2) | __Porffor_object_icTypeBit(t));
};

// small enough to need no saved registers
export const __Porffor_object_get_ic = (_obj: any, key: i32, slot: i32): any => {
  if (Porffor.type(_obj) == Porffor.TYPES.object) {
    Porffor.c`const u8* const m = MEM + (u32)${_obj}.val;
    const u32 shape = *(const u16*)(m + 6);
    if (shape != 0) {
      u32* const s = (u32*)(MEM + (u32)${slot});
      const u32* const p = s + (s[8] == shape ? 8 : 12);
      const u32 proto = *(const u32*)(m + 8), epoch = (u32)${icEpoch};
      const u8* from = 0;
      u32 i = 0, absent = 0;
      if (p[0] == shape) {
        if (p[3] == ~0u && p[2] > 0xffffu) {
          if ((proto == p[1] || proto == 0) && *(const u16*)(MEM + p[1] + 6) == p[2] >> 16) {
            from = MEM + p[1];
            i = p[2] & 0xffffu;
          }
        } else absent = p[1] == 0 && p[3] == epoch;
      } else if (${icMega} != 0) {
        // placed as icMegaAt does
        const u32* const e = (const u32*)(MEM + (u32)${icMega} + ((((u32)${key} >> 2) * 0x9e3779b1u ^ shape * 0x85ebca6bu) >> 20) * 20ull);
        if (e[0] == shape && e[4] == (u32)${key}) {
          if (e[3] == (u32)-3) {
            from = m;
            i = e[2];
            s[shape & 7u] = shape << 16 | i;
          } else absent = e[1] == 0 && e[3] == epoch && p[3] == epoch;
        }
      }
      if (from) {
        const u8* const v = MEM + *(const u32*)(from + 12);
        return porf_box(*(const f64*)(v + 8 + (i & ~7u) + i * 8ull), v[i + (i & ~7u) * 8ull]);
      }
      if (absent && (proto == 0 || MEM[proto + 4] & 16u)) return JV_UNDEFINED;
    }`;

    if (Porffor.IR.loadU16(_obj, 6) == 0) {
      // null has no size
      const at: i32 = Porffor.IR.loadI32(slot, 68);
      const entryPtr: i32 = Porffor.IR.loadI32(_obj, 12) + at * 20;
      if (at < Porffor.IR.loadI32(_obj, 0)) if (Porffor.fastAnd(Porffor.IR.loadI32(entryPtr, 4) == key, Porffor.IR.loadU8(entryPtr, 18) == Porffor.TYPES.bytestring, (Porffor.IR.loadU8(entryPtr, 16) & 0b0001) == 0))
        return __Porffor_object_readValue(entryPtr);
    }
  } else if (Porffor.fastOr(Porffor.type(_obj) == Porffor.TYPES.bytestring, Porffor.type(_obj) == Porffor.TYPES.number)) {
    const absent: i32 = Porffor.IR.loadI32(slot, 72);
    if (Porffor.fastAnd((absent >> 2) == icEpoch, (absent & __Porffor_object_icTypeBit(Porffor.type(_obj))) != 0)) return undefined;
  }

  return __Porffor_object_get_icSlow(_obj, Porffor.as(key, Porffor.TYPES.bytestring), slot);
};

export const __Porffor_object_get_icSymbol = (_obj: any, key: any, slot: i32): any => {
  if (Porffor.type(_obj) == Porffor.TYPES.object) {
    Porffor.c`const u8* const m = MEM + (u32)${_obj}.val;
    const u32 shape = *(const u16*)(m + 6);
    const u32* const s = (const u32*)(MEM + (u32)${slot});
    const u32 own = s[shape & 7u];
    if (shape != 0 && own >> 16 == shape) {
      const u32 i = own & 0xffffu, g = i & ~7u;
      const u8* const v = MEM + *(const u32*)(m + 12);
      return porf_box(*(const f64*)(v + 8 + g + i * 8ull), v[i + g * 8ull]);
    }`;
  }
  return __Porffor_object_get_icSlow(_obj, key, slot);
};

// primitives, and arrays and collections without properties of their own
export const __Porffor_object_icBare = (_obj: any, t: i32): boolean => {
  if (Porffor.fastOr(t == Porffor.TYPES.number, t == Porffor.TYPES.boolean, (t | 0b10000000) == Porffor.TYPES.bytestring)) return true;
  if (t == Porffor.TYPES.array) return Porffor.IR.loadI32(_obj, 12) == 0;
  // not types that materialize own props, see underlyingToRead
  if (Porffor.fastOr(
    Porffor.fastAnd(t >= Porffor.TYPES.date, t <= Porffor.TYPES.dataview),
    Porffor.fastAnd(t >= Porffor.TYPES.uint8clampedarray, t <= Porffor.TYPES.float64array),
    Porffor.fastAnd(t >= Porffor.TYPES.weakref, t <= Porffor.TYPES.promise),
    Porffor.fastAnd(t >= Porffor.TYPES.__porffor_iteratorhelper, t <= Porffor.TYPES.__porffor_regexpstringiterator),
    t == Porffor.TYPES.symbol
  )) {
    let own: i32 = 0;
    Porffor.c`${own} = porf_own_props[${t}];`;
    if (own == 0) return true;
    return __Porffor_object_underlyingPtr(_obj) == 0;
  }
  return false;
};

// function props live in their underlying object, whose shape doesn't fix the prototype: their shape keys are tagged
export const __Porffor_object_get_icSlow = (_obj: any, key: any, slot: i32): any => {
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(_obj) == Porffor.TYPES.proxy) {
      const exports: any = __Porffor_proxy_exports(_obj, key);
      if (Porffor.type(exports) != Porffor.TYPES.object) return __Porffor_proxy_get(_obj, key, _obj);
      _obj = exports;
    }
  }
  let hash: i32 = Porffor.IR.loadI32(slot, 64);
  if (hash == 0) hash = __Porffor_object_icHash(key, slot);
  let obj: i32 = 0;
  let tag: i32 = 0;
  if (Porffor.type(_obj) == Porffor.TYPES.object) obj = Porffor.IR.ptr(_obj);
    else if (Porffor.type(_obj) == Porffor.TYPES.function) {
      obj = __Porffor_object_underlyingPtr(_obj);
      tag = 0x10000;
    } else if (__Porffor_object_icBare(_obj, Porffor.type(_obj))) {
      const shapeKey: i32 = 0x20000 | Porffor.type(_obj);
      for (let p: i32 = slot + 32; p < slot + 64; p += 16) {
        if (Porffor.fastOr(Porffor.IR.loadI32(p, 0) != shapeKey, Porffor.IR.loadI32(p, 12) != icEpoch)) continue;
        const holder: i32 = Porffor.IR.loadI32(p, 4);
        if (holder == 0) {
          __Porffor_object_icAbsentType(slot, Porffor.type(_obj));
          return undefined;
        }
        return __Porffor_object_slotRead(Porffor.as(holder, Porffor.TYPES.object), Porffor.IR.loadI32(p, 8) & 0xffff, _obj);
      }
      if (icMega != 0) {
        const p: i32 = __Porffor_object_icMegaAt(shapeKey, Porffor.IR.ptr(key));
        if (Porffor.fastAnd(Porffor.IR.loadI32(p, 0) == shapeKey, Porffor.IR.loadI32(p, 16) == Porffor.IR.ptr(key), Porffor.IR.loadI32(p, 12) == icEpoch)) {
          const holder: i32 = Porffor.IR.loadI32(p, 4);
          if (holder == 0) {
            __Porffor_object_icAbsentType(slot, Porffor.type(_obj));
            return undefined;
          }
          return __Porffor_object_slotRead(Porffor.as(holder, Porffor.TYPES.object), Porffor.IR.loadI32(p, 8) & 0xffff, _obj);
        }
      }
    }

  if (obj != 0) {
    const shape: i32 = Porffor.IR.loadU16(obj, 6);
    if (shape == 0) {
      const at: i32 = Porffor.IR.loadI32(slot, 68);
      if (at < Porffor.IR.loadI32(obj, 0)) if (Porffor.type(key) == Porffor.TYPES.bytestring) {
        const entryPtr: i32 = Porffor.IR.loadI32(obj, 12) + at * 20;
        if (Porffor.fastAnd(Porffor.IR.loadI32(entryPtr, 0) == hash, Porffor.IR.loadU8(entryPtr, 18) == Porffor.TYPES.bytestring, (Porffor.IR.loadU8(entryPtr, 16) & 0b0001) == 0))
          if (Porffor.fastOr(Porffor.IR.loadI32(entryPtr, 4) == Porffor.IR.ptr(key), Porffor.strcmp(key, Porffor.as(Porffor.IR.loadI32(entryPtr, 4), Porffor.TYPES.bytestring)))) {
            // the site's static key is as good, its address is enough next time
            Porffor.IR.storeI32(entryPtr, 4, Porffor.IR.ptr(key));
            return __Porffor_object_readValue(entryPtr);
          }
      }
    } else {
      const values: i32 = Porffor.IR.loadI32(obj, 12);
      if (tag != 0) {
        const own: i32 = Porffor.IR.loadI32(slot + (shape & 7) * 4, 0);
        if (((own >> 16) & 0xffff) == shape) {
          const i: i32 = own & 0xffff;
          return Porffor.as(Porffor.IR.loadF64(__Porffor_object_valueAt(values, i), 0), Porffor.IR.loadU8(__Porffor_object_typeAt(values, i), 0));
        }
      }

      const shapeKey: i32 = shape | tag;
      for (let p: i32 = slot + 32; p < slot + 64; p += 16) {
        if (Porffor.IR.loadI32(p, 0) != shapeKey) continue;

        // the receiver's own prototype, still of the shape holding a data value there
        const holder: i32 = Porffor.IR.loadI32(p, 4);
        const at: i32 = Porffor.IR.loadI32(p, 8);
        if (Porffor.fastAnd(Porffor.IR.loadI32(p, 12) == -1, at > 0xffff, Porffor.fastOr(holder == Porffor.IR.loadI32(obj, 8), Porffor.IR.loadI32(obj, 8) == 0))) {
          if (Porffor.IR.loadU16(holder, 6) == ((at >> 16) & 0xffff)) {
            const i: i32 = at & 0xffff;
            const values: i32 = Porffor.IR.loadI32(holder, 12);
            return Porffor.as(Porffor.IR.loadF64(__Porffor_object_valueAt(values, i), 0), Porffor.IR.loadU8(__Porffor_object_typeAt(values, i), 0));
          }
        }

        const found: i32 = __Porffor_object_icEntry(obj, p, hash);
        if (found == -1) return undefined;
        if (found != 0) return __Porffor_object_slotRead(Porffor.as(holder, Porffor.TYPES.object), found - 1, _obj);
        break;
      }

      if (icMega != 0) {
        const p: i32 = __Porffor_object_icMegaAt(shapeKey, Porffor.IR.ptr(key));
        if (Porffor.fastAnd(Porffor.IR.loadI32(p, 0) == shapeKey, Porffor.IR.loadI32(p, 16) == Porffor.IR.ptr(key))) {
          const epoch: i32 = Porffor.IR.loadI32(p, 12);
          if (epoch == -3) {
            const idx: i32 = Porffor.IR.loadI32(p, 8);
            Porffor.IR.storeI32(slot + (shape & 7) * 4, 0, (shape << 16) | idx);
            return Porffor.as(Porffor.IR.loadF64(__Porffor_object_valueAt(values, idx), 0), Porffor.IR.loadU8(__Porffor_object_typeAt(values, idx), 0));
          }
          let holder: i32 = Porffor.IR.loadI32(p, 4);
          if (Porffor.fastAnd(holder == 0, epoch == icEpoch)) {
            const proto: i32 = Porffor.IR.loadI32(obj, 8);
            if (Porffor.fastOr(proto == 0, (Porffor.IR.loadU8(proto, 4) & 0b10000) != 0)) {
              __Porffor_object_icStoreProto(slot, shapeKey, 0, 0, epoch);
              return undefined;
            }
          }
          const i: i32 = __Porffor_object_icEntry(obj, p, hash);
          if (i != 0) {
            // warm this site too
            if (epoch == -2) {
              holder = obj;
              if ((__Porffor_object_slotFlags(Porffor.as(obj, Porffor.TYPES.object), i - 1) & 0b0001) == 0) Porffor.IR.storeI32(slot + (shape & 7) * 4, 0, (shape << 16) | (i - 1));
            } else __Porffor_object_icStoreProto(slot, shapeKey, holder, Porffor.IR.loadI32(p, 8), epoch);
            if (i == -1) return undefined;
            return __Porffor_object_slotRead(Porffor.as(holder, Porffor.TYPES.object), i - 1, _obj);
          }
        }
      }

      // megamorphic sites: objects of other shapes often have the key where the cached ones do
      const size: i32 = Porffor.IR.loadU16(obj, 0);
      const desc: i32 = __Porffor_object_shapeDescriptors(shape);
      for (let n: i32 = 0; n < 8; n++) {
        const word: i32 = Porffor.IR.loadI32(slot + n * 4, 0);
        if (word == 0) continue;
        const i: i32 = word & 0xffff;
        if (i >= size) continue;
        const d: i32 = desc + 8 + i * 12;
        if (Porffor.fastAnd(Porffor.IR.loadI32(d, 0) == hash, (Porffor.IR.loadU8(d, 8) & 0b0001) == 0)) {
          // the same key can be another string, or another key have its hash
          if (Porffor.IR.loadI32(d, 4) != Porffor.IR.ptr(key)) {
            if (Porffor.fastOr(Porffor.IR.loadU8(d, 9) == Porffor.TYPES.symbol, Porffor.type(key) == Porffor.TYPES.symbol)) break;
            if (!Porffor.strcmp(key, Porffor.as(Porffor.IR.loadI32(d, 4), Porffor.IR.loadU8(d, 9)))) break;
          }
          Porffor.IR.storeI32(slot + (shape & 7) * 4, 0, (shape << 16) | i);
          __Porffor_object_icStoreMega(shapeKey, Porffor.IR.ptr(key), 0, i, -3);
          return Porffor.as(Porffor.IR.loadF64(__Porffor_object_valueAt(values, i), 0), Porffor.IR.loadU8(__Porffor_object_typeAt(values, i), 0));
        }
      }
    }
  }

  return __Porffor_object_get_icMiss(_obj, key, hash, slot);
};

export const __Porffor_object_get_icMiss = (_obj: any, key: any, hash: i32, slot: i32): any => {
  let o: any = _obj;
  let tag: i32 = 0;
  if (Porffor.type(_obj) == Porffor.TYPES.function) {
    o = __Porffor_object_underlying(_obj);
    tag = 0x10000;
  } else if (Porffor.type(_obj) != Porffor.TYPES.object) {
    if (Porffor.fastOr(!__Porffor_object_icBare(_obj, Porffor.type(_obj)), __Porffor_array_isLengthKey(key))) return __Porffor_object_get_withHash(_obj, key, hash);
    if (__Porffor_array_propertyKeyIndex(key) != -1) return __Porffor_object_get_withHash(_obj, key, hash);
    if (Porffor.fastAnd(Porffor.type(_obj) >= Porffor.TYPES.uint8clampedarray, Porffor.type(_obj) <= Porffor.TYPES.float64array))
      if (Porffor.type(__Porffor_typedArray_numericKey(key)) == Porffor.TYPES.number) return __Porffor_object_get_withHash(_obj, key, hash);
    tag = 0x20000 | Porffor.type(_obj);
  } else if (Porffor.IR.ptr(_obj) == 0) return __Porffor_object_get_withHash(_obj, key, hash);

  let shape: i32 = 0;
  if (tag <= 0x10000) shape = Porffor.IR.loadU16(o, 6);
  const shapeKey: i32 = shape | tag;
  let own: i32 = 0;
  if (tag <= 0x10000) own = __Porffor_object_find(o, key, hash);
  if (own != 0) {
    if (shape != 0) {
      const isData: boolean = (__Porffor_object_slotFlags(o, own - 1) & 0b0001) == 0;
      if (isData) Porffor.IR.storeI32(slot + (shape & 7) * 4, 0, (shape << 16) | (own - 1));
      __Porffor_object_icStoreMega(shapeKey, Porffor.IR.ptr(key), 0, own - 1, isData ? -3 : -2);
    } else Porffor.IR.storeI32(slot, 68, own - 1);
    return __Porffor_object_slotRead(o, own - 1, _obj);
  }

  // own miss: walk the chain, flagging it, and cache where the key was found
  if (Porffor.fastAnd(shape == 0, tag <= 0x10000)) return __Porffor_object_get_withHash(_obj, key, hash);
  let obj: any = undefined;
  if (tag > 0x10000) obj = __Porffor_object_underlying(__Porffor_object_getHiddenPrototype(Porffor.type(_obj)));
    else if (tag != 0) obj = __Porffor_object_getPrototypeWithHidden(_obj, Porffor.TYPES.function);
    else {
      const protoType: i32 = Porffor.IR.loadU8(_obj, 5);
      if (protoType == Porffor.TYPES.undefined) obj = __Object_prototype;
        else if (protoType == Porffor.TYPES.object) obj = Porffor.as(Porffor.IR.loadI32(_obj, 8), Porffor.TYPES.object);
    }
  if (Porffor.fastOr(Porffor.type(obj) != Porffor.TYPES.object, Porffor.IR.ptr(obj) == 0)) return __Porffor_object_get_withHash(_obj, key, hash);

  const first: any = obj;
  let lastProto: any = obj;
  while (true) {
    const found: i32 = __Porffor_object_find(obj, key, hash);
    if (found != 0) {
      // too far into a dictionary for a cached index
      if (found > 65535) return __Porffor_object_slotRead(obj, found - 1, _obj);
      let epoch: i32 = -1;
      if (Porffor.fastOr(tag > 0x10000, Porffor.IR.ptr(obj) != Porffor.IR.ptr(first))) {
        __Porffor_object_icFlagChainTo(first, obj);
        epoch = icEpoch;
      }
      let at: i32 = found - 1;
      const holderShape: i32 = Porffor.IR.loadU16(obj, 6);
      if (Porffor.fastAnd(holderShape != 0, (__Porffor_object_slotFlags(obj, found - 1) & 0b0001) == 0)) at |= holderShape << 16;
      __Porffor_object_icStoreMega(shapeKey, Porffor.IR.ptr(key), Porffor.IR.ptr(obj), at, epoch);
      __Porffor_object_icStoreProto(slot, shapeKey, Porffor.IR.ptr(obj), at, epoch);
      return __Porffor_object_slotRead(obj, found - 1, _obj);
    }

    obj = __Porffor_object_getPrototype(obj);
    if (Porffor.type(obj) == Porffor.TYPES.undefined) obj = __Object_prototype;
    if (Porffor.type(obj) != Porffor.TYPES.object) return __Porffor_object_get_withHash(_obj, key, hash);
    if (Porffor.fastOr(Porffor.IR.ptr(obj) == 0, Porffor.IR.ptr(obj) == Porffor.IR.ptr(lastProto))) {
      __Porffor_object_icFlagChainTo(first, lastProto);
      __Porffor_object_icStoreMega(shapeKey, Porffor.IR.ptr(key), 0, 0, icEpoch);
      __Porffor_object_icStoreProto(slot, shapeKey, 0, 0, icEpoch);
      return undefined;
    }
    lastProto = obj;
  }
};

// flags each prototype from the receiver's first up to the holder
export const __Porffor_object_icFlagChainTo = (obj: any, holder: any): void => {
  while (true) {
    __Porffor_object_icFlagProto(obj);
    if (Porffor.IR.ptr(obj) == Porffor.IR.ptr(holder)) return;
    let next: any = __Porffor_object_getPrototype(obj);
    if (Porffor.type(next) == Porffor.TYPES.undefined) next = __Object_prototype;
    if (Porffor.fastOr(Porffor.type(next) != Porffor.TYPES.object, Porffor.IR.ptr(next) == 0, Porffor.IR.ptr(next) == Porffor.IR.ptr(obj))) return;
    obj = next;
  }
};

export const __Porffor_object_in_ic = (_obj: any, key: i32, slot: i32): boolean => {
  const k: any = Porffor.as(key, Porffor.TYPES.bytestring);
  if (Porffor.type(_obj) == Porffor.TYPES.object) if (Porffor.IR.ptr(_obj) != 0) {
    const obj: i32 = Porffor.IR.ptr(_obj);
    const shape: i32 = Porffor.IR.loadU16(obj, 6);
    if (shape != 0) {
      const own: i32 = Porffor.IR.loadI32(slot + (shape & 7) * 4, 0);
      if (((own >> 16) & 0xffff) == shape) return true;

      const hash: i32 = __Porffor_object_icHash(k, slot);
      for (let p: i32 = slot + 32; p < slot + 64; p += 16) {
        if (Porffor.IR.loadI32(p, 0) == shape) if (__Porffor_object_icEntry(obj, p, hash) == -1) return false;
      }

      const found: i32 = __Porffor_object_find(_obj, k, hash);
      if (found != 0) {
        Porffor.IR.storeI32(slot + (shape & 7) * 4, 0, (shape << 16) | (found - 1));
        return true;
      }

      let proto: any = undefined;
      const protoType: i32 = Porffor.IR.loadU8(obj, 5);
      if (protoType == Porffor.TYPES.undefined) proto = __Object_prototype;
        else if (protoType == Porffor.TYPES.object) proto = Porffor.as(Porffor.IR.loadI32(obj, 8), Porffor.TYPES.object);
      const first: any = proto;
      while (true) {
        if (Porffor.fastOr(Porffor.type(proto) != Porffor.TYPES.object, Porffor.IR.ptr(proto) == 0)) break;
        if (__Porffor_object_find(proto, k, hash) != 0) return true;

        let next: any = __Porffor_object_getPrototype(proto);
        if (Porffor.type(next) == Porffor.TYPES.undefined) next = __Object_prototype;
        if (Porffor.type(next) == Porffor.TYPES.object) if (Porffor.fastOr(Porffor.IR.ptr(next) == 0, Porffor.IR.ptr(next) == Porffor.IR.ptr(proto))) {
          __Porffor_object_icFlagChainTo(first, proto);
          __Porffor_object_icStoreProto(slot, shape, 0, 0, icEpoch);
          return false;
        }
        proto = next;
      }
    }
  }

  return __Porffor_object_in(_obj, k);
};

export const __Porffor_object_icMegaMake = (): void => {
  icMega = Porffor.malloc(4096 * 20);
  Porffor.IR.fill(icMega, 0, 4096 * 20);
};

// to: the shape after adding the key, else it is at i
export const __Porffor_object_icStoreMegaSet = (shape: i32, hash: i32, keyPtr: i32, to: i32, i: i32): void => {
  if (icMega == 0) __Porffor_object_icMegaMake();
  const p: i32 = icMega + (__Porffor_object_hashAvalanche(hash ^ (shape << 15) ^ 0x5bd1e995) & 4095) * 20;
  Porffor.IR.storeI32(p, 0, shape | 0x40000);
  Porffor.IR.storeI32(p, 4, to);
  Porffor.IR.storeI32(p, 8, i);
  Porffor.IR.storeI32(p, 12, icEpoch);
  Porffor.IR.storeI32(p, 16, keyPtr);
};

export const __Porffor_object_icStoreMega = (shape: i32, keyPtr: i32, holder: i32, i: i32, epoch: i32): void => {
  if (icMega == 0) __Porffor_object_icMegaMake();
  const p: i32 = __Porffor_object_icMegaAt(shape, keyPtr);
  Porffor.IR.storeI32(p, 0, shape);
  Porffor.IR.storeI32(p, 4, holder);
  Porffor.IR.storeI32(p, 8, i);
  Porffor.IR.storeI32(p, 12, epoch);
  Porffor.IR.storeI32(p, 16, keyPtr);
};

// the first entry if it is the receiver shape's or empty, else the second
export const __Porffor_object_icStoreProto = (slot: i32, shape: i32, holder: i32, i: i32, epoch: i32): void => {
  let p: i32 = slot + 32;
  if (Porffor.fastAnd(Porffor.IR.loadI32(p, 0) != shape, Porffor.IR.loadI32(p, 0) != 0)) p = slot + 48;
  Porffor.IR.storeI32(p, 0, shape);
  Porffor.IR.storeI32(p, 4, holder);
  Porffor.IR.storeI32(p, 8, i);
  Porffor.IR.storeI32(p, 12, epoch);
};

export const __Porffor_object_get_withHash = (_obj: any, key: any, hash: i32): any => {
  let obj: any = _obj;
  const trueType: i32 = Porffor.type(obj);
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (trueType == Porffor.TYPES.proxy) return __Porffor_proxy_get(_obj, key, _obj);
  }
  if (trueType == Porffor.TYPES.object) {
    if (Porffor.IR.ptr(obj) == 0) throw new TypeError('Cannot get property of null');
  } else {
    if (trueType == Porffor.TYPES.undefined) throw new TypeError('Cannot get property of null');
    if (trueType == Porffor.TYPES.regexp) if (__Porffor_object_regexLiKey(_obj, key)) return Porffor.IR.loadI32(_obj, 8);
    // own elements are not in the underlying object
    if (Porffor.fastOr(trueType == Porffor.TYPES.array, __Porffor_object_isStringType(trueType), Porffor.fastAnd(trueType >= Porffor.TYPES.uint8clampedarray, trueType <= Porffor.TYPES.float64array))) return __Porffor_object_get(_obj, key);
    obj = __Porffor_object_underlyingToRead(obj, trueType);
  }

  return __Porffor_object_getWith(_obj, obj, key, hash, 0);
};

export const __Porffor_object_setIndexProto = (_obj: any, key: any, hash: i32, value: any, strict: boolean): boolean => {
  let proto: any = __Porffor_object_getPrototypeWithHidden(_obj, Porffor.type(_obj));
  for (let depth: i32 = 0; depth < 10000; depth++) {
    if (proto == null) break;
    if (Porffor.comptime.flag`hasFunc.Proxy`) {
      if (Porffor.type(proto) == Porffor.TYPES.proxy) break;
    }

    const o: any = Porffor.type(proto) == Porffor.TYPES.object ? proto : __Porffor_object_underlying(proto);
    if (Porffor.type(o) != Porffor.TYPES.object) break;
    const slot: i32 = __Porffor_object_find(o, key, hash);
    if (slot != 0) {
      const tail: i32 = __Porffor_object_slotFlags(o, slot - 1);
      if (tail & 0b0001) {
        const set: Function = __Porffor_object_slotSetter(o, slot - 1);
        if (Porffor.IR.ptr(set) != 0) {
          Porffor.callThis(set, _obj, value);
          return true;
        }
      } else if (tail & 0b1000) return false;

      if (strict) throw new TypeError('Cannot assign to read only property');
      return true;
    }

    let next: any = __Porffor_object_getPrototype(o);
    if (Porffor.type(next) == Porffor.TYPES.undefined) next = Porffor.IR.ptr(o) == Porffor.IR.ptr(__Object_prototype) ? null : __Object_prototype;
    if (next != null) if (Porffor.IR.ptr(next) == Porffor.IR.ptr(proto)) break;
    proto = next;
  }

  return false;
};

// OrdinarySet with a receiver
export const __Porffor_object_setWithReceiver = (obj: any, key: any, value: any, receiver: any): boolean => {
  key = ecma262.ToPropertyKey(key);
  const hash: i32 = __Porffor_object_hash(key);
  let proto: any = obj;
  while (proto != null) {
    if (Porffor.comptime.flag`hasFunc.Proxy`) {
      if (Porffor.type(proto) == Porffor.TYPES.proxy) return __Porffor_proxy_set(proto, key, value, receiver);
    }

    if (Porffor.type(proto) == Porffor.TYPES.stringobject) if (__Porffor_string_ownGet(proto, key) !== undefined) return false;
    const holder: any = __Porffor_object_underlying(proto);
    const slot: i32 = __Porffor_object_find(holder, key, hash);
    if (slot != 0) {
      const tail: i32 = __Porffor_object_slotFlags(holder, slot - 1);
      if ((tail & 0b0001) == 0) {
        if ((tail & 0b1000) == 0) return false;
        break;
      }

      const set: Function = __Porffor_object_slotSetter(holder, slot - 1);
      if (Porffor.IR.ptr(set) == 0) return false;
      Porffor.callThis(set, receiver, value);
      return true;
    }

    const next: any = __Porffor_object_getPrototypeWithHidden(proto, Porffor.type(proto));
    if (Porffor.IR.ptr(next) == Porffor.IR.ptr(proto)) break;
    proto = next;
  }

  if (!Porffor.object.isObject(receiver)) return false;
  const existing: any = __Reflect_getOwnPropertyDescriptor(receiver, key);
  if (existing !== undefined) {
    if (existing.writable !== true) return false;
    return __Reflect_defineProperty(receiver, key, { value });
  }

  return __Reflect_defineProperty(receiver, key, { value, writable: true, enumerable: true, configurable: true });
};

// per-site set caches, 14 words, empty words 0:
//  0-7: own writable data hits, direct mapped by shape & 7, each (shape << 16) | slot index
//  8-10, 11-13: appends [from shape, to shape, epoch], held while the prototype chain stays flagged
// small enough to need no saved registers
export const __Porffor_object_set_ic = (_obj: any, key: i32, value: any, slot: i32, strict: i32): any => {
  if (Porffor.type(_obj) == Porffor.TYPES.object) {
    Porffor.c`const u32 o = (u32)${_obj}.val;
    const u32 shape = *(const u16*)(MEM + o + 6);
    const u32 own = *(const u32*)(MEM + (u32)${slot} + (shape & 7u) * 4u);
    if (own >> 16 == shape) if (shape != 0) {
      const u64 i = own & 0xffffu, g = i >> 3;
      u8* const v = MEM + *(const u32*)(MEM + o + 12);
      ((f64*)v)[i + g + 1] = ${value}.val;
      (v + i)[g * 64] = (u8)${value}.type;
      if (porf_gc_type_can_reference((i32)${value}.type)) porf_gc_card_inline(o);
      return ${value};
    }`;

    const shape: i32 = Porffor.IR.loadU16(_obj, 6);
    let p: i32 = slot + 32;
    if (Porffor.IR.loadI32(p, 0) != shape) p = slot + 44;
    if (Porffor.fastAnd(shape != 0, Porffor.IR.loadI32(p, 0) == shape, Porffor.IR.loadI32(p, 8) == icEpoch)) {
      const proto: i32 = Porffor.IR.loadI32(_obj, 8);
      const size: i32 = Porffor.IR.loadU16(_obj, 0);
      if (Porffor.fastAnd(
        Porffor.IR.loadU8(_obj, 4) == 0, size < Porffor.IR.loadU16(_obj, 2),
        Porffor.fastOr(proto == 0, (Porffor.IR.loadU8(proto, 4) & 0b10000) != 0)
      )) {
        const values: i32 = Porffor.IR.loadI32(_obj, 12);
        Porffor.IR.storeF64(__Porffor_object_valueAt(values, size), 0, value);
        Porffor.IR.storeU8(__Porffor_object_typeAt(values, size), 0, Porffor.type(value));
        Porffor.IR.storeU16(_obj, 0, size + 1);
        Porffor.IR.storeU16(_obj, 6, Porffor.IR.loadI32(p, 4));
        Porffor.c`if (porf_gc_type_can_reference((i32)${value}.type)) porf_gc_card_inline((u32)${_obj}.val);`;
        return value;
      }
    }
  }
  return __Porffor_object_set_icRest(_obj, key, value, slot, strict);
};

export const __Porffor_object_set_icRest = (_obj: any, key: i32, value: any, slot: i32, strict: i32): any => {
  const k: any = Porffor.as(key, Porffor.TYPES.bytestring);
  let hash: i32 = Porffor.IR.loadI32(slot, 64);
  if (hash == 0) hash = __Porffor_object_icHash(k, slot);
  return __Porffor_object_set_icMiss(_obj, k, value, hash, slot, strict);
};

// site's key hash, cached past its entries (0: not yet)
export const __Porffor_object_icHash = (key: any, slot: i32): i32 => {
  let hash: i32 = Porffor.IR.loadI32(slot, 64);
  if (hash == 0) {
    hash = __Porffor_object_hash(key);
    Porffor.IR.storeI32(slot, 64, hash);
  }
  return hash;
};

export const __Porffor_object_set_icMiss = (_obj: any, key: any, value: any, hash: i32, slot: i32, strict: i32): any => {
  let shape: i32 = 0;
  let size: i32 = 0;
  if (Porffor.type(_obj) == Porffor.TYPES.object) if (Porffor.IR.ptr(_obj) != 0) {
    shape = Porffor.IR.loadU16(_obj, 6);
    size = Porffor.IR.loadU16(_obj, 0);

    if (Porffor.fastAnd(shape != 0, icMega != 0)) {
      const p: i32 = icMega + (__Porffor_object_hashAvalanche(hash ^ (shape << 15) ^ 0x5bd1e995) & 4095) * 20;
      if (Porffor.fastAnd(Porffor.IR.loadI32(p, 0) == (shape | 0x40000), Porffor.IR.loadI32(p, 16) == Porffor.IR.ptr(key))) {
        const next: i32 = Porffor.IR.loadI32(p, 4);
        if (next == 0) {
          const i: i32 = Porffor.IR.loadI32(p, 8);
          const values: i32 = Porffor.IR.loadI32(_obj, 12);
          Porffor.IR.storeI32(slot + (shape & 7) * 4, 0, (shape << 16) | i);
          Porffor.IR.storeF64(__Porffor_object_valueAt(values, i), 0, value);
          Porffor.IR.storeU8(__Porffor_object_typeAt(values, i), 0, Porffor.type(value));
          Porffor.IR.gcBarrierValue(_obj, Porffor.TYPES.object, value);
          return value;
        }

        const proto: i32 = Porffor.IR.loadI32(_obj, 8);
        if (Porffor.fastAnd(
          Porffor.IR.loadI32(p, 12) == icEpoch, Porffor.IR.loadU8(_obj, 4) == 0,
          Porffor.fastOr(proto == 0, (Porffor.IR.loadU8(proto, 4) & 0b10000) != 0)
        )) {
          const values: i32 = __Porffor_object_ensureCapacity(_obj, size + 1);
          Porffor.IR.storeF64(__Porffor_object_valueAt(values, size), 0, value);
          Porffor.IR.storeU8(__Porffor_object_typeAt(values, size), 0, Porffor.type(value));
          Porffor.IR.storeU16(_obj, 0, size + 1);
          Porffor.IR.storeU16(_obj, 6, next);
          Porffor.IR.gcBarrierValue(_obj, Porffor.TYPES.object, value);
          return value;
        }
      }
    }
  }

  let out: any;
  namedKey = true;
  if (strict) out = __Porffor_object_setStrict_withHash(_obj, key, value, hash);
    else out = __Porffor_object_set_withHash(_obj, key, value, hash);
  namedKey = false;

  if (shape != 0) {
    const after: i32 = Porffor.IR.loadU16(_obj, 6);
    if (after != 0) {
      const found: i32 = __Porffor_object_find(_obj, key, hash);
      if (found == size + 1) {
        // appended without a setter: cache the transition while the chain stays flagged
        if (__Porffor_object_icFlagLacking(_obj, key, hash)) {
          let p: i32 = slot + 32;
          if (Porffor.fastAnd(Porffor.IR.loadI32(p, 0) != shape, Porffor.IR.loadI32(p, 0) != 0)) p = slot + 44;
          Porffor.IR.storeI32(p, 0, shape);
          Porffor.IR.storeI32(p, 4, after);
          Porffor.IR.storeI32(p, 8, icEpoch);
          __Porffor_object_icStoreMegaSet(shape, hash, Porffor.IR.ptr(key), after, 0);
        }
      } else if (found != 0) {
        if ((__Porffor_object_slotFlags(_obj, found - 1) & 0b1001) == 0b1000) {
          Porffor.IR.storeI32(slot + (after & 7) * 4, 0, (after << 16) | (found - 1));
          __Porffor_object_icStoreMegaSet(after, hash, Porffor.IR.ptr(key), 0, found - 1);
        }
      }
    }
  }

  return out;
};

export const __Porffor_object_define = (obj: any, key: any, value: any, flags: i32): void => {
  if (Porffor.type(obj) != Porffor.TYPES.object) {
    if (Porffor.type(obj) == Porffor.TYPES.stringobject) {
      const own: any = __Porffor_string_ownGet(obj, key);
      if (own !== undefined) {
        // chars are enumerable, length is not
        if (own !== value || flags != (Porffor.type(own) == Porffor.TYPES.number ? 0b0000 : 0b0100)) throw new TypeError('Cannot redefine property');
        return;
      }
    }
    obj = __Porffor_object_underlying(obj);
    if (Porffor.type(obj) != Porffor.TYPES.object) return;
  }

  const hash: i32 = __Porffor_object_hash(key);
  let slot: i32 = __Porffor_object_find(obj, key, hash);
  if (slot == 0) {
    // add new entry
    // check if object is inextensible
    if (__Porffor_object_isInextensible(obj)) {
      throw new TypeError('Cannot define property, object is inextensible');
    }

    slot = __Porffor_object_add(obj, key, hash, flags) + 1;
  } else {
    // existing entry, check and maybe modify it
    const tail: i32 = __Porffor_object_slotFlags(obj, slot - 1);

    if ((tail & 0b0010) == 0) {
      // not already configurable, check to see if we can redefine
      let err: boolean = false;

      // descriptor type (accessor/data) and/or flags (other than writable) have changed
      if ((tail & 0b0111) != (flags & 0b0111)) {
        err = true;
      } else if ((tail & 0b1000) == 0) {
        // already non-writable only checks
        // trying to change writable false -> true
        if (flags & 0b1000) {
          err = true;
        } else {
          // if already non-writable, check value isn't being changed
          err = !__Object_is(__Porffor_object_slotValue(obj, slot - 1), value);
        }
      }

      if (err) throw new TypeError('Cannot redefine property');
    }
    __Porffor_object_setSlotFlags(obj, slot - 1, flags);
  }

  __Porffor_object_slotWrite(obj, slot - 1, value);
  if ((flags & 0b1000) == 0) __Porffor_object_markSetKey(hash);
};

export const __Porffor_object_defineAccessor = (obj: any, key: any, get: any, set: any, flags: i32): void => {
  if (Porffor.type(obj) != Porffor.TYPES.object) {
    if (Porffor.type(obj) == Porffor.TYPES.stringobject) if (__Porffor_string_ownGet(obj, key) !== undefined) throw new TypeError('Cannot redefine property');
    obj = __Porffor_object_underlying(obj);
    if (Porffor.type(obj) != Porffor.TYPES.object) return;
  }

  const hash: i32 = __Porffor_object_hash(key);
  let slot: i32 = __Porffor_object_find(obj, key, hash);
  const getRaw: i32 = Porffor.IR.ptr(get);
  const setRaw: i32 = Porffor.IR.ptr(set);

  if (slot == 0) {
    // add new entry
    // check if object is inextensible
    if (__Porffor_object_isInextensible(obj)) {
      throw new TypeError('Cannot define property, object is inextensible');
    }

    slot = __Porffor_object_add(obj, key, hash, flags) + 1;
  } else {
    // existing entry, check and maybe modify it
    const tail: i32 = __Porffor_object_slotFlags(obj, slot - 1);

    if ((tail & 0b0010) == 0) {
      // not already configurable, check to see if we can redefine
      let err: boolean = false;

      // descriptor type (accessor/data) and/or flags (other than writable) have changed
      if ((tail & 0b0111) != (flags & 0b0111)) {
        err = true;
      } else if ((tail & 0b1000) == 0) {
        // trying to change writable false -> true
        if (flags & 0b1000) err = true;
        if (Porffor.IR.loadI32(__Porffor_object_slotPtr(obj, slot - 1), 0) != getRaw) err = true;
        if (Porffor.IR.loadI32(__Porffor_object_slotPtr(obj, slot - 1), 4) != setRaw) err = true;
      }

      if (err) throw new TypeError('Cannot redefine property');
    }
    __Porffor_object_setSlotFlags(obj, slot - 1, flags);
  }

  __Porffor_object_slotWriteAccessor(obj, slot - 1, getRaw, setRaw);
  Porffor.IR.gcBarrierValue(obj, Porffor.TYPES.object, get);
  Porffor.IR.gcBarrierValue(obj, Porffor.TYPES.object, set);
};

export const __Porffor_primitive_canDelete = (obj: any, key: any): boolean => {
  if (obj == null) throw new TypeError('Cannot delete property of null');
  if ((Porffor.type(obj) | 0b10000000) != Porffor.TYPES.bytestring) return true;
  key = ecma262.ToPropertyKey(key);
  return __Porffor_string_ownGet(obj, key) === undefined;
};

export const __Porffor_object_deleteWith = (obj: any, key: any, strict: i32): boolean => {
  if (!Porffor.object.isObject(obj)) {
    if (__Porffor_primitive_canDelete(obj, key)) return true;
    if (strict) throw new TypeError('Cannot delete non-configurable property of object');
    return false;
  }

  const trueType: i32 = Porffor.type(obj);
  if (trueType == Porffor.TYPES.function) __Porffor_object_markSetKey(__Porffor_object_hash(ecma262.ToPropertyKey(key)));
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (trueType == Porffor.TYPES.proxy) {
      if (__Porffor_proxy_delete(obj, ecma262.ToPropertyKey(key))) return true;
      if (strict) throw new TypeError('Cannot delete proxy property');
      return false;
    }
  }
  if (Porffor.fastAnd(trueType >= Porffor.TYPES.uint8clampedarray, trueType <= Porffor.TYPES.float64array)) {
    const n: any = __Porffor_typedArray_numericKey(ecma262.ToPropertyKey(key));
    if (Porffor.type(n) == Porffor.TYPES.number) {
      if (!__Porffor_typedArray_validIndex(obj, n)) return true;
      if (strict) throw new TypeError('Cannot delete typed array element');
      return false;
    }
  }

  if (trueType == Porffor.TYPES.array) {
    key = ecma262.ToPropertyKey(key);
    const index: i32 = __Porffor_array_propertyKeyIndex(key);
    if (index != -1) {
      if (__Porffor_array_has(obj as any[], index)) {
        if (__Porffor_array_fixed(obj as any[]) != 0) {
          if (strict) throw new TypeError('Cannot delete non-configurable property of object');
          return false;
        }
        __Porffor_array_delete(obj as any[], index);
        return true;
      }

      if (__Porffor_object_underlyingPtr(obj) == 0) return true;
    }
  }

  if (Porffor.type(obj) != Porffor.TYPES.object) {
    if (trueType == Porffor.TYPES.stringobject) if (__Porffor_string_ownGet(obj, key = ecma262.ToPropertyKey(key)) !== undefined) {
      if (strict) throw new TypeError('Cannot delete non-configurable property of object');
      return false;
    }
    obj = __Porffor_object_underlying(obj);
    if (Porffor.type(obj) != Porffor.TYPES.object) return true;
  }

  const entryPtr: i32 = __Porffor_object_lookup(obj, key, __Porffor_object_hash(key));
  if (entryPtr == 0) {
    // not found, stop
    return true;
  }

  const tail: i32 = Porffor.IR.loadU16(entryPtr, 16);
  if (!(tail & 0b0010)) {
    // not configurable
    if (strict) throw new TypeError('Cannot delete non-configurable property of object');
    return false;
  }

  __Porffor_object_removeEntry(obj, entryPtr);
  return true;
};

export const __Porffor_object_delete = (obj: any, key: any): boolean => __Porffor_object_deleteWith(obj, key, 0);
export const __Porffor_object_deleteStrict = (obj: any, key: any): boolean => __Porffor_object_deleteWith(obj, key, 1);


export const __Porffor_object_removeEntry = (obj: any, entryPtr: i32): void => {
  __Porffor_object_icInvalidate(obj);
  const last: i32 = Porffor.IR.loadI32(obj, 0) - 1;
  if (Porffor.fastAnd((Porffor.IR.loadU8(obj, 4) & 0b1000) == 0, entryPtr == __Porffor_object_entriesPtr(obj) + last * 20)) {
    // keeps the capacity in the padding
    Porffor.IR.fill(entryPtr, 0, 19);
    Porffor.IR.storeI32(obj, 0, last);
    return;
  }

  // a key index still leads here, but nothing matches the hash
  Porffor.IR.storeI32(entryPtr, 0, 0);
  Porffor.IR.storeI32(entryPtr, 4, 0);
  Porffor.IR.storeUnF64(entryPtr, 8, 0);
  Porffor.IR.storeU8(entryPtr, 16, 0b10000);
  Porffor.IR.storeU8(entryPtr, 17, 0);
  Porffor.IR.storeU8(entryPtr, 18, Porffor.TYPES.symbol);
  Porffor.IR.storeU8(obj, 4, Porffor.IR.loadU8(obj, 4) | 0b10000000);
};


// used for { foo: 5 }
export const __Porffor_object_expr_init = (obj: any, key: any, value: any): void => {
  let known: boolean = false;
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(obj) == Porffor.TYPES.proxy) {
      if (!__Porffor_proxy_defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true })) throw new TypeError('Cannot define property of proxy');
      return;
    }
  }
  if (Porffor.type(obj) != Porffor.TYPES.object) obj = __Porffor_object_underlying(obj);
    else {
      const at: i32 = __Porffor_object_keyIndex(obj, key);
      if (Porffor.fastAnd(at > 0, (at & 0x1f0000) == 0xe0000)) {
        __Porffor_object_slotWrite(obj, (at & 0xffff) - 1, value);
        return;
      }
      known = Porffor.fastAnd(at == 0, keyCacheHit == 1);
      if (known) if (__Porffor_object_appendKnown(obj, key, value)) return;
    }

  const hash: i32 = __Porffor_object_hash(key);
  let slot: i32 = __Porffor_object_find(obj, key, hash);
  if (slot == 0) {
    if (__Porffor_object_isInextensible(obj)) throw new TypeError('Cannot define property, object is not extensible');
    const shape: i32 = Porffor.IR.loadU16(obj, 6);
    const size: i32 = Porffor.IR.loadU16(obj, 0);
    slot = __Porffor_object_add(obj, key, hash, 0b1110) + 1;
    if (Porffor.fastAnd(known, hash != 212292208)) __Porffor_object_appendLearn(obj, key, hash, shape, size);
  } else {
    __Porffor_object_setSlotFlags(obj, slot - 1, 0b1110);
  }

  __Porffor_object_slotWrite(obj, slot - 1, value);
};

// false when the shape can't be shared
export const __Porffor_object_clone = (dst: any, src: any): boolean => {
  if (Porffor.fastOr(Porffor.IR.loadU16(dst, 6) != 1, Porffor.IR.loadU8(dst, 4) != 0, Porffor.IR.loadU8(dst, 5) != 0)) return false;
  const shape: i32 = Porffor.IR.loadU16(src, 6);
  if (shape <= 3) return false;
  if ((__Porffor_object_shapeKind(shape) & 0b110) != 0) return false;

  const size: i32 = Porffor.IR.loadU16(src, 0);
  const values: i32 = __Porffor_object_ensureCapacity(dst, size);
  const from: i32 = Porffor.IR.loadI32(src, 12);
  // slots past the last have to stay empty
  Porffor.c`{
    const u8* s = MEM + (u32)${from};
    u8* d = MEM + (u32)${values};
    u32 left = (u32)${size};
    for (; left > 8u; left -= 8u, s += 72, d += 72) memcpy(d, s, 72);
    for (u32 i = 0; i < left; i++) d[i] = s[i];
    porf_copy(d + 8, s + 8, left * 8u);
  }`;
  Porffor.IR.storeU16(dst, 0, size);
  Porffor.IR.storeU16(dst, 6, shape);
  Porffor.IR.gcBarrier(dst, Porffor.TYPES.object);
  return true;
};

// repeats an earlier merge of the same two shapes, false when there was none
export const __Porffor_object_merge = (dst: any, src: any): boolean => {
  const from: i32 = Porffor.IR.loadU16(dst, 6);
  const source: i32 = Porffor.IR.loadU16(src, 6);
  const proto: i32 = Porffor.IR.loadI32(dst, 8);
  if (Porffor.fastOr(from == 0, source == 0, Porffor.IR.loadU8(dst, 4) != 0, Porffor.fastAnd(proto != 0, (Porffor.IR.loadU8(proto, 4) & 0b10000) == 0))) return false;

  let to: i32 = 0;
  let size: i32 = 0;
  Porffor.c`{
    const porf_merge* const e = &porf_merges[(${from} * 31 ^ ${source}) & 127];
    if (e->state == 3 && e->from == ${from} && e->source == ${source} && e->epoch == (u32)${icEpoch}) { ${to} = e->to; ${size} = e->size; }
  }`;
  if (to == 0) return false;

  const values: i32 = __Porffor_object_ensureCapacity(dst, size);
  const read: i32 = Porffor.IR.loadI32(src, 12);
  const count: i32 = Porffor.IR.loadU16(src, 0);
  Porffor.c`{
    const u8* const at = porf_merges[(${from} * 31 ^ ${source}) & 127].at;
    const u8* const s = MEM + (u32)${read};
    u8* const d = MEM + (u32)${values};
    for (u32 i = 0; i < (u32)${count}; i++) {
      const u32 j = at[i], g = i & ~7u, h = j & ~7u;
      memcpy(d + 8 + h + j * 8ull, s + 8 + g + i * 8ull, 8);
      d[j + h * 8ull] = s[i + g * 8ull];
    }
  }`;
  Porffor.IR.storeU16(dst, 0, size);
  Porffor.IR.storeU16(dst, 6, to);
  Porffor.IR.gcBarrier(dst, Porffor.TYPES.object);
  return true;
};

export const __Porffor_object_mergeLearn = (dst: any, src: any, from: i32, had: i32): void => {
  const source: i32 = Porffor.IR.loadU16(src, 6);
  const to: i32 = Porffor.IR.loadU16(dst, 6);
  if (Porffor.fastOr(from == 0, source == 0, to == 0, Porffor.IR.loadU8(dst, 4) != 0)) return;

  // worth it the second time
  let state: i32 = 0;
  Porffor.c`{
    porf_merge* const e = &porf_merges[(${from} * 31 ^ ${source}) & 127];
    if (e->from == ${from} && e->source == ${source} && e->epoch == (u32)${icEpoch}) ${state} = e->state;
      else { e->from = (u16)${from}; e->source = (u16)${source}; e->epoch = (u32)${icEpoch}; e->state = 1; }
    if (${state} == 1) e->state = 2;
  }`;
  if (state != 1) return;

  const count: i32 = Porffor.IR.loadU16(src, 0);
  const size: i32 = Porffor.IR.loadU16(dst, 0);
  if (Porffor.fastOr(count > 52, size > 64, (__Porffor_object_shapeKind(source) & 0b010) != 0)) return;

  let shape: i32 = from;
  let next: i32 = had;
  for (let i: i32 = 0; i < count; i++) {
    const key: any = __Porffor_object_slotKey(src, i);
    const hash: i32 = __Porffor_object_slotHash(src, i);
    const at: i32 = __Porffor_object_find(dst, key, hash);
    if (at == 0) return;
    if ((__Porffor_object_slotFlags(dst, at - 1) & 0b1111) != 0b1110) return;
    if (at > had) {
      next += 1;
      if (at != next) return;
      if (hash == 212292208) return; // __proto__
      if (!__Porffor_object_icFlagLacking(dst, key, hash)) return;
      shape = __Porffor_object_shapeTransition(shape, key, hash, 0b1110);
      if (shape == 0) return;
    }
    const slot: i32 = at - 1;
    Porffor.c`porf_merges[(${from} * 31 ^ ${source}) & 127].at[${i}] = (u8)${slot};`;
  }
  if (Porffor.fastOr(shape != to, next != size)) return;
  Porffor.c`{
    porf_merge* const e = &porf_merges[(${from} * 31 ^ ${source}) & 127];
    e->to = (u16)${to}; e->size = (u8)${size}; e->epoch = (u32)${icEpoch}; e->state = 3;
  }`;
};

// fixed: of a class, which can fail
export const __Porffor_object_defineHalf = (obj: any, key: any, func: any, setter: boolean, flags: i32, fixed: boolean): void => {
  if (Porffor.type(obj) != Porffor.TYPES.object) obj = __Porffor_object_underlying(obj);

  const hash: i32 = __Porffor_object_hash(key);
  let slot: i32 = __Porffor_object_find(obj, key, hash);
  let other: any = undefined;
  if (slot == 0) {
    if (fixed && __Porffor_object_isInextensible(obj)) throw new TypeError('Cannot define property, object is inextensible');
    slot = __Porffor_object_add(obj, key, hash, flags) + 1;
  } else {
    const tail: i32 = __Porffor_object_slotFlags(obj, slot - 1);
    if (fixed && (tail & 0b0010) == 0) throw new TypeError('Cannot redefine property');
    if (tail & 0b0001) other = setter ? __Porffor_object_slotGetter(obj, slot - 1) : __Porffor_object_slotSetter(obj, slot - 1);
    __Porffor_object_setSlotFlags(obj, slot - 1, flags);
  }

  __Porffor_object_slotWriteAccessor(obj, slot - 1, setter ? other : func, setter ? func : other);
  Porffor.IR.gcBarrierValue(obj, Porffor.TYPES.object, func);
  Porffor.IR.gcBarrierValue(obj, Porffor.TYPES.object, other);
};
export const __Porffor_object_expr_get = (obj: any, key: any, get: any): void => { __Porffor_object_defineHalf(obj, key, get, false, 0b1111, false); };
export const __Porffor_object_expr_set = (obj: any, key: any, set: any): void => { __Porffor_object_defineHalf(obj, key, set, true, 0b1111, false); };
export const __Porffor_object_class_get = (obj: any, key: any, get: any): void => { __Porffor_object_defineHalf(obj, key, get, false, 0b1011, true); };
export const __Porffor_object_class_set = (obj: any, key: any, set: any): void => { __Porffor_object_defineHalf(obj, key, set, true, 0b1011, true); };

// used for { foo() {} }
export const __Porffor_object_class_method = (obj: any, key: any, value: any): void => {
  if (Porffor.type(obj) != Porffor.TYPES.object) obj = __Porffor_object_underlying(obj);

  const hash: i32 = __Porffor_object_hash(key);
  let slot: i32 = __Porffor_object_find(obj, key, hash);
  if (slot == 0) {
    if (__Porffor_object_isInextensible(obj)) {
      throw new TypeError('Cannot define property, object is inextensible');
    }
    slot = __Porffor_object_add(obj, key, hash, 0b1010) + 1;
  } else {
    if ((__Porffor_object_slotFlags(obj, slot - 1) & 0b0010) == 0) throw new TypeError('Cannot redefine property');
    __Porffor_object_setSlotFlags(obj, slot - 1, 0b1010);
  }

  __Porffor_object_slotWrite(obj, slot - 1, value);
};

