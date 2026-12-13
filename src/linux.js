/**
 * Linux: systemd.
 *
 * A system service is a unit in /etc/systemd/system, run by the system manager (root). A service
 * of a user is a unit in ~/.config/systemd/user, run by that user's manager (systemctl --user).
 * A user's manager runs while the user is logged in, or always when lingering is on
 * (loginctl enable-linger), which is what a service of a user that starts at boot needs.
 *
 * How the actions map:
 *   register    write the unit, daemon-reload, check it loaded; autoStart: enable --now
 *   start/stop  systemctl start / stop
 *   enable      systemctl enable
 *   status      systemctl show: LoadState, ActiveState, SubState, MainPID, ExecMainStatus, Result
 *   logs        journalctl -u (--user for a service of a user)
 *
 * Environment variables are in an EnvironmentFile readable by its owner only, not in the unit:
 * `systemctl show -p Environment` shows the unit's variables to any user. systemctl is called
 * with --no-ask-password, so a call without root fails at once instead of waiting for a password
 * nobody types. The tools are run from the system's own folders, not found on the PATH.
 *
 * queries: how does @fnet/service run a service on Linux · systemd user service · linger · where
 * is the unit file of a service · EnvironmentFile
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ErrorCode, fail, failedCommand } from './core/errors.js';
import { run, isRoot, sleep } from './core/run.js';
import { readFileSafely, writeFileSafely } from './core/files.js';
import { renderUnit, renderEnvironmentFile } from './linux/unit.js';

export const ServiceStatus = {
  RUNNING: 'running',
  STOPPED: 'stopped',
  FAILED: 'failed',
  UNKNOWN: 'unknown'
};

const MARK = '# Written by @fnet/service';

/**
 * The shape @fnet/service 0.1.x wrote, line by line (it wrote no mark): a unit of that shape is
 * taken as registered by this node, so services registered with 0.1.x can still be managed.
 */
const LEGACY = /^\[Unit\]\nDescription=.*\nAfter=network\.target\n\n\[Service\]\nExecStart=.*\nRestart=(always|no)\n(User=.*\n)?(WorkingDirectory=.*\n)?(Environment=".*"\n)?\n\[Install\]\nWantedBy=(multi-user|default)\.target$/;

const SYSTEM_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const tool = (name) => {
  for (const dir of SYSTEM_DIRS) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return file;
  }
  fail(ErrorCode.UNSUPPORTED, `${name} is not in ${SYSTEM_DIRS.join(', ')}: this Linux does not run systemd.`);
};

const userConfig = () => process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');

const where = (name, system) => {
  const support = system ? '/etc/fnet-service' : path.join(userConfig(), 'fnet-service');
  return {
    unit: system ? `/etc/systemd/system/${name}.service` : path.join(userConfig(), 'systemd/user', `${name}.service`),
    support: path.join(support, name),
    environment: path.join(support, name, 'environment')
  };
};

/**
 * The user's manager is found through XDG_RUNTIME_DIR, which a session over SSH or a job may not
 * have; it is /run/user/<uid> when the manager runs.
 */
const userEnv = () => {
  if (process.env.XDG_RUNTIME_DIR) return undefined;
  const dir = `/run/user/${os.userInfo().uid}`;
  return fs.existsSync(dir) ? { XDG_RUNTIME_DIR: dir } : undefined;
};

const systemctl = (system, args) =>
  run(tool('systemctl'), [...(system ? ['--no-ask-password'] : ['--user']), ...args], system ? {} : { env: userEnv() });

const noUserManager = (result) =>
  /Failed to connect to (user scope )?bus|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR/.test(result.stderr);

const checkManager = (name, result) => {
  if (noUserManager(result)) {
    fail(
      ErrorCode.FAILED,
      `The systemd manager of this user cannot be reached (no session bus), so the service '${name}' of the user cannot be managed from here. Log in to a session of the user, or turn lingering on (sudo loginctl enable-linger ${os.userInfo().username}), or use system: true.`,
      { command: [result.file, ...result.args], exitCode: result.code, stderr: result.stderr }
    );
  }
};

const mayChange = (name, system, action) => {
  if (system && !isRoot()) {
    fail(
      ErrorCode.NEEDS_ROOT,
      `The service '${name}' is a system service, and ${action} needs root. Run it as root (sudo), or use system: false for a service of this user.`
    );
  }
  if (!system && isRoot()) {
    fail(
      ErrorCode.INVALID,
      `The service '${name}' is a service of a user (system: false), and this process runs as root: it would belong to root. Run it as the user, without sudo.`
    );
  }
};

/** Whose unit file it is: 'ours', 'legacy' (0.1.x), 'foreign', or null when there is none. */
const ownership = (name, system) => {
  const file = where(name, system).unit;
  const text = readFileSafely(file);
  if (text === null) return fs.existsSync(file) ? 'foreign' : null;
  if (text.startsWith(MARK)) return 'ours';
  if (LEGACY.test(text)) return 'legacy';
  return 'foreign';
};

const mayTouch = async (name, system, config, action) => {
  if (ownership(name, system) === 'foreign' && !config.force) {
    fail(
      ErrorCode.FOREIGN,
      `The unit '${name}.service' was not registered by @fnet/service (${where(name, system).unit}), so ${action} leaves it alone. Say force: true to ${action} it anyway.`
    );
  }
};

/** What systemd says of the unit. */
const describe = async (name, system) => {
  const result = await systemctl(system, [
    'show', `${name}.service`, '--property=LoadState,ActiveState,SubState,MainPID,ExecMainStatus,Result'
  ]);
  if (result.code !== 0) {
    checkManager(name, result);
    return null;
  }
  const fields = Object.fromEntries(
    result.stdout.split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  );
  return {
    load: fields.LoadState,
    active: fields.ActiveState,
    sub: fields.SubState,
    pid: Number(fields.MainPID) > 0 ? Number(fields.MainPID) : null,
    lastExitCode: fields.ExecMainStatus !== undefined && fields.ExecMainStatus !== '' ? Number(fields.ExecMainStatus) : null,
    result: fields.Result
  };
};

const statusOf = (unit) => {
  if (!unit || unit.load === 'not-found' || unit.load === undefined) return ServiceStatus.UNKNOWN;
  if (unit.active === 'failed') return ServiceStatus.FAILED;
  // Waiting to be started again: after a failure it is failed; after a clean end (restart:
  // always) it is a running service between two runs.
  if (unit.active === 'activating' && unit.sub === 'auto-restart') {
    return unit.result && unit.result !== 'success' ? ServiceStatus.FAILED : ServiceStatus.RUNNING;
  }
  if (unit.active === 'active' || unit.active === 'activating' || unit.active === 'reloading') return ServiceStatus.RUNNING;
  return ServiceStatus.STOPPED;
};

/** Gives the status of a service: running, stopped, failed, or unknown when it is not there. */
export const getServiceStatus = async (name, system = true) => statusOf(await describe(name, system));

/** The last lines the service wrote to the journal. */
export const getServiceLogs = async (name, lines = 50, system = true) => {
  const args = [...(system ? [] : ['--user']), '-u', `${name}.service`, '--no-pager', '-o', 'short-iso', '-n', String(lines)];
  const result = await run(tool('journalctl'), args, system ? {} : { env: userEnv() });
  const text = result.stdout.trim();
  if (result.code !== 0 && !text) return `No logs found (journalctl: ${result.stderr.trim() || `exit ${result.code}`}).`;
  return text && !/^-- No entries --$/.test(text) ? text : 'No logs found.';
};

/** Health: the status, with the pid and the last exit code, and the logs when it is not running. */
export const checkServiceHealth = async (name, system = true) => {
  const unit = await describe(name, system);
  const status = statusOf(unit);
  const result = {
    healthy: status === ServiceStatus.RUNNING,
    status,
    pid: unit?.pid ?? null,
    lastExitCode: unit?.lastExitCode ?? null,
    timestamp: new Date().toISOString()
  };
  if (!result.healthy && status !== ServiceStatus.UNKNOWN) result.logs = await getServiceLogs(name, 20, system);
  return result;
};

/** The unit file of the service, where it is, and whose it is. */
export const inspectServiceConfig = async (name, system = true) => {
  for (const level of [system, !system]) {
    const file = where(name, level).unit;
    if (!fs.existsSync(file)) continue;
    return {
      name,
      platform: 'linux',
      configType: 'Linux Systemd Service',
      configPath: file,
      configContent: readFileSafely(file),
      serviceLevel: level ? 'system' : 'user',
      registeredBy: { ours: '@fnet/service', legacy: '@fnet/service 0.1.x', foreign: null }[ownership(name, level)],
      timestamp: new Date().toISOString()
    };
  }
  fail(ErrorCode.NOT_FOUND, `Service configuration for "${name}" not found in standard locations.`);
};

const reload = async (name, system) => {
  const result = await systemctl(system, ['daemon-reload']);
  if (result.code !== 0) {
    checkManager(name, result);
    failedCommand('Reloading systemd', result);
  }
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

/** Writes the files of a service, reloads systemd, and enables and starts it when asked. */
const install = async (config) => {
  const { name, system } = config;
  const place = where(name, system);
  const variables = Object.keys(config.env).length > 0;

  if (variables) {
    fs.mkdirSync(place.support, { recursive: true, mode: 0o700 });
    // systemd reads the file itself, as root (or as the user, for a user's manager), before the
    // program runs: it stays the registering account's.
    writeFileSafely(place.environment, renderEnvironmentFile(config.env), { mode: 0o600 });
  } else {
    fs.rmSync(place.support, { recursive: true, force: true });
  }

  fs.mkdirSync(path.dirname(place.unit), { recursive: true });
  writeFileSafely(place.unit, renderUnit({
    description: config.description,
    command: config.command,
    restart: config.restart,
    system,
    user: config.user,
    workingDirectory: config.wdir,
    environmentFile: variables ? place.environment : undefined
  }));

  await reload(name, system);
  // systemd reads the unit at the reload; one it cannot use is loaded as bad-setting or error.
  const loaded = await describe(name, system);
  if (loaded && loaded.load !== 'loaded') {
    fail(ErrorCode.FAILED, `systemd did not accept the unit of '${name}' (LoadState=${loaded.load}). See: journalctl -b | grep '${name}.service'`);
  }
  if (config.autoStart) {
    const result = await systemctl(system, ['enable', '--now', `${name}.service`]);
    if (result.code !== 0) failedCommand(`Enabling and starting the service '${name}'`, result);
  }
};

const remove = async (name, system) => {
  const place = where(name, system);
  const stop = await systemctl(system, ['disable', '--now', `${name}.service`]);
  checkManager(name, stop);
  fs.rmSync(place.unit, { force: true });
  fs.rmSync(place.support, { recursive: true, force: true });
  await reload(name, system);
  await systemctl(system, ['reset-failed', `${name}.service`]);
};

/**
 * Registers (writes the unit, enables it) or unregisters (stops, disables, removes it) a service.
 * A replace that fails puts the service it replaced back as it was.
 */
export const manageService = async (register, config) => {
  const { name, system } = config;
  const place = where(name, system);
  mayChange(name, system, register ? 'register' : 'unregister');

  if (register) {
    // Everything that can be checked is checked before an old service is touched.
    if (system && config.user) {
      const account = await run(tool('id'), ['-u', config.user]);
      if (account.code !== 0) fail(ErrorCode.INVALID, `The user '${config.user}' is not an account of this system.`);
    }

    let previous = null;
    if (fs.existsSync(place.unit)) {
      if (!config.replace) {
        fail(ErrorCode.EXISTS, `The service '${name}' is already registered (${place.unit}). Unregister it first, or register with replace: true.`);
      }
      await mayTouch(name, system, config, 'replace');
      const before = await describe(name, system);
      const enabled = await systemctl(system, ['is-enabled', `${name}.service`]);
      previous = {
        unit: readFileSafely(place.unit),
        unitMode: fs.lstatSync(place.unit).mode & 0o777,
        environment: readFileSafely(place.environment),
        running: before?.active === 'active' || before?.active === 'activating',
        enabled: enabled.stdout.trim() === 'enabled'
      };
      await remove(name, system);
    } else {
      // A unit of that name elsewhere (a package's, in /usr/lib/systemd) is not ours to shadow.
      const unit = await describe(name, system);
      if (unit && unit.load && unit.load !== 'not-found') {
        fail(ErrorCode.EXISTS, `systemd already has a unit named '${name}.service', not registered by this node. Choose another name.`);
      }
    }

    try {
      await install(config);
    } catch (error) {
      await systemctl(system, ['disable', '--now', `${name}.service`]);
      fs.rmSync(place.unit, { force: true });
      fs.rmSync(place.support, { recursive: true, force: true });
      if (previous?.unit) {
        if (previous.environment !== null) {
          fs.mkdirSync(place.support, { recursive: true, mode: 0o700 });
          writeFileSafely(place.environment, previous.environment, { mode: 0o600 });
        }
        writeFileSafely(place.unit, previous.unit, { mode: previous.unitMode });
      }
      await systemctl(system, ['daemon-reload']);
      if (previous?.unit) {
        if (previous.enabled) await systemctl(system, ['enable', `${name}.service`]);
        if (previous.running) await systemctl(system, ['start', `${name}.service`]);
      }
      throw error;
    }

    const status = config.autoStart
      ? await waitFor(name, system, (s) => s !== ServiceStatus.STOPPED && s !== ServiceStatus.UNKNOWN, 2000)
      : ServiceStatus.STOPPED;
    return {
      name,
      platform: 'linux',
      system,
      registered: true,
      status,
      configPath: place.unit,
      ...(Object.keys(config.env).length > 0 ? { environmentPath: place.environment } : {})
    };
  }

  if (!fs.existsSync(place.unit)) {
    fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered (${place.unit} does not exist).`);
  }
  await mayTouch(name, system, config, 'unregister');
  await remove(name, system);
  return { name, platform: 'linux', system, unregistered: true, configPath: place.unit };
};

/** Starts or stops a registered service. */
export const startStopService = async (start, name, system = true, config = {}) => {
  mayChange(name, system, start ? 'start' : 'stop');
  const { unit } = where(name, system);
  if (!fs.existsSync(unit)) fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered (${unit} does not exist).`);
  await mayTouch(name, system, config, start ? 'start' : 'stop');
  const result = await systemctl(system, [start ? 'start' : 'stop', `${name}.service`]);
  if (result.code !== 0) {
    checkManager(name, result);
    failedCommand(`${start ? 'Starting' : 'Stopping'} the service '${name}'`, result);
  }
  const status = start
    ? await waitFor(name, system, (s) => s === ServiceStatus.RUNNING || s === ServiceStatus.FAILED)
    : await getServiceStatus(name, system);
  return { name, platform: 'linux', system, status };
};

/** Lets systemd start the service at boot (a system service) or when the user's manager starts. */
export const enableService = async (name, system = true, config = {}) => {
  mayChange(name, system, 'enable');
  const { unit } = where(name, system);
  if (!fs.existsSync(unit)) fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered (${unit} does not exist).`);
  await mayTouch(name, system, config, 'enable');
  const result = await systemctl(system, ['enable', `${name}.service`]);
  if (result.code !== 0) {
    checkManager(name, result);
    failedCommand(`Enabling the service '${name}'`, result);
  }
  return { name, platform: 'linux', system, enabled: true };
};
