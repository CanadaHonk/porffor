// fs.watch on uv_fs_event, fs.watchFile on uv_fs_poll
import { Buffer } from '../../buffer.js';
import { EventEmitter } from '../../events.js';
import { basename, join, matchesGlob, resolve } from '../../path.js';
import { nextTick } from '../loop.js';
import { errInvalidArgType, errInvalidArgValue } from '../errors.js';
import { validateFunction } from '../validators.js';
import * as uv from '../uv.js';
import * as binding from './binding.js';
import { getOptions, getValidatedPath, statsFrom } from './utils.js';

Porffor.c`
static void porf_fs_event_cb(uv_fs_event_t *h, const char *name, i32 events, i32 status) {
  const size_t len = name ? strlen(name) : 0;
  char *data = NULL;
  if (len) memcpy(data = malloc(len), name, len);
  porf_uv_push(PORF_UV_FS_EVENT, PORF_UV_ID(h), status ? status : events, data, len);
}

// the current stat then the previous
static void porf_fs_poll_cb(uv_fs_poll_t *h, i32 status, const uv_stat_t *prev, const uv_stat_t *curr) {
  i64 *stats = malloc(sizeof(i64) * 36);
  porf_fs_stat_out(curr, stats);
  porf_fs_stat_out(prev, stats + 18);
  porf_uv_push(PORF_UV_FS_POLL, PORF_UV_ID(h), status, (char*)stats, 0);
}
`;

const RENAME = 1;

// only macos and windows watch a whole tree with one handle
const watchesTrees = () => {
  let out = 0;
  Porffor.c`#ifdef __APPLE__
${out} = 1;
#endif`;
  return out === 1;
};

const eventNew = id => {
  let p = 0;
  Porffor.c`{
  porf_uv_handle *h = porf_uv_new(porf_jv_val(${id}));
  uv_fs_event_init(porf_uv_loop, &h->h.fs_event);
  ${p} = (f64)(u64)h;
}`;
  return p;
};

const eventStart = (handle, path, recursive) => {
  let err = 0;
  Porffor.c`{
  char *s = porf_node_bytes(${path}, NULL);
  ${err} = uv_fs_event_start(&PORF_UV_H(${handle})->h.fs_event, porf_fs_event_cb, s, porf_jv_val(${recursive}) ? UV_FS_EVENT_RECURSIVE : 0);
  free(s);
}`;
  return err;
};

const pollNew = id => {
  let p = 0;
  Porffor.c`{
  porf_uv_handle *h = porf_uv_new(porf_jv_val(${id}));
  uv_fs_poll_init(porf_uv_loop, &h->h.fs_poll);
  ${p} = (f64)(u64)h;
}`;
  return p;
};

const pollStart = (handle, path, interval) => {
  Porffor.c`{
  char *s = porf_node_bytes(${path}, NULL);
  uv_fs_poll_start(&PORF_UV_H(${handle})->h.fs_poll, porf_fs_poll_cb, s, (u32)porf_jv_val(${interval}));
  free(s);
}`;
};

const freeStats = p => {
  Porffor.c`free((void*)(u64)porf_jv_val(${p}));`;
};

// globs without a slash match in any directory
const ignoring = option => {
  const list = Array.isArray(option) ? option : [ option ];
  for (const x of list) {
    if (typeof x !== 'string' && typeof x !== 'function' && !(x instanceof RegExp)) throw errInvalidArgType('options.ignore', [ 'string', 'RegExp', 'Function' ], x);
    if (x === '') throw errInvalidArgValue('options.ignore', x, 'must be a non-empty string');
  }
  return name => list.some(x => typeof x === 'function' ? x(name) : typeof x === 'string' ? matchesGlob(x.includes('/') ? name : basename(name), x) : x.test(name));
};

class FSWatcher extends EventEmitter {
  #path;
  #encoding;
  #ignored;
  // directories under path need their own handles
  #tree;
  // by path relative to the watched one
  #handles = new Map();
  #closed = false;

  constructor(path, persistent, recursive, encoding, ignore) {
    super();
    this.#path = path;
    this.#encoding = encoding;
    this.#ignored = ignore === undefined ? null : ignoring(ignore);
    this.#tree = recursive && !watchesTrees();
    const err = this.#start('', recursive && !this.#tree);
    if (err) throw this.#error(err);
    if (this.#tree) this.#addTree('', false);
    if (!persistent) this.unref();
  }

  #error(err) {
    return Object.assign(binding.uvException(-err, 'watch', this.#path), { filename: this.#path });
  }

  #start(rel, recursive) {
    const handle = eventNew(uv.register((kind, status, name) => {
      if (kind === uv.FS_EVENT && !this.#closed) this.#onEvent(rel, status, name);
    }));
    const err = eventStart(handle, join(this.#path, rel), recursive);
    if (err) uv.close(handle);
      else this.#handles.set(rel, handle);
    return err;
  }

  #onEvent(dir, status, name) {
    if (status < 0) {
      this.close();
      return this.emit('error', this.#error(status));
    }
    const event = status & RENAME ? 'rename' : 'change';
    if (name !== null) name = Buffer.from(name.buffer);
    if (!this.#tree) return this.#report(event, name);

    // a removed directory reports itself too
    if (dir !== '' && binding.tryStat(join(this.#path, dir)) === undefined) return this.#removeTree(dir);
    const rel = join(dir, name.toString());
    this.#report(event, Buffer.from(rel));
    if (event === 'rename' && !this.#closed) this.#addTree(rel, true);
  }

  #report(event, name) {
    if (this.#ignored !== null && name !== null && this.#ignored(name.toString())) return;
    this.emit('change', event, name === null || this.#encoding === 'buffer' ? name : name.toString(this.#encoding ?? 'utf8'));
  }

  #removeTree(rel) {
    for (const [ dir, handle ] of this.#handles) {
      if (dir !== rel && !dir.startsWith(`${rel}/`)) continue;
      uv.close(handle);
      this.#handles.delete(dir);
    }
  }

  // watches rel and directories under it, reporting new entries
  #addTree(rel, report) {
    const path = join(this.#path, rel);
    if (!binding.tryStat(path, true)?.isDirectory() || (rel !== '' && (this.#handles.has(rel) || this.#start(rel, false)))) return;
    for (const name of binding.readdir(path)[0]) {
      const child = join(rel, name);
      if (report) this.#report('rename', Buffer.from(child));
      this.#addTree(child, report);
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const handle of this.#handles.values()) uv.close(handle);
    nextTick(() => this.emit('close'));
  }

  ref() {
    if (!this.#closed) for (const handle of this.#handles.values()) uv.ref(handle);
    return this;
  }

  unref() {
    if (!this.#closed) for (const handle of this.#handles.values()) uv.unref(handle);
    return this;
  }
}

export function watch(filename, options, listener) {
  if (typeof options === 'function') listener = options;
  options = getOptions(options);
  const { signal } = options;
  const watcher = new FSWatcher(String(getValidatedPath(filename)), options.persistent ?? true, !!options.recursive, options.encoding, options.ignore);
  if (listener) watcher.on('change', listener);
  if (signal?.aborted) nextTick(() => watcher.close());
    else signal?.addEventListener('abort', () => watcher.close(), { once: true });
  return watcher;
}

// a missing file is all zero
class StatWatcher extends EventEmitter {
  #handle;
  #stopped = false;

  constructor(path, interval, persistent, bigint) {
    super();
    this.#handle = pollNew(uv.register((kind, status, p) => {
      if (kind !== uv.FS_POLL) return;
      const stats = binding.numbersAt(p, bigint, 36);
      freeStats(p);
      if (!this.#stopped) this.emit('change', statsFrom(stats.subarray(0, 18)), statsFrom(stats.subarray(18)));
    }));
    pollStart(this.#handle, path, interval);
    if (!persistent) this.unref();
  }

  stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    uv.close(this.#handle);
    nextTick(() => this.emit('stop'));
  }

  ref() {
    if (!this.#stopped) uv.ref(this.#handle);
    return this;
  }

  unref() {
    if (!this.#stopped) uv.unref(this.#handle);
    return this;
  }
}

const statWatchers = new Map();

export function watchFile(filename, options, listener) {
  const path = resolve(String(getValidatedPath(filename)));
  if (typeof options === 'function') {
    listener = options;
    options = undefined;
  }
  validateFunction(listener, 'listener');
  let watcher = statWatchers.get(path);
  if (watcher === undefined) {
    watcher = new StatWatcher(path, options?.interval ?? 5007, options?.persistent ?? true, !!options?.bigint);
    statWatchers.set(path, watcher);
  }
  watcher.on('change', listener);
  return watcher;
}

export function unwatchFile(filename, listener) {
  const path = resolve(String(getValidatedPath(filename)));
  const watcher = statWatchers.get(path);
  if (watcher === undefined) return;
  if (typeof listener === 'function') watcher.removeListener('change', listener);
    else watcher.removeAllListeners('change');
  if (watcher.listenerCount('change') === 0) {
    watcher.stop();
    statWatchers.delete(path);
  }
}
