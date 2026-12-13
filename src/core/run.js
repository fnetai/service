/**
 * Running a command of the system.
 *
 * Always a file and an argument array, never a shell string: a service name, a path or an
 * argument reaches the command as one argument, whatever characters it holds. The result is
 * returned, not thrown; the caller decides what an exit code means (launchctl print exits 113 for
 * a service that is not loaded, systemctl is-enabled exits 1 for a disabled one).
 */

import { execFile } from 'node:child_process';

/**
 * @typedef {Object} RunResult
 * @property {string} file
 * @property {string[]} args
 * @property {number} code - the exit code; 127 when the command is not found, -1 when it was
 *   killed (timed out)
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * @param {string} file - the program
 * @param {string[]} args
 * @param {{ timeout?: number, env?: Record<string, string> }} [options]
 * @returns {Promise<RunResult>}
 */
export const run = (file, args, { timeout = 60_000, env } = {}) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        timeout,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
        ...(env ? { env: { ...process.env, ...env } } : {})
      },
      (error, stdout, stderr) => {
        let code = 0;
        if (error) {
          if (typeof error.code === 'number') code = error.code;
          else if (error.code === 'ENOENT') code = 127;
          else if (error.killed || error.signal) code = -1;
          else code = 1;
        }
        resolve({
          file,
          args,
          code,
          stdout: stdout ?? '',
          stderr: (stderr ?? '') || (error && typeof error.code !== 'number' ? String(error.message) : '')
        });
      }
    );
  });

/** True when the process runs as root (never on Windows). */
export const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0;

/** Waits ms milliseconds. */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
