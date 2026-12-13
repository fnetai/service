/**
 * macOS: launchd.
 *
 * A system service is a LaunchDaemon (/Library/LaunchDaemons, the system domain, root). A
 * service of a user is a LaunchAgent (~/Library/LaunchAgents, the gui/<uid> domain of that user).
 *
 * How the actions map, each tried on macOS 27:
 *   register    write the plist; autoStart: enable when disabled, and bootstrap (RunAtLoad
 *               starts it), else disable, and do not load it. A loaded job with KeepAlive starts
 *               at once whatever RunAtLoad says, so not loading it is the only way it does not run.
 *   start       enable when disabled, bootstrap when not loaded, kickstart when not running
 *   stop        bootout. `launchctl stop` and `launchctl kill` end the process, and launchd
 *               starts it again (KeepAlive); only unloading stops it. A service that does not
 *               start by itself is disabled again, so the next login does not load it.
 *   status      launchctl print: 113 when not loaded; state, pid and last exit code otherwise.
 *               Readable for a system service without root.
 *   logs        the StandardOutPath and StandardErrorPath files the plist names
 *
 * Environment variables of a system service are not in its plist: `launchctl print system/...`
 * shows a daemon's environment to any user of the Mac. They are in a file of their own, readable
 * by the service's account only, which dash reads before it becomes the program (exec: the same
 * process, the program's pid). macOS then shows the daemon as "dash" in Login Items.
 * A service of a user keeps its variables in its plist, readable by the user only, and runs its
 * program directly: its own domain (gui/<uid>) is the user's and root's, and Login Items and
 * the notification of macOS name the program itself.
 *
 * queries: how does @fnet/service stop a launchd service · why does launchctl stop not stop it ·
 * where is the plist of a service · LaunchAgent or LaunchDaemon · environment of a launchd job
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ErrorCode, fail, failedCommand } from './core/errors.js';
import { run, isRoot, sleep } from './core/run.js';
import { readFileSafely, shellQuote, tailFile, writeFileSafely } from './core/files.js';
import { renderPlist } from './darwin/plist.js';

export const ServiceStatus = {
  RUNNING: 'running',
  STOPPED: 'stopped',
  FAILED: 'failed',
  UNKNOWN: 'unknown'
};

const LAUNCHCTL = '/bin/launchctl';
const PLUTIL = '/usr/bin/plutil';
const NOT_LOADED = 113;
const MARK = '<!-- Written by @fnet/service';

/**
 * Reads the environment file given as $1, then becomes the program given after it. Run by dash:
 * macOS's /bin/sh is bash, where UID, EUID, PPID, SHELLOPTS, BASHOPTS and BASH_VERSINFO are
 * read-only, and a file that sets one stops before the program starts. dash keeps none of them.
 */
const ENV_LAUNCHER = 'set -a && . "$1" && set +a && shift && exec "$@"';
const LAUNCHER_SHELL = fs.existsSync('/bin/dash') ? '/bin/dash' : '/bin/sh';
const BASH_KEEPS = ['UID', 'EUID', 'PPID', 'SHELLOPTS', 'BASHOPTS', 'BASH_VERSINFO', 'BASHPID', 'GROUPS', 'FUNCNAME', 'BASH_ARGV0'];

const where = (name, system) => {
  const home = os.homedir();
  const support = system ? '/Library/Application Support/fnet-service' : path.join(home, 'Library/Application Support/fnet-service');
  return {
    domain: system ? 'system' : `gui/${os.userInfo().uid}`,
    plist: system ? `/Library/LaunchDaemons/${name}.plist` : path.join(home, 'Library/LaunchAgents', `${name}.plist`),
    logs: system ? path.join('/Library/Logs/fnet-service', name) : path.join(home, 'Library/Logs/fnet-service', name),
    support: path.join(support, name),
    environment: path.join(support, name, 'environment')
  };
};

const target = (name, system) => `${where(name, system).domain}/${name}`;

/**
 * A system service is changed by root only; a service of a user by that user, not by root
 * (under sudo, the home and the uid would be root's, and the service would be registered for
 * root).
 */
const mayChange = (name, system, action) => {
  if (system && !isRoot()) {
    fail(
      ErrorCode.NEEDS_ROOT,
      `The service '${name}' is a system service (a LaunchDaemon), and ${action} needs root. Run it as root (sudo), or use system: false for a service of this user.`
    );
  }
  if (!system && isRoot()) {
    fail(
      ErrorCode.INVALID,
      `The service '${name}' is a service of a user (system: false), and this process runs as root: it would belong to root. Run it as the user, without sudo.`
    );
  }
};

/**
 * Whose plist it is: 'ours' (it carries the mark), 'legacy' (written by @fnet/service 0.1.x,
 * which began with a line break and indented its XML declaration), 'foreign', or null when there
 * is none.
 */
const ownership = (name, system) => {
  const text = readFileSafely(where(name, system).plist);
  if (text === null) return fs.existsSync(where(name, system).plist) ? 'foreign' : null;
  if (text.includes(MARK)) return 'ours';
  if (/^\n[ \t]+<\?xml /.test(text)) return 'legacy';
  return 'foreign';
};

const mayTouch = async (name, system, config, action) => {
  // A job loaded under this name without a plist at this node's place (from /Library/LaunchAgents,
  // a vendor's folder) is not this node's either.
  const owner = ownership(name, system) ?? ((await describe(name, system)) ? 'foreign' : null);
  if (owner === 'foreign' && !config.force) {
    fail(
      ErrorCode.FOREIGN,
      `The service '${name}' was not registered by @fnet/service (${where(name, system).plist}), so ${action} leaves it alone. Say force: true to ${action} it anyway.`
    );
  }
};

/** The plist, read as JSON, or null. */
const readPlist = async (file) => {
  if (readFileSafely(file) === null) return null;
  const result = await run(PLUTIL, ['-convert', 'json', '-o', '-', file]);
  if (result.code !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
};

/** What launchctl print says of a loaded job, or null when it is not loaded. */
const describe = async (name, system) => {
  const result = await run(LAUNCHCTL, ['print', target(name, system)]);
  if (result.code === NOT_LOADED || result.code !== 0) return null;
  // The job's own fields are indented with one tab; nested blocks with more.
  const field = (key) => result.stdout.match(new RegExp(`^\\t${key} = (.*)$`, 'm'))?.[1]?.trim();
  const pid = Number.parseInt(field('pid') ?? '', 10);
  // "3", or on some versions "78: EX_CONFIG"; "(never exited)" when it has not ended.
  const exit = field('last exit code')?.match(/^(-?\d+)/)?.[1];
  return {
    state: field('state') ?? 'unknown',
    pid: Number.isInteger(pid) ? pid : null,
    lastExitCode: exit !== undefined ? Number(exit) : null,
    signal: field('last terminating signal') ?? null
  };
};

/**
 * Whether launchd keeps the job disabled (launchctl print-disabled). Enabling is written only
 * when it is, so a register does not leave an override behind for every name.
 */
const isDisabled = async (name, system) => {
  const result = await run(LAUNCHCTL, ['print-disabled', where(name, system).domain]);
  const escaped = name.replace(/[.]/g, '\\.');
  return new RegExp(`"${escaped}" => (true|disabled)`).test(result.stdout);
};

const enable = async (name, system) => {
  if (await isDisabled(name, system)) {
    const result = await run(LAUNCHCTL, ['enable', target(name, system)]);
    if (result.code !== 0) failedCommand(`Enabling the service '${name}'`, result);
  }
};

const statusOf = (loaded, registered) => {
  if (!loaded) return registered ? ServiceStatus.STOPPED : ServiceStatus.UNKNOWN;
  if (loaded.state === 'running') return ServiceStatus.RUNNING;
  if ((loaded.lastExitCode !== null && loaded.lastExitCode !== 0) || loaded.signal) return ServiceStatus.FAILED;
  return ServiceStatus.STOPPED;
};

/** Gives the status of a service: running, stopped, failed, or unknown when it is not there. */
export const getServiceStatus = async (name, system = true) => {
  const loaded = await describe(name, system);
  return statusOf(loaded, fs.existsSync(where(name, system).plist));
};

/**
 * The last lines of what the service wrote: its stdout and stderr files. A plist written by
 * 0.1.x names no files; then the unified log of the program is read, as 0.1.x did. Only the
 * plist of the level asked for is read, and log files are read without following a link.
 */
export const getServiceLogs = async (name, lines = 50, system = true) => {
  const plist = await readPlist(where(name, system).plist);
  const parts = [];
  const out = plist?.StandardOutPath;
  const err = plist?.StandardErrorPath;
  const unreadable = [];
  for (const [label, file] of [['stderr', err], ['stdout', out !== err ? out : null]]) {
    if (!file) continue;
    const text = tailFile(file, lines);
    if (text) parts.push(`--- ${label} (${file}) ---\n${text}`);
    else if (text === null && fs.existsSync(file)) unreadable.push(file);
  }
  if (parts.length > 0) return parts.join('\n');
  if (unreadable.length > 0) return `The logs are readable by the service's account and root only: ${unreadable.join(', ')}`;
  if (out || err) return 'No logs found.';

  // A plist written by 0.1.x names no log files: the unified log of its program is all there is.
  const program = plist?.ProgramArguments?.[0] ?? plist?.Program;
  if (program) {
    const result = await run('/usr/bin/log', [
      'show', '--last', '1h', '--style', 'compact',
      '--predicate', `process == "${path.basename(program).replace(/["\\]/g, '')}"`
    ], { timeout: 30_000 });
    const text = result.stdout.split('\n').filter((line) => line && !line.startsWith('Timestamp')).slice(-lines).join('\n');
    if (text) return text;
  }
  return 'No logs found.';
};

/** Health: the status, with the pid and the last exit code, and the logs when it is not running. */
export const checkServiceHealth = async (name, system = true) => {
  const loaded = await describe(name, system);
  const status = statusOf(loaded, fs.existsSync(where(name, system).plist));
  const result = {
    healthy: status === ServiceStatus.RUNNING,
    status,
    pid: loaded?.pid ?? null,
    lastExitCode: loaded?.lastExitCode ?? null,
    timestamp: new Date().toISOString()
  };
  if (!result.healthy && status !== ServiceStatus.UNKNOWN) result.logs = await getServiceLogs(name, 20, system);
  return result;
};

/** The plist of the service, where it is, whether launchd has it loaded, and whose it is. */
export const inspectServiceConfig = async (name, system = true) => {
  for (const level of [system, !system]) {
    const file = where(name, level).plist;
    if (!fs.existsSync(file)) continue;
    const loaded = await describe(name, level);
    return {
      name,
      platform: 'darwin',
      configType: level ? 'macOS LaunchDaemon (System)' : 'macOS LaunchAgent (User)',
      configPath: file,
      configContent: readFileSafely(file),
      serviceLevel: level ? 'system' : 'user',
      loaded: Boolean(loaded),
      registeredBy: { ours: '@fnet/service', legacy: '@fnet/service 0.1.x', foreign: null }[ownership(name, level)],
      timestamp: new Date().toISOString()
    };
  }
  fail(ErrorCode.NOT_FOUND, `Service configuration for "${name}" not found in standard locations.`);
};

const accountOf = async (user) => {
  const uid = await run('/usr/bin/id', ['-u', user]);
  const gid = await run('/usr/bin/id', ['-g', user]);
  if (uid.code !== 0 || gid.code !== 0) fail(ErrorCode.INVALID, `The user '${user}' is not an account of this Mac.`);
  return { uid: Number(uid.stdout.trim()), gid: Number(gid.stdout.trim()) };
};

/**
 * A log file made before launchd opens it: owned by the account the service runs as, readable
 * by it only, in a folder that account cannot change (it cannot put a link where the file goes).
 */
const prepareLog = (file, owner) => {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    if (owner) fs.fchownSync(fd, owner.uid, owner.gid);
  } finally {
    fs.closeSync(fd);
  }
};

/** A plist written by 0.1.x, or another file of the same name, differs only by case. */
const caseTwin = (file) => {
  try {
    const base = path.basename(file).toLowerCase();
    return fs.readdirSync(path.dirname(file)).find((entry) => entry.toLowerCase() === base && entry !== path.basename(file)) ?? null;
  } catch {
    return null;
  }
};

const bootstrap = async (name, system) => {
  const { domain, plist } = where(name, system);
  const result = await run(LAUNCHCTL, ['bootstrap', domain, plist]);
  if (result.code !== 0 && !(await describe(name, system))) failedCommand(`Loading the service '${name}'`, result);
};

const bootout = async (name, system, doing) => {
  if (!(await describe(name, system))) return;
  const result = await run(LAUNCHCTL, ['bootout', target(name, system)]);
  if (result.code !== 0 && (await describe(name, system))) failedCommand(`${doing} the service '${name}'`, result);
};

const waitFor = async (name, system, done, ms = 3000) => {
  const until = Date.now() + ms;
  let status = await getServiceStatus(name, system);
  while (!done(status) && Date.now() < until) {
    await sleep(100);
    status = await getServiceStatus(name, system);
  }
  return status;
};

/** Writes the files of a service and loads it as the configuration says. */
const install = async (config, owner) => {
  const { name, system } = config;
  const place = where(name, system);

  fs.mkdirSync(path.dirname(place.plist), { recursive: true });
  // The log folder belongs to whoever registers (root for a daemon); the files to the account.
  fs.mkdirSync(place.logs, { recursive: true, mode: 0o755 });
  const stdoutPath = path.join(place.logs, 'stdout.log');
  const stderrPath = path.join(place.logs, 'stderr.log');
  prepareLog(stdoutPath, owner);
  prepareLog(stderrPath, owner);

  let programArguments = config.command;
  let environment;
  const variables = Object.entries(config.env);
  if (variables.length > 0 && !system) {
    environment = config.env;
    fs.rmSync(place.support, { recursive: true, force: true });
  } else if (variables.length > 0) {
    const kept = LAUNCHER_SHELL === '/bin/sh' ? variables.map(([key]) => key).filter((key) => BASH_KEEPS.includes(key)) : [];
    if (kept.length > 0) fail(ErrorCode.INVALID, `The shell that reads the variables of '${name}' keeps ${kept.join(', ')} for itself (this Mac has no /bin/dash). Name them differently.`);
    fs.mkdirSync(place.support, { recursive: true, mode: 0o755 });
    writeFileSafely(place.environment, `${variables.map(([key, value]) => `${key}=${shellQuote(value)}`).join('\n')}\n`, { mode: 0o600, owner });
    programArguments = [LAUNCHER_SHELL, '-c', ENV_LAUNCHER, 'fnet-service', place.environment, ...config.command];
  } else {
    fs.rmSync(place.support, { recursive: true, force: true });
  }

  writeFileSafely(place.plist, renderPlist({
    label: name,
    description: config.description,
    programArguments,
    runAtLoad: config.autoStart,
    restart: config.restart,
    stdoutPath,
    stderrPath,
    workingDirectory: config.wdir,
    userName: system ? config.user : undefined,
    environment
  }), { mode: environment ? 0o600 : 0o644 });

  const lint = await run(PLUTIL, ['-lint', place.plist]);
  if (lint.code !== 0) failedCommand(`Checking the plist of '${name}'`, lint);

  if (config.autoStart) {
    await enable(name, system);
    await bootstrap(name, system);
  } else {
    // Not loaded, and disabled so the next login or boot does not load it either.
    await run(LAUNCHCTL, ['disable', target(name, system)]);
  }
  return { stdoutPath, stderrPath };
};

const remove = async (name, system) => {
  const place = where(name, system);
  await bootout(name, system, 'Unloading');
  fs.rmSync(place.plist, { force: true });
  fs.rmSync(place.support, { recursive: true, force: true });
};

/**
 * Registers (writes the plist and loads it) or unregisters (unloads it and removes the plist) a
 * service. A replace that fails puts the service it replaced back as it was.
 */
export const manageService = async (register, config) => {
  const { name, system } = config;
  const place = where(name, system);
  mayChange(name, system, register ? 'register' : 'unregister');

  if (register) {
    const twin = caseTwin(place.plist);
    if (twin) fail(ErrorCode.EXISTS, `A service file '${twin}' is there, a name that differs from '${name}' only by case. Choose another name.`);

    // Everything that can be checked is checked before an old service is touched.
    const owner = system && config.user ? await accountOf(config.user) : null;

    let previous = null;
    const loaded = await describe(name, system);
    if (fs.existsSync(place.plist) || loaded) {
      if (!config.replace) {
        fail(ErrorCode.EXISTS, `The service '${name}' is already registered (${fs.existsSync(place.plist) ? place.plist : `loaded in ${place.domain}`}). Unregister it first, or register with replace: true.`);
      }
      await mayTouch(name, system, config, 'replace');
      const stat = (file) => (fs.existsSync(file) ? fs.lstatSync(file) : null);
      const plistStat = stat(place.plist);
      const environmentStat = stat(place.environment);
      previous = {
        plist: readFileSafely(place.plist),
        plistMode: plistStat ? plistStat.mode & 0o777 : 0o644,
        environment: readFileSafely(place.environment),
        environmentOwner: environmentStat ? { uid: environmentStat.uid, gid: environmentStat.gid } : undefined,
        loaded: Boolean(loaded),
        disabled: await isDisabled(name, system)
      };
      await remove(name, system);
    }

    let files;
    try {
      files = await install(config, owner);
    } catch (error) {
      await bootout(name, system, 'Unloading').catch(() => {});
      fs.rmSync(place.plist, { force: true });
      fs.rmSync(place.support, { recursive: true, force: true });
      if (previous?.plist) {
        if (previous.environment !== null) {
          fs.mkdirSync(place.support, { recursive: true, mode: 0o755 });
          writeFileSafely(place.environment, previous.environment, { mode: 0o600, owner: previous.environmentOwner });
        }
        writeFileSafely(place.plist, previous.plist, { mode: previous.plistMode });
        await run(LAUNCHCTL, [previous.disabled ? 'disable' : 'enable', target(name, system)]);
        if (previous.loaded) await run(LAUNCHCTL, ['bootstrap', place.domain, place.plist]);
      }
      throw error;
    }

    const status = config.autoStart
      ? await waitFor(name, system, (s) => s !== ServiceStatus.STOPPED && s !== ServiceStatus.UNKNOWN, 2000)
      : ServiceStatus.STOPPED;
    return {
      name,
      platform: 'darwin',
      system,
      registered: true,
      status,
      configPath: place.plist,
      ...(Object.keys(config.env).length > 0 ? { environmentPath: system ? place.environment : place.plist } : {}),
      logs: { stdout: files.stdoutPath, stderr: files.stderrPath }
    };
  }

  if (!fs.existsSync(place.plist) && !(await describe(name, system))) {
    fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered (${place.plist} does not exist).`);
  }
  await mayTouch(name, system, config, 'unregister');
  await remove(name, system);
  return {
    name,
    platform: 'darwin',
    system,
    unregistered: true,
    configPath: place.plist,
    // What the service wrote is kept: it is the user's.
    logs: fs.existsSync(place.logs) ? place.logs : null
  };
};

/** Starts (loads and runs) or stops (unloads) a registered service. */
export const startStopService = async (start, name, system = true, config = {}) => {
  const place = where(name, system);
  mayChange(name, system, start ? 'start' : 'stop');
  if (!fs.existsSync(place.plist)) {
    fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered (${place.plist} does not exist).`);
  }
  await mayTouch(name, system, config, start ? 'start' : 'stop');

  if (start) {
    await enable(name, system);
    if (!(await describe(name, system))) await bootstrap(name, system);
    if ((await describe(name, system))?.state !== 'running') {
      const result = await run(LAUNCHCTL, ['kickstart', target(name, system)]);
      if (result.code !== 0) failedCommand(`Starting the service '${name}'`, result);
    }
    const status = await waitFor(name, system, (s) => s === ServiceStatus.RUNNING || s === ServiceStatus.FAILED);
    return { name, platform: 'darwin', system, status };
  }

  await bootout(name, system, 'Stopping');
  const plist = await readPlist(place.plist);
  if (plist && plist.RunAtLoad !== true) await run(LAUNCHCTL, ['disable', target(name, system)]);
  return { name, platform: 'darwin', system, status: await getServiceStatus(name, system) };
};

/** Lets launchd load the service at boot (a daemon) or at login (an agent). */
export const enableService = async (name, system = true, config = {}) => {
  const place = where(name, system);
  mayChange(name, system, 'enable');
  if (!fs.existsSync(place.plist)) {
    fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered (${place.plist} does not exist).`);
  }
  await mayTouch(name, system, config, 'enable');
  const result = await run(LAUNCHCTL, ['enable', target(name, system)]);
  if (result.code !== 0) failedCommand(`Enabling the service '${name}'`, result);
  return { name, platform: 'darwin', system, enabled: true };
};
