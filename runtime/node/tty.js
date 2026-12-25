import './c-helpers.js';
import { isTTY, windowSize } from './process.js';
import { Socket } from './net.js';
import { terminal } from './internal/terminal.js';
import { errnoError } from './internal/bytes.js';

Porffor.c`
#include <termios.h>
`;

export const isatty = fd => Number.isInteger(fd) && fd >= 0 && isTTY(fd);

// original termios per fd, restored when raw mode ends
Porffor.c`static struct termios porf_tty_orig[3];`;
const setRaw = (fd, raw) => {
  let err = 0;
  Porffor.c`{
  i32 f = (i32)porf_jv_val(${fd});
  struct termios t;
  if (tcgetattr(f, &t) != 0) ${err} = errno;
  else {
    if (porf_jv_val(${raw}) != 0) {
      if (f < 3) porf_tty_orig[f] = t;
      t.c_iflag &= ~(BRKINT | ICRNL | INPCK | ISTRIP | IXON);
      t.c_oflag |= ONLCR;
      t.c_cflag |= CS8;
      t.c_lflag &= ~(ECHO | ICANON | IEXTEN | ISIG);
      t.c_cc[VMIN] = 1;
      t.c_cc[VTIME] = 0;
    } else if (f < 3) t = porf_tty_orig[f];
    if (tcsetattr(f, TCSADRAIN, &t) != 0) ${err} = errno;
  }
}`;
  return err;
};

export function ReadStream(fd, options) {
  if (!(this instanceof ReadStream)) return new ReadStream(fd, options);
  Socket.call(this, { ...options, fd, readable: true, writable: false });
  this.isRaw = false;
  this.isTTY = true;
}
Object.setPrototypeOf(ReadStream.prototype, Socket.prototype);
Object.setPrototypeOf(ReadStream, Socket);

ReadStream.prototype.setRawMode = function (flag) {
  flag = !!flag;
  // like libuv, an unchanged mode keeps the saved settings
  if (flag === this.isRaw) return this;
  const err = setRaw(this.fd ?? this._handle?.fd, flag);
  if (err) {
    this.emit('error', errnoError(err, 'setRawMode'));
    return this;
  }
  this.isRaw = flag;
  return this;
};

export function WriteStream(fd) {
  if (!(this instanceof WriteStream)) return new WriteStream(fd);
  Socket.call(this, { fd, readable: false, writable: true });
  this.fd = fd;
  this.isTTY = true;
  [ this.columns, this.rows ] = windowSize(fd);
}
Object.setPrototypeOf(WriteStream.prototype, Socket.prototype);
Object.setPrototypeOf(WriteStream, Socket);

Object.assign(WriteStream.prototype, terminal);

export default { isatty, ReadStream, WriteStream };
