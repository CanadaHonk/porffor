import prepare, { printLast } from './syntax/prepare.js';
import understandNames from './syntax/mentions.js';
import { Linker } from './linker.js';
import resolve, { globalNames, SHARED } from './syntax/scope.js';
import lowerDecorators from './syntax/decorators.js';
import { Interp } from './analyze/interp.js';
import { createRealm } from './analyze/realm.js';
import { C } from './emit/c.js';
import analyze from './analyze/index.js';
import { Layout } from './emit/layout.js';
import { Emitter } from './emit/index.js';
import { copyOf } from './syntax/walk.js';
import { names, open, forget } from './library/index.js';
import { doubles } from './library/annotations.js';
import { hooks } from './analyze/value.js';
import { release } from './emit/fallback.js';
import './prefs.js';

// names: the ones the global object has to be watched for
const understand = (program, module, realm, names, shared = null) => {
  const root = resolve(program, { module, shared });
  // runs the top level up to where it depends on the outside
  const it = new Interp(realm, root);
  it.watched = names;
  return analyze(it, root, it.run(program));
};

const emit = (program, { module }, link) => {
  const make = () => { const realm = createRealm(x => link.isName(x), link.allFunctions()); realm.resultOf = x => link.resultOf(x); realm.numeric = b => doubles(b) || b && link.cTypeOf(b) !== C.jsval; return realm; }, realm = make();
  program = lowerDecorators(program);
  const names = module ? null : globalNames(program, x => realm.globals.has(x) || realm.lacks(x) || x === 'Temporal');
  let a;
  if (names?.size) {
    const copy = copyOf(program);
    try { a = understand(program, module, realm, names); } catch (e) {
      if (e !== SHARED) throw e;
      a = understand(copy, module, make(), null, names);
    }
  } else a = understand(program, module, realm, null);
  // classes stay what they are from here on
  a.frozen = true;
  const layout = new Layout(a);
  const em = new Emitter(a, layout, link);
  em.run();
  return em;
};

export const library = (link, main) => {
  const realm = createRealm(x => link.isName(x), []);
  realm.resultOf = () => undefined;
  realm.numeric = b => doubles(b) || b && link.cTypeOf(b) !== C.jsval;
  return open(link, realm, (it, root) => { const a = analyze(it, root, []); a.ownLibrary = a.frozen = true; return a; }, a => new Emitter(a, new Layout(a, main.layout), link, main));
};

export default program => {
  const units = program._units ?? null, entryName = '#main';
  program = prepare(program);
  const link = new Linker(understandNames(program, new Set(names())), { entryName, modular: !!units });
  if (Prefs.p) printLast(program);
  const em = emit(program, { module: Prefs.module }, link);
  link.finish(em);
  const typed = em.header(link.own);
  // the analysis is far larger than all that is left
  hooks.lost = hooks.room = null;
  release();
  forget();
  em.a.release();
  link.own?.layout.a.release();
  program.body = [];
  const { rawHead } = Prefs, before = rawHead ? [ rawHead ] : [];
  return {
    funcs: link.funcs, data: link.data, dataUnits: link.units, variables: link.variables, units, entry: link.entry, linkLibs: [ ...link.libraries ],
    prefs: link.head.length ? { ...Prefs, rawHead: [ ...before, ...link.head ].join('\n'), rawHeadBlocks: [ ...before, ...link.head ], rawHeadUnits: [ ...before.map(() => null), ...link.headUnits ] } : Prefs,
    usedTypes: link.types, bigints: link.bigints(), coroutines: link.coroutines, typed
  };
};
