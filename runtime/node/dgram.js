import { EventEmitter, errorMonitor, addAbortListener } from './events.js';
import { Buffer } from './buffer.js';
import dns from './dns.js';
import { nextTick } from './internal/loop.js';
import {
  errInvalidArgType, errInvalidArgValue, errMissingArgs, errBufferOutOfBounds, errInvalidFdType, errSocketAlreadyBound, errSocketBadType,
  errSocketBadBufferSize, errSocketBufferSize, errSocketDgramIsConnected, errSocketDgramNotConnected, errSocketDgramNotRunning, errIpBlocked, validatePort
} from './internal/errors.js';
import { validateFunction, validateNumber, validateObject, validateString, validateUint32 } from './internal/validators.js';
import { isIP } from './internal/ip.js';
import { BlockList } from './internal/blocklist.js';
import * as uv from './internal/uv.js';

const UNBOUND = 0, BINDING = 1, BOUND = 2;
const DISCONNECTED = 0, CONNECTING = 1, CONNECTED = 2;

const bufferTypes = 'of type string or an instance of Buffer, TypedArray, or DataView';

const validateBlockList = (options, name) => {
  const list = options[name];
  if (list && !(list instanceof BlockList)) throw errInvalidArgType(`options.${name}`, 'net.BlockList', list);
  return list;
};

// literal ips of the socket's family skip dns
const defaultLookup = (address, family, callback) => {
  if (isIP(address) === family) nextTick(callback, null, address, family);
    else dns.lookup(address, family, callback);
};

export function Socket(type, listener) {
  EventEmitter.call(this);
  const options = type !== null && typeof type === 'object' ? type : { type };
  const signal = options.signal;
  if (options.recvBufferSize) validateUint32(options.recvBufferSize, 'options.recvBufferSize');
  if (options.sendBufferSize) validateUint32(options.sendBufferSize, 'options.sendBufferSize');
  if (options.lookup !== undefined) validateFunction(options.lookup, 'lookup');
  if (options.type !== 'udp4' && options.type !== 'udp6') throw errSocketBadType();
  if (signal !== undefined && (signal === null || typeof signal !== 'object' || !('aborted' in signal))) throw errInvalidArgType('options.signal', 'AbortSignal', signal);

  this.type = options.type;
  this._family = options.type === 'udp4' ? 4 : 6;
  this._lookup = options.lookup ?? defaultLookup;
  this._receiveBlockList = validateBlockList(options, 'receiveBlockList');
  this._sendBlockList = validateBlockList(options, 'sendBlockList');
  this._handle = uv.udpNew(uv.register((kind, status, data, rinfo) => {
    if (kind !== uv.RECV || !this._handle) return;
    if (status < 0) this.emit('error', uv.uvException(status, 'recvmsg'));
      else if (!this._receiveBlockList?.check(rinfo.address, rinfo.family)) this.emit('message', Object.setPrototypeOf(data, Buffer.prototype), rinfo);
  }));
  this._bindState = UNBOUND;
  this._connectState = DISCONNECTED;
  // calls waiting for an implicit bind
  this._queue = undefined;
  this._bindFlags = (options.ipv6Only ? 1 : 0) | (options.reuseAddr ? 2 : 0) | (options.reusePort ? 4 : 0);
  this._recvBufferSize = options.recvBufferSize;
  this._sendBufferSize = options.sendBufferSize;

  if (typeof listener === 'function') this.on('message', listener);

  if (signal !== undefined) {
    const onAborted = () => {
      if (this._handle) this.close();
    };
    if (signal.aborted) onAborted();
      else this.once('close', addAbortListener(signal, onAborted)[Symbol.dispose]);
  }
}
Object.setPrototypeOf(Socket.prototype, EventEmitter.prototype);
Object.setPrototypeOf(Socket, EventEmitter);

const S = Socket.prototype;

export const createSocket = (type, listener) => new Socket(type, listener);

const healthCheck = socket => {
  if (!socket._handle) throw errSocketDgramNotRunning();
};

const lookup = (socket, address, callback) => {
  socket._lookup(address || (socket._family === 4 ? '127.0.0.1' : '::1'), socket._family, callback);
};

const sendBlocked = (socket, ip) => socket._sendBlockList?.check(ip, `ipv${isIP(ip)}`);

const startReceiving = socket => {
  uv.udpRecvStart(socket._handle);
  socket._bindState = BOUND;
  if (socket._recvBufferSize) bufferSize(socket, socket._recvBufferSize, true);
  if (socket._sendBufferSize) bufferSize(socket, socket._sendBufferSize, false);
};

const startListening = socket => {
  startReceiving(socket);
  socket.emit('listening');
};

const bufferSize = (socket, size, recv) => {
  if (size >>> 0 !== size) throw errSocketBadBufferSize();
  const out = uv.bufferSize(socket._handle, size, recv);
  if (out < 0) throw errSocketBufferSize({ errno: out, code: uv.errName(out), message: uv.errMessage(out), syscall: recv ? 'uv_recv_buffer_size' : 'uv_send_buffer_size' });
  return out;
};

S.bind = function (...args) {
  let [ port, address ] = args;
  healthCheck(this);
  if (this._bindState !== UNBOUND) throw errSocketAlreadyBound();
  this._bindState = BINDING;

  const callback = args[args.length - 1];
  if (typeof callback === 'function') {
    const removeListeners = () => {
      this.removeListener(errorMonitor, removeListeners);
      this.removeListener('listening', onListening);
    };
    const onListening = () => {
      removeListeners();
      callback.call(this);
    };
    this.on(errorMonitor, removeListeners);
    this.on('listening', onListening);
  }

  if (port !== null && typeof port === 'object' && port.fd === (port.fd | 0) && port.fd > 0) {
    const type = uv.guessHandle(port.fd);
    if (type !== 'UDP') throw errInvalidFdType(type);
    const err = uv.udpOpen(this._handle, port.fd);
    if (err) throw uv.uvException(err, 'open');
    startListening(this);
    return this;
  }

  if (port !== null && typeof port === 'object') {
    address = port.address;
    port = port.port;
  } else if (typeof address === 'function') address = '';
  if (!address) address = this._family === 4 ? '0.0.0.0' : '::';

  lookup(this, address, (err, ip) => {
    if (!this._handle) return;
    if (err) {
      this._bindState = UNBOUND;
      return this.emit('error', err);
    }
    const status = isIP(ip) === this._family ? uv.udpBind(this._handle, ip, port >>> 0, this._bindFlags) : uv.EINVAL;
    if (status) {
      this._bindState = UNBOUND;
      return this.emit('error', uv.uvException(status, 'bind', ip, port));
    }
    startListening(this);
  });
  return this;
};

S.bindSync = function (options = {}) {
  healthCheck(this);
  validateObject(options, 'options');
  if (this._bindState !== UNBOUND) throw errSocketAlreadyBound();

  const port = validatePort(options.port ?? 0, 'options.port');
  let address = options.address;
  if (!address) address = this._family === 4 ? '0.0.0.0' : '::';
  else {
    validateString(address, 'options.address');
    if (isIP(address) === 0) throw errInvalidArgValue('options.address', address, 'must be a numeric IP address; bindSync does not perform DNS resolution');
  }

  this._bindState = BINDING;
  const err = isIP(address) === this._family ? uv.udpBind(this._handle, address, port, this._bindFlags) : uv.EINVAL;
  if (err) {
    this._bindState = UNBOUND;
    throw uv.uvException(err, 'bind', address, port);
  }
  startReceiving(this);
  nextTick(() => {
    if (this._handle) this.emit('listening');
  });
  return this.address();
};

const connect = (socket, port, address, callback) => {
  if (callback) socket.once('connect', callback);
  lookup(socket, address, (err, ip) => {
    if (!socket._handle) return;
    if (!err && sendBlocked(socket, ip)) err = errIpBlocked(ip);
    if (!err) {
      const status = isIP(ip) === socket._family ? uv.udpConnect(socket._handle, ip, port) : uv.EINVAL;
      if (status) err = uv.uvException(status, 'connect', address, port);
    }
    if (err) {
      socket._connectState = DISCONNECTED;
      return nextTick(() => {
        if (!callback) return socket.emit('error', err);
        socket.removeListener('connect', callback);
        callback(err);
      });
    }
    socket._connectState = CONNECTED;
    nextTick(() => socket.emit('connect'));
  });
};

S.connect = function (port, address, callback) {
  port = validatePort(port, 'Port', false);
  if (typeof address === 'function') {
    callback = address;
    address = '';
  } else if (address === undefined) address = '';
  validateString(address, 'address');

  if (this._connectState !== DISCONNECTED) throw errSocketDgramIsConnected();
  this._connectState = CONNECTING;
  if (this._bindState === UNBOUND) this.bind({ port: 0 }, null);
  if (this._bindState !== BOUND) enqueue(this, () => connect(this, port, address, callback));
    else connect(this, port, address, callback);
};

S.connectSync = function (port, address) {
  healthCheck(this);
  port = validatePort(port, 'Port', false);
  if (this._connectState !== DISCONNECTED) throw errSocketDgramIsConnected();

  if (address == null || address === '') address = this._family === 4 ? '127.0.0.1' : '::1';
  else {
    validateString(address, 'address');
    if (isIP(address) === 0) throw errInvalidArgValue('address', address, 'must be a numeric IP address; connectSync does not perform DNS resolution');
  }

  if (this._bindState === UNBOUND) this.bindSync();
    else if (this._bindState !== BOUND) throw errSocketAlreadyBound();

  if (sendBlocked(this, address)) throw errIpBlocked(address);
  const err = isIP(address) === this._family ? uv.udpConnect(this._handle, address, port) : uv.EINVAL;
  if (err) throw uv.uvException(err, 'connect', address, port);
  this._connectState = CONNECTED;
  nextTick(() => {
    if (this._handle) this.emit('connect');
  });
};

S.disconnect = function () {
  healthCheck(this);
  if (this._connectState !== CONNECTED) throw errSocketDgramNotConnected();
  const err = uv.udpConnect(this._handle, null, 0);
  if (err) throw uv.uvException(err, 'connect');
  this._connectState = DISCONNECTED;
};

S.sendto = function (buffer, offset, length, port, address, callback) {
  validateNumber(offset, 'offset');
  validateNumber(length, 'length');
  validateNumber(port, 'port');
  validateString(address, 'address');
  this.send(buffer, offset, length, port, address, callback);
};

const sliceBuffer = (buffer, offset, length) => {
  if (typeof buffer === 'string') buffer = Buffer.from(buffer);
    else if (!ArrayBuffer.isView(buffer)) throw errInvalidArgType('buffer', bufferTypes, buffer);
  offset >>>= 0;
  length >>>= 0;
  if (offset > buffer.byteLength) throw errBufferOutOfBounds('offset');
  if (offset + length > buffer.byteLength) throw errBufferOutOfBounds('length');
  return Buffer.from(buffer.buffer, buffer.byteOffset + offset, length);
};

// null if a chunk is not a string or view
const toBuffers = list => {
  const out = [];
  for (const x of list) {
    if (typeof x === 'string') out.push(Buffer.from(x));
      else if (Buffer.isBuffer(x)) out.push(x);
      else if (ArrayBuffer.isView(x)) out.push(Buffer.from(x.buffer, x.byteOffset, x.byteLength));
      else return null;
  }
  return out;
};

const enqueue = (socket, fn) => {
  if (socket._queue === undefined) {
    socket._queue = [];
    const onError = () => {
      socket.removeListener('listening', onListening);
      socket._queue = undefined;
    };
    const onListening = () => {
      socket.removeListener(errorMonitor, onError);
      const queue = socket._queue;
      socket._queue = undefined;
      for (const queued of queue) queued();
    };
    socket.once(errorMonitor, onError);
    socket.once('listening', onListening);
  }
  socket._queue.push(fn);
};

S.send = function (buffer, offset, length, port, address, callback) {
  const connected = this._connectState === CONNECTED;
  if (!connected) {
    if (address || (port && typeof port !== 'function')) buffer = sliceBuffer(buffer, offset, length);
    else {
      callback = port;
      port = offset;
      address = length;
    }
  } else {
    if (typeof length === 'number') {
      buffer = sliceBuffer(buffer, offset, length);
      if (typeof port === 'function') {
        callback = port;
        port = null;
      }
    } else callback = offset;
    if (port || address) throw errSocketDgramIsConnected();
  }

  const list = toBuffers(Array.isArray(buffer) ? buffer : [ buffer ]);
  if (!list) throw errInvalidArgType(Array.isArray(buffer) ? 'buffer list arguments' : 'buffer', bufferTypes, buffer);

  if (!connected) port = validatePort(port, 'Port', false);
  if (typeof callback !== 'function') callback = undefined;
  if (typeof address === 'function') {
    callback = address;
    address = undefined;
  } else if (address != null) validateString(address, 'address');

  healthCheck(this);
  if (this._bindState === UNBOUND) this.bind({ port: 0 }, null);
  if (this._bindState !== BOUND) return enqueue(this, () => this.send(list, port, address, callback));

  if (connected) doSend(this, null, null, list, address, port, callback);
    else lookup(this, address, (err, ip) => doSend(this, err, ip, list, address, port, callback));
};

const doSend = (socket, err, ip, list, address, port, callback) => {
  if (err) {
    if (callback) nextTick(callback, err);
      else nextTick(() => socket.emit('error', err));
    return;
  }
  if (!socket._handle) return;
  if (ip && sendBlocked(socket, ip)) {
    if (callback) nextTick(callback, errIpBlocked(ip));
    return;
  }

  const bytes = list.length === 1 ? list[0] : Buffer.concat(list);
  const id = uv.register((kind, status) => {
    if (callback) callback(status < 0 ? uv.uvException(status, 'send', address, port) : null, bytes.length);
  });
  const status = ip === null || isIP(ip) === socket._family ? uv.udpSend(socket._handle, id, bytes, ip, port || 0) : uv.EINVAL;
  if (status === 0) return;
  uv.release(id);
  // errors only go to the callback
  if (!callback) return;
  if (status > 0) nextTick(callback, null, status - 1);
    else nextTick(callback, uv.uvException(status, 'send', address, port));
};

S.close = function (callback) {
  if (typeof callback === 'function') this.on('close', callback);
  if (this._queue !== undefined) {
    this._queue.push(() => this.close());
    return this;
  }
  healthCheck(this);
  uv.close(this._handle);
  this._handle = null;
  nextTick(() => this.emit('close'));
  return this;
};

S[Symbol.asyncDispose] = async function () {
  if (this._handle) await new Promise(resolve => this.close(resolve));
};

S.address = function () {
  healthCheck(this);
  // only an unbound handle has no address
  const out = uv.address(this._handle, 0);
  if (!out) throw uv.uvException(uv.EBADF, 'getsockname');
  return out;
};

S.remoteAddress = function () {
  healthCheck(this);
  if (this._connectState !== CONNECTED) throw errSocketDgramNotConnected();
  return uv.address(this._handle, 1);
};

const setOption = (socket, option, syscall, value) => {
  healthCheck(socket);
  const err = uv.udpSet(socket._handle, option, value);
  if (err) throw uv.uvException(err, syscall);
};

S.setBroadcast = function (flag) {
  setOption(this, 0, 'setBroadcast', flag ? 1 : 0);
};

S.setTTL = function (ttl) {
  validateNumber(ttl, 'ttl');
  setOption(this, 1, 'setTTL', ttl);
  return ttl;
};

S.setMulticastTTL = function (ttl) {
  validateNumber(ttl, 'ttl');
  setOption(this, 2, 'setMulticastTTL', ttl);
  return ttl;
};

S.setMulticastLoopback = function (flag) {
  setOption(this, 3, 'setMulticastLoopback', flag ? 1 : 0);
  return flag;
};

S.setMulticastInterface = function (interfaceAddress) {
  healthCheck(this);
  validateString(interfaceAddress, 'interfaceAddress');
  const err = uv.udpSetMulticastInterface(this._handle, interfaceAddress);
  if (err) throw uv.uvException(err, 'setMulticastInterface');
};

const membership = (socket, syscall, group, iface, source, join) => {
  const err = uv.udpMembership(socket._handle, `${group}`, iface == null ? '' : `${iface}`, source, join);
  if (err) throw uv.uvException(err, syscall);
};

S.addMembership = function (multicastAddress, interfaceAddress) {
  healthCheck(this);
  if (!multicastAddress) throw errMissingArgs('multicastAddress');
  membership(this, 'addMembership', multicastAddress, interfaceAddress, '', 1);
};

S.dropMembership = function (multicastAddress, interfaceAddress) {
  healthCheck(this);
  if (!multicastAddress) throw errMissingArgs('multicastAddress');
  membership(this, 'dropMembership', multicastAddress, interfaceAddress, '', 0);
};

S.addSourceSpecificMembership = function (sourceAddress, groupAddress, interfaceAddress) {
  healthCheck(this);
  validateString(sourceAddress, 'sourceAddress');
  validateString(groupAddress, 'groupAddress');
  membership(this, 'addSourceSpecificMembership', groupAddress, interfaceAddress, sourceAddress, 1);
};

S.dropSourceSpecificMembership = function (sourceAddress, groupAddress, interfaceAddress) {
  healthCheck(this);
  validateString(sourceAddress, 'sourceAddress');
  validateString(groupAddress, 'groupAddress');
  membership(this, 'dropSourceSpecificMembership', groupAddress, interfaceAddress, sourceAddress, 0);
};

S.ref = function () {
  if (this._handle) uv.ref(this._handle);
  return this;
};

S.unref = function () {
  if (this._handle) uv.unref(this._handle);
  return this;
};

S.setRecvBufferSize = function (size) {
  healthCheck(this);
  bufferSize(this, size, true);
};

S.setSendBufferSize = function (size) {
  healthCheck(this);
  bufferSize(this, size, false);
};

S.getRecvBufferSize = function () {
  healthCheck(this);
  return bufferSize(this, 0, true);
};

S.getSendBufferSize = function () {
  healthCheck(this);
  return bufferSize(this, 0, false);
};

S.getSendQueueSize = function () {
  healthCheck(this);
  return uv.udpSendQueue(this._handle, 0);
};

S.getSendQueueCount = function () {
  healthCheck(this);
  return uv.udpSendQueue(this._handle, 1);
};

export default { createSocket, Socket };
