import process from './process.js';
import * as types from './util/types.js';
import { deepEqual } from './internal/deep-equal.js';
import { TextEncoder, TextDecoder } from './internal/encoding.js';
import { inspect, format, formatWithOptions, stripVTControlCharacters } from './internal/inspect.js';
import { parseEnv as parseEnvContent } from './internal/dotenv.js';
import { debounce, throttle } from './internal/debounce.js';
import { AbortController, AbortSignal } from './internal/event_target.js';
import { nextTick } from './internal/loop.js';
import { errnoName, errnoCount, errnoAt, signalNames, signalNumber } from './internal/bytes.js';
import {
  errFalsyValueRejection, errInvalidArgType, errInvalidArgValue, errOutOfRange, errParseArgsInvalidOptionValue, errParseArgsUnexpectedPositional,
  errParseArgsUnknownOption
} from './internal/errors.js';
import { validateFunction, validateOneOf, validateString } from './internal/validators.js';

export { types, TextEncoder, TextDecoder, inspect, format, formatWithOptions, stripVTControlCharacters, debounce, throttle };

export const inherits = (ctor, superCtor) => {
  if (typeof ctor !== 'function') throw errInvalidArgType('ctor', 'Function', ctor);
  if (typeof superCtor !== 'function') throw errInvalidArgType('superCtor', 'Function', superCtor);
  Object.defineProperty(ctor, 'super_', { value: superCtor, writable: true, configurable: true });
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
};

const kCustomPromisified = Symbol.for('nodejs.util.promisify.custom');
const kCustomPromisifyArgs = Symbol.for('nodejs.util.promisify.customArgs');

export function promisify(original) {
  validateFunction(original, 'original');
  if (typeof original[kCustomPromisified] === 'function') return original[kCustomPromisified];

  // callbacks with several results resolve to an object of them, e.g. fs.read's { bytesRead, buffer }
  const names = original[kCustomPromisifyArgs];
  function fn(...args) {
    return new Promise((resolve, reject) => {
      original.call(this, ...args, (err, ...values) => {
        if (err) return reject(err);
        if (names === undefined || values.length < 2) return resolve(values[0]);
        const obj = {};
        for (let i = 0; i < names.length; i++) obj[names[i]] = values[i];
        resolve(obj);
      });
    });
  }
  Object.setPrototypeOf(fn, Object.getPrototypeOf(original));
  Object.defineProperty(fn, kCustomPromisified, { value: fn, configurable: true });
  return Object.defineProperties(fn, Object.getOwnPropertyDescriptors(original));
}
promisify.custom = kCustomPromisified;

export function callbackify(original) {
  validateFunction(original, 'original');
  function callbackified(...args) {
    const last = args.pop();
    validateFunction(last, 'last argument');
    const callback = last.bind(this);
    original.apply(this, args).then(value => nextTick(callback, null, value), reason => nextTick(callback, reason || errFalsyValueRejection(reason)));
  }
  const descriptors = Object.getOwnPropertyDescriptors(original);
  if (typeof descriptors.length.value === 'number') descriptors.length.value++;
  if (typeof descriptors.name.value === 'string') descriptors.name.value += 'Callbackified';
  return Object.defineProperties(callbackified, descriptors);
}

const codesWarned = new Set();
export function deprecate(fn, msg, code) {
  let warned = false;
  function deprecated(...args) {
    if (!warned && !process.noDeprecation) {
      warned = true;
      if (code === undefined || !codesWarned.has(code)) {
        codesWarned.add(code);
        process.emitWarning(msg, 'DeprecationWarning', code);
      }
    }
    if (new.target) return Reflect.construct(fn, args, new.target);
    return fn.apply(this, args);
  }
  Object.setPrototypeOf(deprecated, fn);
  if (fn.prototype) deprecated.prototype = fn.prototype;
  return deprecated;
}

export const isArray = deprecate(Array.isArray, 'The `util.isArray` API is deprecated. Please use `Array.isArray()` instead.', 'DEP0044');

let debugEnabled;
const testDebugEnabled = section => {
  if (debugEnabled === undefined) {
    // NODE_DEBUG is a comma separated list of sections, * as a wildcard
    const pattern = (process.env.NODE_DEBUG ?? '').replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replaceAll('*', '.*').replaceAll(',', '$|^');
    debugEnabled = pattern === '' ? null : new RegExp(`^${pattern}$`, 'i');
  }
  return debugEnabled?.test(section) ?? false;
};

// the section is looked up on first use, so NODE_DEBUG can still change before that
export const debuglog = (set, cb) => {
  const section = set.toUpperCase();
  let enabled, first = true;
  const logger = (...args) => {
    enabled ??= testDebugEnabled(section);
    if (first && typeof cb === 'function') {
      first = false;
      cb(logger);
    }
    if (enabled) process.stderr.write(`${section} ${process.pid}: ${format(...args)}\n`);
  };
  Object.defineProperty(logger, 'enabled', { get: () => enabled ??= testDebugEnabled(section), configurable: true, enumerable: true });
  return logger;
};

export const debug = debuglog;

export const isDeepStrictEqual = (a, b) => deepEqual(a, b, true);
export const isPartialDeepStrictEqual = (a, b) => deepEqual(a, b, 'partial');

const validateErrno = err => {
  if (typeof err !== 'number') throw errInvalidArgType('err', 'number', err);
  if (err >= 0 || !Number.isSafeInteger(err)) throw errOutOfRange('err', 'a negative integer', err);
};

export const getSystemErrorName = err => {
  validateErrno(err);
  return errnoName(-err)[0];
};

export const getSystemErrorMessage = err => {
  validateErrno(err);
  return errnoName(-err)[1];
};

export const getSystemErrorMap = () => {
  const map = new Map();
  for (let i = 0; i < errnoCount(); i++) {
    const err = errnoAt(i)[1];
    map.set(-err, errnoName(err));
  }
  return map;
};

export const parseEnv = content => {
  validateString(content, 'content');
  return parseEnvContent(content);
};

export const toUSVString = string => `${string}`.toWellFormed();

export const aborted = (signal, resource) => {
  if (!(signal instanceof AbortSignal)) throw errInvalidArgType('signal', 'AbortSignal', signal);
  if (resource === null || (typeof resource !== 'object' && typeof resource !== 'function')) throw errInvalidArgType('resource', 'object', resource);
  if (signal.aborted) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers();
  signal.addEventListener('abort', () => resolve(), { once: true });
  return promise;
};

export const transferableAbortSignal = signal => {
  if (!(signal instanceof AbortSignal)) throw errInvalidArgType('signal', 'AbortSignal', signal);
  return signal;
};
export const transferableAbortController = () => new AbortController();

export const markPromiseAsHandled = promise => {
  promise.then(undefined, () => {});
};

export const convertProcessSignalToExitCode = signalCode => {
  validateOneOf(signalCode, 'signalCode', signalNames);
  return 128 + signalNumber(signalCode);
};

const shouldColorize = stream => {
  const force = process.env.FORCE_COLOR;
  if (force !== undefined) return force !== '0' && force !== 'false';
  if (!stream?.isTTY) return false;
  if (typeof stream.getColorDepth === 'function') return stream.getColorDepth() > 2;
  return process.env.NO_COLOR === undefined && process.env.NODE_DISABLE_COLORS === undefined && process.env.TERM !== 'dumb';
};

// nested styles reopen the outer one where they close, mid-text
const reopen = (text, close, open) => {
  const keepClose = close === '\x1b[22m';
  let out = '', last = 0;
  for (let i = text.indexOf(close); i !== -1; i = text.indexOf(close, i + close.length)) {
    if (i + close.length >= text.length) break;
    out += text.slice(last, i) + (keepClose ? close + open : open);
    last = i + close.length;
  }
  return out + text.slice(last);
};

const hexColor = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

const hexToAnsi = hex => {
  const rgb = parseInt(hex.length === 4 ? hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3] : hex.slice(1), 16);
  return `38;2;${rgb >> 16};${(rgb >> 8) & 255};${rgb & 255}`;
};

export const styleText = (format, text, { validateStream = true, stream = process.stdout } = {}) => {
  const formats = Array.isArray(format) ? format : [ format ];
  for (const key of formats) {
    if (typeof key === 'string' && key[0] === '#') {
      if (!hexColor.test(key)) throw errInvalidArgValue('format', key, 'must be a valid hex color (#RGB or #RRGGBB)');
    } else if (key !== 'none' && inspect.colors[key] == null) validateOneOf(key, 'format', Object.keys(inspect.colors));
  }
  if (validateStream && !shouldColorize(stream)) return text;
  let opens = '', closes = '';
  for (const key of formats) {
    if (key === 'none') continue;
    const [ openCode, closeCode ] = key[0] === '#' ? [ hexToAnsi(key), 39 ] : inspect.colors[key];
    const open = `\x1b[${openCode}m`, close = `\x1b[${closeCode}m`;
    text = reopen(text, close, open);
    opens += open;
    closes = close + closes;
  }
  return opens + text + closes;
};

const getOwn = (obj, prop) => Object.hasOwn(obj, prop) ? obj[prop] : undefined;

// args -> [ { kind: option | positional | option-terminator, ... } ]
const argsToTokens = (args, options) => {
  const longOf = short => Object.keys(options).find(name => getOwn(options[name], 'short') === short) ?? short;
  const typeOf = name => Object.hasOwn(options, name) ? getOwn(options[name], 'type') : undefined;
  const tokens = [];
  let index = -1, groupCount = 0;
  const remaining = args.slice();
  while (remaining.length > 0) {
    const arg = remaining.shift();
    if (groupCount > 0) groupCount--;
      else index++;

    if (arg === '--') {
      tokens.push({ kind: 'option-terminator', index });
      for (const value of remaining) tokens.push({ kind: 'positional', index: ++index, value });
      break;
    }

    const short = arg.length >= 2 && arg[0] === '-' && arg[1] !== '-';
    if ((short && arg.length === 2) || (arg.startsWith('--') && arg.length > 2 && !arg.includes('=', 3))) {
      const name = short ? longOf(arg[1]) : arg.slice(2);
      let value, inlineValue;
      if (typeOf(name) === 'string' && remaining.length > 0) {
        value = remaining.shift();
        inlineValue = false;
      }
      tokens.push({ kind: 'option', name, rawName: arg, index, value, inlineValue });
      if (value != null) index++;
    } else if (short && typeOf(longOf(arg[1])) === 'string') {
      tokens.push({ kind: 'option', name: longOf(arg[1]), rawName: `-${arg[1]}`, index, value: arg.slice(2), inlineValue: true });
    } else if (short) {
      // -abc is -a -b -c, a string option takes the rest: -abfFILE is -a -b -fFILE
      const expanded = [];
      for (let i = 1; i < arg.length; i++) {
        if (typeOf(longOf(arg[i])) !== 'string' || i === arg.length - 1) {
          expanded.push(`-${arg[i]}`);
        } else {
          expanded.push(`-${arg.slice(i)}`);
          break;
        }
      }
      remaining.unshift(...expanded);
      groupCount = expanded.length;
    } else if (arg.startsWith('--') && arg.length > 2) {
      const equals = arg.indexOf('=');
      tokens.push({ kind: 'option', name: arg.slice(2, equals), rawName: arg.slice(0, equals), index, value: arg.slice(equals + 1), inlineValue: true });
    } else {
      tokens.push({ kind: 'positional', index, value: arg });
    }
  }
  return tokens;
};

const checkToken = (token, options, allowPositionals, allowNegative) => {
  let name = token.name;
  if (allowNegative && name.startsWith('no-') && !Object.hasOwn(options, name)) name = name.slice(3);
  const type = Object.hasOwn(options, name) ? getOwn(options[name], 'type') : undefined;
  if (type === undefined || (name !== token.name && type !== 'boolean')) throw errParseArgsUnknownOption(token.rawName, allowPositionals);

  const short = getOwn(options[name], 'short');
  const shortAndLong = `${short ? `-${short}, ` : ''}--${name}`;
  if (type === 'string' && typeof token.value !== 'string') throw errParseArgsInvalidOptionValue(`Option '${shortAndLong} <value>' argument missing`);
  if (type === 'boolean' && token.value != null) throw errParseArgsInvalidOptionValue(`Option '${shortAndLong}' does not take an argument`);
  if (!token.inlineValue && token.value?.length > 1 && token.value[0] === '-') {
    const example = token.rawName.startsWith('--') ? `'${token.rawName}=-XYZ'` : `'--${token.name}=-XYZ' or '${token.rawName}-XYZ'`;
    throw errParseArgsInvalidOptionValue(`Option '${token.rawName}' argument is ambiguous.
Did you forget to specify the option argument for '${token.rawName}'?
To specify an option argument starting with a dash use ${example}.`);
  }
};

export const parseArgs = (config = {}) => {
  const args = getOwn(config, 'args') ?? process.argv.slice(2);
  const strict = getOwn(config, 'strict') ?? true;
  const allowPositionals = getOwn(config, 'allowPositionals') ?? !strict;
  const allowNegative = getOwn(config, 'allowNegative') ?? false;
  const options = getOwn(config, 'options') ?? Object.create(null);
  for (const name in options) {
    const type = getOwn(options[name], 'type');
    if (type !== 'string' && type !== 'boolean') throw errInvalidArgType(`options.${name}.type`, "('string'|'boolean')", type);
    if (Object.hasOwn(options[name], 'short') && options[name].short.length !== 1) throw errInvalidArgValue(`options.${name}.short`, options[name].short, 'must be a single character');
  }

  const tokens = argsToTokens(args, options);
  const result = { values: Object.create(null), positionals: [] };
  if (getOwn(config, 'tokens')) result.tokens = tokens;
  for (const token of tokens) {
    if (token.kind === 'positional') {
      if (!allowPositionals) throw errParseArgsUnexpectedPositional(token.value);
      result.positionals.push(token.value);
    }
    if (token.kind !== 'option') continue;

    if (strict) checkToken(token, options, allowPositionals, allowNegative);
    let { name, value } = token;
    if (name === '__proto__') continue;
    if (allowNegative && name.startsWith('no-') && value === undefined) {
      name = name.slice(3);
      value = false;
    }
    value ??= true;
    if (Object.hasOwn(options, name) && getOwn(options[name], 'multiple')) (result.values[name] ??= []).push(value);
      else result.values[name] = value;
  }

  for (const name in options) {
    const defaultValue = getOwn(options[name], 'default');
    if (defaultValue !== undefined && result.values[name] === undefined && name !== '__proto__') result.values[name] = defaultValue;
  }
  return result;
};

export default {
  format, formatWithOptions, inspect, inherits, promisify, callbackify, deprecate, debuglog, debug, isDeepStrictEqual, isPartialDeepStrictEqual,
  getSystemErrorName, getSystemErrorMessage, getSystemErrorMap, isArray, toUSVString, aborted, transferableAbortSignal, transferableAbortController,
  markPromiseAsHandled, convertProcessSignalToExitCode, stripVTControlCharacters, styleText, parseArgs, parseEnv, debounce, throttle, types, TextEncoder,
  TextDecoder
};
