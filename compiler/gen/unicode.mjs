// usage: bun compiler/gen/unicode.mjs (bun ships newer unicode than node)
// writes builtins/regexp_unicode.ts and parser/unicode.js
import fs from 'node:fs';
import { scriptNames } from '../parser/unicode-scripts.js';

// must match the running engine (emoji sequence files are fetched for it)
const UNICODE_VERSION = '17.0.0';

const MAX = 0x110000;

const varint = (arr, n) => { // 7-bit groups, little end first, high bit = continue
  while (n > 127) { arr.push((n & 127) | 128); n >>>= 7; }
  arr.push(n);
};
const zigzag = n => n < 0 ? (-n * 2 - 1) : n * 2;

const normalize = ranges => { // sort + merge adjacent/overlapping
  ranges.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [s, e] of ranges) {
    if (out.length && s <= out[out.length - 1][1] + 1) out[out.length - 1][1] = Math.max(e, out[out.length - 1][1]);
    else out.push([s, e]);
  }
  return out;
};

const xorRangesSimple = (a, b) => { // symmetric difference (one-off, bitset is fine)
  const bits = new Uint8Array(MAX);
  for (const [s, e] of a) for (let i = s; i <= e; i++) bits[i] ^= 1;
  for (const [s, e] of b) for (let i = s; i <= e; i++) bits[i] ^= 1;
  const out = [];
  let start = -1;
  for (let i = 0; i < MAX; i++) {
    if (bits[i] && start === -1) start = i;
    if (!bits[i] && start !== -1) { out.push([start, i - 1]); start = -1; }
  }
  if (start !== -1) out.push([start, MAX - 1]);
  return out;
};

// scan a \p property via node's regex engine

const chunkStrs = new Map();
const scanProp = expr => {
  const re = new RegExp(`\\p{${expr}}`, 'gu');
  const reSingle = new RegExp(`\\p{${expr}}`, 'u');
  const ranges = [];
  let rs = -1, rePrev = -2;
  const push = cp => {
    if (cp === rePrev + 1) { rePrev = cp; return; }
    if (rs !== -1) ranges.push([rs, rePrev]);
    rs = cp; rePrev = cp;
  };

  const CHUNK = 0x8000;
  for (let base = 0; base < MAX; base += CHUNK) {
    const end = Math.min(base + CHUNK, MAX);
    // surrogate cps tested individually to avoid pair-merging artifacts in the chunk string
    for (let cp = Math.max(base, 0xD800); cp < Math.min(end, 0xE000); cp++) {
      if (reSingle.test(String.fromCodePoint(cp))) push(cp);
    }
    let str = chunkStrs.get(base);
    if (str == null) {
      str = '';
      for (let cp = base; cp < end; cp++) {
        if (cp >= 0xD800 && cp <= 0xDFFF) continue;
        str += String.fromCodePoint(cp);
      }
      chunkStrs.set(base, str);
    }
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(str))) push(str.codePointAt(m.index));
  }
  if (rs !== -1) ranges.push([rs, rePrev]);
  return normalize(ranges);
};

const GC = ['Lu','Ll','Lt','Lm','Lo','Mn','Mc','Me','Nd','Nl','No','Pc','Pd','Ps','Pe','Pi','Pf','Po','Sm','Sc','Sk','So','Zs','Zl','Zp','Cc','Cf','Co','Cs','Cn'];
console.error('scanning general categories...');
const gcOf = new Uint8Array(MAX).fill(GC.indexOf('Cn'));
for (let i = 0; i < GC.length; i++) {
  if (GC[i] === 'Cn') continue;
  for (const [s, e] of scanProp(`General_Category=${GC[i]}`)) gcOf.fill(i, s, e + 1);
}

// blob is run count, then varint length + gc index per run
const gcBytes = [];
{
  const runs = [];
  let runStart = 0;
  for (let i = 1; i <= MAX; i++) {
    if (i === MAX || gcOf[i] !== gcOf[runStart]) { runs.push([i - runStart, gcOf[runStart]]); runStart = i; }
  }
  varint(gcBytes, runs.length);
  for (const [len, gc] of runs) { varint(gcBytes, len); gcBytes.push(gc); }
  console.error(`gc: ${runs.length} runs, ${gcBytes.length} bytes`);
}

const gcMaskRanges = mask => {
  const out = [];
  let start = -1;
  for (let i = 0; i < MAX; i++) {
    const inSet = (mask & (1 << gcOf[i])) !== 0;
    if (inSet && start === -1) start = i;
    if (!inSet && start !== -1) { out.push([start, i - 1]); start = -1; }
  }
  if (start !== -1) out.push([start, MAX - 1]);
  return out;
};

const maskOf = names => names.reduce((m, n) => m | (1 << GC.indexOf(n)), 0);
const M = {
  L: maskOf(['Lu','Ll','Lt','Lm','Lo']),
  LC: maskOf(['Lu','Ll','Lt']),
  M: maskOf(['Mn','Mc','Me']),
  N: maskOf(['Nd','Nl','No']),
  P: maskOf(['Pc','Pd','Ps','Pe','Pi','Pf','Po']),
  S: maskOf(['Sm','Sc','Sk','So']),
  Z: maskOf(['Zs','Zl','Zp']),
  C: maskOf(['Cc','Cf','Co','Cs','Cn']),
};

// [canonical name, base gc mask (xor-encoded against), aliases...]
const BINPROPS = [
  ['ASCII', 0],
  ['ASCII_Hex_Digit', 0, 'AHex'],
  ['Alphabetic', M.L | maskOf(['Nl']), 'Alpha'],
  ['Any', 0],
  ['Assigned', 0x3fffffff ^ (1 << GC.indexOf('Cn'))],
  ['Bidi_Control', 0, 'Bidi_C'],
  ['Bidi_Mirrored', 0, 'Bidi_M'],
  ['Case_Ignorable', maskOf(['Mn','Me','Cf','Lm','Sk']), 'CI'],
  ['Cased', M.LC],
  ['Changes_When_Casefolded', maskOf(['Lu','Lt']), 'CWCF'],
  ['Changes_When_Casemapped', M.LC, 'CWCM'],
  ['Changes_When_Lowercased', maskOf(['Lu']), 'CWL'],
  ['Changes_When_NFKC_Casefolded', maskOf(['Lu','Lt']), 'CWKCF'],
  ['Changes_When_Titlecased', maskOf(['Ll']), 'CWT'],
  ['Changes_When_Uppercased', maskOf(['Ll']), 'CWU'],
  ['Dash', 0],
  ['Default_Ignorable_Code_Point', 0, 'DI'],
  ['Deprecated', 0, 'Dep'],
  ['Diacritic', maskOf(['Lm','Sk']), 'Dia'],
  ['Emoji', 0],
  ['Emoji_Component', 0, 'EComp'],
  ['Emoji_Modifier', 0, 'EMod'],
  ['Emoji_Modifier_Base', 0, 'EBase'],
  ['Emoji_Presentation', 0, 'EPres'],
  ['Extended_Pictographic', 0, 'ExtPict'],
  ['Extender', 0, 'Ext'],
  ['Grapheme_Base', 0x3fffffff ^ maskOf(['Cc','Cf','Co','Cs','Cn','Zl','Zp','Mn','Me']), 'Gr_Base'],
  ['Grapheme_Extend', maskOf(['Mn','Me']), 'Gr_Ext'],
  ['Hex_Digit', 0, 'Hex'],
  ['IDS_Binary_Operator', 0, 'IDSB'],
  ['IDS_Trinary_Operator', 0, 'IDST'],
  ['ID_Continue', M.L | maskOf(['Nl','Mn','Mc','Nd','Pc']), 'IDC'],
  ['ID_Start', M.L | maskOf(['Nl']), 'IDS'],
  ['Ideographic', 0, 'Ideo'],
  ['Join_Control', 0, 'Join_C'],
  ['Logical_Order_Exception', 0, 'LOE'],
  ['Lowercase', maskOf(['Ll']), 'Lower'],
  ['Math', maskOf(['Sm'])],
  ['Noncharacter_Code_Point', 0, 'NChar'],
  ['Pattern_Syntax', 0, 'Pat_Syn'],
  ['Pattern_White_Space', 0, 'Pat_WS'],
  ['Quotation_Mark', 0, 'QMark'],
  ['Radical', 0],
  ['Regional_Indicator', 0, 'RI'],
  ['Sentence_Terminal', 0, 'STerm'],
  ['Soft_Dotted', 0, 'SD'],
  ['Terminal_Punctuation', 0, 'Term'],
  ['Unified_Ideograph', 0, 'UIdeo'],
  ['Uppercase', maskOf(['Lu']), 'Upper'],
  ['Variation_Selector', 0, 'VS'],
  ['White_Space', 0, 'space', 'WSpace'],
  ['XID_Continue', M.L | maskOf(['Nl','Mn','Mc','Nd','Pc']), 'XIDC'],
  ['XID_Start', M.L | maskOf(['Nl']), 'XIDS'],
];

console.error('scanning binary properties...');
const propBytes = [];
const propOffsets = [];
for (const [name, baseMask] of BINPROPS) {
  propOffsets.push(propBytes.length);
  let ranges;
  if (name === 'Any') ranges = [[0, MAX - 1]];
  else if (name === 'ASCII') ranges = [[0, 0x7F]];
  else if (name === 'Assigned') ranges = xorRangesSimple(gcMaskRanges(1 << GC.indexOf('Cn')), [[0, MAX - 1]]);
  else ranges = scanProp(name);

  const xr = baseMask ? xorRangesSimple(ranges, gcMaskRanges(baseMask)) : ranges;
  varint(propBytes, baseMask);
  varint(propBytes, xr.length);
  let last = 0;
  for (const [s, e] of xr) { varint(propBytes, s - last); varint(propBytes, e - s); last = e + 1; }
  console.error(`  ${name}: ${xr.length} xor-ranges`);
}
propOffsets.push(propBytes.length);
console.error(`binary props total: ${propBytes.length} bytes`);


console.error('building iu fold classes...');
// u/v + i canonicalize (22.2.2.7.3): CaseFolding.txt C+S classes, represented by their smallest member
const foldRep = new Map(); // cp -> canonical rep (min of ui-equivalence class)
{
  const text = await (await fetch(`https://www.unicode.org/Public/${UNICODE_VERSION}/ucd/CaseFolding.txt`)).text();
  const classes = new Map();
  for (const line of text.split('\n')) {
    const m = line.match(/^([0-9A-F]+); ([CS]); ([0-9A-F]+);/);
    if (!m) continue;
    const cp = parseInt(m[1], 16), to = parseInt(m[3], 16);
    if (!classes.has(to)) classes.set(to, new Set([ to ]));
    classes.get(to).add(cp);
  }
  for (const cls of classes.values()) {
    const g = [...cls].sort((a, b) => a - b);
    for (const c of g) if (c !== g[0]) foldRep.set(c, g[0]);
  }
  console.error(`iu fold: ${foldRep.size} mapped cps`);
}

// non-u canonicalize (spec 22.2.2.9): toUpperCase, single-unit results only, no ascii <- non-ascii
const canonNonU = new Map();
for (let ch = 0; ch < 0x10000; ch++) {
  const u = String.fromCharCode(ch).toUpperCase();
  if (u.length !== 1) continue;
  const cu = u.charCodeAt(0);
  if (ch >= 128 && cu < 128) continue;
  if (cu !== ch) canonNonU.set(ch, cu);
}
console.error(`non-u canon: ${canonNonU.size} mapped units`);

// map encoded as varint runs of (gap from last start, count*2 + stride-1, zigzag delta)
const encodeMap = map => {
  const keys = [...map.keys()].sort((a, b) => a - b);
  const runs = [];
  for (const cp of keys) {
    const delta = map.get(cp) - cp;
    const last = runs[runs.length - 1];
    if (last && delta === last.delta) {
      if (last.count === 1) {
        const stride = cp - last.start;
        if (stride === 1 || stride === 2) { last.stride = stride; last.count = 2; continue; }
      } else if (cp === last.start + last.count * last.stride) { last.count++; continue; }
    }
    runs.push({ start: cp, count: 1, stride: 1, delta });
  }
  const bytes = [];
  varint(bytes, runs.length);
  let lastStart = 0;
  for (const r of runs) {
    varint(bytes, r.start - lastStart);
    varint(bytes, r.count * 2 + (r.stride - 1));
    varint(bytes, zigzag(r.delta));
    lastStart = r.start;
  }
  return { bytes, runs: runs.length };
};

const foldEnc = encodeMap(foldRep);
const canonEnc = encodeMap(canonNonU);
console.error(`iu fold: ${foldEnc.runs} runs, ${foldEnc.bytes.length} bytes; non-u canon: ${canonEnc.runs} runs, ${canonEnc.bytes.length} bytes`);

// non-ascii case mappings, multi-cp ones marked by SPECIAL_DELTA and listed apart: cps, then mappings 3 units each
const SPECIAL_DELTA = 0x110000;
const caseMap = upper => {
  const map = new Map(), specials = [];
  for (let cp = 0x80; cp < MAX; cp++) {
    if (cp >= 0xD800 && cp <= 0xDFFF) continue;
    const s = String.fromCodePoint(cp);
    const mapped = [ ...(upper ? s.toUpperCase() : s.toLowerCase()) ].map(x => x.codePointAt(0));
    if (mapped.length !== 1) {
      map.set(cp, cp + SPECIAL_DELTA);
      specials.push([ cp, mapped ]);
    } else if (mapped[0] !== cp) map.set(cp, mapped[0]);
  }
  const specialStr = specials.map(x => String.fromCharCode(x[0])).join('') + specials.map(x => String.fromCodePoint(...x[1]).padEnd(3, '\0')).join('');
  return { ...encodeMap(map), specials: specialStr };
};
const upperEnc = caseMap(true);
const lowerEnc = caseMap(false);
console.error(`upper: ${upperEnc.runs} runs, ${upperEnc.bytes.length} + ${upperEnc.specials.length} bytes; lower: ${lowerEnc.runs} runs, ${lowerEnc.bytes.length} + ${lowerEnc.specials.length} bytes`);

// final sigma context: varint count, then (gap, length) ranges
const encodeRanges = ranges => {
  const bytes = [];
  varint(bytes, ranges.length);
  let last = 0;
  for (const [s, e] of ranges) { varint(bytes, s - last); varint(bytes, e - s); last = e + 1; }
  return bytes;
};
const casedBytes = encodeRanges(scanProp('Cased'));
const caseIgnorableBytes = encodeRanges(scanProp('Case_Ignorable'));

// Hrkt is valid but has no cps
const SCRIPTS = scriptNames.split(';').map(x => x.split(','));

console.error('scanning scripts...');
const scOf = new Uint8Array(MAX).fill(255);
const scxOf = new Map();
for (let i = 0; i < SCRIPTS.length; i++) {
  if (SCRIPTS[i][0] === 'Hrkt') continue;
  for (const [s, e] of scanProp(`Script=${SCRIPTS[i][0]}`)) scOf.fill(i, s, e + 1);
  for (const [s, e] of scanProp(`Script_Extensions=${SCRIPTS[i][0]}`)) {
    for (let cp = s; cp <= e; cp++) {
      if (!scxOf.has(cp)) scxOf.set(cp, []);
      scxOf.get(cp).push(i);
    }
  }
}
if (scOf.includes(255)) throw new Error('cp without script');

// sc blob: run count, then varint length + script index per run
const scBytes = [];
{
  const runs = [];
  let runStart = 0;
  for (let i = 1; i <= MAX; i++) {
    if (i === MAX || scOf[i] !== scOf[runStart]) { runs.push([i - runStart, scOf[runStart]]); runStart = i; }
  }
  varint(scBytes, runs.length);
  for (const [len, sc] of runs) { varint(scBytes, len); scBytes.push(sc); }
  console.error(`sc: ${runs.length} runs, ${scBytes.length} bytes`);
}

// scx blob for cps whose scx != {sc}: set count, sets (varint len + indices), run count, runs (varint gap, len - 1, set idx)
const scxBytes = [];
{
  const sets = [], setIdx = new Map(), runs = [];
  for (let cp = 0; cp < MAX; cp++) {
    const l = scxOf.get(cp) ?? [];
    if (l.length === 1 && l[0] === scOf[cp]) continue;
    const key = l.join(',');
    if (!setIdx.has(key)) { setIdx.set(key, sets.length); sets.push(l); }
    const last = runs[runs.length - 1];
    if (last && last.end === cp - 1 && last.set === setIdx.get(key)) last.end = cp;
    else runs.push({ start: cp, end: cp, set: setIdx.get(key) });
  }
  varint(scxBytes, sets.length);
  for (const l of sets) { varint(scxBytes, l.length); for (const x of l) scxBytes.push(x); }
  varint(scxBytes, runs.length);
  let last = 0;
  for (const r of runs) { varint(scxBytes, r.start - last); varint(scxBytes, r.end - r.start); varint(scxBytes, r.set); last = r.end + 1; }
  console.error(`scx: ${sets.length} sets, ${runs.length} runs, ${scxBytes.length} bytes`);
}
const scDirStr = scriptNames;

const STRPROPS = ['Basic_Emoji', 'Emoji_Keycap_Sequence', 'RGI_Emoji_Flag_Sequence', 'RGI_Emoji_Modifier_Sequence', 'RGI_Emoji_Tag_Sequence', 'RGI_Emoji_ZWJ_Sequence'];
console.error('fetching emoji sequences...');
const strProps = Object.fromEntries(STRPROPS.map(x => [x, []]));
for (const file of ['emoji-sequences.txt', 'emoji-zwj-sequences.txt']) {
  const text = await (await fetch(`https://www.unicode.org/Public/${UNICODE_VERSION}/emoji/${file}`)).text();
  for (const line of text.split('\n')) {
    const l = line.split('#')[0].trim();
    if (!l) continue;
    const [cps, prop] = l.split(';').map(x => x.trim());
    if (!strProps[prop]) throw new Error('unknown string property ' + prop);
    if (cps.includes('..')) {
      const [a, b] = cps.split('..').map(x => parseInt(x, 16));
      for (let c = a; c <= b; c++) strProps[prop].push([c]);
    } else strProps[prop].push(cps.split(' ').map(x => parseInt(x, 16)));
  }
}

// per property: single cp ranges, X FE0F pair ranges, then skeletons with skin tone (1F3FB..1F3FF) slots
// skeleton cps: 0 slot, 1 ZWJ, 2 FE0F, else zigzag delta from last literal + 3. tuples: 0 all 5^n, 1 distinct pairs, else count + 2 then base-5 codes
const strBytes = [];
for (const prop of STRPROPS) {
  const re = new RegExp(`^\\p{${prop}}$`, 'v');
  const list = strProps[prop];
  for (const s of list) if (!re.test(String.fromCodePoint(...s))) throw new Error(`${prop} mismatch: ${s.map(x => x.toString(16))}`);

  const rangesOf = cps => {
    const out = [];
    for (const c of cps.sort((a, b) => a - b)) {
      if (out.length && out[out.length - 1][1] === c - 1) out[out.length - 1][1] = c;
        else out.push([c, c]);
    }
    return out;
  };
  const writeRanges = rs => {
    varint(strBytes, rs.length);
    let last = 0;
    for (const [s, e] of rs) { varint(strBytes, s - last); varint(strBytes, e - s); last = e + 1; }
  };
  writeRanges(rangesOf(list.filter(s => s.length === 1).map(s => s[0])));
  writeRanges(rangesOf(list.filter(s => s.length === 2 && s[1] === 0xFE0F).map(s => s[0])));

  const skels = new Map();
  for (const s of list) {
    if (s.length === 1 || (s.length === 2 && s[1] === 0xFE0F)) continue;
    const tones = [];
    const skel = s.map(c => { if (c >= 0x1F3FB && c <= 0x1F3FF) { tones.push(c - 0x1F3FB); return -1; } return c; });
    const k = skel.join();
    if (!skels.has(k)) skels.set(k, { skel, tuples: [] });
    skels.get(k).tuples.push(tones.reduce((v, t) => v * 5 + t, 0));
  }
  varint(strBytes, skels.size);
  let prev = 0;
  for (const { skel, tuples } of skels.values()) {
    varint(strBytes, skel.length);
    for (const c of skel) {
      if (c === -1) strBytes.push(0);
        else if (c === 0x200D) strBytes.push(1);
        else if (c === 0xFE0F) strBytes.push(2);
        else { varint(strBytes, zigzag(c - prev) + 3); prev = c; }
    }
    const n = skel.filter(c => c === -1).length;
    if (n === 0) continue;
    const distinct = n === 2 && tuples.length === 20 && tuples.every(v => Math.floor(v / 5) !== v % 5);
    if (tuples.length === 5 ** n) strBytes.push(0);
      else if (distinct) strBytes.push(1);
      else { varint(strBytes, tuples.length + 2); for (const v of tuples) varint(strBytes, v); }
  }
}
console.error(`string properties: ${strBytes.length} bytes`);

console.error('building normalization data...');
// single step decompositions: page and record unit counts, then runs of cps with the same flags (gap, flags, length - 1, deltas per column)
// flags: 1 compat, 2 not composed back, then mapping length - 1. deltas are from the last run's column, 1 repeats: delta, count - 3
// then ccc runs (gap, length - 1, ccc), 0 for starters that can follow in a composition
const normBytes = [];
{
  const ucd = async file => (await (await fetch(`https://www.unicode.org/Public/${UNICODE_VERSION}/ucd/${file}`)).text()).split('\n').map(x => x.split('#')[0].trim()).filter(x => x);
  const excluded = new Set((await ucd('CompositionExclusions.txt')).map(x => parseInt(x, 16)));
  const ccc = new Map(), decomps = [];
  for (const line of await ucd('UnicodeData.txt')) {
    const [ hex, , , cls, , mapping ] = line.split(';'), cp = parseInt(hex, 16);
    if (cls !== '0') ccc.set(cp, +cls);
    if (mapping) decomps.push({ cp, compat: mapping[0] === '<', cps: mapping.replace(/^<.*> /, '').split(' ').map(x => parseInt(x, 16)) });
  }

  const pages = new Set(), runs = [], cccStarters = new Map();
  let units = 1;
  for (const x of decomps) {
    const composes = !x.compat && x.cps.length === 2 && !excluded.has(x.cp) && !ccc.has(x.cp) && !ccc.has(x.cps[0]);
    if (composes && !ccc.has(x.cps[1])) cccStarters.set(x.cps[1], 0);
    if (x.compat && ccc.has(x.cp)) throw new Error('compat decomposition with a ccc');

    x.flags = x.compat | !composes << 1 | (x.cps.length - 1) << 2;
    units += 1 + x.cps.length;
    pages.add(x.cp >> 8);
    const last = runs.at(-1);
    if (last && last[0].flags === x.flags && last.at(-1).cp === x.cp - 1) last.push(x);
      else runs.push([ x ]);
  }
  // hangul vowels and trailing consonants
  for (let i = 0; i < 21; i++) cccStarters.set(0x1161 + i, 0);
  for (let i = 1; i < 28; i++) cccStarters.set(0x11A7 + i, 0);

  const mapped = new Set(decomps.map(x => x.cp)), cccRuns = [];
  for (const [ cp, cls ] of [ ...ccc, ...cccStarters ].filter(x => !mapped.has(x[0])).sort((a, b) => a[0] - b[0])) {
    pages.add(cp >> 8);
    const last = cccRuns.at(-1);
    if (last && last.cls === cls && last.end === cp - 1) last.end = cp;
      else {
        cccRuns.push({ start: cp, end: cp, cls });
        units++;
      }
  }
  if (pages.size > 255 || units > 0xffff || Math.max(...pages) >= 0x300) throw new Error('normalization data does not fit its tables');

  varint(normBytes, pages.size);
  varint(normBytes, units);
  varint(normBytes, runs.length);
  const column = new Array(18).fill(0);
  let end = 0;
  for (const run of runs) {
    varint(normBytes, run[0].cp - end);
    varint(normBytes, run[0].flags);
    varint(normBytes, run.length - 1);
    end = run.at(-1).cp + 1;
    for (let j = 0; j < run[0].cps.length; j++) {
      const deltas = run.map(x => {
        const delta = zigzag(x.cps[j] - column[j]);
        column[j] = x.cps[j];
        return delta;
      });
      for (let i = 0; i < deltas.length;) {
        let n = 1;
        while (deltas[i + n] === deltas[i]) n++;
        if (n > 2) {
          normBytes.push(1);
          varint(normBytes, deltas[i]);
          varint(normBytes, n - 3);
        } else for (let k = 0; k < n; k++) varint(normBytes, deltas[i] && deltas[i] + 1);
        i += n;
      }
    }
  }

  varint(normBytes, cccRuns.length);
  end = 0;
  for (const x of cccRuns) {
    varint(normBytes, x.start - end);
    varint(normBytes, x.end - x.start);
    normBytes.push(x.cls);
    end = x.end + 1;
  }
  console.error(`normalization: ${decomps.length} decompositions, ${pages.size} pages, ${units} units, ${normBytes.length} bytes`);
}

// property name directory: "name=code" entries joined by ';', code b<idx> = binary prop, g<hex> = gc mask

const GC_LONG = {
  Lu: 'Uppercase_Letter', Ll: 'Lowercase_Letter', Lt: 'Titlecase_Letter', Lm: 'Modifier_Letter', Lo: 'Other_Letter',
  Mn: 'Nonspacing_Mark', Mc: 'Spacing_Mark', Me: 'Enclosing_Mark',
  Nd: 'Decimal_Number', Nl: 'Letter_Number', No: 'Other_Number',
  Pc: 'Connector_Punctuation', Pd: 'Dash_Punctuation', Ps: 'Open_Punctuation', Pe: 'Close_Punctuation',
  Pi: 'Initial_Punctuation', Pf: 'Final_Punctuation', Po: 'Other_Punctuation',
  Sm: 'Math_Symbol', Sc: 'Currency_Symbol', Sk: 'Modifier_Symbol', So: 'Other_Symbol',
  Zs: 'Space_Separator', Zl: 'Line_Separator', Zp: 'Paragraph_Separator',
  Cc: 'Control', Cf: 'Format', Co: 'Private_Use', Cs: 'Surrogate', Cn: 'Unassigned',
};
const dirEntries = [];
for (let i = 0; i < GC.length; i++) {
  dirEntries.push([GC[i], 'g' + (1 << i).toString(16)]);
  dirEntries.push([GC_LONG[GC[i]], 'g' + (1 << i).toString(16)]);
}
dirEntries.push(['L', 'g' + M.L.toString(16)], ['Letter', 'g' + M.L.toString(16)],
  ['LC', 'g' + M.LC.toString(16)], ['Cased_Letter', 'g' + M.LC.toString(16)],
  ['M', 'g' + M.M.toString(16)], ['Mark', 'g' + M.M.toString(16)], ['Combining_Mark', 'g' + M.M.toString(16)],
  ['N', 'g' + M.N.toString(16)], ['Number', 'g' + M.N.toString(16)],
  ['P', 'g' + M.P.toString(16)], ['Punctuation', 'g' + M.P.toString(16)], ['punct', 'g' + M.P.toString(16)],
  ['S', 'g' + M.S.toString(16)], ['Symbol', 'g' + M.S.toString(16)],
  ['Z', 'g' + M.Z.toString(16)], ['Separator', 'g' + M.Z.toString(16)],
  ['C', 'g' + M.C.toString(16)], ['Other', 'g' + M.C.toString(16)],
  ['cntrl', 'g' + (1 << GC.indexOf('Cc')).toString(16)],
  ['digit', 'g' + (1 << GC.indexOf('Nd')).toString(16)]);
for (let i = 0; i < BINPROPS.length; i++) {
  const [name, _base, ...aliases] = BINPROPS[i];
  dirEntries.push([name, 'b' + i]);
  for (const a of aliases) dirEntries.push([a, 'b' + i]);
}
const dirStr = dirEntries.map(([n, c]) => `${n}=${c}`).join(';');
console.error(`directory: ${dirEntries.length} names, ${dirStr.length} bytes`);

const escStr = bytes => {
  let out = '';
  for (const b of bytes) {
    if (b === 0x27 || b === 0x5c) out += '\\' + String.fromCharCode(b);
    else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
    else out += '\\x' + b.toString(16).padStart(2, '0');
  }
  return out;
};

const wrap = s => `'${s}'`; // single literal: builtins can't concat-fold, keep it one segment
const escUtf16 = s => [ ...s ].map(c => c < ' ' || c > '~' || c === "'" || c === '\\' ? '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0') : c).join('');

const propOffsetsBytes = [];
for (const o of propOffsets) varint(propOffsetsBytes, o);

const out = `// generated by compiler/gen/unicode.mjs, do not edit

// data as funcs since builtins only export funcs

export const __Porffor_regex_ucdGc = (): bytestring => ${wrap(escStr(gcBytes))};

export const __Porffor_regex_ucdProps = (): bytestring => ${wrap(escStr(propBytes))};

export const __Porffor_regex_ucdPropOffsets = (): bytestring => ${wrap(escStr(propOffsetsBytes))};

export const __Porffor_regex_ucdDir = (): bytestring => ${wrap(dirStr.replace(/\\/g, '\\\\').replace(/'/g, "\\'"))};

export const __Porffor_regex_ucdFold = (): bytestring => ${wrap(escStr(foldEnc.bytes))};

export const __Porffor_regex_ucdCanon = (): bytestring => ${wrap(escStr(canonEnc.bytes))};

export const __Porffor_regex_ucdUpper = (): bytestring => ${wrap(escStr(upperEnc.bytes))};

export const __Porffor_regex_ucdUpperSpecial = (): string => ${wrap(escUtf16(upperEnc.specials))};

export const __Porffor_regex_ucdLower = (): bytestring => ${wrap(escStr(lowerEnc.bytes))};

export const __Porffor_regex_ucdLowerSpecial = (): string => ${wrap(escUtf16(lowerEnc.specials))};

export const __Porffor_regex_ucdCased = (): bytestring => ${wrap(escStr(casedBytes))};

export const __Porffor_regex_ucdCaseIgnorable = (): bytestring => ${wrap(escStr(caseIgnorableBytes))};

export const __Porffor_regex_ucdSc = (): bytestring => ${wrap(escStr(scBytes))};

export const __Porffor_regex_ucdScx = (): bytestring => ${wrap(escStr(scxBytes))};

export const __Porffor_regex_ucdScDir = (): bytestring => ${wrap(scDirStr)};

export const __Porffor_regex_ucdStrs = (): bytestring => ${wrap(escStr(strBytes))};

export const __Porffor_regex_ucdNorm = (): bytestring => ${wrap(escStr(normBytes))};
`;

const total = gcBytes.length + propBytes.length + propOffsetsBytes.length + dirStr.length + foldEnc.bytes.length + canonEnc.bytes.length + upperEnc.bytes.length + upperEnc.specials.length + lowerEnc.bytes.length + lowerEnc.specials.length + casedBytes.length + caseIgnorableBytes.length + scBytes.length + scxBytes.length + scDirStr.length + strBytes.length + normBytes.length;
console.error(`total data: ${total} bytes (${(total / 1024).toFixed(1)}KB)`);

fs.writeFileSync(new URL('../builtins/regexp_unicode.ts', import.meta.url), out);

// parser identifier tables, cps >= 0x80
const idRanges = (prop, extra) => normalize([ ...scanProp(prop), ...extra ])
  .filter(([ , hi ]) => hi >= 0x80).map(([ lo, hi ]) => [ Math.max(lo, 0x80), hi ]);

// gap from previous range end, then length, both base36
const encodeIds = ranges => {
  let prev = 0;
  const parts = [];
  for (const [ lo, hi ] of ranges) {
    parts.push((lo - prev).toString(36), (hi - lo).toString(36));
    prev = hi;
  }
  return parts.join(' ');
};

fs.writeFileSync(new URL('../parser/unicode.js', import.meta.url), `// generated by compiler/gen/unicode.mjs, do not edit
// ranges for codepoints >= 0x80, delta-encoded: gap-from-prev-end, length (base36)
const decode = str => {
  const parts = str.split(' ');
  const out = new Uint32Array(parts.length);
  let prev = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const lo = prev + parseInt(parts[i], 36);
    prev = lo + parseInt(parts[i + 1], 36);
    out[i] = lo;
    out[i + 1] = prev;
  }
  return out;
};

const idStart = decode('${encodeIds(idRanges('ID_Start', []))}');
const idCont = decode('${encodeIds(idRanges('ID_Continue', [ [ 0x200c, 0x200d ] ]))}');

const search = (table, cp) => {
  let lo = 0, hi = (table.length >> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < table[mid * 2]) hi = mid - 1;
      else if (cp > table[mid * 2 + 1]) lo = mid + 1;
      else return true;
  }
  return false;
};

export const isIdStartUni = cp => search(idStart, cp);
export const isIdContinueUni = cp => search(idCont, cp);
`);
