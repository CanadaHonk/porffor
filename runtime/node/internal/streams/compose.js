import { Duplex } from './duplex.js';
import { PassThrough } from './transform.js';
import { pipeline } from './pipeline.js';
import { eos } from './end-of-stream.js';
import { destroyer } from './destroy.js';
import { isNodeStream, isReadable, isWritable } from './utils.js';
import { abortError, errInvalidArgValue, errMissingArgs } from '../errors.js';

export const compose = (...streams) => {
  if (streams.length === 0) throw errMissingArgs('streams');
  if (streams.length === 1 && isNodeStream(streams[0])) return streams[0];

  const original = streams.slice();
  // a leading function reads the writes
  if (typeof streams[0] === 'function') streams.unshift(new PassThrough({ objectMode: true }));
  for (let i = 0; i < original.length; i++) {
    if (!isNodeStream(original[i])) continue;
    if (i < original.length - 1 && !isReadable(original[i])) throw errInvalidArgValue(`streams[${i}]`, original[i], 'must be readable');
    if (i > 0 && !isWritable(original[i])) throw errInvalidArgValue(`streams[${i}]`, original[i], 'must be writable');
  }

  let ondrain, onfinish, onreadable, onclose, d;
  const head = streams[0];
  const tail = pipeline(streams, err => {
    const callback = onclose;
    onclose = null;
    if (callback) callback(err);
      else if (err) d.destroy(err);
      else if (!readable && !writable) d.destroy();
  });
  const writable = isWritable(head), readable = isReadable(tail);
  d = new Duplex({ writableObjectMode: !!head.writableObjectMode, readableObjectMode: !!tail.readableObjectMode, writable, readable });

  if (writable) {
    d._write = (chunk, encoding, callback) => {
      if (head.write(chunk, encoding)) callback();
        else ondrain = callback;
    };
    d._final = callback => {
      head.end();
      onfinish = callback;
    };
    head.on('drain', () => {
      const callback = ondrain;
      ondrain = null;
      callback?.();
    });
    eos(tail, () => {
      const callback = onfinish;
      onfinish = null;
      callback?.();
    });
  }

  if (readable) {
    tail.on('readable', () => {
      const callback = onreadable;
      onreadable = null;
      callback?.();
    });
    tail.on('end', () => d.push(null));
    d._read = () => {
      for (;;) {
        const chunk = tail.read();
        if (chunk === null) {
          onreadable = d._read;
          return;
        }
        if (!d.push(chunk)) return;
      }
    };
  }

  d._destroy = (err, callback) => {
    if (!err && onclose !== null) err = abortError();
    onreadable = ondrain = onfinish = null;
    if (onclose === null) {
      callback(err);
    } else {
      onclose = callback;
      destroyer(tail, err);
    }
  };
  return d;
};
