/**
 * Linux: systemd.
 *
 * A system service is a unit in /etc/systemd/system, run by the system manager (root). A service
 * of a user is a unit in ~/.config/systemd/user, run by that user's manager (systemctl --user).
 * A user's manager runs while the user is logged in, or always when lingering is on
 * (loginctl enable-linger), which is what a service of a user that starts at boot needs.
 *
 * How the actions map:
 *   register    write the unit, daemon-reload; autoStart: enable --now
 *   start/stop  systemctl start / stop
 *   enable      systemctl enable
 *   status      systemctl show: LoadState, ActiveState, SubState, MainPID, ExecMainStatus
 *   logs        journalctl -u (--user for a service of a user)
 *
 * systemctl is called with --no-ask-password, so a call without root fails at once instead of
 * waiting for a password nobody types.
 *
 * queries: how does @fnet/service run a service on Linux · systemd user service · linger · where
 * is the unit file of a service
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ErrorCode, fail, failedCommand } from './core/errors.js';
import { run, isRoot, sleep } from './core/run.js';
import { renderUnit } from './linux/unit.js';

export const ServiceStatus = {
  RUNNING: 'running',
  STOPPED: 'stopped',
  FAILED: 'failed',
  UNKNOWN: 'unknown'
};

const userUnits = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd/user');

const unitPath = (name, system) =>
  system ? `/etc/systemd/system/${name}.service` : path.join(userUnits(), `${name}.service`);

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
  run('systemctl', [...(system ? ['--no-ask-password'] : ['--user']), ...args], system ? {} : { env: userEnv() });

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
  // Waiting to be started again after it ended with a failure.
  if (unit.active === 'activating' && unit.sub === 'auto-restart') return ServiceStatus.FAILED;
  if (unit.active === 'active' || unit.active === 'activating' || unit.active === 'reloading') return ServiceStatus.RUNNING;
  return ServiceStatus.STOPPED;
};

/** Gives the status of a service: running, stopped, failed, or unknown when it is not there. */
export const getServiceStatus = async (name, system = true) => statusOf(await describe(name, system));

/** The last lines the service wrote to the journal. */
export const getServiceLogs = async (name, lines = 50, system = true) => {
  const args = [...(system ? [] : ['--user']), '-u', `${name}.service`, '--no-pager', '-o', 'short-iso', '-n', String(lines)];
  const result = await run('journalctl', args, system ? {} : { env: userEnv() });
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

/** The unit file of the service and where it is. */
export const inspectServiceConfig = async (name, system = true) => {
  for (const level of [system, !system]) {
    const file = unitPath(name, level);
    if (!fs.existsSync(file)) continue;
    let configContent = null;
    try {
      configContent = fs.readFileSync(file, 'utf8');
    } catch {
      // Readable by its owner only (it holds environment variables).
    }
    return {
      name,
      platform: 'linux',
      configType: 'Linux Systemd Service',
      configPath: file,
      configContent,
      serviceLevel: level ? 'system' : 'user',
      timestamp: new Date().toISOString()
    };
  }
  fail(ErrorCode.NOT_FOUND, `Service configuration for "${name}" not found in standard locations.`);
};

/** A unit with environment variables is readable by its owner only: a variable is often a key. */
const writeAtomically = (file, content, secret) => {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, { mode: secret ? 0o600 : 0o644 });
  fs.chmodSync(temporary, secret ? 0o600 : 0o644);
  fs.renameSync(temporary, file);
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

/** Registers (writes the unit, enables it) or unregisters (stops, disables, removes it) a service. */
export const manageService = async (register, config) => {
  const { name, system } = config;
  const file = unitPath(name, system);
  mayChange(name, system, register ? 'register' : 'unregister');

  if (register) {
    if (fs.existsSync(file)) {
      if (!config.replace) {
        fail(ErrorCode.EXISTS, `The service '${name}' is already registered (${file}). Unregister it first, or register with replace: true.`);
      }
      await manageService(false, { name, system });
    } else {
      // A unit of that name elsewhere (a package's, in /usr/lib/systemd) is not ours to shadow.
      const unit = await describe(name, system);
      if (unit && unit.load && unit.load !== 'not-found') {
        fail(ErrorCode.EXISTS, `systemd already has a unit named '${name}.service', not registered by this node. Choose another name.`);
      }
    }

    if (system && config.user) {
      const account = await run('id', ['-u', config.user]);
      if (account.code !== 0) fail(ErrorCode.INVALID, `The user '${config.user}' is not an account of this system.`);
    }

    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeAtomically(file, renderUnit({
      description: config.description,
      command: config.command,
      restart: config.restart,
      system,
      user: config.user,
      workingDirectory: config.wdir,
      environment: config.env
    }), Object.keys(config.env).length > 0);

    try {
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
    } catch (error) {
      fs.rmSync(file, { force: true });
      await systemctl(system, ['daemon-reload']);
      throw error;
    }

    const status = config.autoStart
      ? await waitFor(name, system, (s) => s !== ServiceStatus.STOPPED && s !== ServiceStatus.UNKNOWN, 2000)
      : ServiceStatus.STOPPED;
    return { name, platform: 'linux', system, registered: true, status, configPath: file };
  }

  if (!fs.existsSync(file)) {
    fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered (${file} does not exist).`);
  }
  const stop = await systemctl(system, ['disable', '--now', `${name}.service`]);
  checkManager(name, stop);
  fs.rmSync(file, { force: true });
  await reload(name, system);
  await systemctl(system, ['reset-failed', `${name}.service`]);
  return { name, platform: 'linux', system, unregistered: true, configPath: file };
};

/** Starts or stops a registered service. */
export const startStopService = async (start, name, system = true) => {
  mayChange(name, system, start ? 'start' : 'stop');
  if (!fs.existsSync(unitPath(name, system))) {
    fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered (${unitPath(name, system)} does not exist).`);
  }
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
export const enableService = async (name, system = true) => {
  mayChange(name, system, 'enable');
  if (!fs.existsSync(unitPath(name, system))) {
    fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered (${unitPath(name, system)} does not exist).`);
  }
  const result = await systemctl(system, ['enable', `${name}.service`]);
  if (result.code !== 0) {
    checkManager(name, result);
    failedCommand(`Enabling the service '${name}'`, result);
  }
  return { name, platform: 'linux', system, enabled: true };
};
