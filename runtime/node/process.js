import './c-helpers.js';
import { EventEmitter } from './events.js';
import { Buffer } from './buffer.js';
import { onBeforeExit, onExit, nextTick, setUncaughtHandler, run, activeResources } from './internal/loop.js';
import { errInvalidArgType, errInvalidArgValue, errUncaughtExceptionCaptureAlreadySet, errUnhandledRejection } from './internal/errors.js';
import { parseFileMode, validateFunction, validateObject } from './internal/validators.js';
import { writeFd, adoptBytes, errnoError, signalNumber, cStrings } from './internal/bytes.js';
import { getcwd, setCwd, platform } from './internal/host.js';
import { readEnvFile } from './internal/dotenv.js';

Porffor.c`
#include <sys/ioctl.h>
#ifdef __APPLE__
#include <mach/mach.h>
#endif
`;

// [ columns, rows ] of a tty
export const windowSize = fd => {
  let columns = 0, rows = 0;
  Porffor.c`{
  struct winsize w;
  if (ioctl((i32)porf_jv_val(${fd}), TIOCGWINSZ, &w) == 0) {
    ${columns} = w.ws_col;
    ${rows} = w.ws_row;
  }
}`;
  return [ columns, rows ];
};

// argv and environ entries, undefined past their end
const argAt = i => {
  let out;
  Porffor.c`${out} = porf_argv[(i32)porf_jv_val(${i})] ? porf_node_cstr(porf_argv[(i32)porf_jv_val(${i})]) : JV_UNDEFINED;`;
  return out;
};

const envAt = i => {
  let out;
  Porffor.c`${out} = environ[(i32)porf_jv_val(${i})] ? porf_node_cstr(environ[(i32)porf_jv_val(${i})]) : JV_UNDEFINED;`;
  return out;
};

const nativeArch = () => {
  let arm64 = 0;
  Porffor.c`
#ifdef __aarch64__
  ${arm64} = 1;
#endif
`;
  return arm64 ? 'arm64' : 'x64';
};

// 0 pid, 1 ppid, 2 uid, 3 gid, 4 euid, 5 egid
const nativeId = which => {
  let out = 0;
  Porffor.c`
switch ((i32)porf_jv_val(${which})) {
  case 0: ${out} = getpid(); break;
  case 1: ${out} = getppid(); break;
  case 2: ${out} = getuid(); break;
  case 3: ${out} = getgid(); break;
  case 4: ${out} = geteuid(); break;
  case 5: ${out} = getegid(); break;
}
`;
  return out;
};

// always with the effective gid, like node
const getgroups = () => {
  const groups = new Float64Array(256);
  let count = 0;
  Porffor.c`{
  gid_t list[256];
  f64 *out = (f64*)porf_node_u8(${groups});
  const int n = getgroups(256, list);
  for (int i = 0; i < n; i++) out[i] = list[i];
  ${count} = n < 0 ? 0 : n;
}`;
  const out = Array.from(groups.subarray(0, count));
  if (!out.includes(nativeId(5))) out.push(nativeId(5));
  return out;
};

// like node, kept until chdir
let cachedCwd = '';
const cwd = () => cachedCwd ||= getcwd();

const changeDir = dir => {
  let err = 0;
  Porffor.c`{
  char *p = porf_node_bytes(${dir}, NULL);
  if (chdir(p) != 0) ${err} = errno;
  free(p);
}`;
  return err;
};

export const isTTY = fd => {
  let out = 0;
  Porffor.c`${out} = isatty((i32)porf_jv_val(${fd}));`;
  return out !== 0;
};

const monotonic = () => {
  let s = 0, ns = 0;
  Porffor.c`{
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  ${s} = ts.tv_sec;
  ${ns} = ts.tv_nsec;
}`;
  return [ s, ns ];
};

// times in microseconds, maxrss in KiB, only times for the thread
const rusage = thread => {
  const out = new Float64Array(16);
  Porffor.c`{
  f64 *o = (f64*)porf_node_u8(${out});
  struct rusage u;
#ifdef __APPLE__
  getrusage(RUSAGE_SELF, &u);
#else
  // linux's RUSAGE_THREAD
  getrusage(porf_jv_val(${thread}) ? 1 : RUSAGE_SELF, &u);
#endif
  o[0] = u.ru_utime.tv_sec * 1e6 + u.ru_utime.tv_usec;
  o[1] = u.ru_stime.tv_sec * 1e6 + u.ru_stime.tv_usec;
#ifdef __APPLE__
  o[2] = u.ru_maxrss / 1024;
  if (porf_jv_val(${thread})) {
    thread_basic_info_data_t info;
    mach_msg_type_number_t count = THREAD_BASIC_INFO_COUNT;
    mach_port_t self = mach_thread_self();
    thread_info(self, THREAD_BASIC_INFO, (thread_info_t)&info, &count);
    mach_port_deallocate(mach_task_self(), self);
    o[0] = info.user_time.seconds * 1e6 + info.user_time.microseconds;
    o[1] = info.system_time.seconds * 1e6 + info.system_time.microseconds;
  }
#else
  o[2] = u.ru_maxrss;
#endif
  o[3] = u.ru_ixrss; o[4] = u.ru_idrss; o[5] = u.ru_isrss; o[6] = u.ru_minflt; o[7] = u.ru_majflt; o[8] = u.ru_nswap; o[9] = u.ru_inblock;
  o[10] = u.ru_oublock; o[11] = u.ru_msgsnd; o[12] = u.ru_msgrcv; o[13] = u.ru_nsignals; o[14] = u.ru_nvcsw; o[15] = u.ru_nivcsw;
}`;
  return out;
};

const residentSize = () => {
  let out = 0;
  Porffor.c`{
#ifdef __APPLE__
  mach_task_basic_info_data_t info;
  mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
  if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&info, &count) == KERN_SUCCESS) ${out} = (f64)info.resident_size;
#else
  FILE *f = fopen("/proc/self/statm", "r");
  unsigned long long pages;
  if (f && fscanf(f, "%*u %llu", &pages) == 1) ${out} = (f64)pages * sysconf(_SC_PAGESIZE);
  if (f) fclose(f);
#endif
}`;
  return out;
};

// [ used, total, limit ] of the gc heap
export const heapUsage = () => {
  let used = 0, total = 0, limit = 0;
  Porffor.c`porf_gc_usage(&${used}, &${total});
${limit} = PORF_HEAP_LIMIT;`;
  return [ used, total, limit ];
};

const validCpuTime = (prev, name) => {
  const value = prev[name];
  if (typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER) return value;
  if (typeof value !== 'number') throw errInvalidArgType(`prevValue.${name}`, 'number', value);
  throw errInvalidArgValue(`prevValue.${name}`, value, 'is invalid', RangeError);
};

const cpuUsage = (thread, prev) => {
  const [ user, system ] = rusage(thread);
  if (prev === undefined) return { user, system };
  validateObject(prev, 'prevValue');
  return { user: user - validCpuTime(prev, 'user'), system: system - validCpuTime(prev, 'system') };
};

// [ limit, usage ] of the cgroup's memory, 0 limit for none
const cgroupMemory = () => {
  let limit = 0, usage = 0;
  Porffor.c`
#ifndef __APPLE__
{
  // cgroup v2, else v1
  const char *paths[] = { "/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory/memory.limit_in_bytes", "/sys/fs/cgroup/memory/memory.usage_in_bytes" };
  for (int i = 0; i < 4 && ${limit} == 0; i += 2) {
    unsigned long long n[2] = { 0, 0 };
    for (int j = 0; j < 2; j++) {
      FILE *f = fopen(paths[i + j], "r");
      if (f && fscanf(f, "%llu", &n[j]) != 1) n[j] = 0;
      if (f) fclose(f);
    }
    // v1's unlimited is just under 2^63
    if (n[0] < 1ULL << 62) {
      ${limit} = (f64)n[0];
      ${usage} = (f64)n[1];
    }
  }
}
#endif
`;
  return [ limit, usage ];
};

// free and inactive pages on macos, like libuv
const freeMemory = () => {
  let out = 0;
  Porffor.c`
#ifdef __APPLE__
{
  vm_statistics64_data_t info;
  mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
  if (host_statistics64(mach_host_self(), HOST_VM_INFO64, (host_info64_t)&info, &count) == KERN_SUCCESS) ${out} = (f64)(info.free_count + info.inactive_count) * sysconf(_SC_PAGESIZE);
}
#else
{
  FILE *f = fopen("/proc/meminfo", "r");
  char line[256];
  unsigned long long kb;
  while (f && fgets(line, sizeof(line), f)) {
    if (sscanf(line, "MemAvailable: %llu kB", &kb) == 1) {
      ${out} = kb * 1024.0;
      break;
    }
  }
  if (f) fclose(f);
}
#endif
`;
  return out;
};

const nativeUmask = mask => {
  let out = 0;
  Porffor.c`${out} = umask((mode_t)porf_jv_val(${mask}));`;
  return out;
};

const nativeKill = (pid, sig) => {
  let err = 0;
  Porffor.c`if (kill((pid_t)porf_jv_val(${pid}), (i32)porf_jv_val(${sig})) != 0) ${err} = errno;`;
  return err;
};

const nativeExit = code => {
  Porffor.c`
fflush(stdout);
fflush(stderr);
exit((i32)porf_jv_val(${code}));
`;
};

const readStdin = () => {
  let p = 0, n = 0;
  Porffor.c`{
  size_t len;
  ${p} = (f64)(u64)porf_node_slurp(stdin, &len);
  ${n} = len;
}`;
  return Object.setPrototypeOf(adoptBytes(p, n), Buffer.prototype);
};

// 1 set, 0 unset in the real environment (getenv, TZ)
const nativeSetEnv = (key, value, set) => {
  Porffor.c`{
  char *k = porf_node_bytes(${key}, NULL);
  if (porf_jv_val(${set})) {
    char *v = porf_node_bytes(${value}, NULL);
    setenv(k, v, 1);
    free(v);
  } else unsetenv(k);
  if (strcmp(k, "TZ") == 0) porf_tz_changed();
  free(k);
}`;
};

// this binary's own path, the fallback execPath and what self respawns exec
export const executable = () => {
  let out;
  Porffor.c`{
  char path[4096], real[4096];
#ifdef __APPLE__
  extern int _NSGetExecutablePath(char*, u32*);
  u32 size = sizeof(path);
  _NSGetExecutablePath(path, &size);
#else
  const ssize_t n = readlink("/proc/self/exe", path, sizeof(path) - 1);
  path[n < 0 ? 0 : n] = 0;
#endif
  ${out} = porf_node_cstr(realpath(path, real) ? real : path);
}`;
  return out;
};

// like node: writes to a closed pipe fail with EPIPE instead of killing, and stdout is line buffered
const stdioInit = () => {
  Porffor.c`signal(SIGPIPE, SIG_IGN);
setvbuf(stdout, NULL, _IOLBF, 0);`;
};
stdioInit();

export const entryFile = __porffor_entry_file;
const execPath = executable();

// node's argv: [ execPath, ...execArgv, script, ...args ], without a script for eval and stdin programs
const rawArgv = [];
for (let i = 0, arg; (arg = argAt(i)) !== undefined; i++) rawArgv.push(arg);
const scriptAt = rawArgv.indexOf(entryFile, 1);
const execArgv = scriptAt > 0 ? rawArgv.slice(1, rawArgv[scriptAt - 1] === '--' ? scriptAt - 1 : scriptAt) : [];
const argv = [ execPath, ...rawArgv.slice(scriptAt > 0 ? scriptAt + 1 : 1) ];
if (!/\/\[(eval|stdin)\]$/.test(entryFile)) argv.splice(1, 0, entryFile);

const env = {};
for (let i = 0, entry; (entry = envAt(i)) !== undefined; i++) {
  const eq = entry.indexOf('=');
  if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
}

// process.env takes strings only, and writes through to the environment
const envTraps = {
  set: (target, key, value) => {
    if (typeof key === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    target[key] = String(value);
    nativeSetEnv(key, target[key], 1);
    return true;
  },
  has: (target, key) => typeof key === 'string' && Object.hasOwn(target, key),
  deleteProperty: (target, key) => {
    delete target[key];
    nativeSetEnv(key, '', 0);
    return true;
  }
};

const writable = fd => {
  const stream = new EventEmitter();
  stream.fd = fd;
  stream.writable = true;
  stream.isTTY = isTTY(fd);
  if (stream.isTTY) {
    [ stream.columns, stream.rows ] = windowSize(fd);
    stream.columns ||= Number(env.COLUMNS) || 80;
    stream.rows ||= Number(env.LINES) || 24;
  }
  stream.write = (chunk, encoding, callback) => {
    if (typeof encoding === 'function') callback = encoding;
      else if (typeof chunk === 'string' && encoding != null && !/^utf-?8$/i.test(encoding)) chunk = Buffer.from(chunk, encoding);
    writeFd(fd, chunk);
    if (callback) nextTick(callback, null);
    return true;
  };
  stream.end = (chunk, encoding, callback) => {
    if (typeof chunk === 'function') {
      callback = chunk;
      chunk = null;
    }
    if (chunk != null) stream.write(chunk, encoding);
    nextTick(() => {
      stream.emit('finish');
      if (callback) callback();
    });
    return stream;
  };
  stream.hasColors = () => stream.isTTY;
  stream.getColorDepth = () => stream.isTTY ? 8 : 1;
  return stream;
};

// stdin as a file (internal/stdin streams ttys, pipes and sockets): read whole once someone listens
const stdin = new EventEmitter();
stdin.fd = 0;
stdin.isTTY = isTTY(0);
stdin.encoding = null;
stdin.setEncoding = encoding => {
  stdin.encoding = encoding;
  return stdin;
};
stdin.resume = stdin.pause = stdin.ref = stdin.unref = stdin.setRawMode = () => stdin;
const stdinData = () => {
  const data = readStdin();
  return stdin.encoding ? data.toString(stdin.encoding) : data;
};
stdin.on('newListener', name => {
  if (stdin.reading || (name !== 'data' && name !== 'end' && name !== 'readable')) return;
  stdin.reading = true;
  nextTick(() => {
    const data = stdinData();
    if (data.length > 0) stdin.emit('data', data);
    stdin.emit('end');
    stdin.emit('close');
  });
});
stdin[Symbol.asyncIterator] = async function* () {
  const data = stdinData();
  if (data.length > 0) yield data;
};

const startTime = monotonic();

const hrtime = time => {
  const [ s, ns ] = monotonic();
  if (time === undefined) return [ s, ns ];
  return ns >= time[1] ? [ s - time[0], ns - time[1] ] : [ s - time[0] - 1, ns - time[1] + 1e9 ];
};
hrtime.bigint = () => {
  const [ s, ns ] = monotonic();
  return BigInt(s) * 1000000000n + BigInt(ns);
};

// array buffers live in the heap, so nothing is external
const memoryUsage = () => {
  const [ heapUsed, heapTotal ] = heapUsage();
  return { rss: residentSize(), heapTotal, heapUsed, external: 0, arrayBuffers: 0 };
};
memoryUsage.rss = residentSize;

const emitExit = () => {
  if (process._exiting) return;
  process._exiting = true;
  process.emit('exit', Number(process.exitCode ?? 0));
};

function Process() {
  EventEmitter.call(this);
}
Object.defineProperty(Process, 'name', { value: 'process' });
Object.setPrototypeOf(Process.prototype, EventEmitter.prototype);

const process = Object.assign(new Process(), {
  argv,
  argv0: rawArgv[0],
  execArgv,
  execPath,
  env: new Proxy(env, envTraps),
  pid: nativeId(0),
  ppid: nativeId(1),
  platform,
  arch: nativeArch(),
  title: 'node',
  version: 'v26.12.0',
  versions: { node: '26.12.0', v8: '0.0.0', uv: '1.53.0', zlib: '1.3.1', modules: '144', napi: '10', openssl: '4.0.3' },
  release: { name: 'node' },
  config: { target_defaults: {}, variables: {} },
  features: {
    inspector: false, debug: false, uv: true, ipv6: true, openssl_is_boringssl: false, dtls: false, quic: false,
    tls_alpn: true, tls_sni: true, tls_ocsp: true, tls: true, cached_builtins: true, require_module: true, typescript: false
  },
  exitCode: undefined,
  _exiting: false,
  noDeprecation: execArgv.includes('--no-deprecation'),
  sourceMapsEnabled: execArgv.includes('--enable-source-maps'),
  stdin,
  stdout: writable(1),
  stderr: writable(2),
  hrtime,
  memoryUsage,
  uptime: () => {
    const [ s, ns ] = monotonic();
    return s - startTime[0] + (ns - startTime[1]) / 1e9;
  },
  cpuUsage: prev => cpuUsage(0, prev),
  threadCpuUsage: prev => cpuUsage(1, prev),
  resourceUsage: () => {
    const u = rusage(0);
    return {
      userCPUTime: u[0], systemCPUTime: u[1], maxRSS: u[2], sharedMemorySize: u[3], unsharedDataSize: u[4], unsharedStackSize: u[5], minorPageFault: u[6],
      majorPageFault: u[7], swappedOut: u[8], fsRead: u[9], fsWrite: u[10], ipcSent: u[11], ipcReceived: u[12], signalsCount: u[13],
      voluntaryContextSwitches: u[14], involuntaryContextSwitches: u[15]
    };
  },
  constrainedMemory: () => cgroupMemory()[0],
  availableMemory: () => {
    const [ limit, usage ] = cgroupMemory();
    return limit === 0 ? freeMemory() : Math.max(limit - usage, 0);
  },
  cwd,
  // replaces this process, only returning by throwing
  execve: (file, args = [], env = process.env) => {
    const argv = cStrings(args), envp = cStrings(Object.entries(env).map(([ k, v ]) => `${k}=${v}`));
    let err = 0;
    Porffor.c`{
  char *path = porf_node_bytes(${file}, NULL);
  fflush(stdout);
  fflush(stderr);
  execve(path, (char**)(u64)porf_jv_val(${argv}), (char**)(u64)porf_jv_val(${envp}));
  ${err} = errno;
  free(path);
}`;
    throw errnoError(err, 'execve', file);
  },
  chdir: directory => {
    const err = changeDir(directory);
    cachedCwd = '';
    if (err) throw errnoError(err, 'chdir', cwd(), directory);
  },
  nextTick,
  getuid: () => nativeId(2),
  getgid: () => nativeId(3),
  geteuid: () => nativeId(4),
  getegid: () => nativeId(5),
  getgroups,
  abort: () => {
    Porffor.c`abort();`;
  },
  umask: mask => {
    if (mask !== undefined) return nativeUmask(parseFileMode(mask, 'mask'));
    const old = nativeUmask(0);
    nativeUmask(old);
    return old;
  },
  kill: (pid, signal = 'SIGTERM') => {
    const err = nativeKill(pid, typeof signal === 'number' ? signal : signalNumber(signal));
    if (!err) return true;
    const e = errnoError(err, 'kill');
    e.message = `kill ${e.code}`;
    throw e;
  },
  emitWarning: (warning, type, code) => {
    let detail;
    if (type !== null && typeof type === 'object') ({ type, code, detail } = type);
    if (typeof warning === 'string') {
      warning = new Error(warning);
      warning.name = typeof type === 'string' ? type : 'Warning';
      if (typeof code === 'string') warning.code = code;
      if (typeof detail === 'string') warning.detail = detail;
    }
    if (warning.name === 'DeprecationWarning' && process.noDeprecation) return;
    nextTick(() => process.emit('warning', warning));
  },
  exit: code => {
    if (code !== undefined) process.exitCode = code;
    emitExit();
    process.reallyExit(Number(process.exitCode ?? 0));
  },
  reallyExit: nativeExit,
  setSourceMapsEnabled: enabled => {
    process.sourceMapsEnabled = enabled;
  },
  getActiveResourcesInfo: activeResources,
  // set variables win
  loadEnvFile: (path = '.env') => {
    const values = readEnvFile(path);
    for (const key in values) if (!Object.hasOwn(env, key)) process.env[key] = values[key];
  },
  _rawDebug: (...args) => writeFd(2, args.join(' ') + '\n')
});
setCwd(() => process.cwd());

// node's default 'warning' listener, unless --no-warnings
let traceHintShown = false;
if (!execArgv.includes('--no-warnings') && env.NODE_NO_WARNINGS !== '1') process.on('warning', warning => {
  for (let i = 0; i < execArgv.length; i++) {
    const option = execArgv[i] === '--disable-warning' ? `--disable-warning=${execArgv[i + 1]}` : execArgv[i];
    if (option === `--disable-warning=${warning.name}` || option === `--disable-warning=${warning.code}`) return;
  }
  let message = `(node:${process.pid}) ${warning.code ? `[${warning.code}] ` : ''}${warning}`;
  if (typeof warning.detail === 'string') message += `\n${warning.detail}`;
  if (!traceHintShown) {
    message += `\n(Use \`node --trace-${warning.name === 'DeprecationWarning' ? 'deprecation' : 'warnings'} ...\` to show where the warning was created)`;
    traceHintShown = true;
  }
  process.stderr.write(message + '\n');
});

// what node does with an error nothing handled: show it, then exit (1) through 'exit'
const fatal = (err, code = 1) => {
  let shown;
  try {
    shown = err instanceof Error && typeof err.stack === 'string' ? err.stack : String(err);
  } catch {
    shown = Object.prototype.toString.call(err);
  }
  writeFd(2, `${shown}\n\nNode.js ${process.version}\n`);
  process.exitCode = code;
  emitExit();
  process.reallyExit(Number(process.exitCode));
};

let captureCallback = null;
const auxiliaryCallbacks = [];

const triggerUncaught = (err, origin) => {
  try {
    process.emit('uncaughtExceptionMonitor', err, origin);
    if (captureCallback !== null) captureCallback(err);
      else if (!auxiliaryCallbacks.findLast(fn => fn(err) === true) && !process.emit('uncaughtException', err, origin)) fatal(err);
  } catch (thrown) {
    fatal(thrown, 7);
  }
};

process.setUncaughtExceptionCaptureCallback = fn => {
  if (fn !== null && typeof fn !== 'function') throw errInvalidArgType('fn', [ 'Function', 'null' ], fn);
  if (fn !== null && captureCallback !== null) throw errUncaughtExceptionCaptureAlreadySet();
  captureCallback = fn;
};
process.hasUncaughtExceptionCaptureCallback = () => captureCallback !== null;
process.addUncaughtExceptionCaptureCallback = fn => {
  validateFunction(fn, 'fn');
  auxiliaryCallbacks.push(fn);
};

setUncaughtHandler(err => {
  triggerUncaught(err, 'uncaughtException');
  return true;
});

// a throw nothing caught outside any callback (top-level code): that code is abandoned, the loop runs on
__Porffor_setFatalHook(err => {
  triggerUncaught(err, 'uncaughtException');
  run();
  process.reallyExit(Number(process.exitCode ?? 0));
});

__Porffor_promise_setRejectionHook((reason, promise) => {
  if (!process.emit('unhandledRejection', reason, promise)) triggerUncaught(reason instanceof Error ? reason : errUnhandledRejection(String(reason)), 'unhandledRejection');
});

onBeforeExit(() => {
  if (!process._exiting) process.emit('beforeExit', Number(process.exitCode ?? 0));
});

onExit(() => {
  emitExit();
  if (process.exitCode) process.reallyExit(Number(process.exitCode));
});

export default process;
