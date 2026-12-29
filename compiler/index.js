import parse from './syntax/parse.js';
import compile from './compile.js';
import render, { STREAM_FUNCS } from './render.js';
import { buildDirOf, hashId } from './modules.js';
import './prefs.js';

const fs = (typeof process?.version !== 'undefined' ? (await import('node:fs')) : undefined);
const path = (typeof process?.version !== 'undefined' ? (await import('node:path')).default : undefined);
const { execSync, spawnSync, spawn } = (typeof process?.version !== 'undefined' ? (await import('node:child_process')) : {});
const uwebsockets = (typeof process?.version !== 'undefined' ? (await import('./deps/uwebsockets.js')) : undefined);
const ada = (typeof process?.version !== 'undefined' ? (await import('./deps/ada.js')) : undefined);

// Porffor.link libs via pkg-config (static archives when asked), headers-only ones just cflags unless -d keeps unused code
export const linkFlags = libs => {
  const cflags = [], ldflags = [];
  const quiet = { encoding: 'utf8', stdio: [ 'ignore', 'pipe', 'ignore' ] };
  for (let spec of libs) {
    const headers = spec.startsWith('headers ');
    if (headers) spec = spec.slice(8);
    // built from source by the native path
    if (spec === 'uws' || spec === 'uws-ssl' || spec === 'ada') continue;
    const [ lib, preferStatic ] = spec.startsWith('static ') ? [ spec.slice(7), true ] : [ spec, false ];
    let flags;
    try {
      flags = execSync(`pkg-config --cflags --libs ${preferStatic ? '--static ' : ''}${lib}`, quiet).trim().split(/\s+/).filter(Boolean);
    } catch {
      console.error(`this program needs ${lib} to build, but pkg-config could not find it\ninstall ${lib} and pkg-config, then try again`);
      process.exit(1);
    }
    if (preferStatic) {
      const dirs = flags.filter(x => x.startsWith('-L')).map(x => x.slice(2));
      flags = flags.map(x => x.startsWith('-l') ? dirs.map(dir => `${dir}/lib${x.slice(2)}.a`).find(archive => fs.existsSync(archive)) ?? x : x);
    }
    for (const x of flags) {
      if (x.startsWith('-I') || x.startsWith('-D')) cflags.push(x);
        else if ((!headers || Prefs.d) && x !== '-lm' && !ldflags.includes(x)) ldflags.push(x);
    }
  }
  return { cflags, ldflags };
};

// null when not in the path
const inPath = command => {
  for (const dir of command.includes('/') ? [ '' ] : (process.env.PATH ?? '').split(':')) {
    const file = path.join(dir, command);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  return null;
};

const formatTime = ms => ms >= 60_000 ? `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms.toFixed(0)}ms`;
const formatSize = bytes => bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)}MB` : `${(bytes / 1000).toFixed(1)}KB`;

const ansi = code => process.stdout.isTTY ? `\u001b[${code}m` : '';

let progressLines = 0, progressInterval;
let spinner = ['-', '\\', '|', '/'], spin = 0;
const progressStart = msg => {
  if (!process.stdout.isTTY) return;

  const log = (extra, after) => {
    const pre = extra ? `${extra}` : spinner[spin++ % 4];
    process.stdout.write(`\r\u001b[2m${' '.repeat(60)}\r${' '.repeat(12 - pre.length)}${pre}  ${msg}${after ?? ''}\u001b[0m`);
  };
  log();

  // selfhosted timers keep the process spinning forever: animate node-hosted only
  if (process.argv0 === 'node') progressInterval = setInterval(log, 100);
};
const progressDone = (msg, start) => {
  if (progressInterval) clearInterval(progressInterval);

  const timeStr = (performance.now() - start).toFixed(0);
  console.log(`${process.stdout.isTTY ? `\r${' '.repeat(60)}\r` : ''}${ansi(2)}${' '.repeat(10 - timeStr.length)}${timeStr}ms${ansi(0)}  ${ansi(92)}${msg}${ansi(0)}`);
  progressLines++;
};
const progressClear = () => {
  if (!process.stdout.isTTY) return;

  if (progressInterval) clearInterval(progressInterval);
  process.stdout.write(`\u001b[${progressLines}F\u001b[0J`);
  progressLines = 0;
};

// builds of one entry share its dir, the lock goes with its last holder
const lockDir = (dir, wait) => {
  const { O_RDWR, O_CREAT, O_NONBLOCK } = fs.constants;
  const linux = process.platform === 'linux';
  // O_EXLOCK is missing from node's constants
  const fd = fs.openSync(`${dir}/.lock`, O_RDWR | O_CREAT | (wait ? 0 : O_NONBLOCK) | (linux ? 0 : 0x20));
  if (linux && spawnSync('flock', [ ...(wait ? [] : [ '-n' ]), '0' ], { stdio: [ fd, 'ignore', 'inherit' ] }).status !== 0) {
    fs.closeSync(fd);
    throw new Error('locking the build directory needs flock (util-linux)');
  }
  return fd;
};
const lockBuild = dir => {
  for (;;) {
    if (fs.mkdirSync(dir, { recursive: true })) removeOldBuilds(path.dirname(dir));
    const fd = lockDir(dir, true);
    // else removed as an old build while waiting
    if (fs.statSync(`${dir}/.lock`, { throwIfNoEntry: false })?.ino === fs.fstatSync(fd).ino) {
      fs.futimesSync(fd, new Date(), new Date());
      return fd;
    }
    fs.closeSync(fd);
  }
};

// drop builds unused for two weeks unless their program still runs
const removeOldBuilds = root => {
  const old = Date.now() - 14 * 24 * 60 * 60 * 1000;
  const isOld = dir => (fs.statSync(`${dir}/.lock`, { throwIfNoEntry: false }) ?? fs.statSync(dir)).mtimeMs < old;
  let running;
  for (const name of fs.readdirSync(root)) {
    const dir = `${root}/${name}`;
    try {
      if (!isOld(dir)) continue;
      running ??= execSync('ps -axo comm=,args=', { encoding: 'utf8', maxBuffer: 1 << 28 });
      if (running.includes(`${dir}/`)) continue;
      const locked = fs.existsSync(`${dir}/.lock`), lock = lockDir(dir, false);
      if (!locked || isOld(dir)) {
        // move it away at once for new builds
        fs.renameSync(dir, `${dir}.old`);
        fs.rmSync(`${dir}.old`, { recursive: true, force: true });
      }
      fs.closeSync(lock);
    } catch {} // in use, or another build is removing it
  }
};

export default (code, module = Prefs.module, opts = {}) => {
  Prefs.module = module;

  let target = Prefs.target ?? 'c';

  let outFile = Prefs.o;
  const logProgress = !Prefs.quiet && (Prefs.profileCompiler || !!outFile);

  if (logProgress) progressStart('parsing...');
  const t0 = performance.now();
  let program = parse(code, opts);
  code = null;
  if (logProgress) progressDone('parsed', t0);

  // --parse-only: stop after parsing
  if (Prefs.parseOnly) return;

  if (logProgress) progressStart('compiling JS...');
  const t1 = performance.now();
  let linked = compile(program);
  program = null;

  if (logProgress) progressDone('compiled JS', t1);


  // module programs build one cached C unit per source: `c -o foo.c` emits one file, `c -o foo` a dir of units
  const cFileOut = !!outFile && /\.(c|cc|cpp|cxx|h|hpp|mm)$/i.test(outFile);
  const outDir = !!outFile && !cFileOut && (target === 'c' || outFile.endsWith('/') || (fs.existsSync(outFile) && fs.statSync(outFile).isDirectory()));
  const split = !!linked.units && (target === 'native' || outDir);
  const linkLibs = linked.linkLibs;
  const big = linked.funcs.length >= STREAM_FUNCS;

  const bufferedWriter = sink => {
    const parts = [];
    let bytes = 0;
    const flush = () => {
      if (parts.length === 0) return;
      sink(parts.length === 1 ? parts[0] : parts.join(''));
      parts.length = 0;
      bytes = 0;
    };
    const write = s => {
      if (!s) return;
      if (s.length >= 262144) {
        flush();
        sink(s);
        return;
      }
      parts.push(s);
      bytes += s.length;
      if (bytes >= 262144) flush();
    };
    return { write, flush };
  };

  // split native builds render inside the compile step
  let cOut = null, tmpDir = null;
  const renderC = sink => {
    if (logProgress) progressStart('rendering C...');
    const t4 = performance.now();
    cOut = render({ ...linked, outside: linkLibs.includes('uws') ? [ uwebsockets.uwsShim ] : [], prefs: { ...linked.prefs, split }, ...sink });
    linked = null;
    // stop the render spinner on every target, or the native path's setInterval spins forever
    if (logProgress) progressDone('rendered C', t4);
    return cOut;
  };
  const renderTo = sink => {
    const out = bufferedWriter(sink);
    renderC({ onWrite: out.write });
    return out;
  };
  const renderFile = file => {
    const fd = fs.openSync(file, 'w');
    let ok = false;
    try {
      renderTo(chunk => fs.writeSync(fd, chunk)).flush();
      ok = true;
    } finally {
      fs.closeSync(fd);
      if (!ok && fs.statSync(file).isFile()) fs.rmSync(file);
    }
  };

  if (split) {
    if (target === 'c') {
      fs.mkdirSync(outFile, { recursive: true });
      renderC({ onFile: x => {
        fs.writeFileSync(`${outFile}/${x.name}`, x.c);
        x.c = null;
      } });
    }
  } else if (target === 'native') {
    tmpDir = fs.mkdtempSync(`${(process.env.TMPDIR ?? '/tmp').replace(/\/$/, '')}/porf-`);
    renderFile(`${tmpDir}/porf.c`);
  } else {
    if (outFile) {
      // replace files once complete, devices cannot be renamed over
      const direct = fs.existsSync(outFile) && !fs.statSync(outFile).isFile();
      const file = direct ? outFile : `${outFile}.${process.pid}`;
      renderFile(file);
      if (!direct) fs.renameSync(file, outFile);
    } else {
      const out = renderTo(chunk => process.stdout.write(chunk));
      out.write('\n');
      out.flush();
    }
  }

  if (target === 'c') {
    if (split) {
      // the uws server shim builds with the units
      if (linkLibs.includes('uws')) fs.writeFileSync(`${outFile}/porf_uws.cpp`, uwebsockets.uwsShim);
    } else if (outFile) {
      if (linkLibs.includes('uws')) fs.writeFileSync(outFile.slice(0, outFile.lastIndexOf('/') + 1) + 'porf_uws.cpp', uwebsockets.uwsShim);
    }

    if (logProgress) {
      const total = performance.now();
      progressClear();
      if (!outFile) return;
      const detail = split ? `${cOut.files.length} files` : formatSize(fs.statSync(outFile).size);
      console.log(`${ansi(2)}[${formatTime(total)}]${ansi(0)} ${ansi(32)}compiled ${globalThis.file} ${ansi(90)}->${ansi(0)} ${ansi(92)}${outFile}${ansi(90)} (${detail})${ansi(0)}`);
    }

    return;
  }

  if (target === 'native') {
    outFile ??= file.split('/').at(-1).split('.')[0];
    const buildDir = buildDirOf(globalThis.file[0] === '/' ? globalThis.file : process.cwd() + '/' + globalThis.file);
    const lock = split || Prefs.run ? lockBuild(buildDir) : null;
    const native = () => {
      // clang where installed unless given: gcc builds are much slower
      const given = Prefs.compiler ?? process.env.CC ?? Prefs.cxx ?? process.env.CXX;
      const clang = given == null && process.platform !== 'darwin' && [ 'clang', 'clang++' ].every(x => inPath(x));
      const [ defaultCc, defaultCxx ] = clang ? [ 'clang', 'clang++' ] : [ 'cc', 'c++' ];
      let compiler = (Prefs.compiler ?? process.env.CC ?? defaultCc).split(' ');
      // c++ libs (uws shim, ada) link with c++, tcc objects can't join them
      const usesAda = linkLibs.includes('ada') || linkLibs.includes('headers ada');
      if ((linkLibs.includes('uws') || usesAda) && compiler[0].endsWith('tcc')) compiler = [ defaultCc ];
      let cxx = (Prefs.cxx ?? process.env.CXX ?? defaultCxx).split(' ');
      if (Prefs.musl) compiler = [ 'zig', 'cc', '-target', 'x86_64-linux-musl' ];
      if (Prefs.musl) cxx = [ 'zig', 'c++', '-target', 'x86_64-linux-musl' ];
      const isTinyCC = compiler[0].endsWith('tcc');
      // cached objects and libs are kept per compiler version
      const versionOf = ([ command, ...args ]) => spawnSync(command, [ ...args, command.endsWith('tcc') ? '-v' : '--version' ], { encoding: 'utf8' }).stdout ?? '';
      const ccVersion = versionOf(compiler), cxxVersion = linkLibs.includes('uws') || usesAda ? versionOf(cxx) : '';
      const isClang = !isTinyCC && /clang|porfcc/.test(ccVersion);
      const realClang = isClang && !/porfcc/.test(compiler[0] + ccVersion);
      // split builds skip lto by default: it costs seconds at every link for ~1% throughput
      if (!Prefs.d && Prefs.flto == null) Prefs.flto = !Prefs.musl && !isTinyCC && !split;

      const compilerArgPrefs = [ 'march', 'flto' ];
      const compilerArgs = isTinyCC && process.platform === 'darwin' ?
        [ '-D_XOPEN_SOURCE=600', '-D_DARWIN_C_SOURCE' ] : [];
      for (const x of compilerArgPrefs) {
        const value = Prefs[x];
        if (value == null || value === false) continue;
        compilerArgs.push(value === true ? `-${x}` : `-${x}=${value}`);
      }
      // clang pgo: --pgo-gen builds write a profile per run (killed servers too), --pgo-use builds from them
      if (Prefs.pgoGen) {
        const dir = Prefs.pgoGen === true ? `${outFile}.pgo` : Prefs.pgoGen;
        fs.mkdirSync(dir, { recursive: true });
        compilerArgs.push(`-fprofile-instr-generate=${fs.realpathSync(dir)}/%c%p.profraw`);
        if (Prefs.pgo) compilerArgs.push(`-DPORF_PGO_PORT_FILE=\\"${fs.realpathSync(dir)}/port\\"`);
      }
      let profileHash = '';
      const cold = new Set(); // functions without any of the code 99.9% of the time is spent in
      if (Prefs.pgoUse) {
        let profile = fs.realpathSync(Prefs.pgoUse);
        const major = ccVersion.match(/version (\d+)/)[1];
        const profdata = process.platform === 'darwin' ? 'xcrun llvm-profdata' : [ 'llvm-profdata', `llvm-profdata-${major}` ].find(x => spawnSync(x, [ '--version' ], { stdio: 'ignore' }).status === 0);
        if (fs.statSync(profile).isDirectory()) {
          execSync(`${profdata} merge -o ${profile}/merged.profdata ${profile}/*.profraw`);
          profile += '/merged.profdata';
        }
        profileHash = hashId(fs.readFileSync(profile, 'latin1'));
        compilerArgs.push(`-fprofile-instr-use=${profile}`, '-Wno-profile-instr-unprofiled', '-Wno-profile-instr-out-of-date');
        const counts = execSync(`${profdata} show --all-functions --counts --detailed-summary ${profile}`, { encoding: 'utf8', maxBuffer: 2 ** 30 });
        const least = +counts.match(/count >= (\d+) account for 99.9%/)[1];
        for (const [ , name, first, rest ] of counts.matchAll(/^  (\w+):\n.*\n.*\n    Function count: (\d+)\n    Block counts: \[(.*)\]/gm))
          if (first < least && rest.split(', ').every(x => x < least)) cold.add(name);
      }
      const toDarwin = process.platform === 'darwin' && !Prefs.musl;
      const linkStripArgs = toDarwin ?
        [ '-Wl,-stack_size,0x4000000', ...(Prefs.d ? [] : [ '-Wl,-dead_strip', '-Wl,-dead_strip_dylibs', '-Wl,-x', '-Wl,-exported_symbol,_main', '-Wl,-no_compact_unwind' ]) ] :
        [ '-Wl,--gc-sections' ];
      const darwinReleaseCompileArgs = toDarwin && !Prefs.d ? [ '-fvisibility=hidden' ] : [];
      const libs = linkFlags(linkLibs);
      // headers-only uses too: unused helpers kept at -O0 still reference it, and the archive links only what is used
      const adaLib = usesAda ? ada.adaBuild(cxx.join(' '), cxxVersion) : null;
      if (adaLib) libs.cflags.push(...adaLib.cflags);
      // tcc cannot read static archives, link their dylibs
      if (isTinyCC) libs.ldflags = libs.ldflags.map(x => x.endsWith('.a') ? `-l${x.split('/').at(-1).slice(3, -2)}` : x);
      const compileOnlyArgs = [
        ...libs.cflags,
        '-fno-exceptions',
        '-fno-unwind-tables', '-fno-asynchronous-unwind-tables',
        '-fno-ident', '-ffunction-sections', '-fdata-sections',
        // c99 inline copies in split units inline as they would in one unit, gcc warns about each
        ...(isClang ? [ '-mllvm', '-inlinehint-threshold=225' ] : [ '-w' ]),
        // js arithmetic rounds every op, no fused multiply-add
        '-ffp-contract=off',
        ...darwinReleaseCompileArgs,
        ...compilerArgs,
        // linux has no continuous mode without it, and only compiles take it
        ...(Prefs.pgoGen && process.platform !== 'darwin' ? [ '-mllvm', '-runtime-counter-relocation' ] : []),
        `-O${Prefs.O ?? 3}`,
        // fields written one by one and read as a pair stall
        ...(realClang ? [ '-mllvm', '-slp-threshold=5' ] : [])
      ];

      // only changed units recompile, all when porf.h, flags, compiler or profile change
      const compileUnits = (files, cc, cxx, first = []) => {
        // the header is read once for all units
        const PCH_UNIT = '#define PORF_SET_ONCE const', pch = realClang ? `${buildDir}/porf_pch.h.pch` : null;
        // polyfill units (Temporal, its tz data, Intl) are rarely hot: size over speed
        const job = 'case "$0" in *.cpp) exec ' + cxx + ' "$0" -o "${0%.cpp}.o";; */porf_temporal.c|*/porf_temporal.*.c|*/porf_tz.c|*/porf_tz.*.c|*/porf_intl.c|*/porf_intl.*.c) exec ' + cc + ' -Oz "$0" -o "${0%.c}.o";; *) ' + (pch ? 'read -r l < "$0"; [ "$l" = "' + PCH_UNIT + '" ] && [ -e "' + pch + '" ] && exec ' + cc + ' -include-pch "' + pch + '" "$0" -o "${0%.c}.o"; ' : '') + 'exec ' + cc + ' "$0" -o "${0%.c}.o";; esac';
        // through a shell like the units, arguments can be quoted
        const precompile = `${cc} -x c-header "${buildDir}/porf_pch.h" -o "${pch}" 2> /dev/null || rm -f "${pch}"`;
        const xargs = 'xargs -0 -r -P ' + (Prefs.j ?? '$(getconf _NPROCESSORS_ONLN)') + ' -n 1 sh -c ';
        const changed = [], added = new Set(), queued = new Set();
        let queue = null;
        // flags or a header changed: drop old objects first, an interrupted build must not leave any
        const update = (path, text) => {
          for (const x of fs.readdirSync(buildDir)) if (x.endsWith('.o') && !queued.has(x)) fs.rmSync(`${buildDir}/${x}`);
          fs.writeFileSync(path, text);
        };
        const stampFile = `${buildDir}/flags`, stamp = [ job, ccVersion, cxxVersion, profileHash ].join('\n');
        if (!fs.existsSync(stampFile) || fs.readFileSync(stampFile, 'utf8') !== stamp) {
          if (pch) fs.rmSync(pch, { force: true });
          update(stampFile, stamp);
        }
        const add = ({ name, c }) => {
          if (cold.size) c = c.replace(/^PORF_CC \w+ (\w+)\(.*\{$/gm, (line, f) => cold.has(f) ? 'PORF_COLD ' + line : line);
          const path = `${buildDir}/${name}`;
          const same = fs.existsSync(path) && fs.readFileSync(path, 'utf8') === c;
          added.add(name);
          if (name.endsWith('.h')) {
            if (!same) update(path, c);
            if (name !== 'porf.h') return;
            const make = pch && (!same || !fs.existsSync(pch));
            if (make) {
              fs.rmSync(pch, { force: true });
              fs.writeFileSync(`${buildDir}/porf_pch.h`, `${PCH_UNIT}\n#include "porf.h"\n`);
            }
            if (queue) queue.start(make);
              else if (make) spawnSync('sh', [ '-c', precompile ], { stdio: 'ignore' });
            return;
          }
          const object = path.replace(/\.c(pp)?$/, '.o');
          queued.add(object.slice(buildDir.length + 1));
          if (!same || !fs.existsSync(object)) {
            fs.rmSync(object, { force: true });
            if (!same) fs.writeFileSync(path, c);
            changed.push({ path, size: c.length });
            queue?.push(path);
          }
        };

        // one fifo feeds xargs without blocking the render, the other returns its exit status
        if (typeof files === 'function' && spawn && process.platform !== 'win32') {
          const { O_RDONLY, O_WRONLY, O_NONBLOCK } = fs.constants;
          const paths = [ `${buildDir}/.queue-${process.pid}`, `${buildDir}/.status-${process.pid}` ];
          const [ queuePath, statusPath ] = paths;
          const removeFifos = () => { for (const x of paths) fs.rmSync(x, { force: true }); };
          removeFifos();
          if (spawnSync('mkfifo', paths).status === 0) {
            const early = fs.openSync(statusPath, O_RDONLY | O_NONBLOCK);
            // queued jobs do nothing once the queue is removed
            spawn('sh', [ '-c', `exec 3> "$1" < "$0"; read -r header; if [ -n "$header" ]; then ${precompile}; fi 3>&- < /dev/null; ${xargs}'[ -e "$PORF_QUEUE" ] || exit 0; ${job}' 3>&-; echo $? >&3`, queuePath, statusPath ],
              { stdio: [ 'ignore', 'inherit', 'inherit', 'ignore', lock ], env: { ...process.env, PORF_QUEUE: queuePath } });
            // blocks until sh opens both
            const blocking = fs.openSync(queuePath, 'w'), fd = fs.openSync(queuePath, O_WRONLY | O_NONBLOCK), status = fs.openSync(statusPath, 'r');
            fs.closeSync(early);

            const pending = [];
            let started = false;
            // EPIPE: xargs exited early
            const send = fd => {
              try {
                for (; pending.length > 0; pending.shift()) fs.writeSync(fd, pending[0]);
              } catch (e) {
                if (e.code !== 'EPIPE' && e.code !== 'EAGAIN') throw e;
              }
            };
            const closeQueue = () => { for (const x of [ fd, blocking ]) fs.closeSync(x); };
            queue = {
              start: header => {
                fs.writeSync(blocking, header ? 'make\n' : '\n');
                started = true;
                send(fd);
              },
              push: path => {
                pending.push(path + '\0');
                if (started) send(fd);
              },
              finish: () => {
                send(blocking);
                closeQueue();
                const code = fs.readFileSync(status, 'utf8').trim();
                fs.closeSync(status);
                removeFifos();
                if (code !== '0') throw new Error(`compiling units failed (xargs exit ${code})`);
              },
              abort: () => {
                removeFifos();
                closeQueue();
                fs.closeSync(status);
              }
            };
          }
        }

        let all;
        try {
          for (const x of first) add(x);
          // headers first (they drop objects), then biggest first
          all = typeof files === 'function' ? files(queue ? add : undefined) : files;
          const rest = all.filter(x => !added.has(x.name));
          for (const x of rest) if (x.name.endsWith('.h')) add(x);
          // what takes the longest first
          const cost = x => x.name === 'porf_main.0.c' || x.name === 'porf_main.c' ? Math.min(x.c.length, 262144) : x.c.length * (/^porf_(matchers|runtime)/.test(x.name) ? 4 : 1);
          for (const x of rest.filter(x => !x.name.endsWith('.h')).sort((a, b) => cost(b) - cost(a))) add(x);
        } catch (e) {
          queue?.abort();
          throw e;
        }

        // link in file order, not compile order
        const units = [ ...first, ...all ].filter(x => !x.name.endsWith('.h')).map(x => x.name.replace(/\.c(pp)?$/, ''));
        const objects = units.map(x => `${buildDir}/${x}.o`);
        // units of modules no longer linked
        const linked = new Set(units);
        for (const x of fs.readdirSync(buildDir)) if (/\.(c|cpp|o)$/.test(x) && !linked.has(x.replace(/\.\w+$/, ''))) fs.rmSync(`${buildDir}/${x}`);
        if (logProgress) progressStart(`compiling ${changed.length}/${objects.length} units (using ${cc.split(' ')[0]})...`);
        const t5 = performance.now();
        if (queue) queue.finish();
          else if (changed.length > 0) {
            // biggest first, so no long unit starts last
            changed.sort((a, b) => b.size - a.size);
            execSync(`${xargs}'${job}'`, { input: changed.map(x => x.path).join('\0'), stdio: [ 'pipe', 'inherit', 'inherit', lock ] });
          }
        if (logProgress) progressDone(`compiled ${changed.length}/${objects.length} units (using ${cc.split(' ')[0]})`, t5);
        // thousands of object paths overflow the linker's arguments
        fs.writeFileSync(`${buildDir}/objects`, objects.map(x => JSON.stringify(x)).join('\n'));
        return [ `@${buildDir}/objects` ];
      };
      const ccUnits = [ ...compiler, '-c', ...compileOnlyArgs ].join(' ');

      // uws shim is c++: compiled with the units, linked with c++
      const uws = linkLibs.includes('uws') ? uwebsockets.uwsBuild(compiler.join(' '), cxx.join(' '), libs.cflags, linkLibs.includes('uws-ssl'), ccVersion + cxxVersion) : null;
      const linker = uws || adaLib ? cxx : compiler;
      // apple clang's outliner overwrites an argument with the return address in it
      const cxxUnits = uws ? [ ...cxx, '-c', ...uws.cxxflags, ...compileOnlyArgs, ...(isClang && process.arch === 'arm64' ? [ '-mno-outline' ] : []) ].join(' ') : ccUnits;
      // the shim is the same for every program, cached per compiler and flags
      const shimObj = uws ? path.join(path.dirname(uws.archive), `porf_uws-${hashId([ cxxUnits, cxxVersion, uws.unit.c ].join('\n'))}.o`) : null;
      const shimCached = !!shimObj && fs.existsSync(shimObj);
      const objects = split ? compileUnits(cOut ? cOut.files : add => renderC(add && big && { onFile: x => {
        add(x);
        // only pgo's second build reads it back
        const file = `${buildDir}/${x.name}`;
        Object.defineProperty(x, 'c', { get: () => fs.readFileSync(file, 'utf8') });
      } }).files, ccUnits, cxxUnits, uws && !shimCached ? [ uws.unit ] : []) : null;
      if (objects && uws) {
        if (!shimCached) {
          const tmp = `${shimObj}.${process.pid}`;
          fs.copyFileSync(`${buildDir}/porf_uws.o`, tmp);
          fs.renameSync(tmp, shimObj);
        } else {
          const list = fs.readFileSync(`${buildDir}/objects`, 'utf8').split('\n').filter(x => !x.includes('/porf_uws.o'));
          list.push(JSON.stringify(shimObj));
          fs.writeFileSync(`${buildDir}/objects`, list.join('\n'));
        }
      }
      // keep the last binary if nothing changed, macos vets new ones on first run
      const mtime = x => fs.statSync(x).mtimeMs;
      if (Prefs.run && objects && fs.existsSync(outFile) && !fs.readdirSync(buildDir).some(x => (x === 'flags' || x.endsWith('.o')) && mtime(`${buildDir}/${x}`) >= mtime(outFile))) {
        if (logProgress) progressClear();
        return;
      }
      const linkFile = Prefs.run ? `${outFile}.${process.pid}` : outFile;
      const args = [
        ...linker,
        ...(Prefs.musl ? [ '-static' ] : []),
        ...(objects ?? [ `${tmpDir}/porf.c`, ...compileOnlyArgs ]),
        '-o', linkFile, // set path for output
        ...(uws ? [ uws.archive ] : []),
        ...(adaLib ? [ adaLib.archive ] : []),
        '-lm', // link math.h
        ...libs.ldflags,
        ...(objects ? [ ...compilerArgs, `-O${Prefs.O ?? 3}` ] : []),
        ...(isTinyCC ? [] : linkStripArgs)
      ];

      if (Prefs.s) args.push('-s');
      // bfd takes seconds on big apps, lld cannot read gcc's lto objects
      if (Prefs.lld !== false && (isClang || !Prefs.flto) && process.platform === 'linux' && !Prefs.musl && !isTinyCC && !args.some(x => x.startsWith('-fuse-ld'))) {
        // asking compilers for paths takes longer than linking a small program
        const own = inPath(linker[0]);
        if (isClang && own && fs.existsSync(path.join(path.dirname(fs.realpathSync(own)), 'ld.lld')) || inPath('ld.lld') ||
          spawnSync(linker[0], [ '-fuse-ld=lld', '-Wl,--version', '-o', '/dev/null' ], { stdio: 'ignore' }).status === 0) args.push('-fuse-ld=lld');
      }

      if (logProgress) progressStart(`${objects ? 'linking' : 'compiling C to'} native (using ${linker[0]})...`);
      const t5 = performance.now();

      const link = spawnSync(args[0], args.slice(1), {
        stdio: [ 'ignore', 'inherit', 'inherit' ]
      });
      if (link.error) throw link.error;
      if (link.status !== 0) throw new Error(`${linker[0]} failed (${link.signal ?? `exit ${link.status}`})`);
      if (Prefs.run) fs.renameSync(linkFile, outFile);

      if (logProgress) progressDone(`${objects ? 'linked' : 'compiled C to'} native (using ${linker[0]})`, t5);

      if (logProgress) {
        const total = performance.now();
        progressClear();
        if (!Prefs.run) console.log(`${ansi(2)}[${formatTime(total)}]${ansi(0)} ${ansi(32)}compiled ${globalThis.file} ${ansi(90)}->${ansi(0)} ${ansi(92)}${outFile}${ansi(90)} (${formatSize(fs.statSync(outFile).size)})${ansi(0)}`);
      }
    };

    try {
      // --pgo: instrumented build, train on a run (servers load / or given paths), rebuild with its profile
      if (Prefs.pgo) {
        const dir = fs.mkdtempSync(`${(process.env.TMPDIR ?? '/tmp').replace(/\/$/, '')}/porf-pgo-`);
        Prefs.pgoGen = dir;
        native();
        if (logProgress) progressStart('training (pgo)...');
        const t6 = performance.now();
        pgoTrain(fs.realpathSync(outFile), `${dir}/port`, Prefs.pgo === true ? '/' : Prefs.pgo);
        if (logProgress) progressDone('trained (pgo)', t6);
        Prefs.pgoGen = null;
        Prefs.pgoUse = dir;
        native();
        fs.rmSync(dir, { recursive: true, force: true });
      } else native();
    } finally {
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
      if (lock != null) fs.closeSync(lock);
    }

    return;
  }
};

const pgoTrain = (bin, portFile, paths) => spawnSync(process.execPath, [ '-e', `
const [ bin, portFile, paths ] = process.argv.slice(1);
const fs = require('fs');
const child = require('child_process').spawn(bin, [], { stdio: 'ignore', env: { ...process.env, PORT: '0' } });
let exited = false;
child.on('exit', () => exited = true);
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  for (const end = Date.now() + 30000; !exited && !fs.existsSync(portFile) && Date.now() < end;) await sleep(20);
  if (!exited && fs.existsSync(portFile)) {
    const base = 'http://127.0.0.1:' + fs.readFileSync(portFile, 'utf8');
    const urls = paths.split(',').map(x => base + x);
    const end = Date.now() + 5000;
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (!exited && Date.now() < end) await fetch(urls[next++ % urls.length]).then(r => r.arrayBuffer()).catch(() => sleep(20));
    }));
  }
  if (!exited) child.kill('SIGKILL');
})();`, bin, portFile, paths ], { stdio: 'inherit' });
