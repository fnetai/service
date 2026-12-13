/**
 * Reading the configuration of a call: what is checked, and the defaults.
 *
 * Every check is made before anything on the system is touched, and every problem is said at
 * once ("Configuration validation failed:" and one line for each), as 0.1.x did.
 *
 * queries: which service names are allowed · how is the program of a service found · restart
 * always on-failure never · what does restartOnFailure mean
 */

import fs from 'node:fs';
import path from 'node:path';
import { ErrorCode, fail } from './errors.js';

export const ACTIONS = Object.freeze([
  'register', 'unregister', 'start', 'stop', 'enable', 'status', 'health', 'inspect', 'logs'
]);

export const RESTART = Object.freeze(['always', 'on-failure', 'never']);

/**
 * A name is a file name, a launchd label, a systemd unit and a scheduled task at once, so it is
 * kept to what all of them take without quoting: letters, digits, dot, underscore and hyphen,
 * starting with a letter or a digit. Reverse DNS (ai.example.worker) is the custom on macOS.
 */
export const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Names Windows keeps for devices (CON, NUL, COM1, ...), with or without an extension: a folder
 * of that name cannot be made. Refused everywhere, so a name means the same on every platform.
 */
const DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * Why a name is refused, or null. The rules about a trailing dot and device names came with
 * 0.2.0 and are kept for register, so a service 0.1.x registered under such a name can still be
 * stopped and unregistered.
 */
export const nameProblem = (name, registering = true) => {
  if (typeof name !== 'string' || !name.trim()) return 'Service name is required';
  if (!NAME.test(name)) return `Service name '${name}' is not allowed: letters, digits, '.', '_' and '-' only, starting with a letter or a digit, at most 128 characters`;
  if (!registering) return null;
  // Windows drops a dot at the end of a file name: 'foo.' would be the folder of 'foo'.
  if (name.endsWith('.')) return `Service name '${name}' is not allowed: it must not end with '.'`;
  if (DEVICE.test(name)) return `Service name '${name}' is not allowed: Windows keeps it for a device`;
  return null;
};

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Characters no service file can hold: NUL, and line breaks, which would start a new line of a
// unit file or a script. Other control characters are refused with them.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;

const isExecutable = (file) => {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * Finds the program of a service as an absolute path, so the service manager does not have to:
 * launchd and systemd search a short fixed PATH, not the PATH of the person who registered it.
 * @param {string} program - command[0]
 * @param {string} [wdir] - the working directory of the service, for a relative path
 * @returns {string | null}
 */
export const resolveProgram = (program, wdir) => {
  if (path.isAbsolute(program)) return isExecutable(program) ? program : null;
  if (program.includes('/') || program.includes('\\')) {
    const file = path.resolve(wdir || process.cwd(), program);
    return isExecutable(file) ? file : null;
  }
  const extensions = process.platform === 'win32'
    ? ['', ...(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const file = path.join(dir, program + extension);
      if (isExecutable(file)) return file;
    }
  }
  return null;
};

/**
 * @typedef {Object} Config
 * @property {string} action
 * @property {string} name
 * @property {string} [description]
 * @property {string[]} [command]
 * @property {string} [user]
 * @property {Record<string, string>} env
 * @property {string} [wdir] - absolute
 * @property {boolean} system
 * @property {boolean} autoStart
 * @property {'always' | 'on-failure' | 'never'} restart
 * @property {boolean} replace
 * @property {boolean} force
 * @property {number} lines
 */

/**
 * Checks a call and gives it with its defaults.
 * @param {object} input
 * @returns {Config}
 */
export const readConfig = (input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail(ErrorCode.INVALID, 'Configuration object is required');
  }

  const errors = [];
  const { action, name, description, command, user, env, wdir, autoStart, restartOnFailure, restart, system, replace, force, lines } = input;

  if (!ACTIONS.includes(action)) {
    errors.push(`Invalid action '${action}'. Must be one of: ${ACTIONS.join(', ')}`);
  }

  const badName = nameProblem(name, action === 'register');
  if (badName) errors.push(badName);

  const flag = (key, value) => {
    if (value !== undefined && typeof value !== 'boolean') errors.push(`${key} must be a boolean`);
  };
  flag('system', system);
  flag('autoStart', autoStart);
  flag('restartOnFailure', restartOnFailure);
  flag('replace', replace);
  flag('force', force);

  if (restart !== undefined && !RESTART.includes(restart)) {
    errors.push(`restart must be one of: ${RESTART.join(', ')}`);
  }

  if (lines !== undefined && !(Number.isInteger(lines) && lines >= 1 && lines <= 10_000)) {
    errors.push('lines must be a whole number from 1 to 10000');
  }

  let resolvedCommand;
  let resolvedWdir;
  let resolvedEnv = {};

  if (action === 'register') {
    if (typeof description !== 'string' || !description.trim()) {
      errors.push('Service description is required');
    } else if (CONTROL.test(description)) {
      errors.push('Service description must be one line');
    } else if (description.trim().endsWith('\\')) {
      // A unit file line ending with a backslash goes on to the next line.
      errors.push('Service description must not end with a backslash');
    }

    if (wdir !== undefined) {
      if (typeof wdir !== 'string' || !wdir.trim()) errors.push('Working directory must be a path');
      else if (CONTROL.test(wdir)) errors.push('Working directory must not hold control characters');
      else if (!fs.existsSync(wdir) || !fs.statSync(wdir).isDirectory()) errors.push('Working directory does not exist');
      else resolvedWdir = path.resolve(wdir);
      if (resolvedWdir && process.platform !== 'win32' && resolvedWdir.endsWith('\\')) {
        errors.push('Working directory must not end with a backslash');
        resolvedWdir = undefined;
      }
    }

    if (!Array.isArray(command) || command.length === 0) {
      errors.push('Command array is required');
    } else {
      const parts = command.map((part) => (typeof part === 'number' || typeof part === 'boolean' ? String(part) : part));
      const bad = parts.findIndex((part) => typeof part !== 'string' || CONTROL.test(part));
      if (bad !== -1) {
        errors.push(`Command item ${bad} must be a string of one line`);
      } else if (!parts[0].trim()) {
        errors.push('The first item of the command is the program, and it is empty');
      } else {
        const program = resolveProgram(parts[0], resolvedWdir);
        if (!program) errors.push(`The program '${parts[0]}' is not found${path.isAbsolute(parts[0]) ? '' : ' (searched the PATH)'}, or it cannot be run`);
        // Windows runs a .bat or .cmd file through cmd.exe, which reads & and | in its
        // arguments: only a program file itself is taken. Windows also drops dots and spaces at
        // the end of a name ('run.bat.' is run.bat), so the name is read as Windows reads it.
        else if (process.platform === 'win32' && !/\.(exe|com)$/i.test(program.replace(/[. ]+$/, ''))) {
          errors.push(`The program '${parts[0]}' is not an .exe or .com file. A batch file cannot take arguments safely; name the program it runs, or run cmd.exe yourself.`);
        }
        else resolvedCommand = [program, ...parts.slice(1)];
      }
    }

    if (env !== undefined) {
      if (!env || typeof env !== 'object' || Array.isArray(env)) {
        errors.push('Environment variables must be a plain object');
      } else {
        for (const [key, value] of Object.entries(env)) {
          if (!ENV_KEY.test(key)) {
            errors.push(`Environment variable name '${key}' is not allowed`);
            continue;
          }
          const text = typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;
          if (typeof text !== 'string' || CONTROL.test(text)) errors.push(`Environment variable ${key} must be a string of one line`);
          else resolvedEnv[key] = text;
        }
      }
    }

    if (user !== undefined && (typeof user !== 'string' || !/^(NT AUTHORITY\\)?[A-Za-z0-9_][A-Za-z0-9._-]*\$?$/i.test(user))) {
      errors.push('User must be the name of an account');
    }
  }

  if (errors.length > 0) {
    fail(ErrorCode.INVALID, `Configuration validation failed:\n${errors.join('\n')}`, { errors });
  }

  return {
    action,
    name,
    description: description?.trim(),
    command: resolvedCommand,
    user: user || undefined,
    env: resolvedEnv,
    wdir: resolvedWdir,
    system: system ?? true,
    autoStart: autoStart ?? true,
    // restartOnFailure is the 0.1.x option and keeps its meaning: true restarts the program
    // whenever it ends ("if it fails or stops"), false never. restart says it more precisely.
    restart: restart ?? (restartOnFailure === false ? 'never' : 'always'),
    replace: replace ?? false,
    // Acting on a service this node did not write (one of the system, of a package, of another
    // tool) is refused unless the call says force: true.
    force: force ?? false,
    lines: lines ?? 50
  };
};
