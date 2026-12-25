import { setImmediate } from './timers.js';
import { DOMException } from './internal/domexception.js';
import { structuredClone } from './internal/web.js';
import { codedError, errIllegalConstructor, errInvalidArgValue, errMissingArgs } from './internal/errors.js';
import { validateFunction } from './internal/validators.js';

const perf = performance;
const timeOrigin = Date.now() - perf.now();
const inspectCustom = Symbol.for('nodejs.util.inspect.custom');
const kConstruct = Symbol('kConstruct');

export class PerformanceEntry {
  #name;
  #entryType;
  #startTime;
  #duration;
  #detail;

  constructor(key, name, entryType, startTime, duration, detail) {
    if (key !== kConstruct) throw errIllegalConstructor();
    this.#name = name;
    this.#entryType = entryType;
    this.#startTime = startTime;
    this.#duration = duration;
    this.#detail = detail;
  }

  get name() {
    return this.#name;
  }

  get entryType() {
    return this.#entryType;
  }

  get startTime() {
    return this.#startTime;
  }

  get duration() {
    return this.#duration;
  }

  get detail() {
    return this.#detail;
  }

  toJSON() {
    return { name: this.#name, entryType: this.#entryType, startTime: this.#startTime, duration: this.#duration, detail: this.#detail };
  }

  [inspectCustom](depth, options, inspect) {
    return `${this.constructor.name} ${inspect(this.toJSON(), options)}`;
  }
}

export class PerformanceMark extends PerformanceEntry {
  constructor(name, options = undefined) {
    super(kConstruct, `${name}`, 'mark', options?.startTime ?? perf.now(), 0, options?.detail == null ? null : structuredClone(options.detail));
  }
}

export class PerformanceMeasure extends PerformanceEntry {
  constructor(key, name, startTime, duration, detail) {
    if (key !== kConstruct) throw errIllegalConstructor();
    super(kConstruct, name, 'measure', startTime, duration, detail);
  }
}

const marks = [], measures = [], markTimes = new Map();

class PerformanceObserverEntryList {
  constructor(entries) {
    this._entries = entries.sort((a, b) => a.startTime - b.startTime);
  }

  getEntries() {
    return this._entries.slice();
  }

  getEntriesByType(type) {
    return this._entries.filter(entry => entry.entryType === type);
  }

  getEntriesByName(name, type) {
    return this._entries.filter(entry => entry.name === name && (type === undefined || entry.entryType === type));
  }
}

// batched once the current work is done
const observers = new Set();

export class PerformanceObserver {
  constructor(callback) {
    this._callback = callback;
    this._types = [];
    this._buffer = [];
  }

  static get supportedEntryTypes() {
    return [ 'function', 'mark', 'measure' ];
  }

  // one type at a time adds up, entryTypes replaces
  observe({ entryTypes, type, buffered } = {}) {
    if (entryTypes === undefined && type === undefined) throw errMissingArgs('options.entryTypes', 'options.type');
    if (entryTypes != null && type != null) throw errInvalidArgValue('options.entryTypes', entryTypes, 'options.entryTypes can not set with options.type together');
    if (entryTypes != null) this._types = entryTypes;
      else if (!this._types.includes(type)) this._types.push(type);
    observers.add(this);

    if (buffered && type != null) {
      this._buffer.push(...perf.getEntriesByType(type));
      queueDispatch();
    }
  }

  disconnect() {
    observers.delete(this);
    this._buffer = [];
  }

  takeRecords() {
    const list = this._buffer;
    this._buffer = [];
    return list;
  }
}

let dispatchQueued = false;
const queueDispatch = () => {
  if (dispatchQueued) return;
  dispatchQueued = true;
  setImmediate(() => {
    dispatchQueued = false;
    for (const observer of [ ...observers ]) if (observer._buffer.length > 0) observer._callback.call(observer, new PerformanceObserverEntryList(observer.takeRecords()), observer);
  });
};

const enqueue = entry => {
  for (const observer of observers) {
    if (!observer._types.includes(entry.entryType)) continue;
    observer._buffer.push(entry);
    queueDispatch();
  }
};

const markTime = name => {
  if (name === undefined) return undefined;
  if (typeof name === 'number') {
    if (name < 0) throw codedError(SyntaxError, 'ERR_INVALID_PERFORMANCE_MARK', `The "${name}" performance mark has not been set`);
    return name;
  }
  const time = markTimes.get(`${name}`);
  if (time === undefined) throw new DOMException(`The "${name}" performance mark has not been set`, 'SyntaxError');
  return time;
};

const invalidMeasure = message => codedError(TypeError, 'ERR_PERFORMANCE_MEASURE_INVALID_OPTIONS', message);

const measureRange = (startOrOptions, endMark) => {
  let start, end, duration, options = false;
  if (startOrOptions !== null && typeof startOrOptions === 'object') {
    ({ start, end, duration } = startOrOptions);
    options = start !== undefined || end !== undefined;
  }
  if (options) {
    if (endMark !== undefined) throw invalidMeasure('endMark must not be specified');
    if (start !== undefined && end !== undefined && duration !== undefined) throw invalidMeasure('Must not have options.start, options.end, and options.duration specified');
  }

  if (endMark !== undefined) end = markTime(endMark);
    else if (options && end !== undefined) end = markTime(end);
    else if (options && duration !== undefined) end = markTime(start) + markTime(duration);
    else end = perf.now();

  if (typeof startOrOptions === 'string') start = markTime(startOrOptions);
    else if (options && start !== undefined) start = markTime(start);
    else if (options && duration !== undefined) start = end - markTime(duration);
    else start = 0;
  return [ start, end - start ];
};

const clear = (list, name) => {
  for (let i = list.length - 1; i >= 0; i--) {
    if (name === undefined || list[i].name === `${name}`) list.splice(i, 1);
  }
};

const timerified = new WeakMap();

// node's performance is the global one, extended
export { perf as performance };
Object.assign(perf, {
  timeOrigin,
  mark: (name, options) => {
    const entry = new PerformanceMark(name, options);
    marks.push(entry);
    markTimes.set(entry.name, entry.startTime);
    enqueue(entry);
    return entry;
  },
  measure: (name, startOrOptions, endMark) => {
    const [ start, duration ] = measureRange(startOrOptions, endMark);
    const detail = startOrOptions?.detail;
    const entry = new PerformanceMeasure(kConstruct, `${name}`, start, duration, detail == null ? null : structuredClone(detail));
    measures.push(entry);
    enqueue(entry);
    return entry;
  },
  getEntries: () => [ ...marks, ...measures ].sort((a, b) => a.startTime - b.startTime),
  getEntriesByName: (name, type) => perf.getEntries().filter(entry => entry.name === `${name}` && (type === undefined || entry.entryType === type)),
  getEntriesByType: type => perf.getEntries().filter(entry => entry.entryType === type),
  clearMarks: name => {
    clear(marks, name);
    if (name === undefined) markTimes.clear();
      else markTimes.delete(`${name}`);
  },
  clearMeasures: name => clear(measures, name),
  timerify: fn => {
    validateFunction(fn, 'fn');
    if (timerified.has(fn)) return timerified.get(fn);
    const report = (start, args) => enqueue(new PerformanceEntry(kConstruct, fn.name, 'function', start, perf.now() - start, args));
    function wrapper(...args) {
      const start = perf.now();
      const result = new.target ? Reflect.construct(fn, args, fn) : fn.apply(this, args);
      if (!new.target && typeof result?.finally === 'function') return result.finally(() => report(start, args));
      report(start, args);
      return result;
    }
    Object.defineProperties(wrapper, { length: { value: fn.length, configurable: true }, name: { value: `timerified ${fn.name}`, configurable: true } });
    timerified.set(fn, wrapper);
    return wrapper;
  }
});

export default { performance: perf, PerformanceEntry, PerformanceMark, PerformanceMeasure, PerformanceObserver };
