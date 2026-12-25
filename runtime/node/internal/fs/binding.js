// fs on libuv: blocking without a callback, else on the threadpool
import '../../c-helpers.js';
import { Buffer } from '../../buffer.js';
import { nextTick } from '../loop.js';
import { register, release } from '../uv.js';
import { adoptBytes, adoptString, errnoError } from '../bytes.js';
import { errInvalidArgType, errOutOfRange, systemError } from '../errors.js';
import { parseFileMode, validateBuffer, validateInteger } from '../validators.js';
import { StatFs, constants, getValidatedFd, getValidatedPath, statsFrom, stringToFlags, toUnixTimestamp } from './utils.js';

Porffor.c`
// from READFILE on, several calls in one job
enum {
  PORF_FS_OPEN = 1, PORF_FS_CLOSE, PORF_FS_READ, PORF_FS_WRITE, PORF_FS_STAT, PORF_FS_LSTAT, PORF_FS_FSTAT, PORF_FS_UNLINK, PORF_FS_RMDIR,
  PORF_FS_RENAME, PORF_FS_SYMLINK, PORF_FS_LINK, PORF_FS_READLINK, PORF_FS_REALPATH, PORF_FS_CHMOD, PORF_FS_FCHMOD, PORF_FS_CHOWN, PORF_FS_FCHOWN,
  PORF_FS_LCHOWN, PORF_FS_ACCESS, PORF_FS_MKDIR, PORF_FS_MKDTEMP, PORF_FS_SCANDIR, PORF_FS_OPENDIR, PORF_FS_READDIR, PORF_FS_CLOSEDIR, PORF_FS_FSYNC,
  PORF_FS_FDATASYNC, PORF_FS_FTRUNCATE, PORF_FS_COPYFILE, PORF_FS_UTIMES, PORF_FS_FUTIMES, PORF_FS_LUTIMES, PORF_FS_STATFS,
  PORF_FS_READFILE, PORF_FS_WRITEFILE, PORF_FS_MKDIRP, PORF_FS_RM
};

typedef struct {
  uv_fs_t req;
  i32 kind, id, fd, flags, mode, opened;
  char *path, *path2;
  uv_buf_t buf, *bufs;
  u32 nbufs;
  uv_dir_t *dir;
  i64 len, pos, result;
  f64 atime, mtime;
  char *data;
  size_t data_len;
  i64 stat[18];
} porf_fs_op;

static void porf_fs_stat_out(const uv_stat_t *st, i64 *o) {
  o[0] = st->st_dev; o[1] = st->st_mode; o[2] = st->st_nlink; o[3] = st->st_uid; o[4] = st->st_gid; o[5] = st->st_rdev;
  o[6] = st->st_blksize; o[7] = st->st_ino; o[8] = st->st_size; o[9] = st->st_blocks;
  o[10] = st->st_atim.tv_sec; o[11] = st->st_atim.tv_nsec;
  o[12] = st->st_mtim.tv_sec; o[13] = st->st_mtim.tv_nsec;
  o[14] = st->st_ctim.tv_sec; o[15] = st->st_ctim.tv_nsec;
  o[16] = st->st_birthtim.tv_sec; o[17] = st->st_birthtim.tv_nsec;
}

static i32 porf_fs_readfile(porf_fs_op *o) {
  uv_fs_t *r = &o->req;
  i32 fd = o->fd;
  if (o->path && (fd = uv_fs_open(NULL, r, o->path, o->flags, o->mode, NULL)) < 0) return fd;
  o->opened = 1;
  i32 err = uv_fs_fstat(NULL, r, fd, NULL);
  const u64 size = (r->statbuf.st_mode & S_IFMT) == S_IFREG ? r->statbuf.st_size : 0;
  if (!err && size > 2147483647) err = UV_EFBIG;
  if (!err) {
    // an extra byte so the next read sees the end
    size_t cap = size ? size + 1 : 65536;
    o->data = malloc(cap);
    for (;;) {
      if (o->data_len == cap) o->data = realloc(o->data, cap *= 2);
      const size_t left = cap - o->data_len;
      const uv_buf_t buf = uv_buf_init(o->data + o->data_len, left > 1 << 30 ? 1 << 30 : left);
      const i32 n = uv_fs_read(NULL, r, fd, &buf, 1, -1, NULL);
      if (n < 0) err = n;
      if (n <= 0) break;
      o->data_len += n;
    }
  }
  if (o->path) uv_fs_close(NULL, r, fd, NULL);
  return err;
}

static i32 porf_fs_writefile(porf_fs_op *o) {
  uv_fs_t *r = &o->req;
  i32 fd = o->fd, err = 0;
  if (o->path && (fd = uv_fs_open(NULL, r, o->path, o->flags, o->mode, NULL)) < 0) return fd;
  o->opened = 1;
  for (size_t done = 0; done < o->buf.len;) {
    const size_t left = o->buf.len - done;
    const uv_buf_t buf = uv_buf_init(o->buf.base + done, left > 1 << 30 ? 1 << 30 : left);
    const i32 n = uv_fs_write(NULL, r, fd, &buf, 1, -1, NULL);
    if (n < 0) {
      err = n;
      break;
    }
    done += n;
  }
  if (o->path) {
    const i32 closed = uv_fs_close(NULL, r, fd, NULL);
    if (!err) err = closed;
  }
  return err;
}

// 1 for a directory, 0 otherwise, or an error
static i32 porf_fs_is_dir(uv_fs_t *r, const char *path) {
  const i32 err = uv_fs_stat(NULL, r, path, NULL);
  return err ? err : (r->statbuf.st_mode & S_IFMT) == S_IFDIR;
}

// the first directory made goes in data, none when it all existed
static i32 porf_fs_mkdirp(porf_fs_op *o) {
  uv_fs_t *r = &o->req;
  char *path = o->path;
  const i32 dir = porf_fs_is_dir(r, path);
  if (dir >= 0) return dir ? 0 : UV_EEXIST;
  if (!*path) return UV_ENOENT;
  for (char *p = path + 1;; p++) {
    if (*p != '/' && *p) continue;
    const char c = *p;
    *p = 0;
    const i32 err = uv_fs_mkdir(NULL, r, path, o->mode, NULL);
    if (err == 0) {
      if (!o->data) o->data = strdup(path);
    } else {
      const i32 file = porf_fs_is_dir(r, path) == 0;
      if (err != UV_EEXIST || file) {
        *p = c;
        return !file ? err : c || err == UV_ENOENT ? UV_ENOTDIR : UV_EEXIST;
      }
    }
    *p = c;
    if (!c) return 0;
  }
}

static i32 porf_fs_rm(const char *path, i32 recursive) {
  uv_fs_t r;
  i32 err = uv_fs_lstat(NULL, &r, path, NULL);
  if (err) return err;
  if ((r.statbuf.st_mode & S_IFMT) != S_IFDIR) return uv_fs_unlink(NULL, &r, path, NULL);
  if (!recursive) return UV_EISDIR;
  if ((err = uv_fs_scandir(NULL, &r, path, 0, NULL)) < 0) return err;

  uv_dirent_t e;
  err = 0;
  while (!err && uv_fs_scandir_next(&r, &e) == 0) {
    char *child = malloc(strlen(path) + strlen(e.name) + 2);
    sprintf(child, "%s/%s", path, e.name);
    err = porf_fs_rm(child, 1);
    free(child);
  }
  uv_fs_req_cleanup(&r);
  return err ? err : uv_fs_rmdir(NULL, &r, path, NULL);
}

static void porf_fs_job(void *arg) {
  porf_fs_op *o = arg;
  switch (o->kind) {
    case PORF_FS_READFILE: o->result = porf_fs_readfile(o); break;
    case PORF_FS_WRITEFILE: o->result = porf_fs_writefile(o); break;
    case PORF_FS_MKDIRP: o->result = porf_fs_mkdirp(o); break;
    case PORF_FS_RM: o->result = porf_fs_rm(o->path, o->flags); break;
  }
}

// blocks without a callback
static i32 porf_fs_call(porf_fs_op *o, uv_fs_cb cb) {
  uv_loop_t *l = porf_uv_loop;
  uv_fs_t *r = &o->req;
  switch (o->kind) {
    case PORF_FS_OPEN: return uv_fs_open(l, r, o->path, o->flags, o->mode, cb);
    case PORF_FS_CLOSE: return uv_fs_close(l, r, o->fd, cb);
    case PORF_FS_READ: return uv_fs_read(l, r, o->fd, o->bufs ? o->bufs : &o->buf, o->nbufs, o->pos, cb);
    case PORF_FS_WRITE: return uv_fs_write(l, r, o->fd, o->bufs ? o->bufs : &o->buf, o->nbufs, o->pos, cb);
    case PORF_FS_STAT: return uv_fs_stat(l, r, o->path, cb);
    case PORF_FS_LSTAT: return uv_fs_lstat(l, r, o->path, cb);
    case PORF_FS_FSTAT: return uv_fs_fstat(l, r, o->fd, cb);
    case PORF_FS_UNLINK: return uv_fs_unlink(l, r, o->path, cb);
    case PORF_FS_RMDIR: return uv_fs_rmdir(l, r, o->path, cb);
    case PORF_FS_RENAME: return uv_fs_rename(l, r, o->path, o->path2, cb);
    case PORF_FS_SYMLINK: return uv_fs_symlink(l, r, o->path, o->path2, 0, cb);
    case PORF_FS_LINK: return uv_fs_link(l, r, o->path, o->path2, cb);
    case PORF_FS_READLINK: return uv_fs_readlink(l, r, o->path, cb);
    case PORF_FS_REALPATH: return uv_fs_realpath(l, r, o->path, cb);
    case PORF_FS_CHMOD: return uv_fs_chmod(l, r, o->path, o->mode, cb);
    case PORF_FS_FCHMOD: return uv_fs_fchmod(l, r, o->fd, o->mode, cb);
    case PORF_FS_CHOWN: return uv_fs_chown(l, r, o->path, (uv_uid_t)o->flags, (uv_gid_t)o->mode, cb);
    case PORF_FS_FCHOWN: return uv_fs_fchown(l, r, o->fd, (uv_uid_t)o->flags, (uv_gid_t)o->mode, cb);
    case PORF_FS_LCHOWN: return uv_fs_lchown(l, r, o->path, (uv_uid_t)o->flags, (uv_gid_t)o->mode, cb);
    case PORF_FS_ACCESS: return uv_fs_access(l, r, o->path, o->mode, cb);
    case PORF_FS_MKDIR: return uv_fs_mkdir(l, r, o->path, o->mode, cb);
    case PORF_FS_MKDTEMP: return uv_fs_mkdtemp(l, r, o->path, cb);
    case PORF_FS_SCANDIR: return uv_fs_scandir(l, r, o->path, 0, cb);
    case PORF_FS_OPENDIR: return uv_fs_opendir(l, r, o->path, cb);
    case PORF_FS_READDIR: return uv_fs_readdir(l, r, o->dir, cb);
    case PORF_FS_CLOSEDIR: return uv_fs_closedir(l, r, o->dir, cb);
    case PORF_FS_FSYNC: return uv_fs_fsync(l, r, o->fd, cb);
    case PORF_FS_FDATASYNC: return uv_fs_fdatasync(l, r, o->fd, cb);
    case PORF_FS_FTRUNCATE: return uv_fs_ftruncate(l, r, o->fd, o->len, cb);
    case PORF_FS_COPYFILE: return uv_fs_copyfile(l, r, o->path, o->path2, o->mode, cb);
    case PORF_FS_UTIMES: return uv_fs_utime(l, r, o->path, o->atime, o->mtime, cb);
    case PORF_FS_FUTIMES: return uv_fs_futime(l, r, o->fd, o->atime, o->mtime, cb);
    case PORF_FS_LUTIMES: return uv_fs_lutime(l, r, o->path, o->atime, o->mtime, cb);
    case PORF_FS_STATFS: return uv_fs_statfs(l, r, o->path, cb);
  }
  return UV_ENOSYS;
}

static void porf_fs_finish(porf_fs_op *o) {
  o->result = o->req.result;
  if (o->result < 0) return;
  if (o->kind == PORF_FS_STAT || o->kind == PORF_FS_LSTAT || o->kind == PORF_FS_FSTAT) porf_fs_stat_out(&o->req.statbuf, o->stat);
  if (o->kind == PORF_FS_STATFS) {
    const uv_statfs_t *s = o->req.ptr;
    i64 *f = o->stat;
    f[0] = s->f_type; f[1] = s->f_bsize; f[3] = s->f_blocks; f[4] = s->f_bfree; f[5] = s->f_bavail; f[6] = s->f_files; f[7] = s->f_ffree;
#if UV_VERSION_HEX >= 0x013400
    f[2] = s->f_frsize;
#else
    f[2] = s->f_bsize;
#endif
  }
}

static void porf_fs_done(uv_fs_t *req) {
  porf_fs_op *o = (porf_fs_op*)req;
  porf_fs_finish(o);
  porf_uv_push(PORF_UV_WORK, o->id, 0, NULL, 0);
}

static void porf_fs_run(porf_fs_op *o) {
  if (o->kind >= PORF_FS_READFILE) {
    porf_fs_job(o);
    return;
  }
  const i32 err = porf_fs_call(o, NULL);
  if (err < 0) o->result = err;
    else porf_fs_finish(o);
}

// a WORK event to id follows unless it errors
static i32 porf_fs_start(porf_fs_op *o, i32 id) {
  o->id = id;
  const i32 err = o->kind >= PORF_FS_READFILE ? porf_uv_queue(id, porf_fs_job, o) : porf_fs_call(o, porf_fs_done);
  if (err < 0) o->result = err;
  return err;
}

// a path arg: utf-8 of a string, the bytes of a buffer
static char *porf_fs_path(jsval v, f64 len) {
  if (porf_jv_type(v) == PORF_NODE_STRING || porf_jv_type(v) == PORF_NODE_BYTESTRING) return porf_node_bytes(v, NULL);
  char *out = malloc((size_t)len + 1);
  memcpy(out, porf_node_u8(v), (size_t)len);
  out[(size_t)len] = 0;
  return out;
}
`;

const OPEN = 1, CLOSE = 2, READ = 3, WRITE = 4, STAT = 5, LSTAT = 6, FSTAT = 7, UNLINK = 8, RMDIR = 9, RENAME = 10, SYMLINK = 11, LINK = 12,
  READLINK = 13, REALPATH = 14, CHMOD = 15, FCHMOD = 16, CHOWN = 17, FCHOWN = 18, LCHOWN = 19, ACCESS = 20, MKDIR = 21, MKDTEMP = 22, SCANDIR = 23,
  OPENDIR = 24, READDIR = 25, CLOSEDIR = 26, FSYNC = 27, FDATASYNC = 28, FTRUNCATE = 29, COPYFILE = 30, UTIMES = 31, FUTIMES = 32, LUTIMES = 33,
  STATFS = 34, READFILE = 35, WRITEFILE = 36, MKDIRP = 37, RM = 38;

const { S_IFREG, S_IFDIR, S_IFLNK, S_IFIFO, S_IFSOCK, S_IFCHR, S_IFBLK } = constants;
const ENOENT = 2, ENOTDIR = 20, EISDIR = 21, EINVAL = 22;

const pathLength = path => path instanceof Uint8Array ? path.byteLength : 0;

const newOp = (kind, path, path2, fd = -1, flags = 0, mode = 0) => {
  let op = 0;
  const len = pathLength(path), len2 = pathLength(path2);
  Porffor.c`{
  porf_fs_op *o = calloc(1, sizeof(porf_fs_op));
  o->kind = (i32)porf_jv_val(${kind});
  o->fd = (i32)porf_jv_val(${fd});
  o->flags = (i32)(i64)porf_jv_val(${flags});
  o->mode = (i32)(i64)porf_jv_val(${mode});
  if (porf_jv_type(${path}) != 0 && porf_jv_type(${path}) != 7) o->path = porf_fs_path(${path}, porf_jv_val(${len}));
  if (porf_jv_type(${path2}) != 0 && porf_jv_type(${path2}) != 7) o->path2 = porf_fs_path(${path2}, porf_jv_val(${len2}));
  ${op} = (f64)(u64)o;
}`;
  return op;
};

const setBuffer = (op, view, pos) => {
  const len = view.byteLength;
  Porffor.c`{
  porf_fs_op *o = (porf_fs_op*)(u64)porf_jv_val(${op});
  o->buf.base = porf_node_u8(${view});
  o->buf.len = (size_t)porf_jv_val(${len});
  o->nbufs = 1;
  o->pos = (i64)porf_jv_val(${pos});
}`;
  return op;
};

const addBuffer = (op, view) => {
  const len = view.byteLength;
  Porffor.c`{
  porf_fs_op *o = (porf_fs_op*)(u64)porf_jv_val(${op});
  uv_buf_t *buf = &o->bufs[o->nbufs++];
  buf->base = porf_node_u8(${view});
  buf->len = (size_t)porf_jv_val(${len});
}`;
};

const setBuffers = (op, views, pos) => {
  const count = views.length;
  Porffor.c`{
  porf_fs_op *o = (porf_fs_op*)(u64)porf_jv_val(${op});
  o->bufs = malloc(((size_t)porf_jv_val(${count}) + 1) * sizeof(uv_buf_t));
  o->pos = (i64)porf_jv_val(${pos});
}`;
  for (const view of views) addBuffer(op, view);
  return op;
};

const setTimes = (op, atime, mtime) => {
  Porffor.c`{
  porf_fs_op *o = (porf_fs_op*)(u64)porf_jv_val(${op});
  o->atime = porf_jv_val(${atime});
  o->mtime = porf_jv_val(${mtime});
}`;
  return op;
};

const setDir = (op, dir) => {
  Porffor.c`((porf_fs_op*)(u64)porf_jv_val(${op}))->dir = (uv_dir_t*)(u64)porf_jv_val(${dir});`;
  return op;
};

const execute = op => {
  Porffor.c`porf_fs_run((porf_fs_op*)(u64)porf_jv_val(${op}));`;
};

const start = (op, callback) => {
  const id = register(callback);
  let err = 0;
  Porffor.c`${err} = porf_fs_start((porf_fs_op*)(u64)porf_jv_val(${op}), (i32)porf_jv_val(${id}));`;
  if (err < 0) {
    release(id);
    nextTick(callback);
  }
};

const opError = op => {
  let err = 0;
  Porffor.c`{
  const i64 r = ((porf_fs_op*)(u64)porf_jv_val(${op}))->result;
  ${err} = r < 0 ? (f64)-r : 0;
}`;
  return err;
};

const opResult = op => {
  let out = 0;
  Porffor.c`${out} = (f64)((porf_fs_op*)(u64)porf_jv_val(${op}))->result;`;
  return out;
};

const opOpened = op => {
  let out = 0;
  Porffor.c`${out} = ((porf_fs_op*)(u64)porf_jv_val(${op}))->opened;`;
  return out === 1;
};

// a read file's [ pointer, length ], no longer owned by the op
const takeData = op => {
  let p = 0, n = 0;
  Porffor.c`{
  porf_fs_op *o = (porf_fs_op*)(u64)porf_jv_val(${op});
  ${p} = (f64)(u64)o->data;
  ${n} = (f64)o->data_len;
  o->data = NULL;
}`;
  return [ p, n ];
};

const opBytes = op => {
  const [ p, n ] = takeData(op);
  return Object.setPrototypeOf(adoptBytes(p, n), Buffer.prototype);
};

const opString = op => {
  const [ p, n ] = takeData(op);
  return adoptString(p, n);
};

export const numbersAt = (p, bigint, count) => {
  let out;
  if (bigint) {
    out = new BigInt64Array(count);
    Porffor.c`memcpy(porf_node_u8(${out}), (i64*)(u64)porf_jv_val(${p}), sizeof(i64) * (size_t)porf_jv_val(${count}));`;
  } else {
    out = new Float64Array(count);
    Porffor.c`{
  const i64 *s = (i64*)(u64)porf_jv_val(${p});
  f64 *d = (f64*)porf_node_u8(${out});
  for (i32 i = 0; i < (i32)porf_jv_val(${count}); i++) d[i] = (f64)s[i];
}`;
  }
  return out;
};

const opNumbers = (op, bigint, count) => {
  let p = 0;
  Porffor.c`${p} = (f64)(u64)((porf_fs_op*)(u64)porf_jv_val(${op}))->stat;`;
  return numbersAt(p, bigint, count);
};

const opStats = (op, bigint) => statsFrom(opNumbers(op, bigint, 18));

const free = op => {
  Porffor.c`{
  porf_fs_op *o = (porf_fs_op*)(u64)porf_jv_val(${op});
  uv_fs_req_cleanup(&o->req);
  if (o->kind == PORF_FS_READDIR) free(o->dir->dirents);
  free(o->bufs);
  free(o->path);
  free(o->path2);
  free(o->data);
  free(o);
}`;
};

// c string as a string, Buffer or in another encoding
const pathAt = (p, encoding) => {
  if (encoding == null || encoding === 'utf8' || encoding === 'utf-8') {
    let out;
    Porffor.c`${out} = porf_node_cstr((char*)(u64)porf_jv_val(${p}));`;
    return out;
  }
  let n = 0;
  Porffor.c`${n} = strlen((char*)(u64)porf_jv_val(${p}));`;
  const bytes = Buffer.alloc(n);
  Porffor.c`memcpy(porf_node_u8(${bytes}), (char*)(u64)porf_jv_val(${p}), (size_t)${n});`;
  return encoding === 'buffer' ? bytes : bytes.toString(encoding);
};

const opPath = (op, encoding) => {
  let p = 0;
  Porffor.c`{
  const porf_fs_op *o = (porf_fs_op*)(u64)porf_jv_val(${op});
  ${p} = (f64)(u64)(o->kind == PORF_FS_MKDIRP ? o->data : o->kind == PORF_FS_MKDTEMP ? o->req.path : (const char*)o->req.ptr);
}`;
  return p === 0 ? undefined : pathAt(p, encoding);
};

// by uv_dirent_type_t, 0 when unknown
const direntTypes = [ 0, S_IFREG, S_IFDIR, S_IFLNK, S_IFIFO, S_IFSOCK, S_IFCHR, S_IFBLK ];

// [ names, types ] with types as S_IF* bits
const opEntries = (op, encoding) => {
  const names = [], types = [], count = opResult(op);
  let i = 0, p = 0, type = 0;
  for (; i < count; i++) {
    Porffor.c`{
  porf_fs_op *o = (porf_fs_op*)(u64)porf_jv_val(${op});
  uv_dirent_t e;
  if (o->kind == PORF_FS_READDIR) e = o->dir->dirents[(size_t)${i}];
    else uv_fs_scandir_next(&o->req, &e);
  ${p} = (f64)(u64)e.name;
  ${type} = e.type;
}`;
    names.push(pathAt(p, encoding));
    types.push(direntTypes[type]);
  }
  return [ names, types ];
};

const pathString = path => path instanceof Uint8Array ? Buffer.from(path).toString() : path;
export const uvException = (err, syscall, path, dest) => errnoError(err, syscall, pathString(path), pathString(dest));

// finish(op) gives the value, errors throw unless undone(err) says to ignore them
const settle = (op, syscall, path, dest, finish, undone) => {
  const err = opError(op);
  if (err === 0) return finish(op);
  if (undone !== undefined && undone(err)) return;
  // whole file ops fail opening or in the read or write after
  if (syscall === 'readFile' || syscall === 'writeFile') {
    if (!opOpened(op)) throw uvException(err, 'open', path);
    throw uvException(err, syscall === 'readFile' ? 'read' : 'write');
  }
  if (syscall === 'rm' && err === EISDIR) throw systemError('ERR_FS_EISDIR', 'Path is a directory', { code: 'EISDIR', message: 'is a directory', path, syscall, errno: err });
  throw uvException(err, syscall, path, dest);
};

const call = (op, cb, syscall, path, dest, finish, undone) => {
  if (cb === undefined) {
    execute(op);
    try {
      return settle(op, syscall, path, dest, finish, undone);
    } finally {
      free(op);
    }
  }

  start(op, () => {
    let value, error = null;
    try {
      value = settle(op, syscall, path, dest, finish, undone);
    } catch (e) {
      error = e;
    }
    free(op);
    if (error) cb(error);
      else if (value === undefined) cb(null);
      else cb(null, value);
  });
};

const none = () => {};

// the op only points into view, so the callback keeps it alive
const holding = (cb, view) => cb && ((err, value) => cb(err, value, view));

const toBytes = view => view instanceof Uint8Array ? view : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

// length bytes of buffer from offset, by default the rest of it
const bufferRange = (buffer, offset, length) => {
  validateBuffer(buffer);
  offset ??= 0;
  length ??= buffer.byteLength - offset;
  if (offset < 0 || offset > buffer.byteLength) throw errOutOfRange('offset', `>= 0 && <= ${buffer.byteLength}`, offset);
  if (length < 0 || offset + length > buffer.byteLength) throw errOutOfRange('length', `>= 0 && <= ${buffer.byteLength - offset}`, length);
  return toBytes(buffer).subarray(offset, offset + length);
};

const position = pos => pos == null ? -1 : typeof pos === 'bigint' ? Number(pos) : pos;

// access and copyfile modes: 0 to 7
const smallMode = mode => {
  if (mode == null) return 0;
  validateInteger(mode, 'mode', 0, 7);
  return mode;
};

const validateOwner = (uid, gid) => {
  validateInteger(uid, 'uid', -1, 2 ** 32 - 1);
  validateInteger(gid, 'gid', -1, 2 ** 32 - 1);
};

export const access = (path, mode, cb) => {
  path = getValidatedPath(path);
  return call(newOp(ACCESS, path, undefined, -1, 0, smallMode(mode)), cb, 'access', path, undefined, none);
};

export const exists = path => {
  const op = newOp(ACCESS, path);
  execute(op);
  const err = opError(op);
  free(op);
  return err === 0;
};

export const open = (path, flags, mode, cb) => {
  path = getValidatedPath(path);
  return call(newOp(OPEN, path, undefined, -1, stringToFlags(flags), parseFileMode(mode, 'mode', 0o666)), cb, 'open', path, undefined, opResult);
};

export const close = (fd, cb) => call(newOp(CLOSE, undefined, undefined, getValidatedFd(fd)), cb, 'close', undefined, undefined, none);

// the bytes read into buffer from offset
export const read = (fd, buffer, offset, length, pos, cb) => {
  fd = getValidatedFd(fd);
  const view = bufferRange(buffer, offset, length);
  return call(setBuffer(newOp(READ, undefined, undefined, fd), view, position(pos)), holding(cb, view), 'read', undefined, undefined, opResult);
};

// a buffer or string, which takes an encoding for length, the bytes written
export const write = (fd, data, offset, length, pos, cb) => {
  fd = getValidatedFd(fd);
  const view = typeof data === 'string' ? Buffer.from(data, length ?? 'utf8') : bufferRange(data, offset, length);
  return call(setBuffer(newOp(WRITE, undefined, undefined, fd), view, position(pos)), holding(cb, view), 'write', undefined, undefined, opResult);
};

const bufferViews = buffers => {
  if (!Array.isArray(buffers) || !buffers.every(x => ArrayBuffer.isView(x))) throw errInvalidArgType('buffers', 'ArrayBufferView[]', buffers);
  return buffers.map(toBytes);
};

export const readv = (fd, buffers, pos, cb) => {
  fd = getValidatedFd(fd);
  const views = bufferViews(buffers);
  return call(setBuffers(newOp(READ, undefined, undefined, fd), views, position(pos)), holding(cb, views), 'read', undefined, undefined, opResult);
};

export const writev = (fd, buffers, pos, cb) => {
  fd = getValidatedFd(fd);
  const views = bufferViews(buffers);
  return call(setBuffers(newOp(WRITE, undefined, undefined, fd), views, position(pos)), holding(cb, views), 'write', undefined, undefined, opResult);
};

const statOp = (kind, syscall, path, fd, options, cb) => call(newOp(kind, path, undefined, fd), cb, syscall, path, undefined,
  op => opStats(op, options?.bigint), options?.throwIfNoEntry === false ? err => err === ENOENT || err === ENOTDIR : undefined);

export const stat = (path, options, cb) => statOp(STAT, 'stat', getValidatedPath(path), -1, options, cb);
export const lstat = (path, options, cb) => statOp(LSTAT, 'lstat', getValidatedPath(path), -1, options, cb);
export const fstat = (fd, options, cb) => statOp(FSTAT, 'fstat', undefined, getValidatedFd(fd), options, cb);

export const statfs = (path, options, cb) => {
  path = getValidatedPath(path);
  return call(newOp(STATFS, path), cb, 'statfs', path, undefined, op => new StatFs(...opNumbers(op, options?.bigint, 8)));
};

// undefined for any error
export const tryStat = (path, noFollow, cb) => call(newOp(noFollow ? LSTAT : STAT, path), cb, 'stat', path, undefined, op => opStats(op, false), () => true);

const fileOp = (kind, path, flags, mode) => typeof path === 'number' ? newOp(kind, undefined, undefined, getValidatedFd(path))
  : newOp(kind, path, undefined, -1, stringToFlags(flags), parseFileMode(mode, 'mode', 0o666));

// path is a string, Buffer or fd, utf8 reads a string
export const readFile = (path, flags, utf8, cb) => {
  if (typeof path !== 'number') path = getValidatedPath(path);
  return call(fileOp(READFILE, path, flags), cb, 'readFile', path, undefined, utf8 ? opString : opBytes);
};

export const writeFile = (path, data, flags, mode, cb) => {
  if (typeof path !== 'number') path = getValidatedPath(path);
  const view = toBytes(data);
  return call(setBuffer(fileOp(WRITEFILE, path, flags, mode), view, -1), holding(cb, view), 'writeFile', path, undefined, none);
};

export const unlink = (path, cb) => {
  path = getValidatedPath(path);
  return call(newOp(UNLINK, path), cb, 'unlink', path, undefined, none);
};

export const rmdir = (path, cb) => {
  path = getValidatedPath(path);
  return call(newOp(RMDIR, path), cb, 'rmdir', path, undefined, none);
};

export const rm = (path, recursive, force, cb) => {
  path = getValidatedPath(path);
  return call(newOp(RM, path, undefined, -1, recursive ? 1 : 0), cb, 'rm', path, undefined, none, force ? err => err === ENOENT : undefined);
};

export const rename = (from, to, cb) => {
  from = getValidatedPath(from, 'oldPath');
  to = getValidatedPath(to, 'newPath');
  return call(newOp(RENAME, from, to), cb, 'rename', from, to, none);
};

export const symlink = (target, path, cb) => {
  target = getValidatedPath(target, 'target');
  path = getValidatedPath(path);
  return call(newOp(SYMLINK, target, path), cb, 'symlink', target, path, none);
};

export const link = (from, to, cb) => {
  from = getValidatedPath(from, 'existingPath');
  to = getValidatedPath(to, 'newPath');
  return call(newOp(LINK, from, to), cb, 'link', from, to, none);
};

export const readlink = (path, encoding, cb) => {
  path = getValidatedPath(path);
  return call(newOp(READLINK, path), cb, 'readlink', path, undefined, op => opPath(op, encoding));
};

// a symlink's target, undefined for anything else
export const linkTarget = (path, cb) => call(newOp(READLINK, path), cb, 'readlink', path, undefined, op => opPath(op), err => err === EINVAL);

export const realpath = (path, encoding, cb) => {
  path = getValidatedPath(path);
  return call(newOp(REALPATH, path), cb, 'realpath', path, undefined, op => opPath(op, encoding));
};

export const chmod = (path, mode, cb) => {
  path = getValidatedPath(path);
  return call(newOp(CHMOD, path, undefined, -1, 0, parseFileMode(mode, 'mode')), cb, 'chmod', path, undefined, none);
};

export const chown = (path, uid, gid, cb) => {
  path = getValidatedPath(path);
  validateOwner(uid, gid);
  return call(newOp(CHOWN, path, undefined, -1, uid, gid), cb, 'chown', path, undefined, none);
};

export const lchown = (path, uid, gid, cb) => {
  path = getValidatedPath(path);
  validateOwner(uid, gid);
  return call(newOp(LCHOWN, path, undefined, -1, uid, gid), cb, 'lchown', path, undefined, none);
};

export const fchown = (fd, uid, gid, cb) => {
  fd = getValidatedFd(fd);
  validateOwner(uid, gid);
  return call(newOp(FCHOWN, undefined, undefined, fd, uid, gid), cb, 'fchown', undefined, undefined, none);
};

export const fchmod = (fd, mode, cb) =>
  call(newOp(FCHMOD, undefined, undefined, getValidatedFd(fd), 0, parseFileMode(mode, 'mode')), cb, 'fchmod', undefined, undefined, none);

export const ftruncate = (fd, len, cb) => {
  const op = newOp(FTRUNCATE, undefined, undefined, getValidatedFd(fd));
  // negative lengths truncate to 0 like node
  len = Math.max(0, len);
  Porffor.c`((porf_fs_op*)(u64)porf_jv_val(${op}))->len = (i64)porf_jv_val(${len});`;
  return call(op, cb, 'ftruncate', undefined, undefined, none);
};

// recursive gives the first directory made
export const mkdir = (path, mode, recursive, cb) => {
  path = getValidatedPath(path);
  return call(newOp(recursive ? MKDIRP : MKDIR, path, undefined, -1, 0, parseFileMode(mode, 'mode', 0o777)), cb, 'mkdir', path, undefined,
    op => recursive ? opPath(op, typeof path === 'string' ? 'utf8' : 'buffer') : undefined);
};

export const mkdtemp = (prefix, encoding, cb) => {
  prefix = getValidatedPath(prefix, 'prefix');
  const template = typeof prefix === 'string' ? prefix + 'XXXXXX' : Buffer.concat([ prefix, Buffer.from('XXXXXX') ]);
  return call(newOp(MKDTEMP, template), cb, 'mkdtemp', template, undefined, op => opPath(op, encoding));
};

export const readdir = (path, encoding, cb) => {
  path = getValidatedPath(path);
  return call(newOp(SCANDIR, path), cb, 'scandir', path, undefined, op => opEntries(op, encoding));
};

export const opendir = (path, cb) => {
  path = getValidatedPath(path);
  return call(newOp(OPENDIR, path), cb, 'opendir', path, undefined, op => {
    let dir = 0;
    Porffor.c`${dir} = (f64)(u64)((porf_fs_op*)(u64)porf_jv_val(${op}))->req.ptr;`;
    return dir;
  });
};

// none at the end
export const dirRead = (dir, count, encoding, cb) => {
  Porffor.c`{
  uv_dir_t *d = (uv_dir_t*)(u64)porf_jv_val(${dir});
  d->nentries = (size_t)porf_jv_val(${count});
  d->dirents = malloc(d->nentries * sizeof(uv_dirent_t));
}`;
  return call(setDir(newOp(READDIR), dir), cb, 'scandir', undefined, undefined, op => opEntries(op, encoding));
};

export const dirClose = (dir, cb) => call(setDir(newOp(CLOSEDIR), dir), cb, 'closedir', undefined, undefined, none);

export const fsync = (fd, cb) => call(newOp(FSYNC, undefined, undefined, getValidatedFd(fd)), cb, 'fsync', undefined, undefined, none);

export const fdatasync = (fd, cb) => call(newOp(FDATASYNC, undefined, undefined, getValidatedFd(fd)), cb, 'fdatasync', undefined, undefined, none);

export const copyFile = (src, dest, mode, cb) => {
  src = getValidatedPath(src, 'src');
  dest = getValidatedPath(dest, 'dest');
  return call(newOp(COPYFILE, src, dest, -1, 0, smallMode(mode)), cb, 'copyfile', src, dest, none);
};

export const utimes = (path, atime, mtime, cb) => {
  path = getValidatedPath(path);
  return call(setTimes(newOp(UTIMES, path), toUnixTimestamp(atime, 'atime'), toUnixTimestamp(mtime, 'mtime')), cb, 'utime', path, undefined, none);
};

export const lutimes = (path, atime, mtime, cb) => {
  path = getValidatedPath(path);
  return call(setTimes(newOp(LUTIMES, path), toUnixTimestamp(atime, 'atime'), toUnixTimestamp(mtime, 'mtime')), cb, 'lutime', path, undefined, none);
};

export const futimes = (fd, atime, mtime, cb) => {
  fd = getValidatedFd(fd);
  return call(setTimes(newOp(FUTIMES, undefined, undefined, fd), toUnixTimestamp(atime, 'atime'), toUnixTimestamp(mtime, 'mtime')), cb, 'futime', undefined, undefined, none);
};
