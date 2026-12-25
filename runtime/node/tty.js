import { isTTY, windowSize } from './process.js';
import { Socket } from './net.js';
import { terminal } from './internal/terminal.js';
import { errTtyInitFailed } from './internal/errors.js';
import * as uv from './internal/uv.js';

export const isatty = fd => Number.isInteger(fd) && fd >= 0 && isTTY(fd);

const checkTTY = fd => {
  if (!isatty(fd)) throw errTtyInitFailed({ errno: uv.EINVAL, code: 'EINVAL', message: 'invalid argument', syscall: 'uv_tty_init' });
};

export function ReadStream(fd, options) {
  if (!(this instanceof ReadStream)) return new ReadStream(fd, options);
  checkTTY(fd);
  // reads only while flowing, so a paused terminal lets the program end
  Socket.call(this, { highWaterMark: 0, ...options, fd, readable: true, writable: false });
  this.isRaw = false;
  this.isTTY = true;
}
Object.setPrototypeOf(ReadStream.prototype, Socket.prototype);
Object.setPrototypeOf(ReadStream, Socket);

ReadStream.prototype.setRawMode = function (flag) {
  flag = !!flag;
  const err = uv.ttySetRaw(this._handle, flag);
  if (err) {
    this.emit('error', uv.uvException(err, 'setRawMode'));
    return this;
  }
  this.isRaw = flag;
  return this;
};

export function WriteStream(fd) {
  if (!(this instanceof WriteStream)) return new WriteStream(fd);
  checkTTY(fd);
  Socket.call(this, { fd, readable: false, writable: true });
  this.fd = fd;
  this.isTTY = true;
  [ this.columns, this.rows ] = windowSize(fd);
}
Object.setPrototypeOf(WriteStream.prototype, Socket.prototype);
Object.setPrototypeOf(WriteStream, Socket);

Object.assign(WriteStream.prototype, terminal);

export default { isatty, ReadStream, WriteStream };
