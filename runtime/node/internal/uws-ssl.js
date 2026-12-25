// https servers on uWebSockets: its openssl build, linked only by programs making them
import { _configureContext } from '../tls.js';
import * as uws from './uws.js';

Porffor.link`uws-ssl`;
Porffor.link`static openssl`;

Porffor.c`
void *porf_uws_ssl_ctx(int app);
void *porf_uws_ssl(int conn);
void porf_uws_ssl_sni(int app);
void porf_uws_ssl_selected(int conn);
void porf_uws_ssl_resume(int conn);
`;

// without rejectUnauthorized errors go to authorizationError
const verifyClients = (ctx, requestCert, rejectUnauthorized) => {
  Porffor.c`{
  const i32 reject = porf_jv_val(${rejectUnauthorized}) != 0;
  const i32 mode = !porf_jv_val(${requestCert}) ? SSL_VERIFY_NONE : SSL_VERIFY_PEER | (reject ? SSL_VERIFY_FAIL_IF_NO_PEER_CERT : 0);
  SSL_CTX_set_verify((SSL_CTX*)(u64)porf_jv_val(${ctx}), mode, reject ? NULL : porf_tls_verify);
}`;
};

// an https app with the server's tls options
export const createApp = (server, options) => {
  const app = uws.createApp(false, server, true);
  let ctx = 0;
  Porffor.c`${ctx} = (f64)(u64)porf_uws_ssl_ctx((int)porf_jv_val(${app}));`;
  _configureContext(ctx, options, true);
  verifyClients(ctx, options.requestCert === true, options.rejectUnauthorized !== false);
  if (options.SNICallback) Porffor.c`porf_uws_ssl_sni((int)porf_jv_val(${app}));`;
  return app;
};

// resumes the handshake after SNICallback
export const sniSelected = conn => {
  Porffor.c`porf_uws_ssl_selected((int)porf_jv_val(${conn}));`;
};

export const resume = conn => {
  Porffor.c`porf_uws_ssl_resume((int)porf_jv_val(${conn}));`;
};

export const sslOf = conn => {
  let ssl = 0;
  Porffor.c`${ssl} = (f64)(u64)porf_uws_ssl((int)porf_jv_val(${conn}));`;
  return ssl;
};
