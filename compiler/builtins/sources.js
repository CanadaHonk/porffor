import { TYPES, TYPE_NAMES, ERROR_NAMES } from '../types.js';
import internal_hashtableSource from './_internal_hashtable.ts' with { type: 'text' };
import internal_objectSource from './_internal_object.ts' with { type: 'text' };
import arraySource from './array.ts' with { type: 'text' };
import arraybufferSource from './arraybuffer.ts' with { type: 'text' };
import asynccontextSource from './asynccontext.ts' with { type: 'text' };
import base64Source from './base64.ts' with { type: 'text' };
import bigintSource from './bigint.ts' with { type: 'text' };
import booleanSource from './boolean.ts' with { type: 'text' };
import consoleSource from './console.ts' with { type: 'text' };
import dataviewSource from './dataview.ts' with { type: 'text' };
import dateSource from './date.ts' with { type: 'text' };
import disposableSource from './disposable.ts' with { type: 'text' };
import functionSource from './function.ts' with { type: 'text' };
import generatorSource from './generator.ts' with { type: 'text' };
import iteratorSource from './iterator.ts' with { type: 'text' };
import jsonSource from './json.ts' with { type: 'text' };
import mapSource from './map.ts' with { type: 'text' };
import mathSource from './math.ts' with { type: 'text' };
import moduleSource from './module.ts' with { type: 'text' };
import numberSource from './number.ts' with { type: 'text' };
import objectSource from './object.ts' with { type: 'text' };
import operationsSource from './operations.ts' with { type: 'text' };
import promiseSource from './promise.ts' with { type: 'text' };
import proxySource from './proxy.ts' with { type: 'text' };
import receiverSource from './receiver.ts' with { type: 'text' };
import reflectSource from './reflect.ts' with { type: 'text' };
import regexpSource from './regexp.ts' with { type: 'text' };
import regexp_unicodeSource from './regexp_unicode.ts' with { type: 'text' };
import setSource from './set.ts' with { type: 'text' };
import stringSource from './string.ts' with { type: 'text' };
import string_f64Source from './string_f64.ts' with { type: 'text' };
import symbolSource from './symbol.ts' with { type: 'text' };
import uint8array_base64Source from './uint8array_base64.ts' with { type: 'text' };
import uriSource from './uri.ts' with { type: 'text' };
import weakmapSource from './weakmap.ts' with { type: 'text' };
import weakrefSource from './weakref.ts' with { type: 'text' };
import weaksetSource from './weakset.ts' with { type: 'text' };
import z_ecma262Source from './z_ecma262.ts' with { type: 'text' };
import internal_object_setOf from './_internal_object_set.js';
import annexb_stringOf from './annexb_string.js';
import atomicsOf from './atomics.js';
import bigint_limbsOf from './bigint_limbs.js';
import errorOf from './error.js';
import math_nativeOf from './math_native.js';
import nativeOf from './native.js';
import object_hiddenPrototypeOf from './object_hiddenPrototype.js';
import typedarrayOf from './typedarray.js';

const types = { TYPES, TYPE_NAMES, ERROR_NAMES };
export default [
  internal_hashtableSource,
  internal_objectSource,
  arraySource,
  arraybufferSource,
  asynccontextSource,
  base64Source,
  bigintSource,
  booleanSource,
  consoleSource,
  dataviewSource,
  dateSource,
  disposableSource,
  functionSource,
  generatorSource,
  iteratorSource,
  jsonSource,
  mapSource,
  mathSource,
  moduleSource,
  numberSource,
  objectSource,
  operationsSource,
  promiseSource,
  proxySource,
  receiverSource,
  reflectSource,
  regexpSource,
  regexp_unicodeSource,
  setSource,
  stringSource,
  string_f64Source,
  symbolSource,
  uint8array_base64Source,
  uriSource,
  weakmapSource,
  weakrefSource,
  weaksetSource,
  z_ecma262Source,
  internal_object_setOf(types),
  annexb_stringOf(types),
  atomicsOf(types),
  bigint_limbsOf(types),
  errorOf(types),
  math_nativeOf(types),
  nativeOf(types),
  object_hiddenPrototypeOf(types),
  typedarrayOf(types)
];
