// shared by tty.WriteStream and stdio
import process from '../process.js';
import { cursorTo, moveCursor, clearLine, clearScreenDown } from './readline/callbacks.js';

// node's lib/internal/tty.js color detection
const COLORS_2 = 1, COLORS_16 = 4, COLORS_256 = 8, COLORS_16m = 24;
const TERM_ENVS = [ 'eterm', 'cons25', 'console', 'cygwin', 'dtterm', 'gnome', 'hurd', 'jfbterm', 'konsole', 'kterm', 'mlterm', 'mosh', 'putty', 'st', 'terminator', 'tmux', 'vt100', 'xterm' ];
const TERM_ENVS_REG_EXP = [ /ansi/, /color/, /linux/, /direct/, /^con[0-9]*x[0-9]/, /^rxvt/, /^screen/, /^xterm/, /^vt100/, /^vt220/ ];

export const terminal = {
  cursorTo(x, y, callback) { return cursorTo(this, x, y, callback); },
  moveCursor(dx, dy, callback) { return moveCursor(this, dx, dy, callback); },
  clearLine(dir, callback) { return clearLine(this, dir, callback); },
  clearScreenDown(callback) { return clearScreenDown(this, callback); },
  getWindowSize() { return [ this.columns, this.rows ]; },

  getColorDepth(env = process.env) {
    if (env.FORCE_COLOR !== undefined) {
      switch (env.FORCE_COLOR) {
        case '': case '1': case 'true': return COLORS_16;
        case '2': return COLORS_256;
        case '3': return COLORS_16m;
        default: return COLORS_2;
      }
    }
    if (env.NODE_DISABLE_COLORS !== undefined || env.NO_COLOR !== undefined || env.TERM === 'dumb') return COLORS_2;
    if (env.TMUX) return COLORS_16m;
    if (env.CI) {
      if ([ 'APPVEYOR', 'BUILDKITE', 'CIRCLECI', 'DRONE', 'GITEA_ACTIONS', 'GITHUB_ACTIONS', 'GITLAB_CI', 'TRAVIS' ].some(name => name in env) || env.CI_NAME === 'codeship') return COLORS_256;
      return COLORS_2;
    }
    if ('TEAMCITY_VERSION' in env) return /^(9\.(0*[1-9]\d*)\.|\d{2,}\.)/.test(env.TEAMCITY_VERSION) ? COLORS_16 : COLORS_2;
    switch (env.TERM_PROGRAM) {
      case 'iTerm.app':
        return !env.TERM_PROGRAM_VERSION || /^[0-2]\./.test(env.TERM_PROGRAM_VERSION) ? COLORS_256 : COLORS_16m;
      case 'HyperTerm': case 'MacTerm': return COLORS_16m;
      case 'Apple_Terminal': return COLORS_256;
    }
    if (env.COLORTERM === 'truecolor' || env.COLORTERM === '24bit') return COLORS_16m;
    if (env.TERM) {
      if (/truecolor/.test(env.TERM)) return COLORS_16m;
      if (env.TERM.startsWith('xterm-256')) return COLORS_256;
      const term = env.TERM.toLowerCase();
      if (TERM_ENVS.includes(term) || TERM_ENVS_REG_EXP.some(x => x.test(term))) return COLORS_16;
    }
    return env.COLORTERM ? COLORS_16 : COLORS_2;
  },

  hasColors(count, env) {
    if (env === undefined && (count === undefined || (typeof count === 'object' && count !== null))) {
      env = count;
      count = 16;
    }
    return count <= 2 ** this.getColorDepth(env);
  }
};
