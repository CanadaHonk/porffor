import { Buffer } from './buffer.js';
import { nextTick } from './internal/loop.js';
import { basename, dirname, isAbsolute, join, resolve, sep } from './path.js';
import { abortError, aggregateTwoErrors, errInvalidArgType, errInvalidReturnValue, errMethodNotImplemented, systemError } from './internal/errors.js';
import { parseFileMode, validateFunction, validateInteger } from './internal/validators.js';
import * as binding from './internal/fs/binding.js';
import { constants, Dirent, Stats, getOptions, getValidatedPath, promise, runAsync, runSync, settleCallback } from './internal/fs/utils.js';
import { Dir, dirOptions, direntSteps } from './internal/fs/dir.js';
import { ReadStream, WriteStream } from './internal/fs/streams.js';
import { watch, watchFile, unwatchFile } from './internal/fs/watchers.js';
import { createInterface } from './readline.js';
import { Blob } from './internal/blob.js';
import { GLOBSTAR, parseGlob, matchGlob, matchSegment } from './internal/glob.js';

export { constants, Dir, Dirent, Stats, ReadStream, WriteStream, watch, watchFile, unwatchFile };

const { O_SYMLINK, O_WRONLY, S_IFMT } = constants;

const callback = cb => {
  validateFunction(cb, 'cb');
  return cb;
};

const rethrow = err => {
  if (err) throw err;
};

const customArgs = Symbol.for('nodejs.util.promisify.customArgs');

export function access(path, mode, cb) {
  if (typeof mode === 'function') {
    cb = mode;
    mode = undefined;
  }
  binding.access(path, mode, callback(cb));
}

export const accessSync = (path, mode) => binding.access(path, mode);

export function exists(path, cb) {
  validateFunction(cb, 'cb');
  try {
    binding.access(path, 0, err => cb(!err));
  } catch {
    cb(false);
  }
}
Object.defineProperty(exists, Symbol.for('nodejs.util.promisify.custom'), { value: path => new Promise(resolve => exists(path, resolve)) });

export const existsSync = path => {
  try {
    path = getValidatedPath(path);
  } catch {
    return false;
  }
  return binding.exists(path);
};

export function readFile(path, options, cb) {
  cb = callback(cb || options);
  options = getOptions(options);
  const { encoding, signal } = options;
  if (signal?.aborted) return nextTick(cb, abortError(signal.reason));
  binding.readFile(path, options.flag, false, (err, buffer) => {
    if (err) return cb(err);
    if (signal?.aborted) return cb(abortError(signal.reason));
    cb(null, encoding ? buffer.toString(encoding) : buffer);
  });
}

export const readFileSync = (path, options) => {
  if (options === 'utf8' || options === 'utf-8') return binding.readFile(path, undefined, true);
  options = getOptions(options);
  const { encoding } = options;
  if (encoding === 'utf8' || encoding === 'utf-8') return binding.readFile(path, options.flag, true);
  const buffer = binding.readFile(path, options.flag, false);
  return encoding ? buffer.toString(encoding) : buffer;
};

const fileData = (data, encoding) => {
  if (ArrayBuffer.isView(data)) return data;
  if (typeof data !== 'string') throw errInvalidArgType('data', [ 'string', 'Buffer', 'TypedArray', 'DataView' ], data);
  return Buffer.from(data, encoding ?? 'utf8');
};

export function writeFile(path, data, options, cb) {
  cb = callback(cb || options);
  options = getOptions(options);
  const { signal } = options;
  if (signal?.aborted) return nextTick(cb, abortError(signal.reason));
  binding.writeFile(path, fileData(data, options.encoding), options.flag || 'w', options.mode, err => cb(err ?? (signal?.aborted ? abortError(signal.reason) : null)));
}

export const writeFileSync = (path, data, options) => {
  options = getOptions(options);
  binding.writeFile(path, fileData(data, options.encoding), options.flag || 'w', options.mode);
};

const appendOptions = options => {
  options = getOptions(options);
  return { ...options, flag: options.flag || 'a' };
};

export function appendFile(path, data, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  writeFile(path, data, appendOptions(options), cb);
}

export const appendFileSync = (path, data, options) => writeFileSync(path, data, appendOptions(options));

export function close(fd, cb = rethrow) {
  binding.close(fd, callback(cb));
}

export const closeSync = fd => binding.close(fd);

export function open(path, flags, mode, cb) {
  if (typeof flags === 'function') {
    cb = flags;
    flags = undefined;
  } else if (typeof mode === 'function') {
    cb = mode;
    mode = undefined;
  }
  binding.open(path, flags, mode, callback(cb));
}

export const openSync = (path, flags, mode) => binding.open(path, flags, mode);

// (fd, cb), (fd, options, cb), (fd, buffer, cb), (fd, buffer, options, cb) or every argument
export function read(fd, buffer, offset, length, position, cb) {
  if (typeof buffer === 'function') {
    cb = buffer;
    buffer = {};
  } else if (typeof offset === 'function') {
    cb = offset;
    offset = undefined;
  } else if (typeof length === 'function') {
    cb = length;
    ({ offset, length, position } = offset ?? {});
  }
  if (!ArrayBuffer.isView(buffer)) ({ buffer = Buffer.alloc(16384), offset, length, position } = buffer ?? {});
  cb = callback(cb);
  binding.read(fd, buffer, offset, length, position, (err, bytesRead) => cb(err, bytesRead ?? 0, buffer));
}
Object.defineProperty(read, customArgs, { value: [ 'bytesRead', 'buffer' ] });

export const readSync = (fd, buffer, offset, length, position) => {
  if (offset !== null && typeof offset === 'object') ({ offset, length, position } = offset);
  return binding.read(fd, buffer, offset, length, position);
};

// buffers take (offset, length, position) or options, strings (position, encoding)
const writeArgs = (data, a, b, c) => typeof data === 'string' ? [ undefined, typeof b === 'string' ? b : 'utf8', typeof a === 'number' ? a : null ]
  : a !== null && typeof a === 'object' ? [ a.offset, a.length, a.position ] : [ a, b, c ];

export function write(fd, data, ...args) {
  const cb = callback(args.pop());
  binding.write(fd, data, ...writeArgs(data, ...args), (err, written) => cb(err, written ?? 0, data));
}
Object.defineProperty(write, customArgs, { value: [ 'bytesWritten', 'buffer' ] });

export const writeSync = (fd, data, a, b, c) => binding.write(fd, data, ...writeArgs(data, a, b, c));

const vectorPosition = position => typeof position === 'number' ? position : null;

export function writev(fd, buffers, position, cb) {
  if (typeof position === 'function') {
    cb = position;
    position = null;
  }
  cb = callback(cb);
  if (Array.isArray(buffers) && buffers.length === 0) return nextTick(cb, null, 0, buffers);
  binding.writev(fd, buffers, vectorPosition(position), (err, written) => cb(err, written ?? 0, buffers));
}
Object.defineProperty(writev, customArgs, { value: [ 'bytesWritten', 'buffer' ] });

export const writevSync = (fd, buffers, position) => buffers.length === 0 ? 0 : binding.writev(fd, buffers, vectorPosition(position));

export function readv(fd, buffers, position, cb) {
  if (typeof position === 'function') {
    cb = position;
    position = null;
  }
  cb = callback(cb);
  binding.readv(fd, buffers, vectorPosition(position), (err, bytesRead) => cb(err, bytesRead ?? 0, buffers));
}
Object.defineProperty(readv, customArgs, { value: [ 'bytesRead', 'buffers' ] });

export const readvSync = (fd, buffers, position) => binding.readv(fd, buffers, vectorPosition(position));

export function rename(oldPath, newPath, cb) {
  binding.rename(oldPath, newPath, callback(cb));
}

export const renameSync = (oldPath, newPath) => binding.rename(oldPath, newPath);

export function rmdir(path, options, cb) {
  binding.rmdir(path, callback(cb ?? options));
}

export const rmdirSync = path => binding.rmdir(path);

export function rm(path, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  binding.rm(path, options?.recursive, options?.force, callback(cb));
}

export const rmSync = (path, options) => binding.rm(path, options?.recursive, options?.force);

export function fsync(fd, cb) {
  binding.fsync(fd, callback(cb));
}

export const fsyncSync = fd => binding.fsync(fd);

export function fdatasync(fd, cb) {
  binding.fdatasync(fd, callback(cb));
}

export const fdatasyncSync = fd => binding.fdatasync(fd);

// a mode, or options with mode and recursive
const mkdirArgs = options => options !== null && typeof options === 'object' ? [ options.mode, !!options.recursive ] : [ options, false ];

export function mkdir(path, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  binding.mkdir(path, ...mkdirArgs(options), callback(cb));
}

export const mkdirSync = (path, options) => binding.mkdir(path, ...mkdirArgs(options));

// recursive listings go breadth first, into symlinks to directories too
const readdirSteps = function* (path, { encoding, recursive, withFileTypes }) {
  if (!recursive) return yield* direntSteps(path, yield cb => binding.readdir(path, encoding, cb));
  const out = [], queue = [ [ path, '' ] ];
  for (let i = 0; i < queue.length; i++) {
    const [ dir, prefix ] = queue[i];
    for (const dirent of yield* direntSteps(dir, yield cb => binding.readdir(dir, encoding, cb))) {
      const { name } = dirent;
      out.push(withFileTypes ? dirent : prefix + name);
      if (dirent.isDirectory() || (dirent.isSymbolicLink() && (yield cb => binding.tryStat(join(dir, name), false, cb))?.isDirectory())) queue.push([ join(dir, name), prefix + name + sep ]);
    }
  }
  return out;
};

export function readdir(path, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  cb = callback(cb);
  options = getOptions(options);
  path = getValidatedPath(path);
  if (options.recursive || options.withFileTypes) return settleCallback(runAsync(readdirSteps(path, options)), cb);
  binding.readdir(path, options.encoding, (err, entries) => err ? cb(err) : cb(null, entries[0]));
}

export const readdirSync = (path, options) => {
  options = getOptions(options);
  path = getValidatedPath(path);
  return options.recursive || options.withFileTypes ? runSync(readdirSteps(path, options)) : binding.readdir(path, options.encoding)[0];
};

export function stat(path, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  binding.stat(path, options, callback(cb));
}

export function lstat(path, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  binding.lstat(path, options, callback(cb));
}

export function fstat(fd, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  binding.fstat(fd, options, callback(cb));
}

export function statfs(path, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  binding.statfs(path, options, callback(cb));
}

export const statSync = (path, options) => binding.stat(path, options);

export const statfsSync = (path, options) => binding.statfs(path, options);

export const lstatSync = (path, options) => binding.lstat(path, options);

export const fstatSync = (fd, options) => binding.fstat(fd, options);

export function readlink(path, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  binding.readlink(path, getOptions(options).encoding, callback(cb));
}

export const readlinkSync = (path, options) => binding.readlink(path, getOptions(options).encoding);

export function symlink(target, path, type, cb) {
  binding.symlink(target, path, callback(typeof type === 'function' ? type : cb));
}

export const symlinkSync = (target, path) => binding.symlink(target, path);

export function link(existingPath, newPath, cb) {
  binding.link(existingPath, newPath, callback(cb));
}

export const linkSync = (existingPath, newPath) => binding.link(existingPath, newPath);

export function unlink(path, cb) {
  binding.unlink(path, callback(cb));
}

export const unlinkSync = path => binding.unlink(path);

export function chmod(path, mode, cb) {
  binding.chmod(path, mode, callback(cb));
}

export const chmodSync = (path, mode) => binding.chmod(path, mode);

// only macos can open a symlink itself
const lchmodSteps = function* (path, mode) {
  const fd = yield cb => binding.open(path, O_WRONLY | O_SYMLINK, undefined, cb);
  try {
    yield cb => binding.fchmod(fd, mode, cb);
  } finally {
    yield cb => binding.close(fd, cb);
  }
};

const lchmodArgs = (path, mode) => {
  if (O_SYMLINK === undefined) throw errMethodNotImplemented('lchmod()');
  return [ getValidatedPath(path), parseFileMode(mode, 'mode') ];
};

export function lchmod(path, mode, cb) {
  callback(cb);
  settleCallback(runAsync(lchmodSteps(...lchmodArgs(path, mode))), cb);
}

export const lchmodSync = (path, mode) => runSync(lchmodSteps(...lchmodArgs(path, mode)));

export function chown(path, uid, gid, cb) {
  binding.chown(path, uid, gid, callback(cb));
}

export const chownSync = (path, uid, gid) => binding.chown(path, uid, gid);

export function lchown(path, uid, gid, cb) {
  binding.lchown(path, uid, gid, callback(cb));
}

export const lchownSync = (path, uid, gid) => binding.lchown(path, uid, gid);

export function fchown(fd, uid, gid, cb) {
  binding.fchown(fd, uid, gid, callback(cb));
}

export const fchownSync = (fd, uid, gid) => binding.fchown(fd, uid, gid);

export function fchmod(fd, mode, cb) {
  binding.fchmod(fd, mode, callback(cb));
}

export const fchmodSync = (fd, mode) => binding.fchmod(fd, mode);

const truncateLen = (len = 0) => {
  validateInteger(len, 'len');
  return len;
};

export function ftruncate(fd, len, cb) {
  if (typeof len === 'function') {
    cb = len;
    len = 0;
  }
  binding.ftruncate(fd, truncateLen(len), callback(cb));
}

export const ftruncateSync = (fd, len) => binding.ftruncate(fd, truncateLen(len));

export function truncate(path, len, cb) {
  if (typeof path === 'number') return ftruncate(path, len, cb);
  if (typeof len === 'function') {
    cb = len;
    len = 0;
  }
  len = truncateLen(len);
  cb = callback(cb);
  binding.open(path, 'r+', undefined, (err, fd) => {
    if (err) return cb(err);
    binding.ftruncate(fd, len, err => binding.close(fd, err2 => cb(aggregateTwoErrors(err2, err))));
  });
}

export const truncateSync = (path, len = 0) => {
  if (typeof path === 'number') return ftruncateSync(path, len);
  const fd = openSync(path, 'r+');
  try {
    ftruncateSync(fd, len);
  } finally {
    closeSync(fd);
  }
};

export function utimes(path, atime, mtime, cb) {
  binding.utimes(path, atime, mtime, callback(cb));
}

export const utimesSync = (path, atime, mtime) => binding.utimes(path, atime, mtime);

export function lutimes(path, atime, mtime, cb) {
  binding.lutimes(path, atime, mtime, callback(cb));
}

export const lutimesSync = (path, atime, mtime) => binding.lutimes(path, atime, mtime);

export function futimes(fd, atime, mtime, cb) {
  binding.futimes(fd, atime, mtime, callback(cb));
}

export const futimesSync = (fd, atime, mtime) => binding.futimes(fd, atime, mtime);

export function copyFile(src, dest, mode, cb) {
  if (typeof mode === 'function') {
    cb = mode;
    mode = undefined;
  }
  binding.copyFile(src, dest, mode, callback(cb));
}

export const copyFileSync = (src, dest, mode) => binding.copyFile(src, dest, mode);

export function mkdtemp(prefix, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  binding.mkdtemp(prefix, getOptions(options).encoding, callback(cb));
}

export const mkdtempSync = (prefix, options) => binding.mkdtemp(prefix, getOptions(options).encoding);

export const mkdtempDisposableSync = (prefix, options) => {
  const path = mkdtempSync(prefix, options), fullPath = resolve(`${path}`);
  const remove = () => binding.rm(fullPath, true, false);
  return { __proto__: null, path, remove, [Symbol.dispose]: remove };
};

const encodePath = (path, encoding) => encoding === 'buffer' ? Buffer.from(path)
  : encoding == null || encoding === 'utf8' || encoding === 'utf-8' ? path : Buffer.from(path).toString(encoding);

// resolves symlinks a component at a time, keeping the case of the rest unlike realpath(3)
const realpathSteps = function* (path, encoding) {
  let parts = resolve(typeof path === 'string' ? path : Buffer.from(path).toString()).split('/'), real = '', links = 0;
  const known = new Set();
  for (let i = 1; i < parts.length; i++) {
    const next = `${real}/${parts[i]}`;
    const target = known.has(next) ? undefined : yield cb => binding.linkTarget(next, cb);
    if (target === undefined) {
      known.add(next);
      real = next;
      continue;
    }
    // past 40 links it is likely a cycle, which stat reports as ELOOP
    if (++links > 40) yield cb => binding.stat(next, undefined, cb);
    parts = resolve(real || '/', target, ...parts.slice(i + 1)).split('/');
    real = '';
    i = 0;
  }
  return encodePath(real || '/', encoding);
};

export function realpathSync(path, options) {
  return runSync(realpathSteps(getValidatedPath(path), getOptions(options).encoding));
}

realpathSync.native = (path, options) => binding.realpath(path, getOptions(options).encoding);

export function realpath(path, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  callback(cb);
  settleCallback(runAsync(realpathSteps(getValidatedPath(path), getOptions(options).encoding)), cb);
}

realpath.native = (path, options, cb) => {
  binding.realpath(path, getOptions(options).encoding, callback(cb ?? options));
};

const EEXIST = 17, ENOTDIR = 20, EISDIR = 21, EINVAL = 22;
const cpError = (code, prefix, errno, message, path) => systemError(code, prefix, { code: errno === EEXIST ? 'EEXIST' : errno === ENOTDIR ? 'ENOTDIR' : errno === EISDIR ? 'EISDIR' : 'EINVAL', message, path, syscall: 'cp', errno });

const copySteps = function* (src, dest, options, top) {
  if (options.filter) {
    const kept = options.filter(src, dest);
    const keep = kept instanceof Promise ? yield cb => {
      if (!cb) throw errInvalidReturnValue('boolean', 'filter', kept);
      kept.then(value => cb(null, value), cb);
    } : kept;
    if (!keep) return;
  }
  const stat = options.dereference ? binding.stat : binding.lstat;
  const srcStat = yield cb => stat(src, undefined, cb), destStat = yield cb => stat(dest, { throwIfNoEntry: false }, cb);
  const isDir = srcStat.isDirectory();
  if (destStat) {
    if (destStat.ino === srcStat.ino && destStat.dev === srcStat.dev) throw cpError('ERR_FS_CP_EINVAL', 'Invalid src or dest', EINVAL, 'src and dest cannot be the same', dest);
    if (isDir && !destStat.isDirectory()) throw cpError('ERR_FS_CP_DIR_TO_NON_DIR', 'Cannot overwrite non-directory with directory', EISDIR, `cannot overwrite non-directory ${dest} with directory ${src}`, dest);
    if (!isDir && destStat.isDirectory()) throw cpError('ERR_FS_CP_NON_DIR_TO_DIR', 'Cannot overwrite directory with non-directory', ENOTDIR, `cannot overwrite directory ${dest} with non-directory ${src}`, dest);
  }
  if (isDir && !options.recursive) throw cpError('ERR_FS_EISDIR', 'Path is a directory', EISDIR, `${src} is a directory (not copied)`, src);
  if (top) {
    // src can be a parent of dest through links
    for (let dir = resolve(dest); isDir && dir !== '/';) {
      dir = dirname(dir);
      const parent = yield cb => binding.tryStat(dir, false, cb);
      if (parent?.ino === srcStat.ino && parent.dev === srcStat.dev) throw cpError('ERR_FS_CP_EINVAL', 'Invalid src or dest', EINVAL, `cannot copy ${src} to a subdirectory of self ${dest}`, dest);
    }
    if (!destStat) yield cb => binding.mkdir(dirname(dest), undefined, true, cb);
  }

  if (isDir) {
    if (!destStat) yield cb => binding.mkdir(dest, undefined, false, cb);
      else if (options.errorOnExist && !options.force) throw cpError('ERR_FS_CP_EEXIST', 'Target already exists', EEXIST, `${dest} already exists`, dest);
    const [ names ] = yield cb => binding.readdir(src, undefined, cb);
    for (const name of names) yield* copySteps(join(src, name), join(dest, name), options, false);
    if (!destStat) yield cb => binding.chmod(dest, srcStat.mode & 0o7777, cb);
  } else if (srcStat.isSymbolicLink()) {
    let target = yield cb => binding.readlink(src, undefined, cb);
    if (!options.verbatimSymlinks && !isAbsolute(target)) target = resolve(yield* realpathSteps(dirname(src)), target);
    if (destStat) yield cb => binding.unlink(dest, cb);
    return yield cb => binding.symlink(target, dest, cb);
  } else if (srcStat.isFile() || srcStat.isCharacterDevice() || srcStat.isBlockDevice()) {
    if (destStat) {
      if (!options.force) {
        if (options.errorOnExist) throw cpError('ERR_FS_CP_EEXIST', 'Target already exists', EEXIST, `${dest} already exists`, dest);
        return;
      }
      yield cb => binding.unlink(dest, cb);
    }
    yield cb => binding.copyFile(src, dest, options.mode, cb);
    yield cb => binding.chmod(dest, srcStat.mode & 0o7777, cb);
  } else {
    throw cpError('ERR_FS_CP_UNKNOWN', 'Cannot copy an unknown file type', EINVAL, `cannot copy an unknown file type: ${dest}`, dest);
  }
  if (options.preserveTimestamps) yield cb => binding.utimes(dest, srcStat.atime, srcStat.mtime, cb);
};

const cpSteps = (src, dest, options) => copySteps(getValidatedPath(src, 'src'), getValidatedPath(dest, 'dest'), { force: true, ...options }, true);

export const cpSync = (src, dest, options) => runSync(cpSteps(src, dest, options));

export function cp(src, dest, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  callback(cb);
  settleCallback(runAsync(cpSteps(src, dest, options)), cb);
}

export function opendir(path, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  validateFunction(cb, 'callback');
  path = getValidatedPath(path);
  const args = dirOptions(options);
  binding.opendir(path, (err, handle) => err ? cb(err) : cb(null, new Dir(handle, path, ...args)));
}

export const opendirSync = (path, options) => {
  path = getValidatedPath(path);
  const args = dirOptions(options);
  return new Dir(binding.opendir(path), path, ...args);
};

export const openAsBlobSync = (path, options) => new Blob([ readFileSync(path) ], { type: options?.type });

export const openAsBlob = (path, options) => promises.readFile(getValidatedPath(path)).then(data => new Blob([ data ], { type: options?.type }));

// ** skips dot names and symlinks
const globPattern = function* (segments, cwd, excluded, found) {
  const entries = function* (dir) {
    try {
      return yield* direntSteps(dir, yield cb => binding.readdir(dir, undefined, cb));
    } catch {
      return [];
    }
  };
  const child = (rel, name) => rel === '' ? name : rel === '/' ? `/${name}` : `${rel}/${name}`;

  const visit = function* (dir, rel, j) {
    if (j === segments.length) return found.add(rel || '.');
    const segment = segments[j];
    // trailing slash: directories only
    if (segment === '' && j === segments.length - 1) {
      if ((yield cb => binding.tryStat(dir, true, cb))?.isDirectory()) found.add(rel || '.');
    } else if (segment === '.') {
      yield* visit(dir, rel, j + 1);
    } else if (segment === '..') {
      yield* visit(dirname(dir), rel === '' || rel.endsWith('..') ? child(rel, '..') : dirname(rel) === '.' ? '' : dirname(rel), j + 1);
    } else if (segment === GLOBSTAR) {
      yield* visit(dir, rel, j + 1);
      for (const dirent of yield* entries(dir)) {
        const { name } = dirent;
        if (name[0] === '.' || (yield* excluded(child(rel, name), join(dir, name)))) continue;
        if (dirent.isDirectory()) yield* visit(join(dir, name), child(rel, name), j);
          else if (j === segments.length - 1) found.add(child(rel, name));
      }
    } else if (typeof segment === 'string') {
      const path = join(dir, segment);
      if ((yield cb => binding.tryStat(path, true, cb)) && !(yield* excluded(child(rel, segment), path))) yield* visit(path, child(rel, segment), j + 1);
    } else {
      for (const { name } of yield* entries(dir)) {
        if (matchSegment(segment, name) && !(yield* excluded(child(rel, name), join(dir, name)))) yield* visit(join(dir, name), child(rel, name), j + 1);
      }
    }
  };
  if (segments[0] === '') yield* visit('/', '/', 1);
    else yield* visit(cwd, '', 0);
};

const globDirent = function* (path, cwd) {
  const { mode } = yield cb => binding.lstat(isAbsolute(path) ? path : join(cwd, path), undefined, cb);
  return new Dirent(basename(path), mode & S_IFMT, dirname(path));
};

const globSteps = (pattern, options) => {
  const patterns = [ pattern ].flat();
  for (const x of patterns) if (typeof x !== 'string') throw errInvalidArgType('pattern', [ 'string', 'string[]' ], pattern);
  const cwd = resolve(`${getValidatedPath(options?.cwd ?? '.', 'options.cwd')}`), exclude = options?.exclude, withFileTypes = !!options?.withFileTypes;
  const excluded = function* (rel, path) {
    if (typeof exclude === 'function') return exclude(withFileTypes ? yield* globDirent(path, cwd) : rel);
    return !!exclude?.some(x => matchGlob(rel, x));
  };
  return (function* () {
    const found = new Set();
    for (const x of patterns) for (const segments of parseGlob(x)) yield* globPattern(segments, cwd, excluded, found);
    if (!withFileTypes) return [ ...found ];
    const out = [];
    for (const path of found) out.push(yield* globDirent(path, cwd));
    return out;
  })();
};

export const globSync = (pattern, options) => runSync(globSteps(pattern, options));

export function glob(pattern, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  callback(cb);
  settleCallback(runAsync(globSteps(pattern, options)), cb);
}

export function createReadStream(path, options) {
  return new ReadStream(path, options);
}

export function createWriteStream(path, options) {
  return new WriteStream(path, options);
}

const promisify = fn => (...args) => promise(cb => fn(...args, cb));

// a stream over a handle closes it with autoClose, else leaves its descriptor open
const handleStream = (handle, stream) => {
  stream._destroy = (err, cb) => {
    if (stream.autoClose) handle.fd = -1;
      else stream.fd = null;
    ReadStream.prototype._destroy.call(stream, err, cb);
  };
  return stream;
};

class FileHandle {
  constructor(fd) {
    this.fd = fd;
  }

  close() {
    const fd = this.fd;
    this.fd = -1;
    return fd === -1 ? Promise.resolve() : promise(cb => binding.close(fd, cb));
  }

  // (buffer, offset, length, position), (buffer, options) or (options)
  async read(buffer, offset, length, position) {
    if (!ArrayBuffer.isView(buffer)) ({ buffer = Buffer.alloc(16384), offset, length, position } = buffer ?? {});
      else if (offset !== null && typeof offset === 'object') ({ offset, length, position } = offset);
    const bytesRead = await promise(cb => binding.read(this.fd, buffer, offset, length, position, cb));
    return { bytesRead, buffer };
  }

  async write(data, a, b, c) {
    const bytesWritten = await promise(cb => binding.write(this.fd, data, ...writeArgs(data, a, b, c), cb));
    return { bytesWritten, buffer: data };
  }

  stat(options) {
    return promise(cb => binding.fstat(this.fd, options, cb));
  }

  sync() {
    return promise(cb => binding.fsync(this.fd, cb));
  }

  datasync() {
    return promise(cb => binding.fdatasync(this.fd, cb));
  }

  chmod(mode) {
    return promise(cb => binding.fchmod(this.fd, mode, cb));
  }

  chown(uid, gid) {
    return promise(cb => binding.fchown(this.fd, uid, gid, cb));
  }

  truncate(len = 0) {
    return promise(cb => binding.ftruncate(this.fd, len, cb));
  }

  utimes(atime, mtime) {
    return promise(cb => binding.futimes(this.fd, atime, mtime, cb));
  }

  async readv(buffers, position) {
    return { bytesRead: await promise(cb => binding.readv(this.fd, buffers, vectorPosition(position), cb)), buffers };
  }

  async writev(buffers, position) {
    return { bytesWritten: buffers.length === 0 ? 0 : await promise(cb => binding.writev(this.fd, buffers, vectorPosition(position), cb)), buffers };
  }

  createReadStream(options) {
    return handleStream(this, new ReadStream(null, { ...options, fd: this.fd }));
  }

  createWriteStream(options) {
    return handleStream(this, new WriteStream(null, { ...options, fd: this.fd }));
  }

  readLines(options) {
    return createInterface({ input: this.createReadStream(options), crlfDelay: Infinity });
  }

  readFile(options) {
    return promises.readFile(this, options);
  }

  writeFile(data, options) {
    return promises.writeFile(this, data, options);
  }

  appendFile(data, options) {
    return promises.writeFile(this, data, options);
  }

  [Symbol.asyncDispose]() {
    return this.close();
  }
}

const fdOf = path => path instanceof FileHandle ? path.fd : path;

// iterables are written once collected
const writeFilePromise = async (path, data, options) => {
  if (typeof data !== 'string' && !ArrayBuffer.isView(data) && (data?.[Symbol.asyncIterator] || data?.[Symbol.iterator])) {
    const encoding = getOptions(options).encoding ?? 'utf8', chunks = [];
    for await (const chunk of data) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk);
    data = Buffer.concat(chunks);
  }
  return promise(cb => writeFile(fdOf(path), data, options, cb));
};

export const promises = /* @__PURE__ */ (() => ({
  access: promisify(access),
  appendFile: (path, data, options) => writeFilePromise(path, data, appendOptions(options)),
  chmod: promisify(chmod),
  chown: promisify(chown),
  constants,
  copyFile: promisify(copyFile),
  cp: promisify(cp),
  glob: async function* (pattern, options) {
    yield* await runAsync(globSteps(pattern, options));
  },
  lchmod: promisify(lchmod),
  lstat: promisify(lstat),
  mkdir: promisify(mkdir),
  mkdtemp: (prefix, options) => promise(cb => binding.mkdtemp(prefix, getOptions(options).encoding, cb)),
  mkdtempDisposable: async (prefix, options) => {
    const path = await promises.mkdtemp(prefix, options), fullPath = resolve(`${path}`);
    const remove = () => promise(cb => binding.rm(fullPath, true, false, cb));
    return { __proto__: null, path, remove, [Symbol.asyncDispose]: remove };
  },
  open: async (path, flags, mode) => new FileHandle(await promise(cb => binding.open(path, flags, mode, cb))),
  opendir: promisify(opendir),
  readFile: (path, options) => promise(cb => readFile(fdOf(path), options, cb)),
  readdir: promisify(readdir),
  readlink: promisify(readlink),
  realpath: (path, options) => promise(cb => binding.realpath(path, getOptions(options).encoding, cb)),
  rename: promisify(rename),
  rm: promisify(rm),
  rmdir: promisify(rmdir),
  stat: promisify(stat),
  statfs: (path, options) => promise(cb => binding.statfs(path, options, cb)),
  link: promisify(link),
  symlink: (target, path) => promise(cb => binding.symlink(target, path, cb)),
  truncate: promisify(truncate),
  unlink: promisify(unlink),
  lutimes: promisify(lutimes),
  utimes: promisify(utimes),
  writeFile: writeFilePromise
}))();

export default {
  access, accessSync, appendFile, appendFileSync, chmod, chmodSync, chown, chownSync, close, closeSync, constants, copyFile, copyFileSync, cp, cpSync,
  createReadStream, createWriteStream, exists, existsSync, fchmod, fchmodSync, fchown, fchownSync, fdatasync, fdatasyncSync, fstat, fstatSync, fsync, fsyncSync,
  ftruncate, ftruncateSync, futimes, futimesSync, glob, globSync, lchmod, lchmodSync, lchown, lchownSync, link, linkSync, lstat, lstatSync, lutimes, lutimesSync, mkdir,
  mkdirSync, mkdtemp, mkdtempSync, mkdtempDisposableSync, open, openAsBlob, openAsBlobSync, openSync, opendir, opendirSync, promises, read, readFile,
  readFileSync, readSync, readdir, readdirSync, readlink, readlinkSync, readv, readvSync, realpath, realpathSync, rename, renameSync, rm, rmSync, rmdir,
  rmdirSync, stat, statSync, statfs, statfsSync, symlink, symlinkSync, truncate, truncateSync, unlink, unlinkSync, unwatchFile, utimes, utimesSync, watch,
  watchFile, write, writeFile, writeFileSync, writeSync, writev, writevSync, Dir, Dirent, Stats, ReadStream, WriteStream, FileReadStream: ReadStream,
  FileWriteStream: WriteStream
};
