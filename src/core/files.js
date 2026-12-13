/**
 * Files a service is made of, written and read without being led elsewhere.
 *
 * A file is written to a new temporary name beside it (created, never opened if it is there)
 * with its mode set before anything is in it, then renamed over the old one: nobody reads half a
 * file, and nobody reads a secret before its mode is set. A file is read without following a
 * symbolic link: a log file swapped for a link does not make root read another file.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/**
 * @param {string} file
 * @param {string} content
 * @param {{ mode?: number, owner?: { uid: number, gid: number } }} [options]
 */
export const writeFileSafely = (file, content, { mode = 0o644, owner } = {}) => {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, mode);
  try {
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, mode);
      if (owner) fs.fchownSync(fd, owner.uid, owner.gid);
    }
    fs.writeSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
};

/** The text of a file, or null when it is not there, cannot be read, or is a symbolic link. */
export const readFileSafely = (file) => {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) return null;
    return fs.readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
};

/** The last lines of a file, read as readFileSafely reads it, or null. */
export const tailFile = (file, lines) => {
  const text = readFileSafely(file);
  if (text === null) return null;
  return text.split(/\r?\n/).filter((line, index, all) => line !== '' || index < all.length - 1).slice(-lines).join('\n');
};

/** A value for a POSIX shell, in single quotes: nothing inside is read by the shell. */
export const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
