import { promises } from '../fs.js';

export const {
  access, appendFile, chmod, chown, constants, copyFile, cp, glob, lchmod, link, lstat, lutimes, mkdir, mkdtemp, mkdtempDisposable, open, opendir, readFile,
  readdir, readlink, realpath, rename, rm, rmdir, stat, statfs, symlink, truncate, unlink, utimes, writeFile
} = promises;

export default promises;
