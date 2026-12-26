// undici over porffor's fetch, dispatchers are http agents
import { EventEmitter } from '../events.js';
import { Buffer } from '../buffer.js';
import process from '../process.js';
import { Agent as HttpAgent, request } from '../http.js';
import { Agent as HttpsAgent } from '../https.js';
import * as net from '../net.js';
import * as tls from '../tls.js';
import { URL } from '../url.js';
import { setTimeout, clearTimeout } from '../timers.js';
import { fetch, getGlobalDispatcher as currentDispatcher, setGlobalDispatcher } from './fetch-client.js';
import { Headers, Request, Response, FormData } from './fetch.js';

const undiciError = (name, code, message) => Object.assign(new Error(message), { name, code });
const errInvalidArgument = message => undiciError('InvalidArgumentError', 'UND_ERR_INVALID_ARG', message);

const supportedOptions = [ 'connect', 'connectTimeout', 'connections', 'pipelining', 'keepAliveTimeout', 'keepAliveMaxTimeout', 'headersTimeout', 'bodyTimeout' ];

export class Dispatcher extends EventEmitter {
  constructor(options = {}) {
    super();
    for (const key of Object.keys(options)) {
      // http/2 is never used
      if (options[key] === undefined || supportedOptions.includes(key) || (key === 'allowH2' && !options[key])) continue;
      throw errInvalidArgument(`${this.constructor.name} option "${key}" is not supported by porffor`);
    }
    this.options = options;
    this.closed = false;
    this.destroyed = false;
    // dispatchers this one hands requests to
    this._inner = [];
  }

  // http options for a fetch of url through this
  _route(url) {
    if (this.destroyed) throw undiciError('ClientDestroyedError', 'UND_ERR_DESTROYED', 'The client is destroyed');
    if (this.closed) throw undiciError('ClientClosedError', 'UND_ERR_CLOSED', 'The client is closed');
    return this._routeOpen(url);
  }

  _watch(req) {
    const { headersTimeout, bodyTimeout } = this.options;
    let timer;
    if (headersTimeout) {
      req.once('finish', () => {
        if (!req.res) timer = setTimeout(() => req.destroy(undiciError('HeadersTimeoutError', 'UND_ERR_HEADERS_TIMEOUT', 'Headers Timeout Error')), headersTimeout);
      });
    }
    req.once('close', () => clearTimeout(timer));
    req.once('response', res => {
      clearTimeout(timer);
      if (!bodyTimeout) return;
      const socket = req.socket;
      // a slow reader is not a slow server
      const onTimeout = () => {
        if (!socket.isPaused()) res.destroy(undiciError('BodyTimeoutError', 'UND_ERR_BODY_TIMEOUT', 'Body Timeout Error'));
      };
      socket.setTimeout(bodyTimeout);
      socket.on('timeout', onTimeout);
      req.once('close', () => socket.removeListener('timeout', onTimeout));
    });
  }

  // requests under way finish
  close() {
    this.closed = true;
    return Promise.all(this._inner.map(x => x.close())).then(() => {});
  }

  destroy() {
    this.destroyed = true;
    return Promise.all(this._inner.map(x => x.destroy())).then(() => {});
  }
}

// tls and socket options, or a connect function
const connectSocket = (secure, options, connect = {}, connectTimeout = 10000, callback) => {
  if (typeof connect === 'function') {
    connect({ ...options, hostname: options.host, protocol: secure ? 'https:' : 'http:' }, callback);
    return;
  }
  const { timeout = connectTimeout, socketPath = null, ...socketOptions } = connect;
  const socket = (secure ? tls : net).connect({ ...options, ...socketOptions, path: socketPath });
  if (timeout) {
    const timer = setTimeout(() => socket.destroy(undiciError('ConnectTimeoutError', 'UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error')), timeout);
    const done = () => clearTimeout(timer);
    socket.once(secure ? 'secureConnect' : 'connect', done).once('close', done);
  }
  return socket;
};

// one origin's sockets, kept in an http agent
class OriginDispatcher extends Dispatcher {
  constructor(origin, options, maxSockets) {
    super(options);
    const { protocol, origin: name } = new URL(origin), secure = protocol === 'https:';
    const { connect, connectTimeout, pipelining, keepAliveTimeout = 4000, keepAliveMaxTimeout = 600000 } = this.options;
    this.origin = name;
    this._active = 0;
    const agent = this._agent = new (secure ? HttpsAgent : HttpAgent)({ keepAlive: pipelining !== 0, maxSockets, timeout: Math.min(keepAliveTimeout, keepAliveMaxTimeout) });
    agent.createConnection = (options, callback) => connectSocket(secure, options, connect, connectTimeout, callback);
    const { addRequest } = agent;
    agent.addRequest = (req, options) => {
      this._active++;
      req.once('close', () => this._active--);
      addRequest.call(agent, req, options);
    };
  }

  _routeOpen(url) {
    if (url.origin !== this.origin) throw errInvalidArgument(`${this.constructor.name} is for ${this.origin}, not ${url.origin}`);
    return { agent: this._agent };
  }

  close() {
    this._agent.keepAlive = false;
    for (const sockets of Object.values(this._agent.freeSockets)) for (const socket of sockets) socket.destroy();
    return super.close();
  }

  destroy() {
    this._agent.destroy();
    return super.destroy();
  }
}

export class Client extends OriginDispatcher {
  constructor(origin, options) {
    super(origin, options, 1);
  }
}

export class Pool extends OriginDispatcher {
  constructor(origin, { factory, ...options } = {}) {
    super(origin, options, options.connections ?? Infinity);
    this._factory = factory;
  }

  // one request per client, more are made while all are busy
  _routeOpen(url) {
    if (this._factory === undefined) return super._routeOpen(url);
    const { connections, ...options } = this.options;
    let client = this._inner.find(x => x._active === 0);
    if (!client && this._inner.length < (connections ?? Infinity)) this._inner.push(client = this._factory(this.origin, options));
    return (client ?? this._inner[0])._route(url);
  }
}

const makePool = (origin, options) => new Pool(origin, options);

// a dispatcher per origin
export class Agent extends Dispatcher {
  constructor({ factory = makePool, ...options } = {}) {
    super(options);
    this._factory = factory;
    this._origins = new Map();
  }

  _routeOpen(url) {
    let inner = this._origins.get(url.origin);
    if (inner === undefined) {
      this._origins.set(url.origin, inner = this._factory(url.origin, { ...this.options }));
      this._inner.push(inner);
    }
    return inner._route(url);
  }
}

const basicAuth = (user, password) => `Basic ${Buffer.from(`${decodeURIComponent(user)}:${decodeURIComponent(password)}`).toString('base64')}`;

// https tunnels through CONNECT, http only with proxyTunnel
export class ProxyAgent extends Dispatcher {
  constructor(options) {
    if (typeof options === 'string' || options instanceof URL) options = { uri: options };
    if (!options?.uri) throw errInvalidArgument('Proxy uri is mandatory');
    const { uri, auth, token, headers, requestTls, proxyTls, proxyTunnel, factory = makePool, clientFactory = makePool, ...rest } = options;
    if (rest.connect) throw errInvalidArgument('ProxyAgent connects by proxyTls and requestTls, not connect');
    super(rest);
    const proxy = this._proxy = new URL(uri), secure = proxy.protocol === 'https:', host = proxy.hostname.replace(/^\[(.*)\]$/, '$1');
    if (proxy.protocol !== 'http:' && !secure) throw errInvalidArgument(`Proxy protocol "${proxy.protocol}" is not supported by porffor`);
    if (auth && token) throw errInvalidArgument('opts.auth cannot be used in combination with opts.token');
    this._headers = { ...headers };
    if (auth || token || proxy.username) this._headers['proxy-authorization'] = auth ? `Basic ${auth}` : token || basicAuth(proxy.username, proxy.password);
    this._tunnelAll = proxyTunnel === true;

    const address = { host, port: +proxy.port || (secure ? 443 : 80), servername: net.isIP(host) ? '' : host };
    const connectProxy = (options, callback) => {
      const socket = connectSocket(secure, address, proxyTls, rest.connectTimeout);
      callback(null, socket);
    };
    this._client = clientFactory(proxy.origin, { connect: connectProxy });
    this._forward = factory(proxy.origin, { ...rest, connect: connectProxy });
    this._tunnels = new Agent({ ...rest, factory, connect: (options, callback) => this._tunnel(options, requestTls, callback) });
    this._inner.push(this._client, this._forward, this._tunnels);
  }

  _routeOpen(url) {
    if (url.protocol === 'https:' || this._tunnelAll) return this._tunnels._route(url);
    return { ...this._forward._route(this._proxy), path: url.origin + url.pathname + url.search, headers: this._headers };
  }

  _tunnel({ host, port, protocol, servername }, requestTls, callback) {
    const target = `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
    const req = request({ ...this._client._route(this._proxy), method: 'CONNECT', path: target, headers: { host: target, ...this._headers } });
    req.on('error', callback);
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return callback(undiciError('AbortError', 'UND_ERR_ABORTED', `Proxy response (${res.statusCode}) !== 200 when HTTP Tunneling`));
      }
      callback(null, protocol === 'https:' ? tls.connect({ servername, ...requestTls, host, socket }) : socket);
    });
    req.end();
  }
}

// "host", ".host", "*.host" and "*", each with an optional port
const parseNoProxy = list => list.split(/[,\s]+/).filter(Boolean).map(entry => {
  const [ , name, port ] = /^(\[.+\]|[^:]+|.*:.*:.*?)(?::(\d+))?$/.exec(entry) ?? [ entry, entry ];
  return { host: name.replace(/^\[(.*)\]$/, '$1').replace(/^\*?\./, '').replace(/(.)\.$/, '$1').toLowerCase(), port: +port || 0 };
});

export class EnvHttpProxyAgent extends Dispatcher {
  constructor(options = {}) {
    const { httpProxy, httpsProxy, noProxy, requestTls, proxyTls, proxyTunnel, factory, clientFactory, ...rest } = options;
    super(rest);
    // connect is for direct origins
    const env = process.env, proxyOptions = { ...rest, connect: undefined, requestTls, proxyTls, proxyTunnel, factory, clientFactory };
    const httpUri = httpProxy ?? env.http_proxy ?? env.HTTP_PROXY, httpsUri = httpsProxy ?? env.https_proxy ?? env.HTTPS_PROXY;
    this._noProxy = noProxy;
    this._direct = new Agent({ ...rest, factory });
    this._http = httpUri ? new ProxyAgent({ ...proxyOptions, uri: httpUri }) : this._direct;
    this._https = httpsUri ? new ProxyAgent({ ...proxyOptions, uri: httpsUri }) : this._http;
    this._inner.push(this._direct, this._http, this._https);
  }

  _routeOpen(url) {
    const secure = url.protocol === 'https:', host = url.hostname.replace(/^\[(.*)\]$/, '$1').replace(/(.)\.$/, '$1').toLowerCase(), port = +url.port || (secure ? 443 : 80);
    const direct = parseNoProxy(this._noProxy ?? process.env.no_proxy ?? process.env.NO_PROXY ?? '')
      .some(x => (!x.port || x.port === port) && (x.host === '*' || x.host === host || host.endsWith(`.${x.host}`)));
    return (direct ? this._direct : secure ? this._https : this._http)._route(url);
  }
}

export const getGlobalDispatcher = () => {
  if (currentDispatcher() === null) setGlobalDispatcher(new Agent());
  return currentDispatcher();
};

// fetch and its classes already are the globals
export const install = () => {};

export { fetch, setGlobalDispatcher, Headers, Request, Response, FormData };

export default {
  Dispatcher, Client, Pool, Agent, ProxyAgent, EnvHttpProxyAgent, setGlobalDispatcher, getGlobalDispatcher, install,
  fetch, Headers, Request, Response, FormData
};
