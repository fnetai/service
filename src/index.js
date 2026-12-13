/**
 * @fnet/service: runs a program as a service the operating system keeps running, on macOS
 * (launchd), Linux (systemd) and Windows.
 *
 * One function, one configuration: an action and the name of a service, and for register what
 * to run. The configuration is checked before anything on the system is touched; every command
 * of the system runs without a shell; nothing is printed, and an error is a ServiceError with a
 * code (core/errors.js).
 *
 * queries: what is @fnet/service · how do I register a service with @fnet/service · which
 * actions does @fnet/service have · what does each action return
 */

import os from 'node:os';
import { readConfig } from './core/config.js';
import { ErrorCode, ServiceError, fail } from './core/errors.js';

export { ErrorCode, ServiceError };

export const ServiceStatus = {
  RUNNING: 'running',
  STOPPED: 'stopped',
  FAILED: 'failed',
  UNKNOWN: 'unknown'
};

/**
 * @typedef {Object} Input
 * @property {'register' | 'unregister' | 'start' | 'stop' | 'enable' | 'status' | 'health' | 'inspect' | 'logs'} action - The operation to perform on the service
 * @property {string} name - Service identifier: letters, digits, '.', '_' and '-'
 * @property {string} [description] - Service description (required for registration)
 * @property {string[]} [command] - The program and its arguments (required for registration)
 * @property {string} [user] - The account a system service runs as
 * @property {Record<string, string>} [env] - Environment variables for the service
 * @property {string} [wdir] - Working directory for the service
 * @property {boolean} [system=true] - A system-wide service (true, needs root) or a service of the user (false)
 * @property {boolean} [autoStart=true] - Start it now, and at boot or login
 * @property {boolean} [restartOnFailure=true] - Start it again whenever it ends (false: never)
 * @property {'always' | 'on-failure' | 'never'} [restart] - When to start it again; overrides restartOnFailure
 * @property {boolean} [replace=false] - register: replace a service of the same name
 * @property {boolean} [force=false] - act on a service this node did not register
 * @property {number} [lines=50] - logs: how many lines
 */

const platforms = {
  darwin: () => import('./darwin.js'),
  linux: () => import('./linux.js'),
  win32: () => import('./win32.js')
};

/**
 * Manages a service.
 *
 * Returns, by action:
 *   status      'running' | 'stopped' | 'failed' | 'unknown' (unknown: not registered)
 *   health      { healthy, status, pid, lastExitCode, timestamp, logs? }
 *   inspect     { name, platform, configType, configPath, configContent, serviceLevel, timestamp }
 *   logs        the last lines the service wrote, as text
 *   register    { name, platform, system, registered: true, status, configPath, ... }
 *   unregister  { name, platform, system, unregistered: true, configPath, ... }
 *   start, stop { name, platform, system, status }
 *   enable      { name, platform, system, enabled: true }
 *
 * @param {Input} input
 * @returns {Promise<string | object>}
 * @throws {ServiceError}
 */
export default async (input) => {
  const config = readConfig(input);
  const load = platforms[os.platform()];
  if (!load) fail(ErrorCode.UNSUPPORTED, `Unsupported platform: ${os.platform()}`);
  const platform = await load();

  const { action, name, system } = config;
  switch (action) {
    case 'status':
      return platform.getServiceStatus(name, system);
    case 'health':
      return platform.checkServiceHealth(name, system);
    case 'inspect':
      return platform.inspectServiceConfig(name, system);
    case 'logs':
      if (!platform.getServiceLogs) fail(ErrorCode.UNSUPPORTED, `logs is not supported on ${os.platform()}`);
      return platform.getServiceLogs(name, config.lines, system);
    case 'register':
      return platform.manageService(true, config);
    case 'unregister':
      return platform.manageService(false, config);
    case 'start':
      return platform.startStopService(true, name, system, config);
    case 'stop':
      return platform.startStopService(false, name, system, config);
    case 'enable':
      return platform.enableService(name, system, config);
  }
};
