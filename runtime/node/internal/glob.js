// minimatch's syntax, backslashes are separators
import { platform } from './host.js';

export const GLOBSTAR = Symbol('globstar');

// wildcard segments ignore case on macos, like node
const nocase = platform === 'darwin';

const posixClasses = {
  alnum: 'a-zA-Z0-9', alpha: 'a-zA-Z', ascii: '\\x00-\\x7f', blank: ' \\t', cntrl: '\\x00-\\x1f\\x7f', digit: '0-9', graph: '\\x21-\\x7e', lower: 'a-z',
  print: '\\x20-\\x7e', punct: '!-\\/:-@\\[-`{-~', space: ' \\t\\r\\n\\v\\f', upper: 'A-Z', word: '\\w', xdigit: 'A-Fa-f0-9'
};

const splitTop = (s, separator) => {
  const out = [];
  let depth = 0, last = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '{' || s[i] === '(') depth++;
      else if ((s[i] === '}' || s[i] === ')') && depth > 0) depth--;
      else if (s[i] === separator && depth === 0) {
        out.push(s.slice(last, i));
        last = i + 1;
      }
  }
  out.push(s.slice(last));
  return out;
};

// {1..9..2} and {a..e}
const braceRange = body => {
  const match = /^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])(?:\.\.(-?\d+))?$/.exec(body);
  if (!match || Number.isNaN(+match[1]) !== Number.isNaN(+match[2])) return null;
  const alpha = Number.isNaN(+match[1]);
  const from = alpha ? match[1].charCodeAt(0) : +match[1], to = alpha ? match[2].charCodeAt(0) : +match[2];
  const step = (from <= to ? 1 : -1) * (Math.abs(+(match[3] ?? 1)) || 1);
  const out = [];
  for (let x = from; step > 0 ? x <= to : x >= to; x += step) out.push(alpha ? String.fromCharCode(x) : `${x}`);
  return out;
};

const expandBraces = pattern => {
  let depth = 0, start = -1;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '{') {
      if (depth++ === 0) start = i;
    } else if (pattern[i] === '}' && depth > 0 && --depth === 0) {
      const body = pattern.slice(start + 1, i), parts = splitTop(body, ',');
      const alternatives = parts.length > 1 ? parts : braceRange(body);
      if (alternatives) return alternatives.flatMap(x => expandBraces(pattern.slice(0, start) + x + pattern.slice(i + 1)));
    }
  }
  return [ pattern ];
};

const classEnd = (s, i) => {
  let j = i + 1;
  if (s[j] === '!' || s[j] === '^') j++;
  if (s[j] === ']') j++;
  for (; j < s.length; j++) {
    const posix = s[j] === '[' && s[j + 1] === ':' ? s.indexOf(':]', j + 2) : -1;
    if (posix !== -1) j = posix + 1;
      else if (s[j] === ']') return j;
  }
  return -1;
};

const classSource = body => {
  const negate = body[0] === '!' || body[0] === '^';
  const inner = (negate ? body.slice(1) : body).replace(/\[:(\w+):\]|[\\\]^[]/g, (m, name) => name ? posixClasses[name] ?? '' : '\\' + m);
  return negate ? `[^/${inner}]` : `[${inner}]`;
};

const parenEnd = (s, open) => {
  for (let i = open, depth = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
      else if (s[i] === ')' && --depth === 0) return i;
  }
  return -1;
};

const segmentSource = s => {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const close = '@!+*?'.includes(c) && s[i + 1] === '(' ? parenEnd(s, i + 1) : -1;
    if (close !== -1) {
      const alternatives = splitTop(s.slice(i + 2, close), '|').map(segmentSource).join('|');
      // !(a|b): what the alternatives plus the rest don't match
      if (c === '!') {
        const rest = segmentSource(s.slice(close + 1));
        return `${out}(?:(?!(?:${alternatives})${rest}$)[^/]*?)${rest}`;
      }
      out += `(?:${alternatives})${c === '@' ? '' : c}`;
      i = close;
    } else if (c === '*') {
      out += '[^/]*?';
      while (s[i + 1] === '*') i++;
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '[' && classEnd(s, i) !== -1) {
      const end = classEnd(s, i);
      out += classSource(s.slice(i + 1, end));
      i = end;
    } else {
      out += /[\\^$.*+?()[\]{}|]/.test(c) ? '\\' + c : c;
    }
  }
  return out;
};

const compileSegment = segment => {
  if (segment === '**') return GLOBSTAR;
  if (!/[*?[]|[@!+]\(/.test(segment)) return segment;
  // no empty names or leading dots
  const noDot = segment[0] === '.' || segment[0] === '[' ? '' : '(?!\\.)';
  return new RegExp(`^(?=.)${noDot}${segmentSource(segment)}$`, nocase ? 'i' : '');
};

export const parseGlob = pattern => expandBraces(pattern.replaceAll('\\', '/')).map(x => x.split(/\/+/).map(compileSegment));

export const matchSegment = (segment, name) => typeof segment === 'string' ? segment === name : segment.test(name);

const matchParts = (parts, segments, i, j) => {
  for (; j < segments.length; i++, j++) {
    if (segments[j] === GLOBSTAR) {
      // no dot names, at least one when last
      const minimum = j === segments.length - 1 ? 1 : 0;
      for (let k = i; k <= parts.length; k++) {
        if (k - i >= minimum && matchParts(parts, segments, k, j + 1)) return true;
        if (k === parts.length || parts[k][0] === '.') return false;
      }
    }
    if (i >= parts.length || !matchSegment(segments[j], parts[i])) return false;
  }
  // trailing slash
  return i === parts.length || (i === parts.length - 1 && parts[i] === '');
};

export const matchGlob = (path, pattern) => {
  const parts = path.split(/\/+/);
  return parseGlob(pattern).some(segments => matchParts(parts, segments, 0, 0));
};
