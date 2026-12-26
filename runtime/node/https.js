import { EventEmitter } from './events.js';
import * as http from './http.js';
import * as tls from './tls.js';
import { URL } from './url.js';
import { setImmediate } from './timers.js';
import { validateFunction } from './internal/validators.js';
import * as uwsSsl from './internal/uws-ssl.js';

export function Agent(options) {
  if (!(this instanceof Agent)) return new Agent(options);
  http.Agent.call(this, options);
  this.defaultPort = 443;
  this.protocol = 'https:';
}
Object.setPrototypeOf(Agent.prototype, http.Agent.prototype);
Object.setPrototypeOf(Agent, http.Agent);

// (options), (port[, host][, options]) or (port, options)
Agent.prototype.createConnection = function (port, host, options) {
  if (port !== null && typeof port === 'object') options = port;
    else if (host !== null && typeof host === 'object') options = { ...host };
    else options = { ...options };
  if (typeof port === 'number') options.port = port;
  if (typeof host === 'string') options.host = host;
  return tls.connect(options);
};

// sockets are only shared between requests with the same tls settings
const nameKeys = [
  'ca', 'cert', 'clientCertEngine', 'ciphers', 'key', 'pfx', 'rejectUnauthorized', 'servername', 'minVersion', 'maxVersion', 'secureProtocol', 'crl',
  'honorCipherOrder', 'ecdhCurve', 'dhparam', 'secureOptions', 'sessionIdContext', 'sigalgs', 'privateKeyIdentifier', 'privateKeyEngine'
];

Agent.prototype.getName = function (options = {}) {
  let name = http.Agent.prototype.getName.call(this, options);
  for (const key of nameKeys) {
    const value = options[key];
    name += ':';
    if (key === 'servername' ? value && value !== options.host : key === 'rejectUnauthorized' || key === 'honorCipherOrder' || key === 'secureOptions' ? value !== undefined : value) name += value;
  }
  return name;
};

export const globalAgent = new Agent({ keepAlive: true, scheduling: 'lifo', timeout: 5000 });

// (url[, options][, callback]) or (options[, callback])
export const request = (input, options, callback) => {
  if (typeof input !== 'string' && !(input instanceof URL)) return new http.ClientRequest({ ...input, _defaultAgent: globalAgent }, options);
  if (typeof options === 'function') return new http.ClientRequest(input, { _defaultAgent: globalAgent }, options);
  return new http.ClientRequest(input, { ...options, _defaultAgent: globalAgent }, callback);
};

export const get = (input, options, callback) => {
  const req = request(input, options, callback);
  req.end();
  return req;
};

class SecureServerSocket extends http._ServerSocket {
  constructor(server, conn) {
    super(server, conn);
    this.encrypted = true;
    this.authorized = false;
    this.authorizationError = null;
    this.alpnProtocol = false;
    this.servername = null;
    this._secureEstablished = false;
    this._ssl = 0;
    this._sniError = null;
  }

  _uwsClose(handshakeFailed) {
    super._uwsClose();
    if (handshakeFailed) this.server.emit('tlsClientError', this._sniError ?? tls._handshakeError(), this);
  }

  _forget() {
    super._forget();
    this._ssl = 0;
  }

  _uwsSni() {
    this._ssl = uwsSsl.sslOf(this._conn);
    let sync = true;
    tls._callSni(this, this.server._SNICallback, err => {
      if (this.destroyed) return;
      if (err) {
        this._sniError = err;
        return this.destroy();
      }
      uwsSsl.sniSelected(this._conn);
      // not inside another connection's read
      if (!sync) setImmediate(() => {
        if (!this.destroyed) uwsSsl.resume(this._conn);
      });
    });
    sync = false;
  }
}
SecureServerSocket.prototype.getPeerCertificate = tls.TLSSocket.prototype.getPeerCertificate;
SecureServerSocket.prototype.getProtocol = tls.TLSSocket.prototype.getProtocol;
SecureServerSocket.prototype.getCipher = tls.TLSSocket.prototype.getCipher;
SecureServerSocket.prototype._getServername = tls.TLSSocket.prototype._getServername;

// http's server over tls: node makes it a tls.Server with http.Server's methods
export function Server(options, requestListener) {
  if (!(this instanceof Server)) return new Server(options, requestListener);
  if (typeof options === 'function') {
    requestListener = options;
    options = {};
  }
  options ??= {};
  if (options.SNICallback) validateFunction(options.SNICallback, 'options.SNICallback');
  EventEmitter.call(this);
  http._storeHttpOptions(this, options, requestListener);
  this.requestCert = options.requestCert === true;
  this.rejectUnauthorized = options.rejectUnauthorized !== false;
  this._SNICallback = options.SNICallback;
  this._Socket = SecureServerSocket;
  this._app = uwsSsl.createApp(this, options);
}
Object.setPrototypeOf(Server.prototype, tls.Server.prototype);
Object.setPrototypeOf(Server, tls.Server);

const httpMethods = () => {
  const { constructor, ...methods } = Object.getOwnPropertyDescriptors(http.Server.prototype);
  return methods;
};
Object.defineProperties(Server.prototype, /* @__PURE__ */ httpMethods());

// the handshake is done by a connection's first request
Server.prototype._uwsRequest = function (socket, ...args) {
  if (!socket._secureEstablished) {
    socket._ssl = uwsSsl.sslOf(socket._conn);
    socket._secureEstablished = true;
    socket.servername = socket._getServername() ?? false;
    if (this.requestCert) tls._authorize(socket);
  }
  http.Server.prototype._uwsRequest.call(this, socket, ...args);
};

Server.prototype._adoptSecure = tls._adopt;

export const createServer = (options, requestListener) => new Server(options, requestListener);

export default { Agent, globalAgent, Server, createServer, get, request };
