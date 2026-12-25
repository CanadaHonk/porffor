import './c-helpers.js';
import process, { executable, entryFile } from './process.js';
import { EventEmitter } from './events.js';
import { Buffer } from './buffer.js';
import { resolve } from './path.js';
import { isURL, fileURLObjectToPath } from './internal/file-url.js';
import { adoptBytes, adoptString, errnoError, signalName, signalNumber, cStrings, freeStrings } from './internal/bytes.js';
import { nextTick } from './internal/loop.js';
import { setTimeout, clearTimeout } from './timers.js';
import { pipeSocket } from './net.js';
import { setupChannel } from './internal/ipc.js';
import { errInvalidArgType, errInvalidArgValue, errIpcSyncFork, errUnknownSignal, errChildProcessStdioMaxBuffer, abortError } from './internal/errors.js';
import { validateString, validateNumber } from './internal/validators.js';
import * as uv from './internal/uv.js';

// a signal name or number -> its number
const toSignal = signal => {
  const number = typeof signal === 'number' ? signal : signalNumber(String(signal).toUpperCase());
  if (number <= 0 || signalName(number) === null) throw errUnknownSignal(signal);
  return number;
};

// (file, [args], [options]) -> { file, args (argv0 first), envPairs, ...options }
const normalizeSpawnArguments = (file, args, options) => {
  validateString(file, 'file');
  if (args != null && !Array.isArray(args)) {
    options = args;
    args = [];
  }
  args = (args ?? []).map(x => `${x}`);
  options = { ...options };
  if (isURL(options.cwd)) options.cwd = fileURLObjectToPath(options.cwd);
    else if (options.cwd != null) options.cwd = `${options.cwd}`;

  if (options.shell) {
    const command = [ file, ...args ].join(' ');
    file = typeof options.shell === 'string' ? options.shell : '/bin/sh';
    args = [ '-c', command ];
  }
  args.unshift(typeof options.argv0 === 'string' ? options.argv0 : file);

  const env = options.env || process.env, envPairs = [];
  for (const key of Object.keys(env)) if (env[key] !== undefined) envPairs.push(`${key}=${env[key]}`);

  return { ...options, args, envPairs, file };
};

// a node style respawn of this program's own script runs this binary
const execTarget = (file, args, cwd) => {
  const script = file === process.execPath ? args.findIndex((x, i) => i > 0 && x[0] !== '-') : -1;
  if (script === -1 || resolve(cwd ?? '', args[script]) !== entryFile) return { path: file, argv: args };
  const argv = args.slice();
  argv[script] = entryFile;
  return { path: executable(), argv };
};

// stdio entries -> modes: -1 pipe, -2 ignore, -3 ipc, -4 a stream's own handle, else that fd
const stdioModes = (stdio = 'pipe', sync) => {
  if (typeof stdio === 'string') stdio = [ stdio, stdio, stdio ];
  stdio = stdio.slice();
  while (stdio.length < 3) stdio.push(undefined);

  let ipc = -1;
  const modes = stdio.map((x, i) => {
    x ??= i < 3 ? 'pipe' : 'ignore';
    if (x === 'ignore') return -2;
    if (x === 'pipe') return -1;
    if (x === 'ipc') {
      if (sync) throw errIpcSyncFork();
      ipc = i;
      return -3;
    }
    if (x === 'inherit') return i;
    if (typeof x === 'number') return x;
    if (typeof x.fd === 'number') return x.fd;
    if (x._handle && !sync) return -4;
    if (sync && i === 0 && (typeof x === 'string' || ArrayBuffer.isView(x))) {
      stdio[0] = { input: x };
      return -1;
    }
    throw errInvalidArgValue('stdio', x);
  });
  return { stdio, modes, ipc };
};

Porffor.link`static libuv`;

// spawnSync has its own loop so the program's events wait
Porffor.c`
#include <uv.h>

typedef struct porf_spawn_sync porf_spawn_sync;
typedef struct {
  uv_pipe_t pipe;
  uv_write_t write;
  porf_spawn_sync *run;
  char *data;
  size_t len, cap;
} porf_sync_pipe;

struct porf_spawn_sync {
  uv_loop_t loop;
  uv_process_t process;
  uv_timer_t timer;
  porf_sync_pipe *pipes;
  i32 count, error, pipe_error, kill_signal, exited, signal;
  i64 status;
  f64 room;
};

static void porf_sync_close(uv_handle_t *h) {
  if (!uv_is_closing(h)) uv_close(h, NULL);
}

static void porf_sync_kill(porf_spawn_sync *run, i32 err) {
  if (run->error) return;
  run->error = err;
  if (!run->exited) uv_process_kill(&run->process, run->kill_signal);
  for (i32 i = 0; i < run->count; i++) if (run->pipes[i].run) porf_sync_close((uv_handle_t*)&run->pipes[i].pipe);
  porf_sync_close((uv_handle_t*)&run->timer);
}

static void porf_sync_timeout(uv_timer_t *t) {
  porf_sync_kill(t->data, UV_ETIMEDOUT);
}

static void porf_sync_exit(uv_process_t *p, i64 status, i32 signal) {
  porf_spawn_sync *run = p->data;
  run->exited = 1;
  run->status = status;
  run->signal = signal;
  porf_sync_close((uv_handle_t*)p);
  porf_sync_close((uv_handle_t*)&run->timer);
}

static void porf_sync_written(uv_write_t *req, i32 status) {
  porf_sync_pipe *p = req->data;
  if (status < 0 && status != UV_ECANCELED) p->run->pipe_error = status;
  porf_sync_close((uv_handle_t*)&p->pipe);
}

static void porf_sync_alloc(uv_handle_t *h, size_t suggested, uv_buf_t *buf) {
  porf_sync_pipe *p = (porf_sync_pipe*)h;
  if (p->cap - p->len < 65536) p->data = realloc(p->data, p->cap = p->cap * 2 + 65536);
  *buf = uv_buf_init(p->data + p->len, 65536);
}

static void porf_sync_read(uv_stream_t *s, ssize_t n, const uv_buf_t *buf) {
  porf_sync_pipe *p = (porf_sync_pipe*)s;
  if (n < 0) {
    if (n != UV_EOF) p->run->pipe_error = n;
    porf_sync_close((uv_handle_t*)s);
    return;
  }
  p->len += n;
  if ((p->run->room -= n) < 0) porf_sync_kill(p->run, UV_ENOBUFS);
}

// options hold file, args, env, cwd, flags, ids and stdio modes
static porf_spawn_sync *porf_sync_run(uv_process_options_t *options, i32 count, const i32 *modes, char *input, size_t input_len, f64 timeout, f64 max_buffer, i32 kill_signal) {
  porf_spawn_sync *run = calloc(1, sizeof(porf_spawn_sync));
  uv_stdio_container_t *stdio = calloc(count, sizeof(uv_stdio_container_t));
  run->pipes = calloc(count, sizeof(porf_sync_pipe));
  run->count = count;
  run->kill_signal = kill_signal;
  run->room = max_buffer > 0 ? max_buffer : INFINITY;
  uv_loop_init(&run->loop);
  uv_timer_init(&run->loop, &run->timer);
  run->timer.data = run->process.data = run;

  for (i32 i = 0; i < count; i++) {
    if (modes[i] == -2) stdio[i].flags = UV_IGNORE;
    else if (modes[i] == -1) {
      porf_sync_pipe *p = &run->pipes[i];
      p->run = run;
      uv_pipe_init(&run->loop, &p->pipe, 0);
      stdio[i].flags = UV_CREATE_PIPE | (i == 0 ? UV_READABLE_PIPE : UV_WRITABLE_PIPE);
      stdio[i].data.stream = (uv_stream_t*)&p->pipe;
    } else {
      stdio[i].flags = UV_INHERIT_FD;
      stdio[i].data.fd = modes[i];
    }
  }
  options->stdio_count = count;
  options->stdio = stdio;
  options->exit_cb = porf_sync_exit;

  // output written before the spawn comes before the child's
  fflush(stdout);
  fflush(stderr);
  if (timeout > 0) uv_timer_start(&run->timer, porf_sync_timeout, (u64)timeout, 0);
  const i32 err = uv_spawn(&run->loop, &run->process, options);
  if (err) {
    // nothing to kill
    run->exited = 1;
    porf_sync_kill(run, err);
    porf_sync_close((uv_handle_t*)&run->process);
  } else for (i32 i = 0; i < count; i++) {
    porf_sync_pipe *p = &run->pipes[i];
    if (!p->run) continue;
    if (i > 0) uv_read_start((uv_stream_t*)&p->pipe, porf_sync_alloc, porf_sync_read);
    else if (input_len > 0) {
      uv_buf_t buf = uv_buf_init(input, input_len);
      p->write.data = p;
      uv_write(&p->write, (uv_stream_t*)&p->pipe, &buf, 1, porf_sync_written);
    } else porf_sync_close((uv_handle_t*)&p->pipe);
  }
  uv_run(&run->loop, UV_RUN_DEFAULT);
  uv_loop_close(&run->loop);
  free(stdio);
  return run;
}
`;

// the run holds the output until takeOutput
const runSync = (file, argv, envp, cwd, modes, input, inputLength, timeout, maxBuffer, killSignal, detached, uid, gid) => {
  let run = 0, pid = 0, status = 0, termSignal = 0, error = 0;
  const count = modes.length;
  Porffor.c`{
  char *path = porf_node_bytes(${file}, NULL), *dir = porf_node_bytes(${cwd}, NULL);
  const i32 u = (i32)porf_jv_val(${uid}), g = (i32)porf_jv_val(${gid});
  uv_process_options_t o = { 0 };
  o.file = path;
  o.args = (char**)(u64)porf_jv_val(${argv});
  o.env = (char**)(u64)porf_jv_val(${envp});
  o.cwd = *dir ? dir : NULL;
  o.flags = (porf_jv_val(${detached}) ? UV_PROCESS_DETACHED : 0) | (u >= 0 ? UV_PROCESS_SETUID : 0) | (g >= 0 ? UV_PROCESS_SETGID : 0);
  o.uid = u;
  o.gid = g;
  porf_spawn_sync *r = porf_sync_run(&o, (i32)porf_jv_val(${count}), (i32*)porf_node_u8(${modes}), porf_node_u8(${input}), (size_t)porf_jv_val(${inputLength}), porf_jv_val(${timeout}), porf_jv_val(${maxBuffer}), (i32)porf_jv_val(${killSignal}));
  ${run} = (f64)(u64)r;
  ${pid} = r->process.pid;
  ${status} = (f64)r->status;
  ${termSignal} = r->signal;
  ${error} = r->error ? r->error : r->pipe_error;
  free(path);
  free(dir);
}`;
  return { run, pid, status, signal: termSignal, error };
};

const takeOutput = (run, fd, encoding) => {
  let p = 0, n = 0;
  Porffor.c`{
  const porf_sync_pipe *pipe = &((porf_spawn_sync*)(u64)porf_jv_val(${run}))->pipes[(i32)porf_jv_val(${fd})];
  ${p} = (f64)(u64)pipe->data;
  ${n} = pipe->len;
}`;
  if (encoding != null && /^utf-?8$/i.test(encoding)) return adoptString(p, n);
  const buf = Object.setPrototypeOf(adoptBytes(p, n), Buffer.prototype);
  return encoding == null || encoding === 'buffer' ? buf : buf.toString(encoding);
};

const freeRun = run => {
  Porffor.c`{
  porf_spawn_sync *r = (porf_spawn_sync*)(u64)porf_jv_val(${run});
  free(r->pipes);
  free(r);
}`;
};
const spawnError = (syscall, file, code, errno, spawnargs) => Object.assign(new Error(`${syscall} ${file} ${code}`), { errno, code, syscall: `${syscall} ${file}`, path: file, spawnargs });

export const spawnSync = (file, args, options) => {
  options = { maxBuffer: 1024 * 1024, ...normalizeSpawnArguments(file, args, options) };
  validateNumber(options.maxBuffer, 'options.maxBuffer', 0);
  const { stdio, modes } = stdioModes(options.stdio, true);

  let input = options.input || stdio[0]?.input || '';
  if (typeof input === 'string') input = Buffer.from(input, options.encoding === 'buffer' ? 'utf8' : options.encoding);
    else if (!ArrayBuffer.isView(input)) throw errInvalidArgType('options.stdio[0]', [ 'Buffer', 'TypedArray', 'DataView', 'string' ], input);

  const { path, argv: execArgs } = execTarget(options.file, options.args, options.cwd);
  const argv = cStrings(execArgs), envp = cStrings(options.envPairs);
  const { run, pid, status, signal, error } = runSync(
    path, argv, envp, options.cwd ?? '', new Int32Array(modes), new Uint8Array(input.buffer, input.byteOffset, input.byteLength), input.byteLength,
    options.timeout ?? 0, options.maxBuffer, toSignal(options.killSignal ?? 'SIGTERM'), options.detached ? 1 : 0, options.uid ?? -1, options.gid ?? -1
  );
  freeStrings(argv);
  freeStrings(envp);

  const output = pid ? modes.map((mode, fd) => mode === -1 && fd > 0 ? takeOutput(run, fd, options.encoding) : null) : null;
  freeRun(run);
  const result = {
    pid,
    output,
    stdout: output?.[1],
    stderr: output?.[2],
    status: pid && !signal ? status : null,
    signal: signal ? signalName(signal) : null
  };
  if (error) result.error = spawnError('spawnSync', options.file, errnoError(-error, '').code, error, options.args.slice(1));
  return result;
};

const commandFailed = (command, stderr) => new Error(`Command failed: ${command}${stderr?.length ? '\n' + stderr : ''}`);

// stderr is captured but, like node, also shown when stdio isn't given
const checkResult = (result, options, command) => {
  if (options?.stdio === undefined && result.stderr?.length) process.stderr.write(result.stderr);
  const { status, signal, output, pid, stdout, stderr } = result;
  if (result.error) throw Object.assign(result.error, { status, signal, output, pid, stdout, stderr });
  if (status !== 0) throw Object.assign(commandFailed(command, stderr), { status, signal, output, pid, stdout, stderr });
  return stdout;
};

export const execFileSync = (file, args, options) => {
  if (args != null && !Array.isArray(args)) {
    options = args;
    args = [];
  }
  return checkResult(spawnSync(file, args, options), options, [ file, ...(args ?? []) ].join(' '));
};

export const execSync = (command, options) => checkResult(spawnSync(command, { ...options, shell: options?.shell ?? true }), options, command);

export class ChildProcess extends EventEmitter {
  constructor() {
    super();
    this.pid = undefined;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.connected = false;
    this.spawnfile = null;
    this.spawnargs = [];
    this.stdin = null;
    this.stdout = null;
    this.stderr = null;
    this.stdio = [ null, null, null ];
    this._handle = 0;
    this._closesNeeded = 1;
    this._closesGot = 0;
  }

  _maybeClose() {
    if (++this._closesGot === this._closesNeeded) this.emit('close', this.exitCode, this.signalCode);
  }

  _closeWith(emitter, event) {
    this._closesNeeded++;
    emitter.once(event, () => this._maybeClose());
  }

  spawn(options) {
    const { stdio, modes, ipc } = stdioModes(options.stdio);
    const file = options.file, args = options.args ?? [ file ];
    this.spawnfile = file;
    this.spawnargs = args;

    const sockets = modes.map((mode, fd) => mode === -1 ? pipeSocket(fd === 0 ? { readable: false } : fd < 3 ? { writable: false } : {}) : null);
    const channelHandle = ipc === -1 ? 0 : uv.pipeNew(0, 1);
    const handles = modes.map((mode, fd) => mode === -1 ? sockets[fd]._handle : mode === -3 ? channelHandle : mode === -4 ? stdio[fd]._handle : 0);
    const envPairs = options.envPairs ?? [];
    if (ipc !== -1) envPairs.push(`NODE_CHANNEL_FD=${ipc}`, `NODE_CHANNEL_SERIALIZATION_MODE=${options.serialization ?? 'json'}`);

    this._handle = uv.processNew(uv.register((kind, status, data, signal) => {
      if (kind !== uv.EXIT) return;
      this.exitCode = signal ? null : status;
      this.signalCode = signal ? signalName(signal) : null;
      uv.close(this._handle);
      this._handle = 0;
      if (this.stdin) this.stdin.destroy();
      this.emit('exit', this.exitCode, this.signalCode);
      // output nobody reads still drains, so the streams end and 'close' comes
      nextTick(() => {
        for (const stream of this.stdio) if (stream?.readable && stream !== this.stdin && stream.listenerCount('data') === 0 && stream.listenerCount('readable') === 0) stream.resume();
      });
      this._maybeClose();
    }));

    const { path, argv: execArgs } = execTarget(file, args, options.cwd);
    const argv = cStrings(execArgs), envp = cStrings(envPairs);
    const { err, pid } = uv.spawn(this._handle, path, argv, envp, options.cwd ?? '', modes, handles, options.detached ? 1 : 0, options.uid ?? -1, options.gid ?? -1);
    freeStrings(argv);
    freeStrings(envp);

    this.stdio = sockets;
    [ this.stdin, this.stdout, this.stderr ] = sockets;

    if (err) {
      uv.close(this._handle);
      this._handle = 0;
      if (channelHandle) uv.close(channelHandle);
      for (const socket of sockets) {
        if (!socket) continue;
        this._closeWith(socket, 'close');
        socket.push(null);
        socket.destroy();
      }
      this.exitCode = err;
      const code = uv.errName(err);
      nextTick(() => {
        this.emit('error', spawnError('spawn', file, code, err, args.slice(1)));
        this._maybeClose();
      });
      return err;
    }

    this.pid = pid;
    // a stream given as this child's stdio is the child's to read now
    modes.forEach((mode, fd) => {
      const stream = stdio[fd];
      if (mode !== -4 || !stream.readable) return;
      stream.pause();
      uv.readStop(stream._handle);
      stream._reading = false;
      stream._readableState.reading = false;
    });
    sockets.forEach((socket, fd) => {
      if (!socket) return;
      if (fd > 0) this._closeWith(socket, 'close');
      if (fd !== 0) socket._attach(socket._handle, true);
    });
    if (channelHandle) {
      this._closeWith(this, 'disconnect');
      setupChannel(this, channelHandle, options.serialization);
    }
    nextTick(() => this.emit('spawn'));
    return 0;
  }

  kill(signal = 'SIGTERM') {
    const signum = signal === 0 ? 0 : toSignal(signal);
    if (!this._handle) return false;
    const err = uv.processKill(this._handle, signum);
    if (err === 0) {
      this.killed = true;
      return true;
    }
    if (uv.errName(err) !== 'ESRCH') this.emit('error', uv.uvException(err, 'kill'));
    return false;
  }

  ref() {
    if (this._handle) uv.ref(this._handle);
  }

  unref() {
    if (this._handle) uv.unref(this._handle);
  }
}

export const spawn = (file, args, options) => {
  options = normalizeSpawnArguments(file, args, options);
  const killSignal = toSignal(options.killSignal ?? 'SIGTERM');
  const child = new ChildProcess();
  child.spawn(options);

  if (options.timeout > 0) {
    const timer = setTimeout(() => child.kill(killSignal), options.timeout);
    child.once('exit', () => clearTimeout(timer));
    child.once('error', () => clearTimeout(timer));
  }
  const signal = options.signal;
  if (signal) {
    const abort = () => {
      if (child.kill(killSignal)) child.emit('error', abortError(signal.reason));
    };
    if (signal.aborted) nextTick(abort);
    else {
      signal.addEventListener('abort', abort, { once: true });
      child.once('exit', () => signal.removeEventListener('abort', abort));
    }
  }
  return child;
};

export const fork = (modulePath, args, options) => {
  if (isURL(modulePath)) modulePath = fileURLObjectToPath(modulePath);
  if (args != null && !Array.isArray(args)) {
    options = args;
    args = [];
  }
  options = { ...options, shell: false };
  const stdio = options.stdio ?? (options.silent ? 'pipe' : 'inherit');
  options.stdio = typeof stdio === 'string' ? [ stdio, stdio, stdio, 'ipc' ] : stdio;
  return spawn(options.execPath || process.execPath, [ ...(options.execArgv || process.execArgv), modulePath, ...(args ?? []) ], options);
};

export const execFile = (file, args, options, callback) => {
  if (typeof args === 'function') {
    callback = args;
    args = [];
  } else if (args != null && !Array.isArray(args)) {
    callback = options;
    options = args;
    args = [];
  }
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  options = { encoding: 'utf8', maxBuffer: 1024 * 1024, killSignal: 'SIGTERM', ...options };
  validateNumber(options.maxBuffer, 'options.maxBuffer', 0);
  const child = spawn(file, args, { ...options, timeout: 0 });
  const command = options._command ?? [ file, ...(args ?? []) ].join(' ');

  let error = null, exited = false, killed = false;
  const destroyOutput = () => {
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  const kill = () => {
    destroyOutput();
    killed = true;
    child.kill(options.killSignal);
  };
  const timer = options.timeout > 0 ? setTimeout(kill, options.timeout) : null;

  // with an encoding the streams give strings
  const encoding = Buffer.isEncoding(options.encoding) && options.encoding !== 'buffer' ? options.encoding : null;
  const collect = (stream, name) => {
    const chunks = [];
    if (!stream) return chunks;
    if (encoding) stream.setEncoding(encoding);
    let left = options.maxBuffer;
    stream.on('data', chunk => {
      const length = encoding ? Buffer.byteLength(chunk, encoding) : chunk.length;
      if (length > left) {
        chunk = chunk.slice(0, left);
        error = errChildProcessStdioMaxBuffer(name);
        kill();
      }
      left -= length;
      chunks.push(chunk);
    });
    return chunks;
  };
  const stdout = collect(child.stdout, 'stdout'), stderr = collect(child.stderr, 'stderr');

  const finish = (code, signal) => {
    if (exited) return;
    exited = true;
    clearTimeout(timer);
    const out = encoding ? stdout.join('') : Buffer.concat(stdout), err = encoding ? stderr.join('') : Buffer.concat(stderr);
    if (!callback) return;
    if (!error && (code !== 0 || signal !== null)) error = Object.assign(commandFailed(command, err), { code, killed: child.killed || killed, signal });
    if (error) error.cmd = command;
    callback(error, out, err);
  };
  child.on('error', err => {
    error = err;
    destroyOutput();
    finish(null, null);
  });
  child.on('close', finish);
  return child;
};

export const exec = (command, options, callback) => {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  return execFile(command, [], { ...options, shell: typeof options?.shell === 'string' ? options.shell : true, _command: command }, callback);
};

// resolves { stdout, stderr }, the child as the promise's .child
const promisifyExec = fn => (...args) => {
  const { promise, resolve, reject } = Promise.withResolvers();
  promise.child = fn(...args, (err, stdout, stderr) => err ? reject(Object.assign(err, { stdout, stderr })) : resolve({ stdout, stderr }));
  return promise;
};
const customPromisify = Symbol.for('nodejs.util.promisify.custom');
Object.defineProperty(exec, customPromisify, { value: /*@__PURE__*/ promisifyExec(exec) });
Object.defineProperty(execFile, customPromisify, { value: /*@__PURE__*/ promisifyExec(execFile) });

export default { spawnSync, execFileSync, execSync, spawn, execFile, exec, fork, ChildProcess };
