import { AV, U, N, T, F, S, I, D, NAN, NZ, NUM, O, SYM, BIG, UNDEF, STRING, NUMBER, BOOLEAN, LENGTH, join, constOf, isBot, isTyped, int, withFlags, objOf } from '../analyze/value.js';
import { hintOf, turns, regexOf } from '../analyze/natives.js';
import { valueRep, SIZE, CTYPE } from './layout.js';
import { KIND } from './index.js';

const ref = (av, code) => ({ av, rep: 'ref', code, effect: true });
const box = (av, code) => ({ av, rep: 'box', code, effect: true });
const string = code => box(STRING, code);
// left to the library
const NONE = { none: true };
const none = () => { throw NONE; };
const madeAt = (b, i, name) => {
  b.a.at = b.c;
  const c = b.a.arrayAt(i.x.node, name);
  return isTyped(c) && c.cid !== undefined ? c : none();
};
const dbl = (code, av = NUMBER) => ({ av, rep: 'f64', code, effect: true });
const i32 = (code, av = LENGTH) => ({ av, rep: 'i32', code, effect: true });
const bool = code => ({ av: BOOLEAN, rep: 'b', code, effect: true });

const arg = (b, args, k) => args[k] ?? b.em.constV(undefined);
const missing = v => !v || (v.av.f === U && !v.av.o.length);
const position = (b, v) => {
  const x = v ? b.num(v) : b.em.constV(0);
  return x.rep === 'f64' && x.av.f & (D | NAN) ? `d2pos(${x.code})` : b.index(x);
};
const upTo = (b, v, end) => {
  if (missing(v)) return end;
  if (!(v.av.f & U)) return b.f64(v);
  const x = b.temp('u64', b.em.conv(v, 'box'));
  return `(${x} == JV_UNDEFINED_BITS ? ${end} : ${b.f64({ ...v, rep: 'box', code: x })})`;
};
const whole = v => v.rep === 'i32' || v.rep === 'i64' ? `(i64)${v.code}` : null;
const wholes = (b, args, s) => {
  if (missing(args[0])) return null;
  const from = whole(args[0]), to = missing(args[1]) ? `(i64)SLEN(${s})` : whole(args[1]);
  return from !== null && to !== null ? `${from}, ${to}` : null;
};
const arr = (b, t) => {
  const classes = b.arrays(t.av), slot = classes[0].elem, rep = b.em.rep(slot);
  return { classes, slot, rep, code: b.em.conv(t, 'ref'), kind: KIND[rep], elem: classes.reduce((r, x) => join(r, x.elem.av), classes[0].elem.av) };
};

const math1 = { __proto__: null, 'Math.sin': 'sin', 'Math.cos': 'cos', 'Math.tan': 'tan', 'Math.asin': 'asin', 'Math.acos': 'acos', 'Math.atan': 'atan', 'Math.exp': 'exp', 'Math.log': 'log', 'Math.log2': 'log2', 'Math.log10': 'log10', 'Math.cbrt': 'cbrt', 'Math.sinh': 'sinh', 'Math.cosh': 'cosh', 'Math.tanh': 'tanh', 'Math.sqrt': 'js_sqrt' };

const onlyNumber = (b, args) => { const v = arg(b, args, 0); if (v.av.f & ~(NUM | NZ) || v.av.o.length) none(); return v; };
const rounding = (fn, round) => (b, i, t, args) => {
  const x = b.num(arg(b, args, 0));
  if (x.rep !== 'f64') return x;
  const out = new AV(x.av.f & ~D | I | NZ, round(x.av.lo), round(x.av.hi));
  if (!(x.av.f & NAN) && !b.c.nz?.[i.id] && x.av.lo > -(2 ** 52) && x.av.hi < 2 ** 52) {
    const rep = x.av.lo > -(2 ** 31) && x.av.hi < 2 ** 31 - 1 ? 'i32' : 'i64';
    return { av: out, rep, code: `${fn}_${rep}(${x.code})` };
  }
  return dbl(`${fn}_f64(${x.code})`, out);
};

const owns = (b, o, k) => bool(`${b.em.typedHas()}(${b.em.conv(o, 'box')}, ${b.str(k)})`);
const table = {
  __proto__: null,
  'Object.hasOwn': (b, i, t, args) => owns(b, args[0], arg(b, args, 1)),
  'Object.prototype.hasOwnProperty': (b, i, t, args) => owns(b, t, arg(b, args, 0)),
  'Math.floor': rounding('floor', x => Math.floor(x)), 'Math.ceil': rounding('ceil', x => Math.ceil(x)), 'Math.round': rounding('round', x => Math.round(x)), 'Math.trunc': rounding('trunc', x => Math.trunc(x)),
  'Math.abs': (b, i, t, args) => {
    const x = b.num(arg(b, args, 0));
    return x.rep === 'f64' ? dbl(`fabs(${x.code})`) : { av: NUMBER, rep: 'i64', code: `llabs((i64)${x.code})` };
  },
  'Math.pow': (b, i, t, args) => {
    const y = constOf(arg(b, args, 1).av);
    if (y?.v === 0.5) { const x = b.temp('double', b.f64(args[0])); return dbl(`(${x} == -INFINITY ? INFINITY : js_sqrt(${x} + 0.0))`); }
    return dbl(`js_pow(${b.f64(arg(b, args, 0))}, ${b.f64(arg(b, args, 1))})`);
  },
  'Math.atan2': (b, i, t, args) => dbl(`atan2(${b.f64(arg(b, args, 0))}, ${b.f64(arg(b, args, 1))})`),
  'Math.clz32': (b, i, t, args) => { const x = b.temp('u32', `(u32)${b.int32(arg(b, args, 0))}`); return i32(`(${x} ? __builtin_clz(${x}) : 32)`, int(0, 32)); },
  'Math.fround': (b, i, t, args) => dbl(`(double)(float)${b.f64(arg(b, args, 0))}`),
  'Math.imul': (b, i, t, args) => i32(`(int)((u32)${b.int32(arg(b, args, 0))} * (u32)${b.int32(arg(b, args, 1))})`),

  'String.prototype.charCodeAt': (b, i, t, args) => {
    const s = b.str(t), at = position(b, args[0]);
    const c = b.temp('int', `str_code(${s}, ${at})`);
    if (b.fast && b.v.checks.has(i)) {
      b.line(`if (UNLIKELY(${c} < 0)) ${b.exit(i, dbl('NAN', new AV(NAN)))}`);
      return i32(c, int(0, 65535));
    }
    return dbl(`(${c} < 0 ? NAN : (double)${c})`, new AV(I | NAN, 0, 65535));
  },
  'String.prototype.charAt': (b, i, t, args) => string(`str_charAt(${b.str(t)}, ${position(b, args[0])})`),
  'String.prototype.slice': (b, i, t, args) => {
    const s = b.temp('u64', b.str(t));
    const at = wholes(b, args, s);
    if (at) return string(`str_slice_at(${s}, ${at})`);
    return string(`str_slice(${s}, ${missing(args[0]) ? '0' : b.f64(args[0])}, ${upTo(b, args[1], `SLEN(${s})`)})`);
  },
  'String.prototype.indexOf': (b, i, t, args) => {
    const s = b.temp('u64', b.str(t));
    return i32(`str_index(${s}, ${b.str(arg(b, args, 0))}, ${missing(args[1]) ? '0' : `clampi(${b.f64(args[1])}, SLEN(${s}))`})`, int(-1, 2 ** 30));
  },
  'String.prototype.concat': (b, i, t, args) => string(args.reduce((r, x) => `str_cat(${r}, ${b.str(x)})`, b.str(t))),
  'String.fromCharCode': (b, i, t, args) => {
    if (args.length === 1) return string(`str_char((u16)${b.int32(args[0])})`);
    return string(args.reduce((r, x) => `str_cat(${r}, str_char((u16)${b.int32(x)}))`, 'EMPTY_B'));
  },
  'String': (b, i, t, args) => string(!args.length ? 'EMPTY_B' : args[0].av.f & SYM ? none() : b.str(args[0])),
  'Number': (b, i, t, args) => !args.length ? b.em.constV(0) : args[0].av.f & BIG ? none() : b.num(args[0]),
  'Boolean': (b, i, t, args) => bool(args.length ? `(${b.truth(args[0])})` : '0'),
  'parseInt': (b, i, t, args) => dbl(`porf_parse_int(porf_unpack(${b.str(arg(b, args, 0))}), ${missing(args[1]) ? '0' : b.int32(args[1])})`),
  'isNaN': (b, i, t, args) => { const x = b.f64(arg(b, args, 0)); return bool(`isnan(${x})`); },
  'isFinite': (b, i, t, args) => bool(`isfinite(${b.f64(arg(b, args, 0))})`),
  'Number.isNaN': (b, i, t, args) => bool(`isnan(${b.f64(onlyNumber(b, args))})`),
  'Number.isFinite': (b, i, t, args) => bool(`isfinite(${b.f64(onlyNumber(b, args))})`),
  'Number.isInteger': (b, i, t, args) => { const x = b.temp('double', b.f64(onlyNumber(b, args))); return bool(`(isfinite(${x}) && trunc_f64(${x}) == ${x})`); },
  'Number.prototype.toString': (b, i, t, args) => string(missing(args[0]) && !t.av.o.length && !(t.av.f & ~(NUM | NZ)) ? b.str(t) : none()),
  'Array.isArray': (b, i, t, args, isNew, name) => {
    const v = arg(b, args, 0), arrays = b.arrays(v.av);
    if (!v.av.o.some(isTyped) && (v.av.o.length || v.av.f & O)) none();
    const r = b.temp('int', '0');
    b.split(v, o => b.line(`${r} = ${arrays.length === o.av.o.length ? '1' : arrays.map(c => `CID(${o.code}) == ${c.cid}`).join(' || ') || '0'};`), o => { if (o.av.o.length || o.av.f & O) b.genericNative(i, name, t, [ o ], false, x => b.line(`${r} = ${b.em.conv(x, 'b')};`)); });
    return bool(r);
  },
  'Function.prototype.toString': (b, i, t) => {
    if (!t.av.o.every(isTyped)) none();
    const r = b.temp('u64', 'EMPTY_B');
    b.dispatch(t.av.o, b.em.conv(t, 'ref'), c => ({ text: String(c.fn.jsName), v: String(c.fn.jsName) }), name => b.line(`${r} = ${b.em.str(`function ${name}() { [native code] }`)};`));
    return string(r);
  },
  'Object.prototype.toString': (b, i, t, args, isNew, name) => {
    if (!t.av.o.some(isTyped)) none();
    const r = b.temp('u64', 'EMPTY_B'), names = { array: 'Array', func: 'Function', regexp: 'RegExp', object: 'Object' };
    b.split(t, o => b.dispatch(o.av.o, o.code, c => ({ text: c.kind, v: c.kind }), k => b.line(`${r} = ${b.em.str(`[object ${names[k]}]`)};`)), o => b.genericNative(i, name, o, args, isNew, x => b.line(`${r} = ${b.em.conv(x, 'box')};`)));
    return string(r);
  },
  'console.log': (b, i, t, args, isNew, name) => {
    b.genericNative(i, name, b.em.constV(undefined), args.map(x => b.copied(x)), false, () => {});
    return b.em.constV(undefined);
  },

  'Array': (b, i, t, args) => {
    const c = b.av(i).o[0], rep = b.em.rep(c.elem), n = args.length;
    if (n === 1 && args[0].av.f & NUM) {
      if (args[0].av.f & ~(NUM | NZ) || args[0].av.o.length) {
        const x = b.temp('u64', b.em.conv(args[0], 'box')), a = b.temp('u32', `ISNUM(${x}) ? arr_sized(${c.cid}, ${c.size}, ${KIND[rep]}, UD(${x})) : arr_new(${c.cid}, ${c.size}, ${KIND[rep]}, 1, 4)`);
        b.initMore(c, a);
        b.line(`if (!ISNUM(${x})) {`);
        b.store(c.elem, `ELS(${a})`, 8, { av: withFlags(args[0].av, ~(NUM | NZ)), rep: 'box', code: x });
        b.line('}');
        return ref(objOf(c), a);
      }
      const known = constOf(args[0].av)?.v, length = Number.isSafeInteger(known) ? `${known}ll` : whole(args[0]);
      const a = b.temp('u32', length !== null ? `arr_room(${c.cid}, ${c.size}, ${KIND[rep]}, ${length})` : `arr_sized(${c.cid}, ${c.size}, ${KIND[rep]}, ${b.f64(args[0])})`);
      b.initMore(c, a);
      return ref(objOf(c), a);
    }
    return ref(objOf(c), b.typedArray(c, args));
  },
  'Object': (b, i, t, args) => {
    const c = b.av(i).o.find(x => x.key?.startsWith('object '));
    if (!args.length || !args[0].av.o.length) return ref(objOf(c), `${b.em.allocator(c)}()`);
    if (!args[0].av.f) return args[0];
    if (args[0].rep !== 'ref') none();
    const x = b.temp('u32', args[0].code);
    return ref(b.av(i), `(${x} > 1 ? ${x} : ${b.em.allocator(c)}())`);
  },
  'Array.prototype.push': (b, i, t, args) => {
    const a = arr(b, t);
    for (const x of args) b.putelem(a.code, a.classes, `LEN(${a.code})`, x, true);
    return i32(`(int)LEN(${a.code})`);
  },
  'Array.prototype.pop': (b, i, t) => {
    const a = arr(b, t), av = join(a.elem, UNDEF), rep = valueRep(av);
    const n = b.temp('u32', `LEN(${a.code})`), G = b.em.struct(a.slot);
    const at = b.temp('u32', `ELS(${a.code}) + (${n} - 1) * ${SIZE[a.rep]}`);
    const v = b.temp(CTYPE[rep], `${n} ? ${b.em.conv({ av: a.elem, rep: a.rep, code: `M(${G}, ${at}, 8)` }, rep, av)} : ${b.em.conv(b.em.constV(undefined), rep, av)}`);
    b.line(`if (${n}) { LEN(${a.code}) = ${n} - 1;${a.rep === 'i32' || a.rep === 'b' || a.rep === 'i64' ? '' : ` M(${G}, ${at}, 8) = ${b.em.conv(b.em.constV(undefined), a.rep)};`} }`);
    return { av, rep, code: v };
  },
  'Array.prototype.slice': (b, i, t, args) => {
    const a = arr(b, t), c = b.av(i).o[0];
    if (!isTyped(c) || c.cid === undefined) none();
    const r = b.temp('u32', `arr_slice(${a.code}, ${c.cid}, ${c.size}, ${a.kind}, ${missing(args[0]) ? '0' : b.f64(args[0])}, ${upTo(b, args[1], `LEN(${a.code})`)})`);
    b.initMore(c, r);
    return ref(objOf(c), r);
  },
  'Array.prototype.join': (b, i, t, args) => {
    const a = arr(b, t);

    const s = b.temp('u64', 'EMPTY_B'), k = 'x' + b.temps++, sep = missing(args[0]) ? b.em.str(',') : args[0].av.f & U ? (x => b.temp('u64', `${x} == JV_UNDEFINED_BITS ? ${b.em.str(',')} : ${b.str({ ...args[0], rep: 'box', code: x })}`))(b.temp('u64', b.em.conv(args[0], 'box'))) : b.temp('u64', b.str(args[0]));
    if (isBot(a.elem)) return string(s);
    if (a.rep === 'box') b.line(`${s} = arr_join(${a.code}, ${sep});\nif (UNLIKELY(${s} == 0)) { ${s} = EMPTY_B;`);
    const codes = a.elem.o.length > 0, nested = codes || (a.elem.f & O) !== 0;
    if (nested) b.line(`if (porf_join_enter(${a.code})) {`);
    const n = b.temp('u32', `LEN(${a.code})`);
    b.line(`for (u32 ${k} = 0; ${k} < ${n}; ${k}++) {`);
    b.line(`if (${k}) ${s} = str_append(${s}, ${sep});`);
    if (codes) b.line(`if (${k} >= LEN(${a.code})) continue;`);
    const x = b.temp('u64', b.em.conv({ av: a.elem, rep: a.rep, code: `M(${b.em.struct(a.slot)}, ELS(${a.code}), 8 + ${k} * ${SIZE[a.rep]})` }, 'box'));
    b.line(`if (!ISNIL(${x})) ${s} = str_append(${s}, ${a.elem.o.length || a.elem.f & (O | SYM) ? `${b.em.typedStr()}(${x})` : `box_str(${x})`});`);
    b.line('}');
    if (nested) b.line('porf_join_leave(); }');
    if (a.rep === 'box') b.line(`${s} = str_seal(${s}); }`);
    return string(a.rep === 'box' ? s : `str_seal(${s})`);
  },
  'RegExp.prototype.exec': (b, i, t, args) => {
    const s = b.temp('u64', b.str(arg(b, args, 0)));
    return matchResult(b, i, regex(b, t, b.used.has(i)), s);
  },
  'RegExp.prototype.test': (b, i, t, args) => {
    const s = b.temp('u64', b.str(arg(b, args, 0)));
    return bool(match(b, regex(b, t, false), s));
  },
  'String.prototype.match': (b, i, t, args) => {
    const s = b.temp('u64', b.str(t)), re = regex(b, args[0], b.used.has(i), '(?:)');
    if (!re.state) return matchResult(b, i, re, s);
    if (re.global !== '1') none();
    const c = madeAt(b, i, 'matches');
    re.last('0');
    return ref(b.av(i), `rx_all(${re.fn}, ${s}, ${c.cid}, ${c.size}, ${KIND[b.em.rep(c.elem)]})`);
  },
  'String.prototype.search': (b, i, t, args) => i32(`(${regex(b, args[0], false, '(?:)').fn}(${b.str(t)}, 0) ? rx_cap[0] : -1)`, int(-1, 2 ** 30)),
  'String.prototype.replace': (b, i, t, args) => {
    const s = b.temp('u64', b.str(t)), k = constOf(arg(b, args, 1).av), expand = !k || String(k.v).includes('$');
    if (!args[0]?.av.o.length) {
      if (expand) none();
      return string(`str_replace1(${s}, ${b.str(arg(b, args, 0))}, ${b.str(arg(b, args, 1))})`);
    }
    if (expand && args[0].av.o.some(o => b.em.regexps.named(regexOf(o).source, regexOf(o).flags))) none();
    const used = b.used.has(i), re = regex(b, args[0], used && expand, 'undefined');
    if (re.state) re.last('0');
    if (!used) { b.line(`rx_each(${re.fn}, ${s}, ${re.global});`); return b.em.constV(''); }
    return string(`rx_replace(${re.fn}, ${s}, ${b.str(arg(b, args, 1))}, ${re.global}, ${re.groups}, ${expand ? 1 : 0})`);
  },
  'String.prototype.split': (b, i, t, args) => {
    const c = madeAt(b, i, 'split'), s = b.temp('u64', b.str(t)), kind = KIND[b.em.rep(c.elem)];
    const whole = () => b.typedArray(c, [ string(s) ]);
    if (missing(args[0])) return ref(objOf(c), whole());
    if (!args[0].av.o.length) {
      const by = code => `str_split(${s}, ${code}, ${c.cid}, ${c.size})`;
      if (!(args[0].av.f & U)) return ref(objOf(c), by(b.str(args[0])));
      const x = b.temp('u64', b.em.conv(args[0], 'box')), r = b.temp('u32', '0');
      b.line(`if (${x} == JV_UNDEFINED_BITS) {`);
      b.line(`${r} = ${whole()};`);
      b.line(`} else ${r} = ${by(b.str({ av: withFlags(args[0].av, ~U), rep: 'box', code: x }))};`);
      return ref(objOf(c), r);
    }
    const re = regex(b, args[0], true, 'null');
    if (args[0].av.f & U) {
      const r = b.temp('u32', '0');
      b.line(`if (${re.code} == 1) {`);
      b.line(`${r} = ${whole()};`);
      b.line(`} else ${r} = rx_split(${re.fn}, ${s}, ${c.cid}, ${c.size}, ${kind}, ${re.groups});`);
      return ref(objOf(c), r);
    }
    return ref(b.av(i), `rx_split(${re.fn}, ${s}, ${c.cid}, ${c.size}, ${kind}, ${re.groups})`);
  }
};
for (const x of [ 'substring', 'substr' ]) table['String.prototype.' + x] = (b, i, t, args) => {
  const s = b.temp('u64', b.str(t)), at = x === 'substring' && wholes(b, args, s);
  if (at) return string(`str_substring_at(${s}, ${at})`);
  return string(`str_${x}(${s}, ${b.f64(arg(b, args, 0))}, ${upTo(b, args[1], `SLEN(${s})`)})`);
};
table['Array.prototype.toString'] = (b, i, t) => table['Array.prototype.join'](b, i, t, []);

// none: what undefined and null are as a pattern
const regex = (b, v, caps, none_ = null) => {
  const code = b.temp('u32', b.em.conv(v, 'ref')), list = v.av.o;
  if (v.av.f & ~(U | N) || !list.every(isTyped)) none();
  const nil = v.av.f !== 0;
  if (nil && !none_) b.line(`if (UNLIKELY(${code} < 8)) ${b.throwText('TypeError', 'value is not a regular expression')}`);
  const sel = (f, empty) => {
    const all = list.map(f), r = all.every(x => x === all[0]) ? String(all[0]) : list.slice(1).reduce((r, o, k) => `(CID(${code}) == ${o.cid} ? ${all[k + 1]} : ${r})`, all[0]);
    return nil && none_ ? `(UNLIKELY(${code} < 8) ? ${empty} : ${r})` : r;
  };
  const { regexps } = b.em, of = list.map(regexOf);
  const re = {
    code, list,
    fn: sel(o => regexps.compile(regexOf(o).source, regexOf(o).flags, caps), nil && none_ && `(${code} == 1 ? ${regexps.compile(none_, '', caps)} : ${regexps.compile('null', '', caps)})`),
    global: sel(o => regexOf(o).flags.includes('g') ? 1 : 0, 0),
    groups: sel(o => regexps.groups(regexOf(o).source, regexOf(o).flags), nil && none_ && regexps.groups(none_, '')),
    state: of.some(r => /[gy]/.test(r.flags)), mixed: of.some(r => /[gy]/.test(r.flags)) && of.some(r => !/[gy]/.test(r.flags)),
    last(set) {
      const fields = list.filter(o => /[gy]/.test(regexOf(o).flags)).map(o => ({ o, f: b.a.field(o, 'lastIndex') })).filter(x => x.f.stored)
        .map(x => ({ ...x, g: b.layout.group(x.f) }));
      if (set === undefined) {
        const read = ({ f, g }) => b.f64({ av: f.av, rep: b.layout.repOf(g), code: `M(G${g.id}, ${code}, ${g.off})` });
        const r = `clampi(${fields.slice(1).reduce((r, x) => read(x) === r ? r : `(CID(${code}) == ${x.o.cid} ? ${read(x)} : ${r})`, read(fields[0]))}, 0x7FFFFFFF)`;
        return nil && none_ ? `(${code} < 8 ? 0 : ${r})` : r;
      }
      if (nil && none_) b.line(`if (${code} >= 8) {`);
      for (const { o, f, g } of fields) {
        if (list.length > 1) b.line(`if (CID(${code}) == ${o.cid}) {`);
        b.store(f, code, g.off, { av: LENGTH, rep: 'i32', code: set });
        if (list.length > 1) b.line('}');
      }
      if (nil && none_) b.line('}');
    }
  };
  if (re.mixed) none();
  return re;
};
const match = (b, re, s) => {
  if (!re.state) return b.temp('int', `${re.fn}(${s}, 0)`);
  const from = b.temp('u32', re.last()), ok = b.temp('int', `${from} <= SLEN(${s}) && ${re.fn}(${s}, ${from})`);
  re.last(`(${ok} ? rx_cap[1] : 0)`);
  return ok;
};
const matchResult = (b, i, re, s) => {
  const ok = match(b, re, s);
  if (!b.used.has(i)) return b.em.constV(null);
  const c = madeAt(b, i, 'match');
  return ref(b.av(i), `(${ok} ? rx_array(${s}, ${c.cid}, ${c.size}, ${KIND[b.em.rep(c.elem)]}, ${re.groups}) : 0u)`);
};
for (const x in math1) table[x] = (b, i, t, args) => dbl(`${math1[x]}(${b.f64(arg(b, args, 0))})`);
for (const [ name, op ] of [ [ 'Math.max', '>' ], [ 'Math.min', '<' ] ]) table[name] = (b, i, t, args) => {
  if (!args.length) return b.em.constV(name === 'Math.max' ? -Infinity : Infinity);
  const v = args.map(x => b.num(x));
  if (v.every(x => x.rep === 'i32' || x.rep === 'i64')) {
    let r = b.temp('i64', v[0].code);
    for (const x of v.slice(1)) { const y = b.temp('i64', x.code); r = b.temp('i64', `${y} ${op} ${r} ? ${y} : ${r}`); }
    return { av: v.reduce((r, x) => join(r, x.av), v[0].av), rep: 'i64', code: r };
  }
  return dbl(v.slice(1).reduce((r, x) => `js_${name.slice(5)}(${r}, ${b.f64(x)})`, b.f64(v[0])));
};
table['Object.prototype.valueOf'] = (b, i, t) => t;
for (const [ x, f ] of [ [ 'String.prototype.toString', S ], [ 'String.prototype.valueOf', S ], [ 'Number.prototype.valueOf', I | D | NAN | NZ ], [ 'Boolean.prototype.valueOf', T | F ] ]) table[x] = (b, i, t) => t.av.o.length || t.av.f & ~f ? none() : t;
for (const x of [ 'error', 'warn', 'info', 'debug' ]) table['console.' + x] = table['console.log'];

export const emitNative = (b, i, name, thisv, args, isNew) => {
  const f = b.isGeneral(i) && !b.converting || name.startsWith('String.prototype.') && b.odd(thisv) || isNew && !/^(Array|Object)$/.test(name) ? null : table[name];
  const mapped = f ? args.map((x, k) => (x.av.o.length || x.av.f & O) && hintOf(name, k) ? b.primitive(i, x, hintOf(name, k)) : x) : args;
  if (mapped.some(x => isBot(x.av))) { b.line('__builtin_unreachable();'); return b.em.constV(undefined); }
  if (f) {
    try { return f(b, i, thisv, mapped, isNew, name); } catch (e) { if (e !== NONE) throw e; }
    args = mapped;
  }
  let out = b.em.constV(undefined);
  args = args.map(x => x.av.o.some(o => o.kind === 'regexp' && isTyped(o)) ? b.copied(x) : x);
  const avs = args.map(x => x.av);
  if (!isNew) args = args.map((x, k) => {
    const hint = x.av.o.some(isTyped) && turns(name, k, thisv.av, avs);
    if (!hint) return x;
    b.converting = true;
    x = b.primitive(i, x, hint);
    b.converting = false;
    return x;
  });
  b.genericNative(i, name, thisv, args, isNew, r => { out = r; });
  return out;
};
