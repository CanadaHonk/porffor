// synchronous like console.log so output stays in order
import process, { isTTY, windowSize } from '../process.js';
import { Buffer } from '../buffer.js';
import { Writable } from './streams/writable.js';
import { nextTick, setConsoleErrorHandler } from './loop.js';
import { normalizeEncoding, writeFd, writeError } from './bytes.js';
import { terminal } from './terminal.js';

function Stdio(fd) {
  Writable.call(this, { decodeStrings: false, emitClose: false });
  this.fd = fd;
  this._isStdio = true;
  if (fd === 1) setConsoleErrorHandler(errno => this.destroy(writeError(errno)));
}
Object.setPrototypeOf(Stdio.prototype, Writable.prototype);
Object.setPrototypeOf(Stdio, Writable);

Stdio.prototype._write = function (chunk, encoding, callback) {
  if (typeof chunk === 'string' && normalizeEncoding(encoding) !== 'utf8') chunk = Buffer.from(chunk, encoding);
  const errno = writeFd(this.fd, chunk);
  callback(errno ? writeError(errno) : null);
};

// still writable after an error or end()
Stdio.prototype._destroy = function (err, callback) {
  callback(err);
  this._undestroy();
  nextTick(() => this.emit('close'));
};

function TerminalStdio(fd) {
  Stdio.call(this, fd);
  this._size = this.getWindowSize();
  const onListener = name => {
    if (name !== 'resize') return;
    this.off('newListener', onListener);
    process.on('SIGWINCH', () => {
      const [ columns, rows ] = this._size;
      this._size = this.getWindowSize();
      if (this._size[0] !== columns || this._size[1] !== rows) this.emit('resize');
    });
  };
  this.on('newListener', onListener);
}
Object.setPrototypeOf(TerminalStdio.prototype, Stdio.prototype);
Object.setPrototypeOf(TerminalStdio, Stdio);
Object.assign(TerminalStdio.prototype, terminal);
TerminalStdio.prototype.isTTY = true;

// current unless set by the program
const sizeProperty = (name, index, fallback) => Object.defineProperty(TerminalStdio.prototype, name, {
  get() {
    return windowSize(this.fd)[index] || Number(process.env[name === 'rows' ? 'LINES' : 'COLUMNS']) || fallback;
  },
  set(value) {
    Object.defineProperty(this, name, { value, writable: true, enumerable: true, configurable: true });
  },
  configurable: true
});
sizeProperty('columns', 0, 80);
sizeProperty('rows', 1, 24);

export const openStdio = fd => isTTY(fd) ? new TerminalStdio(fd) : new Stdio(fd);
