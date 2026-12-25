// process.on('SIG...'), linked by programs naming a signal
import process from '../process.js';
import { signalNumber } from './bytes.js';
import * as uv from './uv.js';

const handles = new Map();

process.on('newListener', name => {
  const number = signalNumber(name);
  if (number === -1 || handles.has(name)) return;
  const handle = uv.signalNew(uv.register((kind, status) => {
    if (kind === uv.SIGNAL) process.emit(name, name, number);
  }));
  const err = uv.signalStart(handle, number);
  if (err) {
    uv.close(handle);
    throw uv.uvException(err, 'uv_signal_start');
  }
  uv.unref(handle);
  handles.set(name, handle);
});

process.on('removeListener', name => {
  if (!handles.has(name) || process.listenerCount(name) > 0) return;
  uv.close(handles.get(name));
  handles.delete(name);
});
