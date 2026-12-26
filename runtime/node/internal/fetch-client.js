// fetch() over node:http and node:https
import { request as httpRequest } from '../http.js';
import { request as httpsRequest } from '../https.js';
import { Buffer } from '../buffer.js';
import { hash } from '../crypto.js';
import { URL } from '../url.js';
import { Headers, Request, Response } from './fetch.js';
import { errInvalidArgType } from './errors.js';
import { Transform, finished, pipeline } from '../stream.js';
import { constants, createBrotliDecompress, createGunzip, createInflate, createInflateRaw, createZstdDecompress } from '../zlib.js';
import { newReadableStreamFromStreamReadable, newStreamReadableFromReadableStream } from './webstreams/adapters.js';
import { ReadableStream } from './webstreams/readablestream.js';

// undici's, null for http's own agents
let globalDispatcher = null;
export const getGlobalDispatcher = () => globalDispatcher;
export const setGlobalDispatcher = dispatcher => {
  if (typeof dispatcher?.dispatch !== 'function' && typeof dispatcher?._route !== 'function') throw errInvalidArgType('agent', 'Dispatcher', dispatcher);
  globalDispatcher = dispatcher;
};

const redirectStatuses = [ 301, 302, 303, 307, 308 ];
const nullBodyStatuses = [ 101, 204, 205, 304 ];

const fetchFailed = cause => Object.assign(new TypeError('fetch failed'), { cause });

// data:[<mediatype>][;base64],<data>
const fetchData = url => {
  const href = url.href.slice(5);
  const comma = href.indexOf(',');
  if (comma === -1) throw fetchFailed(new TypeError('invalid data: URL'));
  let type = href.slice(0, comma).trim();
  const base64 = /;\s*base64$/i.test(type);
  if (base64) type = type.replace(/;\s*base64$/i, '');
  const data = href.slice(comma + 1).replace(/%([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const body = base64 ? Buffer.from(data.replace(/[\t\n\f\r ]/g, ''), 'base64') : Buffer.from(data, 'latin1');
  return new Response(body, { status: 200, statusText: 'OK', headers: { 'content-type': type || 'text/plain;charset=US-ASCII' } });
};

// servers cut compressed bodies short
const lenient = { flush: constants.Z_SYNC_FLUSH, finishFlush: constants.Z_SYNC_FLUSH };
const lenientBrotli = { flush: constants.BROTLI_OPERATION_FLUSH, finishFlush: constants.BROTLI_OPERATION_FLUSH };

// "deflate" is zlib or raw, the first byte tells
class InflateAny extends Transform {
  _inflate = null;

  _transform(chunk, encoding, callback) {
    if (this._inflate === null) {
      this._inflate = (chunk[0] & 15) === 8 ? createInflate(lenient) : createInflateRaw(lenient);
      this._inflate.on('data', data => {
        if (!this.push(data)) this._inflate.pause();
      });
      this._inflate.on('error', err => this.destroy(err));
    }
    this._inflate.write(chunk, callback);
  }

  _read(n) {
    this._inflate?.resume();
    super._read(n);
  }

  _flush(callback) {
    // bytes after the end of the data already ended it
    if (this._inflate === null || this._inflate.readableEnded) return callback();
    this._inflate.on('end', callback).end();
  }

  _destroy(err, callback) {
    this._inflate?.destroy();
    callback(err);
  }
}

// a table of functions only keeps the ones the program names
const decoder = coding => {
  switch (coding) {
    case 'gzip': case 'x-gzip': return createGunzip(lenient);
    case 'deflate': return new InflateAny();
    case 'br': return createBrotliDecompress(lenientBrotli);
    case 'zstd': return createZstdDecompress();
  }
};
const supportedCodings = [ 'gzip', 'x-gzip', 'deflate', 'br', 'zstd' ];

// unknown encodings pass through
const decodeBody = (res, encoding) => {
  const codings = encoding === null ? [] : encoding.toLowerCase().split(',').map(x => x.trim());
  if (codings.length > 5) throw new Error(`too many content-encodings in response: ${codings.length}, maximum allowed is 5`);
  if (codings.length === 0 || !codings.every(x => supportedCodings.includes(x))) return res;
  return pipeline(res, ...codings.reverse().map(decoder), () => {});
};

// one of the strongest algorithm's hashes has to match
const integrityMatches = (bytes, integrity) => {
  const hashes = integrity.split(' ').map(x => /^(sha256|sha384|sha512)-([^?]*)/.exec(x)).filter(Boolean);
  if (hashes.length === 0) return true;
  const strongest = hashes.map(x => x[1]).sort().at(-1), actual = hash(strongest, bytes, 'base64url');
  return hashes.some(x => x[1] === strongest && x[2].replaceAll('+', '-').replaceAll('/', '_').replace(/={1,2}$/, '') === actual);
};

// checked before any is handed out
const checkIntegrity = async (response, integrity) => {
  const bytes = response.body === null ? null : await response.bytes();
  if (bytes === null || !integrityMatches(bytes, integrity)) throw fetchFailed(new Error('integrity mismatch'));
  response._body = bytes;
  response.bodyUsed = false;
  return response;
};

const send = (request, url, redirects, resolve, reject) => {
  if (url.protocol === 'data:') {
    try {
      return resolve(fetchData(url));
    } catch (err) {
      return reject(err);
    }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return reject(fetchFailed(new TypeError(`URL scheme "${url.protocol.slice(0, -1)}" is not supported.`)));

  const headers = {};
  for (const [ name, value ] of request.headers) headers[name] = value;
  const body = request._body;
  const streaming = body instanceof ReadableStream;
  if (body !== null && headers['content-length'] === undefined) {
    if (streaming) headers['transfer-encoding'] = 'chunked';
      else headers['content-length'] = String(Buffer.byteLength(body));
  }
  headers['user-agent'] ??= 'node';
  headers['accept-encoding'] ??= headers.range !== undefined ? 'identity' : url.protocol === 'https:' ? 'br, gzip, deflate, zstd' : 'gzip, deflate';

  const dispatcher = request._dispatcher ?? globalDispatcher;
  let route;
  if (dispatcher) {
    try {
      if (dispatcher.dispatch !== undefined || typeof dispatcher._route !== 'function') throw new TypeError('porffor does not support a dispatcher of your own');
      route = dispatcher._route(url);
    } catch (err) {
      return reject(fetchFailed(err));
    }
  }

  const signal = request._signal;
  let source = null;
  const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { ...route, method: request.method, headers: { ...headers, ...route?.headers } }, res => {
    const status = res.statusCode;
    if (redirectStatuses.includes(status) && res.headers.location !== undefined && request.redirect !== 'manual') {
      res.resume();
      if (request.redirect === 'error') return reject(fetchFailed(new TypeError('unexpected redirect')));
      if (redirects >= 20) return reject(fetchFailed(new TypeError('redirect count exceeded')));
      if (streaming && status !== 303) return reject(fetchFailed(new TypeError('a streamed body can not be sent again')));

      let next;
      try {
        next = new URL(res.headers.location, url);
      } catch (err) {
        return reject(fetchFailed(err));
      }
      // 303s, and 301/302 after a POST, continue as a GET without a body
      const asGet = (status === 303 && request.method !== 'HEAD') || ((status === 301 || status === 302) && request.method === 'POST');
      const nextRequest = new Request(next.href, {
        method: asGet ? 'GET' : request.method,
        headers: request.headers,
        body: asGet || request.method === 'GET' || request.method === 'HEAD' ? null : body,
        redirect: request.redirect,
        dispatcher: request._dispatcher,
        signal
      });
      if (asGet) for (const name of [ 'content-encoding', 'content-language', 'content-length', 'content-location', 'content-type' ]) nextRequest.headers.delete(name);
      // credentials stay with the origin they were meant for
      if (next.origin !== url.origin) for (const name of [ 'authorization', 'proxy-authorization', 'cookie' ]) nextRequest.headers.delete(name);
      return send(nextRequest, next, redirects + 1, resolve, reject);
    }

    // the body streams in after the response resolves
    const responseHeaders = new Headers();
    for (let i = 0; i < res.rawHeaders.length; i += 2) responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
    const empty = nullBodyStatuses.includes(status) || request.method === 'HEAD';
    if (empty) res.resume();
    const response = new Response(null, { status, statusText: res.statusMessage, headers: responseHeaders });
    if (!empty) {
      try {
        source = response._source = decodeBody(res, responseHeaders.get('content-encoding'));
      } catch (err) {
        req.destroy();
        return reject(fetchFailed(err));
      }
      response._toWeb = newReadableStreamFromStreamReadable;
      response._toError = cause => signal?.aborted ? signal.reason : new TypeError('terminated', { cause });
    }
    response.url = url.href;
    response.redirected = redirects > 0;
    resolve(response);
  });

  dispatcher?._watch(req);
  req.on('error', err => reject(fetchFailed(err)));
  if (signal) {
    const onAbort = () => {
      source?.destroy(signal.reason);
      req.destroy();
      reject(signal.reason);
    };
    const onDone = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    // decoding can outlast the request
    req.once('close', () => source === null ? onDone() : finished(source, onDone));
  }
  if (!streaming) return req.end(body ?? undefined);
  request.bodyUsed = true;
  const upload = newStreamReadableFromReadableStream(body);
  upload.on('error', err => reject(fetchFailed(err)));
  pipeline(upload, req, () => {});
};

export function fetch(input, init = undefined) {
  return new Promise((resolve, reject) => {
    const request = new Request(input, init);
    let url;
    try {
      url = new URL(request.url);
    } catch (err) {
      throw Object.assign(new TypeError(`Failed to parse URL from ${request.url}`), { cause: err });
    }
    if (request._signal?.aborted) throw request._signal.reason;
    send(request, url, 0, request.integrity ? response => resolve(checkIntegrity(response, request.integrity)) : resolve, reject);
  });
}
