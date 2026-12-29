export default ({ TYPE_NAMES }) => `
export const __performance_now = (): number => {
  let out: f64 = 0;
  Porffor.c\`\${out} = porf_performance_now();\`;
  return out;
};

export const __Porffor_bytestring_char = (c: i32): bytestring => Porffor.as(Porffor.char(c), Porffor.TYPES.bytestring);
export const __Porffor_bytestringToString = (src: i32): string => {
  const len: i32 = Porffor.IR.loadI32(src, 0);
  const out: string = Porffor.malloc(6 + len * 2);
  Porffor.c\`*(u32*)(MEM + (u32)\${out}.val) = \${len};
for (u32 i = 0; i < (u32)\${len}; i++) *(u16*)(MEM + (u32)\${out}.val + 4u + i * 2u) = *(u8*)(MEM + (u32)\${src} + 4u + i);\`;
  return out;
};

export const __Porffor_typeName = (type: i32): bytestring => {
${Object.entries(TYPE_NAMES).map(([ type, name ]) => `  if (Porffor.comptime.flag\`hasType.${type}\`) if (type == ${type}) return '${name}';`).join('\n')}
  return 'unknown';
};

// from tables by function number
${[ [ 'length', 'number', '(f64)porf_fnlen[idx]' ], [ 'flags', 'number', '(f64)(porf_fnflags[idx] >> 3)' ], [ 'coroKind', 'number', '(f64)(porf_fnflags[idx] & 7u)' ] ].map(([ name, type, c ]) => `export const __Porffor_funcLut_${name} = (fn: any): ${type} => {
  let out: f64 = 0;
  Porffor.c\`const u32 idx = *(u32*)(MEM + (u32)\${fn}.val); \${out} = ${c};\`;
  return out;
};`).join('\n')}
export const __Porffor_funcLut_name = (fn: any): bytestring => {
  let out: i32 = 0;
  Porffor.c\`\${out} = (i32)porf_fnname[*(u32*)(MEM + (u32)\${fn}.val)];\`;
  return Porffor.as(out, Porffor.TYPES.bytestring);
};

export const __Porffor_gc = (): void => {
  Porffor.c\`porf_gc_collect(0);\`;
};
`;
