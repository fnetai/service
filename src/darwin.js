/**
 * macOS: launchd.
 *
 * A system service is a LaunchDaemon (/Library/LaunchDaemons, the system domain, root). A
 * service of a user is a LaunchAgent (~/Library/LaunchAgents, the gui/<uid> domain of that user).
 *
 * How the actions map, each tried on macOS 27:
 *   register    write the plist; autoStart: enable and bootstrap (RunAtLoad starts it), else
 *               disable, and do not load it. A loaded job with KeepAlive starts at once whatever
 *               RunAtLoad says, so not loading it is the only way it does not run.
 *   start       enable, bootstrap when not loaded, kickstart when not running
 *   stop        bootout. `launchctl stop` and `launchctl kill` end the process, and launchd
 *               starts it again (KeepAlive); only unloading stops it. A service that does not
 *               start by itself is disabled again, so the next login does not load it.
 *   status      launchctl print: 113 when not loaded; state, pid and last exit code otherwise.
 *               Readable for a system service without root.
 *   logs        the StandardOutPath and StandardErrorPath files the plist names
 *
 * queries: how does @fnet/service stop a launchd service · why does launchctl stop not stop it ·
 * where is the plist of a service · LaunchAgent or LaunchDaemon
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ErrorCode, fail, failedCommand } from './core/errors.js';
import { run, isRoot, sleep } from './core/run.js';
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

const where = (name, system) => {
  const home = os.homedir();
  return {
    domain: system ? 'system' : `gui/${os.userInfo().uid}`,
    plist: system ? `/Library/LaunchDaemons/${name}.plist` : path.join(home, 'Library/LaunchAgents', `${name}.plist`),
    logs: system ? path.join('/Library/Logs/fnet-service', name) : path.join(home, 'Library/Logs/fnet-service', name)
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

/** The plist, read as JSON, or null. */
const readPlist = async (file) => {
  if (!fs.existsSync(file)) return null;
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
  const exit = field('last exit code');
  const lastExitCode = exit && /^-?\d+$/.test(exit) ? Number(exit) : null;
  return {
    state: field('state') ?? 'unknown',
    pid: Number.isInteger(pid) ? pid : null,
    lastExitCode,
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

const tail = (file, lines) => {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.split('\n').filter((line, index, all) => line !== '' || index < all.length - 1).slice(-lines).join('\n');
  } catch {
    return null;
  }
};

/**
 * The last lines of what the service wrote: its stdout and stderr files. A plist written by
 * 0.1.x names no files; then the unified log of the program is read, as 0.1.x did.
 */
export const getServiceLogs = async (name, lines = 50, system = true) => {
  const plist = (await readPlist(where(name, system).plist)) ?? (await readPlist(where(name, !system).plist));
  const parts = [];
  const out = plist?.StandardOutPath;
  const err = plist?.StandardErrorPath;
  if (err) {
    const text = tail(err, lines);
    if (text) parts.push(`--- stderr (${err}) ---\n${text}`);
  }
  if (out && out !== err) {
    const text = tail(out, lines);
    if (text) parts.push(`--- stdout (${out}) ---\n${text}`);
  }
  if (parts.length > 0) return parts.join('\n');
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

/** The plist of the service, where it is, and whether launchd has it loaded. */
export const inspectServiceConfig = async (name, system = true) => {
  for (const level of [system, !system]) {
    const file = where(name, level).plist;
    if (!fs.existsSync(file)) continue;
    const loaded = await describe(name, level);
    let configContent = null;
    try {
      configContent = fs.readFileSync(file, 'utf8');
    } catch {
      // Readable by its owner only (it holds environment variables).
    }
    return {
      name,
      platform: 'darwin',
      configType: level ? 'macOS LaunchDaemon (System)' : 'macOS LaunchAgent (User)',
      configPath: file,
      configContent,
      serviceLevel: level ? 'system' : 'user',
      loaded: Boolean(loaded),
      timestamp: new Date().toISOString()
    };
  }
  fail(ErrorCode.NOT_FOUND, `Service configuration for "${name}" not found in standard locations.`);
};

const ensureDirectory = (dir, owner) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  if (owner) fs.chownSync(dir, owner.uid, owner.gid);
};

const accountOf = async (user) => {
  const uid = await run('/usr/bin/id', ['-u', user]);
  const gid = await run('/usr/bin/id', ['-g', user]);
  if (uid.code !== 0 || gid.code !== 0) fail(ErrorCode.INVALID, `The user '${user}' is not an account of this Mac.`);
  return { uid: Number(uid.stdout.trim()), gid: Number(gid.stdout.trim()) };
};

/**
 * A plist with environment variables is readable by its owner only: a variable is often a key,
 * and a LaunchAgent's folder is readable by every user of the Mac.
 */
const writeAtomically = (file, content, secret) => {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, { mode: secret ? 0o600 : 0o644 });
  fs.chmodSync(temporary, secret ? 0o600 : 0o644);
  fs.renameSync(temporary, file);
};

const bootstrap = async (name, system) => {
  const { domain, plist } = where(name, system);
  const result = await run(LAUNCHCTL, ['bootstrap', domain, plist]);
  if (result.code !== 0 && !(await describe(name, system))) failedCommand(`Loading the service '${name}'`, result);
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

/**
 * Registers (writes the plist and loads it) or unregisters (unloads it and removes the plist) a
 * service.
 */
export const manageService = async (register, config) => {
  const { name, system } = config;
  const place = where(name, system);
  mayChange(name, system, register ? 'register' : 'unregister');

  if (register) {
    const loaded = await describe(name, system);
    if (fs.existsSync(place.plist) || loaded) {
      if (!config.replace) {
        fail(ErrorCode.EXISTS, `The service '${name}' is already registered (${fs.existsSync(place.plist) ? place.plist : `loaded in ${place.domain}`}). Unregister it first, or register with replace: true.`);
      }
      await manageService(false, { name, system });
    }

    const owner = system && config.user ? await accountOf(config.user) : null;
    ensureDirectory(path.dirname(place.plist));
    ensureDirectory(place.logs, owner);
    const stdoutPath = path.join(place.logs, 'stdout.log');
    const stderrPath = path.join(place.logs, 'stderr.log');

    writeAtomically(place.plist, renderPlist({
      label: name,
      description: config.description,
      programArguments: config.command,
      runAtLoad: config.autoStart,
      restart: config.restart,
      stdoutPath,
      stderrPath,
      workingDirectory: config.wdir,
      userName: system ? config.user : undefined,
      environment: config.env
    }), Object.keys(config.env).length > 0);

    const lint = await run(PLUTIL, ['-lint', place.plist]);
    if (lint.code !== 0) {
      fs.rmSync(place.plist, { force: true });
      failedCommand(`Checking the plist of '${name}'`, lint);
    }

    try {
      if (config.autoStart) {
        await enable(name, system);
        await bootstrap(name, system);
      } else {
        // Not loaded, and disabled so the next login or boot does not load it either.
        await run(LAUNCHCTL, ['disable', target(name, system)]);
      }
    } catch (error) {
      fs.rmSync(place.plist, { force: true });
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
      logs: { stdout: stdoutPath, stderr: stderrPath }
    };
  }

  const exists = fs.existsSync(place.plist);
  if (!exists && !(await describe(name, system))) {
    fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered (${place.plist} does not exist).`);
  }
  if (await describe(name, system)) {
    const result = await run(LAUNCHCTL, ['bootout', target(name, system)]);
    if (result.code !== 0 && (await describe(name, system))) failedCommand(`Unloading the service '${name}'`, result);
  }
  fs.rmSync(place.plist, { force: true });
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
export const startStopService = async (start, name, system = true) => {
  const place = where(name, system);
  mayChange(name, system, start ? 'start' : 'stop');
  if (!fs.existsSync(place.plist)) {
    fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered (${place.plist} does not exist).`);
  }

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

  if (await describe(name, system)) {
    const result = await run(LAUNCHCTL, ['bootout', target(name, system)]);
    if (result.code !== 0 && (await describe(name, system))) failedCommand(`Stopping the service '${name}'`, result);
  }
  const plist = await readPlist(place.plist);
  if (plist && plist.RunAtLoad !== true) await run(LAUNCHCTL, ['disable', target(name, system)]);
  return { name, platform: 'darwin', system, status: await getServiceStatus(name, system) };
};

/** Lets launchd load the service at boot (a daemon) or at login (an agent). */
export const enableService = async (name, system = true) => {
  const place = where(name, system);
  mayChange(name, system, 'enable');
  if (!fs.existsSync(place.plist)) {
    fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered (${place.plist} does not exist).`);
  }
  const result = await run(LAUNCHCTL, ['enable', target(name, system)]);
  if (result.code !== 0) failedCommand(`Enabling the service '${name}'`, result);
  return { name, platform: 'darwin', system, enabled: true };
};
