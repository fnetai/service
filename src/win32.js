/**
 * Windows: the service control manager.
 *
 * A service is a Windows service run by a small host (win32/host.js) compiled for it when it is
 * registered. Its files are in %ProgramFiles%\fnet-service\<name>: the host, service.json (what
 * to run, with its environment), and logs\ (stdout.log, stderr.log, host.log). Program Files is
 * where a user can make nothing, so nobody can put a folder there before a service is
 * registered; the service's folder is open to SYSTEM and the Administrators only (and the
 * account the service runs as may read it): what a service runs cannot be changed by a user,
 * and its environment cannot be read by one.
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
import { tailFile } from './core/files.js';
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

/**
 * The error sc.exe reports. Its exit code is the Windows error, but it can reach us cut to its
 * low byte (1060 arrives as 36), so the error is read from what sc says: "[SC] OpenService
 * FAILED 1060:". Only that line is read: a PID or a name holding 1060 is not an error.
 */
const scError = (result) => {
  if (result.code === 0) return 0;
  // "[SC] OpenService FAILED 1060:", in the words of the system's language: the number before
  // the colon on sc's own line.
  const said = `${result.stdout}\n${result.stderr}`.match(/\[SC\][^\r\n]*?\s(\d{2,5}):/);
  return said ? Number(said[1]) : result.code;
};

/** Whether an sc error is the Windows error n, also when only its low byte arrived. */
const isError = (error, n) => error === n || (error > 0 && error < 256 && error === (n & 0xff));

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

const base = () => path.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', 'fnet-service');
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

/**
 * Whether the process runs elevated: its token has the high (or system) integrity level. Read
 * from whoami, which needs no service to be running (net session needs the Server service).
 */
const isAdministrator = async () => {
  const result = await run(tool('whoami.exe'), ['/groups', '/fo', 'csv', '/nh']);
  return result.code === 0 && /S-1-16-(12288|16384)/.test(result.stdout);
};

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
  if (isError(scError(result), DOES_NOT_EXIST)) return null;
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

/** What sc qc says of the service: its program and how it starts, or null when it is not there. */
const configuration = async (name) => {
  const qc = await run(SC(), ['qc', name]);
  if (qc.code !== 0) return null;
  const field = (key) => qc.stdout.match(new RegExp(`^\\s*${key}\\s*:\\s*(.*)$`, 'm'))?.[1]?.trim() ?? '';
  return {
    binPath: field('BINARY_PATH_NAME'),
    startType: Number.parseInt(field('START_TYPE'), 10),
    account: field('SERVICE_START_NAME'),
    text: qc.stdout
  };
};

/**
 * Whose service it is: 'ours' (it runs our host), 'legacy' (0.1.x's wrapper), 'foreign', or
 * null when there is none. A service that is there but whose configuration cannot be read is
 * foreign: nothing says it is ours.
 */
const ownership = async (name) => {
  if (!(await describe(name))) return null;
  const service = await configuration(name);
  if (!service) return 'foreign';
  const binPath = service.binPath.toLowerCase();
  if (binPath.includes(where(name).host.toLowerCase())) return 'ours';
  if (binPath.replace(/"/g, '').endsWith(`${name}-wrapper.cmd`.toLowerCase())) return 'legacy';
  return 'foreign';
};

const mayTouch = async (name, config, action) => {
  if ((await ownership(name)) === 'foreign' && !config.force) {
    fail(ErrorCode.FOREIGN, `The service '${name}' was not registered by @fnet/service, so ${action} leaves it alone. Say force: true to ${action} it anyway.`);
  }
};

const statusOf = (service) => {
  if (!service) return ServiceStatus.UNKNOWN;
  if (service.state === 4 || service.state === 2) return ServiceStatus.RUNNING;
  if (service.state === 1 && ((service.win32ExitCode && service.win32ExitCode !== 1077) || service.serviceExitCode)) return ServiceStatus.FAILED;
  return ServiceStatus.STOPPED;
};

/** Gives the status of a service: running, stopped, failed, or unknown when it is not there. */
export const getServiceStatus = async (name) => statusOf(await describe(name));


/** The last lines of what the service wrote, and of what its host said. */
export const getServiceLogs = async (name, lines = 50) => {
  const { logs } = where(name);
  const parts = [];
  for (const [label, file] of [['stderr', 'stderr.log'], ['stdout', 'stdout.log'], ['host', 'host.log']]) {
    const text = tailFile(path.join(logs, file), lines);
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
  if (qc.code !== 0) {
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
    registeredBy: { ours: '@fnet/service', legacy: '@fnet/service 0.1.x', foreign: null }[await ownership(name)],
    timestamp: new Date().toISOString()
  };
};

const icacls = async (target, args) => {
  const result = await run(tool('icacls.exe'), [target, ...args]);
  if (result.code !== 0) failedCommand(`Setting the permissions of ${target}`, result);
};

/**
 * The folder of a service: open to SYSTEM and the Administrators, readable by the account the
 * service runs as, and closed to every other user (it holds the environment). It is made in a
 * folder no user can write to, so nothing can be there before it.
 */
const lockDown = async (dir, account) => {
  fs.mkdirSync(dir, { recursive: true });
  // The service accounts a replaced service ran as lose what they were given.
  await icacls(dir, ['/remove:g', SID.LOCAL_SERVICE, SID.NETWORK_SERVICE, '/t', '/c', '/q']);
  await icacls(dir, [
    '/inheritance:r', '/q',
    '/grant:r', `${SID.SYSTEM}:(OI)(CI)F`, `${SID.ADMINISTRATORS}:(OI)(CI)F`,
    ...(account.sid ? [`${account.sid}:(OI)(CI)RX`] : [])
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
  const error = scError(result);
  if (error !== 0 && !accept.some((n) => isError(error, n))) failedCommand(doing, { ...result, code: error });
  return result;
};

const startType = (code) => (code === 2 ? 'auto' : code === 4 ? 'disabled' : 'demand');

/** Registers (builds the host, creates the service) or unregisters (stops and deletes it) a service. */
export const manageService = async (register, config) => {
  const { name, system } = config;
  const place = where(name);
  await mayChange(name, system, register ? 'register' : 'unregister');

  if (register) {
    const account = config.user ? ACCOUNTS[config.user.toLowerCase().replace(/^nt authority\\/, '')] : ACCOUNTS.localsystem;
    if (!account) {
      fail(ErrorCode.INVALID, `A Windows service of '${name}' can run as LocalSystem (the default), LocalService or NetworkService; another account needs its password, which this node does not take.`);
    }

    const state = await describe(name);
    if (state && !config.replace) {
      fail(ErrorCode.EXISTS, `The service '${name}' is already registered. Unregister it first, or register with replace: true.`);
    }
    if (state) await mayTouch(name, config, 'replace');
    const existing = state ? await configuration(name) : null;
    if (state && !existing) fail(ErrorCode.FAILED, `The configuration of the service '${name}' cannot be read (sc qc), so it is not replaced.`);

    // The host is built first, beside the files it will replace: a missing compiler or a failed
    // build leaves a service that is there as it was.
    await lockDown(place.dir, account);
    fs.mkdirSync(place.logs, { recursive: true });
    if (account.sid) await icacls(place.logs, ['/grant:r', `${account.sid}:(OI)(CI)M`, '/q']);
    const staged = `${place.host}.new`;
    await compileHost(place.dir, staged);
    const json = JSON.stringify({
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
    }, null, 2);
    const binPath = `${quoteArgument(place.host)} ${quoteArgument(place.config)}`;
    const password = account.sid ? ['password=', ''] : [];

    // A replace changes the service in place (sc config): a deleted service can stay "marked for
    // deletion" while a handle to it is open, and then neither a new one nor the old one could
    // be made again under its name.
    const wasRunning = state ? state.state !== 1 : false;
    if (wasRunning) {
      await run(SC(), ['stop', name]);
      await waitForState(name, [1]);
    }
    for (const file of [place.host, place.config]) {
      fs.rmSync(`${file}.previous`, { force: true });
      if (existing && fs.existsSync(file)) fs.renameSync(file, `${file}.previous`);
    }

    let created = false;
    try {
      fs.renameSync(staged, place.host);
      fs.writeFileSync(place.config, json, 'utf8');
      if (existing) {
        await sc(`Changing the service '${name}'`, [
          'config', name, 'binPath=', binPath, 'start=', config.autoStart ? 'auto' : 'demand',
          'obj=', account.obj, ...password, 'DisplayName=', name
        ]);
      } else {
        await sc(`Creating the service '${name}'`, [
          'create', name, 'binPath=', binPath, 'start=', config.autoStart ? 'auto' : 'demand',
          'obj=', account.obj, ...password, 'DisplayName=', name
        ]);
        created = true;
      }
      if (config.autoStart) await sc(`Starting the service '${name}'`, ['start', name], [1056]);
    } catch (error) {
      // Only what this call made is taken away; a service that was there is put back as it was.
      await run(SC(), ['stop', name]);
      await waitForState(name, [1], 15_000);
      if (created) await run(SC(), ['delete', name]);
      try {
        fs.rmSync(staged, { force: true });
        for (const file of [place.host, place.config]) {
          if (fs.existsSync(`${file}.previous`)) {
            fs.rmSync(file, { force: true });
            fs.renameSync(`${file}.previous`, file);
          } else if (created || !existing) {
            fs.rmSync(file, { force: true });
          }
        }
      } catch {
        // A file still held: the .previous files stay beside it, named for what they are.
      }
      if (existing) {
        await run(SC(), [
          'config', name, 'binPath=', existing.binPath, 'start=', startType(existing.startType),
          ...(existing.account ? ['obj=', existing.account] : [])
        ]);
        if (wasRunning) await run(SC(), ['start', name]);
      }
      throw error;
    }
    for (const file of [place.host, place.config]) fs.rmSync(`${file}.previous`, { force: true });

    await run(SC(), ['description', name, config.description]);
    if (config.restart !== 'never') {
      // The host starts the program again; this starts the host again if it ends itself.
      await run(SC(), ['failure', name, 'reset=', '86400', 'actions=', 'restart/5000/restart/5000/restart/30000']);
    } else {
      await run(SC(), ['failure', name, 'reset=', '0', 'actions=', '']);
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
  await mayTouch(name, config, 'unregister');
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
export const startStopService = async (start, name, system = true, config = {}) => {
  await mayChange(name, system, start ? 'start' : 'stop');
  const service = await describe(name);
  if (!service) fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered.`);
  await mayTouch(name, config, start ? 'start' : 'stop');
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
export const enableService = async (name, system = true, config = {}) => {
  await mayChange(name, system, 'enable');
  if (!(await describe(name))) fail(ErrorCode.NOT_FOUND, `The service '${name}' is not registered.`);
  await mayTouch(name, config, 'enable');
  await sc(`Enabling the service '${name}'`, ['config', name, 'start=', 'auto']);
  return { name, platform: 'win32', system: true, enabled: true };
};
