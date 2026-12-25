import { Interface as BaseInterface } from '../readline.js';
import { addAbortListener } from '../events.js';
import { abortError } from '../internal/errors.js';
import { validateAbortSignal } from '../internal/validators.js';

export class Interface extends BaseInterface {
  question(query, options) {
    return new Promise((resolve, reject) => {
      const signal = options?.signal;
      validateAbortSignal(signal, 'options.signal');
      if (signal?.aborted) throw abortError(signal.reason);
      const listener = signal && addAbortListener(signal, () => {
        this._questionCancel();
        reject(abortError(signal.reason));
      });
      this._questionReject = reject;
      this._question(query, line => {
        listener?.[Symbol.dispose]();
        resolve(line);
      });
    });
  }
}

export const createInterface = (input, output, completer, terminal) => new Interface(input, output, completer, terminal);

export default { Interface, createInterface };
