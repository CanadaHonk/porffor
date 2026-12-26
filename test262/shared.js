// what both runners share: the harness, running C with tcc and judging results
import { execSync, execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';

const stackSoftLimit = () => {
  try {
    const soft = execSync('ulimit -s', { encoding: 'utf8' }).trim();
    return soft === 'unlimited' ? Infinity : parseInt(soft);
  } catch {
    return 0;
  }
};

// 64MB stack like porf native, set once here so workers and tcc -run inherit it
export const raiseStackLimit = () => {
  if (process.platform === 'darwin' && !process.env.PORFFOR_TEST262_ULIMIT && stackSoftLimit() < 65520) {
    const { status, error } = spawnSync('/bin/sh', [ '-c', 'ulimit -s 65520 2>/dev/null; export PORFFOR_TEST262_ULIMIT=1; exec "$0" "$@"', process.execPath, ...process.argv.slice(1) ], { stdio: 'inherit' });
    if (!error) process.exit(status ?? 0);
  }
};

const resolveTccPath = tcc => {
  execFileSync(tcc, [ '-v' ], { stdio: 'ignore' });

  // an absolute path saves a PATH search per spawn
  if (!tcc.includes('/') && !tcc.includes('\\')) {
    try {
      tcc = execSync(`command -v ${tcc}`, { encoding: 'utf8' }).trim() || tcc;
    } catch {}
  }

  return tcc;
};

// the darwin SDK's ucontext needs _XOPEN_SOURCE, _DARWIN_C_SOURCE keeps BSD symbols
const tccArgs = [ '-w', '-lm', ...(process.platform === 'darwin' ? [ '-D_XOPEN_SOURCE=600', '-D_DARWIN_C_SOURCE' ] : []), '-run' ];

export const loadPreludes = test262Path => {
  // preludes come straight from the upstream test262 harness, plus our host globals
  const preludes = { '#host': fs.readFileSync(join(import.meta.dirname, 'harness.js'), 'utf8') };
  const harnessPath = join(test262Path, 'harness');
  const loadHarness = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        loadHarness(fullPath);
        continue;
      }

      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;

      const relPath = fullPath.slice(harnessPath.length + 1).replaceAll('\\', '/');
      if (preludes[relPath] !== undefined) continue;
      preludes[relPath] = fs.readFileSync(fullPath, 'utf8') + '\n';
    }
  };

  if (fs.existsSync(harnessPath)) loadHarness(harnessPath);

  // fast harness: cheaper failure messages, same checks. --pristine-harness opts out
  const pristineHarness = process.argv.includes('--pristine-harness');
  let fastPreludes = preludes;
  if (!pristineHarness) {
    const r = (s, old, neu) => s.split(old).length === 2 ? s.replace(old, neu) : s;
    let a = preludes['assert.js'];

    // strings: plain quote wrap, no JSON machinery
    a = r(a, `return typeof JSON !== "undefined" ? JSON.stringify(value) : '"' + value + '"';`,
      `return '"' + value + '"';`);

    // objects/functions/symbols: static tags, no generic String()/Object.prototype.toString
    a = r(a, `function formatSimpleValue(value) {
  var basic = formatIdentityFreeValue(value);
  if (basic) return basic;
  try {
    return String(value);
  } catch (err) {
    if (err.name === 'TypeError') {
      return Object.prototype.toString.call(value);
    }
    throw err;
  }
}`, `function formatSimpleValue(value) {
  var basic = formatIdentityFreeValue(value);
  if (basic) return basic;
  if (typeof value === 'symbol') return 'Symbol()';
  if (typeof value === 'function') return '[function]';
  return '[object]';
}`);

    // no ToPrimitive of the caught error in the message
    a = r(a, `throw new Test262Error(message + ' (_isSameValue operation threw) ' + error);`,
      `throw new Test262Error(message + ' (_isSameValue operation threw)');`);

    // no constructor.name reads for message wording (the constructor CHECK is untouched)
    a = r(a, `    } else if (thrown.constructor !== expectedErrorConstructor) {
      expectedName = expectedErrorConstructor.name;
      actualName = thrown.constructor.name;
      if (expectedName === actualName) {
        message += 'Expected a ' + expectedName + ' but got a different error constructor with the same name';
      } else {
        message += 'Expected a ' + expectedName + ' but got a ' + actualName;
      }
      throw new Test262Error(message);
    }`, `    } else if (thrown.constructor !== expectedErrorConstructor) {
      message += 'Expected error constructor did not match';
      throw new Test262Error(message);
    }`);
    a = r(a, `  message += 'Expected a ' + expectedErrorConstructor.name + ' to be thrown but no exception was thrown at all';`,
      `  message += 'Expected an error to be thrown but no exception was thrown at all';`);

    // no Array.prototype.map.call + String over elements
    a = r(a, `compareArray.format = function (arrayLike) {
  return "[" + Array.prototype.map.call(arrayLike, String).join(", ") + "]";
};`, `compareArray.format = function (arrayLike) {
  var s = "[";
  for (var i = 0; i < arrayLike.length; i++) s += (i ? ", " : "") + formatSimpleValue(arrayLike[i]);
  return s + "]";
};`);

    fastPreludes = { ...preludes, 'assert.js': a };
  }

  return { preludes, fastPreludes };
};

// system headers parsed once per worker connection, requests fork from inside the parser
const makeZygotePrefix = tcc => {
  if (process.argv.includes('--no-tcc-zygote')) return null;

  const includes = [ ...new Set(fs.readFileSync(join(import.meta.dirname, '../compiler/render.js'), 'utf8').match(/#include <[^>]+>/g) ?? []) ].sort();
  const path = join(os.tmpdir(), `porffor-test262-zygote-${process.pid}.h`);
  fs.writeFileSync(path, includes.join('\n') + '\n');

  const obj = join(os.tmpdir(), `porffor-test262-zygote-${process.pid}.o`);
  const check = spawnSync(tcc, [ ...tccArgs.filter(x => x !== '-run' && x !== '-lm'), '-xc', '-c', path, '-o', obj ], { stdio: 'ignore', timeout: 5000 });
  fs.rmSync(obj, { force: true });
  if (check.status === 0) return path;

  fs.rmSync(path, { force: true });
  return null;
};

export const startTccServer = async timeout => {
  if (process.argv.includes('--no-tcc-server') || process.env.PORFFOR_TEST262_TCC_SERVER === '0') return null;

  const localTcc = join(os.homedir(), 'tcc', 'tcc');
  const given = process.env.PORFFOR_TEST262_TCC ?? process.env.TCC;
  const sock = join(os.tmpdir(), `porffor-test262-tcc-${process.pid}.sock`);
  for (const candidate of given ? [ given ] : [ 'tcc', ...(fs.existsSync(localTcc) ? [ localTcc ] : []) ]) {
    let path;
    try {
      path = resolveTccPath(candidate);
    } catch {
      continue;
    }

    const zygote = makeZygotePrefix(path);
    let stderr = '';
    const server = spawn(path, [ '--run-server', sock, `--timeout-ms=${timeout}`, ...(zygote ? [ `--zygote-prefix=${zygote}` ] : []) ], { stdio: [ 'ignore', 'ignore', 'pipe' ] });
    server.stderr.on('data', x => { if (stderr.length < 4096) stderr += x; });

    const deadline = performance.now() + 2000;
    while (!fs.existsSync(sock) && server.exitCode === null && performance.now() < deadline) await new Promise(res => setTimeout(res, 10));
    if (!fs.existsSync(sock)) {
      server.kill('SIGKILL');
      if (process.argv.includes('--log-tcc-server') && stderr.trim()) console.error(stderr.trim());
      continue;
    }

    let running = true;
    const shutdown = () => {
      if (!running) return;
      running = false;
      try {
        execFileSync(path, [ '--run-client', sock, '--shutdown' ], { stdio: 'ignore', timeout: 1000 });
      } catch {
        server.kill('SIGKILL');
      }
      server.stderr.destroy();
      server.unref();
      fs.rmSync(sock, { force: true });
      if (zygote) fs.rmSync(zygote, { force: true });
    };
    process.once('exit', shutdown);
    process.once('SIGINT', () => {
      shutdown();
      process.exit(130);
    });
    return { path, sock, shutdown };
  }

  return null;
};

// one socket, one in-flight request at a time
const makeTccClient = sock => {
  let socket = null, buf = Buffer.alloc(0), wait = null;

  const reset = err => {
    const w = wait;
    wait = null;
    buf = Buffer.alloc(0);
    socket = null;
    if (w) w.reject(err);
  };

  const pump = () => {
    if (!wait || buf.length < wait.len) return;
    const w = wait;
    const out = buf.subarray(0, w.len);
    buf = buf.subarray(w.len);
    wait = null;
    w.resolve(out);
  };

  const connect = () => new Promise((res, rej) => {
    if (socket && !socket.destroyed) return res(socket);

    const s = net.createConnection(sock);
    let pending = true;
    s.once('connect', () => {
      pending = false;
      socket = s;
      res(s);
    });
    s.once('error', err => {
      if (pending) {
        pending = false;
        rej(err);
      } else {
        reset(err);
      }
    });
    s.once('close', () => reset(new Error('tcc server closed')));
    s.on('data', data => {
      buf = Buffer.concat([ buf, data ]);
      pump();
    });
  });

  const read = len => new Promise((resolve, reject) => {
    wait = { len, resolve, reject };
    pump();
  });

  const pack = args => {
    const bufs = [];
    const head = Buffer.alloc(8);
    head.writeUInt32LE(0x31535154, 0);
    head.writeUInt32LE(args.length, 4);
    bufs.push(head);
    for (const arg of args) {
      const data = Buffer.from(arg);
      const len = Buffer.alloc(4);
      len.writeUInt32LE(data.length, 0);
      bufs.push(len, data);
    }
    return Buffer.concat(bufs);
  };

  return async args => {
    try {
      const s = await connect();
      s.write(pack(args));
      const head = await read(16);
      if (head.readUInt32LE(0) !== 0x31535254) throw new Error('bad tcc server response');
      const status = head.readInt32LE(4);
      const outLen = head.readUInt32LE(8);
      const errLen = head.readUInt32LE(12);
      const stdout = outLen ? (await read(outLen)).toString() : '';
      const stderr = errLen ? (await read(errLen)).toString() : '';
      if (status === -2) return { stdout, stderr, status: null, signal: 'SIGKILL', timedOut: true };
      return { stdout, stderr, status };
    } catch (e) {
      return { stdout: '', stderr: e.message, status: 1, nativeCompileError: true };
    }
  };
};

// async child exec: other slots' children run while this one waits
export const execAsync = (bin, args, timeout) => new Promise(res => {
  execFile(bin, args, {
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024
  }, (e, stdout, stderr) => {
    if (!e) return res({ stdout, stderr: '', status: 0 });
    res({
      stdout: e.stdout ?? stdout ?? '',
      stderr: e.stderr ?? stderr ?? '',
      status: e.status ?? null,
      signal: e.signal,
      timedOut: e.killed === true && e.signal === 'SIGKILL'
    });
  });
});

// tcc -run writes no binary, macos takes ~250ms to first run one
export const makeRunner = (tccServerSock, timeout) => {
  let tcc = process.env.PORFFOR_TEST262_TCC ?? process.env.TCC ?? 'tcc';
  let hasTcc = true;
  try {
    tcc = resolveTccPath(tcc);
  } catch {
    hasTcc = false;
  }
  const cc = (process.env.CC ?? 'cc').split(' ');
  const tccExec = tccServerSock ? makeTccClient(tccServerSock) : null;

  return async (c, bin) => {
    let t = performance.now();
    if (hasTcc) {
      const args = [ ...tccArgs, c ];
      const res = tccExec ? await tccExec(args) : await execAsync(tcc, args, timeout);
      res.execTime = performance.now() - t;
      if (res.status !== 0) res.nativeCompileError ??= /^[^\n]*:\d+: error:|^tcc: error:/m.test(res.stderr);
      return res;
    }

    const comp = await execAsync(cc[0], [ ...cc.slice(1), ...(cc.some(x => x.startsWith('-O')) ? [] : [ '-O0' ]), ...(process.platform === 'darwin' ? [ '-Wl,-stack_size,0x4000000' ] : []), '-w', '-xc', c, '-o', bin, '-lm' ], timeout);
    const compileTime = performance.now() - t;
    if (comp.status !== 0) return { ...comp, stdout: '', nativeCompileError: !comp.timedOut, compileTime };

    t = performance.now();
    const res = await execAsync(bin, [], timeout);
    return { ...res, compileTime, execTime: performance.now() - t };
  };
};

const uncaughtRe = /^Uncaught ([A-Za-z_$][0-9A-Za-z_$]*)(?:: ?(.*))?$/m;

// like a real error by .constructor.name
export const mkError = (name, message, stack, code) => ({ name, message, stack: (stack || `${name}: ${message}`).replace(/:+\s*$/, ''), code, constructor: { name }, toString: () => `${name}: ${message}` });

// error is what the compiler threw, res how its C ran
// result: 0 pass, 2 nativeError, 3 compileError, 4 fail, 5 timeout, 6 runtimeError
export const judge = ({ flags, negative }, error, res) => {
  let stage = 0;
  if (!error) {
    const stderr = res.stderr.trim();
    const uncaught = res.stderr.match(uncaughtRe);
    stage = 1;
    if (res.timedOut) {
      error = mkError('Error', 'script execution timed out', stderr, 'ERR_SCRIPT_EXECUTION_TIMEOUT');
    } else if (res.status === 0) {
      stage = 2;
    } else if (uncaught) {
      error = mkError(uncaught[1], uncaught[2] ?? '', stderr);
    } else if (res.nativeCompileError) {
      // the C compiler rejected the generated C
      stage = 0;
      error = mkError('CompileError', stderr.split('\n')[0], stderr);
    } else {
      error = mkError('RuntimeError', res.signal ? `killed by ${res.signal}` : `exited with code ${res.status}`, stderr);
    }

    if (res.stdout.includes('Test262:AsyncTestFailure')) {
      stage = 1;
      error = mkError('Error', 'Test262 AsyncTestFailure');
    } else if (stage === 2 && flags.async && !res.stdout.includes('Test262:AsyncTestComplete')) {
      stage = 1;
      error = mkError('Error', 'async test never completed');
    }
  }

  let pass = stage === 2;

  if (negative) {
    // parse and resolution errors come from the compiler
    if (negative.type) pass = error?.name === negative.type && (stage === 1) === (negative.phase === 'runtime');
      else pass = !pass;
  }

  if (pass) return { result: 0, error };
  if (stage === 0) return { result: error.name === 'CompileError' ? 2 : 3, error };
  if (stage === 2 || error.name === 'Test262Error') return { result: 4, error };
  return { result: error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 5 : 6, error };
};
