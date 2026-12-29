export const __Porffor_this_string = (x: any): string => {
  if (Porffor.type(x) == Porffor.TYPES.string) return x as string;
  const s: any = ecma262.ToString(x);
  if (Porffor.type(s) == Porffor.TYPES.bytestring) return __Porffor_bytestringToString(s);
  return s as string;
};

export const __Porffor_constructed = (made: any, newTarget: any, own: any): any => {
  if (newTarget) if (newTarget !== own) __Porffor_object_setPrototypeFromConstructor(made, newTarget);
  return made;
};
