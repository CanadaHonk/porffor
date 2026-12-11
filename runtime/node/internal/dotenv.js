import '../c-helpers.js';
import { errnoError } from './bytes.js';

const trim = s => s.replace(/^[ \t\n]+|[ \t\n]+$/g, '');

// keys sorted like node's std::map
export const parseEnv = content => {
  const values = new Map();
  content = trim(content.replaceAll('\r', ''));
  const after = i => i === -1 ? '' : content.slice(i + 1);
  while (content !== '') {
    if (content[0] === '\n' || content[0] === '#') {
      content = after(content.indexOf('\n'));
      continue;
    }

    const eq = content.search(/[=\n]/);
    if (eq === -1) break;
    if (content[eq] === '\n') {
      content = trim(after(eq));
      continue;
    }
    let key = trim(content.slice(0, eq));
    content = content.slice(eq + 1);
    if (content === '' || content[0] === '\n') {
      values.set(key, '');
      continue;
    }
    content = trim(content);
    if (key === '') {
      const newline = content.indexOf('\n');
      if (newline === -1) break;
      content = trim(after(newline));
      continue;
    }
    if (key.startsWith('export ')) key = trim(key.slice(7));

    const quote = content[0];
    const close = quote === '"' || quote === "'" || quote === '`' ? content.indexOf(quote, 1) : -1;
    if (close !== -1) {
      // double quotes expand \n
      const value = content.slice(1, close);
      values.set(key, quote === '"' ? value.replaceAll('\\n', '\n') : value);
      content = after(content.indexOf('\n', close + 1));
    } else {
      const newline = content.indexOf('\n');
      let value = newline === -1 ? content : content.slice(0, newline);
      if (quote !== '"' && quote !== "'" && quote !== '`') {
        const hash = value.indexOf('#');
        value = trim(hash === -1 ? value : value.slice(0, hash));
      }
      values.set(key, value);
      content = newline === -1 ? '' : content.slice(newline + 1);
    }
    content = trim(content);
  }

  const out = { __proto__: null };
  for (const key of [ ...values.keys() ].sort()) out[key] = values.get(key);
  return out;
};

export const readEnvFile = path => {
  let data, err = 0;
  Porffor.c`{
  char *p = porf_node_bytes(path, NULL);
  FILE *f = fopen(p, "rb");
  if (f) {
    size_t len;
    char *s = porf_node_slurp(f, &len);
    data = porf_node_str(s, len);
    free(s);
    fclose(f);
  } else err = errno;
  free(p);
}`;
  if (err) throw errnoError(err, 'open', path);
  return parseEnv(data);
};
