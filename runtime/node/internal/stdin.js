// linked by programs reading a .stdin, opened on first use
import process from '../process.js';
import { Socket } from '../net.js';
import { ReadStream as TtyReadStream } from '../tty.js';
import { ReadStream } from './fs/streams.js';
import { Readable } from './streams/readable.js';
import * as uv from './uv.js';

const open = () => {
  const type = uv.guessHandle(0);
  if (type === 'FILE') return new ReadStream(null, { fd: 0, autoClose: false });
  if (type !== 'TTY' && type !== 'PIPE' && type !== 'TCP') return Readable.from([]);

  const stdin = type === 'TTY' ? new TtyReadStream(0) : new Socket({ fd: 0, readable: true, writable: false });
  // like node, an unread stdin doesn't keep the process alive
  const stop = () => {
    uv.readStop(stdin._handle);
    stdin._reading = false;
    stdin._readableState.reading = false;
  };
  stop();
  const pause = stdin.pause;
  stdin.pause = function () {
    if (this._handle) stop();
    return pause.call(this);
  };
  return stdin;
};

let stdin;
Object.defineProperty(process, 'stdin', {
  get() {
    if (stdin === undefined) {
      stdin = open();
      stdin.fd = 0;
    }
    return stdin;
  },
  enumerable: true,
  configurable: true
});
