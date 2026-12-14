import '../c-helpers.js';
import { errnoError } from './bytes.js';
import { validateString } from './validators.js';

const trim = s => s.replace(/^[ \t\n]+|[ \t\n]+$/g, '');

// node's src/node_dotenv.cc, keys sorted like its std::map
export const parseEnv = content => {
  validateString(content, 'content');
  const store = {};
  let s = trim(content.replaceAll('\r', ''));
  const skipPast = i => s = i === -1 ? '' : s.slice(i + 1);
  while (s.length > 0) {
    if (s[0] === '\n' || s[0] === '#') {
      skipPast(s.indexOf('\n'));
      continue;
    }
    const eq = s.search(/[=\n]/);
    if (eq === -1) break;
    if (s[eq] === '\n') {
      s = trim(s.slice(eq + 1));
      continue;
    }
    let key = trim(s.slice(0, eq));
    s = s.slice(eq + 1);
    if (s.length === 0 || s[0] === '\n') {
      store[key] = '';
      continue;
    }
    s = trim(s);
    if (key.length === 0) continue;
    if (key.startsWith('export ')) key = trim(key.slice(7));
    if (s.length === 0) {
      store[key] = '';
      break;
    }
    const q = s[0];
    if (q === '"' || q === "'" || q === '`') {
      const close = s.indexOf(q, 1);
      if (close !== -1) {
        const value = s.slice(1, close);
        store[key] = q === '"' ? value.replaceAll('\\n', '\n') : value;
        skipPast(s.indexOf('\n', close + 1));
        continue;
      }
      const nl = s.indexOf('\n');
      store[key] = nl === -1 ? s : s.slice(0, nl);
      if (nl === -1) break;
      s = s.slice(nl + 1);
    } else {
      const nl = s.indexOf('\n');
      const line = nl === -1 ? s : s.slice(0, nl), hash = line.indexOf('#');
      store[key] = trim(hash === -1 ? line : line.slice(0, hash));
      skipPast(nl);
    }
    s = trim(s);
  }
  const out = {};
  for (const key of Object.keys(store).sort()) out[key] = store[key];
  return out;
};

export const readEnvFile = path => {
  let data, err = 0;
  Porffor.c`{
  char *p = porf_node_bytes(${path}, NULL);
  FILE *f = fopen(p, "rb");
  if (f) {
    size_t len;
    char *s = porf_node_slurp(f, &len);
    ${data} = porf_node_str(s, len);
    free(s);
    fclose(f);
  } else ${err} = errno;
  free(p);
}`;
  if (err) throw errnoError(err, 'open', path);
  return parseEnv(data);
};
