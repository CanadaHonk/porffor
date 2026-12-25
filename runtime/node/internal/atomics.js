import { Timeout, startTimer, cancelTimer } from './loop.js';

// waitAsync timeouts don't keep the process alive
__Porffor_atomics_setWaitTimer((callback, ms) => {
  const timer = startTimer(new Timeout(callback, Math.min(Math.ceil(ms), 2147483647), [], false).unref());
  return () => cancelTimer(timer);
});
