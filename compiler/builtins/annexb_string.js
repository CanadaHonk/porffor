export default () => {
  let out = '';
  const noArgs = (a0, a1) => out += `
export const __String_prototype_${a0} = function (this: string): string {
  return Porffor.concatStrings(
    Porffor.concatStrings('<${a1}>', this),
    '</${a1}>');
};
export const __ByteString_prototype_${a0} = function (this: bytestring): string {
  return Porffor.callThis(__String_prototype_${a0}, this);
};`;

  noArgs('big', 'big');
  noArgs('blink', 'blink');
  noArgs('bold', 'b');
  noArgs('fixed', 'tt');
  noArgs('italics', 'i');
  noArgs('small', 'small');
  noArgs('strike', 'strike');
  noArgs('sub', 'sub');
  noArgs('sup', 'sup');

  const arg = (name, s1, s2) => out += `
export const __String_prototype_${name} = function (this: string, arg: any): string {
  const escaped: any = __Porffor_string_replaceAll(ecma262.ToString(arg), '"', '&quot;');
  return Porffor.concatStrings(
    Porffor.concatStrings(
      Porffor.concatStrings(
        Porffor.concatStrings('<${s1} ${s2}="', escaped),
        '">'),
      this),
    '</${s1}>');
}
export const __ByteString_prototype_${name} = function (this: bytestring, arg: any): string {
  return Porffor.callThis(__String_prototype_${name}, this, arg);
};`;

  arg('fontcolor', 'font', 'color');
  arg('fontsize', 'font', 'size');
  arg('anchor', 'a', 'name');
  arg('link', 'a', 'href');

  const prototypeAlias = (regular, annex) => out += `
export const __String_prototype_${annex} = function (this: any): string {
  return Porffor.callThis(__String_prototype_${regular}, this);
};
export const __ByteString_prototype_${annex} = function (this: any): bytestring {
  return Porffor.callThis(__ByteString_prototype_${regular}, this);
};`;

  prototypeAlias('trimStart', 'trimLeft');
  prototypeAlias('trimEnd', 'trimRight');

  return out;
};
