/**
 * Windows: the service control manager.
 *
 * A service is a Windows service run by a small host (win32/host.js) compiled for it when it is
 * registered. Its files are in %ProgramData%\fnet-service\<name>: the host, service.json (what
 * to run), and logs\ (stdout.log, stderr.log, host.log). The folder belongs to the
 * Administrators, and only SYSTEM and the Administrators may write to it: what a service runs
 * as SYSTEM cannot be changed by a user.
 *
 * Only system services: a Windows service belongs to the machine and needs an administrator.
 * A service of a user (system: false) is refused on Windows for now.
 *
 * How the actions map:
 *   register    compile the host, write service.json, sc create (start= auto or demand),
 *               sc failure (the host restarts the program; this restarts the host)
 *   start/stop  sc start / sc stop, waiting for the state
 *   enable      sc config start= auto
 *   status      sc queryex: 1060 when not there; STATE, WIN32_EXIT_CODE, PID
 *   logs        the log files
 *
 * queries: how does @fnet/service register a Windows service · where are the files of a service
 * on Windows · which account does a Windows service run as
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ErrorCode, fail, failedCommand } from './core/errors.js';
import { run, sleep } from './core/run.js';
import { HOST_SOURCE, HOST_VERSION } from './win32/host.js';

export const ServiceStatus = {
  RUNNING: 'running',
  STOPPED: 'stopped',
  FAILED: 'failed',
  UNKNOWN: 'unknown'
};

const root = () => process.env.SystemRoot || process.env.windir || 'C:\\Windows';
const tool = (name) => path.join(root(), 'System32', name);
const SC = () => tool('sc.exe');
const DOES_NOT_EXIST = 1060;

const SID = {
  SYSTEM: '*S-1-5-18',
  LOCAL_SERVICE: '*S-1-5-19',
  NETWORK_SERVICE: '*S-1-5-20',
  ADMINISTRATORS: '*S-1-5-32-544',
  USERS: '*S-1-5-32-545'
};

/** The accounts a service can run as without a password. */
const ACCOUNTS = {
  localsystem: { obj: 'LocalSystem', sid: null },
  localservice: { obj: 'NT AUTHORITY\\LocalService', sid: SID.LOCAL_SERVICE },
  networkservice: { obj: 'NT AUTHORITY\\NetworkService', sid: SID.NETWORK_SERVICE }
};

const base = () => path.join(process.env.ProgramData || 'C:\\ProgramData', 'fnet-service');
const where = (name) => {
  const dir = path.join(base(), name);
  return {
    dir,
    host: path.join(dir, 'fnet-service-host.exe'),
    config: path.join(dir, 'service.json'),
    logs: path.join(dir, 'logs'),
    // What 0.1.x wrote, removed when such a service is unregistered.
    legacyWrapper: path.join(process.env.TEMP || process.env.TMP || base(), `${name}-wrapper.cmd`)
  };
};

/**
 * A command line argument quoted by the rules of CommandLineToArgvW and the C runtime: what a
 * program receives is the argument as it was written.
 */
export const quoteArgument = (argument) => {
  if (argument !== '' && !/[\s"]/.test(argument)) return argument;
  let quoted = '"';
  let backslashes = 0;
  for (const character of argument) {
    if (character === '\\') {
      backslashes += 1;
      continue;
    }
    quoted += character === '"' ? `${'\\'.repeat(backslashes * 2 + 1)}"` : `${'\\'.repeat(backslashes)}${character}`;
    backslashes = 0;
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
};

const isAdministrator = async () => (await run(tool('net.exe'), ['session'])).code === 0;

const mayChange = async (name, system, action) => {
  if (!system) {
    fail(ErrorCode.UNSUPPORTED, `A service of a user (system: false) is not supported on Windows yet: a Windows service belongs to the machine. Register '${name}' with system: true, as an administrator.`);
  }
  if (!(await isAdministrator())) {
    fail(ErrorCode.NEEDS_ROOT, `The service '${name}' is a Windows service, and ${action} needs an administrator. Run it from a terminal opened as Administrator.`);
  }
};

/** What sc queryex says of the service, or null when it is not there. */
const describe = async (name) => {
  const result = await run(SC(), ['queryex', name]);
  if (result.code === DOES_NOT_EXIST || /\b1060\b/.test(result.stdout)) return null;
  if (result.code !== 0) failedCommand(`Reading the service '${name}'`, result);
  const number = (key) => {
    const match = result.stdout.match(new RegExp(`^\\s*${key}\\s*:\\s*(\\d+)`, 'm'));
    return match ? Number(match[1]) : null;
  };
  return {
    state: number('STATE'), // 1 stopped, 2 start pending, 3 stop pending, 4 running
    win32ExitCode: number('WIN32_EXIT_CODE'),
    serviceExitCode: number('SERVICE_EXIT_CODE'),
    pid: number('PID') || null
  };
};

const statusOf = (service) => {
  if (!service) return ServiceStatus.UNKNOWN;
  if (service.state === 4 || service.state === 2) return ServiceStatus.RUNNING;
  if (service.state === 1 && ((service.win32ExitCode && service.win32ExitCode !== 1077) || service.serviceExitCode)) return ServiceStatus.FAILED;
  return ServiceStatus.STOPPED;
};

/** Gives the status of a service: running, stopped, failed, or unknown when it is not there. */
export const getServiceStatus = async (name) => statusOf(await describe(name));

const tail = (file, lines) => {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line, index, all) => line !== '' || index < all.length - 1).slice(-lines).join('\n');
  } catch {
    return null;
  }
};

/** The last lines of what the service wrote, and of what its host said. */
export const getServiceLogs = async (name, lines = 50) => {
  const { logs } = where(name);
  const parts = [];
  for (const [label, file] of [['stderr', 'stderr.log'], ['stdout', 'stdout.log'], ['host', 'host.log']]) {
    const text = tail(path.join(logs, file), lines);
    if (text) parts.push(`--- ${label} (${path.join(logs, file)}) ---\n${text}`);
  }
  return parts.length > 0 ? parts.join('\n') : 'No logs found.';
};

/** Health: the status, with the pid and the exit code, and the logs when it is not running. */
export const checkServiceHealth = async (name) => {
  const service = await describe(name);
  const status = statusOf(service);
  const result = {
    healthy: status === ServiceStatus.RUNNING,
    status,
    pid: service?.pid ?? null,
    lastExitCode: service ? (service.serviceExitCode || service.win32ExitCode || 0) : null,
    timestamp: new Date().toISOString()
  };
  if (!result.healthy && status !== ServiceStatus.UNKNOWN) result.logs = await getServiceLogs(name, 20);
  return result;
};

/** What the service manager says of the service, and the service.json it runs. */
export const inspectServiceConfig = async (name) => {
  const qc = await run(SC(), ['qc', name]);
  if (qc.code === DOES_NOT_EXIST || qc.code !== 0) {
    fail(ErrorCode.NOT_FOUND, `Service "${name}" not found or cannot be accessed: ${(qc.stderr || qc.stdout).trim()}`);
  }
  const { config } = where(name);
  let configContent = qc.stdout;
  try {
    if (fs.existsSync(config)) configContent = fs.readFileSync(config, 'utf8');
  } catch {
    // Readable by SYSTEM and the Administrators only (it holds environment variables).
  }
  return {
    name,
    platform: 'win32',
    configType: 'Windows Service',
    configPath: fs.existsSync(config) ? config : null,
    configContent,
    serviceManager: qc.stdout,
    serviceLevel: 'system',
    timestamp: new Date().toISOString()
  };
};

const icacls = async (target, args) => {
  const result = await run(tool('icacls.exe'), [target, ...args]);
  if (result.code !== 0) failedCommand(`Setting the permissions of ${target}`, result);
};

/** A folder owned by the Administrators that only SYSTEM and the Administrators may change. */
const lockDown = async (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  await icacls(dir, ['/setowner', SID.ADMINISTRATORS, '/t', '/c', '/q']);
  await icacls(dir, [
    '/inheritance:r', '/q',
    '/grant:r', `${SID.SYSTEM}:(OI)(CI)F`, `${SID.ADMINISTRATORS}:(OI)(CI)F`, `${SID.USERS}:(OI)(CI)RX`
  ]);
};

const compiler = () => {
  for (const framework of ['Framework64', 'Framework']) {
    const csc = path.join(root(), 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
    if (fs.existsSync(csc)) return csc;
  }
  return null;
};

const compileHost = async (dir, output) => {
  const csc = compiler();
  if (!csc) fail(ErrorCode.UNSUPPORTED, 'The C# compiler of the .NET Framework 4 (csc.exe) is not on this Windows; the service host cannot be built.');
  const source = path.join(dir, `host-${crypto.randomBytes(4).toString('hex')}.cs`);
  fs.writeFileSync(source, HOST_SOURCE, 'utf8');
  const frameworkDir = path.dirname(csc);
  const result = await run(csc, [
    '/nologo', '/optimize+', '/target:exe', `/out:${output}`,
    '/r:System.ServiceProcess.dll', `/r:${path.join(frameworkDir, 'System.Web.Extensions.dll')}`,
    source
  ], { timeout: 120_000 });
  fs.rmSync(source, { force: true });
  if (result.code !== 0) failedCommand('Compiling the service host', result);
};

const waitForState = async (name, want, ms = 30_000) => {
  const until = Date.now() + ms;
  let service = await describe(name);
  while (service && !want.includes(service.state) && Date.now() < until) {
    await sleep(250);
    service = await describe(name);
  }
  return service;
};

const sc = async (doing, args, accept = []) => {
  const result = await run(SC(), args);
  if (result.code !== 0 && !accept.includes(result.code)) failedCommand(doing, result);
  return result;
};

/** Registers (builds the host, creates the service) or unregisters (stops and deletes it) a service. */
export const manageService = async (register, config) => {
  const { name, system } = config;
  const place = where(name);
  await mayChange(name, system, register ? 'register' : 'unregister');

  if (register) {
    if (await describe(name)) {
      if (!config.replace) {
        fail(ErrorCode.EXISTS, `The service '${name}' is already registered. Unregister it first, or register with replace: true.`);
      }
      await manageService(false, { name, system });
    }

    const account = config.user ? ACCOUNTS[config.user.toLowerCase().replace(/^nt authority\\/, '')] : ACCOUNTS.localsystem;
    if (!account) {
      fail(ErrorCode.INVALID, `A Windows service of '${name}' can run as LocalSystem (the default), LocalService or NetworkService; another account needs its password, which this node does not take.`);
    }
    if (/\.(cmd|bat)$/i.test(config.command[0])) {
      fail(ErrorCode.INVALID, `The program of '${name}' is a batch file (${config.command[0]}). Arguments cannot be passed to a batch file safely; name the program it runs (an .exe), or run cmd.exe yourself.`);
    }

    // A folder left where the service's folder goes is not trusted: it may have been put there.
    await lockDown(base());
    fs.rmSync(place.dir, { recursive: true, force: true });
    await lockDown(place.dir);
    fs.mkdirSync(place.logs, { recursive: true });
    if (account.sid) await icacls(place.logs, ['/grant', `${account.sid}:(OI)(CI)M`, '/q']);

    await compileHost(place.dir, place.host);
    fs.writeFileSync(place.config, JSON.stringify({
      written: `@fnet/service, host version ${HOST_VERSION}`,
      name,
      description: config.description,
      program: config.command[0],
      arguments: config.command.slice(1).map(quoteArgument).join(' '),
      command: config.command,
      ...(config.wdir ? { workingDirectory: config.wdir } : {}),
      environment: config.env,
      restart: config.restart,
      stdout: path.join(place.logs, 'stdout.log'),
      stderr: path.join(place.logs, 'stderr.log'),
      hostLog: path.join(place.logs, 'host.log')
    }, null, 2), 'utf8');
    // service.json holds the environment: readable by SYSTEM, the Administrators and the
    // account the service runs as, not by every user as the rest of the folder is.
    await icacls(place.config, [
      '/inheritance:r', '/q',
      '/grant:r', `${SID.SYSTEM}:F`, `${SID.ADMINISTRATORS}:F`, ...(account.sid ? [`${account.sid}:R`] : [])
    ]);

    try {
      await sc(`Creating the service '${name}'`, [
        'create', name,
        'binPath=', `${quoteArgument(place.host)} ${quoteArgument(place.config)}`,
        'start=', config.autoStart ? 'auto' : 'demand',
        'obj=', account.obj,
        'DisplayName=', name
      ]);
      await sc(`Describing the service '${name}'`, ['description', name, config.description]);
      if (config.restart !== 'never') {
        // The host starts the program again; this starts the host again if it ends itself.
        await sc(`Setting the recovery of '${name}'`, ['failure', name, 'reset=', '86400', 'actions=', 'restart/5000/restart/5000/restart/30000']);
      }
      if (config.autoStart) {
        await sc(`Starting the service '${name}'`, ['start', name]);
      }
    } catch (error) {
      await run(SC(), ['delete', name]);
      fs.rmSync(place.dir, { recursive: true, force: true });
      throw error;
    }

    const service = config.autoStart ? await waitForState(name, [4, 1], 10_000) : await describe(name);
    return {
      name,
      platform: 'win32',
      system: true,
      registered: true,
      status: statusOf(service),
      configPath: place.config,
      logs: { stdout: path.join(place.logs, 'stdout.log'), stderr: path.join(place.logs, 'stderr.log') }
    };
  }

  const service = await describe(name);
  if (!service) fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered.`);
  if (service.state !== 1) {
    await run(SC(), ['stop', name]);
    await waitForState(name, [1]);
  }
  await sc(`Deleting the service '${name}'`, ['delete', name], [1072]);
  // The host and what it ran go; what the service wrote is kept: it is the user's.
  fs.rmSync(place.host, { force: true });
  fs.rmSync(place.config, { force: true });
  fs.rmSync(place.legacyWrapper, { force: true });
  return {
    name,
    platform: 'win32',
    system: true,
    unregistered: true,
    configPath: place.config,
    logs: fs.existsSync(place.logs) ? place.logs : null
  };
};

/** Starts or stops a registered service, and waits for it. */
export const startStopService = async (start, name, system = true) => {
  await mayChange(name, system, start ? 'start' : 'stop');
  const service = await describe(name);
  if (!service) fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered.`);
  if (start && service.state !== 4) {
    await sc(`Starting the service '${name}'`, ['start', name], [1056]);
    await waitForState(name, [4, 1]);
  }
  if (!start && service.state !== 1) {
    await sc(`Stopping the service '${name}'`, ['stop', name], [1062]);
    await waitForState(name, [1]);
  }
  return { name, platform: 'win32', system: true, status: await getServiceStatus(name) };
};

/** Lets the service start when Windows starts. */
export const enableService = async (name, system = true) => {
  await mayChange(name, system, 'enable');
  if (!(await describe(name))) fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered.`);
  await sc(`Enabling the service '${name}'`, ['config', name, 'start=', 'auto']);
  return { name, platform: 'win32', system: true, enabled: true };
};
