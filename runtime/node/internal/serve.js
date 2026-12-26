// fetch-style servers ({ fetch, port }) on the uWebSockets server
import * as uws from './uws.js';
import { Response, incomingRequest } from './fetch.js';
import { STATUS_CODES } from './status.js';
import { writeFd, utf8Length } from './bytes.js';
import { ReadableStream } from './webstreams/readablestream.js';
import { setInterval, clearInterval } from '../timers.js';
import { uvExceptionWithHostPort } from './uv.js';

const HAS_BODY = 1, HTTP_1_0 = 8, NO_HOST = 16;

// bun's default maxRequestBodySize
const maxBodySize = 128 * 1024 * 1024;

const statusLines = [];
const statusLine = response => response.statusText ? `${response.status} ${response.statusText}` : statusLines[response.status] ??= `${response.status} ${STATUS_CODES[response.status] ?? ''}`;

// held until the body is in and the response is out
class Exchange {
  constructor(slot, receiving) {
    this.slot = slot;
    this.receiving = receiving;
    this.responding = true;
    this.piping = false;
    this.aborted = false;
    this.received = 0;
    this.body = null;
    this.controller = null;
    this.onAborted = null;
    this.onWritable = null;
    uws.own(slot, this);
  }

  // read from the connection on demand
  stream() {
    return this.body = new ReadableStream({
      start: controller => {
        this.controller = controller;
      },
      pull: () => {
        if (this.receiving && !this.aborted) uws.pause(this.slot, 0);
      },
      cancel: () => this.discard()
    });
  }

  discard() {
    this.controller = null;
    if (this.receiving && !this.aborted) uws.pause(this.slot, 0);
  }

  responded() {
    this.responding = false;
    if (this.controller !== null && !this.body.locked) {
      this.controller.error(new TypeError('The response was sent before the body was read'));
      this.discard();
    }
    this.release();
  }

  release() {
    if (!this.receiving && !this.responding) uws.release(this.slot);
  }

  _uwsData(chunk, last) {
    this.received += chunk.length;
    if (this.received > maxBodySize) return this.tooLarge();
    if (this.controller !== null && chunk.length > 0) {
      this.controller.enqueue(chunk);
      if (!last && this.controller.desiredSize <= 0) uws.pause(this.slot, 1);
    }
    if (!last) return;
    this.receiving = false;
    this.controller?.close();
    this.controller = null;
    this.release();
  }

  // the slot is released once the connection closes
  tooLarge() {
    if (this.aborted) return;
    this.aborted = true;
    this.controller?.error(new TypeError('Request body is too large'));
    this.controller = null;
    if (this.responding && !this.piping) uws.end(this.slot, '413 Payload Too Large', [ 'connection', 'close' ], '', false, -1, true, true);
      else uws.finish(this.slot, '', -1, true);
  }

  _uwsTrailers() {}

  _uwsAborted() {
    this.aborted = true;
    this.controller?.error(new TypeError('terminated'));
    this.controller = null;
    this.onAborted?.();
    uws.release(this.slot);
  }

  _uwsWritable() {
    this.onWritable?.();
  }
}

// chunked as it is read, with backpressure
const pipeBody = async (exchange, reader) => {
  const { slot } = exchange;
  exchange.piping = true;
  exchange.onAborted = () => {
    reader.cancel().catch(() => {});
    exchange.onWritable?.();
  };
  try {
    for (let chunk; !exchange.aborted && !(chunk = await reader.read()).done;) {
      if (!uws.write(slot, chunk.value, -1)) await new Promise(resolve => exchange.onWritable = resolve);
    }
  } catch {
    // a body that errors cuts the response off
    if (!exchange.aborted) uws.connClose(uws.connOf(slot), 0);
  }
  if (exchange.aborted) return;
  uws.finish(slot, '', -1, false);
  exchange.responded();
};

// headers to send, without the ones the server sets itself
const sendHeaders = response => {
  if (response._headers === null) return response._contentType === null ? [] : [ 'content-type', response._contentType ];
  const list = response._headers._entries(), out = [];
  for (let i = 0; i < list.length; i += 2) {
    const name = list[i];
    if (name !== 'content-length' && name !== 'transfer-encoding' && name !== 'connection') out.push(name, list[i + 1]);
  }
  return out;
};

const done = (slot, exchange) => {
  if (exchange === null) uws.release(slot);
    else exchange.responded();
};

const respond = (slot, method, response, exchange) => {
  if (!(response instanceof Response)) response = new Response(`fetch handler did not return a Response (got ${typeof response})`, { status: 500 });
  const headers = sendHeaders(response);
  const body = response._source ? response.body : response._body ?? '';
  const noBody = method === 'HEAD' || response.status === 204 || response.status === 304;
  if (body instanceof ReadableStream && !noBody) {
    uws.writeHead(slot, statusLine(response), headers, -1, true, true);
    pipeBody(exchange ?? new Exchange(slot, false), body.getReader());
    return;
  }
  uws.end(slot, statusLine(response), headers, body, noBody, noBody && method === 'HEAD' ? (typeof body === 'string' ? utf8Length(body) : body.byteLength) : -1, false, true);
  done(slot, exchange);
};

export const serve = options => {
  const fetch = options.fetch;
  const port = Number(options.port ?? process.env.PORT ?? 3000);
  const host = options.hostname ?? '';
  const server = { port, hostname: host || '0.0.0.0', development: false, pendingRequests: 0 };

  const failed = (slot, err, exchange) => {
    if (typeof options.error === 'function') {
      let response;
      try {
        response = options.error.call(server, err);
      } catch {}
      if (response instanceof Response) return respond(slot, 'GET', response, exchange);
    }
    writeFd(2, `${err?.stack ?? err}\n`);
    uws.end(slot, '500 Internal Server Error', [], 'Internal Server Error', false, -1, false, true);
    done(slot, exchange);
  };

  const conns = new Set();
  const app = uws.createApp(true, {
    _uwsConnection(conn) {
      conns.add(conn);
      return { _uwsClose: () => conns.delete(conn), _uwsClientError() {}, _uwsWritable() {} };
    },
    _uwsRequest: (socket, slot, method, url, raw, flags, body, host) => onRequest(slot, method, url, raw, flags, body, host)
  });

  const onRequest = (slot, method, url, raw, flags, body, host) => {
    if ((flags & (NO_HOST | HTTP_1_0)) === NO_HOST) {
      uws.end(slot, '400 Bad Request', [ 'connection', 'close' ], '', false, -1, true, true);
      return uws.release(slot);
    }
    let exchange = (flags & HAS_BODY) !== 0 && body === null ? new Exchange(slot, true) : null;
    const request = incomingRequest(method, `http://${host ?? `localhost:${server.port}`}${url}`, raw, exchange === null ? body : exchange.stream());
    let result;
    try {
      result = fetch.call(options, request, server);
    } catch (err) {
      return failed(slot, err, exchange);
    }
    if (result === null || typeof result !== 'object' || typeof result.then !== 'function') return respond(slot, method, result, exchange);
    // an async handler that never waited is settled already: answer now rather than from a job
    if (Object.getPrototypeOf(result) === Promise.prototype && __Porffor_promise_state(result) !== 0) {
      if (__Porffor_promise_state(result) === 1) return respond(slot, method, __Porffor_promise_result(result), exchange);
      __Porffor_promise_setHandled(result);
      return failed(slot, __Porffor_promise_result(result), exchange);
    }

    exchange ??= new Exchange(slot, false);
    server.pendingRequests++;
    exchange.onAborted = () => server.pendingRequests--;
    const settled = () => {
      if (exchange.aborted) return false;
      exchange.onAborted = null;
      server.pendingRequests--;
      return true;
    };
    result.then(response => {
      if (settled()) respond(slot, method, response, exchange);
    }, err => {
      if (settled()) failed(slot, err, exchange);
    });
  };

  const err = uws.listen(app, host, port);
  if (err < 0) throw uvExceptionWithHostPort(err, 'listen', host || '0.0.0.0', port);
  server.port = uws.address(app, 2).port;
  // connections still sending a request's headers after 10s are dropped, as uWebSockets' own timeout would
  const headersTimeout = setInterval(() => {
    for (const conn of conns) if (uws.receiving(conn) > 10000) uws.connClose(conn, 0);
  }, 1000).unref();
  server.stop = closeActiveConnections => {
    clearInterval(headersTimeout);
    uws.close(app);
    if (closeActiveConnections) for (const conn of conns) uws.connClose(conn, 0);
  };
  writeFd(2, `listening on http://${host || 'localhost'}:${server.port}\n`);
  return server;
};

// `export default { fetch }` entry modules
export const serveDefault = value => {
  if (value !== null && typeof value === 'object' && typeof value.fetch === 'function') serve(value);
};
